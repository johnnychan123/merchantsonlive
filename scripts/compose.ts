import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { formatDoctorReport, runDoctor } from "./doctor";

export type DevService = "web" | "api";

const ROOT = path.resolve(import.meta.dir, "..");
const COMPOSE_DEV_FILE = path.join(ROOT, "infra/compose.dev.yaml");
const CONTAINERFILE = path.join(ROOT, "infra/Containerfile");
const READY_TIMEOUT_MS = 60_000;

export function deriveDevProjectName(
  rootDir = ROOT,
  uid = typeof process.getuid === "function" ? process.getuid() : 0,
  user = os.userInfo().username,
): string {
  const realRoot = fs.realpathSync(rootDir);
  const hash = crypto
    .createHash("sha256")
    .update(`${uid}:${user}:${realRoot}`)
    .digest("hex")
    .slice(0, 10);
  const safeUser = user.toLowerCase().replace(/[^a-z0-9]/g, "") || "user";
  return `mol-dev-${safeUser}-${uid}-${hash}`;
}

export function getDevImageTag(projectName: string, service: DevService): string {
  return `localhost/${projectName}-${service}:local`;
}

function runSync(
  cmd: string[],
  env: Record<string, string | undefined> = process.env,
): { exitCode: number; stdout: string; stderr: string } {
  const cleanEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) cleanEnv[k] = v;
  }
  const proc = Bun.spawnSync(cmd, {
    cwd: ROOT,
    env: cleanEnv,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString("utf8").trim(),
    stderr: proc.stderr.toString("utf8").trim(),
  };
}

interface OwnedContainer {
  id: string;
  name: string;
  service: string;
  state: string;
  health: string;
  ports: Array<{ host_ip?: string; host_port?: number; container_port?: number }>;
}

function listOwnedContainers(
  projectName: string,
  service?: DevService,
): OwnedContainer[] {
  const args = [
    "podman",
    "ps",
    "-a",
    "--filter",
    `label=com.docker.compose.project=${projectName}`,
  ];
  if (service) {
    args.push("--filter", `label=com.docker.compose.service=${service}`);
  }
  args.push("--format", "json");

  const res = runSync(args);
  if (res.exitCode !== 0 || !res.stdout) return [];

  try {
    const raw = JSON.parse(res.stdout) as Array<{
      Id?: string;
      Names?: string[];
      Labels?: Record<string, string>;
      State?: string;
      Status?: string;
      Ports?: Array<{ host_ip?: string; host_port?: number; container_port?: number }>;
    }>;

    return raw
      .filter((c) => c.Labels?.["com.docker.compose.project"] === projectName)
      .map((c) => {
        const id = c.Id ?? "";
        const inspectRes = runSync([
          "podman",
          "inspect",
          "--format",
          "{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}",
          id,
        ]);
        return {
          id,
          name: c.Names?.[0] ?? id.slice(0, 12),
          service: c.Labels?.["com.docker.compose.service"] ?? "",
          state: (c.State ?? "").toLowerCase(),
          health: inspectRes.exitCode === 0 ? inspectRes.stdout.trim() : "none",
          ports: c.Ports ?? [],
        };
      });
  } catch {
    return [];
  }
}

async function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.once("listening", () => {
      srv.close(() => resolve(true));
    });
    srv.listen(port, "127.0.0.1");
  });
}

function buildServiceImage(
  projectName: string,
  service: DevService,
  env: Record<string, string | undefined>,
): { ok: boolean; error?: string } {
  const tag = getDevImageTag(projectName, service);
  const args = [
    "podman",
    "build",
    "--target",
    service,
    "-f",
    CONTAINERFILE,
    "-t",
    tag,
  ];

  const extraCa = env.NODE_EXTRA_CA_CERTS?.trim();
  if (extraCa && fs.existsSync(extraCa)) {
    args.push("--secret", `id=extra_ca,src=${extraCa}`);
  }
  args.push(ROOT);

  const res = runSync(args, env);
  if (res.exitCode !== 0) {
    return {
      ok: false,
      error: `建置 ${service} 容器映像失敗（exit ${res.exitCode}）。${res.stderr || res.stdout}`,
    };
  }
  return { ok: true };
}

