// @vitest-environment node
import { getPayload, Payload } from 'payload'
import config from '@/payload.config'
import { describe, it, beforeAll, afterAll, beforeEach, expect, vi } from 'vitest'
import type { User } from '@/payload-types'

// No Google: firebase-admin is replaced by a recorder. A token containing "dead" is
// reported as unregistered, like FCM does for an uninstalled app; "mismatch" as one of
// another Firebase project, "toobig" as a refused message, "flaky" as a passing outage.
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
      const fail = (code: string) => ({ success: false, error: { code, message: code } })
      const responses = m.tokens.map((t) =>
        t.includes('dead')
          ? fail('messaging/registration-token-not-registered')
          : t.includes('mismatch')
            ? fail('messaging/mismatched-credential')
            : t.includes('toobig')
              ? fail('messaging/payload-size-limit-exceeded')
              : t.includes('flaky')
                ? fail('messaging/server-unavailable')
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
vi.mock('@/utilities/ai/service', async (orig) => ({
  ...(await orig<typeof import('@/utilities/ai/service')>()),
  processStructuredText: async () => {
    throw new Error('No API key configured for the selected AI provider')
  },
}))

const FAKE_KEY = JSON.stringify({ type: 'service_account', project_id: 'test', client_email: 'x@test', private_key: 'k' })
const savedEnv = { inline: process.env.FIREBASE_SERVICE_ACCOUNT, file: process.env.FIREBASE_SERVICE_ACCOUNT_FILE }
process.env.FIREBASE_SERVICE_ACCOUNT = FAKE_KEY
delete process.env.FIREBASE_SERVICE_ACCOUNT_FILE

const { sendPush, resetPushClient, pushData, hasPushDevice } = await import('@/utilities/push/send')
const { sendOnce, alreadySent, cleanupPushLog, maybeCleanupPushLog, resetPushLogCleanup, PUSH_LOG_HISTORY_DAYS, PUSH_LOG_CLAIM_DAYS } =
  await import('@/utilities/push/log')
const { sql } = await import('@payloadcms/db-postgres')
const { splitTransaction } = await import('@/utilities/sms/split')
const { signedImageUrl, verifyImageSignature, IMAGE_TTL_S } = await import('@/utilities/push/sign')
const { runPushSchedule } = await import('@/utilities/push/schedule')
const { flushPushTriggers, markBalanceAlertsSeen, isFromApp, balancePushId } = await import('@/utilities/push/triggers')
const { pushRegisterHandler, pushUnregisterHandler, pushImageHandler } = await import('@/endpoints/push')
const { confirmCapturedSms } = await import('@/utilities/sms/confirm')

const TOKEN = (s: string) => `tok-${s}-${'x'.repeat(40)}`

describe('Server push', () => {
  let payload: Payload
  let user: User
  let other: User
  let bank: string
  let expenseCat: string
  let incomeCat: string
  const stamp = Date.now()
  let n = 0

  const call = async (handler: (req: any) => Response | Promise<Response>, body?: unknown, who: User | null = user, url?: string, routeParams?: Record<string, string>) => {
    const res = await handler({ user: who, payload, json: async () => body, url, routeParams })
    const type = res.headers.get('content-type') ?? ''
    return { status: res.status, type, body: type.includes('json') ? await res.json() : new Uint8Array(await res.arrayBuffer()) }
  }
  const callsFor = (u: User) => {
    const tokens = new Set<string>()
    return async () => {
      const devices = await payload.find({ collection: 'push-devices', where: { user: { equals: u.id } }, depth: 0, pagination: false })
      devices.docs.forEach((d) => tokens.add(d.token))
      return fcm.calls.filter((c) => c.tokens.some((t) => tokens.has(t)))
    }
  }
  const pendingSms = async (amount: string, merchant: string, at: string, extra: Record<string, unknown> = {}) =>
    payload.create({
      collection: 'captured-sms',
      data: {
        user: user.id,
        sender: 'AD-FEDBNK-S',
        body: `test ${stamp} ${++n}`,
        receivedAt: at,
        hash: `push-${stamp}-${n}`,
        status: 'pending',
        parsed: { provider: 'federal', kind: 'debit', type: 'expense', amount, occurredAt: at, merchant, ref: null, accountHints: [], balance: null },
        suggestion: { title: merchant, type: 'expense', category: expenseCat, tags: [], person: null, toAccount: null, from: 'sms' },
        account: bank,
        ...extra,
      } as any,
    })

  beforeAll(async () => {
    payload = await getPayload({ config: await config })
    resetPushClient()
    user = (await payload.create({
      collection: 'users',
      data: { email: `push-${stamp}@example.com`, password: 'x-Test-12345', name: 'Push' } as any,
    })) as User
    other = (await payload.create({
      collection: 'users',
      data: { email: `push-other-${stamp}@example.com`, password: 'x-Test-12345', name: 'Other' } as any,
    })) as User
    await payload.update({
      collection: 'user-settings',
      where: { user: { equals: user.id } },
      data: { timezone: 'Asia/Calcutta', currency: 'INR', smsAutoConfirm: false } as any,
    })
    bank = String((await payload.create({ collection: 'accounts', user, overrideAccess: false, data: { name: 'Push Bank' } as any })).id)
    const cat = async (type: string) =>
      String(
        (
          await payload.find({
            collection: 'categories',
            where: { and: [{ type: { equals: type } }, { parent: { exists: true } }, { isActive: { equals: true } }] },
            limit: 1,
            depth: 0,
          })
        ).docs[0].id,
      )
    expenseCat = await cat('expense')
    incomeCat = await cat('income')
  })

  afterAll(async () => {
    await flushPushTriggers()
    for (const u of [user, other]) {
      if (!u) continue
      const where = { user: { equals: u.id } }
      await payload.delete({ collection: 'push-devices', where })
      await payload.delete({ collection: 'push-log', where })
      await payload.delete({ collection: 'captured-sms', where })
      await payload.delete({ collection: 'transactions', where, trash: true } as any)
      await payload.delete({ collection: 'reminders', where })
      await payload.delete({ collection: 'accounts', where })
      await payload.delete({ collection: 'user-settings', where })
      await payload.delete({ collection: 'users', id: u.id })
    }
    process.env.FIREBASE_SERVICE_ACCOUNT = savedEnv.inline
    if (savedEnv.inline === undefined) delete process.env.FIREBASE_SERVICE_ACCOUNT
    if (savedEnv.file !== undefined) process.env.FIREBASE_SERVICE_ACCOUNT_FILE = savedEnv.file
    resetPushClient()
  })

  beforeEach(() => {
    fcm.calls.length = 0
  })

  it('registers, moves and unregisters a token', async () => {
    expect((await call(pushRegisterHandler, { token: TOKEN('a') }, null)).status).toBe(401)
    expect((await call(pushRegisterHandler, { token: 'short' })).status).toBe(400)

    const first = await call(pushRegisterHandler, { token: TOKEN('a'), appVersion: '1.2.3' })
    expect(first.status).toBe(200)
    // Again: still one row, just refreshed.
    await call(pushRegisterHandler, { token: TOKEN('a') })
    let rows = await payload.find({ collection: 'push-devices', where: { token: { equals: TOKEN('a') } }, depth: 0 })
    expect(rows.docs).toHaveLength(1)
    expect(rows.docs[0].appVersion).toBe('1.2.3')
    expect(rows.docs[0].lastSeenAt).toBeTruthy()

    // Another user signs in on the same phone: the token moves.
    await call(pushRegisterHandler, { token: TOKEN('a') }, other)
    rows = await payload.find({ collection: 'push-devices', where: { token: { equals: TOKEN('a') } }, depth: 0 })
    expect(rows.docs).toHaveLength(1)
    expect(String(rows.docs[0].user)).toBe(String(other.id))

    // Only the owner can remove it.
    const notMine = await call(pushUnregisterHandler, { token: TOKEN('a') }, user)
    expect(notMine.body.removed).toBe(0)
    const mine = await call(pushUnregisterHandler, { token: TOKEN('a') }, other)
    expect(mine.body.removed).toBe(1)

    // Nobody reads another user's devices.
    await call(pushRegisterHandler, { token: TOKEN('main') })
    const seen = await payload.find({ collection: 'push-devices', user: other, overrideAccess: false, depth: 0 })
    expect(seen.docs).toHaveLength(0)
  })

  it('is a no-op without credentials', async () => {
    process.env.FIREBASE_SERVICE_ACCOUNT = ''
    resetPushClient()
    try {
      const res = await sendPush(payload, String(user.id), { kind: 'bills', title: 't', body: 'b', tag: 'x', url: '/' })
      expect(res).toEqual({ sent: 0, failed: 0, removed: 0, permanent: 0, devices: 0, errorCodes: ['no-credentials'], skipped: 'no-credentials' })
      expect(fcm.calls).toHaveLength(0)
    } finally {
      process.env.FIREBASE_SERVICE_ACCOUNT = FAKE_KEY
      resetPushClient()
    }
  })

  it('sends data-only, high priority, and drops tokens FCM says are gone', async () => {
    await call(pushRegisterHandler, { token: TOKEN('dead') })
    const res = await sendPush(payload, String(user.id), {
      kind: 'transaction',
      title: 'Tea -₹20',
      body: 'Added',
      tag: 'tx-1',
      url: '/transactions/1',
      extra: { card: '{"a":1}' },
    })
    expect(res).toMatchObject({ sent: 1, failed: 1, removed: 1 })
    const [msg] = fcm.calls
    expect(msg.android).toMatchObject({ priority: 'high', ttl: 3_600_000 })
    expect(msg.data).toEqual({
      kind: 'transaction',
      title: 'Tea -₹20',
      body: 'Added',
      tag: 'tx-1',
      url: '/transactions/1',
      card: '{"a":1}',
      // The push-log row of this attempt, sent back when the notification is tapped.
      logId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    })
    expect(Object.values(msg.data).every((v) => typeof v === 'string')).toBe(true)
    const left = await payload.find({ collection: 'push-devices', where: { user: { equals: user.id } }, depth: 0 })
    expect(left.docs.map((d) => d.token)).toEqual([TOKEN('main')])
    expect(pushData({ kind: 'digest', title: 't', body: 'b', tag: 'g', url: '/sms', image: 'https://x/y.png' }).image).toBe('https://x/y.png')
  })

  it('signs picture URLs and refuses tampered or expired ones', async () => {
    const url = new URL(signedImageUrl('balance', String(user.id), bank))
    expect(url.pathname).toBe('/api/push/image/balance.png')
    const q = Object.fromEntries(url.searchParams)
    expect(verifyImageSignature('balance', q.u, q.k, q.exp, q.sig)).toEqual({ ok: true })
    expect(verifyImageSignature('weekly', q.u, q.k, q.exp, q.sig)).toEqual({ ok: false, reason: 'bad-signature' })
    expect(verifyImageSignature('balance', String(other.id), q.k, q.exp, q.sig)).toEqual({ ok: false, reason: 'bad-signature' })
    expect(verifyImageSignature('balance', q.u, q.k, String(Number(q.exp) + 1), q.sig)).toEqual({ ok: false, reason: 'bad-signature' })
    const later = Date.now() + (IMAGE_TTL_S + 60) * 1000
    expect(verifyImageSignature('balance', q.u, q.k, q.exp, q.sig, later)).toEqual({ ok: false, reason: 'expired' })

    const forged = new URL(url)
    forged.searchParams.set('u', String(other.id))
    expect((await call(pushImageHandler, undefined, null, forged.toString(), { file: 'balance.png' })).status).toBe(403)
    const old = new URL(signedImageUrl('balance', String(user.id), bank, Date.now() - (IMAGE_TTL_S + 60) * 1000))
    expect((await call(pushImageHandler, undefined, null, old.toString(), { file: 'balance.png' })).status).toBe(410)
    expect((await call(pushImageHandler, undefined, null, url.toString(), { file: 'nope.png' })).status).toBe(404)
  })

  it('draws a PNG for a valid link, with no auth header', async () => {
    await payload.create({
      collection: 'reminders',
      user,
      overrideAccess: false,
      data: { title: 'Rent', amount: '15000', type: 'expense', nextDueDate: '2026-12-28T05:00:00.000Z' } as any,
    })
    const url = signedImageUrl('bills', String(user.id), '2026-12-28')
    const res = await call(pushImageHandler, undefined, null, url, { file: 'bills.png' })
    expect(res.status).toBe(200)
    expect(res.type).toContain('image/png')
    const png = res.body as Uint8Array
    expect([...png.slice(1, 4)].map((c) => String.fromCharCode(c)).join('')).toBe('PNG')
  }, 30_000)

  it('sends each scheduled push once, inside its window only', async () => {
    const send = callsFor(user)
    // 2026-12-27 is a Sunday. Kolkata is UTC+5:30.
    const at = (utc: string) => new Date(`2026-12-27T${utc}:00Z`)
    await pendingSms('120.00', 'TEA STALL', '2026-12-27T08:00:00.000Z')
    await payload.create({
      collection: 'transactions',
      user,
      overrideAccess: false,
      context: { skipPush: true },
      data: { title: 'Groceries', amount: '800', date: '2026-12-25T06:00:00.000Z', type: 'expense', category: expenseCat, account: bank } as any,
    })

    // 15:00 IST: nothing is due.
    const quiet = await runPushSchedule(payload, at('09:30'))
    expect(quiet.filter((r) => r.userId === String(user.id))).toEqual([])

    // 09:30 IST: the Rent reminder due tomorrow.
    const morning = await runPushSchedule(payload, at('04:00'))
    expect(morning.filter((r) => r.userId === String(user.id)).map((r) => r.id)).toEqual(['bills-2026-12-28'])
    let msgs = await send()
    expect(msgs.at(-1)!.data).toMatchObject({ kind: 'bills', tag: 'bills-2026-12-28', url: '/', title: 'Due tomorrow: Rent' })
    expect(msgs.at(-1)!.data.body).toContain('Rent ₹15,000')
    expect(msgs.at(-1)!.data.image).toContain('/api/push/image/bills.png?')

    // 20:30 IST Sunday: the weekly summary.
    const evening = await runPushSchedule(payload, at('15:00'))
    expect(evening.filter((r) => r.userId === String(user.id)).map((r) => r.id)).toEqual(['weekly-2026-W52'])
    msgs = await send()
    expect(msgs.at(-1)!.data).toMatchObject({ kind: 'weekly', tag: 'weekly-2026-W52' })
    expect(msgs.at(-1)!.data.title).toContain('₹800')

    // 21:15 IST: the digest of SMS waiting for review.
    const night = await runPushSchedule(payload, at('15:45'))
    expect(night.filter((r) => r.userId === String(user.id)).map((r) => r.id)).toEqual(['digest-2026-12-27'])
    msgs = await send()
    const digest = msgs.at(-1)!.data
    expect(digest).toMatchObject({ kind: 'digest', tag: 'digest-2026-12-27', url: '/sms', pending: '1', total: '120.00', currency: 'INR' })
    expect(JSON.parse(digest.digest).items[0].title).toBe('TEA STALL')

    // Every tick after that is quiet.
    const count = fcm.calls.length
    for (const t of ['04:05', '15:05', '15:50', '16:30']) {
      const again = await runPushSchedule(payload, at(t))
      expect(again.filter((r) => r.userId === String(user.id))).toEqual([])
    }
    expect(fcm.calls.length).toBe(count)
  }, 30_000)

  it('pushes a transaction added elsewhere, not one from the phone', async () => {
    const send = callsFor(user)
    const base = { amount: '250', date: '2026-12-26T06:00:00.000Z', type: 'expense', category: expenseCat, account: bank }

    // From the web / MCP / admin: no header, no flag.
    const web = await payload.create({ collection: 'transactions', user, overrideAccess: false, data: { ...base, title: 'Lunch' } as any })
    // From the app: the header the phone sends.
    await payload.create({
      collection: 'transactions',
      user,
      overrideAccess: false,
      req: { headers: new Headers({ 'x-pika-client': 'app' }) } as any,
      data: { ...base, title: 'From phone' } as any,
    })
    // From the SMS pipeline: confirm on the phone.
    const sms = await pendingSms('99.00', 'CAFE', '2026-12-26T07:00:00.000Z')
    await confirmCapturedSms(payload, user, String(sms.id), {}, { fromApp: true })
    // Bulk import: left out.
    await payload.create({ collection: 'transactions', user, overrideAccess: false, data: { ...base, title: 'Imported', source: 'import' } as any })
    await flushPushTriggers()

    const tx = (await send()).filter((c) => c.data.kind === 'transaction')
    expect(tx.map((c) => c.data.title)).toEqual(['Lunch -₹250'])
    const [msg] = tx
    expect(msg.data).toMatchObject({ tag: `tx-${web.id}`, url: `/transactions/${web.id}`, transaction: String(web.id) })
    const card = JSON.parse(msg.data.card)
    expect(card).toMatchObject({ amount: '250.00', type: 'expense', title: 'Lunch', account: { id: bank, name: 'Push Bank' } })
    expect(card.category.id).toBe(expenseCat)
    expect(card).not.toHaveProperty('complete')

    // Switched off in settings: nothing.
    await payload.update({ collection: 'user-settings', where: { user: { equals: user.id } }, data: { pushNotifications: { transactions: false } } as any })
    fcm.calls.length = 0
    await payload.create({ collection: 'transactions', user, overrideAccess: false, data: { ...base, title: 'Muted' } as any })
    await flushPushTriggers()
    expect((await send()).filter((c) => c.data.kind === 'transaction')).toEqual([])
    await payload.update({ collection: 'user-settings', where: { user: { equals: user.id } }, data: { pushNotifications: { transactions: true } } as any })

    expect(isFromApp({ headers: new Headers({ 'x-pika-client': 'APP' }) } as any, {})).toBe(true)
    expect(isFromApp({ headers: new Headers() } as any, { fromApp: true })).toBe(true)
    expect(isFromApp({ headers: new Headers() } as any, {})).toBe(false)
  }, 30_000)

  it('pushes a new balance mismatch once, unless the phone already showed it', async () => {
    const send = callsFor(user)
    const acct = String((await payload.create({ collection: 'accounts', user, overrideAccess: false, data: { name: 'Checked Bank' } as any })).id)
    // Bank said 1000 after the salary; Pika agrees.
    await payload.create({
      collection: 'transactions',
      user,
      overrideAccess: false,
      context: { skipPush: true },
      data: { title: 'Salary', amount: '1000', date: '2026-12-01T04:00:00.000Z', type: 'income', category: incomeCat, account: acct } as any,
    })
    await pendingSms('0.00', 'BAL', '2026-12-10T04:00:00.000Z', {
      status: 'dismissed',
      account: acct,
      parsed: { provider: 'federal', kind: 'debit', type: 'expense', amount: '0.00', occurredAt: '2026-12-10T04:00:00.000Z', merchant: null, ref: null, accountHints: [], balance: '1000.00' },
    })

    // Someone adds an expense on the web dated before that SMS: now Pika is 200 below the bank.
    fcm.calls.length = 0
    await payload.create({
      collection: 'transactions',
      user,
      overrideAccess: false,
      data: { title: 'Typo', amount: '200', date: '2026-12-05T04:00:00.000Z', type: 'expense', category: expenseCat, account: acct } as any,
    })
    await flushPushTriggers()
    let balance = (await send()).filter((c) => c.data.kind === 'balance')
    expect(balance).toHaveLength(1)
    expect(balance[0].data).toMatchObject({
      tag: `balance-${acct}`,
      url: '/settings/accounts',
      title: 'Checked Bank: ₹200 missing in Pika',
      body: 'An income is missing or an expense is extra. Tap to find it.',
    })
    // Never the account's balance, the bank's or Pika's.
    for (const v of Object.values(balance[0].data)) expect(v).not.toMatch(/1,000|800/)

    // Another edit, same mismatch: no second push.
    const typo = await payload.find({ collection: 'transactions', where: { title: { equals: 'Typo' }, user: { equals: user.id } }, depth: 0 })
    await payload.update({ collection: 'transactions', id: typo.docs[0].id, user, overrideAccess: false, data: { amount: '300' } as any })
    await flushPushTriggers()
    balance = (await send()).filter((c) => c.data.kind === 'balance')
    expect(balance).toHaveLength(1)

    // Fixed. A later bank SMS (still 1000) arrives; then a change breaks only that one,
    // and the phone's own ingest already showed it: no push.
    await payload.delete({ collection: 'transactions', id: typo.docs[0].id, user, overrideAccess: false, trash: true } as any)
    await flushPushTriggers()
    await pendingSms('0.00', 'BAL', '2026-12-20T04:00:00.000Z', {
      status: 'dismissed',
      account: acct,
      parsed: { provider: 'federal', kind: 'debit', type: 'expense', amount: '0.00', occurredAt: '2026-12-20T04:00:00.000Z', merchant: null, ref: null, accountHints: [], balance: '1000.00' },
    })
    await markBalanceAlertsSeen(payload, String(user.id), [{ account: { id: acct }, firstOffAt: '2026-12-20T04:00:00.000Z', asOf: '2026-12-20T04:00:00.000Z' }])
    expect(balancePushId(acct, '2026-12-20T04:00:00.000Z')).toBe(`balance-${acct}-2026-12-20T04:00:00.000Z`)
    fcm.calls.length = 0
    await payload.create({
      collection: 'transactions',
      user,
      overrideAccess: false,
      data: { title: 'Typo again', amount: '50', date: '2026-12-15T04:00:00.000Z', type: 'expense', category: expenseCat, account: acct } as any,
    })
    await flushPushTriggers()
    expect((await send()).filter((c) => c.data.kind === 'balance')).toEqual([])
  }, 30_000)
  it('does not push the parts of a split made on the phone; does for one made elsewhere', async () => {
    const send = callsFor(user)
    const base = { date: '2026-12-26T06:00:00.000Z', type: 'expense', category: expenseCat, account: bank }
    const make = async (title: string) =>
      payload.create({ collection: 'transactions', user, overrideAccess: false, context: { skipPush: true }, data: { ...base, title, amount: '300' } as any })
    const parts = (t: string) => [
      { title: `${t} A`, amount: '100', category: expenseCat },
      { title: `${t} B`, amount: '200', category: expenseCat },
    ]

    // The GraphQL resolver passes its request: the phone's header reaches the hook.
    const phone = await make('Phone bill')
    const appReq = { headers: new Headers({ 'x-pika-client': 'app' }), user, payload } as any
    const fromPhone = await splitTransaction(payload, user, String(phone.id), parts('Phone') as any, appReq)
    expect(fromPhone.transactions).toHaveLength(2)
    await flushPushTriggers()
    expect((await send()).filter((c) => c.data.kind === 'transaction')).toEqual([])

    // MCP / web: no request header, the new part is news to the phone.
    const web = await make('Web bill')
    await splitTransaction(payload, user, String(web.id), parts('Web') as any)
    await flushPushTriggers()
    expect((await send()).filter((c) => c.data.kind === 'transaction').map((c) => c.data.title)).toEqual(['Web B -₹200'])
  }, 30_000)

  /** An account the bank last said holds 1000 (on 2026-12-10), and Pika agrees. */
  const checkedAccount = async (name: string) => {
    const acct = String((await payload.create({ collection: 'accounts', user, overrideAccess: false, data: { name } as any })).id)
    await payload.create({
      collection: 'transactions',
      user,
      overrideAccess: false,
      context: { skipPush: true },
      data: { title: 'Salary', amount: '1000', date: '2026-12-01T04:00:00.000Z', type: 'income', category: incomeCat, account: acct } as any,
    })
    await pendingSms('0.00', 'BAL', '2026-12-10T04:00:00.000Z', {
      status: 'dismissed',
      account: acct,
      parsed: { provider: 'federal', kind: 'debit', type: 'expense', amount: '0.00', occurredAt: '2026-12-10T04:00:00.000Z', merchant: null, ref: null, accountHints: [], balance: '1000.00' },
    })
    return acct
  }

  it('checks the balance after an MCP confirm, not after one from the phone', async () => {
    const send = callsFor(user)
    const acct = await checkedAccount('Confirm Bank')
    const sms = (amount: string, at: string) => pendingSms(amount, 'SHOP', at, { account: acct })

    // The phone confirms an SMS dated before the bank's balance: off, but the phone shows that itself.
    fcm.calls.length = 0
    await confirmCapturedSms(payload, user, String((await sms('100.00', '2026-12-05T04:00:00.000Z')).id), {}, { fromApp: true })
    await flushPushTriggers()
    expect((await send()).filter((c) => c.data.kind === 'balance')).toEqual([])

    // The same through MCP: nobody showed it yet.
    await confirmCapturedSms(payload, user, String((await sms('50.00', '2026-12-06T04:00:00.000Z')).id))
    await flushPushTriggers()
    const balance = (await send()).filter((c) => c.data.kind === 'balance')
    expect(balance).toHaveLength(1)
    expect(balance[0].data.title).toBe('Confirm Bank: ₹150 missing in Pika')
  }, 30_000)

  it('pushes a mismatch again after it was fixed, even from the same bank SMS', async () => {
    const send = callsFor(user)
    const acct = await checkedAccount('Again Bank')
    const expense = (title: string, amount: string) =>
      payload.create({
        collection: 'transactions',
        user,
        overrideAccess: false,
        data: { title, amount, date: '2026-12-05T04:00:00.000Z', type: 'expense', category: expenseCat, account: acct } as any,
      })

    fcm.calls.length = 0
    const typo = await expense('Typo', '200')
    await flushPushTriggers()
    expect((await send()).filter((c) => c.data.kind === 'balance')).toHaveLength(1)

    // Fixed on the web: the check finds it matched and forgets the sent one.
    await payload.delete({ collection: 'transactions', id: typo.id, user, overrideAccess: false, trash: true } as any)
    await flushPushTriggers()
    expect((await send()).filter((c) => c.data.kind === 'balance')).toHaveLength(1)
    const logged = await payload.find({ collection: 'push-log', where: { key: { contains: `balance-${acct}-` } }, depth: 0 })
    expect(logged.docs).toEqual([])

    // Broken again from the same checkpoint: a new mismatch, pushed.
    await expense('Typo 2', '70')
    await flushPushTriggers()
    const balance = (await send()).filter((c) => c.data.kind === 'balance')
    expect(balance).toHaveLength(2)
    expect(balance[1].data.title).toBe('Again Bank: ₹70 missing in Pika')
  }, 30_000)

  it('keeps the claim on errors a retry would repeat, gives it back on passing ones', async () => {
    const uid = String(other.id)
    await payload.delete({ collection: 'push-devices', where: { user: { equals: other.id } } })
    const msg = (tag: string) => ({ kind: 'bills' as const, title: 't', body: 'b', tag, url: '/' })
    const only = async (token: string) => {
      await payload.delete({ collection: 'push-devices', where: { user: { equals: other.id } } })
      expect((await call(pushRegisterHandler, { token }, other)).status).toBe(200)
    }

    // Passing outage: given back, the next tick retries.
    await only(TOKEN('flaky'))
    expect(await sendOnce(payload, uid, 'perm-flaky', msg('perm-flaky'))).toMatchObject({ sent: 0, failed: 1, permanent: 0 })
    expect(await alreadySent(payload, uid, 'perm-flaky')).toBe(false)

    // Refused message: kept, so it is not retried every 5 minutes all window long.
    await only(TOKEN('toobig'))
    expect(await sendOnce(payload, uid, 'perm-big', msg('perm-big'))).toMatchObject({ sent: 0, failed: 1, permanent: 1, removed: 0 })
    expect(await alreadySent(payload, uid, 'perm-big')).toBe(true)

    // A token of the old Firebase project: kept, and the token dropped.
    await only(TOKEN('mismatch'))
    expect(await sendOnce(payload, uid, 'perm-mismatch', msg('perm-mismatch'))).toMatchObject({ sent: 0, failed: 1, permanent: 1, removed: 1 })
    expect(await alreadySent(payload, uid, 'perm-mismatch')).toBe(true)
    const left = await payload.find({ collection: 'push-devices', where: { user: { equals: other.id } }, depth: 0 })
    expect(left.docs).toEqual([])
  }, 30_000)

  it('does nothing for a user without a phone, and keeps nothing claimed', async () => {
    const uid = String(other.id)
    await payload.delete({ collection: 'push-devices', where: { user: { equals: other.id } } })
    expect(await hasPushDevice(payload, uid)).toBe(false)

    // Nobody to send to: the claim is given back, so it goes out once a phone registers.
    const res = await sendOnce(payload, uid, 'nodev-1', { kind: 'bills', title: 't', body: 'b', tag: 'nodev-1', url: '/' })
    expect(res).toMatchObject({ sent: 0, skipped: 'no-devices' })
    expect(await alreadySent(payload, uid, 'nodev-1')).toBe(false)

    // A web write for them: no push, nothing logged.
    const acct = String((await payload.create({ collection: 'accounts', user: other, overrideAccess: false, data: { name: 'Other Bank' } as any })).id)
    const cat = await payload.find({ collection: 'categories', where: { and: [{ type: { equals: 'expense' } }, { parent: { exists: true } }] }, limit: 1, depth: 0 })
    fcm.calls.length = 0
    await payload.create({
      collection: 'transactions',
      user: other,
      overrideAccess: false,
      data: { title: 'Lonely', amount: '10', date: '2026-12-26T06:00:00.000Z', type: 'expense', category: cat.docs[0].id, account: acct } as any,
    })
    await flushPushTriggers()
    expect(fcm.calls).toEqual([])
    const log = await payload.find({ collection: 'push-log', where: { user: { equals: other.id } }, depth: 0 })
    expect(log.docs.map((d) => d.key)).not.toContain(expect.stringContaining('tx-'))

    // Registering is seen at once (the cached "no phone" is forgotten).
    await call(pushRegisterHandler, { token: TOKEN('other-phone') }, other)
    expect(await hasPushDevice(payload, uid)).toBe(true)
  }, 30_000)

  it('deletes old history once a day, keeps send-once claims for longer', async () => {
    const DAY = 24 * 60 * 60_000
    const now = new Date()
    const row = async (name: string, key: string | null, ageDays: number) => {
      const r = await payload.create({
        collection: 'push-log',
        data: { user: other.id, kind: 'bills', tag: `clean-${name}-${stamp}`, status: 'sent', ...(key ? { key: `${other.id}:clean-${name}-${stamp}` } : {}) } as any,
        depth: 0,
      })
      const at = new Date(now.getTime() - ageDays * DAY).toISOString()
      await (payload.db as any).drizzle.execute(sql`UPDATE "push_log" SET "created_at" = ${at} WHERE "id" = ${r.id}`)
      return String(r.id)
    }
    const left = async (ids: string[]) =>
      (await payload.find({ collection: 'push-log', where: { id: { in: ids } }, depth: 0, pagination: false })).docs.map((d) => String(d.id))

    const historyOld = await row('h-old', null, PUSH_LOG_HISTORY_DAYS + 1)
    const historyNew = await row('h-new', null, PUSH_LOG_HISTORY_DAYS - 1)
    const claimMid = await row('c-mid', 'k', PUSH_LOG_HISTORY_DAYS + 1)
    const claimOld = await row('c-old', 'k', PUSH_LOG_CLAIM_DAYS + 1)

    // The scheduler's pass cleans (first time), then not again within a day.
    resetPushLogCleanup()
    expect(await maybeCleanupPushLog(payload, now)).toBeGreaterThanOrEqual(2)
    expect(new Set(await left([historyOld, historyNew, claimMid, claimOld]))).toEqual(new Set([historyNew, claimMid]))
    expect(await alreadySent(payload, String(other.id), `clean-c-mid-${stamp}`)).toBe(true)

    const again = await row('h-again', null, PUSH_LOG_HISTORY_DAYS + 5)
    expect(await maybeCleanupPushLog(payload, new Date(now.getTime() + 60 * 60_000))).toBeNull()
    expect(await left([again])).toEqual([again])
    expect(await maybeCleanupPushLog(payload, new Date(now.getTime() + DAY + 60_000))).toBeGreaterThanOrEqual(1)
    expect(await left([again])).toEqual([])

    // Batches: more rows than one DELETE takes.
    const many = await Promise.all(Array.from({ length: 30 }, (_, i) => row(`b${i}`, null, PUSH_LOG_HISTORY_DAYS + 2)))
    expect(await cleanupPushLog(payload, now, 7)).toBeGreaterThanOrEqual(30)
    expect(await left(many)).toEqual([])
    await payload.delete({ collection: 'push-log', where: { id: { in: [historyNew, claimMid] } } })
    resetPushLogCleanup()
  }, 30_000)
})
