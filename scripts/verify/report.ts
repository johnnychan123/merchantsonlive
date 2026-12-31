import fs from "node:fs";
import path from "node:path";
import type { EnvironmentSnapshot } from "./version";

export const GROUP_KEYS = [
  "runtime",
  "connectivity",
  "postgres",
  "redis",
  "realtime",
  "livekit",
] as const;

export type GroupKey = (typeof GROUP_KEYS)[number];
export type GroupStatus = "passed" | "failed" | "unverified";
export type ApprovalStatus =
  | "not_applicable"
  | "pending"
  | "approved"
  | "rejected";

export interface GroupEvidence {
  runId: string;
  group: GroupKey;
  timestamp: string;
  assertion: string;
  observed: Record<string, string | number | boolean | null>;
}

export interface GroupResult {
  status: GroupStatus;
  expected: string;
  actual: string;
  evidence: GroupEvidence[];
  reason: string | null;
  reproduce: string | null;
  alternatives: string[];
  approval: ApprovalStatus;
}

export interface VerificationRun {
  runId: string;
  versionId: string;
  revision: string | null;
  environmentId: string;
  environment: EnvironmentSnapshot;
  startedAt: string;
  finishedAt: string | null;
  blocker: string | null;
  groups: Record<GroupKey, GroupResult>;
  ready: boolean;
}

const UUID_V4_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

const GROUP_EXPECTATIONS: Record<GroupKey, string> = {
  runtime: "Bun 1.3.5 在直接與建置兩種模式下反射並注入 NestJS ProbeService",
  connectivity: "隔離瀏覽器從 React 檢查頁呼叫 API，API 停啟 3 次皆於 10 秒內偵測並原頁重試復原",
  postgres: "空白庫 TypeORM 遷移、重跑零待辦、控制列提交與交易刻意回滾外讀為 0 筆",
  redis: "Redis 單次 SET NX EX 2 立即讀回、具正剩餘期限、2 至 5 秒內自然過期",
  realtime: "Socket.IO /verify 授權連線、意外中斷底層傳輸後原客戶端 15 秒內重連並只採計重連後新訊息",
  livekit: "瀏覽器以限房只能訂閱憑證入房、30 秒內驗簽收到 participant_joined 且拒絕改動副本",
};

const STATUS_ZH: Record<GroupStatus, string> = {
  passed: "通過",
  failed: "失敗",
  unverified: "未驗證",
};

export function redactSecrets(input: string, secrets: string[] = []): string {
  let out = input;
  for (const s of secrets) {
    if (s && s.length >= 4) {
      out = out.split(s).join("[REDACTED]");
    }
  }
  // Redact DSNs with credentials (postgres://user:pass@, redis://:pass@)
  out = out.replace(/([a-z][a-z0-9+.-]*:\/\/)([^@\s/]+)@/gi, "$1[REDACTED]@");
  // Redact JWTs (three base64url segments starting with eyJ)
  out = out.replace(/eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{4,}/g, "[REDACTED]");
  // Redact Bearer tokens
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "$1[REDACTED]");
  return out;
}

export function createInitialRun(params: {
  runId: string;
  versionId: string;
  revision: string | null;
  environmentId: string;
  environment: EnvironmentSnapshot;
}): VerificationRun {
  const groups = {} as Record<GroupKey, GroupResult>;
  for (const key of GROUP_KEYS) {
    groups[key] = {
      status: "unverified",
      expected: GROUP_EXPECTATIONS[key],
      actual: "未執行",
      evidence: [],
      reason: "尚未完成本組驗證",
      reproduce: "bun run verify",
      alternatives: [],
      approval: "not_applicable",
    };
  }
  return {
    runId: params.runId,
    versionId: params.versionId,
    revision: params.revision,
    environmentId: params.environmentId,
    environment: params.environment,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    blocker: null,
    groups,
    ready: false,
  };
}

export function finalizeRun(
  run: VerificationRun,
  opts: { blocker: string | null; secrets?: string[] },
): VerificationRun {
  const copy: VerificationRun = structuredClone(run);
  const secrets = opts.secrets ?? [];
  if (opts.blocker) {
    copy.blocker = redactSecrets(opts.blocker, secrets);
    copy.finishedAt = null;
    copy.ready = false;
    return copy;
  }

  copy.blocker = null;
  const now = new Date();
  const startMs = Date.parse(copy.startedAt);
  copy.finishedAt =
    Number.isFinite(startMs) && now.getTime() < startMs
      ? copy.startedAt
      : now.toISOString();

  const allPassed = GROUP_KEYS.every((k) => copy.groups[k]?.status === "passed");
  const hasFault = copy.environment.faultMode !== null;
  copy.ready = allPassed && !hasFault;
  return copy;
}

export function computeExitCode(run: VerificationRun): 0 | 1 | 2 {
  if (run.finishedAt === null || run.blocker !== null) {
    return 2;
  }
  if (GROUP_KEYS.some((k) => run.groups[k]?.status === "failed")) {
    return 1;
  }
  if (GROUP_KEYS.some((k) => run.groups[k]?.status === "unverified")) {
    return 2;
  }
  if (run.ready && run.environment.faultMode === null) {
    return 0;
  }
  return 2;
}

