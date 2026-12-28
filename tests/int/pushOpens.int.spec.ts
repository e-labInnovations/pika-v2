// @vitest-environment node
import { getPayload, Payload } from 'payload'
import config from '@/payload.config'
import { describe, it, beforeAll, afterAll, beforeEach, expect, vi } from 'vitest'
import type { User } from '@/payload-types'

// firebase-admin replaced by a recorder (see push.int.spec.ts); every token succeeds.
const fcm = vi.hoisted(() => ({
  calls: [] as { tokens: string[]; data: Record<string, string>; android: Record<string, unknown> }[],
}))
vi.mock('firebase-admin/app', () => ({
  getApps: () => [],
  cert: (x: unknown) => x,
  initializeApp: () => ({ name: 'pika-push' }),
}))
vi.mock('firebase-admin/messaging', () => ({
  getMessaging: () => ({
    sendEachForMulticast: async (m: { tokens: string[]; data: Record<string, string>; android: Record<string, unknown> }) => {
      fcm.calls.push(m)
      return { responses: m.tokens.map((t) => ({ success: true, messageId: `m-${t}` })), successCount: m.tokens.length, failureCount: 0 }
    },
  }),
}))

const FAKE_KEY = JSON.stringify({ type: 'service_account', project_id: 'test', client_email: 'x@test', private_key: 'k' })
const savedEnv = { inline: process.env.FIREBASE_SERVICE_ACCOUNT, file: process.env.FIREBASE_SERVICE_ACCOUNT_FILE }
process.env.FIREBASE_SERVICE_ACCOUNT = FAKE_KEY
delete process.env.FIREBASE_SERVICE_ACCOUNT_FILE

const { sendPush, resetPushClient } = await import('@/utilities/push/send')
const { sendOnce } = await import('@/utilities/push/log')
const { runPushSchedule, SMS_SYNC } = await import('@/utilities/push/schedule')
const { campaignMessage, campaignPushId, campaignTotals } = await import('@/utilities/push/campaigns')
const { pushRegisterHandler, pushOpenedHandler } = await import('@/endpoints/push')
const { sql } = await import('@payloadcms/db-postgres')

const TOKEN = (s: string) => `tok-${s}-${'x'.repeat(40)}`
const HOUR = 60 * 60_000

