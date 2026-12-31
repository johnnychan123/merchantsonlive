import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  computeExitCode,
  createInitialRun,
  evaluatePairReports,
  finalizeRun,
  publishFinalReport,
  redactSecrets,
  renderSummary,
  validateVerificationRun,
  writeSnapshot,
  type GroupKey,
  type VerificationRun,
} from "../../scripts/verify/report";
import {
  computeProjectVersion,
  collectEnvironmentSnapshot,
  workspaceHash,
} from "../../scripts/verify/version";
import {
  getRunMetaPath,
  verifyClean,
  writeRunMetadata,
} from "../../scripts/verify/clean";
import {
  executeGroupsWithIsolation,
  type GroupExecutionContext,
  type RegisteredGroup,
} from "../../scripts/verify/groups";
import { runVerification } from "../../scripts/verify/run";

const ROOT = path.resolve(import.meta.dir, "../..");

function makeAllPassedGroups(runId: string, run: VerificationRun): void {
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
      expected: `${k} passed`,
      actual: `${k} verified`,
      evidence: [
        {
          runId,
          group: k,
          timestamp: new Date().toISOString(),
          assertion: `${k}:ok`,
          observed: { ok: true },
        },
      ],
      reason: null,
      reproduce: null,
      alternatives: [],
      approval: "not_applicable",
    };
  }
}

