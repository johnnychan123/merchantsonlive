import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface CheckItem {
  name: string;
  ok: boolean;
  detail: string;
  fix?: string;
}

export interface IsolationEvidence {
  ok: boolean;
  mode: "personal-netns" | "dedicated-vm" | null;
  source: string;
  ownerUid: number;
  ownerUser: string;
  networkNamespace: string | null;
  publishBoundary: string | null;
  sharedPublishNamespace: boolean | null;
  detail: string;
  fix?: string;
}

export interface DoctorReport {
  ok: boolean;
  platform: string;
  arch: string;
  bunVersion: string | null;
  podmanVersion: string | null;
  podmanRootless: boolean | null;
  podmanSocket: string | null;
  composeProvider: string | null;
  composeVersion: string | null;
  webPort: number | null;
  isolation: IsolationEvidence;
  checks: CheckItem[];
}

export interface IsolationAttestationFile {
  ownerUid: number;
  ownerUser: string;
  networkNamespace: string;
  podmanPublishNamespace: string;
  publishBoundary: "personal-netns" | "dedicated-vm" | "shared-host";
  sharedPublishNamespace: boolean;
  publishHost?: string;
}

export interface IsolationDeps {
  currentUid: number;
  currentUser: string;
  env: Record<string, string | undefined>;
  statSync: (p: string) => { uid: number; gid: number; mode: number; isFile: () => boolean };
  readFileSync: (p: string) => string;
  readlinkSync: (p: string) => string;
  existsSync: (p: string) => boolean;
  podmanSocketPath: string | null;
  podmanSocketValid: boolean;
  podmanRootless: boolean;
}

const DEFAULT_ATTESTATION_PATHS = [
  "/run/mol/dev-isolation.json",
  "/etc/mol/dev-isolation.json",
];

const EXPECTED_BUN_VERSION = "1.3.5";

function isRootReadOnly(stat: { uid: number; mode: number }): boolean {
  return stat.uid === 0 && (stat.mode & 0o022) === 0;
}

function readNetNs(deps: Pick<IsolationDeps, "readlinkSync">): string | null {
  try {
    return deps.readlinkSync("/proc/self/ns/net");
  } catch {
    return null;
  }
}

function parseWslDefaultUser(content: string): string | null {
  let inUserSection = false;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      inUserSection = line.slice(1, -1).trim().toLowerCase() === "user";
      continue;
    }
    if (inUserSection) {
      const m = /^default\s*=\s*([^\s]+)$/i.exec(line);
      if (m?.[1]) return m[1];
    }
  }
  return null;
}

function parseInteractiveUsers(passwdContent: string): Array<{ user: string; uid: number }> {
  const users: Array<{ user: string; uid: number }> = [];
  for (const rawLine of passwdContent.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split(":");
    if (parts.length < 7) continue;
    const user = parts[0] ?? "";
    const uid = Number(parts[2]);
    const shell = parts[6] ?? "";
    if (
      Number.isInteger(uid) &&
      uid >= 1000 &&
      uid < 65534 &&
      !shell.endsWith("/nologin") &&
      !shell.endsWith("/false")
    ) {
      users.push({ user, uid });
    }
  }
  return users;
}

