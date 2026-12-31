import "reflect-metadata";
import path from "node:path";
import { PROBE_TIMEOUT_MS, checkIdSchema } from "@mol/contracts";
import type { GroupEvidence, GroupResult } from "./report";

export interface ReflectionCheckResult {
  mode: "direct" | "compiled";
  ok: boolean;
  reflectedService: string | null;
  probeStatus: string | null;
  checkId: string;
}

export async function assertReflectionInProcess(
  mode: "direct" | "compiled",
): Promise<ReflectionCheckResult> {
  const root = path.resolve(import.meta.dir, "../..");
  const appModPath =
    mode === "direct"
      ? path.join(root, "apps/api/src/app.module.ts")
      : path.join(root, "apps/api/dist/app.module.js");
  const ctrlPath =
    mode === "direct"
      ? path.join(root, "apps/api/src/probe/probe.controller.ts")
      : path.join(root, "apps/api/dist/probe/probe.controller.js");
  const svcPath =
    mode === "direct"
      ? path.join(root, "apps/api/src/probe/probe.service.ts")
      : path.join(root, "apps/api/dist/probe/probe.service.js");

  const appMod = await import(appModPath);
  const ctrlMod = await import(ctrlPath);
  const svcMod = await import(svcPath);

  const paramTypes = Reflect.getMetadata(
    "design:paramtypes",
    ctrlMod.ProbeController,
  ) as unknown[] | undefined;

  const reflectedOk =
    Array.isArray(paramTypes) && paramTypes[0] === svcMod.ProbeService;
  const reflectedService =
    Array.isArray(paramTypes) && typeof paramTypes[0] === "function"
      ? (paramTypes[0] as { name: string }).name
      : null;

  const checkId = crypto.randomUUID();
  const app = await appMod.createApiApp({ silent: true });
  await app.listen(0, "127.0.0.1");
  try {
    const url = (await app.getUrl()).replace("[::1]", "127.0.0.1");
    const res = await fetch(`${url}/api/dev/probe?checkId=${checkId}`);
    const body = (await res.json()) as { checkId?: string; status?: string };
    const probeOk =
      res.status === 200 &&
      body.checkId === checkId &&
      body.status === "available";
    return {
      mode,
      ok: reflectedOk && probeOk,
      reflectedService,
      probeStatus: body.status ?? null,
      checkId,
    };
  } finally {
    await app.close();
  }
}

export interface ConnectivityCycleRecord {
  cycle: number;
  stopState: string;
  stopElapsedMs: number;
  recoverState: string;
  recoverElapsedMs: number;
  recoverCheckId: string;
}

export function assertConnectivityCycles(
  initialCheckId: string,
  cycles: ConnectivityCycleRecord[],
): { ok: boolean; reason: string | null } {
  if (!checkIdSchema.safeParse(initialCheckId).success) {
    return { ok: false, reason: "初始檢查未取得有效 UUID v4 checkId" };
  }
  if (cycles.length !== 3) {
    return { ok: false, reason: `需要恰好 3 次停啟循環，實際為 ${cycles.length} 次` };
  }
  const seen = new Set<string>([initialCheckId]);
  for (const c of cycles) {
    if (c.stopState !== "offline" && c.stopState !== "timeout") {
      return {
        ok: false,
        reason: `第 ${c.cycle} 次停機未回報 offline/timeout，實際：${c.stopState}`,
      };
    }
    if (c.stopElapsedMs > PROBE_TIMEOUT_MS) {
      return {
        ok: false,
        reason: `第 ${c.cycle} 次停機偵測逾時（${c.stopElapsedMs}ms > ${PROBE_TIMEOUT_MS}ms）`,
      };
    }
    if (c.recoverState !== "available") {
      return {
        ok: false,
        reason: `第 ${c.cycle} 次復原未回到 available，實際：${c.recoverState}`,
      };
    }
    if (c.recoverElapsedMs > PROBE_TIMEOUT_MS) {
      return {
        ok: false,
        reason: `第 ${c.cycle} 次復原檢查逾時（${c.recoverElapsedMs}ms > ${PROBE_TIMEOUT_MS}ms）`,
      };
    }
    if (!checkIdSchema.safeParse(c.recoverCheckId).success) {
      return {
        ok: false,
        reason: `第 ${c.cycle} 次復原缺少有效 UUID v4 checkId`,
      };
    }
    if (seen.has(c.recoverCheckId)) {
      return {
        ok: false,
        reason: `第 ${c.cycle} 次復原未產生新的 checkId`,
      };
    }
    seen.add(c.recoverCheckId);
  }
  return { ok: true, reason: null };
}

