import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { runDoctor } from "../doctor";
import {
  cleanupRunResources,
  writeRunMetadata,
  type RunMetadata,
} from "./clean";
import {
  executeGroupsWithIsolation,
  REGISTERED_GROUPS,
  type GroupExecutionContext,
  type VerifyServiceKey,
} from "./groups";
import {
  computeExitCode,
  createInitialRun,
  finalizeRun,
  publishFinalReport,
  redactSecrets,
  renderSummary,
  writeSnapshot,
  type VerificationRun,
} from "./report";
import {
  collectEnvironmentSnapshot,
  computeProjectVersion,
  workspaceHash,
  type VerifyFaultMode,
} from "./version";

const ROOT = path.resolve(import.meta.dir, "../..");
const COMPOSE_FILE = path.join(ROOT, "infra/compose.verify.yaml");
const LIVEKIT_TEMPLATE = path.join(ROOT, "infra/livekit.yaml.template");

function randomSecret(bytes = 24): string {
  return crypto.randomBytes(bytes).toString("hex");
}

function parseFaultMode(raw: string | undefined): {
  valid: boolean;
  mode: VerifyFaultMode | null;
} {
  if (!raw || raw.trim() === "") return { valid: true, mode: null };
  if (raw === "missing-livekit" || raw === "drop-join-event") {
    return { valid: true, mode: raw };
  }
  return { valid: false, mode: null };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function acquireLock(
  compatRoot: string,
  runId: string,
): { acquired: boolean; holder?: string } {
  const lockPath = path.join(compatRoot, ".lock");
  fs.mkdirSync(compatRoot, { recursive: true, mode: 0o700 });
  fs.chmodSync(compatRoot, 0o700);

  if (fs.existsSync(lockPath)) {
    try {
      const existing = JSON.parse(fs.readFileSync(lockPath, "utf8")) as {
        pid?: number;
        runId?: string;
      };
      if (typeof existing.pid === "number" && isPidAlive(existing.pid)) {
        return {
          acquired: false,
          holder: `pid=${existing.pid}, runId=${existing.runId ?? "unknown"}`,
        };
      }
      fs.rmSync(lockPath, { force: true });
    } catch {
      fs.rmSync(lockPath, { force: true });
    }
  }

  try {
    const fd = fs.openSync(lockPath, "wx", 0o600);
    fs.writeSync(
      fd,
      JSON.stringify({
        pid: process.pid,
        runId,
        startedAt: new Date().toISOString(),
      }),
    );
    fs.closeSync(fd);
    return { acquired: true };
  } catch {
    return { acquired: false, holder: "另一驗證程序正在執行" };
  }
}

function releaseLock(compatRoot: string, runId: string): void {
  const lockPath = path.join(compatRoot, ".lock");
  try {
    if (!fs.existsSync(lockPath)) return;
    const data = JSON.parse(fs.readFileSync(lockPath, "utf8")) as {
      runId?: string;
      pid?: number;
    };
    if (data.runId === runId && data.pid === process.pid) {
      fs.rmSync(lockPath, { force: true });
    }
  } catch {
    // ignore
  }
}

function buildVerifyImages(
  wsHash: string,
  env: NodeJS.ProcessEnv,
): {
  ok: boolean;
  images: { api: string; web: string; browser: string };
  error?: string;
} {
  const images = {
    api: `localhost/mol-verify-api:${wsHash}`,
    web: `localhost/mol-verify-web:${wsHash}`,
    browser: `localhost/mol-verify-browser:${wsHash}`,
  };
  const targets: Array<{ target: string; tag: string }> = [
    { target: "verify-api", tag: images.api },
    { target: "web", tag: images.web },
    { target: "verify-browser", tag: images.browser },
  ];

  const extraCa =
    env.NODE_EXTRA_CA_CERTS && fs.existsSync(env.NODE_EXTRA_CA_CERTS)
      ? env.NODE_EXTRA_CA_CERTS
      : null;

  for (const t of targets) {
    const args = [
      "podman",
      "build",
      "--quiet",
      "--target",
      t.target,
      "-f",
      path.join(ROOT, "infra/Containerfile"),
      "-t",
      t.tag,
    ];
    if (extraCa) {
      args.push("--secret", `id=extra_ca,src=${extraCa}`);
    }
    args.push(ROOT);

    const proc = Bun.spawnSync(args, { stdout: "pipe", stderr: "pipe" });
    if (proc.exitCode !== 0) {
      return {
        ok: false,
        images,
        error: `建置驗證映像 ${t.target} 失敗：${proc.stderr.toString("utf8").trim()}`,
      };
    }
  }
  return { ok: true, images };
}

function runCompose(
  projectName: string,
  composeArgs: string[],
  composeEnv: NodeJS.ProcessEnv,
): { exitCode: number; stdout: string; stderr: string } {
  const proc = Bun.spawnSync(
    ["podman", "compose", "-p", projectName, "-f", COMPOSE_FILE, ...composeArgs],
    {
      cwd: ROOT,
      env: composeEnv,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString("utf8"),
    stderr: proc.stderr.toString("utf8"),
  };
}

function findServiceContainer(
  projectName: string,
  service: string,
): string | null {
  const proc = Bun.spawnSync(
    [
      "podman",
      "ps",
      "-a",
      "--filter",
      `label=com.docker.compose.project=${projectName}`,
      "--filter",
      `label=com.docker.compose.service=${service}`,
      "--format",
      "{{.ID}}",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const id = proc.stdout.toString("utf8").trim().split("\n")[0]?.trim();
  return id || null;
}

async function waitServiceReady(
  browserContainer: string,
  checkJs: string,
  timeoutMs: number,
  extraEnv: Record<string, string> = {},
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const args = ["podman", "exec"];
    for (const [k, v] of Object.entries(extraEnv)) {
      args.push("-e", `${k}=${v}`);
    }
    args.push(browserContainer, "bun", "-e", checkJs);
    const proc = Bun.spawnSync(args, {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 5_000,
    });
    if (proc.exitCode === 0) return true;
    await Bun.sleep(400);
  }
  return false;
}

export interface VerifyRunOutcome {
  exitCode: 0 | 1 | 2;
  runId: string;
  reportRelPath: string;
  run: VerificationRun | null;
}

export interface VerifyRunDeps {
  rootDir?: string;
  cleanup?: typeof cleanupRunResources;
  publishFinal?: typeof publishFinalReport;
  executeInEnvironment?: (ctx: {
    runId: string;
    runDir: string;
    currentRun: VerificationRun;
    allSecrets: string[];
    isInterrupted: () => boolean;
    saveSnapshot: () => void;
  }) => Promise<{ controlIntact: boolean }>;
}

export async function runVerification(
  env: NodeJS.ProcessEnv = process.env,
  deps?: VerifyRunDeps,
): Promise<VerifyRunOutcome> {
  const parsedFault = parseFaultMode(env.VERIFY_FAULT);
  if (!parsedFault.valid) {
    console.error(
      `無效的 VERIFY_FAULT 值：${env.VERIFY_FAULT}。僅支援 missing-livekit 或 drop-join-event。`,
    );
    return { exitCode: 2, runId: "", reportRelPath: "", run: null };
  }
  const faultMode = parsedFault.mode;

  const rootDir = deps?.rootDir ?? ROOT;
  const compatRoot = path.join(rootDir, ".artifacts/compat");
  const cleanupFn = deps?.cleanup ?? cleanupRunResources;
  const publishFn = deps?.publishFinal ?? publishFinalReport;

  const runId = crypto.randomUUID();
  const reportRelPath = `.artifacts/compat/${runId}/report.json`;
  const runDir = path.join(compatRoot, runId);

  // Per-workspace single-run mutex (never overwrite existing reports)
  const lock = acquireLock(compatRoot, runId);
  if (!lock.acquired) {
    console.error(
      `工作區已有相容性驗證正在執行（${lock.holder}），請等待該輪結束後再重試。`,
    );
    return { exitCode: 2, runId, reportRelPath, run: null };
  }

  const wsHash = workspaceHash(rootDir);
  const projectName = `mol-verify-${runId.slice(0, 8)}`;
  const tempDir = `/tmp/mol-verify-${runId}`;

  // Ephemeral per-run secrets (never persisted to repo or printed)
  const pgUser = "mol_verify";
  const pgDb = "mol_verify_probe";
  const pgPassword = randomSecret(16);
  const redisPassword = randomSecret(16);
  const verifyToken = randomSecret(24);
  const lkKey = `lkkey_${randomSecret(8)}`;
  const lkSecret = randomSecret(24);
  const allSecrets = [pgPassword, redisPassword, verifyToken, lkKey, lkSecret];

  let currentRun: VerificationRun | null = null;
  let interrupted = false;

  const handleSignal = (sig: string) => {
    interrupted = true;
    if (currentRun) {
      const blocked = finalizeRun(currentRun, {
        blocker: `驗證程序收到訊號 ${sig} 而中斷`,
        secrets: allSecrets,
      });
      try {
        writeSnapshot(runDir, blocked);
      } catch {
        // ignore
      }
    }
  };

  const onSigInt = () => handleSignal("SIGINT");
  const onSigTerm = () => handleSignal("SIGTERM");
  process.once("SIGINT", onSigInt);
  process.once("SIGTERM", onSigTerm);

  try {
    if (fs.existsSync(runDir)) {
      console.error(`報告目錄已存在，禁止重用：${reportRelPath}`);
      return { exitCode: 2, runId, reportRelPath, run: null };
    }

    const [version, envSnap, doc] = await Promise.all([
      computeProjectVersion(rootDir),
      collectEnvironmentSnapshot(faultMode, { env }),
      runDoctor(env),
    ]);

    currentRun = createInitialRun({
      runId,
      versionId: version.versionId,
      revision: version.revision,
      environmentId: envSnap.environmentId,
      environment: envSnap.environment,
    });

    const writeMeta = (status: RunMetadata["status"]) => {
      try {
        writeRunMetadata(rootDir, {
          runId,
          workspaceHash: wsHash,
          projectName,
          tempDir,
          status,
        });
      } catch {
        // non-fatal; never mask report write-failure handling
      }
    };

    writeMeta("running");
    writeSnapshot(runDir, currentRun);

    let controlIntact = true;

    if (deps?.executeInEnvironment) {
      const res = await deps.executeInEnvironment({
        runId,
        runDir,
        currentRun,
        allSecrets,
        isInterrupted: () => interrupted,
        saveSnapshot: () => {
          if (currentRun) writeSnapshot(runDir, currentRun);
        },
      });
      controlIntact = res.controlIntact;
    } else {
      // Doctor prerequisite & isolation check
      if (!doc.ok) {
        const reason = doc.checks
          .filter((c) => !c.ok)
          .map((c) => `${c.name}: ${c.detail}`)
          .join("；");
        const blocked = finalizeRun(currentRun, {
          blocker: `先決條件或個人隔離核對未通過：${reason}`,
          secrets: allSecrets,
        });
        publishFn(runDir, blocked);
        writeMeta("stopped");
        console.error(renderSummary(blocked));
        return { exitCode: 2, runId, reportRelPath, run: blocked };
      }

      // Build verification container images
      const imgBuild = buildVerifyImages(wsHash, env);
      if (!imgBuild.ok) {
        const blocked = finalizeRun(currentRun, {
          blocker: imgBuild.error ?? "建置驗證映像失敗",
          secrets: allSecrets,
        });
        publishFn(runDir, blocked);
        writeMeta("stopped");
        console.error(renderSummary(blocked));
        return { exitCode: 2, runId, reportRelPath, run: blocked };
      }

      // Render ephemeral LiveKit config in private /tmp dir
      fs.mkdirSync(tempDir, { recursive: true, mode: 0o700 });
      const livekitConfigPath = path.join(tempDir, "livekit.yaml");
      const tpl = fs.readFileSync(LIVEKIT_TEMPLATE, "utf8");
      const renderedLk = tpl
        .replaceAll("{{LIVEKIT_API_KEY}}", lkKey)
        .replaceAll("{{LIVEKIT_API_SECRET}}", lkSecret);
      fs.writeFileSync(livekitConfigPath, renderedLk, { mode: 0o600 });

      const composeEnv: NodeJS.ProcessEnv = {
        ...env,
        COMPOSE_PROJECT_NAME: projectName,
        VERIFY_RUN_ID: runId,
        VERIFY_WORKSPACE_HASH: wsHash,
        PG_USER: pgUser,
        PG_DB: pgDb,
        PG_PASSWORD: pgPassword,
        REDIS_PASSWORD: redisPassword,
        VERIFY_TOKEN: verifyToken,
        LIVEKIT_API_KEY: lkKey,
        LIVEKIT_API_SECRET: lkSecret,
        DATABASE_URL: `postgres://${pgUser}:${pgPassword}@postgres:5432/${pgDb}`,
        REDIS_URL: `redis://:${redisPassword}@redis:6379`,
        LIVEKIT_CONFIG_PATH: livekitConfigPath,
        VERIFY_API_IMAGE: imgBuild.images.api,
        VERIFY_WEB_IMAGE: imgBuild.images.web,
        VERIFY_BROWSER_IMAGE: imgBuild.images.browser,
        VERIFY_FAULT: faultMode ?? "",
      };

      const upArgs =
        faultMode === "missing-livekit"
          ? ["up", "-d"]
          : ["--profile", "livekit", "up", "-d"];
      const upRes = runCompose(projectName, upArgs, composeEnv);
      if (upRes.exitCode !== 0) {
        cleanupFn({ runId, wsHash, tempDir });
        const blocked = finalizeRun(currentRun, {
          blocker: `啟動驗證環境失敗：${redactSecrets(upRes.stderr, allSecrets)}`,
          secrets: allSecrets,
        });
        publishFn(runDir, blocked);
        writeMeta("stopped");
        console.error(renderSummary(blocked));
        return { exitCode: 2, runId, reportRelPath, run: blocked };
      }

      const apiContainer = findServiceContainer(projectName, "api");
      const browserContainer = findServiceContainer(projectName, "browser");
      const livekitContainer =
        faultMode === "missing-livekit"
          ? null
          : findServiceContainer(projectName, "livekit");

      if (!apiContainer || !browserContainer) {
        cleanupFn({ runId, wsHash, tempDir });
        const blocked = finalizeRun(currentRun, {
          blocker: "驗證核心容器（api 或 browser）未能啟動",
          secrets: allSecrets,
        });
        publishFn(runDir, blocked);
        writeMeta("stopped");
        return { exitCode: 2, runId, reportRelPath, run: blocked };
      }

      const waitApiReady = (timeoutMs = 60_000) =>
        waitServiceReady(
          browserContainer,
          `const r = await fetch("http://api:3000/api/dev/probe?checkId=" + crypto.randomUUID(), { signal: AbortSignal.timeout(2000) }); if (r.status !== 200) process.exit(1);`,
          timeoutMs,
        );

      const ensureServiceReady = async (
        svc: VerifyServiceKey,
        timeoutMs: number,
      ): Promise<boolean> => {
        if (svc === "api") return waitApiReady(timeoutMs);
        if (svc === "web") {
          return waitServiceReady(
            browserContainer,
            `const r = await fetch("http://web:5173/"); if (r.status !== 200) process.exit(1);`,
            timeoutMs,
          );
        }
        if (svc === "postgres") {
          return waitServiceReady(
            browserContainer,
            `import { Client } from "pg"; const c = new Client({ connectionString: process.env.DATABASE_URL }); await c.connect(); await c.query("SELECT 1"); await c.end();`,
            timeoutMs,
            { DATABASE_URL: composeEnv.DATABASE_URL! },
          );
        }
        if (svc === "redis") {
          return waitServiceReady(
            browserContainer,
            `import { createClient } from "redis"; const c = createClient({ url: process.env.REDIS_URL }); await c.connect(); await c.ping(); await c.quit();`,
            timeoutMs,
            { REDIS_URL: composeEnv.REDIS_URL! },
          );
        }
        if (!livekitContainer) return false;
        return waitServiceReady(
          browserContainer,
          `const r = await fetch("http://livekit:7880/"); if (r.status >= 500) process.exit(1);`,
          timeoutMs,
        );
      };

      // Seed non-probe control data once api, postgres, and redis become ready
      let controlSeeded = false;
      const trySeedControl = async () => {
        if (controlSeeded) return;
        const seedProc = Bun.spawnSync(
          [
            "podman",
            "exec",
            "-e",
            `VERIFY_TOKEN=${verifyToken}`,
            browserContainer,
            "bun",
            "-e",
            `const r = await fetch("http://api:3000/verify/control/seed", { method: "POST", headers: { "x-verify-token": process.env.VERIFY_TOKEN || "" } }); if (r.status !== 200) process.exit(1);`,
          ],
          { stdout: "pipe", stderr: "pipe", timeout: 15_000 },
        );
        if (seedProc.exitCode === 0) {
          controlSeeded = true;
        }
      };

      const readyState: Partial<Record<VerifyServiceKey, boolean>> = {};
      const ensureReadyAndMaybeSeed = async (
        svc: VerifyServiceKey,
        timeoutMs: number,
      ): Promise<boolean> => {
        const ok = await ensureServiceReady(svc, timeoutMs);
        readyState[svc] = ok;
        if (
          !controlSeeded &&
          readyState.api &&
          readyState.postgres &&
          readyState.redis
        ) {
          await trySeedControl();
        }
        return ok;
      };

      // Pre-check postgres/redis in parallel with api so control data is seeded before probes
      const [apiOk, pgOk, redisOk] = await Promise.all([
        ensureReadyAndMaybeSeed("api", 60_000),
        ensureReadyAndMaybeSeed("postgres", 60_000),
        ensureReadyAndMaybeSeed("redis", 60_000),
      ]);
      if (apiOk && pgOk && redisOk && !controlSeeded) {
        await trySeedControl();
        if (!controlSeeded) {
          cleanupFn({ runId, wsHash, tempDir });
          const blocked = finalizeRun(currentRun, {
            blocker: "預置隔離環境控制資料失敗",
            secrets: allSecrets,
          });
          publishFn(runDir, blocked);
          writeMeta("stopped");
          return { exitCode: 2, runId, reportRelPath, run: blocked };
        }
      }

      const cachedEnsureServiceReady = async (
        svc: VerifyServiceKey,
        timeoutMs: number,
      ): Promise<boolean> => {
        if (readyState[svc] !== undefined) return readyState[svc]!;
        return ensureReadyAndMaybeSeed(svc, timeoutMs);
      };

      // Execute all 6 groups in registered order with per-group readiness & deadline isolation
      await executeGroupsWithIsolation({
        groups: REGISTERED_GROUPS,
        initialGroups: currentRun.groups,
        ensureServiceReady: cachedEnsureServiceReady,
        buildContext: (grp): GroupExecutionContext => ({
          runId,
          projectName,
          verifyToken,
          faultMode,
          composeProvider: envSnap.environment.composeProvider ?? "unknown",
          composeVersion: envSnap.environment.composeVersion ?? "unknown",
          podmanVersion: envSnap.environment.podmanVersion ?? "unknown",
          observationDeadlineMs: grp.observationDeadlineMs,
          containers: {
            api: apiContainer,
            browser: browserContainer,
            livekit: livekitContainer,
          },
          stopApi: async () => {
            Bun.spawnSync(["podman", "stop", "-t", "2", apiContainer], {
              stdout: "pipe",
              stderr: "pipe",
            });
          },
          startApiAndWaitReady: async () => {
            Bun.spawnSync(["podman", "start", apiContainer], {
              stdout: "pipe",
              stderr: "pipe",
            });
            const ok = await waitApiReady(grp.readinessTimeoutMs);
            if (!ok) return false;
            // Wait for aardvark-dns SIGHUP propagation so web -> api probe succeeds before user-facing recovery check
            return waitServiceReady(
              browserContainer,
              `const r = await fetch("http://web:5173/api/dev/probe?checkId=" + crypto.randomUUID(), { signal: AbortSignal.timeout(4000) }); if (r.status !== 200) process.exit(1);`,
              Math.min(grp.readinessTimeoutMs, 30_000),
            );
          },
        }),
        isInterrupted: () => interrupted,
        secrets: allSecrets,
        onGroupComplete: (key, result) => {
          currentRun!.groups[key] = result;
          writeSnapshot(runDir, currentRun!);
        },
      });

      // Check control data integrity BEFORE cleanup (whenever control data was seeded)
      if (!interrupted && controlSeeded) {
        const checkProc = Bun.spawnSync(
          [
            "podman",
            "exec",
            "-e",
            `VERIFY_TOKEN=${verifyToken}`,
            browserContainer,
            "bun",
            "-e",
            `const r = await fetch("http://api:3000/verify/control/check", { headers: { "x-verify-token": process.env.VERIFY_TOKEN || "" } }); const j = await r.json(); if (r.status !== 200 || !j.ok) process.exit(1);`,
          ],
          { stdout: "pipe", stderr: "pipe", timeout: 15_000 },
        );
        controlIntact = checkProc.exitCode === 0;
      }
    }

    // Cleanup this run's isolated containers, network, volumes, and temp config
    const cleanRes = cleanupFn({ runId, wsHash, tempDir });
    const cleanupOk = cleanRes.ok;
    const cleanupDetail = cleanRes.ok
      ? ""
      : `仍有 ${cleanRes.remaining} 項本輪資源未清理（${cleanRes.errors.join("; ")}）`;

    let blocker: string | null = null;
    if (interrupted) {
      blocker = "驗證遭中斷";
    } else if (!controlIntact) {
      blocker = "隔離環境控制資料比對異常";
    } else if (!cleanupOk) {
      blocker = `清理未能確認：${cleanupDetail}。請執行 bun run verify:clean ${runId}`;
    }

    const finalRun = finalizeRun(currentRun, {
      blocker,
      secrets: allSecrets,
    });

    try {
      publishFn(runDir, finalRun);
      writeMeta(cleanupOk ? "cleaned" : "stopped");
    } catch (writeErr) {
      const msg = redactSecrets(
        writeErr instanceof Error ? writeErr.message : String(writeErr),
        allSecrets,
      );
      console.error(`寫入最終報告失敗（保留最後一份未完成快照）：${msg}`);
      writeMeta("stopped");
      return { exitCode: 2, runId, reportRelPath, run: null };
    }

    const exitCode = computeExitCode(finalRun);
    console.log(redactSecrets(renderSummary(finalRun), allSecrets));
    console.log(`報告路徑：${reportRelPath}`);
    console.log(`退出碼：${exitCode}`);
    return { exitCode, runId, reportRelPath, run: finalRun };
  } finally {
    process.removeListener("SIGINT", onSigInt);
    process.removeListener("SIGTERM", onSigTerm);
    releaseLock(compatRoot, runId);
  }
}

if (import.meta.main) {
  const outcome = await runVerification(process.env);
  process.exit(outcome.exitCode);
}
