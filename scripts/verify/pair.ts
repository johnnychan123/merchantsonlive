import { evaluatePairReports } from "./report";
import { runVerification } from "./run";

export async function runVerifyPair(
  env: NodeJS.ProcessEnv = process.env,
): Promise<0 | 1 | 2> {
  if (env.VERIFY_FAULT && env.VERIFY_FAULT.trim() !== "") {
    console.error(
      `verify:pair 禁止使用 VERIFY_FAULT（目前為 ${env.VERIFY_FAULT}）。`,
    );
    return 2;
  }

  console.log("=== 開始第 1/2 輪連續相容性驗證 ===");
  const r1 = await runVerification(env);
  if (r1.exitCode !== 0 || !r1.run) {
    console.error(
      `第 1 輪未通過或未完成（runId=${r1.runId || "無"}，exitCode=${r1.exitCode}），停止連跑。`,
    );
    return r1.exitCode === 1 ? 1 : 2;
  }

  console.log("\n=== 開始第 2/2 輪連續相容性驗證 ===");
  const r2 = await runVerification(env);
  if (r2.exitCode !== 0 || !r2.run) {
    console.error(
      `第 2 輪未通過或未完成（runId=${r2.runId || "無"}，exitCode=${r2.exitCode}），連跑不通過。`,
    );
    return r2.exitCode === 1 ? 1 : 2;
  }

  const pairCheck = evaluatePairReports(r1.run, r2.run);
  console.log("\n===== 連續兩輪重複驗收結果 =====");
  console.log(`第一輪：${r1.runId} -> ${r1.reportRelPath}`);
  console.log(`第二輪：${r2.runId} -> ${r2.reportRelPath}`);
  console.log(`版本摘要：${r1.run.versionId}`);
  console.log(`環境摘要：${r1.run.environmentId}`);

  if (!pairCheck.ok) {
    console.error(`連續兩輪驗收未通過：${pairCheck.reasons.join("；")}`);
    return 2;
  }

  console.log("連續兩輪皆為同版本同環境且六組全數通過：重複驗收通過。");
  return 0;
}

if (import.meta.main) {
  process.exit(await runVerifyPair(process.env));
}
