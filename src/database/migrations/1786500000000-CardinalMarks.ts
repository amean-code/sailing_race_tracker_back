import { MigrationInterface, QueryRunner } from 'typeorm';

export class CardinalMarks1786500000000 implements MigrationInterface {
  name = 'CardinalMarks1786500000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "cardinal_marks" (
        "id" text NOT NULL,
        "name" character varying NOT NULL DEFAULT '',
        "lat" double precision NOT NULL,
        "lng" double precision NOT NULL,
        "created_by_id" text,
        "created_at" TIMESTAMP NOT NULL DEFAULT now(),
        CONSTRAINT "PK_cardinal_marks" PRIMARY KEY ("id")
      )
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "cardinal_marks"`);
  }
}
