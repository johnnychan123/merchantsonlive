import { redactSecrets, type GroupEvidence, type GroupKey, type GroupResult } from "./report";
import {
  runConnectivityGroupInContainers,
  runRuntimeGroupInContainer,
} from "./runtime";
import type { VerifyFaultMode } from "./version";

export type VerifyServiceKey = "api" | "web" | "postgres" | "redis" | "livekit";

export interface GroupExecutionContext {
  runId: string;
  projectName: string;
  verifyToken: string;
  faultMode: VerifyFaultMode | null;
  composeProvider: string;
  composeVersion: string;
  podmanVersion: string;
  observationDeadlineMs: number;
  containers: {
    api: string;
    browser: string;
    livekit: string | null;
  };
  stopApi: () => Promise<void>;
  startApiAndWaitReady: () => Promise<boolean>;
}

export interface RegisteredGroup {
  key: GroupKey;
  requiredServices: VerifyServiceKey[];
  readinessTimeoutMs: number;
  observationDeadlineMs: number;
  run: (ctx: GroupExecutionContext) => Promise<GroupResult>;
}

async function runProcessWithTimeout(
  args: string[],
  timeoutMs: number,
): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }> {
  const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill("SIGKILL");
    } catch {
      // ignore
    }
  }, timeoutMs);

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exitCode, stdout, stderr, timedOut };
  } finally {
    clearTimeout(timer);
  }
}

async function execInBrowser(
  browserContainer: string,
  script: string,
  env: Record<string, string>,
  timeoutMs: number,
): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }> {
  const args = ["podman", "exec"];
  for (const [k, v] of Object.entries(env)) {
    args.push("-e", `${k}=${v}`);
  }
  args.push(browserContainer, "bun", "-e", script);
  return runProcessWithTimeout(args, timeoutMs);
}

async function runPostgresGroup(ctx: GroupExecutionContext): Promise<GroupResult> {
  const evidence: GroupEvidence[] = [];
  const res = await execInBrowser(
    ctx.containers.browser,
    `
      const r = await fetch("http://api:3000/verify/postgres", {
        method: "POST",
        headers: { "x-verify-token": process.env.VERIFY_TOKEN || "" }
      });
      console.log(JSON.stringify({ httpStatus: r.status, body: await r.json() }));
    `,
    { VERIFY_TOKEN: ctx.verifyToken },
    ctx.observationDeadlineMs,
  );

  if (res.timedOut) {
    return {
      status: "failed",
      expected: "空白庫 TypeORM 遷移、重跑零待辦、控制列提交與交易刻意回滾外讀為 0 筆",
      actual: `PostgreSQL 驗證超過觀測期限（${ctx.observationDeadlineMs}ms）`,
      evidence,
      reason: `postgres 組觀測逾時（>${ctx.observationDeadlineMs}ms）`,
      reproduce: "bun run verify",
      alternatives: [],
      approval: "not_applicable",
    };
  }

  if (res.exitCode !== 0) {
    return {
      status: "failed",
      expected: "空白庫 TypeORM 遷移、重跑零待辦、控制列提交與交易刻意回滾外讀為 0 筆",
      actual: "無法完成 PostgreSQL 驗證呼叫",
      evidence,
      reason: res.stderr.trim() || `exit ${res.exitCode}`,
      reproduce: "bun run verify",
      alternatives: [],
      approval: "not_applicable",
    };
  }

  const line = res.stdout.trim().split("\n").pop() ?? "";
  const parsed = JSON.parse(line) as {
    httpStatus: number;
    body: {
      ok: boolean;
      firstMigrationCount: number;
      rerunMigrationCount: number;
      inTxReadCount: number;
      postRollbackCount: number;
      controlIntact: boolean;
    };
  };

  evidence.push({
    runId: ctx.runId,
    group: "postgres",
    timestamp: new Date().toISOString(),
    assertion: "migration_and_rollback",
    observed: {
      httpStatus: parsed.httpStatus,
      firstMigrationCount: parsed.body.firstMigrationCount,
      rerunMigrationCount: parsed.body.rerunMigrationCount,
      inTxReadCount: parsed.body.inTxReadCount,
      postRollbackCount: parsed.body.postRollbackCount,
      controlIntact: parsed.body.controlIntact,
    },
  });

  if (parsed.httpStatus === 200 && parsed.body.ok) {
    return {
      status: "passed",
      expected: "空白庫 TypeORM 遷移、重跑零待辦、控制列提交與交易刻意回滾外讀為 0 筆",
      actual: "空白庫遷移 1 項、重跑 0 項、交易內讀回 2 筆、回滾後外部 0 筆且控制列不變",
      evidence,
      reason: null,
      reproduce: null,
      alternatives: [],
      approval: "not_applicable",
    };
  }

  return {
    status: "failed",
    expected: "空白庫 TypeORM 遷移、重跑零待辦、控制列提交與交易刻意回滾外讀為 0 筆",
    actual: `遷移或交易回滾斷言不符（http=${parsed.httpStatus}）`,
    evidence,
    reason: "TypeORM 遷移或交易回滾驗證失敗",
    reproduce: "bun run verify",
    alternatives: ["改用 Prisma/Drizzle 或評估資料庫驅動相容性（須先取得核准）"],
    approval: "pending",
  };
}