export function verifyIsolation(deps: IsolationDeps): IsolationEvidence {
  const netns = readNetNs(deps);
  const explicitPath = deps.env.MOL_ISOLATION_ATTESTATION?.trim() || null;

  const candidatePaths = explicitPath
    ? [explicitPath]
    : DEFAULT_ATTESTATION_PATHS.filter((p) => deps.existsSync(p));

  if (explicitPath && !deps.existsSync(explicitPath)) {
    return {
      ok: false,
      mode: null,
      source: explicitPath,
      ownerUid: deps.currentUid,
      ownerUser: deps.currentUser,
      networkNamespace: netns,
      publishBoundary: null,
      sharedPublishNamespace: null,
      detail: "缺少管理端唯讀隔離證據檔案，無法確認發布位置為本人專用。",
      fix: "請由主機管理端佈建個人隔離環境（專用網路命名空間或單人虛擬機）並提供 root 唯讀歸屬證據後再重試。",
    };
  }

  if (candidatePaths.length > 0) {
    const filePath = candidatePaths[0]!;
    let raw: string;
    let parsed: Partial<IsolationAttestationFile>;
    try {
      raw = deps.readFileSync(filePath);
      parsed = JSON.parse(raw) as Partial<IsolationAttestationFile>;
    } catch {
      return {
        ok: false,
        mode: null,
        source: filePath,
        ownerUid: deps.currentUid,
        ownerUser: deps.currentUser,
        networkNamespace: netns,
        publishBoundary: null,
        sharedPublishNamespace: null,
        detail: "管理端隔離證據無法解析或格式無效。",
        fix: "請主機管理端重新產生合法的唯讀隔離證據檔案。",
      };
    }

    if (
      parsed.ownerUid !== deps.currentUid ||
      parsed.ownerUser !== deps.currentUser
    ) {
      return {
        ok: false,
        mode: null,
        source: filePath,
        ownerUid: deps.currentUid,
        ownerUser: deps.currentUser,
        networkNamespace: netns,
        publishBoundary: parsed.publishBoundary ?? null,
        sharedPublishNamespace:
          typeof parsed.sharedPublishNamespace === "boolean"
            ? parsed.sharedPublishNamespace
            : null,
        detail: `使用者歸屬不符（目前為 ${deps.currentUser}/${deps.currentUid}，證據標示 ${String(parsed.ownerUser)}/${String(parsed.ownerUid)}）。`,
        fix: "請切換至屬於本人的個人隔離工作階段，切勿共用他人隔離環境。",
      };
    }

    if (
      parsed.sharedPublishNamespace !== false ||
      (parsed.publishBoundary !== "personal-netns" &&
        parsed.publishBoundary !== "dedicated-vm")
    ) {
      return {
        ok: false,
        mode: null,
        source: filePath,
        ownerUid: deps.currentUid,
        ownerUser: deps.currentUser,
        networkNamespace: netns,
        publishBoundary: parsed.publishBoundary ?? null,
        sharedPublishNamespace: parsed.sharedPublishNamespace ?? true,
        detail:
          "Podman 實際發布位置由多人共用（僅綁定 127.0.0.1 或容器內私網不足以隔離其他本機使用者）。",
        fix: "請向管理端申請個人專用網路命名空間或單人專用虛擬機，確保發布位置不與其他使用者共用。",
      };
    }

    if (
      !netns ||
      !parsed.networkNamespace ||
      parsed.networkNamespace !== netns ||
      parsed.podmanPublishNamespace !== netns
    ) {
      return {
        ok: false,
        mode: null,
        source: filePath,
        ownerUid: deps.currentUid,
        ownerUser: deps.currentUser,
        networkNamespace: netns,
        publishBoundary: parsed.publishBoundary,
        sharedPublishNamespace: false,
        detail:
          "目前工作階段的網路命名空間與 Podman 實際發布位置不一致，無法確認同屬本人隔離邊界。",
        fix: "請確認目前 shell 與使用者 Podman socket 皆執行於同一管理端分配的個人隔離環境中。",
      };
    }

    let st: { uid: number; gid: number; mode: number; isFile: () => boolean };
    try {
      st = deps.statSync(filePath);
    } catch {
      return {
        ok: false,
        mode: null,
        source: filePath,
        ownerUid: deps.currentUid,
        ownerUser: deps.currentUser,
        networkNamespace: netns,
        publishBoundary: parsed.publishBoundary,
        sharedPublishNamespace: false,
        detail: "無法核對隔離證據檔案的所有權與權限。",
        fix: "請主機管理端提供 root 擁有且一般使用者唯讀的隔離證據檔案。",
      };
    }

    if (!st.isFile() || !isRootReadOnly(st)) {
      return {
        ok: false,
        mode: null,
        source: filePath,
        ownerUid: deps.currentUid,
        ownerUser: deps.currentUser,
        networkNamespace: netns,
        publishBoundary: parsed.publishBoundary,
        sharedPublishNamespace: false,
        detail:
          "隔離證據檔案非管理端唯讀（必須由 root 擁有且不可由一般使用者寫入；不得以使用者自填旗標或檔案替代）。",
        fix: "請由主機管理端建立 root 擁有（chmod 0444/0644）的唯讀工作階段隔離證據。",
      };
    }

    if (!deps.podmanRootless || !deps.podmanSocketValid) {
      return {
        ok: false,
        mode: null,
        source: filePath,
        ownerUid: deps.currentUid,
        ownerUser: deps.currentUser,
        networkNamespace: netns,
        publishBoundary: parsed.publishBoundary,
        sharedPublishNamespace: false,
        detail: "Podman 未處於本人 rootless 使用者 socket 狀態，無法確認發布歸屬。",
        fix: "請啟用本人 rootless Podman 使用者 socket（systemctl --user enable --now podman.socket）。",
      };
    }

    return {
      ok: true,
      mode: parsed.publishBoundary,
      source: filePath,
      ownerUid: deps.currentUid,
      ownerUser: deps.currentUser,
      networkNamespace: netns,
      publishBoundary: parsed.publishBoundary,
      sharedPublishNamespace: false,
      detail: `已透過管理端唯讀證據確認本人專用隔離環境（${parsed.publishBoundary}，${netns}）。`,
    };
  }

  // Fallback for dedicated single-user VM with kernel & root-owned admin metadata (e.g. personal WSL2 VM)
  if (
    !explicitPath &&
    deps.existsSync("/proc/version") &&
    deps.existsSync("/etc/wsl.conf") &&
    deps.existsSync("/etc/passwd")
  ) {
    try {
      const kernelVersion = deps.readFileSync("/proc/version");
      const wslStat = deps.statSync("/etc/wsl.conf");
      const passwdStat = deps.statSync("/etc/passwd");
      const isWsl2 = /WSL2/i.test(kernelVersion);
      if (isWsl2 && isRootReadOnly(wslStat) && isRootReadOnly(passwdStat)) {
        const wslDefaultUser = parseWslDefaultUser(deps.readFileSync("/etc/wsl.conf"));
        const interactiveUsers = parseInteractiveUsers(deps.readFileSync("/etc/passwd"));
        const isSoleOwner =
          interactiveUsers.length === 1 &&
          interactiveUsers[0]?.uid === deps.currentUid &&
          interactiveUsers[0]?.user === deps.currentUser &&
          wslDefaultUser === deps.currentUser;

        if (isSoleOwner && netns && deps.podmanRootless && deps.podmanSocketValid) {
          return {
            ok: true,
            mode: "dedicated-vm",
            source: "dedicated-wsl2-vm(/proc/version,/etc/wsl.conf,/etc/passwd)",
            ownerUid: deps.currentUid,
            ownerUser: deps.currentUser,
            networkNamespace: netns,
            publishBoundary: "dedicated-vm",
            sharedPublishNamespace: false,
            detail: `已透過核心與管理端唯讀設定確認單人專用虛擬機（${deps.currentUser}/${deps.currentUid}，${netns}），Podman 發布位置僅供本人使用。`,
          };
        }
      }
    } catch {
      // Fall through to missing evidence failure
    }
  }

  return {
    ok: false,
    mode: null,
    source: "none",
    ownerUid: deps.currentUid,
    ownerUser: deps.currentUser,
    networkNamespace: netns,
    publishBoundary: null,
    sharedPublishNamespace: null,
    detail:
      "缺少主機管理端提供的唯讀個人隔離證據；在共用主機上，僅憑一般使用者、rootless Podman、容器私網或 127.0.0.1 皆不足以證明發布位置由本人專用。",
    fix: "請改用管理端提供的個人專用虛擬機或個人隔離網路命名空間，並配置 root 唯讀證據檔 /run/mol/dev-isolation.json 或 /etc/mol/dev-isolation.json。",
  };
}