describe('Push wake-up and open tracking', () => {
  let payload: Payload
  let user: User
  let other: User
  const stamp = Date.now()
  let n = 0

  const call = async (handler: (req: any) => Response | Promise<Response>, body?: unknown, who: User | null = user) => {
    const res = await handler({ user: who, payload, json: async () => body })
    return { status: res.status, body: res.status === 204 ? null : await res.json() }
  }
  const myCalls = (token: string) => fcm.calls.filter((c) => c.tokens.includes(token))
  const logRow = (id: string) => payload.findByID({ collection: 'push-log', id, depth: 0 })

  /** A captured SMS of `u` that reached the server at `at`. */
  const uploaded = async (u: User, at: Date) => {
    const row = await payload.create({
      collection: 'captured-sms',
      data: {
        user: u.id,
        sender: 'AD-FEDBNK-S',
        body: `opens ${stamp} ${++n}`,
        receivedAt: at.toISOString(),
        hash: `opens-${stamp}-${n}`,
        status: 'dismissed',
      } as any,
      depth: 0,
    })
    await (payload.db as any).drizzle.execute(sql`UPDATE "captured_sms" SET "created_at" = ${at.toISOString()} WHERE "id" = ${row.id}`)
  }

  beforeAll(async () => {
    payload = await getPayload({ config: await config })
    resetPushClient()
    const make = async (name: string) =>
      (await payload.create({
        collection: 'users',
        data: { email: `opens-${name}-${stamp}@example.com`, password: 'x-Test-12345', name } as any,
      })) as User
    user = await make('Opens')
    other = await make('OpensOther')
    // No timezone saved (UTC): counts as Asia/Kolkata.
    expect((await call(pushRegisterHandler, { token: TOKEN(`opens-${stamp}`) })).status).toBe(200)
    expect((await call(pushRegisterHandler, { token: TOKEN(`opens-other-${stamp}`) }, other)).status).toBe(200)
  })

  afterAll(async () => {
    for (const u of [user, other]) {
      if (!u) continue
      const where = { user: { equals: u.id } }
      await payload.delete({ collection: 'push-devices', where })
      await payload.delete({ collection: 'push-log', where })
      await payload.delete({ collection: 'captured-sms', where })
      await payload.delete({ collection: 'user-settings', where })
      await payload.delete({ collection: 'users', id: u.id })
    }
    await payload.delete({ collection: 'push-campaigns', where: { title: { equals: `Opens ${stamp}` } } })
    process.env.FIREBASE_SERVICE_ACCOUNT = savedEnv.inline
    if (savedEnv.inline === undefined) delete process.env.FIREBASE_SERVICE_ACCOUNT
    if (savedEnv.file !== undefined) process.env.FIREBASE_SERVICE_ACCOUNT_FILE = savedEnv.file
    resetPushClient()
  })

  beforeEach(() => {
    fcm.calls.length = 0
  })

  it('wakes a phone whose bank SMS stopped arriving, once, in the day only', async () => {
    const token = TOKEN(`opens-${stamp}`)
    // The next 12:00 in Kolkata (06:30 UTC), close to now so the log cleanup sees today.
    const noon = new Date(Math.ceil((Date.now() - 6.5 * HOUR) / (24 * HOUR)) * 24 * HOUR + 6.5 * HOUR)
    const mine = async (at: Date) =>
      (await runPushSchedule(payload, at)).filter((r) => r.userId === String(user.id) && r.kind === 'sms_sync')

    // Never uploaded: SMS capture not in use, nothing.
    expect(await mine(noon)).toEqual([])

    // Uploaded 2 hours ago: fresh, nothing.
    await uploaded(user, new Date(noon.getTime() - 2 * HOUR))
    expect(await mine(noon)).toEqual([])

    // Quiet: 23:00 there, the last upload 13 h + 20 h old.
    await payload.delete({ collection: 'captured-sms', where: { user: { equals: user.id } } })
    await uploaded(user, new Date(noon.getTime() - SMS_SYNC.staleMs - HOUR))
    expect(await mine(new Date(noon.getTime() + 11 * HOUR))).toEqual([])
    // 07:30 there: still night.
    expect(await mine(new Date(noon.getTime() + 19.5 * HOUR))).toEqual([])
    expect(myCalls(token)).toEqual([])

    // Stale at noon: one silent push, logged with its own kind.
    const sent = await mine(noon)
    expect(sent).toHaveLength(1)
    expect(sent[0].sent).toBe(1)
    const [msg] = myCalls(token)
    expect(msg.android).toMatchObject({ priority: 'high', ttl: 4 * HOUR })
    expect(msg.data).toMatchObject({ kind: 'sms_sync', tag: 'sms-sync', url: '/settings/sms' })
    expect(msg.data.title).toBeUndefined()
    expect(msg.data.body).toBeUndefined()
    const row = await logRow(msg.data.logId)
    expect(row).toMatchObject({ kind: 'sms_sync', status: 'sent', sent: 1, title: 'Bank SMS wake-up' })

    // Already sent: not again in the next hours, nor in the next 12 h slot (20:00 there).
    expect(await mine(new Date(noon.getTime() + HOUR))).toEqual([])
    expect(await mine(new Date(noon.getTime() + 8 * HOUR))).toEqual([])
    expect(myCalls(token)).toHaveLength(1)

    // A day later, still nothing uploaded: one more.
    expect(await mine(new Date(noon.getTime() + 24 * HOUR))).toHaveLength(1)

    // An upload since: fresh again, nothing.
    await uploaded(user, new Date(noon.getTime() + 47 * HOUR))
    expect(await mine(new Date(noon.getTime() + 48 * HOUR))).toEqual([])
    expect(myCalls(token)).toHaveLength(2)
  }, 30_000)

  it('carries the log id and records the first open, of the own row only', async () => {
    const res = await sendPush(payload, String(user.id), { kind: 'transaction', title: 'Tea -₹20', body: 'Added', tag: `opens-${stamp}`, url: '/' })
    expect(res.sent).toBe(1)
    const logId = myCalls(TOKEN(`opens-${stamp}`)).at(-1)!.data.logId
    expect(logId).toMatch(/^[0-9a-f-]{36}$/)
    // One row per attempt, the one the phone got the id of.
    expect(await logRow(logId)).toMatchObject({ kind: 'transaction', status: 'sent', openedAt: null })

    // Signed out, malformed, unknown.
    expect((await call(pushOpenedHandler, { logId }, null)).status).toBe(401)
    expect((await call(pushOpenedHandler, { logId: 'nope' })).status).toBe(400)
    expect((await call(pushOpenedHandler, { logId: '00000000-0000-4000-8000-000000000000' })).status).toBe(204)

    // Someone else's id: 204, nothing changes.
    expect((await call(pushOpenedHandler, { logId }, other)).status).toBe(204)
    expect((await logRow(logId)).openedAt ?? null).toBeNull()

    // The owner: set once, a second tap keeps the first time.
    expect((await call(pushOpenedHandler, { logId })).status).toBe(204)
    const first = (await logRow(logId)).openedAt
    expect(first).toBeTruthy()
    await new Promise((r) => setTimeout(r, 20))
    expect((await call(pushOpenedHandler, { logId })).status).toBe(204)
    expect((await logRow(logId)).openedAt).toBe(first)

    // The other user's own row stays unopened when this user reports it.
    await sendPush(payload, String(other.id), { kind: 'bills', title: 'Rent', body: 'b', tag: `opens-o-${stamp}`, url: '/' })
    const otherId = myCalls(TOKEN(`opens-other-${stamp}`)).at(-1)!.data.logId
    expect((await call(pushOpenedHandler, { logId: otherId })).status).toBe(204)
    expect((await logRow(otherId)).openedAt ?? null).toBeNull()
  }, 30_000)

  it('counts campaign opens from the log', async () => {
    const c = await payload.create({
      collection: 'push-campaigns',
      data: { title: `Opens ${stamp}`, body: 'Hello', url: '/', audience: 'users', users: [user.id, other.id] } as any,
      depth: 0,
    })
    const id = String(c.id)
    for (const u of [user, other]) await sendOnce(payload, String(u.id), campaignPushId(id), campaignMessage(c), { campaign: id })
    expect(await campaignTotals(payload, id)).toMatchObject({ sent: 2, opened: 0 })

    const logId = myCalls(TOKEN(`opens-${stamp}`)).at(-1)!.data.logId
    expect((await logRow(logId)).campaign).toBe(id)
    expect((await call(pushOpenedHandler, { logId })).status).toBe(204)
    expect((await call(pushOpenedHandler, { logId })).status).toBe(204)
    expect(await campaignTotals(payload, id)).toMatchObject({ sent: 2, opened: 1 })
    expect((await payload.findByID({ collection: 'push-campaigns', id, depth: 0 })).opened).toBe(1)
  }, 30_000)
})