async function runRedisGroup(ctx: GroupExecutionContext): Promise<GroupResult> {
  const evidence: GroupEvidence[] = [];
  const res = await execInBrowser(
    ctx.containers.browser,
    `
      const r = await fetch("http://api:3000/verify/redis", {
        method: "POST",
        headers: { "x-verify-token": process.env.VERIFY_TOKEN || "" }
      });
      console.log(JSON.stringify({ httpStatus: r.status, body: await r.json() }));
    `,
    { VERIFY_TOKEN: ctx.verifyToken },
    ctx.observationDeadlineMs,
  );

  if (res.timedOut) {
    return {
      status: "failed",
      expected: "Redis 單次 SET NX EX 2 立即讀回、具正剩餘期限、2 至 5 秒內自然過期",
      actual: `Redis 驗證超過觀測期限（${ctx.observationDeadlineMs}ms）`,
      evidence,
      reason: `redis 組觀測逾時（>${ctx.observationDeadlineMs}ms）`,
      reproduce: "bun run verify",
      alternatives: [],
      approval: "not_applicable",
    };
  }

  if (res.exitCode !== 0) {
    return {
      status: "failed",
      expected: "Redis 單次 SET NX EX 2 立即讀回、具正剩餘期限、2 至 5 秒內自然過期",
      actual: "無法完成 Redis 驗證呼叫",
      evidence,
      reason: res.stderr.trim() || `exit ${res.exitCode}`,
      reproduce: "bun run verify",
      alternatives: [],
      approval: "not_applicable",
    };
  }

  const line = res.stdout.trim().split("\n").pop() ?? "";
  const parsed = JSON.parse(line) as {
    httpStatus: number;
    body: {
      ok: boolean;
      key: string;
      immediateMatch: boolean;
      initialTtlMs: number;
      expiredNaturally: boolean;
      expiredAfterMs: number | null;
    };
  };

  evidence.push({
    runId: ctx.runId,
    group: "redis",
    timestamp: new Date().toISOString(),
    assertion: "set_nx_ex2_natural_expiry",
    observed: {
      httpStatus: parsed.httpStatus,
      key: parsed.body.key,
      immediateMatch: parsed.body.immediateMatch,
      initialTtlMs: parsed.body.initialTtlMs,
      expiredNaturally: parsed.body.expiredNaturally,
      expiredAfterMs: parsed.body.expiredAfterMs,
    },
  });

  if (parsed.httpStatus === 200 && parsed.body.ok) {
    return {
      status: "passed",
      expected: "Redis 單次 SET NX EX 2 立即讀回、具正剩餘期限、2 至 5 秒內自然過期",
      actual: `立即讀回相符（pTTL=${parsed.body.initialTtlMs}ms），於 ${parsed.body.expiredAfterMs}ms 自然過期`,
      evidence,
      reason: null,
      reproduce: null,
      alternatives: [],
      approval: "not_applicable",
    };
  }

  return {
    status: "failed",
    expected: "Redis 單次 SET NX EX 2 立即讀回、具正剩餘期限、2 至 5 秒內自然過期",
    actual: `Redis 鍵讀回或自然過期斷言不符`,
    evidence,
    reason: "Redis SET NX EX 2 或自然過期驗證失敗",
    reproduce: "bun run verify",
    alternatives: ["改用 ioredis 或評估 Redis 用戶端相容性（須先取得核准）"],
    approval: "pending",
  };
}

