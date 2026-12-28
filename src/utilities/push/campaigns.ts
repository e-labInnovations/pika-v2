import type { Payload, Where } from 'payload'
import { sql } from '@payloadcms/db-postgres'
import type { PushCampaign } from '@/payload-types'
import { sendOnce } from './log'
import type { PushMessage } from './send'
import { signedImageUrl } from './sign'

/**
 * Admin campaigns (FCM kind `announcement`): one message to some users, a role, or
 * everybody.
 *
 * Never sent twice:
 * - the campaign is claimed by one atomic UPDATE … WHERE status IN (…) RETURNING
 *   (draft/scheduled/failed, or sent with failures → sending), so two clicks, two
 *   ticks or a click racing the scheduler give one run;
 * - each user is a send-once claim in push-log (`campaign-<id>`), so a run resumed
 *   after a crash, or a campaign sent again for those it missed, skips everyone
 *   already reached.
 *
 * A run goes on in the background: users in chunks, counters saved after each chunk
 * (which also shows the run is alive; one quiet for STALE_MS is resumed by the
 * scheduler). The counters are always the whole campaign's, read back from push-log
 * (each user's latest attempt), so a resumed or repeated run neither resets nor
 * double-counts them.
 */

/** In-app paths only, the app's own rule (PikaPush.PATH_PATTERN): "/", "/sms?x=1". No scheme, no "//host". */
export const PATH_PATTERN = /^\/(?!\/)[A-Za-z0-9_\-./?=&%+~:]*$/

export const CAMPAIGN_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif']

const CHUNK = 25
export const STALE_MS = 10 * 60_000

export const campaignPushId = (id: string) => `campaign-${id}`

type Db = { drizzle: { execute: (q: ReturnType<typeof sql>) => Promise<{ rows: Record<string, unknown>[] }> } }
const db = (payload: Payload) => payload.db as unknown as Db

const idOf = (v: unknown): string | null =>
  v == null ? null : String(typeof v === 'object' ? (v as { id: string }).id : v)

export type ClaimFrom = 'draft' | 'scheduled' | 'failed' | 'sent'

/**
 * Takes the campaign for one run: true for exactly one caller. `sent` is taken only
 * while some phones failed (a passing FCM error gave their claim back), so "Send now"
 * can reach them; the per-user claims keep everyone else from a second copy. The
 * counters are left alone: the run reads them back from push-log.
 */
export async function claimCampaign(payload: Payload, id: string, from: ClaimFrom[]): Promise<boolean> {
  if (!from.length) return false
  const statuses = sql.join(from.map((s) => sql`${s}`), sql`, `)
  const res = await db(payload).drizzle.execute(sql`
    UPDATE "push_campaigns"
    SET "status" = 'sending', "updated_at" = now(), "last_error" = NULL
    WHERE "id" = ${id} AND "status" IN (${statuses})
      AND ("status" <> 'sent' OR COALESCE("failed", 0) > 0)
    RETURNING "id"`)
  return res.rows.length === 1
}

type Totals = { devices: number; sent: number; failed: number; opened: number }

/**
 * The campaign's counters from push-log: each user's latest attempt (a user retried
 * after a passing error counts once, with the newer outcome). `opened`: users who
 * tapped any of their copies.
 */
export async function campaignTotals(payload: Payload, id: string): Promise<Totals> {
  const res = await db(payload).drizzle.execute(sql`
    SELECT COALESCE(SUM("devices"), 0) AS "devices", COALESCE(SUM("sent"), 0) AS "sent", COALESCE(SUM("failed"), 0) AS "failed",
      (SELECT COUNT(DISTINCT "user_id") FROM "push_log" WHERE "campaign_id" = ${id} AND "opened_at" IS NOT NULL) AS "opened"
    FROM (
      SELECT DISTINCT ON ("user_id") "devices", "sent", "failed"
      FROM "push_log"
      WHERE "campaign_id" = ${id}
      ORDER BY "user_id", "created_at" DESC
    ) latest`)
  const r = res.rows[0] ?? {}
  return { devices: Number(r.devices ?? 0), sent: Number(r.sent ?? 0), failed: Number(r.failed ?? 0), opened: Number(r.opened ?? 0) }
}

/**
 * Refreshes the campaign's `opened` counter after a tap. Plain SQL: no hooks, and
 * `updated_at` stays as it is (a sending run's liveness signal, see STALE_MS).
 */
export async function refreshCampaignOpened(payload: Payload, id: string): Promise<void> {
  await db(payload).drizzle.execute(sql`
    UPDATE "push_campaigns" SET "opened" = (
      SELECT COUNT(DISTINCT "user_id") FROM "push_log" WHERE "campaign_id" = ${id} AND "opened_at" IS NOT NULL
    )
    WHERE "id" = ${id}`)
}

/** Users in the audience now, plus any reached before who have since left it. */
async function targetedUsers(payload: Payload, id: string, audience: string[]): Promise<number> {
  const res = await db(payload).drizzle.execute(sql`
    SELECT DISTINCT "user_id" FROM "push_log" WHERE "campaign_id" = ${id} AND "user_id" IS NOT NULL`)
  const all = new Set(audience)
  res.rows.forEach((r) => all.add(String(r.user_id)))
  return all.size
}

/** Takes over a run that went quiet (the process died mid-send); keeps its counters. */
async function claimStale(payload: Payload, id: string, cutoff: Date): Promise<boolean> {
  const res = await db(payload).drizzle.execute(sql`
    UPDATE "push_campaigns" SET "updated_at" = now()
    WHERE "id" = ${id} AND "status" = 'sending' AND "updated_at" < ${cutoff.toISOString()}
    RETURNING "id"`)
  return res.rows.length === 1
}

