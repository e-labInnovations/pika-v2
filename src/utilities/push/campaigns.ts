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
 *   (draft/scheduled/failed → sending), so two clicks, two ticks or a click racing the
 *   scheduler give one run;
 * - each user is a send-once claim in push-log (`campaign-<id>`), so a run resumed
 *   after a crash, or a failed campaign sent again, skips everyone already reached.
 *
 * A run goes on in the background: users in chunks, counters saved after each chunk
 * (which also shows the run is alive; one quiet for STALE_MS is resumed by the
 * scheduler).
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

/**
 * Takes the campaign for one run: true for exactly one caller. A fresh run (from
 * draft, scheduled or failed) starts its counters at zero.
 */
export async function claimCampaign(payload: Payload, id: string, from: ('draft' | 'scheduled' | 'failed')[]): Promise<boolean> {
  if (!from.length) return false
  const statuses = sql.join(from.map((s) => sql`${s}`), sql`, `)
  const res = await db(payload).drizzle.execute(sql`
    UPDATE "push_campaigns"
    SET "status" = 'sending', "updated_at" = now(), "sent_at" = NULL, "last_error" = NULL,
        "targeted_users" = 0, "devices" = 0, "sent" = 0, "failed" = 0
    WHERE "id" = ${id} AND "status" IN (${statuses})
    RETURNING "id"`)
  return res.rows.length === 1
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
    // A resumed run keeps what it counted before the stop.
    let devices = c.devices ?? 0
    let sent = c.sent ?? 0
    let failed = c.failed ?? 0
    await save(payload, id, { targetedUsers: audience.length })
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
      for (const r of results) {
        // null: this user already got it (an earlier run).
        if (!r) continue
        devices += r.devices
        sent += r.sent
        failed += r.failed
        r.errorCodes.forEach((x) => codes.add(x))
      }
      await save(payload, id, { devices, sent, failed })
    }
    const nothing = sent === 0 && failed > 0
    await save(payload, id, {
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
