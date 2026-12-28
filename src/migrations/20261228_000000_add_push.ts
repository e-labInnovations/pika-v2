import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-postgres'

// Server push (FCM): push-devices (FCM tokens), push-log (pushes already sent) and
// the user-settings.pushNotifications switches. Idempotent.
export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "push_devices" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
      "user_id" uuid NOT NULL,
      "token" varchar NOT NULL,
      "platform" varchar DEFAULT 'android',
      "app_version" varchar,
      "last_seen_at" timestamp(3) with time zone,
      "updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
      "created_at" timestamp(3) with time zone DEFAULT now() NOT NULL
    );
    CREATE TABLE IF NOT EXISTS "push_log" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
      "user_id" uuid NOT NULL,
      "key" varchar NOT NULL,
      "kind" varchar NOT NULL,
      "tag" varchar,
      "updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
      "created_at" timestamp(3) with time zone DEFAULT now() NOT NULL
    );
    CREATE INDEX IF NOT EXISTS "push_devices_user_idx" ON "push_devices" USING btree ("user_id");
    CREATE UNIQUE INDEX IF NOT EXISTS "push_devices_token_idx" ON "push_devices" USING btree ("token");
    CREATE INDEX IF NOT EXISTS "push_devices_updated_at_idx" ON "push_devices" USING btree ("updated_at");
    CREATE INDEX IF NOT EXISTS "push_devices_created_at_idx" ON "push_devices" USING btree ("created_at");
    CREATE INDEX IF NOT EXISTS "push_log_user_idx" ON "push_log" USING btree ("user_id");
    CREATE UNIQUE INDEX IF NOT EXISTS "push_log_key_idx" ON "push_log" USING btree ("key");
    CREATE INDEX IF NOT EXISTS "push_log_updated_at_idx" ON "push_log" USING btree ("updated_at");
    CREATE INDEX IF NOT EXISTS "push_log_created_at_idx" ON "push_log" USING btree ("created_at");

    ALTER TABLE "payload_locked_documents_rels" ADD COLUMN IF NOT EXISTS "push_devices_id" uuid;
    ALTER TABLE "payload_locked_documents_rels" ADD COLUMN IF NOT EXISTS "push_log_id" uuid;
    CREATE INDEX IF NOT EXISTS "payload_locked_documents_rels_push_devices_id_idx" ON "payload_locked_documents_rels" USING btree ("push_devices_id");
    CREATE INDEX IF NOT EXISTS "payload_locked_documents_rels_push_log_id_idx" ON "payload_locked_documents_rels" USING btree ("push_log_id");

    ALTER TABLE "user_settings" ADD COLUMN IF NOT EXISTS "push_notifications_digest" boolean DEFAULT true;
    ALTER TABLE "user_settings" ADD COLUMN IF NOT EXISTS "push_notifications_bills" boolean DEFAULT true;
    ALTER TABLE "user_settings" ADD COLUMN IF NOT EXISTS "push_notifications_balance" boolean DEFAULT true;
    ALTER TABLE "user_settings" ADD COLUMN IF NOT EXISTS "push_notifications_weekly" boolean DEFAULT true;
    ALTER TABLE "user_settings" ADD COLUMN IF NOT EXISTS "push_notifications_transactions" boolean DEFAULT true;
  `)
  for (const [name, ddl] of [
    ['push_devices_user_id_users_id_fk', sql`ALTER TABLE "push_devices" ADD CONSTRAINT "push_devices_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action`],
    ['push_log_user_id_users_id_fk', sql`ALTER TABLE "push_log" ADD CONSTRAINT "push_log_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action`],
    ['payload_locked_documents_rels_push_devices_fk', sql`ALTER TABLE "payload_locked_documents_rels" ADD CONSTRAINT "payload_locked_documents_rels_push_devices_fk" FOREIGN KEY ("push_devices_id") REFERENCES "public"."push_devices"("id") ON DELETE cascade ON UPDATE no action`],
    ['payload_locked_documents_rels_push_log_fk', sql`ALTER TABLE "payload_locked_documents_rels" ADD CONSTRAINT "payload_locked_documents_rels_push_log_fk" FOREIGN KEY ("push_log_id") REFERENCES "public"."push_log"("id") ON DELETE cascade ON UPDATE no action`],
  ] as const) {
    const exists = await db.execute(sql`SELECT 1 FROM pg_constraint WHERE conname = ${name}`)
    if (exists.rows.length === 0) await db.execute(ddl)
  }
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql`
    ALTER TABLE "payload_locked_documents_rels" DROP CONSTRAINT IF EXISTS "payload_locked_documents_rels_push_devices_fk";
    ALTER TABLE "payload_locked_documents_rels" DROP CONSTRAINT IF EXISTS "payload_locked_documents_rels_push_log_fk";
    DROP INDEX IF EXISTS "payload_locked_documents_rels_push_devices_id_idx";
    DROP INDEX IF EXISTS "payload_locked_documents_rels_push_log_id_idx";
    ALTER TABLE "payload_locked_documents_rels" DROP COLUMN IF EXISTS "push_devices_id";
    ALTER TABLE "payload_locked_documents_rels" DROP COLUMN IF EXISTS "push_log_id";
    DROP TABLE IF EXISTS "push_devices" CASCADE;
    DROP TABLE IF EXISTS "push_log" CASCADE;
    ALTER TABLE "user_settings" DROP COLUMN IF EXISTS "push_notifications_digest";
    ALTER TABLE "user_settings" DROP COLUMN IF EXISTS "push_notifications_bills";
    ALTER TABLE "user_settings" DROP COLUMN IF EXISTS "push_notifications_balance";
    ALTER TABLE "user_settings" DROP COLUMN IF EXISTS "push_notifications_weekly";
    ALTER TABLE "user_settings" DROP COLUMN IF EXISTS "push_notifications_transactions";
  `)
}
