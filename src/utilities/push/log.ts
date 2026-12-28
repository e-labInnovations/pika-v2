import type { Payload } from 'payload'
import { sql } from '@payloadcms/db-postgres'
import { sendPush, type PushMessage, type PushResult } from './send'

/**
 * push-log has two jobs:
 * - every push attempt is a row (sendPush writes it), for the admin;
 * - a row with a `key` is also a claim: "this (user, id) was sent". The key is
 *   unique, so creating it is the lock. Giving a claim back clears the key and
 *   keeps the row, so the attempt stays in the history.
 * Old rows are deleted once a day by the scheduler (cleanupPushLog below).
 */

const keyOf = (userId: string, id: string) => `${userId}:${id}`

export async function alreadySent(payload: Payload, userId: string, id: string): Promise<boolean> {
  const res = await payload.find({ collection: 'push-log', where: { key: { equals: keyOf(userId, id) } }, limit: 1, depth: 0, select: { key: true } })
  return res.docs.length > 0
}

type ClaimData = { kind: string; tag: string | null; title?: string | null; status: 'pending' | 'skipped'; campaign?: string | null }

/** Records `id` as sent for the user; the row's id, or null when it already was. */
async function claim(payload: Payload, userId: string, id: string, data: ClaimData): Promise<string | null> {
  if (await alreadySent(payload, userId, id)) return null
  try {
    const row = await payload.create({
      collection: 'push-log',
      data: {
        user: userId,
        key: keyOf(userId, id),
        kind: data.kind as never,
        tag: data.tag,
        title: data.title ?? null,
        status: data.status,
        ...(data.campaign ? { campaign: data.campaign } : {}),
      },
      depth: 0,
    })
    return String(row.id)
  } catch {
    // Lost a race with another run, or the insert failed: either way, don't send.
    return null
  }
}

/** Marks `id` as handled without sending (e.g. the phone already showed it). */
export async function markSent(payload: Payload, userId: string, id: string, kind: string): Promise<void> {
  await claim(payload, userId, id, { kind, tag: null, status: 'skipped' })
}

/** Gives the claim back (a later run may send again); the attempt stays logged. */
async function release(payload: Payload, rowId: string): Promise<void> {
  await payload.update({ collection: 'push-log', id: rowId, data: { key: null }, depth: 0 }).catch(() => {})
}

/**
 * Sends `message` at most once per (user, `id`). The claim is given back so a later
 * run can retry when nothing reached any phone because of a passing error, or there
 * was nobody to send to (push not configured, no phone registered yet). Errors that
 * would only repeat (a refused message, tokens of another Firebase project) keep it.
 */
export async function sendOnce(
  payload: Payload,
  userId: string,
  id: string,
  message: PushMessage,
  opts: { campaign?: string | null } = {},
): Promise<PushResult | null> {
  const rowId = await claim(payload, userId, id, {
    kind: message.kind,
    tag: message.tag,
    title: message.title.slice(0, 200),
    status: 'pending',
    campaign: opts.campaign,
  })
  if (!rowId) return null
  const result = await sendPush(payload, userId, message, { logId: rowId, campaign: opts.campaign })
  const retryable = result.sent === 0 && result.failed > result.permanent
  if (retryable || result.skipped) await release(payload, rowId)
  return result
}

/** Forgets every sent push whose id starts with `prefix` (e.g. a fixed balance's); their rows stay logged. */
export async function forgetSent(payload: Payload, userId: string, prefix: string): Promise<void> {
  const start = keyOf(userId, prefix)
  const found = await payload.find({
    collection: 'push-log',
    where: { and: [{ user: { equals: userId } }, { key: { contains: start } }] },
    pagination: false,
    depth: 0,
    select: { key: true },
  })
  const ids = found.docs.filter((d) => String(d.key).startsWith(start)).map((d) => d.id)
  if (ids.length) await payload.update({ collection: 'push-log', where: { id: { in: ids } }, data: { key: null }, depth: 0 })
}

// ---- cleanup ----------------------------------------------------------------

/** History rows (no `key`) are kept this long. */
export const PUSH_LOG_HISTORY_DAYS = 90
/** Send-once claims (with a `key`) are kept this long: their ids (dates, weeks, campaigns) are long past by then. */
export const PUSH_LOG_CLAIM_DAYS = 180
/** The scheduler cleans at most once in this long. */
export const PUSH_LOG_CLEANUP_EVERY_MS = 24 * 60 * 60_000
const CLEANUP_BATCH = 1000
const DAY_MS = 24 * 60 * 60_000

type Db = { drizzle: { execute: (q: ReturnType<typeof sql>) => Promise<{ rows: Record<string, unknown>[] }> } }

/**
 * Deletes old push-log rows, in batches: history rows older than
 * PUSH_LOG_HISTORY_DAYS, and claims older than PUSH_LOG_CLAIM_DAYS. A younger claim
 * is never touched: it is what keeps a push from going out twice. Returns the count.
 */
export async function cleanupPushLog(payload: Payload, now = new Date(), batch = CLEANUP_BATCH): Promise<number> {
  const history = new Date(now.getTime() - PUSH_LOG_HISTORY_DAYS * DAY_MS).toISOString()
  const claims = new Date(now.getTime() - PUSH_LOG_CLAIM_DAYS * DAY_MS).toISOString()
  const db = payload.db as unknown as Db
  let total = 0
  for (;;) {
    const res = await db.drizzle.execute(sql`
      DELETE FROM "push_log" WHERE "id" IN (
        SELECT "id" FROM "push_log"
        WHERE ("key" IS NULL AND "created_at" < ${history}) OR "created_at" < ${claims}
        LIMIT ${batch}
      )
      RETURNING "id"`)
    total += res.rows.length
    if (res.rows.length < batch) return total
  }
}

let lastCleanup: number | null = null

/** cleanupPushLog at most once per PUSH_LOG_CLEANUP_EVERY_MS (the scheduler calls this every tick). Never throws. */
export async function maybeCleanupPushLog(payload: Payload, now = new Date()): Promise<number | null> {
  if (lastCleanup !== null && now.getTime() - lastCleanup < PUSH_LOG_CLEANUP_EVERY_MS) return null
  lastCleanup = now.getTime()
  try {
    const n = await cleanupPushLog(payload, now)
    if (n) payload.logger.info(`Push log: deleted ${n} old rows.`)
    return n
  } catch (e) {
    payload.logger.warn(`Push log cleanup failed: ${(e as Error).message}`)
    return null
  }
}

/** Forget when the last cleanup ran (tests). */
export function resetPushLogCleanup(): void {
  lastCleanup = null
}
