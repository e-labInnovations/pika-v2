import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-postgres'

// "Paid by a friend": an expense someone else paid has no account, so `account_id`
// may now be NULL, and `paid_by_id` names the friend who paid.
export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql`
    ALTER TABLE "transactions" ALTER COLUMN "account_id" DROP NOT NULL;
    ALTER TABLE "transactions" ADD COLUMN IF NOT EXISTS "paid_by_id" uuid;
  `)

  await db.execute(sql`
    DO $$ BEGIN
      ALTER TABLE "transactions" ADD CONSTRAINT "transactions_paid_by_id_people_id_fk"
        FOREIGN KEY ("paid_by_id") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;
    EXCEPTION WHEN duplicate_object THEN null;
    END $$;
  `)

  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS "transactions_paid_by_idx" ON "transactions" USING btree ("paid_by_id");
  `)
}

// NOT NULL is not restored: friend-paid rows have no account.
export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql`
    DROP INDEX IF EXISTS "transactions_paid_by_idx";
    ALTER TABLE "transactions" DROP CONSTRAINT IF EXISTS "transactions_paid_by_id_people_id_fk";
    ALTER TABLE "transactions" DROP COLUMN IF EXISTS "paid_by_id";
  `)
}
