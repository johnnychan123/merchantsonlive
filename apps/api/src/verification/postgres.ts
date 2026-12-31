import { DataSource } from "typeorm";
import { CreateProbeRecords1700000000000 } from "./migrations/1700000000000-CreateProbeRecords";

export interface PostgresVerificationResult {
  ok: boolean;
  firstMigrationCount: number;
  rerunMigrationCount: number;
  inTxReadCount: number;
  postRollbackCount: number;
  controlIntact: boolean;
  controlRowValue: string | null;
  error?: string;
}

export async function runPostgresVerification(params: {
  databaseUrl: string;
  runId: string;
}): Promise<PostgresVerificationResult> {
  const ds = new DataSource({
    type: "postgres",
    url: params.databaseUrl,
    synchronize: false,
    logging: false,
    migrations: [CreateProbeRecords1700000000000],
  });

  await ds.initialize();
  try {
    // 1. Run migration on clean DB
    const firstApplied = await ds.runMigrations();
    // 2. Re-run migration -> must have 0 pending
    const rerunApplied = await ds.runMigrations();

    // 3. Commit control row (sequence = 0)
    const expectedControlValue = `control-${params.runId}`;
    await ds.query(
      `INSERT INTO "probe_records" ("run_id", "sequence", "value") VALUES ($1, $2, $3)`,
      [params.runId, 0, expectedControlValue],
    );

    // 4. Write two rows inside transaction, verify readable inside transaction, then intentionally roll back
    let inTxReadCount = 0;
    try {
      await ds.transaction(async (manager) => {
        await manager.query(
          `INSERT INTO "probe_records" ("run_id", "sequence", "value") VALUES ($1, $2, $3)`,
          [params.runId, 1, `tx-row-1-${params.runId}`],
        );
        await manager.query(
          `INSERT INTO "probe_records" ("run_id", "sequence", "value") VALUES ($1, $2, $3)`,
          [params.runId, 2, `tx-row-2-${params.runId}`],
        );
        const insideRows = (await manager.query(
          `SELECT "sequence", "value" FROM "probe_records" WHERE "run_id" = $1 AND "sequence" IN (1, 2)`,
          [params.runId],
        )) as Array<{ sequence: number; value: string }>;
        inTxReadCount = insideRows.length;
        throw new Error("INTENTIONAL_VERIFICATION_ROLLBACK");
      });
    } catch (err) {
      if (!(err instanceof Error) || err.message !== "INTENTIONAL_VERIFICATION_ROLLBACK") {
        throw err;
      }
    }

    // 5. Query OUTSIDE transaction: rolled-back rows must be 0, control row must remain intact
    const outsideTxRows = (await ds.query(
      `SELECT "sequence" FROM "probe_records" WHERE "run_id" = $1 AND "sequence" IN (1, 2)`,
      [params.runId],
    )) as Array<{ sequence: number }>;

    const controlRows = (await ds.query(
      `SELECT "value" FROM "probe_records" WHERE "run_id" = $1 AND "sequence" = 0`,
      [params.runId],
    )) as Array<{ value: string }>;

    const controlRowValue = controlRows[0]?.value ?? null;
    const controlIntact =
      controlRows.length === 1 && controlRowValue === expectedControlValue;

    const ok =
      firstApplied.length === 1 &&
      rerunApplied.length === 0 &&
      inTxReadCount === 2 &&
      outsideTxRows.length === 0 &&
      controlIntact;

    return {
      ok,
      firstMigrationCount: firstApplied.length,
      rerunMigrationCount: rerunApplied.length,
      inTxReadCount,
      postRollbackCount: outsideTxRows.length,
      controlIntact,
      controlRowValue,
    };
  } finally {
    if (ds.isInitialized) {
      await ds.destroy();
    }
  }
}

export async function seedPostgresControlGuard(params: {
  databaseUrl: string;
  markerKey: string;
  markerValue: string;
}): Promise<void> {
  const ds = new DataSource({
    type: "postgres",
    url: params.databaseUrl,
    synchronize: false,
    logging: false,
  });
  await ds.initialize();
  try {
    await ds.query(`
      CREATE TABLE IF NOT EXISTS "verify_control_guard" (
        "marker_key" TEXT PRIMARY KEY,
        "marker_value" TEXT NOT NULL
      )
    `);
    await ds.query(
      `INSERT INTO "verify_control_guard" ("marker_key", "marker_value") VALUES ($1, $2) ON CONFLICT ("marker_key") DO UPDATE SET "marker_value" = EXCLUDED."marker_value"`,
      [params.markerKey, params.markerValue],
    );
  } finally {
    if (ds.isInitialized) await ds.destroy();
  }
}

export async function checkPostgresControlGuard(params: {
  databaseUrl: string;
  markerKey: string;
  expectedValue: string;
}): Promise<boolean> {
  const ds = new DataSource({
    type: "postgres",
    url: params.databaseUrl,
    synchronize: false,
    logging: false,
  });
  await ds.initialize();
  try {
    const rows = (await ds.query(
      `SELECT "marker_value" FROM "verify_control_guard" WHERE "marker_key" = $1`,
      [params.markerKey],
    )) as Array<{ marker_value: string }>;
    return rows.length === 1 && rows[0]!.marker_value === params.expectedValue;
  } finally {
    if (ds.isInitialized) await ds.destroy();
  }
}
