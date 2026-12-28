import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-postgres'

// duplicate-dismissals: "Not duplicates" / "Keep" answers from Settings → Clean up
// (collections/DuplicateDismissals.ts). Idempotent.
export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql`
    DO $$ BEGIN
      CREATE TYPE "public"."enum_duplicate_dismissals_kind" AS ENUM('transactions', 'categories', 'unused-category');
    EXCEPTION WHEN duplicate_object THEN null; END $$;

    CREATE TABLE IF NOT EXISTS "duplicate_dismissals" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
      "user_id" uuid NOT NULL,
      "kind" "enum_duplicate_dismissals_kind" DEFAULT 'transactions' NOT NULL,
      "ids" jsonb NOT NULL,
      "updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
      "created_at" timestamp(3) with time zone DEFAULT now() NOT NULL
    );
    CREATE INDEX IF NOT EXISTS "duplicate_dismissals_user_idx" ON "duplicate_dismissals" USING btree ("user_id");
    CREATE INDEX IF NOT EXISTS "duplicate_dismissals_updated_at_idx" ON "duplicate_dismissals" USING btree ("updated_at");
    CREATE INDEX IF NOT EXISTS "duplicate_dismissals_created_at_idx" ON "duplicate_dismissals" USING btree ("created_at");

    ALTER TABLE "payload_locked_documents_rels" ADD COLUMN IF NOT EXISTS "duplicate_dismissals_id" uuid;
    CREATE INDEX IF NOT EXISTS "payload_locked_documents_rels_duplicate_dismissals_id_idx" ON "payload_locked_documents_rels" USING btree ("duplicate_dismissals_id");
  `)

  for (const [name, ddl] of [
    ['duplicate_dismissals_user_id_users_id_fk', sql`ALTER TABLE "duplicate_dismissals" ADD CONSTRAINT "duplicate_dismissals_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action`],
    ['payload_locked_documents_rels_duplicate_dismissals_fk', sql`ALTER TABLE "payload_locked_documents_rels" ADD CONSTRAINT "payload_locked_documents_rels_duplicate_dismissals_fk" FOREIGN KEY ("duplicate_dismissals_id") REFERENCES "public"."duplicate_dismissals"("id") ON DELETE cascade ON UPDATE no action`],
  ] as const) {
    const exists = await db.execute(sql`SELECT 1 FROM pg_constraint WHERE conname = ${name}`)
    if (exists.rows.length === 0) await db.execute(ddl)
  }
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql`
    ALTER TABLE "payload_locked_documents_rels" DROP CONSTRAINT IF EXISTS "payload_locked_documents_rels_duplicate_dismissals_fk";
    DROP INDEX IF EXISTS "payload_locked_documents_rels_duplicate_dismissals_id_idx";
    ALTER TABLE "payload_locked_documents_rels" DROP COLUMN IF EXISTS "duplicate_dismissals_id";
    DROP TABLE IF EXISTS "duplicate_dismissals" CASCADE;
    DROP TYPE IF EXISTS "public"."enum_duplicate_dismissals_kind";
  `)
}
