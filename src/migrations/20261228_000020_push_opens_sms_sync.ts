import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-postgres'

// Push round 3: push-log.opened_at (the notification was tapped, POST /api/push/opened),
// push-campaigns.opened (users who tapped it) and the silent `sms_sync` kind (the
// scheduler's wake-up for a phone that stopped uploading bank SMS). Idempotent.
export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql`
    ALTER TYPE "public"."enum_push_log_kind" ADD VALUE IF NOT EXISTS 'sms_sync';
    ALTER TABLE "push_log" ADD COLUMN IF NOT EXISTS "opened_at" timestamp(3) with time zone;
    CREATE INDEX IF NOT EXISTS "push_log_opened_at_idx" ON "push_log" USING btree ("opened_at");
    ALTER TABLE "push_campaigns" ADD COLUMN IF NOT EXISTS "opened" numeric;
  `)
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  // Postgres can't drop an enum value: rebuild the type without it (its rows go first).
  await db.execute(sql`
    ALTER TABLE "push_campaigns" DROP COLUMN IF EXISTS "opened";
    DROP INDEX IF EXISTS "push_log_opened_at_idx";
    ALTER TABLE "push_log" DROP COLUMN IF EXISTS "opened_at";
    DELETE FROM "push_log" WHERE "kind"::text = 'sms_sync';
    ALTER TYPE "public"."enum_push_log_kind" RENAME TO "enum_push_log_kind_old";
    CREATE TYPE "public"."enum_push_log_kind" AS ENUM('digest', 'bills', 'balance', 'weekly', 'transaction', 'announcement');
    ALTER TABLE "push_log" ALTER COLUMN "kind" SET DATA TYPE "enum_push_log_kind" USING "kind"::text::"enum_push_log_kind";
    DROP TYPE "public"."enum_push_log_kind_old";
  `)
}
