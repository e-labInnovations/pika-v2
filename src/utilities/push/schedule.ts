import type { Payload } from 'payload'
import { sql } from '@payloadcms/db-postgres'
import { addDays, billsContent, digestContent, loadPrefs, localClock, weeklyContent, isoWeek } from './content'
import { billsMessage, digestMessage, smsSyncMessage, weeklyMessage } from './messages'
import { alreadySent, maybeCleanupPushLog, sendOnce } from './log'
import { pushConfigured } from './send'
import { runDueCampaigns } from './campaigns'

/**
 * Scheduled pushes, in each user's timezone. Runs every 5 minutes; each kind has a
 * window rather than an exact minute, so a restart or a slow tick doesn't lose it,
 * and push-log makes sure it goes out once:
 *
 * - digest: 21:00–22:59, only while SMS wait for review
 * - bills:  09:00–11:59, reminders falling due tomorrow
 * - weekly: Sunday 20:00–23:59, the week's spending
 * - sms_sync: 08:00–21:59, a silent wake-up for a phone that uploads bank SMS but
 *   has sent none for SMS_SYNC.staleMs (a battery manager may have stopped Pika);
 *   at most one per SMS_SYNC.everyMs per user (see smsSyncDue)
 *
 * Each pass also starts admin campaigns that are due (campaigns.ts); they run in
 * the background. Once a day it also deletes old push-log rows (log.ts).
 */

export const WINDOWS = {
  digest: { from: 21, to: 23 },
  bills: { from: 9, to: 12 },
  weekly: { from: 20, to: 24, weekday: 0 },
} as const

const inWindow = (hour: number, w: { from: number; to: number }) => hour >= w.from && hour < w.to

const HOUR_MS = 60 * 60_000

export const SMS_SYNC = {
  /** Local hours it may go out (no wake-ups at night). */
  window: { from: 8, to: 22 },
  /** The last upload is older than this. */
  staleMs: 20 * HOUR_MS,
  /** Users who uploaded within this long count as using SMS capture. */
  activeMs: 30 * 24 * HOUR_MS,
  /** At most one per this long per user. */
  everyMs: 12 * HOUR_MS,
} as const

type Db = { drizzle: { execute: (q: ReturnType<typeof sql>) => Promise<{ rows: Record<string, unknown>[] }> } }

/** Each user's latest captured-sms upload in the last SMS_SYNC.activeMs (by when it reached the server). */
export async function lastSmsUploads(payload: Payload, now: Date): Promise<Map<string, Date>> {
  const since = new Date(now.getTime() - SMS_SYNC.activeMs).toISOString()
  const res = await (payload.db as unknown as Db).drizzle.execute(sql`
    SELECT "user_id", MAX("created_at") AS "last" FROM "captured_sms"
    WHERE "created_at" >= ${since}
    GROUP BY "user_id"`)
  return new Map(res.rows.map((r) => [String(r.user_id), new Date(String(r.last))]))
}

/**
 * The send-once ids of the wake-up: one per SMS_SYNC.everyMs slot. A slot whose
 * previous one also sent is skipped, so two wake-ups are at least everyMs apart
 * (between 12 and 24 hours); a claim given back (nothing delivered) frees its slot.
 */
const smsSyncSlot = (now: Date) => Math.floor(now.getTime() / SMS_SYNC.everyMs)
const smsSyncId = (slot: number) => `sms-sync-${slot}`

async function smsSyncDue(payload: Payload, userId: string, lastUpload: Date | undefined, hour: number, now: Date) {
  if (!lastUpload || now.getTime() - lastUpload.getTime() < SMS_SYNC.staleMs) return false
  if (!inWindow(hour, SMS_SYNC.window)) return false
  return !(await alreadySent(payload, userId, smsSyncId(smsSyncSlot(now) - 1)))
}

export type ScheduleReport = { userId: string; kind: string; id: string; sent: number }[]

