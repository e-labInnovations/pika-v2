// @vitest-environment node
import { getPayload, Payload } from 'payload'
import config from '@/payload.config'
import { describe, it, beforeAll, afterAll, beforeEach, expect, vi } from 'vitest'
import sharp from 'sharp'
import type { PushCampaign, User } from '@/payload-types'

// firebase-admin replaced by a recorder (see push.int.spec.ts): a token containing
// "flaky" fails like a passing FCM outage.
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
      const responses = m.tokens.map((t) =>
        t.includes('flaky')
          ? { success: false, error: { code: 'messaging/server-unavailable', message: 'down' } }
          : { success: true, messageId: `m-${t}` },
      )
      return {
        responses,
        successCount: responses.filter((r) => r.success).length,
        failureCount: responses.filter((r) => !r.success).length,
      }
    },
  }),
}))

const FAKE_KEY = JSON.stringify({ type: 'service_account', project_id: 'test', client_email: 'x@test', private_key: 'k' })
const savedEnv = { inline: process.env.FIREBASE_SERVICE_ACCOUNT, file: process.env.FIREBASE_SERVICE_ACCOUNT_FILE }
process.env.FIREBASE_SERVICE_ACCOUNT = FAKE_KEY
delete process.env.FIREBASE_SERVICE_ACCOUNT_FILE

const { sendPush, resetPushClient } = await import('@/utilities/push/send')
const { sendOnce, alreadySent } = await import('@/utilities/push/log')
const { signedImageUrl } = await import('@/utilities/push/sign')
const { runPushSchedule } = await import('@/utilities/push/schedule')
const { balanceMessage } = await import('@/utilities/push/messages')
const { resolveAudience, claimCampaign, runCampaign, waitForCampaignRuns, campaignPushId } = await import('@/utilities/push/campaigns')
const { campaignPicture } = await import('@/utilities/push/campaignImage')
const { pushRegisterHandler, pushImageHandler } = await import('@/endpoints/push')
const { sendCampaignHandler } = await import('@/collections/PushCampaigns')

const TOKEN = (s: string) => `tok-${s}-${'y'.repeat(40)}`

