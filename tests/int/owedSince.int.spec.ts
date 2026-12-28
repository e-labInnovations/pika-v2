// @vitest-environment node
import { getPayload, Payload } from 'payload'
import config from '@/payload.config'
import { describe, it, beforeAll, afterAll, expect, vi } from 'vitest'
import type { User } from '@/payload-types'
import { openItems, openSince, type LedgerItem } from '@/utilities/openSince'
import { repaymentTargets } from '@/utilities/sms/repayment'
import { calculatePersonBalance } from '@/utilities/calculatePersonBalance'
import { calculateMonthlyPeople } from '@/utilities/calculateMonthlyPeople'
import { confirmCapturedSms } from '@/utilities/sms/confirm'
import { checkBalances } from '@/utilities/balanceCheck'

const d = (day: number) => `2026-0${day < 10 ? '1-0' + day : '1-' + day}T04:00:00.000Z`
const item = (transaction: string, day: number, effect: number): LedgerItem => ({ transaction, date: d(day), effect })

describe('openSince (pure)', () => {
  it('a settled balance has no date', () => {
    expect(openSince([item('lent', 1, -500), item('back', 2, 500)])).toBeNull()
    expect(openSince([])).toBeNull()
  })

  it('repayments pay the oldest loan first', () => {
    // Lent 500 on the 1st and 300 on the 5th; 500 came back on the 7th: the 5th is still open.
    const items = [item('a', 1, -500), item('b', 5, -300), item('back', 7, 500)]
    expect(openSince(items)).toBe(d(5))
    expect(openItems(items)).toEqual([{ ...items[1], remaining: -300 }])
  })

  it('a partial repayment leaves the oldest loan open', () => {
    expect(openSince([item('a', 1, -500), item('b', 5, -300), item('back', 7, 200)])).toBe(d(1))
  })

  it('a linked repayment pays the loan it names, not the oldest', () => {
    const items = [item('a', 1, -300), item('b', 5, -300), item('back', 7, 300)]
    expect(openSince(items, [{ from: 'back', to: 'b' }])).toBe(d(1))
    expect(openSince(items)).toBe(d(5))
    // Linked to the oldest, which it only half pays: the rest of 'a' is still the oldest.
    expect(openItems([item('a', 1, -500), item('back', 7, 300)], [{ from: 'back', to: 'a' }])[0].remaining).toBe(-200)
  })

  it('when the balance flips, it is open since the item that flipped it', () => {
    // They owed 200, then paid for my 500 dinner: I owe 300 since the 9th.
    expect(openSince([item('share', 1, -200), item('dinner', 9, 500)])).toBe(d(9))
  })
})

describe('repaymentTargets (pure)', () => {
  const open = openItems([item('a', 1, -500), item('b', 5, -300), item('c', 6, -300)])
  it('the whole balance links every open item', () => {
    expect(repaymentTargets(open, 1100)).toEqual(['a', 'b', 'c'])
  })
  it('an exact item amount links the oldest such item', () => {
    expect(repaymentTargets(open, 300)).toEqual(['b'])
    expect(repaymentTargets(open, 500)).toEqual(['a'])
  })
  it('anything else links nothing', () => {
    expect(repaymentTargets(open, 400)).toEqual([])
    expect(repaymentTargets(openItems([item('dinner', 1, 500)]), 500)).toEqual([])
    expect(repaymentTargets([], 500)).toEqual([])
  })
})