/** One pass over every user with a registered phone. Never throws for one user's failure. */
export async function runPushSchedule(payload: Payload, now = new Date()): Promise<ScheduleReport> {
  const campaigns = await runDueCampaigns(payload, now).catch((e) => {
    payload.logger.warn(`Push campaigns check failed: ${(e as Error).message}`)
    return []
  })
  if (campaigns.length) payload.logger.info(`Push campaigns started: ${campaigns.join(', ')}`)
  await maybeCleanupPushLog(payload, now)
  const uploads = await lastSmsUploads(payload, now).catch((e) => {
    payload.logger.warn(`SMS wake-up check failed: ${(e as Error).message}`)
    return new Map<string, Date>()
  })
  const devices = await payload.find({ collection: 'push-devices', pagination: false, depth: 0, select: { user: true } })
  const users = [...new Set(devices.docs.map((d) => String(typeof d.user === 'object' ? d.user?.id : d.user)).filter(Boolean))]
  const report: ScheduleReport = []
  for (const userId of users) {
    try {
      report.push(...(await scheduleForUser(payload, userId, now, uploads.get(userId))))
    } catch (e) {
      payload.logger.warn(`Push schedule failed for ${userId}: ${(e as Error).message}`)
    }
  }
  return report
}

async function scheduleForUser(payload: Payload, userId: string, now: Date, lastUpload?: Date): Promise<ScheduleReport> {
  const prefs = await loadPrefs(payload, userId)
  const clock = localClock(now, prefs.timezone)
  const out: ScheduleReport = []
  const send = async (id: string, build: () => Promise<Parameters<typeof sendOnce>[3] | null>) => {
    // Cheap check first: the content queries are skipped once it went out.
    if (await alreadySent(payload, userId, id)) return
    const message = await build()
    if (!message) return
    const res = await sendOnce(payload, userId, id, message)
    if (res) out.push({ userId, kind: message.kind, id, sent: res.sent })
  }

  if (prefs.push.digest && inWindow(clock.hour, WINDOWS.digest)) {
    await send(`digest-${clock.date}`, async () => {
      const d = await digestContent(payload, userId)
      return d.pending > 0 ? digestMessage(userId, clock.date, d) : null
    })
  }

  if (prefs.push.bills && inWindow(clock.hour, WINDOWS.bills)) {
    const tomorrow = addDays(clock.date, 1)
    await send(`bills-${tomorrow}`, async () => {
      const b = await billsContent(payload, userId, prefs.timezone, tomorrow)
      return b.items.length ? billsMessage(userId, b, prefs.currency) : null
    })
  }

  if (prefs.push.weekly && clock.weekday === WINDOWS.weekly.weekday && inWindow(clock.hour, WINDOWS.weekly)) {
    await send(`weekly-${isoWeek(clock.date)}`, async () => {
      const w = await weeklyContent(payload, userId, prefs.timezone, clock.date)
      return w.count > 0 ? weeklyMessage(userId, w, prefs.currency) : null
    })
  }

  // No setting: it shows nothing, and only phones that capture SMS get it.
  if (await smsSyncDue(payload, userId, lastUpload, clock.hour, now)) {
    await send(smsSyncId(smsSyncSlot(now)), async () => smsSyncMessage())
  }
  return out
}

const TICK_MS = 5 * 60_000
let timer: ReturnType<typeof setInterval> | null = null
let running = false

/**
 * Starts the in-process 5-minute tick (from Payload's onInit). Off in tests, during
 * `next build`, with PUSH_SCHEDULER=off, and when push has no credentials. The
 * standalone server is one pm2 process, so there is one tick; push-log's unique key
 * keeps it safe even if there were more.
 */
export function startPushScheduler(payload: Payload): boolean {
  if (timer) return true
  if (process.env.VITEST || process.env.NODE_ENV === 'test') return false
  if (process.env.NEXT_PHASE === 'phase-production-build') return false
  if (process.env.PUSH_SCHEDULER === 'off') return false
  if (!pushConfigured()) {
    payload.logger.info('Push scheduler not started: FIREBASE_SERVICE_ACCOUNT(_FILE) not set.')
    return false
  }
  const tick = async () => {
    if (running) return
    running = true
    try {
      const report = await runPushSchedule(payload)
      if (report.length) payload.logger.info(`Push schedule: ${report.map((r) => `${r.id} (${r.sent})`).join(', ')}`)
    } catch (e) {
      payload.logger.warn(`Push schedule tick failed: ${(e as Error).message}`)
    } finally {
      running = false
    }
  }
  timer = setInterval(tick, TICK_MS)
  timer.unref?.()
  // First pass shortly after boot, not in the middle of the first request.
  setTimeout(tick, 30_000).unref?.()
  payload.logger.info('Push scheduler started (every 5 minutes).')
  return true
}