async function waitForServiceReady(
  projectName: string,
  service: DevService,
  webPort: number,
  timeoutMs = READY_TIMEOUT_MS,
): Promise<{ ok: boolean; reason?: string }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const containers = listOwnedContainers(projectName, service);
    const active = containers.find((c) => c.state === "running");
    if (active) {
      if (service === "web") {
        try {
          const res = await fetch(`http://127.0.0.1:${webPort}/`, {
            cache: "no-store",
          });
          if (res.ok) return { ok: true };
        } catch {
          // keep polling
        }
      } else {
        const apiReady =
          active.health === "healthy" ||
          runSync([
            "podman",
            "exec",
            active.id,
            "bun",
            "-e",
            "const r = await fetch('http://127.0.0.1:3000/api/dev/probe?checkId=00000000-0000-4000-8000-000000000000'); process.exit(r.status === 200 ? 0 : 1);",
          ]).exitCode === 0;
        if (apiReady) {
          const runningWeb = listOwnedContainers(projectName, "web").find(
            (c) => c.state === "running",
          );
          if (!runningWeb) return { ok: true };
          try {
            const webRoot = await fetch(`http://127.0.0.1:${webPort}/`, {
              cache: "no-store",
            });
            if (!webRoot.ok) return { ok: true };
            const viaWeb = await fetch(
              `http://127.0.0.1:${webPort}/api/dev/probe?checkId=00000000-0000-4000-8000-000000000000`,
              { cache: "no-store" },
            );
            if (viaWeb.status === 200) return { ok: true };
          } catch {
            // web not reachable yet or aardvark-dns still reloading; keep polling
          }
        }
      }
    }
    await Bun.sleep(500);
  }
  return {
    ok: false,
    reason: `服務 ${service} 在 ${Math.round(timeoutMs / 1000)} 秒內未就緒。`,
  };
}

export async function devUp(
  services: DevService[],
  env: Record<string, string | undefined> = process.env,
): Promise<number> {
  // Mandatory doctor + isolation check before starting or modifying any container
  const doctor = runDoctor(env);
  if (!doctor.ok || doctor.webPort === null) {
    console.error(formatDoctorReport(doctor));
    return 2;
  }

  const webPort = doctor.webPort;
  const projectName = deriveDevProjectName();
  const toStart: DevService[] = [];

  for (const svc of services) {
    const existing = listOwnedContainers(projectName, svc);
    const running = existing.find((c) => c.state === "running");

    if (running) {
      if (svc === "web") {
        const samePort = running.ports.some(
          (p) => p.host_port === webPort && p.host_ip === "127.0.0.1",
        );
        if (samePort) {
          const ready = await waitForServiceReady(projectName, "web", webPort, 5_000);
          if (ready.ok) {
            console.log(`[dev] 服務 web 已就緒（127.0.0.1:${webPort}），保留既有實例。`);
            continue;
          }
        }
      } else {
        const ready = await waitForServiceReady(projectName, "api", webPort, 5_000);
        if (ready.ok) {
          console.log(`[dev] 服務 api 已就緒（內網 api:3000），保留既有實例。`);
          continue;
        }
      }
    }

    if (svc === "web") {
      const free = await isPortFree(webPort);
      if (!free) {
        console.error(
          `[dev] 啟動失敗：服務 web 指定的連接埠 127.0.0.1:${webPort}（WEB_PORT）已被其他程序占用。`,
        );
        console.error(
          `      本工具不會自動換埠，也不會終止占用者。請釋放該埠或改用其他 WEB_PORT 後重試。`,
        );
        return 1;
      }
    }

    toStart.push(svc);
  }

  if (toStart.length === 0) {
    return 0;
  }

  for (const svc of toStart) {
    console.log(`[dev] 建置 ${svc} 映像...`);
    const built = buildServiceImage(projectName, svc, env);
    if (!built.ok) {
      console.error(`[dev] ${built.error}`);
      return 1;
    }
  }

  const composeEnv: Record<string, string | undefined> = {
    ...env,
    WEB_PORT: String(webPort),
    MOL_DEV_API_IMAGE: getDevImageTag(projectName, "api"),
    MOL_DEV_WEB_IMAGE: getDevImageTag(projectName, "web"),
  };

  console.log(`[dev] 啟動專案 ${projectName} 服務：${toStart.join(", ")}...`);
  const upRes = runSync(
    [
      "podman",
      "compose",
      "-p",
      projectName,
      "-f",
      COMPOSE_DEV_FILE,
      "up",
      "-d",
      "--no-build",
      "--no-deps",
      ...toStart,
    ],
    composeEnv,
  );

  if (upRes.exitCode !== 0) {
    console.error(`[dev] 啟動服務（${toStart.join(", ")}）失敗。`);
    if (upRes.stderr) console.error(upRes.stderr);
    console.error(
      `      請確認 PODMAN_COMPOSE_PROVIDER、WEB_PORT=${webPort} 與個人 Podman socket 狀態。`,
    );
    return 1;
  }

  for (const svc of toStart) {
    const ready = await waitForServiceReady(projectName, svc, webPort, READY_TIMEOUT_MS);
    if (!ready.ok) {
      console.error(`[dev] ${ready.reason}`);
      console.error(
        `      受影響服務：${svc}；請檢查設定項目（WEB_PORT=${webPort}、PODMAN_COMPOSE_PROVIDER）及容器日誌：podman logs ${projectName}-${svc}-1`,
      );
      return 1;
    }
    if (svc === "web") {
      console.log(`[dev] 服務 web 已就緒：http://127.0.0.1:${webPort}/`);
    } else {
      console.log(`[dev] 服務 api 已就緒（僅限開發容器內網 api:3000，不對主機發布連接埠）。`);
    }
  }

  return 0;
}

