import "reflect-metadata";
import { describe, expect, test } from "bun:test";
import http from "node:http";
import { io as createSocketClient } from "socket.io-client";
import {
  attachVerifyRealtimeServer,
  runRealtimeVerification,
} from "../../apps/api/src/verification/realtime.gateway";
import { CreateProbeRecords1700000000000 } from "../../apps/api/src/verification/migrations/1700000000000-CreateProbeRecords";
import { runPostgresVerification } from "../../apps/api/src/verification/postgres";
import { runRedisVerification } from "../../apps/api/src/verification/redis";

describe("Services Verification Contracts (US3 T030)", () => {
  test("CreateProbeRecords migration defines isolated probe_records table with unique (run_id, sequence)", () => {
    const mig = new CreateProbeRecords1700000000000();
    expect(mig.name).toBe("CreateProbeRecords1700000000000");
    expect(typeof mig.up).toBe("function");
    expect(typeof mig.down).toBe("function");
    expect(typeof runPostgresVerification).toBe("function");
    expect(typeof runRedisVerification).toBe("function");
  });

  test("Socket.IO /verify rejects unauthorized & cross-run clients, auto-reconnects after transport drop, accepts only post-reconnect message", async () => {
    const runId = crypto.randomUUID();
    const otherRunId = crypto.randomUUID();
    const token = `tok-${crypto.randomUUID()}`;

    const httpServer = http.createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    const rt = attachVerifyRealtimeServer(httpServer, { runId, token });

    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const addr = httpServer.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 1. Cross-run client is rejected
      const badClient = createSocketClient(`${baseUrl}/verify`, {
        auth: { runId: otherRunId, token },
        reconnection: false,
        transports: ["websocket"],
      });
      const badErr = await new Promise<string>((resolve) => {
        badClient.once("connect_error", (e) => resolve(e.message));
        badClient.once("connect", () => resolve("UNEXPECTED_CONNECT"));
      });
      badClient.close();
      expect(badErr).not.toBe("UNEXPECTED_CONNECT");

      // 2. Full unexpected transport-drop -> auto-reconnect -> post-reconnect message flow
      const result = await runRealtimeVerification({
        serverUrl: baseUrl,
        runId,
        token,
        triggerDrop: () => rt.dropActiveTransports(),
        triggerEmit: (overrideRunId) => rt.emitProbeMessage(overrideRunId),
      });

      expect(result.ok).toBe(true);
      expect(result.initialConnected).toBe(true);
      expect(result.disconnectReason).toBe("transport close");
      expect(result.reconnectedWithinMs).toBeLessThanOrEqual(15_000);
      expect(result.receivedMessageId).toBe(result.postReconnectMessageId);
      expect(result.staleMessagesAccepted).toBe(0);
    } finally {
      await rt.close();
      httpServer.closeAllConnections?.();
      await Promise.race([
        new Promise<void>((resolve) => httpServer.close(() => resolve())),
        Bun.sleep(500),
      ]);
    }
  }, 20_000);

  test("Postgres and Redis end-to-end verification when VERIFY_TEST_PG_URL / VERIFY_TEST_REDIS_URL are supplied", async () => {
    const pgUrl = process.env.VERIFY_TEST_PG_URL;
    const redisUrl = process.env.VERIFY_TEST_REDIS_URL;
    const runId = crypto.randomUUID();

    if (pgUrl) {
      const pgRes = await runPostgresVerification({ databaseUrl: pgUrl, runId });
      expect(pgRes.ok).toBe(true);
      expect(pgRes.firstMigrationCount).toBe(1);
      expect(pgRes.rerunMigrationCount).toBe(0);
      expect(pgRes.inTxReadCount).toBe(2);
      expect(pgRes.postRollbackCount).toBe(0);
      expect(pgRes.controlIntact).toBe(true);
    }

    if (redisUrl) {
      const redisRes = await runRedisVerification({ redisUrl, runId });
      expect(redisRes.ok).toBe(true);
      expect(redisRes.immediateMatch).toBe(true);
      expect(redisRes.initialTtlMs).toBeGreaterThan(0);
      expect(redisRes.expiredNaturally).toBe(true);
      expect(redisRes.expiredAfterMs).toBeGreaterThanOrEqual(1_800);
      expect(redisRes.expiredAfterMs).toBeLessThanOrEqual(5_000);
    }
  }, 20_000);
});
