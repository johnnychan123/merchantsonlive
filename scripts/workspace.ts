import path from "node:path";
import { devStop, devUp, type DevService } from "./compose";

const ROOT = path.resolve(import.meta.dir, "..");

export interface WorkspaceStep {
  name: string;
  cmd: string[];
  cwd?: string;
}

export interface StepResult {
  name: string;
  ok: boolean;
  exitCode: number;
  output: string;
}

export function runSteps(steps: WorkspaceStep[]): {
  ok: boolean;
  results: StepResult[];
} {
  const results: StepResult[] = [];
  for (const step of steps) {
    const proc = Bun.spawnSync(step.cmd, {
      cwd: step.cwd ?? ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    const combined = [
      proc.stdout.toString("utf8").trim(),
      proc.stderr.toString("utf8").trim(),
    ]
      .filter(Boolean)
      .join("\n");
    const ok = proc.exitCode === 0;
    results.push({
      name: step.name,
      ok,
      exitCode: proc.exitCode,
      output: combined,
    });
    console.log(`[${ok ? "PASS" : "FAIL"}] ${step.name}`);
    if (!ok && combined) {
      console.error(combined);
    }
  }
  const ok = results.every((r) => r.ok);
  console.log(
    `總結：${results.filter((r) => r.ok).length}/${results.length} 項通過。`,
  );
  return { ok, results };
}

function getBuildSteps(scope?: string): WorkspaceStep[] {
  const contracts: WorkspaceStep = {
    name: "contracts:build",
    cmd: ["bun", "run", "--cwd", "packages/contracts", "build"],
  };
  const web: WorkspaceStep = {
    name: "web:build",
    cmd: ["bun", "run", "--cwd", "apps/web", "build"],
  };
  const api: WorkspaceStep = {
    name: "api:build",
    cmd: ["bun", "run", "--cwd", "apps/api", "build"],
  };

  if (scope === "web") return [contracts, web];
  if (scope === "api") return [contracts, api];
  return [contracts, web, api];
}

function getCheckSteps(scope?: string): WorkspaceStep[] {
  const contractsBuild: WorkspaceStep = {
    name: "contracts:build",
    cmd: ["bun", "run", "--cwd", "packages/contracts", "build"],
  };
  const contractsCheck: WorkspaceStep = {
    name: "contracts:check",
    cmd: ["bun", "run", "--cwd", "packages/contracts", "check"],
  };
  const webCheck: WorkspaceStep = {
    name: "web:check",
    cmd: ["bun", "run", "--cwd", "apps/web", "check"],
  };
  const apiCheck: WorkspaceStep = {
    name: "api:check",
    cmd: ["bun", "run", "--cwd", "apps/api", "check"],
  };
  const consistencyCheck: WorkspaceStep = {
    name: "contracts:consistency",
    cmd: ["bun", "test", "tests/contract/probe.test.ts"],
  };

  if (scope === "web") return [contractsBuild, contractsCheck, webCheck];
  if (scope === "api") return [contractsBuild, contractsCheck, apiCheck];
  return [contractsBuild, contractsCheck, webCheck, apiCheck, consistencyCheck];
}

function getAcceptanceSteps(): WorkspaceStep[] {
  return [
    {
      name: "contracts:build",
      cmd: ["bun", "run", "--cwd", "packages/contracts", "build"],
    },
    {
      name: "acceptance:web-probe-states",
      cmd: ["bun", "run", "--cwd", "apps/web", "test"],
    },
    {
      name: "acceptance:api-probe-producer",
      cmd: ["bun", "run", "--cwd", "apps/api", "test"],
    },
    {
      name: "acceptance:six-contract-counterexamples",
      cmd: ["bun", "test", "tests/contract/probe.test.ts"],
    },
    {
      name: "acceptance:verification-report-samples",
      cmd: ["bun", "test", "tests/contract/report.test.ts"],
    },
  ];
}

async function main() {
  const [command, scope] = process.argv.slice(2);

  if (command === "dev") {
    const services: DevService[] =
      scope === "web" ? ["web"] : scope === "api" ? ["api"] : ["api", "web"];
    process.exit(await devUp(services, process.env));
  }

  if (command === "stop") {
    const services: DevService[] | undefined =
      scope === "web" ? ["web"] : scope === "api" ? ["api"] : undefined;
    process.exit(await devStop(services));
  }

  if (command === "check") {
    if (scope && scope !== "web" && scope !== "api") {
      console.error(`無效的 check 範圍：${scope}`);
      process.exit(2);
    }
    const { ok } = runSteps(getCheckSteps(scope));
    process.exit(ok ? 0 : 1);
  }

  if (command === "build") {
    if (scope && scope !== "web" && scope !== "api") {
      console.error(`無效的 build 範圍：${scope}`);
      process.exit(2);
    }
    const { ok } = runSteps(getBuildSteps(scope));
    process.exit(ok ? 0 : 1);
  }

  if (command === "acceptance") {
    const { ok } = runSteps(getAcceptanceSteps());
    process.exit(ok ? 0 : 1);
  }

  console.error(`未知的工作區指令：${command ?? "(空)"}`);
  process.exit(2);
}

if (import.meta.main) {
  await main();
}
