import { describe, expect, test } from "bun:test";
import {
  computeExitCode,
  createInitialRun,
  evaluatePairReports,
  finalizeRun,
  renderSummary,
  validateVerificationRun,
  type GroupKey,
  type VerificationRun,
} from "../../scripts/verify/report";
import type { EnvironmentSnapshot } from "../../scripts/verify/version";

const SAMPLE_ENV: EnvironmentSnapshot = {
  platform: "linux",
  arch: "x64",
  bunVersion: "1.3.5",
  podmanVersion: "4.9.3",
  podmanRootless: true,
  composeProvider: "/usr/libexec/docker/cli-plugins/docker-compose",
  composeVersion: "v5.0.0",
  browserVersion: "136.0.7103.25",
  images: {
    bun: "docker.io/oven/bun:1.3.5-debian@sha256:b5cf5ca5dc3e2a02d805802ba089401c4beabf597daabbf35a17b8e82dc2f7bc",
    playwright: "mcr.microsoft.com/playwright:v1.52.0-noble@sha256:891f067b28ce2b6ee763aca5ec49b16cede0c87eb35bf01c4f2d86d52cbf3af7",
    postgres: "docker.io/library/postgres:19-alpine@sha256:6b82e2d3451fb17269ec8993e3aaad8e02f8d729c8c207a0a3cb83a3e938b6b8",
    redis: "docker.io/library/redis:7-alpine@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe",
    livekit: "docker.io/livekit/livekit-server:v1.8.4@sha256:07431479ff3a6be9ba3688534d70ecde132d56bca220584f0c9fff9c167c6589",
  },
  faultMode: null,
  notes: [],
};

const VERSION_A = "a".repeat(64);
const VERSION_B = "b".repeat(64);
const ENV_A = "1".repeat(64);
const ENV_B = "2".repeat(64);

function makePassingRun(overrides?: Partial<{
  runId: string;
  versionId: string;
  environmentId: string;
}>): VerificationRun {
  const runId = overrides?.runId ?? crypto.randomUUID();
  const run = createInitialRun({
    runId,
    versionId: overrides?.versionId ?? VERSION_A,
    revision: null,
    environmentId: overrides?.environmentId ?? ENV_A,
    environment: SAMPLE_ENV,
  });
  const keys: GroupKey[] = [
    "runtime",
    "connectivity",
    "postgres",
    "redis",
    "realtime",
    "livekit",
  ];
  for (const k of keys) {
    run.groups[k] = {
      status: "passed",
      expected: `${k} 預期`,
      actual: `${k} 實測通過`,
      evidence: [
        {
          runId,
          group: k,
          timestamp: new Date().toISOString(),
          assertion: `${k}:verified`,
          observed: { ok: true },
        },
      ],
      reason: null,
      reproduce: null,
      alternatives: [],
      approval: "not_applicable",
    };
  }
  return finalizeRun(run, { blocker: null });
}

