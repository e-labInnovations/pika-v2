import { getPayload, Payload } from 'payload'
import config from '@/payload.config'
import { describe, it, beforeAll, afterAll, expect } from 'vitest'
import type { User } from '@/payload-types'

const { insightsBoard } = await import('@/utilities/insightsBoard')
const { insightsBoardQueries } = await import('@/graphql/insightsBoard')

describe('insightsBoard', () => {
  let payload: Payload
  let user: User
  let other: User
  let bank: string
  let friend: string
  let parentCat: { id: string; name: string }
  let childCat: { id: string }
  const stamp = Date.now()
  const tx = (u: User, data: Record<string, unknown>) =>
    payload.create({ collection: 'transactions', user: u, overrideAccess: false, data: { note: '', ...data } as any })

  // December 2026 in India, compared with November; "today" is 20 Dec.
  const DEC = { from: '2026-11-30T18:30:00.000Z', to: '2026-12-31T18:29:59.999Z' }
  const NOV = { compareFrom: '2026-10-31T18:30:00.000Z', compareTo: '2026-11-30T18:29:59.999Z' }
  const NOW = new Date('2026-12-20T06:00:00.000Z')

  beforeAll(async () => {
    payload = await getPayload({ config: await config })
    const mk = async (tag: string) =>
      (await payload.create({
        collection: 'users',
        data: { email: `board-${tag}-${stamp}@example.com`, password: 'x-Test-12345', name: 'Board' } as any,
      })) as User
    user = await mk('a')
    other = await mk('b')
    bank = String((await payload.create({ collection: 'accounts', user, overrideAccess: false, data: { name: 'Bank' } as any })).id)
    const otherAcc = String((await payload.create({ collection: 'accounts', user: other, overrideAccess: false, data: { name: 'X' } as any })).id)
    friend = String((await payload.create({ collection: 'people', user, overrideAccess: false, data: { name: 'Asha' } as any })).id)
    const child = (await payload.find({ collection: 'categories', where: { and: [{ type: { equals: 'expense' } }, { parent: { exists: true } }] }, limit: 1, depth: 0 })).docs[0]
    childCat = { id: String(child.id) }
    const parentId = typeof child.parent === 'object' ? String((child.parent as any).id) : String(child.parent)
    const parent = await payload.findByID({ collection: 'categories', id: parentId, depth: 0 })
    parentCat = { id: String(parent.id), name: String(parent.name) }
    const inc = (await payload.find({ collection: 'categories', where: { and: [{ type: { equals: 'income' } }, { parent: { exists: true } }] }, limit: 1 })).docs[0]

    await tx(user, { title: 'Lunch', amount: '300', date: '2026-12-05T04:30:00.000Z', type: 'expense', account: bank, category: childCat.id })
    await tx(user, { title: 'Dinner', amount: '400', date: '2026-12-12T14:30:00.000Z', type: 'expense', account: bank, category: childCat.id, person: friend })
    await tx(user, { title: 'Salary', amount: '50000', date: '2026-12-10T05:00:00.000Z', type: 'income', account: bank, category: inc.id })
    await tx(user, { title: 'Lunch', amount: '1000', date: '2026-11-05T05:00:00.000Z', type: 'expense', account: bank, category: childCat.id })
    await tx(user, { title: 'Lunch', amount: '700', date: '2025-12-03T05:00:00.000Z', type: 'expense', account: bank, category: childCat.id })
    // Deleted (inactive) rows don't count.
    await tx(user, { title: 'Gone', amount: '9999', date: '2026-12-06T05:00:00.000Z', type: 'expense', account: bank, category: childCat.id, isActive: false })
    // Someone else's.
    await tx(other, { title: 'Theirs', amount: '999', date: '2026-12-05T07:00:00.000Z', type: 'expense', account: otherAcc, category: childCat.id })

    await payload.create({
      collection: 'reminders',
      user,
      overrideAccess: false,
      data: { title: 'Netflix - AutoPay', amount: '500', type: 'expense', isRecurring: true, recurrenceType: 'monthly', recurrencePeriod: 1, nextDueDate: '2026-12-28T06:30:00.000Z' } as any,
    })
    await payload.create({
      collection: 'reminders',
      user,
      overrideAccess: false,
      data: { title: 'Old bill', amount: '800', type: 'expense', isRecurring: true, recurrenceType: 'monthly', archived: true } as any,
    })
  })

  afterAll(async () => {
    for (const u of [user, other]) await payload.delete({ collection: 'transactions', where: { user: { equals: u.id } }, trash: true } as any)
    for (const u of [user, other]) {
      const where = { user: { equals: u.id } }
      await payload.delete({ collection: 'categories', where })
      await payload.delete({ collection: 'reminders', where })
      await payload.delete({ collection: 'people', where })
      await payload.delete({ collection: 'accounts', where })
      await payload.delete({ collection: 'user-settings', where })
      await payload.delete({ collection: 'users', id: u.id })
    }
  })

  it('builds the board from the user’s own active rows', async () => {
    const b = await insightsBoard(payload, String(user.id), { ...DEC, ...NOV }, 'Asia/Kolkata', NOW)
    expect(b.period).toMatchObject({ days: 31, elapsedDays: 20, isCurrent: true })
    expect(b.kpis).toEqual({ spent: 700, received: 50000, net: 49300, savingsRate: 0.986, avgPerDay: 35, count: 3, moved: 0 })
    expect(b.compareKpis).toMatchObject({ spent: 1000, count: 1 })
    expect(b.categories).toEqual([
      expect.objectContaining({ id: parentCat.id, name: parentCat.name, amount: 700, count: 2, compareAmount: 1000 }),
    ])
    expect(b.movers).toEqual([{ id: parentCat.id, name: parentCat.name, amount: 700, compareAmount: 1000, diff: -300 }])
    expect(b.payees).toEqual([
      { key: `person:${friend}`, name: 'Asha', personId: friend, amount: 400, count: 1 },
      { key: 'title:lunch', name: 'Lunch', personId: null, amount: 300, count: 1 },
    ])
    expect(b.newPayees.map((p) => p.key)).toEqual([`person:${friend}`])
    expect(b.accounts).toEqual([{ id: bank, name: 'Bank', amount: 700, count: 2 }])
    expect(b.yoy.months[11]).toEqual({ month: 12, thisYear: 700, lastYear: 700 })
    expect(b.fixed).toMatchObject({ total: 500, count: 1 })
    expect(b.fixed.items[0]).toEqual({ name: 'Netflix - AutoPay', amount: 500, nextDue: '2026-12-28T06:30:00.000Z' })
    expect(b.people).toMatchObject({ lent: 400, gotBack: 0, open: 400, openPeople: 1 })
    expect(b.pace?.compareDays).toHaveLength(30)
    expect(b.calendar.days).toHaveLength(182)
  })

  it('rejects bad, too-long or half-given ranges', async () => {
    const id = String(user.id)
    await expect(insightsBoard(payload, id, { from: 'nope', to: DEC.to }, 'Asia/Kolkata', NOW)).rejects.toThrow('Invalid')
    await expect(insightsBoard(payload, id, { from: DEC.to, to: DEC.from }, 'Asia/Kolkata', NOW)).rejects.toThrow('Invalid')
    await expect(insightsBoard(payload, id, { from: '2025-01-01T00:00:00.000Z', to: DEC.to }, 'Asia/Kolkata', NOW)).rejects.toThrow('too long')
    await expect(insightsBoard(payload, id, { ...DEC, compareFrom: NOV.compareFrom }, 'Asia/Kolkata', NOW)).rejects.toThrow('compare')
  })

  it('reads a far-off compare range on its own, and hides other users\' categories', async () => {
    // A private category of `user`, and a row of `other` pointing at it (written straight to the db).
    const theirsCat = await payload.create({ collection: 'categories', user, overrideAccess: false, data: { name: `Private ${stamp}`, type: 'expense' } as any })
    const otherAcc = String((await payload.find({ collection: 'accounts', where: { user: { equals: other.id } }, limit: 1, depth: 0 })).docs[0].id)
    const old = await tx(other, { title: 'Old', amount: '250', date: '2020-03-10T05:00:00.000Z', type: 'expense', account: otherAcc, category: childCat.id })
    await payload.db.updateOne({ collection: 'transactions', id: old.id, data: { category: theirsCat.id } })
    const b = await insightsBoard(
      payload,
      String(other.id),
      { ...DEC, compareFrom: '2020-02-29T18:30:00.000Z', compareTo: '2020-03-31T18:29:59.999Z' },
      'Asia/Kolkata',
      NOW,
    )
    expect(b.compareKpis).toMatchObject({ spent: 250, count: 1 })
    expect(b.kpis.spent).toBe(999)
    expect(b.months.every((m) => m.count === 0 || m.month >= '2025-01')).toBe(true)
    expect(JSON.stringify(b)).not.toContain(`Private ${stamp}`)
  })

  it('needs a signed-in user over GraphQL and answers for that user only', async () => {
    const { resolve } = insightsBoardQueries().insightsBoard
    await expect(resolve(null, DEC, { req: { payload, user: null } })).rejects.toThrow('Unauthorized')
    const theirs = (await resolve(null, DEC, { req: { payload, user: other } })) as any
    expect(theirs.kpis.spent).toBe(999)
    expect(theirs.categories).toHaveLength(1)
    expect(theirs.compare).toBeNull()
  })
})