describe('Push campaigns and the push log', () => {
  let payload: Payload
  let admin: User
  let alice: User
  let bob: User
  let carol: User // no phone
  let mediaId: string
  const stamp = Date.now()
  const created: string[] = []

  const call = async (handler: (req: any) => Response | Promise<Response>, opts: { who?: User | null; body?: unknown; url?: string; routeParams?: Record<string, string> } = {}) => {
    const res = await handler({ user: opts.who ?? null, payload, json: async () => opts.body, url: opts.url, routeParams: opts.routeParams })
    const type = res.headers.get('content-type') ?? ''
    return { status: res.status, type, body: type.includes('json') ? await res.json() : new Uint8Array(await res.arrayBuffer()) }
  }
  const mkUser = async (name: string, role: 'user' | 'admin' = 'user') => {
    const u = (await payload.create({
      collection: 'users',
      data: { email: `pc-${name}-${stamp}@example.com`, password: 'x-Test-12345', name, role } as any,
    })) as User
    created.push(String(u.id))
    return u
  }
  const campaign = async (data: Partial<PushCampaign>) => {
    const c = (await payload.create({
      collection: 'push-campaigns',
      user: admin,
      overrideAccess: false,
      data: { title: 'Hello', body: 'News from Pika', url: '/sms', audience: 'users', users: [alice.id, bob.id, carol.id], ...data } as any,
    })) as PushCampaign
    return c
  }
  const reload = (id: string) => payload.findByID({ collection: 'push-campaigns', id, depth: 0 }) as Promise<PushCampaign>
  const toUser = (u: User) => fcm.calls.filter((c) => c.tokens.some((t) => t.includes(`-${u.name}-`)))

  beforeAll(async () => {
    payload = await getPayload({ config: await config })
    resetPushClient()
    admin = await mkUser('admin', 'admin')
    alice = await mkUser('alice')
    bob = await mkUser('bob')
    carol = await mkUser('carol')
    for (const u of [admin, alice, bob]) {
      expect((await call(pushRegisterHandler, { who: u, body: { token: TOKEN(`-${u.name}-`) } })).status).toBe(200)
    }
    const png = await sharp({ create: { width: 1600, height: 800, channels: 4, background: { r: 77, g: 142, b: 255, alpha: 0.6 } } })
      .png()
      .toBuffer()
    const media = await payload.create({
      collection: 'media',
      user: admin,
      data: { alt: 'campaign test' } as any,
      file: { data: png, mimetype: 'image/png', name: `campaign-test-${stamp}.png`, size: png.length },
    })
    mediaId = String(media.id)
  })

  afterAll(async () => {
    await waitForCampaignRuns()
    await payload.delete({ collection: 'push-log', where: { user: { in: created } } })
    await payload.delete({ collection: 'push-campaigns', where: { title: { like: 'Hello' } } })
    await payload.delete({ collection: 'push-devices', where: { user: { in: created } } })
    if (mediaId) await payload.delete({ collection: 'media', id: mediaId })
    await payload.delete({ collection: 'user-settings', where: { user: { in: created } } })
    for (const id of created) await payload.delete({ collection: 'users', id })
    process.env.FIREBASE_SERVICE_ACCOUNT = savedEnv.inline
    if (savedEnv.inline === undefined) delete process.env.FIREBASE_SERVICE_ACCOUNT
    if (savedEnv.file !== undefined) process.env.FIREBASE_SERVICE_ACCOUNT_FILE = savedEnv.file
    resetPushClient()
  })

  beforeEach(() => {
    fcm.calls.length = 0
  })

  it('keeps balances out of the balance push', () => {
    const c = { account: { id: 'a1', name: 'Federal' }, bankBalance: 51234.5, pikaBalance: 51034.5, matched: false, asOf: '', firstOffAt: null, pending: 0 }
    const short = balanceMessage('u1', { ...c, difference: 200 }, 'INR')
    expect(short.title).toBe('Federal: ₹200 missing in Pika')
    expect(short.body).toBe('An income is missing or an expense is extra. Tap to find it.')
    const over = balanceMessage('u1', { ...c, difference: -75.5 }, 'INR')
    expect(over.title).toBe('Federal: ₹75.50 extra in Pika')
    expect(over.body).toBe('An expense is missing or an income is extra. Tap to find it.')
    for (const m of [short, over]) expect(JSON.stringify(m)).not.toMatch(/51,234|51,034|51234|51034/)
  })

  it('logs every attempt: sent, failed, no phone — without tokens or text', async () => {
    const msg = (tag: string) => ({ kind: 'transaction' as const, title: `Tea ${tag}`, body: 'SECRET BODY', tag, url: '/' })
    await sendPush(payload, String(alice.id), msg(`log-a-${stamp}`))
    await sendPush(payload, String(carol.id), msg(`log-c-${stamp}`))

    // A passing outage through sendOnce: logged as failed, and the claim given back.
    await call(pushRegisterHandler, { who: bob, body: { token: TOKEN(`-bob-flaky`) } })
    await payload.delete({ collection: 'push-devices', where: { token: { equals: TOKEN('-bob-') } } })
    expect(await sendOnce(payload, String(bob.id), `log-b-${stamp}`, msg(`log-b-${stamp}`))).toMatchObject({ sent: 0, failed: 1 })
    expect(await alreadySent(payload, String(bob.id), `log-b-${stamp}`)).toBe(false)
    await payload.delete({ collection: 'push-devices', where: { token: { equals: TOKEN('-bob-flaky') } } })
    await call(pushRegisterHandler, { who: bob, body: { token: TOKEN('-bob-') } })

    const rows = await payload.find({ collection: 'push-log', where: { tag: { like: `log-` }, user: { in: created } }, depth: 0, sort: 'createdAt' })
    const byTag = Object.fromEntries(rows.docs.map((r) => [r.tag, r]))
    expect(byTag[`log-a-${stamp}`]).toMatchObject({ kind: 'transaction', status: 'sent', devices: 1, sent: 1, failed: 0, title: `Tea log-a-${stamp}` })
    expect(byTag[`log-c-${stamp}`]).toMatchObject({ status: 'no-devices', devices: 0, sent: 0 })
    expect(byTag[`log-b-${stamp}`]).toMatchObject({ status: 'failed', failed: 1, errorCodes: 'messaging/server-unavailable', key: null })
    const all = JSON.stringify(rows.docs)
    expect(all).not.toContain('SECRET BODY')
    expect(all).not.toContain('tok-')
  })

  it('resolves the audience: chosen users, a role, everyone (never system users)', async () => {
    const ids = async (c: Partial<PushCampaign>) => new Set(await resolveAudience(payload, c as PushCampaign))
    expect(await ids({ audience: 'users', users: [alice.id, carol.id] })).toEqual(new Set([String(alice.id), String(carol.id)]))
    expect(await ids({ audience: 'users', users: [] })).toEqual(new Set())
    const admins = await ids({ audience: 'role', role: 'admin' })
    expect(admins.has(String(admin.id))).toBe(true)
    expect(admins.has(String(alice.id))).toBe(false)
    const everyone = await ids({ audience: 'all' })
    for (const u of [admin, alice, bob, carol]) expect(everyone.has(String(u.id))).toBe(true)
    const system = await payload.find({ collection: 'users', where: { role: { equals: 'system' } }, depth: 0, limit: 5 })
    for (const s of system.docs) expect(everyone.has(String(s.id))).toBe(false)
  })

  it('only admins read or write campaigns and the log', async () => {
    await expect(payload.find({ collection: 'push-campaigns', user: alice, overrideAccess: false })).rejects.toThrow()
    await expect(
      payload.create({ collection: 'push-campaigns', user: alice, overrideAccess: false, data: { title: 'Hello', body: 'x', url: '/', audience: 'all' } as any }),
    ).rejects.toThrow()
    await expect(payload.find({ collection: 'push-log', user: alice, overrideAccess: false })).rejects.toThrow()
    await expect(payload.create({ collection: 'push-log', user: admin, overrideAccess: false, data: { user: alice.id, kind: 'digest' } as any })).rejects.toThrow()
    expect((await payload.find({ collection: 'push-log', user: admin, overrideAccess: false, limit: 1 })).docs).toBeDefined()

    const c = await campaign({ title: 'Hello access' })
    expect((await call(sendCampaignHandler, { who: alice, routeParams: { id: String(c.id) } })).status).toBe(403)
    expect((await reload(String(c.id))).status).toBe('draft')

    // Status and counters are the server's.
    await expect(payload.update({ collection: 'push-campaigns', id: c.id, user: admin, overrideAccess: false, data: { status: 'sent' } })).rejects.toThrow()
    await payload.update({ collection: 'push-campaigns', id: c.id, user: admin, overrideAccess: false, data: { sent: 99 } as any })
    expect((await reload(String(c.id))).sent ?? null).toBeNull()
    // In-app paths only.
    for (const url of ['https://evil.example/x', '//evil.example', 'sms', 'javascript:alert(1)']) {
      await expect(payload.update({ collection: 'push-campaigns', id: c.id, user: admin, overrideAccess: false, data: { url } })).rejects.toThrow()
    }
    await expect(payload.update({ collection: 'push-campaigns', id: c.id, user: admin, overrideAccess: false, data: { status: 'scheduled' } })).rejects.toThrow(/Scheduled at/)
  })

  it('"Send now" sends once to each user with a phone, in the background', async () => {
    const c = await campaign({ title: 'Hello now', image: mediaId })
    const id = String(c.id)
    const first = await call(sendCampaignHandler, { who: admin, routeParams: { id } })
    expect(first.status).toBe(202)
    // A second click while it runs (or after): refused.
    const second = await call(sendCampaignHandler, { who: admin, routeParams: { id } })
    expect(second.status).toBe(409)
    await waitForCampaignRuns()

    const done = await reload(id)
    expect(done).toMatchObject({ status: 'sent', targetedUsers: 3, devices: 2, sent: 2, failed: 0 })
    expect(done.sentAt).toBeTruthy()
    expect(toUser(alice)).toHaveLength(1)
    expect(toUser(bob)).toHaveLength(1)
    expect(toUser(admin)).toHaveLength(0)
    const data = toUser(alice)[0].data
    expect(data).toMatchObject({ kind: 'announcement', title: 'Hello now', body: 'News from Pika', tag: `campaign-${id}`, url: '/sms' })
    expect(data.image).toContain('/api/push/image/campaign.jpg?')
    expect(toUser(alice)[0].android).toMatchObject({ priority: 'high' })

    const log = await payload.find({ collection: 'push-log', where: { campaign: { equals: id } }, depth: 0 })
    expect(log.docs.map((d) => d.status)).toEqual(['sent', 'sent'])
    expect(log.docs.every((d) => d.kind === 'announcement')).toBe(true)

    // Locked once sent; the claim can't be taken again.
    await expect(payload.update({ collection: 'push-campaigns', id, user: admin, overrideAccess: false, data: { title: 'Changed' } })).rejects.toThrow(/Duplicate/)
    expect(await claimCampaign(payload, id, ['draft', 'scheduled', 'failed'])).toBe(false)
    // Nobody missed it: not sendable again either.
    expect(await claimCampaign(payload, id, ['sent'])).toBe(false)
    expect((await call(sendCampaignHandler, { who: admin, routeParams: { id } })).status).toBe(409)
  }, 30_000)

  it('a sent campaign with failed phones can be sent again, to those only; counters stay whole', async () => {
    // Bob's phone is down (a passing FCM error).
    await call(pushRegisterHandler, { who: bob, body: { token: TOKEN('-bob-flaky') } })
    await payload.delete({ collection: 'push-devices', where: { token: { equals: TOKEN('-bob-') } } })
    try {
      const c = await campaign({ title: 'Hello partial', users: [alice.id, bob.id] })
      const id = String(c.id)
      expect((await call(sendCampaignHandler, { who: admin, routeParams: { id } })).status).toBe(202)
      await waitForCampaignRuns()
      // Alice got it, so it counts as sent; Bob's claim was given back.
      expect(await reload(id)).toMatchObject({ status: 'sent', targetedUsers: 2, devices: 2, sent: 1, failed: 1 })
      expect(await alreadySent(payload, String(bob.id), campaignPushId(id))).toBe(false)
      // Still locked for edits.
      await expect(payload.update({ collection: 'push-campaigns', id, user: admin, overrideAccess: false, data: { title: 'Changed' } })).rejects.toThrow(/Send now/)

      // Bob's phone is back: "Send now" again reaches Bob only.
      await payload.delete({ collection: 'push-devices', where: { token: { equals: TOKEN('-bob-flaky') } } })
      await call(pushRegisterHandler, { who: bob, body: { token: TOKEN('-bob-') } })
      fcm.calls.length = 0
      expect((await call(sendCampaignHandler, { who: admin, routeParams: { id } })).status).toBe(202)
      await waitForCampaignRuns()
      expect(toUser(alice)).toHaveLength(0)
      expect(toUser(bob)).toHaveLength(1)
      // The whole campaign: Bob's newer attempt replaces his failed one, Alice is not lost.
      expect(await reload(id)).toMatchObject({ status: 'sent', targetedUsers: 2, devices: 2, sent: 2, failed: 0, lastError: null })
      // Nothing left to retry.
      expect((await call(sendCampaignHandler, { who: admin, routeParams: { id } })).status).toBe(409)
      const log = await payload.find({ collection: 'push-log', where: { campaign: { equals: id } }, depth: 0, sort: 'createdAt' })
      expect(log.docs.map((d) => d.status)).toEqual(expect.arrayContaining(['sent', 'failed', 'sent']))
      expect(log.docs).toHaveLength(3)
    } finally {
      await payload.delete({ collection: 'push-devices', where: { token: { equals: TOKEN('-bob-flaky') } } })
      await call(pushRegisterHandler, { who: bob, body: { token: TOKEN('-bob-') } })
    }
  }, 30_000)

  it('a failed campaign sent again reaches only those it missed', async () => {
    const c = await campaign({ title: 'Hello retry', users: [alice.id, bob.id] })
    const id = String(c.id)
    // Alice already got it (say, a run that stopped half-way).
    await sendOnce(payload, String(alice.id), campaignPushId(id), { kind: 'announcement', title: 'x', body: 'y', tag: campaignPushId(id), url: '/' }, { campaign: id })
    fcm.calls.length = 0
    await payload.update({ collection: 'push-campaigns', id, data: { status: 'failed' }, context: { campaignSystem: true } })
    expect(await claimCampaign(payload, id, ['failed'])).toBe(true)
    await runCampaign(payload, id)
    expect(toUser(alice)).toHaveLength(0)
    expect(toUser(bob)).toHaveLength(1)
    // Counted for the whole campaign: Alice's earlier copy and Bob's.
    expect(await reload(id)).toMatchObject({ status: 'sent', targetedUsers: 2, devices: 2, sent: 2, failed: 0 })
  }, 30_000)

  it('the scheduler sends scheduled campaigns once they are due, once', async () => {
    const now = new Date()
    const due = await campaign({ title: 'Hello scheduled', status: 'scheduled', scheduledAt: new Date(now.getTime() - 60_000).toISOString(), users: [alice.id] })
    const later = await campaign({ title: 'Hello later', status: 'scheduled', scheduledAt: new Date(now.getTime() + 3_600_000).toISOString(), users: [alice.id] })

    await runPushSchedule(payload, now)
    await waitForCampaignRuns()
    expect(await reload(String(due.id))).toMatchObject({ status: 'sent', sent: 1 })
    expect((await reload(String(later.id))).status).toBe('scheduled')
    expect(toUser(alice).filter((c) => c.data.kind === 'announcement')).toHaveLength(1)

    // Next ticks: nothing again.
    await runPushSchedule(payload, new Date(now.getTime() + 5 * 60_000))
    await waitForCampaignRuns()
    expect(toUser(alice).filter((c) => c.data.kind === 'announcement')).toHaveLength(1)

    // A run that went quiet (process died while sending) is resumed, without repeats;
    // whatever the counters said before, they are read back from the log.
    await payload.update({ collection: 'push-campaigns', id: later.id, data: { status: 'sending', sent: 7, devices: 9 }, context: { campaignSystem: true } })
    await runPushSchedule(payload, new Date(now.getTime() + 60 * 60_000))
    await waitForCampaignRuns()
    expect(await reload(String(later.id))).toMatchObject({ status: 'sent', targetedUsers: 1, devices: 1, sent: 1, failed: 0 })
  }, 30_000)

  it('serves the campaign picture as a signed JPEG, no auth header', async () => {
    const c = await campaign({ title: 'Hello picture', image: mediaId })
    const url = signedImageUrl('campaign', 'campaign', String(c.id))
    expect(new URL(url).pathname).toBe('/api/push/image/campaign.jpg')
    const res = await call(pushImageHandler, { url, routeParams: { file: 'campaign.jpg' } })
    expect(res.status).toBe(200)
    expect(res.type).toBe('image/jpeg')
    const meta = await sharp(Buffer.from(res.body as Uint8Array)).metadata()
    expect(meta).toMatchObject({ format: 'jpeg', width: 1024, height: 512 })

    // Another campaign's id, or the PNG name: refused.
    const forged = new URL(url)
    forged.searchParams.set('k', String(created[0]))
    expect((await call(pushImageHandler, { url: forged.toString(), routeParams: { file: 'campaign.jpg' } })).status).toBe(403)
    expect((await call(pushImageHandler, { url, routeParams: { file: 'campaign.png' } })).status).toBe(404)
    // No picture on the campaign: 404.
    const plain = await campaign({ title: 'Hello plain' })
    const noPic = signedImageUrl('campaign', 'campaign', String(plain.id))
    expect((await call(pushImageHandler, { url: noPic, routeParams: { file: 'campaign.jpg' } })).status).toBe(404)
  }, 30_000)

  it('draws a picture once for requests arriving together', async () => {
    const png = await sharp({ create: { width: 1200, height: 600, channels: 3, background: { r: 10, g: 200, b: 90 } } })
      .png()
      .toBuffer()
    const media = await payload.create({
      collection: 'media',
      user: admin,
      data: { alt: 'campaign test 2' } as any,
      file: { data: png, mimetype: 'image/png', name: `campaign-test2-${stamp}.png`, size: png.length },
    })
    try {
      const c = await campaign({ title: 'Hello together', image: String(media.id) })
      const [a, b, d] = await Promise.all([1, 2, 3].map(() => campaignPicture(payload, String(c.id))))
      expect(a).toBeInstanceOf(Buffer)
      // One drawing shared, not three decodes.
      expect(b).toBe(a)
      expect(d).toBe(a)
      expect(await campaignPicture(payload, String(c.id))).toBe(a)
    } finally {
      await payload.delete({ collection: 'media', id: media.id })
    }
  }, 30_000)
})
