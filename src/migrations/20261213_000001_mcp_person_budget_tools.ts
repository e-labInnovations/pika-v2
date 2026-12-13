import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-postgres'

/**
 * Permission columns on MCP API keys for the get_person and budgets tools
 * (plugins/mcp-tools.ts). On by default, so existing keys get them. Idempotent.
 */
const TOOLS = ['get_person', 'budgets']

export async function up({ db }: MigrateUpArgs): Promise<void> {
  for (const t of TOOLS) {
    await db.execute(sql.raw(`ALTER TABLE "payload_mcp_api_keys" ADD COLUMN IF NOT EXISTS "payload_mcp_tool_${t}" boolean DEFAULT true`))
  }
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  for (const t of TOOLS) {
    await db.execute(sql.raw(`ALTER TABLE "payload_mcp_api_keys" DROP COLUMN IF EXISTS "payload_mcp_tool_${t}"`))
  }
}
