import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { runSteps } from "../../scripts/workspace";

const ROOT = path.resolve(import.meta.dir, "../..");
const CONTRACTS_DIST = path.join(ROOT, "packages/contracts/dist");
const WEB_DIST = path.join(ROOT, "apps/web/dist");
const API_DIST = path.join(ROOT, "apps/api/dist");

function runRoot(args: string[]): {
  exitCode: number;
  stdout: string;
  stderr: string;
} {
  const proc = Bun.spawnSync(args, {
    cwd: ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString("utf8"),
    stderr: proc.stderr.toString("utf8"),
  };
}

function cleanDists() {
  fs.rmSync(CONTRACTS_DIST, { recursive: true, force: true });
  fs.rmSync(WEB_DIST, { recursive: true, force: true });
  fs.rmSync(API_DIST, { recursive: true, force: true });
}

describe("Workspace Independent & Combined Check/Build (US2)", () => {
  test("check:web and build:web succeed cleanly without building api or starting containers", () => {
    cleanDists();

    const checkRes = runRoot(["bun", "run", "check:web"]);
    expect(checkRes.exitCode, checkRes.stderr || checkRes.stdout).toBe(0);
    expect(fs.existsSync(CONTRACTS_DIST)).toBe(true);
    expect(fs.existsSync(API_DIST)).toBe(false);

    const buildRes = runRoot(["bun", "run", "build:web"]);
    expect(buildRes.exitCode, buildRes.stderr || buildRes.stdout).toBe(0);
    expect(fs.existsSync(path.join(WEB_DIST, "index.html"))).toBe(true);
    expect(fs.existsSync(API_DIST)).toBe(false);
  }, 60_000);

  test("check:api and build:api succeed cleanly without building web, and Bun loads compiled API with metadata", () => {
    cleanDists();

    const checkRes = runRoot(["bun", "run", "check:api"]);
    expect(checkRes.exitCode, checkRes.stderr || checkRes.stdout).toBe(0);
    expect(fs.existsSync(CONTRACTS_DIST)).toBe(true);
    expect(fs.existsSync(WEB_DIST)).toBe(false);

    const buildRes = runRoot(["bun", "run", "build:api"]);
    expect(buildRes.exitCode, buildRes.stderr || buildRes.stdout).toBe(0);
    expect(fs.existsSync(path.join(API_DIST, "main.js"))).toBe(true);
    expect(fs.existsSync(WEB_DIST)).toBe(false);

    // Verify Bun executes compiled JS with preserved decorator metadata
    const loadRes = runRoot([
      "bun",
      "-e",
      `
        import { createApiApp } from "./apps/api/dist/app.module.js";
        import { ProbeController } from "./apps/api/dist/probe/probe.controller.js";
        import { ProbeService } from "./apps/api/dist/probe/probe.service.js";
        const meta = Reflect.getMetadata("design:paramtypes", ProbeController);
        if (!Array.isArray(meta) || meta[0] !== ProbeService) {
          console.error("Missing reflected ProbeService metadata:", meta);
          process.exit(1);
        }
        const app = await createApiApp({ silent: true });
        await app.listen(0, "127.0.0.1");
        const url = (await app.getUrl()).replace("[::1]", "127.0.0.1");
        const id = crypto.randomUUID();
        const r = await fetch(url + "/api/dev/probe?checkId=" + id);
        const body = await r.json();
        await app.close();
        if (r.status !== 200 || body.checkId !== id || body.status !== "available") {
          process.exit(1);
        }
        console.log("COMPILED_OK");
      `,
    ]);
    expect(loadRes.exitCode, loadRes.stderr || loadRes.stdout).toBe(0);
    expect(loadRes.stdout).toContain("COMPILED_OK");
  }, 60_000);

  test("full check and build list contracts, web, api individually and exit 0", () => {
    cleanDists();

    const checkRes = runRoot(["bun", "run", "check"]);
    expect(checkRes.exitCode, checkRes.stderr || checkRes.stdout).toBe(0);
    expect(checkRes.stdout).toContain("contracts");
    expect(checkRes.stdout).toContain("web");
    expect(checkRes.stdout).toContain("api");

    const buildRes = runRoot(["bun", "run", "build"]);
    expect(buildRes.exitCode, buildRes.stderr || buildRes.stdout).toBe(0);
    expect(buildRes.stdout).toContain("contracts");
    expect(buildRes.stdout).toContain("web");
    expect(buildRes.stdout).toContain("api");
    expect(fs.existsSync(path.join(CONTRACTS_DIST, "index.d.ts"))).toBe(true);
    expect(fs.existsSync(path.join(WEB_DIST, "index.html"))).toBe(true);
    expect(fs.existsSync(path.join(API_DIST, "main.js"))).toBe(true);
  }, 60_000);

  test("test:acceptance passes and unknown workspace command exits 2", () => {
    const accRes = runRoot(["bun", "run", "test:acceptance"]);
    expect(accRes.exitCode, accRes.stderr || accRes.stdout).toBe(0);

    const badRes = runRoot(["bun", "scripts/workspace.ts", "unknown-cmd"]);
    expect(badRes.exitCode).toBe(2);
  }, 60_000);

  test("failing required check or build identifies the failed part and exits 1", () => {
    const stepOutcome = runSteps([
      { name: "contracts:build", cmd: ["bun", "-e", "process.exit(0)"] },
      { name: "web:check", cmd: ["bun", "-e", "console.error('WEB_TYPE_ERR'); process.exit(1)"] },
      { name: "api:check", cmd: ["bun", "-e", "process.exit(0)"] },
    ]);
    expect(stepOutcome.ok).toBe(false);
    expect(stepOutcome.results.find((r) => r.name === "contracts:build")?.ok).toBe(true);
    expect(stepOutcome.results.find((r) => r.name === "web:check")?.ok).toBe(false);
    expect(stepOutcome.results.find((r) => r.name === "web:check")?.output).toContain("WEB_TYPE_ERR");
    expect(stepOutcome.results.find((r) => r.name === "api:check")?.ok).toBe(true);

    // End-to-end exit code 1 when a workspace check fails on a temporary broken TS file
    const brokenFile = path.join(ROOT, "apps/web/src/__tmp_broken_check__.ts");
    fs.writeFileSync(brokenFile, "export const bad: number = 'not-a-number';\n");
    try {
      const failCheck = runRoot(["bun", "run", "check:web"]);
      expect(failCheck.exitCode).toBe(1);
      expect(`${failCheck.stdout}\n${failCheck.stderr}`).toContain("[FAIL] web:check");
    } finally {
      fs.rmSync(brokenFile, { force: true });
    }
  }, 60_000);
});
