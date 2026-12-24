// @vitest-environment node
import { getPayload, Payload } from 'payload'
import config from '@/payload.config'
import { describe, it, beforeAll, afterAll, expect, vi } from 'vitest'
import type { User } from '@/payload-types'
import { isMultiPurpose, mentionsPayee, mostFrequentCategory, payeeNameWord, purposePicks, withNamed, type PastUse } from '@/utilities/sms/picks'
import { balanceAlerts, median, unusualAmount } from '@/utilities/sms/alerts'

// No cloud AI in tests: new merchants fall back as with no API key.
vi.mock('@/utilities/ai/service', async (orig) => ({
  ...(await orig<typeof import('@/utilities/ai/service')>()),
  processStructuredText: async () => {
    throw new Error('No API key configured for the selected AI provider')
  },
}))

const { ingestSms, ingestSmsBatch } = await import('@/utilities/sms/ingest')
const { confirmCapturedSms } = await import('@/utilities/sms/confirm')
const { loadNamedHistory } = await import('@/utilities/sms/picks')
const { smsDigestHandler, smsConfirmCompleteHandler, smsIngestHandler } = await import('@/endpoints/sms')

const F = 'AD-FEDBNK-S'
const debit = (amt: string, acct: string, to: string, ref: string, when: string, bal = '1000.00') =>
  `Debited Rs ${amt} from a/c ${acct} on ${when} via UPI to ${to}. Ref ${ref}.Bal Rs ${bal}. Not you?Call 18004251199 -Federal Bank`

const DAY = 24 * 3600_000
const use = (title: string, category: string | null, date: string, extra: Partial<PastUse> = {}): PastUse => ({
  txId: `${title}-${date}`,
  title,
  category,
  person: null,
  date,
  ...extra,
})

describe('SMS alerts and picks (pure)', () => {
  it('flags an amount over 3x the merchant median and at least 300 more', () => {
    expect(median([3, 1, 2])).toBe(2)
    expect(median([1, 2, 3, 10])).toBe(2.5)
    expect(unusualAmount(900, [100, 110, 90, 100])).toEqual({ usual: '100' })
    // 3x but only 250 more: not worth a warning.
    expect(unusualAmount(350, [100, 100, 100, 100])).toBeNull()
    // Fewer than four past payments: no usual amount yet.
    expect(unusualAmount(900, [100, 100, 100])).toBeNull()
    expect(unusualAmount(250, [100, 100, 100, 100])).toBeNull()
    expect(unusualAmount(2000, [100.4, 100.4, 101, 99])).toEqual({ usual: '100' })
  })

  it('reads the payee name as typed by hand, as a whole word', () => {
    expect(payeeNameWord('FAISAL -')).toBe('faisal')
    expect(payeeNameWord('anshid98mm@okaxis')).toBe('anshid')
    expect(payeeNameWord('AB C')).toBeNull()
    expect(payeeNameWord(null)).toBeNull()
    expect(mentionsPayee('ash', 'Cash withdrawal')).toBe(false)
    expect(mentionsPayee('ash', 'Lent to Ash')).toBe(true)
    expect(mentionsPayee('faisal', 'Return', 'paid FAISAL back')).toBe(true)
  })

  it('weighs the last 90 days double in purpose picks', () => {
    const at = new Date('2026-12-20T00:00:00Z')
    const day = (n: number) => new Date(at.getTime() - n * DAY).toISOString()
    // Newest first: Kuri once recently, Rent twice long ago.
    const history = [use('Kuri', 'c-kuri', day(10)), use('Rent', 'c-rent', day(200)), use('Rent', 'c-rent', day(230))]
    expect(purposePicks(history).map((p) => p.title)).toEqual(['Rent', 'Kuri'])
    expect(purposePicks(history, at).map((p) => p.title)).toEqual(['Kuri', 'Rent'])
  })

  it('lets uses found by name fill chips without outranking real ones or deciding the rest', () => {
    const at = new Date('2026-12-20T00:00:00Z')
    const history = [use('Lent to Faisal', 'c-lent', '2026-06-01T00:00:00Z')]
    const named = [
      use('Home doors (FAISAL)', 'c-home', '2026-12-10T00:00:00Z', { byName: true, txId: 'n1' }),
      use('Lent to Faisal', 'c-lent', '2026-06-01T00:00:00Z', { byName: true, txId: history[0].txId }),
    ]
    const pool = withNamed(history, named)
    expect(pool.map((h) => h.txId)).toEqual(['n1', history[0].txId])
    expect(purposePicks(pool, at).map((p) => p.title)).toEqual(['Lent to Faisal', 'Home doors (FAISAL)'])
    expect(mostFrequentCategory(pool)).toBe('c-lent')
    // Named uses alone never make a payee multi-purpose.
    const many = [use('A', 'x', '3', { byName: true }), use('B', 'y', '2', { byName: true }), use('C', 'z', '1', { byName: true })]
    expect(isMultiPurpose(many, false)).toBe(false)
  })

  it('returns no balance alerts when the check fails', async () => {
    const broken = {
      find: async () => {
        throw new Error('db down')
      },
      logger: { warn: vi.fn() },
    } as unknown as Payload
    expect(await balanceAlerts(broken, 'u', ['a'])).toEqual([])
    expect(await balanceAlerts(broken, 'u', [])).toEqual([])
  })
})