async function runRealtimeGroup(ctx: GroupExecutionContext): Promise<GroupResult> {
  const evidence: GroupEvidence[] = [];
  const res = await execInBrowser(
    ctx.containers.browser,
    `
      import { runRealtimeVerification } from "/workspace/apps/api/src/verification/realtime.gateway.ts";
      const token = process.env.VERIFY_TOKEN || "";
      const runId = process.env.VERIFY_RUN_ID || "";
      const out = await runRealtimeVerification({
        serverUrl: "http://api:3000",
        runId,
        token,
        triggerDrop: async () => {
          const r = await fetch("http://api:3000/verify/realtime/drop", {
            method: "POST",
            headers: { "x-verify-token": token }
          });
          const j = await r.json();
          return j.dropped || 0;
        },
        triggerEmit: async (overrideRunId) => {
          const r = await fetch("http://api:3000/verify/realtime/emit", {
            method: "POST",
            headers: { "x-verify-token": token, "content-type": "application/json" },
            body: JSON.stringify(overrideRunId ? { overrideRunId } : {})
          });
          return r.json();
        }
      });
      console.log(JSON.stringify(out));
    `,
    {
      VERIFY_TOKEN: ctx.verifyToken,
      VERIFY_RUN_ID: ctx.runId,
    },
    ctx.observationDeadlineMs,
  );

  if (res.timedOut) {
    return {
      status: "failed",
      expected: "Socket.IO /verify 授權連線、意外中斷底層傳輸後原客戶端 15 秒內重連並只採計重連後新訊息",
      actual: `Socket.IO 測試超過觀測期限（${ctx.observationDeadlineMs}ms）`,
      evidence,
      reason: `realtime 組觀測逾時（>${ctx.observationDeadlineMs}ms）`,
      reproduce: "bun run verify",
      alternatives: [],
      approval: "not_applicable",
    };
  }

  if (res.exitCode !== 0) {
    return {
      status: "failed",
      expected: "Socket.IO /verify 授權連線、意外中斷底層傳輸後原客戶端 15 秒內重連並只採計重連後新訊息",
      actual: "Socket.IO 測試執行異常",
      evidence,
      reason: res.stderr.trim() || `exit ${res.exitCode}`,
      reproduce: "bun run verify",
      alternatives: [],
      approval: "not_applicable",
    };
  }

  const line = res.stdout.trim().split("\n").pop() ?? "";
  const parsed = JSON.parse(line) as {
    ok: boolean;
    initialConnected: boolean;
    disconnectReason: string | null;
    reconnectedWithinMs: number;
    postReconnectMessageId: string | null;
    receivedMessageId: string | null;
    staleMessagesAccepted: number;
  };

  evidence.push({
    runId: ctx.runId,
    group: "realtime",
    timestamp: new Date().toISOString(),
    assertion: "transport_drop_auto_reconnect_and_new_message",
    observed: {
      initialConnected: parsed.initialConnected,
      disconnectReason: parsed.disconnectReason,
      reconnectedWithinMs: parsed.reconnectedWithinMs,
      postReconnectMessageId: parsed.postReconnectMessageId,
      receivedMessageId: parsed.receivedMessageId,
      staleMessagesAccepted: parsed.staleMessagesAccepted,
    },
  });

  if (parsed.ok) {
    return {
      status: "passed",
      expected: "Socket.IO /verify 授權連線、意外中斷底層傳輸後原客戶端 15 秒內重連並只採計重連後新訊息",
      actual: `意外中斷後原客戶端於 ${parsed.reconnectedWithinMs}ms 重連並收到新訊息 ${parsed.receivedMessageId}`,
      evidence,
      reason: null,
      reproduce: null,
      alternatives: [],
      approval: "not_applicable",
    };
  }

  return {
    status: "failed",
    expected: "Socket.IO /verify 授權連線、意外中斷底層傳輸後原客戶端 15 秒內重連並只採計重連後新訊息",
    actual: `斷線原因=${parsed.disconnectReason}，重連耗時=${parsed.reconnectedWithinMs}ms`,
    evidence,
    reason: "Socket.IO 自動重連或重連後新訊息斷言未通過",
    reproduce: "bun run verify",
    alternatives: ["評估原生 WebSocket 實作方案（須先取得核准）"],
    approval: "pending",
  };
}

