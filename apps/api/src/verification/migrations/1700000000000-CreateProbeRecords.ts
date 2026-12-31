import type { MigrationInterface, QueryRunner } from "typeorm";

export class CreateProbeRecords1700000000000 implements MigrationInterface {
  name = "CreateProbeRecords1700000000000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "probe_records" (
        "id" SERIAL PRIMARY KEY,
        "run_id" UUID NOT NULL,
        "sequence" INTEGER NOT NULL,
        "value" TEXT NOT NULL CHECK (length("value") > 0),
        "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
        CONSTRAINT "uq_probe_records_run_seq" UNIQUE ("run_id", "sequence")
      )
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "probe_records"`);
  }
}
