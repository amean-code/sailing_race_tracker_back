import { MigrationInterface, QueryRunner } from 'typeorm';

export class RaceGroupOverrides1786600000000 implements MigrationInterface {
  name = 'RaceGroupOverrides1786600000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "races" ADD COLUMN IF NOT EXISTS "group_overrides" jsonb NOT NULL DEFAULT '{}'`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "races" DROP COLUMN IF EXISTS "group_overrides"`);
  }
}
