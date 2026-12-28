import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-postgres'

// Push round 2: push-campaigns (admin announcements) and push-log as the log of every
// push attempt (title, status, counts, FCM error codes, campaign). push-log.key becomes
// optional (only send-once claims have one) and push-log.kind a select. Idempotent.
export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql`
    DO $$ BEGIN
      CREATE TYPE "public"."enum_push_campaigns_audience" AS ENUM('users', 'role', 'all');
    EXCEPTION WHEN duplicate_object THEN null; END $$;
    DO $$ BEGIN
      CREATE TYPE "public"."enum_push_campaigns_role" AS ENUM('user', 'admin');
    EXCEPTION WHEN duplicate_object THEN null; END $$;
    DO $$ BEGIN
      CREATE TYPE "public"."enum_push_campaigns_status" AS ENUM('draft', 'scheduled', 'sending', 'sent', 'failed');
    EXCEPTION WHEN duplicate_object THEN null; END $$;
    DO $$ BEGIN
      CREATE TYPE "public"."enum_push_log_kind" AS ENUM('digest', 'bills', 'balance', 'weekly', 'transaction', 'announcement');
    EXCEPTION WHEN duplicate_object THEN null; END $$;
    DO $$ BEGIN
      CREATE TYPE "public"."enum_push_log_status" AS ENUM('sent', 'failed', 'no-devices', 'pending', 'skipped');
    EXCEPTION WHEN duplicate_object THEN null; END $$;

    CREATE TABLE IF NOT EXISTS "push_campaigns" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
      "title" varchar NOT NULL,
      "body" varchar NOT NULL,
      "image_id" uuid,
      "url" varchar DEFAULT '/' NOT NULL,
      "audience" "enum_push_campaigns_audience" DEFAULT 'users' NOT NULL,
      "role" "enum_push_campaigns_role",
      "status" "enum_push_campaigns_status" DEFAULT 'draft' NOT NULL,
      "scheduled_at" timestamp(3) with time zone,
      "targeted_users" numeric,
      "devices" numeric,
      "sent" numeric,
      "failed" numeric,
      "sent_at" timestamp(3) with time zone,
      "last_error" varchar,
      "updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
      "created_at" timestamp(3) with time zone DEFAULT now() NOT NULL
    );
    CREATE TABLE IF NOT EXISTS "push_campaigns_rels" (
      "id" serial PRIMARY KEY NOT NULL,
      "order" integer,
      "parent_id" uuid NOT NULL,
      "path" varchar NOT NULL,
      "users_id" uuid
    );
    CREATE INDEX IF NOT EXISTS "push_campaigns_image_idx" ON "push_campaigns" USING btree ("image_id");
    CREATE INDEX IF NOT EXISTS "push_campaigns_status_idx" ON "push_campaigns" USING btree ("status");
    CREATE INDEX IF NOT EXISTS "push_campaigns_scheduled_at_idx" ON "push_campaigns" USING btree ("scheduled_at");
    CREATE INDEX IF NOT EXISTS "push_campaigns_updated_at_idx" ON "push_campaigns" USING btree ("updated_at");
    CREATE INDEX IF NOT EXISTS "push_campaigns_created_at_idx" ON "push_campaigns" USING btree ("created_at");
    CREATE INDEX IF NOT EXISTS "push_campaigns_rels_order_idx" ON "push_campaigns_rels" USING btree ("order");
    CREATE INDEX IF NOT EXISTS "push_campaigns_rels_parent_idx" ON "push_campaigns_rels" USING btree ("parent_id");
    CREATE INDEX IF NOT EXISTS "push_campaigns_rels_path_idx" ON "push_campaigns_rels" USING btree ("path");
    CREATE INDEX IF NOT EXISTS "push_campaigns_rels_users_id_idx" ON "push_campaigns_rels" USING btree ("users_id");

    ALTER TABLE "push_log" ALTER COLUMN "key" DROP NOT NULL;
    ALTER TABLE "push_log" ADD COLUMN IF NOT EXISTS "title" varchar;
    ALTER TABLE "push_log" ADD COLUMN IF NOT EXISTS "status" "enum_push_log_status";
    ALTER TABLE "push_log" ADD COLUMN IF NOT EXISTS "devices" numeric;
    ALTER TABLE "push_log" ADD COLUMN IF NOT EXISTS "sent" numeric;
    ALTER TABLE "push_log" ADD COLUMN IF NOT EXISTS "failed" numeric;
    ALTER TABLE "push_log" ADD COLUMN IF NOT EXISTS "error_codes" varchar;
    ALTER TABLE "push_log" ADD COLUMN IF NOT EXISTS "campaign_id" uuid;
    CREATE INDEX IF NOT EXISTS "push_log_kind_idx" ON "push_log" USING btree ("kind");
    CREATE INDEX IF NOT EXISTS "push_log_status_idx" ON "push_log" USING btree ("status");
    CREATE INDEX IF NOT EXISTS "push_log_campaign_idx" ON "push_log" USING btree ("campaign_id");

    ALTER TABLE "payload_locked_documents_rels" ADD COLUMN IF NOT EXISTS "push_campaigns_id" uuid;
    CREATE INDEX IF NOT EXISTS "payload_locked_documents_rels_push_campaigns_id_idx" ON "payload_locked_documents_rels" USING btree ("push_campaigns_id");
  `)

  // kind: text → select. Rows written before this were claims of pushes already sent.
  const kind = await db.execute(sql`
    SELECT data_type FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'push_log' AND column_name = 'kind'`)
  if (kind.rows[0]?.data_type !== 'USER-DEFINED') {
    await db.execute(sql`
      DELETE FROM "push_log" WHERE "kind" NOT IN ('digest', 'bills', 'balance', 'weekly', 'transaction', 'announcement');
      ALTER TABLE "push_log" ALTER COLUMN "kind" SET DATA TYPE "enum_push_log_kind" USING "kind"::"enum_push_log_kind";
      UPDATE "push_log" SET "status" = 'sent' WHERE "status" IS NULL AND "tag" IS NOT NULL;
      UPDATE "push_log" SET "status" = 'skipped' WHERE "status" IS NULL;
    `)
  }

  for (const [name, ddl] of [
    ['push_campaigns_image_id_media_id_fk', sql`ALTER TABLE "push_campaigns" ADD CONSTRAINT "push_campaigns_image_id_media_id_fk" FOREIGN KEY ("image_id") REFERENCES "public"."media"("id") ON DELETE set null ON UPDATE no action`],
    ['push_campaigns_rels_parent_fk', sql`ALTER TABLE "push_campaigns_rels" ADD CONSTRAINT "push_campaigns_rels_parent_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."push_campaigns"("id") ON DELETE cascade ON UPDATE no action`],
    ['push_campaigns_rels_users_fk', sql`ALTER TABLE "push_campaigns_rels" ADD CONSTRAINT "push_campaigns_rels_users_fk" FOREIGN KEY ("users_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action`],
    ['push_log_campaign_id_push_campaigns_id_fk', sql`ALTER TABLE "push_log" ADD CONSTRAINT "push_log_campaign_id_push_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."push_campaigns"("id") ON DELETE set null ON UPDATE no action`],
    ['payload_locked_documents_rels_push_campaigns_fk', sql`ALTER TABLE "payload_locked_documents_rels" ADD CONSTRAINT "payload_locked_documents_rels_push_campaigns_fk" FOREIGN KEY ("push_campaigns_id") REFERENCES "public"."push_campaigns"("id") ON DELETE cascade ON UPDATE no action`],
  ] as const) {
    const exists = await db.execute(sql`SELECT 1 FROM pg_constraint WHERE conname = ${name}`)
    if (exists.rows.length === 0) await db.execute(ddl)
  }
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql`
    ALTER TABLE "payload_locked_documents_rels" DROP CONSTRAINT IF EXISTS "payload_locked_documents_rels_push_campaigns_fk";
    DROP INDEX IF EXISTS "payload_locked_documents_rels_push_campaigns_id_idx";
    ALTER TABLE "payload_locked_documents_rels" DROP COLUMN IF EXISTS "push_campaigns_id";

    ALTER TABLE "push_log" DROP CONSTRAINT IF EXISTS "push_log_campaign_id_push_campaigns_id_fk";
    DROP INDEX IF EXISTS "push_log_kind_idx";
    DROP INDEX IF EXISTS "push_log_status_idx";
    DROP INDEX IF EXISTS "push_log_campaign_idx";
    ALTER TABLE "push_log" DROP COLUMN IF EXISTS "title";
    ALTER TABLE "push_log" DROP COLUMN IF EXISTS "status";
    ALTER TABLE "push_log" DROP COLUMN IF EXISTS "devices";
    ALTER TABLE "push_log" DROP COLUMN IF EXISTS "sent";
    ALTER TABLE "push_log" DROP COLUMN IF EXISTS "failed";
    ALTER TABLE "push_log" DROP COLUMN IF EXISTS "error_codes";
    ALTER TABLE "push_log" DROP COLUMN IF EXISTS "campaign_id";
    -- Plain attempts (no claim) were not kept before this migration.
    DELETE FROM "push_log" WHERE "key" IS NULL;
    ALTER TABLE "push_log" ALTER COLUMN "key" SET NOT NULL;
    ALTER TABLE "push_log" ALTER COLUMN "kind" SET DATA TYPE varchar USING "kind"::text;

    DROP TABLE IF EXISTS "push_campaigns_rels" CASCADE;
    DROP TABLE IF EXISTS "push_campaigns" CASCADE;
    DROP TYPE IF EXISTS "public"."enum_push_campaigns_audience";
    DROP TYPE IF EXISTS "public"."enum_push_campaigns_role";
    DROP TYPE IF EXISTS "public"."enum_push_campaigns_status";
    DROP TYPE IF EXISTS "public"."enum_push_log_kind";
    DROP TYPE IF EXISTS "public"."enum_push_log_status";
  `)
}