export async function devStop(
  services?: DevService[],
): Promise<number> {
  // Verify rootless Podman belongs to current user; allow stopping own services even if isolation evidence is absent
  const infoRes = runSync(["podman", "info", "--format", "{{.Host.Security.Rootless}}"]);
  if (infoRes.exitCode !== 0 || infoRes.stdout.trim() !== "true") {
    console.error("[stop] 無法確認目前為本人 rootless Podman 環境，停止操作已取消。");
    return 2;
  }

  const projectName = deriveDevProjectName();
  const targetServices: DevService[] = services && services.length > 0 ? services : ["web", "api"];
  const isFullStop = !services || services.length === 0 || (services.includes("web") && services.includes("api"));

  for (const svc of targetServices) {
    const owned = listOwnedContainers(projectName, svc);
    if (owned.length === 0) {
      console.log(`[stop] 服務 ${svc} 已停止（無屬於本工作區的容器）。`);
      continue;
    }
    for (const c of owned) {
      if (c.state === "running") {
        runSync(["podman", "stop", "-t", "5", c.id]);
      }
      runSync(["podman", "rm", "-f", c.id]);
      console.log(`[stop] 已停止並移除本工作區服務 ${svc}（${c.name}）。`);
    }
  }

  if (isFullStop) {
    const remaining = listOwnedContainers(projectName);
    if (remaining.length === 0) {
      runSync(["podman", "network", "rm", "-f", `${projectName}_dev-internal`]);
    }
  }

  return 0;
}

if (import.meta.main) {
  const [action, target] = process.argv.slice(2);
  let code = 2;
  if (action === "up") {
    const svcs: DevService[] =
      target === "web" ? ["web"] : target === "api" ? ["api"] : ["api", "web"];
    code = await devUp(svcs, process.env);
  } else if (action === "stop") {
    const svcs: DevService[] | undefined =
      target === "web" ? ["web"] : target === "api" ? ["api"] : undefined;
    code = await devStop(svcs);
  } else {
    console.error("用法：bun scripts/compose.ts <up|stop> [web|api]");
    code = 2;
  }
  process.exit(code);
}
