import { describe, expect, test } from "bun:test";
import {
  PROBE_TIMEOUT_MS,
  checkIdSchema,
  type CheckId,
  type ProbeAttempt,
} from "@mol/contracts";
import {
  createProbeManager,
  generateDefaultCheckId,
  getProbeStateLabel,
  parseProbeHttpResponse,
} from "./probe";

describe("@mol/web probe consumer & state machine", () => {
  const id1 = "11111111-1111-4111-8111-111111111111" as CheckId;
  const id2 = "22222222-2222-4222-8222-222222222222" as CheckId;

  test("consumer rejects all three counterexamples and accepts valid payload", () => {
    // 1. Missing checkId
    expect(
      parseProbeHttpResponse(200, JSON.stringify({ status: "available" }), id1),
    ).toEqual({ state: "invalid", reason: "INVALID_SCHEMA" });

    // 2. Format error status: "ok"
    expect(
      parseProbeHttpResponse(200, JSON.stringify({ checkId: id1, status: "ok" }), id1),
    ).toEqual({ state: "invalid", reason: "INVALID_SCHEMA" });

    // 3. Semantic: unavailable must NOT be treated as available
    const unavail = parseProbeHttpResponse(
      200,
      JSON.stringify({ checkId: id1, status: "unavailable" }),
      id1,
    );
    expect(unavail.state).toBe("unavailable");
    expect(getProbeStateLabel(unavail.state)).toBe("前後端互通：不可用");

    // Mismatched checkId
    expect(
      parseProbeHttpResponse(200, JSON.stringify({ checkId: id2, status: "available" }), id1),
    ).toEqual({ state: "invalid", reason: "CHECK_ID_MISMATCH" });

    // Valid
    const valid = parseProbeHttpResponse(
      200,
      JSON.stringify({ checkId: id1, status: "available" }),
      id1,
    );
    expect(valid).toEqual({ state: "available", status: "available" });
    expect(getProbeStateLabel(valid.state)).toBe("前後端互通：可用");
  });

  test("deadline enforced at 10,000ms even if timer fires late, and superseded response ignored", async () => {
    let now = 1000;
    const states: ProbeAttempt[] = [];
    const resolvers: Array<(res: Response) => void> = [];
    let counter = 0;
    const ids: CheckId[] = [id1, id2];

    const mgr = createProbeManager({
      nowFn: () => now,
      generateCheckId: () => ids[counter++]!,
      setTimeoutFn: () => 0 as unknown as ReturnType<typeof setTimeout>,
      clearTimeoutFn: () => {},
      fetchFn: () =>
        new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        }),
      onStateChange: (a) => states.push(a),
    });

    // Attempt 1 completes at exactly startedAt + 10_000 (delayed timer didn't fire yet)
    const p1 = mgr.start();
    expect(mgr.getAttempt().state).toBe("pending");
    now = 1000 + PROBE_TIMEOUT_MS;
    resolvers[0]!(
      new Response(JSON.stringify({ checkId: id1, status: "available" }), {
        status: 200,
      }),
    );
    const res1 = await p1;
    expect(res1.state).toBe("timeout");
    expect(res1.reason).toBe("TIMEOUT");

    // Reset ids for superseded check
    counter = 0;
    const pA = mgr.start();
    const pB = mgr.start();
    expect(mgr.getAttempt().checkId).toBe(id2);

    // Resolve B (latest) first within deadline
    now += 100;
    resolvers[2]!(
      new Response(JSON.stringify({ checkId: id2, status: "available" }), {
        status: 200,
      }),
    );
    const outB = await pB;
    expect(outB.state).toBe("available");
    expect(outB.checkId).toBe(id2);

    // Now old A resolves late -> MUST NOT overwrite B
    resolvers[1]!(
      new Response(JSON.stringify({ checkId: id1, status: "unavailable" }), {
        status: 200,
      }),
    );
    await pA;
    expect(mgr.getAttempt().state).toBe("available");
    expect(mgr.getAttempt().checkId).toBe(id2);
    mgr.dispose();
  });

  test("generateDefaultCheckId falls back to RFC 4122 UUID v4 when crypto.randomUUID is unavailable", () => {
    const orig = crypto.randomUUID;
    try {
      Object.defineProperty(crypto, "randomUUID", {
        value: undefined,
        configurable: true,
        writable: true,
      });
      const id = generateDefaultCheckId();
      expect(checkIdSchema.safeParse(id).success).toBe(true);
    } finally {
      Object.defineProperty(crypto, "randomUUID", {
        value: orig,
        configurable: true,
        writable: true,
      });
    }
  });
});