export function runRuntimeGroupInContainer(params: {
  runId: string;
  apiContainer: string;
  projectName: string;
  composeProvider: string;
  composeVersion: string;
  podmanVersion: string;
  timeoutMs?: number;
}): GroupResult {
  const evidence: GroupEvidence[] = [];
  const perModeTimeoutMs = Math.max(
    1_000,
    Math.floor((params.timeoutMs ?? 30_000) / 2),
  );
  const checkCmd = (mode: "direct" | "compiled") => {
    const script = `
      import "reflect-metadata";
      const appMod = await import("${mode === "direct" ? "/workspace/apps/api/src/app.module.ts" : "/workspace/apps/api/dist/app.module.js"}");
      const ctrlMod = await import("${mode === "direct" ? "/workspace/apps/api/src/probe/probe.controller.ts" : "/workspace/apps/api/dist/probe/probe.controller.js"}");
      const svcMod = await import("${mode === "direct" ? "/workspace/apps/api/src/probe/probe.service.ts" : "/workspace/apps/api/dist/probe/probe.service.js"}");
      const meta = Reflect.getMetadata("design:paramtypes", ctrlMod.ProbeController);
      const reflected = Array.isArray(meta) && meta[0] === svcMod.ProbeService;
      const app = await appMod.createApiApp({ silent: true });
      await app.listen(0, "127.0.0.1");
      const url = (await app.getUrl()).replace("[::1]", "127.0.0.1");
      const checkId = crypto.randomUUID();
      const res = await fetch(url + "/api/dev/probe?checkId=" + checkId);
      const body = await res.json();
      await app.close();
      console.log(JSON.stringify({
        bun: Bun.version,
        mode: "${mode}",
        reflected,
        reflectedName: Array.isArray(meta) && meta[0] ? meta[0].name : null,
        httpStatus: res.status,
        echoMatch: body.checkId === checkId,
        probeStatus: body.status
      }));
    `;
    const proc = Bun.spawnSync(
      ["podman", "exec", params.apiContainer, "bun", "-e", script],
      { stdout: "pipe", stderr: "pipe", timeout: perModeTimeoutMs },
    );
    if (proc.exitCode !== 0) {
      const timedOut = proc.signalCode === "SIGTERM" || proc.signalCode === "SIGKILL";
      return {
        ok: false,
        error: timedOut
          ? `${mode} 模式執行超過觀測期限（${perModeTimeoutMs}ms）`
          : proc.stderr.toString("utf8").trim() || `exit ${proc.exitCode}`,
      };
    }
    const line = proc.stdout.toString("utf8").trim().split("\n").pop() ?? "";
    try {
      const parsed = JSON.parse(line) as {
        bun: string;
        mode: string;
        reflected: boolean;
        reflectedName: string | null;
        httpStatus: number;
        echoMatch: boolean;
        probeStatus: string;
      };
      const ok =
        parsed.bun === "1.3.5" &&
        parsed.reflected &&
        parsed.httpStatus === 200 &&
        parsed.echoMatch &&
        parsed.probeStatus === "available";
      return { ok, parsed };
    } catch {
      return { ok: false, error: `無法解析輸出：${line}` };
    }
  };

  const direct = checkCmd("direct");
  const compiled = checkCmd("compiled");

  if (direct.parsed) {
    evidence.push({
      runId: params.runId,
      group: "runtime",
      timestamp: new Date().toISOString(),
      assertion: "direct_ts_reflection_and_di",
      observed: {
        containerBun: direct.parsed.bun,
        reflected: direct.parsed.reflected,
        reflectedName: direct.parsed.reflectedName,
        probeStatus: direct.parsed.probeStatus,
        echoMatch: direct.parsed.echoMatch,
      },
    });
  }
  if (compiled.parsed) {
    evidence.push({
      runId: params.runId,
      group: "runtime",
      timestamp: new Date().toISOString(),
      assertion: "compiled_js_reflection_and_di",
      observed: {
        containerBun: compiled.parsed.bun,
        reflected: compiled.parsed.reflected,
        reflectedName: compiled.parsed.reflectedName,
        probeStatus: compiled.parsed.probeStatus,
        echoMatch: compiled.parsed.echoMatch,
      },
    });
  }

  evidence.push({
    runId: params.runId,
    group: "runtime",
    timestamp: new Date().toISOString(),
    assertion: "toolchain_and_project_ownership",
    observed: {
      hostBun: Bun.version,
      podmanVersion: params.podmanVersion,
      composeProvider: params.composeProvider,
      composeVersion: params.composeVersion,
      projectName: params.projectName,
    },
  });

  if (direct.ok && compiled.ok) {
    return {
      status: "passed",
      expected: "Bun 1.3.5 在直接與建置兩種模式下反射並注入 NestJS ProbeService",
      actual: "直接 TS 與編譯 JS 皆正確反射 ProbeService 並回傳有效探針識別",
      evidence,
      reason: null,
      reproduce: null,
      alternatives: [],
      approval: "not_applicable",
    };
  }

  return {
    status: "failed",
    expected: "Bun 1.3.5 在直接與建置兩種模式下反射並注入 NestJS ProbeService",
    actual: `直接模式=${direct.ok ? "通過" : "失敗"}，編譯模式=${compiled.ok ? "通過" : "失敗"}`,
    evidence,
    reason: direct.error ?? compiled.error ?? "反射或依賴注入斷言不符",
    reproduce: "bun run verify",
    alternatives: ["改用顯式 @Inject() 或評估替代執行環境（須先取得核准）"],
    approval: "pending",
  };
}

