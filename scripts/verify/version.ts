import fs from "node:fs";
import path from "node:path";
import { runDoctor } from "../doctor";

export type VerifyFaultMode = "missing-livekit" | "drop-join-event";

export const PINNED_IMAGES = {
  bun: "docker.io/oven/bun:1.3.5-debian@sha256:b5cf5ca5dc3e2a02d805802ba089401c4beabf597daabbf35a17b8e82dc2f7bc",
  playwright:
    "mcr.microsoft.com/playwright:v1.52.0-noble@sha256:891f067b28ce2b6ee763aca5ec49b16cede0c87eb35bf01c4f2d86d52cbf3af7",
  postgres:
    "docker.io/library/postgres:19-alpine@sha256:6b82e2d3451fb17269ec8993e3aaad8e02f8d729c8c207a0a3cb83a3e938b6b8",
  redis:
    "docker.io/library/redis:7-alpine@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe",
  livekit:
    "docker.io/livekit/livekit-server:v1.8.4@sha256:07431479ff3a6be9ba3688534d70ecde132d56bca220584f0c9fff9c167c6589",
} as const;

export interface EnvironmentSnapshot {
  platform: string;
  arch: string;
  bunVersion: string | null;
  podmanVersion: string | null;
  podmanRootless: boolean | null;
  composeProvider: string | null;
  composeVersion: string | null;
  browserVersion: string | null;
  images: {
    bun: string;
    playwright: string;
    postgres: string;
    redis: string;
    livekit: string;
  };
  faultMode: VerifyFaultMode | null;
  notes: string[];
}

export interface ProjectVersion {
  versionId: string;
  revision: string | null;
}

const ROOT_FILES = [
  "package.json",
  "bun.lock",
  "tsconfig.base.json",
  "tsconfig.json",
  "README.md",
  ".gitignore",
  ".containerignore",
];

const INCLUDE_DIRS = ["apps", "packages", "scripts", "tests", "infra"];

const EXCLUDED_DIR_NAMES = new Set([
  "node_modules",
  "dist",
  "build",
  ".artifacts",
  ".git",
  "coverage",
  "playwright-report",
  "test-results",
]);

function isExcludedFile(name: string): boolean {
  if (name.startsWith(".env") && !name.endsWith(".example") && !name.endsWith(".template")) {
    return true;
  }
  if (
    name.endsWith(".key") ||
    name.endsWith(".crt") ||
    name.endsWith(".pem") ||
    name.endsWith(".log") ||
    name.endsWith(".tmp")
  ) {
    return true;
  }
  return false;
}

function collectFiles(rootDir: string, relDir: string, out: string[]): void {
  const absDir = path.join(rootDir, relDir);
  if (!fs.existsSync(absDir)) return;
  const entries = fs.readdirSync(absDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (EXCLUDED_DIR_NAMES.has(entry.name)) continue;
      collectFiles(rootDir, path.join(relDir, entry.name), out);
    } else if (entry.isFile()) {
      if (isExcludedFile(entry.name)) continue;
      out.push(path.join(relDir, entry.name).split(path.sep).join("/"));
    }
  }
}

function detectGitRevision(rootDir: string): string | null {
  try {
    const proc = Bun.spawnSync(["git", "rev-parse", "HEAD"], {
      cwd: rootDir,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode === 0) {
      const rev = proc.stdout.toString("utf8").trim();
      if (/^[0-9a-f]{7,40}$/i.test(rev)) return rev;
    }
  } catch {
    // non-git workspace
  }
  return null;
}

export async function computeProjectVersion(
  rootDir: string,
): Promise<ProjectVersion> {
  const files: string[] = [];
  for (const rf of ROOT_FILES) {
    if (fs.existsSync(path.join(rootDir, rf))) {
      files.push(rf);
    }
  }
  for (const dir of INCLUDE_DIRS) {
    collectFiles(rootDir, dir, files);
  }
  files.sort();

  const hasher = new Bun.CryptoHasher("sha256");
  for (const rel of files) {
    const data = fs.readFileSync(path.join(rootDir, rel));
    hasher.update(`${rel}\0${data.byteLength}\0`);
    hasher.update(data);
  }

  return {
    versionId: hasher.digest("hex"),
    revision: detectGitRevision(rootDir),
  };
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

export async function detectBrowserVersion(opts?: {
  executablePath?: string | null;
}): Promise<string | null> {
  try {
    let execPath = opts?.executablePath;
    if (execPath === undefined) {
      const pw = await import("@playwright/test");
      execPath = pw.chromium.executablePath();
    }
    if (!execPath || !fs.existsSync(execPath)) {
      return null;
    }
    const proc = Bun.spawnSync([execPath, "--version"], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 5_000,
    });
    if (proc.exitCode !== 0) return null;
    const raw = proc.stdout.toString("utf8").trim();
    const match = raw.match(/(\d+\.\d+\.\d+\.\d+)/);
    return match?.[1] ?? (raw || null);
  } catch {
    return null;
  }
}

export async function collectEnvironmentSnapshot(
  faultMode: VerifyFaultMode | null,
  opts?: {
    browserVersion?: string | null;
    browserExecutablePath?: string | null;
    env?: NodeJS.ProcessEnv;
  },
): Promise<{ environmentId: string; environment: EnvironmentSnapshot }> {
  const env = opts?.env ?? process.env;
  const doc = await runDoctor(env);
  const notes: string[] = [];

  const bunVersion = doc.bunVersion;
  if (!bunVersion) notes.push("無法確認 Bun 版本");

  const podmanVersion = doc.podmanVersion;
  const podmanRootless = doc.podmanRootless;
  if (!podmanVersion) notes.push("無法確認 rootless Podman 版本");

  const composeProvider =
    doc.composeProvider ??
    (env.PODMAN_COMPOSE_PROVIDER && path.isAbsolute(env.PODMAN_COMPOSE_PROVIDER)
      ? env.PODMAN_COMPOSE_PROVIDER
      : null);
  const composeVersion = doc.composeVersion;
  if (!composeVersion) notes.push("無法確認外部 Compose 提供者版本");

  let browserVersion: string | null;
  if (opts && "browserVersion" in opts) {
    browserVersion = opts.browserVersion ?? null;
  } else {
    browserVersion = await detectBrowserVersion({
      executablePath: opts?.browserExecutablePath,
    });
  }
  if (!browserVersion) {
    notes.push("無法確認 Chromium 瀏覽器版本");
  }

  const environment: EnvironmentSnapshot = {
    platform: process.platform,
    arch: process.arch,
    bunVersion,
    podmanVersion,
    podmanRootless,
    composeProvider,
    composeVersion,
    browserVersion,
    images: { ...PINNED_IMAGES },
    faultMode,
    notes,
  };

  const environmentId = new Bun.CryptoHasher("sha256")
    .update(canonicalJson(environment))
    .digest("hex");

  return { environmentId, environment };
}

export function workspaceHash(rootDir: string): string {
  return new Bun.CryptoHasher("sha256")
    .update(path.resolve(rootDir))
    .digest("hex")
    .slice(0, 12);
}