async function runLiveKitGroup(ctx: GroupExecutionContext): Promise<GroupResult> {
  if (ctx.faultMode === "missing-livekit" || !ctx.containers.livekit) {
    return {
      status: "unverified",
      expected: "瀏覽器以限房只能訂閱憑證入房、30 秒內驗簽收到 participant_joined 且拒絕改動副本",
      actual: "未執行：本輪未啟動 LiveKit 測試服務",
      evidence: [],
      reason:
        ctx.faultMode === "missing-livekit"
          ? "VERIFY_FAULT=missing-livekit 刻意省略 LiveKit 測試服務"
          : "缺少 LiveKit 測試服務，無法執行真實入房驗證",
      reproduce:
        ctx.faultMode === "missing-livekit"
          ? "VERIFY_FAULT=missing-livekit bun run verify"
          : "bun run verify",
      alternatives: [],
      approval: "not_applicable",
    };
  }

  const evidence: GroupEvidence[] = [];
  const proc = await runProcessWithTimeout(
    [
      "podman",
      "exec",
      "-e",
      "VERIFY_API_URL=http://api:3000",
      "-e",
      `VERIFY_TOKEN=${ctx.verifyToken}`,
      "-e",
      `VERIFY_RUN_ID=${ctx.runId}`,
      "-e",
      "VERIFY_LIVEKIT_URL=ws://livekit:7880",
      ctx.containers.browser,
      "bun",
      "test",
      "tests/browser/livekit.spec.ts",
    ],
    ctx.observationDeadlineMs,
  );

  // Query livekit state from verification API (whitelist fields only, zero JWT/raw body)
  const stateRes = await execInBrowser(
    ctx.containers.browser,
    `
      const r = await fetch("http://api:3000/verify/livekit/state", {
        headers: { "x-verify-token": process.env.VERIFY_TOKEN || "" }
      });
      console.log(await r.text());
    `,
    { VERIFY_TOKEN: ctx.verifyToken },
    10_000,
  );

  let state: {
    expectedRoom: string;
    expectedIdentity: string;
    joinedEvents: Array<{
      eventId: string;
      room: string;
      identity: string;
      receivedAt: string;
    }>;
    rejectedCount: number;
    duplicateCount: number;
    ignoredCount: number;
    tamperedRejected: boolean;
  } | null = null;
  try {
    state = JSON.parse(stateRes.stdout.trim().split("\n").pop() ?? "");
  } catch {
    state = null;
  }

  const firstEvent = state?.joinedEvents[0] ?? null;
  evidence.push({
    runId: ctx.runId,
    group: "livekit",
    timestamp: new Date().toISOString(),
    assertion: "browser_join_and_signed_webhook",
    observed: {
      testExitCode: proc.exitCode,
      room: state?.expectedRoom ?? `probe-${ctx.runId}`,
      identity: state?.expectedIdentity ?? `viewer-${ctx.runId}`,
      joinedCount: state?.joinedEvents.length ?? 0,
      firstEventId: firstEvent?.eventId ?? null,
      tamperedRejected: state?.tamperedRejected ?? false,
      duplicateCount: state?.duplicateCount ?? 0,
    },
  });

  if (
    proc.exitCode === 0 &&
    state &&
    state.joinedEvents.length >= 1 &&
    state.tamperedRejected
  ) {
    return {
      status: "passed",
      expected: "瀏覽器以限房只能訂閱憑證入房、30 秒內驗簽收到 participant_joined 且拒絕改動副本",
      actual: `瀏覽器成功入房 ${state.expectedRoom}，驗簽收到事件 ${firstEvent?.eventId} 並拒絕改動副本`,
      evidence,
      reason: null,
      reproduce: null,
      alternatives: [],
      approval: "not_applicable",
    };
  }

  const reason =
    ctx.faultMode === "drop-join-event"
      ? "VERIFY_FAULT=drop-join-event 攔截入房通知，30 秒內判定器未收到 participant_joined"
      : "瀏覽器入房或 LiveKit Webhook 驗簽通知未於 30 秒內完成";
  return {
    status: "failed",
    expected: "瀏覽器以限房只能訂閱憑證入房、30 秒內驗簽收到 participant_joined 且拒絕改動副本",
    actual: `收到有效入房事件 ${state?.joinedEvents.length ?? 0} 筆（exit=${proc.exitCode}）`,
    evidence,
    reason,
    reproduce:
      ctx.faultMode === "drop-join-event"
        ? "VERIFY_FAULT=drop-join-event bun run verify"
        : "bun run verify",
    alternatives: ["檢查 LiveKit ICE 網路配置或評估替代 WebRTC SFU（須先取得核准）"],
    approval: "pending",
  };
}