export async function runConnectivityGroupInContainers(params: {
  runId: string;
  browserContainer: string;
  stopApi: () => Promise<void>;
  startApiAndWaitReady: () => Promise<boolean>;
  timeoutMs?: number;
}): Promise<GroupResult> {
  const evidence: GroupEvidence[] = [];
  const overallDeadline = Date.now() + (params.timeoutMs ?? 90_000);

  // Single persistent Playwright browser page inside verify-browser container
  // accepting JSON-line commands over stdin so host coordinates 3 real API stop/start cycles
  // WITHOUT reloading the page.
  const driverScript = `
    import readline from "node:readline";
    import { chromium } from "@playwright/test";

    const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
    const page = await browser.newPage();
    await page.goto("http://web:5173/", { waitUntil: "domcontentloaded" });
    await page.getByRole("button").waitFor({ state: "visible", timeout: 15000 });

    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    process.stdout.write(JSON.stringify({ ready: true }) + "\\n");

    for await (const rawLine of rl) {
      const line = rawLine.trim();
      if (!line) continue;
      const req = JSON.parse(line);
      if (req.cmd === "quit") break;
      if (req.cmd === "check") {
        const prevCheckId = ((await page.locator('[data-testid="probe-check-id"]').textContent()) || "").trim();
        const started = Date.now();
        await page.getByRole("button").click();
        await page.waitForFunction((prev) => {
          const el = document.querySelector('[data-testid="probe-status"]');
          const idEl = document.querySelector('[data-testid="probe-check-id"]');
          const s = el?.getAttribute("data-state");
          const curId = (idEl?.textContent || "").trim();
          return curId && curId !== prev && s && s !== "idle" && s !== "pending";
        }, prevCheckId, { timeout: 13000 });
        const elapsedMs = Date.now() - started;
        const state = await page.locator('[data-testid="probe-status"]').getAttribute("data-state");
        const checkId = ((await page.locator('[data-testid="probe-check-id"]').textContent()) || "").trim();
        process.stdout.write(JSON.stringify({ state, checkId, elapsedMs }) + "\\n");
      }
    }
    rl.close();
    await browser.close();
  `;

  const proc = Bun.spawn(
    ["podman", "exec", "-i", params.browserContainer, "bun", "-e", driverScript],
    {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  );

  const decoder = new TextDecoder();
  let buf = "";
  let stderrText = "";
  const stdoutReader = proc.stdout.getReader();
  const stderrDone = (async () => {
    const r = proc.stderr.getReader();
    while (true) {
      const { value, done } = await r.read();
      if (done) break;
      stderrText += decoder.decode(value, { stream: true });
    }
  })().catch(() => {});

  async function nextJsonLine(timeoutMs: number): Promise<Record<string, unknown>> {
    const deadline = Math.min(Date.now() + timeoutMs, overallDeadline);
    while (!buf.includes("\n")) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`BROWSER_DRIVER_TIMEOUT: ${stderrText.trim().slice(0, 400)}`);
      const readRes = await Promise.race([
        stdoutReader.read(),
        Bun.sleep(remaining).then(() => ({ value: undefined, done: true, timedOut: true as const })),
      ]);
      if ("timedOut" in readRes && readRes.timedOut) {
        throw new Error(`BROWSER_DRIVER_TIMEOUT: ${stderrText.trim().slice(0, 400)}`);
      }
      if (readRes.done) {
        await Promise.race([stderrDone, Bun.sleep(500)]);
        throw new Error(`BROWSER_DRIVER_EOF: ${stderrText.trim().slice(0, 400)}`);
      }
      buf += decoder.decode(readRes.value, { stream: true });
    }
    const idx = buf.indexOf("\n");
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    return JSON.parse(line) as Record<string, unknown>;
  }

  async function clickCheck(): Promise<{
    state: string;
    checkId: string;
    elapsedMs: number;
  }> {
    proc.stdin.write(`${JSON.stringify({ cmd: "check" })}\n`);
    await proc.stdin.flush();
    const res = await nextJsonLine(15_000);
    return {
      state: String(res.state ?? ""),
      checkId: String(res.checkId ?? ""),
      elapsedMs: Number(res.elapsedMs ?? -1),
    };
  }

  try {
    await nextJsonLine(20_000); // wait for ready

    const initial = await clickCheck();
    evidence.push({
      runId: params.runId,
      group: "connectivity",
      timestamp: new Date().toISOString(),
      assertion: "initial_probe",
      observed: {
        state: initial.state,
        checkId: initial.checkId,
        elapsedMs: initial.elapsedMs,
      },
    });

    if (initial.state !== "available") {
      return {
        status: "failed",
        expected: "隔離瀏覽器從 React 檢查頁呼叫 API，API 停啟 3 次皆於 10 秒內偵測並原頁重試復原",
        actual: `初始檢查未達 available，實際為 ${initial.state}`,
        evidence,
        reason: `初始互通檢查失敗（${initial.state}）`,
        reproduce: "bun run verify",
        alternatives: [],
        approval: "not_applicable",
      };
    }

    const cycles: ConnectivityCycleRecord[] = [];
    for (let cycle = 1; cycle <= 3; cycle++) {
      await params.stopApi();
      const stopped = await clickCheck();
      const restarted = await params.startApiAndWaitReady();
      if (!restarted) {
        evidence.push({
          runId: params.runId,
          group: "connectivity",
          timestamp: new Date().toISOString(),
          assertion: `cycle_${cycle}_restart_failed`,
          observed: { cycle, stopState: stopped.state, stopElapsedMs: stopped.elapsedMs },
        });
        return {
          status: "failed",
          expected: "隔離瀏覽器從 React 檢查頁呼叫 API，API 停啟 3 次皆於 10 秒內偵測並原頁重試復原",
          actual: `第 ${cycle} 次重啟本輪 API 未能就緒`,
          evidence,
          reason: `第 ${cycle} 次重啟驗證 API 逾時`,
          reproduce: "bun run verify",
          alternatives: [],
          approval: "not_applicable",
        };
      }
      const recovered = await clickCheck();

      const rec: ConnectivityCycleRecord = {
        cycle,
        stopState: stopped.state,
        stopElapsedMs: stopped.elapsedMs,
        recoverState: recovered.state,
        recoverElapsedMs: recovered.elapsedMs,
        recoverCheckId: recovered.checkId,
      };
      cycles.push(rec);
      evidence.push({
        runId: params.runId,
        group: "connectivity",
        timestamp: new Date().toISOString(),
        assertion: `cycle_${cycle}`,
        observed: {
          cycle,
          stopState: rec.stopState,
          stopElapsedMs: rec.stopElapsedMs,
          recoverState: rec.recoverState,
          recoverElapsedMs: rec.recoverElapsedMs,
          recoverCheckId: rec.recoverCheckId,
        },
      });
    }

    const verdict = assertConnectivityCycles(initial.checkId, cycles);
    if (verdict.ok) {
      return {
        status: "passed",
        expected: "隔離瀏覽器從 React 檢查頁呼叫 API，API 停啟 3 次皆於 10 秒內偵測並原頁重試復原",
        actual: "完成 3 次本輪 API 停啟，每次均於 10 秒內偵測失敗且原頁重試取得新識別",
        evidence,
        reason: null,
        reproduce: null,
        alternatives: [],
        approval: "not_applicable",
      };
    }

    return {
      status: "failed",
      expected: "隔離瀏覽器從 React 檢查頁呼叫 API，API 停啟 3 次皆於 10 秒內偵測並原頁重試復原",
      actual: verdict.reason ?? "3 次停啟循環斷言未通過",
      evidence,
      reason: verdict.reason ?? "停啟循環斷言未通過",
      reproduce: "bun run verify",
      alternatives: [],
      approval: "not_applicable",
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      status: "failed",
      expected: "隔離瀏覽器從 React 檢查頁呼叫 API，API 停啟 3 次皆於 10 秒內偵測並原頁重試復原",
      actual: `瀏覽器連通測試異常：${msg}`,
      evidence,
      reason: msg,
      reproduce: "bun run verify",
      alternatives: [],
      approval: "not_applicable",
    };
  } finally {
    try {
      proc.stdin.write(`${JSON.stringify({ cmd: "quit" })}\n`);
      proc.stdin.end();
    } catch {
      // ignore
    }
    try {
      proc.kill();
    } catch {
      // ignore
    }
  }
}