describe('SMS digest, Add all, unusual amounts and balance alerts', () => {
  let payload: Payload
  let user: User
  let bank: string
  let cats: string[]
  const stamp = Date.now()
  let n = 0
  const ref = () => `64${String((stamp + ++n) % 1e10).padStart(10, '0')}`
  const sms = (amt: string, to: string, day: number, opts: { acct?: string; bal?: string; hour?: number } = {}) => {
    const dd = String(day).padStart(2, '0')
    const hour = opts.hour ?? 12
    return {
      sender: F,
      body: debit(amt, opts.acct ?? 'X7788', to, ref(), `${dd}Nov26 ${String(hour).padStart(2, '0')}:10`, opts.bal),
      receivedAt: `2026-11-${dd}T${String(hour - 5).padStart(2, '0')}:40:30Z`,
    }
  }
  const ingest = async (...a: Parameters<typeof sms>) => (await ingestSms(payload, String(user.id), [sms(...a)]))[0]
  const call = async (handler: (req: any) => Response | Promise<Response>, body?: unknown, who: User | null = user) => {
    const res = await handler({ user: who, payload, json: async () => body })
    return { status: res.status, body: await res.json() }
  }

  beforeAll(async () => {
    payload = await getPayload({ config: await config })
    user = (await payload.create({
      collection: 'users',
      data: { email: `digest-${stamp}@example.com`, password: 'x-Test-12345', name: 'Digest' } as any,
    })) as User
    await payload.update({
      collection: 'user-settings',
      where: { user: { equals: user.id } },
      data: { timezone: 'Asia/Calcutta', currency: 'INR', smsAutoConfirm: false } as any,
    })
    bank = String(
      (await payload.create({ collection: 'accounts', user, overrideAccess: false, data: { name: 'Digest Bank', smsIdentifiers: 'X7788' } as any })).id,
    )
    const found = await payload.find({
      collection: 'categories',
      where: { and: [{ type: { equals: 'expense' } }, { parent: { exists: true } }, { isActive: { equals: true } }] },
      limit: 3,
      depth: 0,
    })
    cats = found.docs.map((c) => String(c.id))
  })

  afterAll(async () => {
    if (!user) return
    const where = { user: { equals: user.id } }
    await payload.delete({ collection: 'captured-sms', where })
    await payload.delete({ collection: 'transactions', where, trash: true } as any)
    await payload.delete({ collection: 'accounts', where })
    await payload.delete({ collection: 'people', where })
    await payload.delete({ collection: 'user-settings', where })
    await payload.delete({ collection: 'users', id: user.id })
  })

  it('sums the pending SMS, counts the one-tap ones and lists the newest', async () => {
    const first = await ingest('20.00', 'TEA STALL DG', 1)
    await confirmCapturedSms(payload, user, first.id!, { title: 'Tea', category: cats[0] })
    // Learned merchant on a known account: complete.
    const tea = await ingest('25.50', 'TEA STALL DG', 2)
    expect(tea.summary?.complete).toBe(true)
    // Unknown account: needs a look.
    const odd = await ingest('99.00', 'SOME SHOP DG', 3, { acct: 'X0000' })
    expect(odd.summary?.complete).toBe(false)

    const { status, body } = await call(smsDigestHandler)
    expect(status).toBe(200)
    expect(body).toEqual({
      pending: 2,
      complete: 1,
      total: '124.50',
      currency: 'INR',
      items: [
        { id: odd.id, title: expect.any(String), amount: '99.00', type: 'expense' },
        { id: tea.id, title: 'Tea', amount: '25.50', type: 'expense' },
      ],
    })
    expect((await call(smsDigestHandler, undefined, null)).status).toBe(401)
  })

  it('adds every complete SMS, survives a failure, and does nothing the second time', async () => {
    // A complete-looking item whose confirm fails (its category is gone).
    const tea = await ingest('30.00', 'TEA STALL DG', 4)
    const broken = await ingest('31.00', 'TEA STALL DG', 5)
    const row = await payload.findByID({ collection: 'captured-sms', id: broken.id!, depth: 0 })
    await payload.update({
      collection: 'captured-sms',
      id: broken.id!,
      data: { suggestion: { ...(row.suggestion as object), category: '00000000-0000-4000-8000-000000000000' } } as any,
    })

    const first = await call(smsConfirmCompleteHandler)
    expect(first).toEqual({ status: 200, body: { confirmed: 2, failed: 1 } })
    const added = await payload.findByID({ collection: 'captured-sms', id: tea.id!, depth: 0 })
    expect(added.status).toBe('confirmed')
    expect((await payload.findByID({ collection: 'captured-sms', id: broken.id!, depth: 0 })).status).toBe('pending')

    await payload.update({ collection: 'captured-sms', id: broken.id!, data: { status: 'dismissed' } as any })
    expect((await call(smsConfirmCompleteHandler)).body).toEqual({ confirmed: 0, failed: 0 })
    const digest = (await call(smsDigestHandler)).body
    expect(digest).toMatchObject({ pending: 1, complete: 0, total: '99.00' })
  })

  it('leaves possible duplicates and purpose picks for the user to check', async () => {
    const patch = async (id: string, extra: object) => {
      const row = await payload.findByID({ collection: 'captured-sms', id, depth: 0 })
      await payload.update({ collection: 'captured-sms', id, data: { suggestion: { ...(row.suggestion as object), ...extra } } as any })
    }
    const dup = await ingest('32.00', 'TEA STALL DG', 14)
    const purpose = await ingest('33.00', 'TEA STALL DG', 15)
    await patch(dup.id!, { possibleDuplicate: { id: 'x', title: 'Tea', amount: '32.00', date: '2026-11-14' } })
    await patch(purpose.id!, { picksKind: 'purpose' })
    try {
      expect((await call(smsDigestHandler)).body).toMatchObject({ pending: 3, complete: 0 })
      expect((await call(smsConfirmCompleteHandler)).body).toEqual({ confirmed: 0, failed: 0 })
      for (const id of [dup.id!, purpose.id!])
        expect((await payload.findByID({ collection: 'captured-sms', id, depth: 0 })).status).toBe('pending')
    } finally {
      for (const id of [dup.id!, purpose.id!])
        await payload.update({ collection: 'captured-sms', id, data: { status: 'dismissed' } as any })
    }
  })

  it('adds each SMS once when two Add all calls overlap', async () => {
    const a = await ingest('34.00', 'TEA STALL DG', 16)
    const b = await ingest('35.00', 'TEA STALL DG', 17)
    const [x, y] = await Promise.all([call(smsConfirmCompleteHandler), call(smsConfirmCompleteHandler)])
    expect(x.body.confirmed + y.body.confirmed).toBe(2)
    expect(x.body.failed + y.body.failed).toBe(0)
    const txs = await payload.find({
      collection: 'transactions',
      where: { and: [{ user: { equals: user.id } }, { amount: { in: ['34.00', '35.00'] } }] },
      depth: 0,
      limit: 10,
    })
    expect(txs.totalDocs).toBe(2)
    for (const id of [a.id!, b.id!])
      expect((await payload.findByID({ collection: 'captured-sms', id, depth: 0 })).status).toBe('confirmed')
  })

  it('does not count another user\'s pending SMS', async () => {
    const other = (await payload.create({
      collection: 'users',
      data: { email: `digest-other-${stamp}@example.com`, password: 'x-Test-12345', name: 'Other' } as any,
    })) as User
    try {
      expect((await call(smsDigestHandler, undefined, other)).body).toMatchObject({ pending: 0, complete: 0, total: '0.00', items: [] })
      expect((await call(smsConfirmCompleteHandler, undefined, other)).body).toEqual({ confirmed: 0, failed: 0 })
    } finally {
      await payload.delete({ collection: 'user-settings', where: { user: { equals: other.id } } })
      await payload.delete({ collection: 'users', id: other.id })
    }
  })

  it('warns when an expense is far above what the merchant usually gets', async () => {
    for (const [i, amt] of ['100.00', '110.00', '90.00', '100.00'].entries()) {
      const r = await ingest(amt, 'HOTEL ALERT DG', 6 + i)
      await confirmCapturedSms(payload, user, r.id!, { title: 'Meal', category: cats[1] })
    }
    const big = await ingest('900.00', 'HOTEL ALERT DG', 11)
    expect(big.summary?.alert).toEqual({ usual: '100' })
    const normal = await ingest('150.00', 'HOTEL ALERT DG', 12)
    expect(normal.summary?.alert).toBeNull()
    // Money received from the merchant is not part of its usual expense amount.
    const mixed: string[] = []
    for (const [i, amt] of ['100.00', '100.00', '100.00', '100.00'].entries()) {
      const r = await ingest(amt, 'HOTEL MIX DG', 6 + i, { hour: 15 })
      await confirmCapturedSms(payload, user, r.id!, { title: 'Meal', category: cats[1] })
      mixed.push(r.id!)
    }
    const refund = await payload.findByID({ collection: 'captured-sms', id: mixed[0], depth: 0 })
    await payload.update({
      collection: 'captured-sms',
      id: mixed[0],
      data: { parsed: { ...(refund.parsed as object), type: 'income' } } as any,
    })
    expect((await ingest('950.00', 'HOTEL MIX DG', 13, { hour: 15 })).summary?.alert).toBeNull()
    // No history at all.
    expect((await ingest('5000.00', 'NEW PLACE DG', 13)).summary?.alert).toBeNull()
  })

  it('reports accounts whose bank balance disagrees with Pika, after the batch', async () => {
    const match = String(
      (await payload.create({ collection: 'accounts', user, overrideAccess: false, data: { name: 'Match Bank', smsIdentifiers: 'X9911' } as any })).id,
    )
    const income = await payload.find({
      collection: 'categories',
      where: { and: [{ type: { equals: 'income' } }, { parent: { exists: true } }, { isActive: { equals: true } }] },
      limit: 1,
      depth: 0,
    })
    await payload.create({
      collection: 'transactions',
      user,
      overrideAccess: false,
      data: { title: 'Salary', amount: '1000', date: '2026-11-01T04:00:00Z', type: 'income', category: income.docs[0].id, account: match } as any,
    })

    const { status, body } = await call(smsIngestHandler, {
      messages: [
        // Digest Bank: Pika has only small expenses, the bank says 1000 left.
        sms('40.00', 'TEA STALL DG', 14, { bal: '1000.00' }),
        // Match Bank: 1000 - 100 = 900, as the bank says.
        sms('100.00', 'SHOP MATCH DG', 14, { acct: 'X9911', bal: '900.00', hour: 13 }),
      ],
    })
    expect(status).toBe(200)
    expect(body.results).toHaveLength(2)
    expect(body.balanceAlerts).toHaveLength(1)
    const [alert] = body.balanceAlerts
    expect(alert).toMatchObject({ account: { id: bank, name: 'Digest Bank' }, bankBalance: '1000.00', asOf: expect.any(String) })
    expect(Number(alert.difference)).toBeCloseTo(1000 - Number(alert.pikaBalance), 2)
    expect(alert.pikaBalance).toMatch(/^-?\d+\.\d{2}$/)

    // An SMS on no known account touches nothing.
    const again = await call(smsIngestHandler, { messages: [sms('5.00', 'NOBODY DG', 1, { acct: 'X4444' })] })
    expect(again.body.balanceAlerts).toEqual([])
    const batch = await ingestSmsBatch(payload, String(user.id), [sms('7.00', 'SHOP MATCH DG', 15, { acct: 'X9911', bal: '893.00' })])
    expect(batch.balanceAccounts).toEqual([match])
  })

  it('fills purpose picks with hand-entered transactions naming the payee', async () => {
    const faisal = await payload.create({ collection: 'people', user, overrideAccess: false, data: { name: 'Faisal K', upiIds: 'FAISAL K' } as any })
    const tx = (title: string, extra: Record<string, unknown> = {}) =>
      payload.create({
        collection: 'transactions',
        user,
        overrideAccess: false,
        data: { title, amount: '500', date: '2026-11-10T04:00:00Z', type: 'expense', category: cats[2], account: bank, ...extra } as any,
      })
    await tx('Home doors (Faisal)')
    await tx('Paid', { note: 'to FAISAL for paint', source: 'manual' })
    // Another merchant's SMS confirm that shares the first name: left out.
    await tx('Snacks', { note: 'From SMS (federal upi debit). to FAISAL STORES', source: 'sms' })
    await tx('Faisalabad trip')

    const named = await loadNamedHistory(payload, String(user.id), { merchant: 'FAISAL K', type: 'expense' })
    expect(named.map((h) => h.title).sort()).toEqual(['Home doors (Faisal)', 'Paid'])
    expect(named.every((h) => h.byName)).toBe(true)

    const r = await ingest('500.00', 'FAISAL K', 20)
    expect(r.summary).toMatchObject({ title: 'Payment - Faisal K', picksKind: 'purpose', person: { id: faisal.id } })
    expect(r.summary!.picks.map((p) => p.title).sort()).toEqual(['Home doors (Faisal)', 'Paid'])
  })
})
