import { describe, expect, test, afterAll } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { deriveDevProjectName } from "../../scripts/compose";

const ROOT = path.resolve(import.meta.dir, "../..");
const PROVIDER =
  process.env.PODMAN_COMPOSE_PROVIDER ||
  "/usr/libexec/docker/cli-plugins/docker-compose";
const TEST_PORT = "15173";

function runCmd(
  args: string[],
  envOverrides: Record<string, string | undefined> = {},
): { exitCode: number; stdout: string; stderr: string } {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  const proc = Bun.spawnSync(args, {
    cwd: ROOT,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString("utf8"),
    stderr: proc.stderr.toString("utf8"),
  };
}

function listContainerIds(): string[] {
  const res = runCmd(["podman", "ps", "-aq", "--no-trunc"]);
  if (res.exitCode !== 0) return [];
  return res.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .sort();
}

describe("Dev Lifecycle & Isolation (US1)", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mol-lifecycle-"));

  afterAll(() => {
    runCmd(["bun", "run", "stop"], {
      PODMAN_COMPOSE_PROVIDER: PROVIDER,
      WEB_PORT: TEST_PORT,
    });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }, 30_000);

  test("missing provider or invalid/missing isolation evidence exits 2 without changing services", () => {
    const uid = process.getuid!();
    const user = os.userInfo().username;
    const netns = fs.readlinkSync("/proc/self/ns/net");

    const ownerMismatchPath = path.join(tmpDir, "mismatch.json");
    fs.writeFileSync(
      ownerMismatchPath,
      JSON.stringify({
        ownerUid: uid + 999,
        ownerUser: "other-user",
        networkNamespace: netns,
        podmanPublishNamespace: netns,
        publishBoundary: "personal-netns",
        sharedPublishNamespace: false,
      }),
    );

    const sharedPublishPath = path.join(tmpDir, "shared.json");
    fs.writeFileSync(
      sharedPublishPath,
      JSON.stringify({
        ownerUid: uid,
        ownerUser: user,
        networkNamespace: netns,
        podmanPublishNamespace: netns,
        publishBoundary: "shared-host",
        sharedPublishNamespace: true,
        publishHost: "127.0.0.1",
      }),
    );

    const selfSuppliedPath = path.join(tmpDir, "self-supplied.json");
    fs.writeFileSync(
      selfSuppliedPath,
      JSON.stringify({
        ownerUid: uid,
        ownerUser: user,
        networkNamespace: netns,
        podmanPublishNamespace: netns,
        publishBoundary: "personal-netns",
        sharedPublishNamespace: false,
      }),
    );

    const beforeContainers = listContainerIds();
    const commands = ["doctor", "dev", "dev:web", "dev:api"];
    const secretMarker = "TOP_SECRET_SHOULD_NEVER_PRINT_42";

    const negativeCases: Array<{
      label: string;
      env: Record<string, string | undefined>;
    }> = [
      {
        label: "missing provider",
        env: {
          PODMAN_COMPOSE_PROVIDER: undefined,
          WEB_PORT: TEST_PORT,
          DUMMY_API_SECRET: secretMarker,
        },
      },
      {
        label: "missing attestation evidence",
        env: {
          PODMAN_COMPOSE_PROVIDER: PROVIDER,
          MOL_ISOLATION_ATTESTATION: path.join(tmpDir, "does-not-exist.json"),
          WEB_PORT: TEST_PORT,
          DUMMY_API_SECRET: secretMarker,
        },
      },
      {
        label: "owner mismatch",
        env: {
          PODMAN_COMPOSE_PROVIDER: PROVIDER,
          MOL_ISOLATION_ATTESTATION: ownerMismatchPath,
          WEB_PORT: TEST_PORT,
          DUMMY_API_SECRET: secretMarker,
        },
      },
      {
        label: "loopback only on shared publish namespace",
        env: {
          PODMAN_COMPOSE_PROVIDER: PROVIDER,
          MOL_ISOLATION_ATTESTATION: sharedPublishPath,
          WEB_PORT: TEST_PORT,
          DUMMY_API_SECRET: secretMarker,
        },
      },
      {
        label: "user-owned self-supplied attestation rejected",
        env: {
          PODMAN_COMPOSE_PROVIDER: PROVIDER,
          MOL_ISOLATION_ATTESTATION: selfSuppliedPath,
          WEB_PORT: TEST_PORT,
          DUMMY_API_SECRET: secretMarker,
        },
      },
    ];

    for (const nc of negativeCases) {
      for (const cmd of commands) {
        const res = runCmd(["bun", "run", cmd], nc.env);
        expect(res.exitCode, `${nc.label} -> ${cmd}`).toBe(2);
        const output = `${res.stdout}\n${res.stderr}`;
        expect(output).not.toContain(secretMarker);
      }
    }

    expect(listContainerIds()).toEqual(beforeContainers);
  }, 60_000);

  test("joint & single-service dev/stop, idempotent re-entry, no external services, and port conflict", async () => {
    const baseEnv = {
      PODMAN_COMPOSE_PROVIDER: PROVIDER,
      WEB_PORT: TEST_PORT,
    };

    // Clean slate
    expect(runCmd(["bun", "run", "stop"], baseEnv).exitCode).toBe(0);

    // Joint start
    const up1 = runCmd(["bun", "run", "dev"], baseEnv);
    expect(up1.exitCode, up1.stderr || up1.stdout).toBe(0);

    const checkId1 = crypto.randomUUID();
    const res1 = await fetch(
      `http://127.0.0.1:${TEST_PORT}/api/dev/probe?checkId=${checkId1}`,
    );
    expect(res1.status).toBe(200);
    expect(await res1.json()).toEqual({ checkId: checkId1, status: "available" });

    // Confirm NO postgres/redis/livekit containers exist in our dev project
    const devProject = deriveDevProjectName();
    const psDev = runCmd([
      "podman",
      "ps",
      "--filter",
      `label=com.docker.compose.project=${devProject}`,
      "--format",
      "{{.Names}}",
    ]);
    expect(psDev.stdout).not.toMatch(/postgres|redis|livekit/i);

    // Re-entry does not restart already-ready services
    const idsBeforeReentry = listContainerIds();
    const up2 = runCmd(["bun", "run", "dev"], baseEnv);
    expect(up2.exitCode).toBe(0);
    expect(listContainerIds()).toEqual(idsBeforeReentry);

    // Stop only API -> web still responds, proxy returns 502
    expect(runCmd(["bun", "run", "stop:api"], baseEnv).exitCode).toBe(0);
    const resOffline = await fetch(
      `http://127.0.0.1:${TEST_PORT}/api/dev/probe?checkId=${crypto.randomUUID()}`,
    );
    expect(resOffline.status).toBe(502);

    // Start only API -> probe recovers
    expect(runCmd(["bun", "run", "dev:api"], baseEnv).exitCode).toBe(0);
    const checkId2 = crypto.randomUUID();
    const res2 = await fetch(
      `http://127.0.0.1:${TEST_PORT}/api/dev/probe?checkId=${checkId2}`,
    );
    expect(res2.status).toBe(200);
    expect(await res2.json()).toEqual({ checkId: checkId2, status: "available" });

    // Stop only web, then restart web
    expect(runCmd(["bun", "run", "stop:web"], baseEnv).exitCode).toBe(0);
    expect(runCmd(["bun", "run", "dev:web"], baseEnv).exitCode).toBe(0);
    const checkId3 = crypto.randomUUID();
    const res3 = await fetch(
      `http://127.0.0.1:${TEST_PORT}/api/dev/probe?checkId=${checkId3}`,
    );
    expect(res3.status).toBe(200);
    expect(await res3.json()).toEqual({ checkId: checkId3, status: "available" });

    // Joint stop & idempotent second stop
    expect(runCmd(["bun", "run", "stop"], baseEnv).exitCode).toBe(0);
    expect(runCmd(["bun", "run", "stop"], baseEnv).exitCode).toBe(0);

    // Port conflict: bind a server on a free port, attempt dev:web on that port -> fails without killing server
    const blocker = net.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const addr = blocker.address() as net.AddressInfo;
    const conflictPort = String(addr.port);
    try {
      const conflictRes = runCmd(["bun", "run", "dev:web"], {
        PODMAN_COMPOSE_PROVIDER: PROVIDER,
        WEB_PORT: conflictPort,
      });
      expect(conflictRes.exitCode).not.toBe(0);
      expect(blocker.listening).toBe(true);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  }, 180_000);
});