describe('owed since, SMS repayments and the balance check (database)', () => {
  let payload: Payload
  let user: User
  let bank: string
  let expenseCat: string
  let incomeCat: string
  const stamp = Date.now()
  let n = 0

  const tx = (data: Record<string, unknown>) =>
    payload.create({ collection: 'transactions', user, overrideAccess: false, context: { skipPush: true }, data: data as any })
  const person = async (name: string) =>
    String((await payload.create({ collection: 'people', user, overrideAccess: false, data: { name } as any })).id)
  const creditSms = (amount: string, at: string, personId: string, extra: Record<string, unknown> = {}) =>
    payload.create({
      collection: 'captured-sms',
      data: {
        user: user.id,
        sender: 'AD-FEDBNK-S',
        body: `owed ${stamp} ${++n}`,
        receivedAt: at,
        hash: `owed-${stamp}-${n}`,
        status: 'pending',
        parsed: { provider: 'federal', kind: 'credit', type: 'income', amount, occurredAt: at, merchant: null, ref: null, accountHints: [], balance: null },
        suggestion: { title: 'From friend', type: 'income', category: incomeCat, tags: [], person: personId, toAccount: null, from: 'sms' },
        account: bank,
        ...extra,
      } as any,
    })

  beforeAll(async () => {
    payload = await getPayload({ config: await config })
    user = (await payload.create({
      collection: 'users',
      data: { email: `owed-${stamp}@example.com`, password: 'x-Test-12345', name: 'Owed' } as any,
    })) as User
    bank = String((await payload.create({ collection: 'accounts', user, overrideAccess: false, data: { name: 'Owed Bank' } as any })).id)
    const cat = async (type: string) =>
      String((await payload.find({ collection: 'categories', where: { and: [{ type: { equals: type } }, { parent: { exists: true } }] }, limit: 1 })).docs[0].id)
    expenseCat = await cat('expense')
    incomeCat = await cat('income')
  })

  afterAll(async () => {
    if (!user) return
    const where = { user: { equals: user.id } }
    await payload.delete({ collection: 'captured-sms', where })
    await payload.delete({ collection: 'transaction-links', where })
    await payload.delete({ collection: 'transactions', where, trash: true } as any)
    await payload.delete({ collection: 'accounts', where })
    await payload.delete({ collection: 'people', where })
    await payload.delete({ collection: 'user-settings', where })
    await payload.delete({ collection: 'users', id: user.id })
  })

  it('reports how long a balance has been open, on the person and in monthly people', async () => {
    const rony = await person('Rony Owed')
    const lent = { type: 'expense', category: expenseCat, account: bank, person: rony }
    await tx({ ...lent, title: 'Lent', amount: '1000', date: '2026-11-01T04:00:00.000Z' })
    await tx({ ...lent, title: 'Lent again', amount: '500', date: '2026-11-20T04:00:00.000Z' })
    await tx({ title: 'Back', amount: '1000', date: '2026-11-25T04:00:00.000Z', type: 'income', category: incomeCat, account: bank, person: rony })

    const b = await calculatePersonBalance(payload, rony)
    expect(b.balance).toBe(-500)
    expect(b.openSince).toBe('2026-11-20T04:00:00.000Z')

    const doc = await payload.findByID({ collection: 'people', id: rony, user, overrideAccess: false })
    expect((doc as any).openSince).toBe('2026-11-20T04:00:00.000Z')

    const monthly = await calculateMonthlyPeople(payload, user.id, 11, 2026, 'UTC')
    expect(monthly.data.find((p) => p.id === rony)).toMatchObject({ balance: -500, openSince: '2026-11-20T04:00:00.000Z' })
  })

  it('links a credit to the loan it repays exactly, and leaves other amounts alone', async () => {
    const meera = await person('Meera Owed')
    const lent = { type: 'expense', category: expenseCat, account: bank, person: meera }
    const first = await tx({ ...lent, title: 'Lent', amount: '1500', date: '2026-12-01T04:00:00.000Z' })
    const second = await tx({ ...lent, title: 'Lent cab', amount: '300', date: '2026-12-05T04:00:00.000Z' })

    // 300 equals the second loan only: linked to it, though it is not the oldest.
    const s1 = await creditSms('300.00', '2026-12-10T04:00:00.000Z', meera)
    const r1 = await confirmCapturedSms(payload, user, String(s1.id))
    expect(r1.repaid).toEqual([String(second.id)])
    const links = await payload.find({ collection: 'transaction-links', where: { from: { equals: r1.transaction } }, depth: 0 })
    expect(links.docs).toHaveLength(1)
    expect(links.docs[0]).toMatchObject({ to: second.id, type: 'repaid' })
    let b = await calculatePersonBalance(payload, meera)
    expect(b.balance).toBe(-1500)
    expect(b.openSince).toBe('2026-12-01T04:00:00.000Z')

    // 700 matches nothing: confirmed, not linked.
    const s2 = await creditSms('700.00', '2026-12-11T04:00:00.000Z', meera)
    const r2 = await confirmCapturedSms(payload, user, String(s2.id))
    expect(r2.repaid).toEqual([])

    // 800 is the whole remaining balance: linked to the open loan.
    const s3 = await creditSms('800.00', '2026-12-12T04:00:00.000Z', meera)
    const r3 = await confirmCapturedSms(payload, user, String(s3.id))
    expect(r3.repaid).toEqual([String(first.id)])
    b = await calculatePersonBalance(payload, meera)
    expect(b.balance).toBe(0)
    expect(b.openSince).toBeNull()

    // Undo: deleting the link leaves the transaction and the balance as they were.
    const link = await payload.find({ collection: 'transaction-links', where: { from: { equals: r3.transaction } }, depth: 0 })
    await payload.delete({ collection: 'transaction-links', id: link.docs[0].id, user, overrideAccess: false })
    expect((await calculatePersonBalance(payload, meera)).balance).toBe(0)
  })

  it('does not link a credit from someone who owes nothing, nor an expense', async () => {
    const asha = await person('Asha Owed')
    const s = await creditSms('250.00', '2026-12-13T04:00:00.000Z', asha)
    expect((await confirmCapturedSms(payload, user, String(s.id))).repaid).toEqual([])
  })

  it("an upload for account A reads only A's SMS, one page when the latest balance agrees", async () => {
    const a = String((await payload.create({ collection: 'accounts', user, overrideAccess: false, data: { name: 'Scan A' } as any })).id)
    const b = String((await payload.create({ collection: 'accounts', user, overrideAccess: false, data: { name: 'Scan B' } as any })).id)
    await tx({ title: 'Salary', amount: '1000', date: '2026-10-01T04:00:00.000Z', type: 'income', category: incomeCat, account: a })
    const balanceSms = (account: string, i: number, balance: string) => {
      const at = new Date(Date.UTC(2026, 9, 2 + i, 4)).toISOString()
      return payload.create({
        collection: 'captured-sms',
        data: {
          user: user.id,
          sender: 'AD-FEDBNK-S',
          body: `scan ${stamp} ${++n}`,
          receivedAt: at,
          hash: `scan-${stamp}-${n}`,
          status: 'dismissed',
          parsed: { provider: 'federal', kind: 'debit', type: 'expense', amount: '0.00', occurredAt: at, merchant: null, ref: null, accountHints: [], balance },
          account,
        } as any,
      })
    }
    for (let i = 0; i < 60; i++) await balanceSms(a, i, '1000.00')
    for (let i = 0; i < 10; i++) await balanceSms(b, i, '5.00')

    const find = vi.spyOn(payload, 'find')
    try {
      const [check] = await checkBalances(payload, String(user.id), [a])
      expect(check).toMatchObject({ account: a, matched: true, bankBalance: 1000, pending: 0 })

      const smsCalls = find.mock.calls.map(([args]) => args).filter((args) => args.collection === 'captured-sms')
      expect(smsCalls.length).toBeGreaterThan(0)
      const json = JSON.stringify(smsCalls.map((c) => c.where))
      expect(json).toContain(a)
      expect(json).not.toContain(b)
      // The latest balance agrees: one page of A's 60 SMS, not all of them.
      const rowsAsked = smsCalls.filter((c) => c.where && JSON.stringify(c.where).includes('not_equals')).reduce((s, c) => s + (c.limit ?? 0), 0)
      expect(rowsAsked).toBeLessThan(60)
    } finally {
      find.mockRestore()
    }

    // A mismatch still walks back to the last balance that agreed.
    await tx({ title: 'Missing', amount: '100', date: '2026-12-05T04:00:00.000Z', type: 'expense', category: expenseCat, account: a })
    const at = '2026-12-06T04:00:00.000Z'
    await payload.create({
      collection: 'captured-sms',
      data: {
        user: user.id, sender: 'AD-FEDBNK-S', body: `scan ${stamp} ${++n}`, receivedAt: at, hash: `scan-${stamp}-${n}`, status: 'dismissed',
        parsed: { provider: 'federal', kind: 'debit', type: 'expense', amount: '0.00', occurredAt: at, merchant: null, ref: null, accountHints: [], balance: '1000.00' },
        account: a,
      } as any,
    })
    const [off] = await checkBalances(payload, String(user.id), [a])
    expect(off).toMatchObject({ matched: false, firstOffAt: at, lastMatchedAt: new Date(Date.UTC(2026, 9, 2 + 59, 4)).toISOString() })
  })
})
