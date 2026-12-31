import "reflect-metadata";
import { describe, expect, test } from "bun:test";
import path from "node:path";
import {
  assertConnectivityCycles,
  assertReflectionInProcess,
  type ConnectivityCycleRecord,
} from "../../scripts/verify/runtime";

const ROOT = path.resolve(import.meta.dir, "../..");

describe("Runtime Reflection & Connectivity 3x Stop/Start Assertions (US3 T029)", () => {
  test("Bun reflects ProbeController -> ProbeService in direct TS and compiled JS modes", async () => {
    // Ensure compiled API exists
    const build = Bun.spawnSync(["bun", "run", "build:api"], {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(build.exitCode, build.stderr.toString("utf8")).toBe(0);

    const direct = await assertReflectionInProcess("direct");
    expect(direct.ok).toBe(true);
    expect(direct.reflectedService).toBe("ProbeService");
    expect(direct.probeStatus).toBe("available");

    const compiled = await assertReflectionInProcess("compiled");
    expect(compiled.ok).toBe(true);
    expect(compiled.reflectedService).toBe("ProbeService");
    expect(compiled.probeStatus).toBe("available");
  }, 60_000);

  test("assertConnectivityCycles validates 3 stop/start cycles with <=10s failure detection and unique checkIds", () => {
    const validCycles: ConnectivityCycleRecord[] = [
      {
        cycle: 1,
        stopState: "offline",
        stopElapsedMs: 420,
        recoverState: "available",
        recoverElapsedMs: 180,
        recoverCheckId: "11111111-1111-4111-8111-111111111111",
      },
      {
        cycle: 2,
        stopState: "timeout",
        stopElapsedMs: 10_000,
        recoverState: "available",
        recoverElapsedMs: 210,
        recoverCheckId: "22222222-2222-4222-8222-222222222222",
      },
      {
        cycle: 3,
        stopState: "offline",
        stopElapsedMs: 310,
        recoverState: "available",
        recoverElapsedMs: 165,
        recoverCheckId: "33333333-3333-4333-8333-333333333333",
      },
    ];
    expect(
      assertConnectivityCycles(
        "00000000-0000-4000-8000-000000000000",
        validCycles,
      ).ok,
    ).toBe(true);

    // Reject duplicate checkId across recoveries
    const dupCycles = [
      validCycles[0]!,
      { ...validCycles[1]!, recoverCheckId: validCycles[0]!.recoverCheckId },
      validCycles[2]!,
    ];
    expect(
      assertConnectivityCycles(
        "00000000-0000-4000-8000-000000000000",
        dupCycles,
      ).ok,
    ).toBe(false);

    // Reject failure detection exceeding 10s (strict 10,000ms limit, no slack)
    const slowCycles = [
      { ...validCycles[0]!, stopElapsedMs: 10_001 },
      validCycles[1]!,
      validCycles[2]!,
    ];
    expect(
      assertConnectivityCycles(
        "00000000-0000-4000-8000-000000000000",
        slowCycles,
      ).ok,
    ).toBe(false);

    // Reject recovery exceeding 10s
    const slowRecover = [
      validCycles[0]!,
      { ...validCycles[1]!, recoverElapsedMs: 10_001 },
      validCycles[2]!,
    ];
    expect(
      assertConnectivityCycles(
        "00000000-0000-4000-8000-000000000000",
        slowRecover,
      ).ok,
    ).toBe(false);

    // Reject fewer than 3 cycles
    expect(
      assertConnectivityCycles(
        "00000000-0000-4000-8000-000000000000",
        validCycles.slice(0, 2),
      ).ok,
    ).toBe(false);
  });
});