/** The users a campaign is for (never system users), whether or not they have a phone. */
export async function resolveAudience(payload: Payload, c: Pick<PushCampaign, 'audience' | 'users' | 'role'>): Promise<string[]> {
  const notSystem: Where = { role: { not_equals: 'system' } }
  let where: Where
  if (c.audience === 'users') {
    const ids = (c.users ?? []).map(idOf).filter((x): x is string => !!x)
    if (!ids.length) return []
    where = { and: [notSystem, { id: { in: ids } }] }
  } else if (c.audience === 'role') {
    if (!c.role) return []
    where = { and: [notSystem, { role: { equals: c.role } }] }
  } else if (c.audience === 'all') {
    where = notSystem
  } else {
    return []
  }
  const res = await payload.find({ collection: 'users', where, pagination: false, depth: 0, select: { role: true } })
  return res.docs.map((u) => String(u.id))
}

/** Of `users`, those with at least one phone registered. */
async function withPhones(payload: Payload, users: string[]): Promise<string[]> {
  const out = new Set<string>()
  for (let i = 0; i < users.length; i += 500) {
    const res = await payload.find({
      collection: 'push-devices',
      where: { user: { in: users.slice(i, i + 500) } },
      pagination: false,
      depth: 0,
      select: { user: true },
    })
    res.docs.forEach((d) => out.add(String(idOf(d.user))))
  }
  return users.filter((u) => out.has(u))
}

export function campaignMessage(c: Pick<PushCampaign, 'id' | 'title' | 'body' | 'url' | 'image'>): PushMessage {
  const url = typeof c.url === 'string' && PATH_PATTERN.test(c.url.trim()) ? c.url.trim() : '/'
  return {
    kind: 'announcement',
    title: String(c.title ?? '').trim(),
    body: String(c.body ?? '').trim(),
    tag: campaignPushId(String(c.id)),
    url,
    ...(idOf(c.image) ? { image: signedImageUrl('campaign', 'campaign', String(c.id)) } : {}),
  }
}

const system = { campaignSystem: true }

async function save(payload: Payload, id: string, data: Partial<PushCampaign>) {
  await payload.update({ collection: 'push-campaigns', id, data, depth: 0, context: system })
}

/** Sends the claimed campaign to its audience. Never throws; the outcome lands on the campaign. */
export async function runCampaign(payload: Payload, id: string): Promise<void> {
  try {
    const c = await payload.findByID({ collection: 'push-campaigns', id, depth: 0 })
    const message = campaignMessage(c)
    if (!message.title || !message.body) throw new Error('Title and text are required.')
    const audience = await resolveAudience(payload, c)
    const users = await withPhones(payload, audience)
    await save(payload, id, { targetedUsers: await targetedUsers(payload, id, audience), ...(await campaignTotals(payload, id)) })
    if (!audience.length) throw new Error('Nobody matches this audience.')
    if (!users.length) throw new Error(`None of the ${audience.length} users has a phone registered.`)

    const codes = new Set<string>()
    for (let i = 0; i < users.length; i += CHUNK) {
      const results = await Promise.all(
        users.slice(i, i + CHUNK).map((u) =>
          sendOnce(payload, u, campaignPushId(id), message, { campaign: id }).catch((e) => {
            payload.logger.warn(`Campaign ${id} to ${u} failed: ${(e as Error).message}`)
            return null
          }),
        ),
      )
      // null: this user already got it (an earlier run).
      for (const r of results) r?.errorCodes.forEach((x) => codes.add(x))
      await save(payload, id, await campaignTotals(payload, id))
    }
    const totals = await campaignTotals(payload, id)
    const nothing = totals.sent === 0 && totals.failed > 0
    await save(payload, id, {
      ...totals,
      targetedUsers: await targetedUsers(payload, id, audience),
      status: nothing ? 'failed' : 'sent',
      sentAt: new Date().toISOString(),
      lastError: codes.size ? `FCM: ${[...codes].join(', ')}` : null,
    })
  } catch (e) {
    payload.logger.warn(`Campaign ${id} failed: ${(e as Error).message}`)
    await save(payload, id, { status: 'failed', lastError: (e as Error).message.slice(0, 500) }).catch(() => {})
  }
}

const runs = new Set<Promise<void>>()

/** Runs a claimed campaign in the background (the request or tick does not wait). */
export function startCampaignRun(payload: Payload, id: string): Promise<void> {
  const run = runCampaign(payload, id).finally(() => runs.delete(run))
  runs.add(run)
  return run
}

/** Waits for every background run (tests, shutdown). */
export async function waitForCampaignRuns(): Promise<void> {
  while (runs.size) await Promise.all([...runs])
}

/**
 * The scheduler's part (every 5 minutes): scheduled campaigns that are due, and runs
 * that went quiet. Returns the ids started; they run in the background.
 */
export async function runDueCampaigns(payload: Payload, now = new Date()): Promise<string[]> {
  const cutoff = new Date(now.getTime() - STALE_MS)
  const due = await payload.find({
    collection: 'push-campaigns',
    where: {
      or: [
        { and: [{ status: { equals: 'scheduled' } }, { scheduledAt: { less_than_equal: now.toISOString() } }] },
        { and: [{ status: { equals: 'sending' } }, { updatedAt: { less_than: cutoff.toISOString() } }] },
      ],
    },
    pagination: false,
    depth: 0,
    select: { status: true },
  })
  const started: string[] = []
  for (const c of due.docs) {
    const id = String(c.id)
    const mine = c.status === 'scheduled' ? await claimCampaign(payload, id, ['scheduled']) : await claimStale(payload, id, cutoff)
    if (!mine) continue
    started.push(id)
    void startCampaignRun(payload, id)
  }
  return started
}