describe("Verification Report Contract & Exit-Code Precedence (US3 T033)", () => {
  test("passing, failing, unverified, and blocked samples yield exact ready & exit codes", () => {
    // 1. All 6 passed -> ready: true, exit 0
    const passRun = makePassingRun();
    expect(validateVerificationRun(passRun).valid).toBe(true);
    expect(passRun.ready).toBe(true);
    expect(computeExitCode(passRun)).toBe(0);
    expect(renderSummary(passRun)).toContain("通過");

    // 2. One failed + one unverified -> failure takes precedence over unverified (exit 1, ready: false)
    const failAndUnver = makePassingRun();
    failAndUnver.groups.livekit = {
      status: "failed",
      expected: "30 秒內收到 participant_joined",
      actual: "30 秒內未收到通知",
      evidence: [
        {
          runId: failAndUnver.runId,
          group: "livekit",
          timestamp: new Date().toISOString(),
          assertion: "webhook_received",
          observed: { count: 0 },
        },
      ],
      reason: "入房通知逾時未送達",
      reproduce: "VERIFY_FAULT=drop-join-event bun run verify",
      alternatives: ["改用其他 WebRTC SFU 並提交 ADR 核准"],
      approval: "approved", // approval MUST NOT turn failed into passed/ready!
    };
    failAndUnver.groups.redis = {
      status: "unverified",
      expected: "Redis 鍵 2 秒自然過期",
      actual: "未執行",
      evidence: [],
      reason: "缺少測試 Redis 服務",
      reproduce: "bun run verify",
      alternatives: [],
      approval: "not_applicable",
    };
    const finFail = finalizeRun(failAndUnver, { blocker: null });
    expect(finFail.ready).toBe(false);
    expect(computeExitCode(finFail)).toBe(1);
    expect(validateVerificationRun(finFail).valid).toBe(true);
    const failSummary = renderSummary(finFail);
    expect(failSummary).toContain("失敗");
    expect(failSummary).toContain("未驗證");
    expect(failSummary).toContain("approved");

    // 3. No failed, one unverified -> ready: false, exit 2
    const unverOnly = makePassingRun();
    unverOnly.groups.livekit = {
      status: "unverified",
      expected: "LiveKit 限房入房與通知",
      actual: "未執行",
      evidence: [],
      reason: "缺少 LiveKit 測試服務",
      reproduce: "VERIFY_FAULT=missing-livekit bun run verify",
      alternatives: [],
      approval: "not_applicable",
    };
    const finUnver = finalizeRun(unverOnly, { blocker: null });
    expect(finUnver.ready).toBe(false);
    expect(computeExitCode(finUnver)).toBe(2);

    // 4. Blocker overrides even a failed group -> finishedAt=null, ready=false, exit 2
    const blockedFail = finalizeRun(failAndUnver, {
      blocker: "清理階段失敗，殘留本輪容器",
    });
    expect(blockedFail.finishedAt).toBeNull();
    expect(blockedFail.ready).toBe(false);
    expect(computeExitCode(blockedFail)).toBe(2);
    expect(renderSummary(blockedFail)).toContain("受阻原因");
  });

  test("validator rejects missing group, cross-run evidence, missing reproduce, approval-as-pass, incomplete ready=true", () => {
    // Missing group
    const missingGroup = makePassingRun();
    delete (missingGroup.groups as Partial<typeof missingGroup.groups>).livekit;
    expect(validateVerificationRun(missingGroup).valid).toBe(false);

    // Cross-run evidence
    const crossRun = makePassingRun();
    crossRun.groups.postgres.evidence[0]!.runId = crypto.randomUUID();
    expect(validateVerificationRun(crossRun).valid).toBe(false);

    // Missing reproduce on failed group
    const noRepro = makePassingRun();
    noRepro.groups.redis = {
      status: "failed",
      expected: "TTL 過期",
      actual: "未過期",
      evidence: [],
      reason: "TTL 異常",
      reproduce: null,
      alternatives: [],
      approval: "not_applicable",
    };
    noRepro.ready = false;
    expect(validateVerificationRun(noRepro).valid).toBe(false);

    // Approval cannot replace passing (ready: true while group failed+approved)
    const fakeReady = makePassingRun();
    fakeReady.groups.livekit = {
      status: "failed",
      expected: "入房",
      actual: "失敗",
      evidence: [],
      reason: "失敗",
      reproduce: "bun run verify",
      alternatives: ["方案 A"],
      approval: "approved",
    };
    fakeReady.ready = true;
    expect(validateVerificationRun(fakeReady).valid).toBe(false);

    // Incomplete snapshot cannot be ready=true
    const incReady = makePassingRun();
    incReady.finishedAt = null;
    incReady.ready = true;
    expect(validateVerificationRun(incReady).valid).toBe(false);

    // Invalid group status enum rejected
    const badStatus = makePassingRun();
    (badStatus.groups.redis as { status: string }).status = "skipped";
    badStatus.ready = false;
    expect(validateVerificationRun(badStatus).valid).toBe(false);

    // Invalid approval enum rejected
    const badApproval = makePassingRun();
    badApproval.groups.redis = {
      status: "failed",
      expected: "TTL",
      actual: "fail",
      evidence: [],
      reason: "fail",
      reproduce: "bun run verify",
      alternatives: ["alt"],
      approval: "waived" as unknown as "pending",
    };
    badApproval.ready = false;
    expect(validateVerificationRun(badApproval).valid).toBe(false);

    // Confirmed incompatibility (approval in pending/approved/rejected) MUST have non-empty alternatives
    const emptyAltPending = makePassingRun();
    emptyAltPending.groups.postgres = {
      status: "failed",
      expected: "migration",
      actual: "failed",
      evidence: [],
      reason: "incompatible",
      reproduce: "bun run verify",
      alternatives: [],
      approval: "pending",
    };
    emptyAltPending.ready = false;
    expect(validateVerificationRun(emptyAltPending).valid).toBe(false);

    // Non-empty alternatives with approval=not_applicable rejected
    const altNotApplicable = makePassingRun();
    altNotApplicable.groups.postgres = {
      status: "failed",
      expected: "migration",
      actual: "failed",
      evidence: [],
      reason: "incompatible",
      reproduce: "bun run verify",
      alternatives: ["Prisma"],
      approval: "not_applicable",
    };
    altNotApplicable.ready = false;
    expect(validateVerificationRun(altNotApplicable).valid).toBe(false);

    // Finished run (finishedAt !== null) cannot also have a non-null blocker
    const finishedWithBlocker = makePassingRun();
    finishedWithBlocker.blocker = "清理異常";
    finishedWithBlocker.ready = false;
    expect(validateVerificationRun(finishedWithBlocker).valid).toBe(false);
  });

  test("evaluatePairReports requires two distinct completed passing runs of identical versionId and environmentId", () => {
    const r1 = makePassingRun({ versionId: VERSION_A, environmentId: ENV_A });
    const r2 = makePassingRun({ versionId: VERSION_A, environmentId: ENV_A });
    expect(evaluatePairReports(r1, r2).ok).toBe(true);

    // Same runId rejected
    expect(evaluatePairReports(r1, r1).ok).toBe(false);

    // Version mismatch rejected
    const rDiffVer = makePassingRun({ versionId: VERSION_B, environmentId: ENV_A });
    expect(evaluatePairReports(r1, rDiffVer).ok).toBe(false);

    // Environment mismatch rejected
    const rDiffEnv = makePassingRun({ versionId: VERSION_A, environmentId: ENV_B });
    expect(evaluatePairReports(r1, rDiffEnv).ok).toBe(false);

    // Incomplete run rejected
    const rBlocked = finalizeRun(makePassingRun(), { blocker: "清理未確認" });
    expect(evaluatePairReports(r1, rBlocked).ok).toBe(false);
  });
});
