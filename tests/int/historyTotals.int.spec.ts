import { getPayload, Payload } from 'payload'
import config from '@/payload.config'
import { describe, it, beforeAll, afterAll, expect } from 'vitest'
import type { User } from '@/payload-types'

const { historyTotals } = await import('@/utilities/search/historyTotals')

describe('historyTotals', () => {
  let payload: Payload
  let user: User
  let other: User
  let bank: string
  let wallet: string
  const stamp = Date.now()
  const tx = (u: User, data: Record<string, unknown>) =>
    payload.create({ collection: 'transactions', user: u, overrideAccess: false, data: { note: '', ...data } as any })

  beforeAll(async () => {
    payload = await getPayload({ config: await config })
    const mk = async (tag: string) =>
      (await payload.create({
        collection: 'users',
        data: { email: `hist-${tag}-${stamp}@example.com`, password: 'x-Test-12345', name: 'Hist' } as any,
      })) as User
    user = await mk('a')
    other = await mk('b')
    bank = String((await payload.create({ collection: 'accounts', user, overrideAccess: false, data: { name: 'Bank' } as any })).id)
    wallet = String((await payload.create({ collection: 'accounts', user, overrideAccess: false, data: { name: 'Wallet' } as any })).id)
    const otherAcc = String((await payload.create({ collection: 'accounts', user: other, overrideAccess: false, data: { name: 'X' } as any })).id)
    const exp = (await payload.find({ collection: 'categories', where: { and: [{ type: { equals: 'expense' } }, { parent: { exists: true } }] }, limit: 1 })).docs[0]
    const inc = (await payload.find({ collection: 'categories', where: { and: [{ type: { equals: 'income' } }, { parent: { exists: true } }] }, limit: 1 })).docs[0]
    const trf = (await payload.find({ collection: 'categories', where: { and: [{ type: { equals: 'transfer' } }, { parent: { exists: true } }] }, limit: 1 })).docs[0]

    // 2026-12-04T20:00Z is 5 Dec 01:30 in India: counts on the 5th, not the 4th.
    await tx(user, { title: 'Late dinner', amount: '300', date: '2026-12-04T20:00:00.000Z', type: 'expense', account: bank, category: exp.id })
    await tx(user, { title: 'Lunch', amount: '200.50', date: '2026-12-05T07:00:00.000Z', type: 'expense', account: bank, category: exp.id })
    await tx(user, { title: 'Salary', amount: '50000', date: '2026-12-05T08:00:00.000Z', type: 'income', account: bank, category: inc.id })
    await tx(user, { title: 'To wallet', amount: '1000', date: '2026-12-05T09:00:00.000Z', type: 'transfer', account: bank, toAccount: wallet, category: trf.id })
    await tx(user, { title: 'Snacks', amount: '50', date: '2026-12-06T07:00:00.000Z', type: 'expense', account: wallet, category: exp.id })
    await tx(user, { title: 'Rent', amount: '9000', date: '2026-11-03T07:00:00.000Z', type: 'expense', account: bank, category: exp.id })
    // Outside the range asked for.
    await tx(user, { title: 'Old', amount: '777', date: '2026-09-03T07:00:00.000Z', type: 'expense', account: bank, category: exp.id })
    // Someone else's.
    await tx(other, { title: 'Theirs', amount: '999', date: '2026-12-05T07:00:00.000Z', type: 'expense', account: otherAcc, category: exp.id })
  })

  afterAll(async () => {
    for (const u of [user, other]) {
      const where = { user: { equals: u.id } }
      await payload.delete({ collection: 'transactions', where, trash: true } as any)
      await payload.delete({ collection: 'accounts', where })
      await payload.delete({ collection: 'user-settings', where })
      await payload.delete({ collection: 'users', id: u.id })
    }
  })

  const FROM = '2026-10-31T18:30:00.000Z' // 1 Nov, India
  const TO = '2026-12-31T18:29:59.999Z' // end of 31 Dec, India

  it('totals each local day and month by type, only the user’s own rows', async () => {
    const r = await historyTotals(payload, String(user.id), null, FROM, TO, 'Asia/Kolkata')
    expect(r.days).toEqual([
      { day: '2026-11-03', count: 1, out: 9000, in: 0, moved: 0 },
      { day: '2026-12-05', count: 4, out: 500.5, in: 50000, moved: 1000 },
      { day: '2026-12-06', count: 1, out: 50, in: 0, moved: 0 },
    ])
    expect(r.months).toEqual([
      { month: '2026-11', count: 1, out: 9000, in: 0, moved: 0 },
      { month: '2026-12', count: 5, out: 550.5, in: 50000, moved: 1000 },
    ])
  })

  it('applies the list’s where (GraphQL shape)', async () => {
    const where = { OR: [{ account: { in: [wallet] } }, { toAccount: { in: [wallet] } }] }
    const r = await historyTotals(payload, String(user.id), where, FROM, TO, 'Asia/Kolkata')
    expect(r.days).toEqual([
      { day: '2026-12-05', count: 1, out: 0, in: 0, moved: 1000 },
      { day: '2026-12-06', count: 1, out: 50, in: 0, moved: 0 },
    ])
  })

  it('treats an unset (UTC) timezone as India', async () => {
    const r = await historyTotals(payload, String(user.id), null, FROM, TO, 'UTC')
    expect(r.days.find((d) => d.day === '2026-12-04')).toBeUndefined()
  })

  it('rejects bad or too-long ranges', async () => {
    await expect(historyTotals(payload, String(user.id), null, 'nope', TO, 'Asia/Kolkata')).rejects.toThrow('Invalid')
    await expect(historyTotals(payload, String(user.id), null, TO, FROM, 'Asia/Kolkata')).rejects.toThrow('Invalid')
    await expect(
      historyTotals(payload, String(user.id), null, '2024-01-01T00:00:00.000Z', TO, 'Asia/Kolkata'),
    ).rejects.toThrow('too long')
  })
})