describe("Verification Concurrency, Secrets, Cleanup & Retry Semantics (US3 T032)", () => {
  test("computeProjectVersion produces stable SHA-256 excluding artifacts/dist/node_modules", async () => {
    const v1 = await computeProjectVersion(ROOT);
    const v2 = await computeProjectVersion(ROOT);
    expect(v1.versionId).toMatch(/^[0-9a-f]{64}$/);
    expect(v1.versionId).toBe(v2.versionId);

    // Writing into .artifacts must NOT change versionId
    const tempArt = path.join(ROOT, ".artifacts/.version-test-ignore.tmp");
    fs.mkdirSync(path.dirname(tempArt), { recursive: true });
    fs.writeFileSync(tempArt, `noise-${Date.now()}`);
    try {
      const v3 = await computeProjectVersion(ROOT);
      expect(v3.versionId).toBe(v1.versionId);
    } finally {
      fs.rmSync(tempArt, { force: true });
    }
  });

  test("redactSecrets strips ephemeral credentials, JWTs, and DSNs from reports and summaries", () => {
    const secret1 = "ephemeral-pg-pass-99887766";
    const secret2 = "ephemeral-lk-secret-554433221100";
    const raw = `Error connecting postgres://user:${secret1}@postgres:5432/db bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.sig123 key=${secret2}`;
    const cleaned = redactSecrets(raw, [secret1, secret2]);
    expect(cleaned).not.toContain(secret1);
    expect(cleaned).not.toContain(secret2);
    expect(cleaned).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(cleaned).toContain("[REDACTED]");
  });

  test("all 6 groups passed + unconfirmed cleanup preserves observations, sets finishedAt=null, ready=false, exit 2", async () => {
    const runId = crypto.randomUUID();
    const version = await computeProjectVersion(ROOT);
    const envSnap = await collectEnvironmentSnapshot(null);
    const run = createInitialRun({
      runId,
      versionId: version.versionId,
      revision: version.revision,
      environmentId: envSnap.environmentId,
      environment: envSnap.environment,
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
        expected: `${k} passed`,
        actual: `${k} verified`,
        evidence: [
          {
            runId,
            group: k,
            timestamp: new Date().toISOString(),
            assertion: `${k}:ok`,
            observed: { ok: true },
          },
        ],
        reason: null,
        reproduce: null,
        alternatives: [],
        approval: "not_applicable",
      };
    }

    const blocked = finalizeRun(run, {
      blocker: "清理階段仍有 1 個本輪容器未能釋放",
    });
    expect(blocked.finishedAt).toBeNull();
    expect(blocked.ready).toBe(false);
    expect(blocked.blocker).toContain("清理");
    expect(blocked.groups.livekit.status).toBe("passed");
    expect(computeExitCode(blocked)).toBe(2);
    expect(validateVerificationRun(blocked).valid).toBe(true);
    expect(renderSummary(blocked)).toContain("受阻原因");
  });

  test("collectEnvironmentSnapshot detects browser version and reports null + note when missing (T056)", async () => {
    const missing = await collectEnvironmentSnapshot(null, {
      browserExecutablePath: "/nonexistent/chromium-missing-binary",
    });
    expect(missing.environment.browserVersion).toBeNull();
    expect(missing.environment.notes.some((n) => n.includes("Chromium"))).toBe(true);

    const detected = await collectEnvironmentSnapshot(null);
    if (detected.environment.browserVersion !== null) {
      expect(detected.environment.browserVersion).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
    }
  });

  test("executeGroupsWithIsolation isolates unready services and enforces observationDeadlineMs (T051)", async () => {
    const runId = crypto.randomUUID();
    const version = await computeProjectVersion(ROOT);
    const envSnap = await collectEnvironmentSnapshot(null);
    const run = createInitialRun({
      runId,
      versionId: version.versionId,
      revision: version.revision,
      environmentId: envSnap.environmentId,
      environment: envSnap.environment,
    });

    const stubGroups: RegisteredGroup[] = [
      {
        key: "runtime",
        requiredServices: ["api"],
        readinessTimeoutMs: 100,
        observationDeadlineMs: 500,
        run: async () => ({
          status: "passed",
          expected: "runtime ok",
          actual: "runtime passed",
          evidence: [{ runId, group: "runtime", timestamp: new Date().toISOString(), assertion: "ok", observed: {} }],
          reason: null,
          reproduce: null,
          alternatives: [],
          approval: "not_applicable",
        }),
      },
      {
        key: "redis",
        requiredServices: ["api", "redis"],
        readinessTimeoutMs: 100,
        observationDeadlineMs: 500,
        run: async () => {
          throw new Error("should not execute when redis is unready");
        },
      },
      {
        key: "postgres",
        requiredServices: ["api", "postgres"],
        readinessTimeoutMs: 100,
        observationDeadlineMs: 60,
        run: async () => {
          await Bun.sleep(300);
          return {
            status: "passed",
            expected: "pg",
            actual: "too late",
            evidence: [],
            reason: null,
            reproduce: null,
            alternatives: [],
            approval: "not_applicable",
          };
        },
      },
    ];

    const readyCalls: Record<string, number> = {};
    await executeGroupsWithIsolation({
      groups: stubGroups,
      initialGroups: run.groups,
      ensureServiceReady: async (svc) => {
        readyCalls[svc] = (readyCalls[svc] ?? 0) + 1;
        return svc !== "redis";
      },
      buildContext: (grp): GroupExecutionContext => ({
        runId,
        projectName: "test",
        verifyToken: "tok",
        faultMode: null,
        composeProvider: "test",
        composeVersion: "test",
        podmanVersion: "test",
        observationDeadlineMs: grp.observationDeadlineMs,
        containers: { api: "a", browser: "b", livekit: null },
        stopApi: async () => {},
        startApiAndWaitReady: async () => true,
      }),
      isInterrupted: () => false,
      secrets: [],
      onGroupComplete: (key, res) => {
        run.groups[key] = res;
      },
    });

    // runtime ran and passed; redis was isolated as unverified; postgres timed out at observationDeadlineMs
    expect(run.groups.runtime.status).toBe("passed");
    expect(run.groups.redis.status).toBe("unverified");
    expect(run.groups.redis.actual).toContain("未執行");
    expect(run.groups.postgres.status).toBe("failed");
    expect(run.groups.postgres.reason).toContain("超過觀測期限");
    // api readiness was cached across all 3 groups
    expect(readyCalls.api).toBe(1);
  });

  test("runVerification handles concurrency lock, SIGINT interruption, control-data mismatch, cleanup failure + pair rejection, and write failure (T053)", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mol-verify-test-"));
    fs.writeFileSync(path.join(tmpRoot, "package.json"), JSON.stringify({ name: "tmp-ws" }));
    try {
      // 1. All 6 passed + cleanup failure -> preserves passed observations, exit 2, verify:pair rejects it
      const passOutcome = await runVerification(process.env, {
        rootDir: tmpRoot,
        cleanup: () => ({ ok: true, remaining: 0, errors: [] }),
        executeInEnvironment: async ({ runId, currentRun, saveSnapshot }) => {
          makeAllPassedGroups(runId, currentRun);
          saveSnapshot();
          return { controlIntact: true };
        },
      });
      expect(passOutcome.exitCode).toBe(0);
      expect(passOutcome.run?.ready).toBe(true);

      // Verify report directory contains ONLY report.json and summary.txt (T057)
      const passDirEntries = fs
        .readdirSync(path.join(tmpRoot, ".artifacts/compat", passOutcome.runId))
        .sort();
      expect(passDirEntries).toEqual(["report.json", "summary.txt"]);

      const cleanFailOutcome = await runVerification(process.env, {
        rootDir: tmpRoot,
        cleanup: () => ({ ok: false, remaining: 1, errors: ["container busy"] }),
        executeInEnvironment: async ({ runId, currentRun, saveSnapshot }) => {
          makeAllPassedGroups(runId, currentRun);
          saveSnapshot();
          return { controlIntact: true };
        },
      });
      expect(cleanFailOutcome.exitCode).toBe(2);
      expect(cleanFailOutcome.run?.finishedAt).toBeNull();
      expect(cleanFailOutcome.run?.ready).toBe(false);
      expect(cleanFailOutcome.run?.blocker).toContain("清理未能確認");
      expect(cleanFailOutcome.run?.groups.livekit.status).toBe("passed");
      expect(evaluatePairReports(passOutcome.run!, cleanFailOutcome.run!).ok).toBe(false);

      // 2. Control-data tamper / mismatch -> blocker, finishedAt=null, ready=false, exit 2
      const controlBad = await runVerification(process.env, {
        rootDir: tmpRoot,
        cleanup: () => ({ ok: true, remaining: 0, errors: [] }),
        executeInEnvironment: async ({ runId, currentRun, saveSnapshot }) => {
          makeAllPassedGroups(runId, currentRun);
          saveSnapshot();
          return { controlIntact: false };
        },
      });
      expect(controlBad.exitCode).toBe(2);
      expect(controlBad.run?.finishedAt).toBeNull();
      expect(controlBad.run?.ready).toBe(false);
      expect(controlBad.run?.blocker).toContain("控制資料");

      // 3. Concurrent run rejected while lock held (exit 2)
      let releaseFirst!: () => void;
      const firstReady = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let markInFlight!: () => void;
      const inFlight = new Promise<void>((resolve) => {
        markInFlight = resolve;
      });

      const firstRunPromise = runVerification(process.env, {
        rootDir: tmpRoot,
        cleanup: () => ({ ok: true, remaining: 0, errors: [] }),
        executeInEnvironment: async ({ runId, currentRun, saveSnapshot }) => {
          makeAllPassedGroups(runId, currentRun);
          saveSnapshot();
          markInFlight();
          await firstReady;
          return { controlIntact: true };
        },
      });
      await inFlight;
      const concurrent = await runVerification(process.env, {
        rootDir: tmpRoot,
        cleanup: () => ({ ok: true, remaining: 0, errors: [] }),
      });
      expect(concurrent.exitCode).toBe(2);
      expect(concurrent.run).toBeNull();
      releaseFirst();
      const firstDone = await firstRunPromise;
      expect(firstDone.exitCode).toBe(0);

      // 4. Signal interruption (SIGINT) preserves incomplete snapshot and exits 2
      const sigOutcome = await runVerification(process.env, {
        rootDir: tmpRoot,
        cleanup: () => ({ ok: true, remaining: 0, errors: [] }),
        executeInEnvironment: async ({ isInterrupted }) => {
          process.emit("SIGINT", "SIGINT");
          expect(isInterrupted()).toBe(true);
          return { controlIntact: true };
        },
      });
      expect(sigOutcome.exitCode).toBe(2);
      expect(sigOutcome.run?.finishedAt).toBeNull();
      expect(sigOutcome.run?.ready).toBe(false);
      expect(sigOutcome.run?.blocker).toContain("中斷");

      // 5. Report write failure preserves last incomplete snapshot (not ready=true) and exits 2
      const writeFailOutcome = await runVerification(process.env, {
        rootDir: tmpRoot,
        cleanup: () => ({ ok: true, remaining: 0, errors: [] }),
        publishFinal: () => {
          throw new Error("ENOSPC: simulated disk full");
        },
        executeInEnvironment: async ({ runId, currentRun, saveSnapshot }) => {
          makeAllPassedGroups(runId, currentRun);
          saveSnapshot();
          return { controlIntact: true };
        },
      });
      expect(writeFailOutcome.exitCode).toBe(2);
      expect(writeFailOutcome.run).toBeNull();
      const preserved = JSON.parse(
        fs.readFileSync(
          path.join(tmpRoot, ".artifacts/compat", writeFailOutcome.runId, "report.json"),
          "utf8",
        ),
      ) as VerificationRun;
      expect(preserved.finishedAt).toBeNull();
      expect(preserved.ready).toBe(false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 30_000);

  test("verify:clean rejects invalid runId, cross-workspace runId, completed run, and running lock (exit 2), while succeeding idempotently on stopped incomplete run without modifying report", async () => {
    // 1. Invalid runId -> exit 2
    const badId = await verifyClean("not-a-uuid", ROOT);
    expect(badId.exitCode).toBe(2);

    // 2. Non-existent runId -> exit 2
    const missingId = await verifyClean(crypto.randomUUID(), ROOT);
    expect(missingId.exitCode).toBe(2);

    // Use isolated temp workspace root so lock tests never interfere with real .artifacts/compat/.lock
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mol-clean-test-"));
    fs.writeFileSync(path.join(tmpRoot, "package.json"), JSON.stringify({ name: "tmp-clean" }));
    const runId = crypto.randomUUID();
    const runDir = path.join(tmpRoot, ".artifacts/compat", runId);
    const completedRunId = crypto.randomUUID();
    const completedDir = path.join(tmpRoot, ".artifacts/compat", completedRunId);
    const version = await computeProjectVersion(tmpRoot);
    const envSnap = await collectEnvironmentSnapshot(null);
    const run: VerificationRun = finalizeRun(
      createInitialRun({
        runId,
        versionId: version.versionId,
        revision: version.revision,
        environmentId: envSnap.environmentId,
        environment: envSnap.environment,
      }),
      { blocker: "測試中斷未完成" },
    );

    try {
      writeSnapshot(runDir, run);
      const beforeReport = fs.readFileSync(path.join(runDir, "report.json"), "utf8");
      const wsHash = workspaceHash(tmpRoot);
      writeRunMetadata(tmpRoot, {
        runId,
        workspaceHash: wsHash,
        projectName: `mol-verify-${runId.slice(0, 8)}`,
        status: "stopped",
      });

      // Confirm no meta.json exists inside .artifacts/compat/<runId>/ (T057)
      expect(fs.readdirSync(runDir)).toEqual(["report.json"]);

      // 3. Active running lock for this runId -> exit 2
      const lockPath = path.join(tmpRoot, ".artifacts/compat/.lock");
      fs.writeFileSync(
        lockPath,
        JSON.stringify({ pid: process.pid, runId, startedAt: new Date().toISOString() }),
        { mode: 0o600 },
      );
      const activeLocked = await verifyClean(runId, tmpRoot);
      expect(activeLocked.exitCode).toBe(2);
      fs.rmSync(lockPath, { force: true });

      // 4. Stopped incomplete run in this workspace -> succeeds twice (idempotent), report untouched!
      const c1 = await verifyClean(runId, tmpRoot);
      expect(c1.exitCode).toBe(0);
      const c2 = await verifyClean(runId, tmpRoot);
      expect(c2.exitCode).toBe(0);
      const afterReport = fs.readFileSync(path.join(runDir, "report.json"), "utf8");
      expect(afterReport).toBe(beforeReport);

      // 5. Completed run (finishedAt !== null) -> exit 2
      const compRun = createInitialRun({
        runId: completedRunId,
        versionId: version.versionId,
        revision: version.revision,
        environmentId: envSnap.environmentId,
        environment: envSnap.environment,
      });
      makeAllPassedGroups(completedRunId, compRun);
      publishFinalReport(completedDir, finalizeRun(compRun, { blocker: null }));
      writeRunMetadata(tmpRoot, {
        runId: completedRunId,
        workspaceHash: wsHash,
        projectName: `mol-verify-${completedRunId.slice(0, 8)}`,
        status: "cleaned",
      });
      const completedRes = await verifyClean(completedRunId, tmpRoot);
      expect(completedRes.exitCode).toBe(2);

      // 6. Cross-workspace meta -> exit 2
      fs.writeFileSync(
        getRunMetaPath(tmpRoot, runId),
        JSON.stringify({
          runId,
          workspaceHash: "deadbeefcafe",
          projectName: `mol-verify-${runId.slice(0, 8)}`,
          status: "stopped",
        }),
        { mode: 0o600 },
      );
      const cross = await verifyClean(runId, tmpRoot);
      expect(cross.exitCode).toBe(2);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 20_000);

  test("invalid VERIFY_FAULT or VERIFY_FAULT on verify:pair exits 2", () => {
    const badVerify = Bun.spawnSync(["bun", "scripts/verify/run.ts"], {
      cwd: ROOT,
      env: { ...process.env, VERIFY_FAULT: "bogus-fault" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(badVerify.exitCode).toBe(2);

    const badPair = Bun.spawnSync(["bun", "scripts/verify/pair.ts"], {
      cwd: ROOT,
      env: { ...process.env, VERIFY_FAULT: "missing-livekit" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(badPair.exitCode).toBe(2);
  });

  test(
    "cross-story regression (T049): dev stack stays untouched, /verify/* blocked on dev proxy, faulted verify & verify:clean preserve control data and leak zero secrets",
    async () => {
      if (!process.env.PODMAN_COMPOSE_PROVIDER) {
        return;
      }

      const webPort = Number(process.env.WEB_PORT || "5173");
      const getDevIds = () => {
        const proc = Bun.spawnSync(
          [
            "podman",
            "ps",
            "--filter",
            "name=mol-dev-",
            "--format",
            "{{.ID}}:{{.Names}}",
          ],
          { stdout: "pipe", stderr: "pipe" },
        );
        return proc.stdout
          .toString("utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .sort();
      };

      const startDev = Bun.spawnSync(["bun", "run", "dev"], {
        cwd: ROOT,
        env: process.env,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(startDev.exitCode).toBe(0);

      const syntheticIncompleteId = crypto.randomUUID();
      const syntheticDir = path.join(ROOT, ".artifacts/compat", syntheticIncompleteId);

      try {
        const beforeDevIds = getDevIds();
        expect(beforeDevIds.length).toBeGreaterThanOrEqual(2);

        // 1. Confirm /verify and /verify/* are NOT exposed on the dev web proxy (404)
        for (const blockedPath of [
          "/verify",
          "/verify/livekit/events",
          "/verify/postgres",
          "/verify/control/seed",
        ]) {
          const r = await fetch(`http://127.0.0.1:${webPort}${blockedPath}`);
          expect(r.status).toBe(404);
        }

        // 2. Confirm normal dev probe succeeds before verify
        const idBefore = crypto.randomUUID();
        const probeBefore = await fetch(
          `http://127.0.0.1:${webPort}/api/dev/probe?checkId=${idBefore}`,
        );
        expect(probeBefore.status).toBe(200);
        expect(await probeBefore.json()).toEqual({
          checkId: idBefore,
          status: "available",
        });

        // 3. Run faulted verify (missing-livekit) while dev stack is running
        const verifyProc = Bun.spawnSync(["bun", "run", "verify"], {
          cwd: ROOT,
          env: { ...process.env, VERIFY_FAULT: "missing-livekit" },
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(verifyProc.exitCode).toBe(2);
        const stdout = verifyProc.stdout.toString("utf8");
        const stderr = verifyProc.stderr.toString("utf8");
        const runIdMatch = stdout.match(/輪次識別 \(runId\)：([0-9a-f-]{36})/);
        expect(runIdMatch?.[1]).toBeTruthy();
        const faultRunId = runIdMatch![1]!;

        const reportPath = path.join(
          ROOT,
          ".artifacts/compat",
          faultRunId,
          "report.json",
        );
        const summaryPath = path.join(
          ROOT,
          ".artifacts/compat",
          faultRunId,
          "summary.txt",
        );
        const reportRaw = fs.readFileSync(reportPath, "utf8");
        const summaryRaw = fs.readFileSync(summaryPath, "utf8");
        const parsed = JSON.parse(reportRaw) as VerificationRun;

        expect(parsed.ready).toBe(false);
        expect(parsed.blocker).toBeNull(); // control data intact & cleanup succeeded
        expect(parsed.groups.livekit.status).toBe("unverified");
        expect(parsed.groups.runtime.status).toBe("passed");
        expect(parsed.groups.connectivity.status).toBe("passed");
        expect(parsed.groups.postgres.status).toBe("passed");
        expect(parsed.groups.redis.status).toBe("passed");
        expect(parsed.groups.realtime.status).toBe("passed");
        expect(
          fs.readdirSync(path.join(ROOT, ".artifacts/compat", faultRunId)).sort(),
        ).toEqual(["report.json", "summary.txt"]);

        // Zero secrets in terminal stdout/stderr, summary, or report
        const combined = `${stdout}\n${stderr}\n${summaryRaw}\n${reportRaw}`;
        for (const rx of [
          /lkkey_[0-9a-f]+/i,
          /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
          /postgres:\/\/[^:]+:[^@]+@/,
          /redis:\/\/:[^@]+@/,
          /x-verify-token/i,
        ]) {
          expect(rx.test(combined)).toBe(false);
        }

        // 3b. Run second fault mode (drop-join-event) while dev stack is running -> exit 1, livekit failed
        const dropProc = Bun.spawnSync(["bun", "run", "verify"], {
          cwd: ROOT,
          env: { ...process.env, VERIFY_FAULT: "drop-join-event" },
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(dropProc.exitCode).toBe(1);
        const dropStdout = dropProc.stdout.toString("utf8");
        const dropIdMatch = dropStdout.match(/輪次識別 \(runId\)：([0-9a-f-]{36})/);
        expect(dropIdMatch?.[1]).toBeTruthy();
        const dropRunId = dropIdMatch![1]!;
        const dropReport = JSON.parse(
          fs.readFileSync(
            path.join(ROOT, ".artifacts/compat", dropRunId, "report.json"),
            "utf8",
          ),
        ) as VerificationRun;
        expect(dropReport.ready).toBe(false);
        expect(dropReport.blocker).toBeNull();
        expect(dropReport.groups.livekit.status).toBe("failed");
        expect(dropReport.groups.runtime.status).toBe("passed");
        expect(dropReport.groups.connectivity.status).toBe("passed");
        expect(dropReport.groups.postgres.status).toBe("passed");
        expect(dropReport.groups.redis.status).toBe("passed");
        expect(dropReport.groups.realtime.status).toBe("passed");
        expect(
          fs.readdirSync(path.join(ROOT, ".artifacts/compat", dropRunId)).sort(),
        ).toEqual(["report.json", "summary.txt"]);

        // 4. Run verify:clean on a stopped incomplete run while dev stack is running
        const version = await computeProjectVersion(ROOT);
        const envSnap = await collectEnvironmentSnapshot(null);
        const incompleteRun = finalizeRun(
          createInitialRun({
            runId: syntheticIncompleteId,
            versionId: version.versionId,
            revision: version.revision,
            environmentId: envSnap.environmentId,
            environment: envSnap.environment,
          }),
          { blocker: "跨故事回歸測試模擬中斷" },
        );
        writeSnapshot(syntheticDir, incompleteRun);
        writeRunMetadata(ROOT, {
          runId: syntheticIncompleteId,
          workspaceHash: workspaceHash(ROOT),
          projectName: `mol-verify-${syntheticIncompleteId.slice(0, 8)}`,
          status: "stopped",
        });
        const cleanProc = Bun.spawnSync(
          ["bun", "run", "verify:clean", syntheticIncompleteId],
          { cwd: ROOT, env: process.env, stdout: "pipe", stderr: "pipe" },
        );
        expect(cleanProc.exitCode).toBe(0);
        // Fault report from earlier run must remain completely untouched
        expect(fs.readFileSync(reportPath, "utf8")).toBe(reportRaw);

        // 5. Dev containers MUST be the exact same running instances and probe still works
        const afterDevIds = getDevIds();
        expect(afterDevIds).toEqual(beforeDevIds);

        const idAfter = crypto.randomUUID();
        const probeAfter = await fetch(
          `http://127.0.0.1:${webPort}/api/dev/probe?checkId=${idAfter}`,
        );
        expect(probeAfter.status).toBe(200);
        expect(await probeAfter.json()).toEqual({
          checkId: idAfter,
          status: "available",
        });
      } finally {
        fs.rmSync(syntheticDir, { recursive: true, force: true });
        fs.rmSync(getRunMetaPath(ROOT, syntheticIncompleteId), { force: true });
        Bun.spawnSync(["bun", "run", "stop"], {
          cwd: ROOT,
          env: process.env,
          stdout: "pipe",
          stderr: "pipe",
        });
      }
    },
    360_000,
  );
});
