import fs from "node:fs";
import path from "node:path";
import type { VerificationRun } from "./report";
import { workspaceHash } from "./version";

const ROOT = path.resolve(import.meta.dir, "../..");
const UUID_V4_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export interface RunMetadata {
  runId: string;
  workspaceHash: string;
  projectName: string;
  tempDir?: string;
  status: "running" | "stopped" | "cleaned";
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function isRunActiveInLock(rootDir: string, runId: string): boolean {
  const lockPath = path.join(rootDir, ".artifacts/compat/.lock");
  if (!fs.existsSync(lockPath)) return false;
  try {
    const data = JSON.parse(fs.readFileSync(lockPath, "utf8")) as {
      pid?: number;
      runId?: string;
    };
    return (
      data.runId === runId &&
      typeof data.pid === "number" &&
      isProcessAlive(data.pid)
    );
  } catch {
    return false;
  }
}

function listOwnedIds(
  kind: "ps" | "network" | "volume",
  runId: string,
  wsHash: string,
): { ok: boolean; ids: string[]; error?: string } {
  const args =
    kind === "ps"
      ? [
          "podman",
          "ps",
          "-a",
          "--filter",
          `label=mol.kind=verify`,
          "--filter",
          `label=mol.run_id=${runId}`,
          "--filter",
          `label=mol.workspace=${wsHash}`,
          "--format",
          "{{.ID}}",
        ]
      : kind === "network"
        ? [
            "podman",
            "network",
            "ls",
            "--filter",
            `label=mol.kind=verify`,
            "--filter",
            `label=mol.run_id=${runId}`,
            "--filter",
            `label=mol.workspace=${wsHash}`,
            "--format",
            "{{.ID}}",
          ]
        : [
            "podman",
            "volume",
            "ls",
            "--filter",
            `label=mol.kind=verify`,
            "--filter",
            `label=mol.run_id=${runId}`,
            "--filter",
            `label=mol.workspace=${wsHash}`,
            "--format",
            "{{.Name}}",
          ];

  const proc = Bun.spawnSync(args, { stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    return {
      ok: false,
      ids: [],
      error: proc.stderr.toString("utf8").trim() || `podman ${kind} failed`,
    };
  }
  const ids = proc.stdout
    .toString("utf8")
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  return { ok: true, ids };
}

export function cleanupRunResources(params: {
  runId: string;
  wsHash: string;
  tempDir?: string;
}): { ok: boolean; remaining: number; errors: string[] } {
  const errors: string[] = [];

  const containers = listOwnedIds("ps", params.runId, params.wsHash);
  if (!containers.ok) {
    errors.push(containers.error ?? "無法列出本輪容器");
  } else {
    for (const cid of containers.ids) {
      const rm = Bun.spawnSync(["podman", "rm", "-f", "-v", cid], {
        stdout: "pipe",
        stderr: "pipe",
      });
      if (rm.exitCode !== 0) {
        errors.push(`移除容器 ${cid} 失敗`);
      }
    }
  }

  const networks = listOwnedIds("network", params.runId, params.wsHash);
  if (!networks.ok) {
    errors.push(networks.error ?? "無法列出本輪網路");
  } else {
    for (const nid of networks.ids) {
      const rm = Bun.spawnSync(["podman", "network", "rm", "-f", nid], {
        stdout: "pipe",
        stderr: "pipe",
      });
      if (rm.exitCode !== 0) {
        errors.push(`移除網路 ${nid} 失敗`);
      }
    }
  }

  const volumes = listOwnedIds("volume", params.runId, params.wsHash);
  if (!volumes.ok) {
    errors.push(volumes.error ?? "無法列出本輪磁碟區");
  } else {
    for (const vid of volumes.ids) {
      const rm = Bun.spawnSync(["podman", "volume", "rm", "-f", vid], {
        stdout: "pipe",
        stderr: "pipe",
      });
      if (rm.exitCode !== 0) {
        errors.push(`移除磁碟區 ${vid} 失敗`);
      }
    }
  }

  if (
    params.tempDir &&
    params.tempDir.startsWith("/tmp/mol-verify-") &&
    fs.existsSync(params.tempDir)
  ) {
    try {
      fs.rmSync(params.tempDir, { recursive: true, force: true });
    } catch {
      errors.push("移除暫存設定目錄失敗");
    }
  }

  // Confirm 0 remaining resources for this runId + workspace
  const remC = listOwnedIds("ps", params.runId, params.wsHash);
  const remN = listOwnedIds("network", params.runId, params.wsHash);
  const remV = listOwnedIds("volume", params.runId, params.wsHash);
  const remaining = remC.ids.length + remN.ids.length + remV.ids.length;

  return {
    ok: errors.length === 0 && remaining === 0,
    remaining,
    errors,
  };
}

export function getRunMetaPath(rootDir: string, runId: string): string {
  return path.join(rootDir, ".artifacts/compat/.meta", `${runId}.json`);
}

export function writeRunMetadata(
  rootDir: string,
  meta: RunMetadata,
): void {
  const metaPath = getRunMetaPath(rootDir, meta.runId);
  const metaDir = path.dirname(metaPath);
  fs.mkdirSync(metaDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(metaDir, 0o700);
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), { mode: 0o600 });
}

export async function verifyClean(
  runId: string | undefined,
  rootDir = ROOT,
): Promise<{ exitCode: 0 | 1 | 2; message: string }> {
  if (!runId || !UUID_V4_RE.test(runId)) {
    return {
      exitCode: 2,
      message: "請提供有效的 UUID v4 輪次識別：bun run verify:clean <runId>",
    };
  }

  const runDir = path.join(rootDir, ".artifacts/compat", runId);
  const metaPath = getRunMetaPath(rootDir, runId);
  const reportPath = path.join(runDir, "report.json");

  if (!fs.existsSync(metaPath) || !fs.existsSync(reportPath)) {
    return {
      exitCode: 2,
      message: `本工作區找不到輪次 ${runId} 的紀錄或歸屬資訊，未變更任何資源。`,
    };
  }

  let meta: RunMetadata;
  let report: VerificationRun;
  try {
    meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as RunMetadata;
    report = JSON.parse(fs.readFileSync(reportPath, "utf8")) as VerificationRun;
  } catch {
    return {
      exitCode: 2,
      message: `無法解析輪次 ${runId} 的歸屬資訊，未變更任何資源。`,
    };
  }

  const expectedWs = workspaceHash(rootDir);
  if (meta.runId !== runId || meta.workspaceHash !== expectedWs) {
    return {
      exitCode: 2,
      message: `輪次 ${runId} 不屬於目前工作區，拒絕清理。`,
    };
  }

  if (isRunActiveInLock(rootDir, runId)) {
    return {
      exitCode: 2,
      message: `輪次 ${runId} 仍在執行中，拒絕清理。`,
    };
  }

  // Only incomplete runs (interrupted or cleanup-failed: finishedAt === null) are eligible
  if (report.finishedAt !== null) {
    return {
      exitCode: 2,
      message: `輪次 ${runId} 已完成封存（finishedAt 非空），不符合重試清理條件，未變更任何資源。`,
    };
  }

  const res = cleanupRunResources({
    runId,
    wsHash: expectedWs,
    tempDir: meta.tempDir,
  });

  if (!res.ok) {
    return {
      exitCode: 1,
      message: `輪次 ${runId} 仍有 ${res.remaining} 項殘留資源未能清理（${res.errors.join("; ")}），可再次執行 verify:clean 重試。`,
    };
  }

  // Update meta.json status only; NEVER modify report.json or summary.txt!
  try {
    fs.writeFileSync(
      metaPath,
      JSON.stringify({ ...meta, status: "cleaned" }, null, 2),
      { mode: 0o600 },
    );
  } catch {
    // non-fatal
  }

  return {
    exitCode: 0,
    message: `已完成輪次 ${runId} 剩餘資源清理（原報告與放行判定未變更；請重新執行 bun run verify 取得新結果）。`,
  };
}

if (import.meta.main) {
  const [runId] = process.argv.slice(2);
  const res = await verifyClean(runId, ROOT);
  if (res.exitCode === 0) {
    console.log(res.message);
  } else {
    console.error(res.message);
  }
  process.exit(res.exitCode);
}