function runSync(
  cmd: string[],
  env?: Record<string, string | undefined>,
): { exitCode: number; stdout: string; stderr: string } {
  try {
    const proc = Bun.spawnSync(cmd, {
      env: env ? (env as Record<string, string>) : undefined,
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      exitCode: proc.exitCode,
      stdout: proc.stdout.toString("utf8").trim(),
      stderr: proc.stderr.toString("utf8").trim(),
    };
  } catch (err) {
    return {
      exitCode: 127,
      stdout: "",
      stderr: err instanceof Error ? err.message : String(err),
    };
  }
}

export function runDoctor(env: Record<string, string | undefined> = process.env): DoctorReport {
  const checks: CheckItem[] = [];
  const uid = typeof process.getuid === "function" ? process.getuid() : -1;
  const user = os.userInfo().username;

  // 1. Bun version
  const bunRes = runSync(["bun", "--version"], env);
  const bunVersion = bunRes.exitCode === 0 ? bunRes.stdout : null;
  const bunOk = bunVersion === EXPECTED_BUN_VERSION;
  checks.push({
    name: "bun",
    ok: bunOk,
    detail: bunVersion
      ? `Bun ${bunVersion}（基準 ${EXPECTED_BUN_VERSION}）`
      : "找不到 Bun 執行檔",
    fix: bunOk ? undefined : `請安裝並切換至 Bun ${EXPECTED_BUN_VERSION}。`,
  });

  // 2. Podman version & rootless
  const podmanVerRes = runSync(["podman", "--version"], env);
  const podmanVersion = podmanVerRes.exitCode === 0 ? podmanVerRes.stdout : null;
  const podmanInfoRes = runSync(["podman", "info", "--format", "json"], env);
  let podmanRootless: boolean | null = null;
  let remoteSocketPath: string | null = null;
  let remoteSocketExists = false;

  if (podmanInfoRes.exitCode === 0 && podmanInfoRes.stdout) {
    try {
      const info = JSON.parse(podmanInfoRes.stdout) as {
        host?: {
          security?: { rootless?: boolean };
          remoteSocket?: { path?: string; exists?: boolean };
        };
      };
      podmanRootless = info.host?.security?.rootless ?? null;
      remoteSocketPath = info.host?.remoteSocket?.path ?? null;
      remoteSocketExists = info.host?.remoteSocket?.exists === true;
    } catch {
      podmanRootless = null;
    }
  }

  checks.push({
    name: "podman",
    ok: Boolean(podmanVersion && podmanRootless === true),
    detail: podmanVersion
      ? `${podmanVersion}（rootless=${String(podmanRootless)}）`
      : "無法取得 Podman 版本與資訊",
    fix:
      podmanVersion && podmanRootless === true
        ? undefined
        : "請確認已安裝 rootless Podman，且以一般個人使用者執行。",
  });

  // 3. Podman user socket
  const fallbackSocket = path.join(
    env.XDG_RUNTIME_DIR || `/run/user/${uid}`,
    "podman/podman.sock",
  );
  const socketPath = remoteSocketPath || fallbackSocket;
  let podmanSocketValid = false;
  let socketDetail = `找不到使用者 socket：${socketPath}`;
  if (fs.existsSync(socketPath)) {
    try {
      const st = fs.statSync(socketPath);
      const isSock = st.isSocket();
      const ownedByUser = st.uid === uid;
      const noWorldAccess = (st.mode & 0o007) === 0;
      podmanSocketValid = isSock && ownedByUser && noWorldAccess && (remoteSocketExists || isSock);
      socketDetail = podmanSocketValid
        ? `使用者 socket 可用：${socketPath}`
        : `socket 權限或所有權異常：${socketPath}（uid=${st.uid}）`;
    } catch {
      podmanSocketValid = false;
    }
  }
  checks.push({
    name: "podman-socket",
    ok: podmanSocketValid,
    detail: socketDetail,
    fix: podmanSocketValid
      ? undefined
      : "請啟動本人 Podman 使用者 socket：systemctl --user enable --now podman.socket。",
  });

  // 4. Explicit PODMAN_COMPOSE_PROVIDER (absolute path, executable, real version)
  const provider = env.PODMAN_COMPOSE_PROVIDER?.trim() || null;
  let composeVersion: string | null = null;
  let providerOk = false;
  let providerDetail = "";
  let providerFix: string | undefined;

  if (!provider) {
    providerDetail = "缺少必要環境變數 PODMAN_COMPOSE_PROVIDER（不得由 PATH 猜測或靜默替換）。";
    providerFix =
      "請設定已核准提供者的絕對路徑，例如：export PODMAN_COMPOSE_PROVIDER=/usr/libexec/docker/cli-plugins/docker-compose";
  } else if (!path.isAbsolute(provider)) {
    providerDetail = `PODMAN_COMPOSE_PROVIDER 必須為絕對路徑：${provider}`;
    providerFix = "請改為完整絕對路徑（以 / 開頭），不可僅填寫指令名稱。";
  } else {
    let executable = false;
    try {
      fs.accessSync(provider, fs.constants.X_OK);
      executable = fs.statSync(provider).isFile();
    } catch {
      executable = false;
    }
    if (!executable) {
      providerDetail = `PODMAN_COMPOSE_PROVIDER 指向的檔案不存在或不可執行：${provider}`;
      providerFix = "請確認已安裝外部 Compose 提供者並設定正確的絕對路徑。";
    } else {
      const compRes = runSync(["podman", "compose", "version"], env);
      const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "");
      const stdoutLines = stripAnsi(compRes.stdout)
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith(">>>>"));
      const stderrLines = stripAnsi(compRes.stderr)
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith(">>>>"));
      composeVersion =
        compRes.exitCode === 0
          ? (stdoutLines.at(-1) ?? stderrLines.at(-1) ?? null)
          : null;
      providerOk = compRes.exitCode === 0 && Boolean(composeVersion);
      providerDetail = providerOk
        ? `${provider}（${composeVersion}）`
        : `podman compose version 執行失敗（提供者：${provider}）`;
      if (!providerOk) {
        providerFix = "請確認 PODMAN_COMPOSE_PROVIDER 與 rootless Podman 相容且可正常回報版本。";
      }
    }
  }
  checks.push({
    name: "compose-provider",
    ok: providerOk,
    detail: providerDetail,
    fix: providerFix,
  });

  // 5. WEB_PORT validation
  const rawPort = env.WEB_PORT?.trim();
  let webPort: number | null = 5173;
  let portOk = true;
  if (rawPort !== undefined && rawPort !== "") {
    const parsedPort = Number(rawPort);
    if (!Number.isInteger(parsedPort) || parsedPort < 1024 || parsedPort > 65535) {
      portOk = false;
      webPort = null;
    } else {
      webPort = parsedPort;
    }
  }
  checks.push({
    name: "web-port",
    ok: portOk,
    detail: portOk ? `WEB_PORT=${webPort}（僅發布至 127.0.0.1）` : `無效的 WEB_PORT 設定`,
    fix: portOk ? undefined : "請將 WEB_PORT 設為 1024 至 65535 之間的整數，或移除以使用預設 5173。",
  });

  // 6. Personal isolation & publish-boundary check
  const isolation = verifyIsolation({
    currentUid: uid,
    currentUser: user,
    env,
    statSync: (p) => fs.statSync(p),
    readFileSync: (p) => fs.readFileSync(p, "utf8"),
    readlinkSync: (p) => fs.readlinkSync(p),
    existsSync: (p) => fs.existsSync(p),
    podmanSocketPath: socketPath,
    podmanSocketValid,
    podmanRootless: podmanRootless === true,
  });
  checks.push({
    name: "isolation",
    ok: isolation.ok,
    detail: isolation.detail,
    fix: isolation.fix,
  });

  const ok = checks.every((c) => c.ok);
  return {
    ok,
    platform: process.platform,
    arch: process.arch,
    bunVersion,
    podmanVersion,
    podmanRootless,
    podmanSocket: podmanSocketValid ? socketPath : null,
    composeProvider: providerOk ? provider : null,
    composeVersion,
    webPort,
    isolation,
    checks,
  };
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [];
  lines.push("開發環境與個人隔離檢查結果：");
  for (const item of report.checks) {
    const mark = item.ok ? "[通過]" : "[受阻]";
    lines.push(`  ${mark} ${item.name}: ${item.detail}`);
    if (!item.ok && item.fix) {
      lines.push(`        修正方式：${item.fix}`);
    }
  }
  lines.push(
    report.ok
      ? "總結：基本開發環境與個人隔離條件已就緒（不代表六組相容性驗證已通過）。"
      : "總結：先決條件或個人隔離未通過，拒絕啟動服務。",
  );
  return lines.join("\n");
}

if (import.meta.main) {
  const asJson = process.argv.includes("--json");
  const report = runDoctor(process.env);
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatDoctorReport(report));
  }
  process.exit(report.ok ? 0 : 2);
}