export function validateVerificationRun(input: unknown): {
  valid: boolean;
  errors: string[];
} {
  const errors: string[] = [];
  if (typeof input !== "object" || input === null) {
    return { valid: false, errors: ["報告不是物件"] };
  }
  const run = input as Partial<VerificationRun>;

  if (typeof run.runId !== "string" || !UUID_V4_RE.test(run.runId)) {
    errors.push("runId 必須為小寫 UUID v4");
  }
  if (typeof run.versionId !== "string" || !SHA256_RE.test(run.versionId)) {
    errors.push("versionId 必須為小寫 SHA-256");
  }
  if (typeof run.environmentId !== "string" || !SHA256_RE.test(run.environmentId)) {
    errors.push("environmentId 必須為小寫 SHA-256");
  }
  const startMs = typeof run.startedAt === "string" ? Date.parse(run.startedAt) : NaN;
  if (!Number.isFinite(startMs)) {
    errors.push("startedAt 必須為有效 ISO 8601 時間");
  }
  if (run.finishedAt !== null) {
    const endMs = typeof run.finishedAt === "string" ? Date.parse(run.finishedAt) : NaN;
    if (!Number.isFinite(endMs)) {
      errors.push("finishedAt 必須為 null 或有效 ISO 8601 時間");
    } else if (Number.isFinite(startMs) && endMs < startMs) {
      errors.push("finishedAt 不得早於 startedAt");
    }
  }

  if (run.finishedAt === null && run.ready === true) {
    errors.push("未完成快照不得將 ready 設為 true");
  }
  if (run.blocker !== null && run.blocker !== undefined) {
    if (typeof run.blocker !== "string" || run.blocker.trim().length === 0) {
      errors.push("blocker 必須為 null 或非空字串");
    }
    if (run.finishedAt !== null) {
      errors.push("已完成輪次（finishedAt 非空）不得同時帶有 blocker");
    }
    if (run.ready === true) {
      errors.push("存在 blocker 時不得將 ready 設為 true");
    }
  }

  if (typeof run.groups !== "object" || run.groups === null) {
    errors.push("缺少 groups 欄位");
    return { valid: false, errors };
  }

  const groupEntries = Object.keys(run.groups);
  if (
    groupEntries.length !== GROUP_KEYS.length ||
    !GROUP_KEYS.every((k) => k in run.groups!)
  ) {
    errors.push(`groups 必須恰好包含固定六鍵：${GROUP_KEYS.join(", ")}`);
  }

  const VALID_STATUSES = new Set<GroupStatus>(["passed", "failed", "unverified"]);
  const VALID_APPROVALS = new Set<ApprovalStatus>([
    "not_applicable",
    "pending",
    "approved",
    "rejected",
  ]);

  let allPassed = true;
  for (const key of GROUP_KEYS) {
    const g = run.groups[key];
    if (!g) {
      allPassed = false;
      continue;
    }
    if (!VALID_STATUSES.has(g.status)) {
      errors.push(`${key}: status 必須為 passed、failed 或 unverified`);
      allPassed = false;
    } else if (g.status !== "passed") {
      allPassed = false;
    }
    if (!VALID_APPROVALS.has(g.approval)) {
      errors.push(`${key}: approval 必須為 not_applicable、pending、approved 或 rejected`);
    }
    if (!g.expected || !g.actual) {
      errors.push(`${key}: expected 與 actual 不可為空`);
    }
    if (!Array.isArray(g.alternatives)) {
      errors.push(`${key}: alternatives 必須為陣列`);
    } else {
      const nonEmptyAlts = g.alternatives.filter(
        (alt) => typeof alt === "string" && alt.trim().length > 0,
      );
      if (
        g.approval === "pending" ||
        g.approval === "approved" ||
        g.approval === "rejected"
      ) {
        if (nonEmptyAlts.length < 1) {
          errors.push(`${key}: 已確認不相容（approval=${g.approval}）時 alternatives 不得為空`);
        }
      } else if (g.approval === "not_applicable" && nonEmptyAlts.length > 0) {
        errors.push(`${key}: 填寫替代方案時 approval 須為 pending、approved 或 rejected`);
      }
    }
    if (!Array.isArray(g.evidence)) {
      errors.push(`${key}: evidence 必須為陣列`);
    } else {
      for (const ev of g.evidence) {
        if (ev.runId !== run.runId || ev.group !== key) {
          errors.push(`${key}: 證據歸屬 runId 或 group 不符（禁止混用跨輪證據）`);
        }
      }
    }
    if (g.status === "passed") {
      if (!Array.isArray(g.evidence) || g.evidence.length < 1) {
        errors.push(`${key}: passed 至少須有 1 筆本輪證據`);
      }
      if (g.approval !== "not_applicable") {
        errors.push(`${key}: passed 之 approval 必須為 not_applicable`);
      }
    } else if (VALID_STATUSES.has(g.status)) {
      if (!g.reason || !g.reason.trim()) {
        errors.push(`${key}: ${g.status} 必須填寫 reason`);
      }
      if (!g.reproduce || !g.reproduce.trim()) {
        errors.push(`${key}: ${g.status} 必須填寫 reproduce`);
      }
      if (g.status === "unverified" && !g.actual.includes("未執行")) {
        errors.push(`${key}: unverified 之 actual 須明示「未執行」`);
      }
    }
  }

  if (run.ready === true) {
    if (!allPassed) {
      errors.push("僅六組全為 passed 時 ready 才可為 true（核准紀錄不可取代通過）");
    }
    if (run.environment?.faultMode !== null && run.environment?.faultMode !== undefined) {
      errors.push("故障模式輪次不得放行（ready 必須為 false）");
    }
  }

  return { valid: errors.length === 0, errors };
}