// Execution order: runtime & connectivity (3x API stop/start) BEFORE realtime & livekit!
export const REGISTERED_GROUPS: RegisteredGroup[] = [
  {
    key: "runtime",
    requiredServices: ["api"],
    readinessTimeoutMs: 60_000,
    observationDeadlineMs: 30_000,
    run: async (ctx) =>
      runRuntimeGroupInContainer({
        runId: ctx.runId,
        apiContainer: ctx.containers.api,
        projectName: ctx.projectName,
        composeProvider: ctx.composeProvider,
        composeVersion: ctx.composeVersion,
        podmanVersion: ctx.podmanVersion,
        timeoutMs: ctx.observationDeadlineMs,
      }),
  },
  {
    key: "connectivity",
    requiredServices: ["api", "web"],
    readinessTimeoutMs: 60_000,
    observationDeadlineMs: 90_000,
    run: (ctx) =>
      runConnectivityGroupInContainers({
        runId: ctx.runId,
        browserContainer: ctx.containers.browser,
        stopApi: ctx.stopApi,
        startApiAndWaitReady: ctx.startApiAndWaitReady,
        timeoutMs: ctx.observationDeadlineMs,
      }),
  },
  {
    key: "postgres",
    requiredServices: ["api", "postgres"],
    readinessTimeoutMs: 60_000,
    observationDeadlineMs: 30_000,
    run: runPostgresGroup,
  },
  {
    key: "redis",
    requiredServices: ["api", "redis"],
    readinessTimeoutMs: 60_000,
    observationDeadlineMs: 15_000,
    run: runRedisGroup,
  },
  {
    key: "realtime",
    requiredServices: ["api"],
    readinessTimeoutMs: 60_000,
    observationDeadlineMs: 30_000,
    run: runRealtimeGroup,
  },
  {
    key: "livekit",
    requiredServices: ["api", "livekit"],
    readinessTimeoutMs: 60_000,
    observationDeadlineMs: 45_000,
    run: runLiveKitGroup,
  },
];

