import path from "node:path";
import { describe, expect, test } from "bun:test";
import { chromium } from "@playwright/test";
import { AccessToken } from "livekit-server-sdk";
import { LiveKitVerificationService } from "../../apps/api/src/verification/livekit";

const LIVE_API_URL = process.env.VERIFY_API_URL;
const LIVE_TOKEN = process.env.VERIFY_TOKEN;
const LIVE_RUN_ID = process.env.VERIFY_RUN_ID;
const LIVE_LK_URL = process.env.VERIFY_LIVEKIT_URL;

describe("LiveKit Scoped Token, Webhook Signature & Browser Join (US3 T031)", () => {
  test("scoped token grants roomJoin + canSubscribe only and webhook receiver verifies signature, dedupes, rejects wrong room/identity/tampered/missing-auth", async () => {
    const runId = crypto.randomUUID();
    const apiKey = "devkey-test-scoped";
    const apiSecret = "secret-test-key-minimum-32-characters-long-123456";
    const svc = new LiveKitVerificationService({
      runId,
      apiKey,
      apiSecret,
      livekitUrl: "ws://livekit:7880",
      faultMode: null,
    });

    // 1. Token grant check (room-scoped, subscribe-only, no publish)
    const issued = await svc.issueScopedToken();
    expect(issued.room).toBe(`probe-${runId}`);
    expect(issued.identity).toBe(`viewer-${runId}`);
    const payloadB64 = issued.token.split(".")[1]!;
    const claims = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as {
      sub: string;
      exp: number;
      iat?: number;
      nbf?: number;
      video: Record<string, unknown>;
    };
    expect(claims.sub).toBe(`viewer-${runId}`);
    const startSec = claims.iat ?? claims.nbf ?? 0;
    expect(claims.exp - startSec).toBeGreaterThan(0);
    expect(claims.exp - startSec).toBeLessThanOrEqual(65);
    expect(claims.video.room).toBe(`probe-${runId}`);
    expect(claims.video.roomJoin).toBe(true);
    expect(claims.video.canSubscribe).toBe(true);
    expect(claims.video.canPublish).toBe(false);
    expect(claims.video.canPublishData).toBe(false);

    // Helper to sign synthetic webhook for unit verification (never counted as real browser join)
    async function signBody(body: string): Promise<string> {
      const digest = new Bun.CryptoHasher("sha256").update(body).digest("base64");
      const at = new AccessToken(apiKey, apiSecret, { ttl: "60s" });
      at.sha256 = digest;
      return at.toJwt();
    }

    const matchingEvent = JSON.stringify({
      id: `EV_${crypto.randomUUID()}`,
      event: "participant_joined",
      room: { name: `probe-${runId}` },
      participant: { identity: `viewer-${runId}` },
    });
    const validAuth = await signBody(matchingEvent);

    // 2. Missing Authorization -> 401
    expect((await svc.handleWebhook(matchingEvent, undefined)).status).toBe(401);

    // 3. Tampered body with original Authorization -> 401
    const tampered = matchingEvent.replace("participant_joined", "participant_left");
    expect((await svc.handleWebhook(tampered, validAuth)).status).toBe(401);
    expect(svc.getState().joinedEvents.length).toBe(0);

    // 4. Wrong room / wrong identity -> 204 but NOT counted in joinedEvents
    const wrongRoomBody = JSON.stringify({
      id: `EV_${crypto.randomUUID()}`,
      event: "participant_joined",
      room: { name: "probe-other-room" },
      participant: { identity: `viewer-${runId}` },
    });
    expect((await svc.handleWebhook(wrongRoomBody, await signBody(wrongRoomBody))).status).toBe(204);
    expect(svc.getState().joinedEvents.length).toBe(0);
    expect(svc.getState().ignoredCount).toBe(1);

    const wrongIdentityBody = JSON.stringify({
      id: `EV_${crypto.randomUUID()}`,
      event: "participant_joined",
      room: { name: `probe-${runId}` },
      participant: { identity: "viewer-imposter" },
    });
    expect(
      (await svc.handleWebhook(wrongIdentityBody, await signBody(wrongIdentityBody))).status,
    ).toBe(204);
    expect(svc.getState().joinedEvents.length).toBe(0);
    expect(svc.getState().ignoredCount).toBe(2);

    // 5. Valid matching event -> 204 + counted once; duplicate delivery -> 204 + deduped
    expect((await svc.handleWebhook(matchingEvent, validAuth)).status).toBe(204);
    expect(svc.getState().joinedEvents.length).toBe(1);
    expect((await svc.handleWebhook(matchingEvent, validAuth)).status).toBe(204);
    expect(svc.getState().joinedEvents.length).toBe(1);
    expect(svc.getState().duplicateCount).toBe(1);

    // 6. Notification timeout when participant_joined is dropped (drop-join-event)
    const dropSvc = new LiveKitVerificationService({
      runId,
      apiKey,
      apiSecret,
      livekitUrl: "ws://livekit:7880",
      faultMode: "drop-join-event",
    });
    expect((await dropSvc.handleWebhook(matchingEvent, validAuth)).status).toBe(204);
    const timeoutDeadline = Date.now() + 120;
    let timedOut = true;
    while (Date.now() < timeoutDeadline) {
      if (dropSvc.getState().joinedEvents.length > 0) {
        timedOut = false;
        break;
      }
      await Bun.sleep(20);
    }
    expect(timedOut).toBe(true);
    expect(dropSvc.getState().joinedEvents.length).toBe(0);
    expect(dropSvc.getState().tamperedRejected).toBe(true);
  });

  if (LIVE_API_URL && LIVE_TOKEN && LIVE_RUN_ID && LIVE_LK_URL) {
    test("real browser joins LiveKit room without publishing media and receives signed participant_joined webhook within 30s", async () => {
      // Request short-lived token from verification API (in-memory only)
      const tokRes = await fetch(`${LIVE_API_URL}/verify/livekit/token`, {
        method: "POST",
        headers: { "x-verify-token": LIVE_TOKEN },
      });
      expect(tokRes.status).toBe(200);
      const tokData = (await tokRes.json()) as {
        token: string;
        room: string;
        identity: string;
        url: string;
      };

      // Load official prebuilt livekit-client UMD bundle into controlled browser memory
      const umdPath = path.resolve(
        import.meta.dir,
        "../../node_modules/livekit-client/dist/livekit-client.umd.js",
      );

      const browser = await chromium.launch({
        headless: true,
        args: ["--no-sandbox"],
      });
      try {
        const page = await browser.newPage();
        await page.setContent("<!doctype html><html><body><div id='lk'>ready</div></body></html>");
        await page.addScriptTag({ path: umdPath });

        const startedAt = Date.now();
        // Connect browser Room without publishing audio/video/data
        const connected = await page.evaluate(
          async ({ url, token }) => {
            const lk = (window as unknown as { LivekitClient?: { Room?: new () => { connect: (u: string, t: string) => Promise<void>; disconnect: () => Promise<void>; name: string; localParticipant: { identity: string } } } }).LivekitClient;
            const RoomCtor = lk?.Room;
            if (!RoomCtor) throw new Error("LivekitClient.Room constructor missing");
            const room = new RoomCtor();
            (window as unknown as Record<string, unknown>).__lkRoom = room;
            await room.connect(url, token);
            return {
              roomName: room.name,
              identity: room.localParticipant.identity,
            };
          },
          { url: LIVE_LK_URL, token: tokData.token },
        );

        expect(connected.roomName).toBe(tokData.room);
        expect(connected.identity).toBe(tokData.identity);

        // Poll verification API for participant_joined webhook up to 30s
        const deadline = startedAt + 30_000;
        let state: {
          joinedEvents: Array<{ eventId: string; room: string; identity: string; receivedAt: string }>;
          tamperedRejected: boolean;
          rejectedCount: number;
        } = { joinedEvents: [], tamperedRejected: false, rejectedCount: 0 };

        while (Date.now() < deadline) {
          const stRes = await fetch(`${LIVE_API_URL}/verify/livekit/state`, {
            headers: { "x-verify-token": LIVE_TOKEN },
          });
          state = (await stRes.json()) as typeof state;
          if (state.joinedEvents.length > 0) break;
          await Bun.sleep(250);
        }

        await page.evaluate(async () => {
          const room = (window as unknown as { __lkRoom?: { disconnect: () => Promise<void> } }).__lkRoom;
          if (room) await room.disconnect();
        });

        expect(state.joinedEvents.length).toBeGreaterThanOrEqual(1);
        expect(state.joinedEvents[0]!.room).toBe(`probe-${LIVE_RUN_ID}`);
        expect(state.joinedEvents[0]!.identity).toBe(`viewer-${LIVE_RUN_ID}`);
        expect(state.tamperedRejected).toBe(true);
      } finally {
        await browser.close();
      }
    }, 45_000);
  }
});
