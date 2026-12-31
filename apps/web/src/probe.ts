import {
  PROBE_ENDPOINT,
  PROBE_TIMEOUT_MS,
  probeResultSchema,
  type CheckId,
  type ProbeAttempt,
  type ProbeAttemptState,
  type ProbeFailureReason,
  type ProbeStatus,
} from "@mol/contracts";

export interface ParsedProbeOutcome {
  state: Exclude<ProbeAttemptState, "idle" | "pending" | "timeout">;
  status?: ProbeStatus;
  reason?: ProbeFailureReason;
}

export function createInitialProbeAttempt(): ProbeAttempt {
  return {
    checkId: null,
    startedAt: null,
    deadline: null,
    state: "idle",
  };
}

export function parseProbeHttpResponse(
  httpStatus: number,
  rawBody: string,
  expectedCheckId: CheckId,
): ParsedProbeOutcome {
  if (httpStatus === 400) {
    return { state: "invalid", reason: "HTTP_400" };
  }
  if (httpStatus === 502) {
    return { state: "offline", reason: "HTTP_502" };
  }
  if (httpStatus !== 200) {
    return { state: "offline", reason: "HTTP_ERROR" };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawBody);
  } catch {
    return { state: "invalid", reason: "INVALID_JSON" };
  }

  const parsed = probeResultSchema.safeParse(parsedJson);
  if (!parsed.success) {
    return { state: "invalid", reason: "INVALID_SCHEMA" };
  }

  if (parsed.data.checkId !== expectedCheckId) {
    return { state: "invalid", reason: "CHECK_ID_MISMATCH" };
  }

  if (parsed.data.status === "available") {
    return { state: "available", status: "available" };
  }

  return {
    state: "unavailable",
    status: "unavailable",
    reason: "API_UNAVAILABLE",
  };
}

export function getProbeStateLabel(state: ProbeAttemptState): string {
  switch (state) {
    case "idle":
      return "尚未檢查";
    case "pending":
      return "檢查中";
    case "available":
      return "前後端互通：可用";
    case "unavailable":
      return "前後端互通：不可用";
    case "offline":
      return "連線失敗";
    case "invalid":
      return "回覆無效";
    case "timeout":
      return "逾時";
  }
}

export function getProbeReasonLabel(reason?: ProbeFailureReason): string | null {
  if (!reason) return null;
  switch (reason) {
    case "API_UNAVAILABLE":
      return "後端目前停止受理新請求。";
    case "HTTP_400":
      return "檢查參數未通過後端驗證。";
    case "HTTP_502":
      return "開發代理無法連線至後端服務。";
    case "HTTP_ERROR":
      return "後端回傳非預期狀態碼。";
    case "NETWORK_ERROR":
      return "無法連線至後端服務。";
    case "INVALID_JSON":
      return "後端回覆不是有效的 JSON 格式。";
    case "INVALID_SCHEMA":
      return "後端回覆缺少必要欄位或格式不符契約。";
    case "CHECK_ID_MISMATCH":
      return "後端回覆的檢查識別與本次請求不符。";
    case "TIMEOUT":
      return "等待後端回覆已滿 10 秒，已終止本次等待。";
  }
}

export interface ProbeManagerDeps {
  fetchFn?: typeof fetch;
  nowFn?: () => number;
  setTimeoutFn?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (id: ReturnType<typeof setTimeout>) => void;
  generateCheckId?: () => CheckId;
  onStateChange: (attempt: ProbeAttempt) => void;
}

export interface ProbeManager {
  getAttempt(): ProbeAttempt;
  start(): Promise<ProbeAttempt>;
  dispose(): void;
}

export function generateDefaultCheckId(): CheckId {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID() as CheckId;
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  // RFC 4122 version 4 and variant 1 bits
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}` as CheckId;
}

export function createProbeManager(deps: ProbeManagerDeps): ProbeManager {
  const fetchFn = deps.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
  const nowFn = deps.nowFn ?? (() => performance.now());
  const setTimeoutFn =
    deps.setTimeoutFn ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
  const clearTimeoutFn =
    deps.clearTimeoutFn ?? ((id) => globalThis.clearTimeout(id));
  const generateCheckId = deps.generateCheckId ?? generateDefaultCheckId;

  let current: ProbeAttempt = createInitialProbeAttempt();
  let activeCheckId: CheckId | null = null;
  let activeController: AbortController | null = null;
  let activeTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const commit = (next: ProbeAttempt): ProbeAttempt => {
    current = next;
    if (!disposed) {
      deps.onStateChange(next);
    }
    return next;
  };

  const cleanupInFlight = () => {
    if (activeTimer !== null) {
      clearTimeoutFn(activeTimer);
      activeTimer = null;
    }
    if (activeController !== null) {
      activeController.abort();
      activeController = null;
    }
  };

  const start = async (): Promise<ProbeAttempt> => {
    cleanupInFlight();

    const checkId = generateCheckId();
    const startedAt = nowFn();
    const deadline = startedAt + PROBE_TIMEOUT_MS;
    const controller = new AbortController();

    activeCheckId = checkId;
    activeController = controller;

    commit({
      checkId,
      startedAt,
      deadline,
      state: "pending",
    });

    const isStillPending = () =>
      !disposed && activeCheckId === checkId && current.state === "pending";

    activeTimer = setTimeoutFn(() => {
      if (!isStillPending()) return;
      activeTimer = null;
      controller.abort();
      commit({
        checkId,
        startedAt,
        deadline,
        state: "timeout",
        reason: "TIMEOUT",
      });
    }, PROBE_TIMEOUT_MS);

    try {
      const response = await fetchFn(
        `${PROBE_ENDPOINT}?checkId=${encodeURIComponent(checkId)}`,
        {
          method: "GET",
          cache: "no-store",
          headers: { Accept: "application/json" },
          signal: controller.signal,
        },
      );
      const rawBody = await response.text();

      if (!isStillPending()) {
        return current;
      }

      if (activeTimer !== null) {
        clearTimeoutFn(activeTimer);
        activeTimer = null;
      }

      // Enforce deadline even if timer delivery was delayed
      if (nowFn() >= deadline) {
        return commit({
          checkId,
          startedAt,
          deadline,
          state: "timeout",
          reason: "TIMEOUT",
        });
      }

      const outcome = parseProbeHttpResponse(response.status, rawBody, checkId);
      return commit({
        checkId,
        startedAt,
        deadline,
        status: outcome.status,
        state: outcome.state,
        reason: outcome.reason,
      });
    } catch {
      if (!isStillPending()) {
        return current;
      }

      if (activeTimer !== null) {
        clearTimeoutFn(activeTimer);
        activeTimer = null;
      }

      if (nowFn() >= deadline) {
        return commit({
          checkId,
          startedAt,
          deadline,
          state: "timeout",
          reason: "TIMEOUT",
        });
      }

      return commit({
        checkId,
        startedAt,
        deadline,
        state: "offline",
        reason: "NETWORK_ERROR",
      });
    }
  };

  return {
    getAttempt: () => current,
    start,
    dispose: () => {
      disposed = true;
      activeCheckId = null;
      cleanupInFlight();
    },
  };
}