export async function executeGroupsWithIsolation(params: {
  groups: RegisteredGroup[];
  initialGroups: Record<GroupKey, GroupResult>;
  ensureServiceReady: (
    service: VerifyServiceKey,
    timeoutMs: number,
  ) => Promise<boolean>;
  buildContext: (grp: RegisteredGroup) => GroupExecutionContext;
  isInterrupted: () => boolean;
  secrets: string[];
  onGroupComplete: (key: GroupKey, result: GroupResult) => void;
}): Promise<Record<VerifyServiceKey, boolean | undefined>> {
  const readyCache: Record<VerifyServiceKey, boolean | undefined> = {
    api: undefined,
    web: undefined,
    postgres: undefined,
    redis: undefined,
    livekit: undefined,
  };

  for (const grp of params.groups) {
    if (params.isInterrupted()) break;
    const ctx = params.buildContext(grp);

    // Check per-group required services with grp.readinessTimeoutMs; missing/unready
    // services mark ONLY this group unverified and never skip independent groups.
    const unready: VerifyServiceKey[] = [];
    for (const svc of grp.requiredServices) {
      if (params.isInterrupted()) break;
      if (readyCache[svc] === undefined) {
        readyCache[svc] = await params.ensureServiceReady(
          svc,
          grp.readinessTimeoutMs,
        );
      }
      if (!readyCache[svc]) {
        unready.push(svc);
      }
    }
    if (params.isInterrupted()) break;

    if (unready.length > 0) {
      const isMissingLivekitFault =
        grp.key === "livekit" &&
        ctx.faultMode === "missing-livekit" &&
        unready.includes("livekit");
      const res: GroupResult = {
        status: "unverified",
        expected: params.initialGroups[grp.key].expected,
        actual: isMissingLivekitFault
          ? "未執行：本輪未啟動 LiveKit 測試服務"
          : `未執行：必要服務（${unready.join(", ")}）未能於 ${grp.readinessTimeoutMs}ms 內就緒`,
        evidence: [],
        reason: isMissingLivekitFault
          ? "VERIFY_FAULT=missing-livekit 刻意省略 LiveKit 測試服務"
          : `必要服務（${unready.join(", ")}）缺席或就緒逾時`,
        reproduce: isMissingLivekitFault
          ? "VERIFY_FAULT=missing-livekit bun run verify"
          : "bun run verify",
        alternatives: [],
        approval: "not_applicable",
      };
      params.onGroupComplete(grp.key, res);
      continue;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadlinePromise = new Promise<GroupResult>((resolve) => {
        timer = setTimeout(() => {
          resolve({
            status: "failed",
            expected: params.initialGroups[grp.key].expected,
            actual: `觀測逾時（超過 ${grp.observationDeadlineMs}ms）`,
            evidence: [],
            reason: `${grp.key} 組超過觀測期限（${grp.observationDeadlineMs}ms）`,
            reproduce:
              ctx.faultMode === "drop-join-event" && grp.key === "livekit"
                ? "VERIFY_FAULT=drop-join-event bun run verify"
                : "bun run verify",
            alternatives: [],
            approval: "not_applicable",
          });
        }, grp.observationDeadlineMs);
      });
      const res = await Promise.race([grp.run(ctx), deadlinePromise]);
      res.actual = redactSecrets(res.actual, params.secrets);
      if (res.reason) res.reason = redactSecrets(res.reason, params.secrets);
      params.onGroupComplete(grp.key, res);
    } catch (err) {
      const msg = redactSecrets(
        err instanceof Error ? err.message : String(err),
        params.secrets,
      );
      params.onGroupComplete(grp.key, {
        status: "failed",
        expected: params.initialGroups[grp.key].expected,
        actual: `執行例外：${msg}`,
        evidence: [],
        reason: msg,
        reproduce: "bun run verify",
        alternatives: [],
        approval: "not_applicable",
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  return readyCache;
}