export function renderSummary(run: VerificationRun): string {
  const lines: string[] = [];
  lines.push("===== 多商戶直播帶貨平台｜相容性驗證報告摘要 =====");
  lines.push(`輪次識別 (runId)：${run.runId}`);
  lines.push(`版本摘要 (versionId)：${run.versionId}`);
  lines.push(`Git 修訂 (revision)：${run.revision ?? "無（非 Git 工作區）"}`);
  lines.push(`環境摘要 (environmentId)：${run.environmentId}`);
  lines.push(`故障模式 (faultMode)：${run.environment.faultMode ?? "無（正常模式）"}`);
  lines.push(`開始時間：${run.startedAt}`);
  lines.push(`完成時間：${run.finishedAt ?? "未完成"}`);
  lines.push(`可進入業務開發 (ready)：${run.ready ? "是" : "否"}`);
  if (run.blocker) {
    lines.push(`受阻原因 (blocker)：${run.blocker}`);
  }
  lines.push("");
  lines.push("各組結果：");
  for (const key of GROUP_KEYS) {
    const g = run.groups[key];
    lines.push(`- [${STATUS_ZH[g.status]}] ${key}`);
    lines.push(`  預期：${g.expected}`);
    lines.push(`  實際：${g.actual}`);
    lines.push(`  證據筆數：${g.evidence.length}`);
    if (g.reason) lines.push(`  原因：${g.reason}`);
    if (g.reproduce) lines.push(`  重現方式：${g.reproduce}`);
    if (g.alternatives.length > 0) {
      lines.push(`  替代方案：${g.alternatives.join("；")}`);
    }
    lines.push(`  核准狀態：${g.approval}`);
  }
  lines.push("");
  lines.push("說明：本摘要僅供閱讀，最終放行依據為同目錄之 report.json。");
  return `${lines.join("\n")}\n`;
}

function ensurePrivateDir(dirPath: string): void {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  }
  fs.chmodSync(dirPath, 0o700);
}

function atomicWritePrivate(filePath: string, content: string): void {
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  const fd = fs.openSync(tmpPath, "wx", 0o600);
  try {
    fs.writeSync(fd, content, undefined, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, filePath);
}

export function writeSnapshot(runDir: string, run: VerificationRun): void {
  ensurePrivateDir(runDir);
  const reportPath = path.join(runDir, "report.json");
  const snapshot: VerificationRun = {
    ...run,
    finishedAt: null,
    ready: false,
  };
  atomicWritePrivate(reportPath, `${JSON.stringify(snapshot, null, 2)}\n`);
}

export function publishFinalReport(runDir: string, run: VerificationRun): void {
  const check = validateVerificationRun(run);
  if (!check.valid) {
    throw new Error(`報告格式不符規格：${check.errors.join("; ")}`);
  }
  ensurePrivateDir(runDir);
  // Write summary.txt FIRST from the exact same VerificationRun object, then atomically publish report.json
  const summaryText = renderSummary(run);
  atomicWritePrivate(path.join(runDir, "summary.txt"), summaryText);
  atomicWritePrivate(
    path.join(runDir, "report.json"),
    `${JSON.stringify(run, null, 2)}\n`,
  );
}

export function evaluatePairReports(
  first: VerificationRun,
  second: VerificationRun,
): { ok: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const v1 = validateVerificationRun(first);
  const v2 = validateVerificationRun(second);
  if (!v1.valid) reasons.push(`第一輪報告無效：${v1.errors.join("; ")}`);
  if (!v2.valid) reasons.push(`第二輪報告無效：${v2.errors.join("; ")}`);
  if (first.runId === second.runId) {
    reasons.push("兩輪 runId 相同，不可重複採計同一輪報告");
  }
  if (first.finishedAt === null || second.finishedAt === null) {
    reasons.push("包含未完成或受阻輪次，不得計入連跑");
  }
  if (!first.ready || !second.ready) {
    reasons.push("兩輪皆須完成且六組全數通過（ready=true）");
  }
  if (first.versionId !== second.versionId) {
    reasons.push("兩輪專案版本摘要（versionId）不一致");
  }
  if (first.environmentId !== second.environmentId) {
    reasons.push("兩輪環境摘要（environmentId）不一致");
  }
  return { ok: reasons.length === 0, reasons };
}
