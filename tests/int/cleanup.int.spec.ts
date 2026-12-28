import { createLocalReq, getPayload, Payload } from 'payload'
import config from '@/payload.config'
import { describe, it, beforeAll, afterAll, expect } from 'vitest'
import type { User } from '@/payload-types'

const { duplicateGroups, mergeDuplicates, dismissDuplicates } = await import('@/utilities/cleanup/duplicates')
const { categoryCleanup, mergeCategories, keepCategories } = await import('@/utilities/cleanup/categories')
const { nameSimilarity } = await import('@/utilities/cleanup/similarity')

const HOUR = 3_600_000
const DAY = 24 * HOUR

describe('name similarity fallback (no model)', () => {
  it('folds case, punctuation and plurals; containment scores high; unrelated scores low', () => {
    expect(nameSimilarity('Grocery', 'groceries')).toBe(1)
    expect(nameSimilarity('Snack', 'Snacks')).toBe(1)
    expect(nameSimilarity('E-Bill', 'ebill')).toBe(1)
    expect(nameSimilarity('Food', 'Food Order')).toBeGreaterThanOrEqual(0.85)
    expect(nameSimilarity('Food & Drinks', 'Food and Drink')).toBe(1)
    expect(nameSimilarity('Fuel', 'Rent')).toBe(0)
    expect(nameSimilarity('Classes', 'class')).toBe(1)
    expect(nameSimilarity('Expenses', 'Expense')).toBe(1)
  })
})

describe('Settings → Clean up', () => {
  let payload: Payload
  let user: User
  let other: User
  const stamp = Date.now()
  const ids: Record<string, string> = {}
  // Midday a week ago, so ±hours never crosses into the future.
  const base = new Date(Date.now() - 7 * DAY)
  base.setUTCHours(6, 0, 0, 0)
  const at = (ms: number) => new Date(base.getTime() + ms).toISOString()

  const make = async (u: User, collection: 'tags' | 'people' | 'accounts' | 'categories' | 'reminders' | 'budgets', data: Record<string, unknown>) =>
    String((await payload.create({ collection, user: u, overrideAccess: false, data: data as any })).id)
  const tx = async (u: User, data: Record<string, unknown>) =>
    String(
      (
        await payload.create({
          collection: 'transactions',
          user: u,
          overrideAccess: false,
          context: { skipPush: true },
          data: { type: 'expense', category: ids.snack, account: ids.account, ...data } as any,
        })
      ).id,
    )
  const groupWith = (groups: Awaited<ReturnType<typeof duplicateGroups>>, id: string) => groups.find((g) => g.items.some((i) => i.id === id))

  beforeAll(async () => {
    payload = await getPayload({ config: await config })
    const mk = async (name: string) =>
      (await payload.create({ collection: 'users', data: { email: `${name}-${stamp}@example.com`, password: 'x-Test-12345', name } as any })) as User
    user = await mk('clean')
    other = await mk('cleanother')

    ids.account = await make(user, 'accounts', { name: `Main ${stamp}` })
    ids.savings = await make(user, 'accounts', { name: `Savings ${stamp}` })
    ids.friend = await make(user, 'people', { name: `Friend ${stamp}` })
    ids.tagA = await make(user, 'tags', { name: `TagA${stamp}`, icon: 'tag' })
    ids.tagB = await make(user, 'tags', { name: `TagB${stamp}`, icon: 'tag' })
    ids.food = await make(user, 'categories', { name: `Food ${stamp}`, type: 'expense', icon: 'tag' })
    ids.snack = await make(user, 'categories', { name: 'Snack', type: 'expense', icon: 'tag', parent: ids.food })
    ids.snacks = await make(user, 'categories', { name: 'Snacks', type: 'expense', icon: 'tag', parent: ids.food })
    ids.old = await make(user, 'categories', { name: `Kites ${stamp}`, type: 'expense', icon: 'tag', parent: ids.food })
    ids.rare = await make(user, 'categories', { name: `Opera ${stamp}`, type: 'expense', icon: 'tag', parent: ids.food })
    ids.job = await make(user, 'categories', { name: `Job ${stamp}`, type: 'income', icon: 'tag' })
    ids.salary = await make(user, 'categories', { name: 'Salary', type: 'income', icon: 'tag', parent: ids.job })
    ids.transferCat = await make(user, 'categories', { name: `Moves ${stamp}`, type: 'transfer', icon: 'tag' })
    ids.transferChild = await make(user, 'categories', { name: `Own ${stamp}`, type: 'transfer', icon: 'tag', parent: ids.transferCat })

    ids.otherAccount = await make(other, 'accounts', { name: `Other ${stamp}` })
    ids.otherFood = await make(other, 'categories', { name: `OFood ${stamp}`, type: 'expense', icon: 'tag' })
    ids.otherSnack = await make(other, 'categories', { name: 'Snack', type: 'expense', icon: 'tag', parent: ids.otherFood })
    ids.otherTx = await tx(other, { title: 'Lunch', amount: '250', date: at(0), category: ids.otherSnack, account: ids.otherAccount, source: 'manual' })

    // SMS + hand entry, 45 minutes apart.
    ids.sms = await tx(user, { title: 'SWIGGY', amount: '250', date: at(0), source: 'sms', externalRef: `R1-${stamp}` })
    ids.hand = await tx(user, {
      title: 'Lunch',
      amount: '250',
      date: at(45 * 60_000),
      source: 'manual',
      note: 'with the team',
      person: ids.friend,
      tags: [ids.tagA, ids.tagB],
    })
    // Something that repaid the hand entry, and the SMS that "duplicated" it.
    ids.repay = await tx(user, { title: 'Friend paid back', amount: '125', type: 'income', category: ids.salary, date: at(2 * DAY) })
    await payload.create({ collection: 'transaction-links', user, overrideAccess: false, data: { from: ids.repay, to: ids.hand, type: 'repaid' } as any })
    ids.capturedHand = String(
      (
        await payload.create({
          collection: 'captured-sms',
          data: { user: user.id, sender: 'BANK', body: `x ${stamp}`, receivedAt: at(0), hash: `h1-${stamp}`, status: 'duplicate', transaction: ids.hand } as any,
        })
      ).id,
    )

    // Transfers the opposite way at the same moment: money moved and moved back.
    ids.t1 = await tx(user, { title: 'Move', amount: '1000', type: 'transfer', category: ids.transferChild, account: ids.account, toAccount: ids.savings, date: at(DAY) })
    ids.t2 = await tx(user, { title: 'Move', amount: '1000', type: 'transfer', category: ids.transferChild, account: ids.savings, toAccount: ids.account, date: at(DAY + 5 * 60_000) })

    // Two parts of one split SMS.
    ids.p1 = await tx(user, { title: 'Part one', amount: '100', date: at(3 * DAY), source: 'sms' })
    ids.p2 = await tx(user, { title: 'Part two', amount: '100', date: at(3 * DAY), source: 'sms' })
    await payload.create({
      collection: 'captured-sms',
      data: { user: user.id, sender: 'BANK', body: `split ${stamp}`, receivedAt: at(3 * DAY), hash: `h2-${stamp}`, status: 'confirmed', transaction: ids.p1, parts: [ids.p1, ids.p2] } as any,
    })

    // Linked to each other.
    ids.l1 = await tx(user, { title: 'Dinner', amount: '300', date: at(4 * DAY) })
    ids.l2 = await tx(user, { title: 'Dinner', amount: '300', date: at(4 * DAY + 5 * 60_000) })
    await payload.create({ collection: 'transaction-links', user, overrideAccess: false, data: { from: ids.l2, to: ids.l1, type: 'correction' } as any })

    // To be dismissed.
    ids.x1 = await tx(user, { title: 'Book', amount: '400', date: at(5 * DAY) })
    ids.x2 = await tx(user, { title: 'Book', amount: '400', date: at(5 * DAY + 60_000) })

    // A daily habit by hand, a day apart.
    ids.tea1 = await tx(user, { title: 'Tea', amount: '20', date: at(-2 * DAY) })
    ids.tea2 = await tx(user, { title: 'Tea', amount: '20', date: at(-DAY) })

    // Two bank SMS with different references.
    ids.r5 = await tx(user, { title: 'ATM', amount: '500', date: at(-3 * DAY), source: 'sms', externalRef: `R5-${stamp}` })
    ids.r6 = await tx(user, { title: 'ATM', amount: '500', date: at(-3 * DAY + 60_000), source: 'sms', externalRef: `R6-${stamp}` })
  })

  afterAll(async () => {
    for (const u of [user, other]) {
      const where = { user: { equals: u.id } }
      await payload.delete({ collection: 'transaction-links', where })
      await payload.delete({ collection: 'captured-sms', where })
      await payload.delete({ collection: 'transactions', where, trash: true } as any)
      for (const c of ['duplicate-dismissals', 'budgets', 'reminders', 'tags', 'people', 'accounts', 'user-settings'] as const)
        await payload.delete({ collection: c, where })
      await payload.delete({ collection: 'categories', where: { and: [where, { parent: { exists: true } }] } })
      await payload.delete({ collection: 'categories', where })
      await payload.delete({ collection: 'users', id: u.id })
    }
  })

  describe('duplicate groups', () => {
    it('groups an SMS and a hand entry of the same amount', async () => {
      const groups = await duplicateGroups(payload, String(user.id))
      const g = groupWith(groups, ids.sms)
      expect(g).toBeTruthy()
      expect(g!.items.map((i) => i.id).sort()).toEqual([ids.sms, ids.hand].sort())
      expect(g!.reason).toBe('sms-and-hand')
      expect(g!.items.find((i) => i.id === ids.sms)?.source).toBe('sms')
      expect(g!.items.find((i) => i.id === ids.hand)?.source).toBe('hand')
      expect(g!.items[0].account?.name).toBe(`Main ${stamp}`)
      expect(g!.items[0].category?.name).toBe('Snack')
    })

    it('leaves out transfer pairs, split parts, linked pairs, daily habits and different bank refs', async () => {
      const groups = await duplicateGroups(payload, String(user.id))
      for (const k of ['t1', 'p1', 'l1', 'tea1', 'r5', 'otherTx']) expect(groupWith(groups, ids[k]), k).toBeUndefined()
      expect(groupWith(groups, ids.x1)).toBeTruthy()
    })

    it('"Not duplicates" keeps a group off the list, and only for the user\'s own rows', async () => {
      await expect(dismissDuplicates(payload, String(user.id), [ids.x1, ids.otherTx])).rejects.toThrow()
      await dismissDuplicates(payload, String(user.id), [ids.x1, ids.x2])
      const groups = await duplicateGroups(payload, String(user.id))
      expect(groupWith(groups, ids.x1)).toBeUndefined()
    })
  })

  describe('merge duplicates', () => {
    it("refuses another user's transactions", async () => {
      const req = await createLocalReq({ user }, payload)
      await expect(mergeDuplicates(req, ids.sms, [ids.otherTx])).rejects.toThrow(/not found/i)
      const otherReq = await createLocalReq({ user: other }, payload)
      await expect(mergeDuplicates(otherReq, ids.otherTx, [ids.hand])).rejects.toThrow(/not found/i)
      const still = await payload.find({ collection: 'transactions', where: { id: { in: [ids.otherTx, ids.hand] } } })
      expect(still.docs).toHaveLength(2)
    })

    it('carries note, person and tags over, re-points links and SMS, trashes the removed one', async () => {
      const req = await createLocalReq({ user }, payload)
      const res = await mergeDuplicates(req, ids.sms, [ids.hand])
      expect(res).toEqual({ kept: ids.sms, removed: [ids.hand] })

      const kept = await payload.findByID({ collection: 'transactions', id: ids.sms, depth: 0 })
      expect(kept.note).toBe('with the team')
      expect(String(kept.person)).toBe(ids.friend)
      expect((kept.tags ?? []).map(String).sort()).toEqual([ids.tagA, ids.tagB].sort())
      expect(kept.externalRef).toBe(`R1-${stamp}`)
      expect(kept.title).toBe('SWIGGY')

      const gone = await payload.find({ collection: 'transactions', where: { id: { equals: ids.hand } } })
      expect(gone.docs).toHaveLength(0)
      const trashed = await payload.find({ collection: 'transactions', where: { id: { equals: ids.hand } }, trash: true } as any)
      expect((trashed.docs[0] as any)?.deletedAt).toBeTruthy()

      const links = await payload.find({ collection: 'transaction-links', where: { from: { equals: ids.repay } }, depth: 0 })
      expect(links.docs).toHaveLength(1)
      expect(String(links.docs[0].to)).toBe(ids.sms)

      const sms = await payload.findByID({ collection: 'captured-sms', id: ids.capturedHand, depth: 0 })
      expect(String(sms.transaction)).toBe(ids.sms)

      const groups = await duplicateGroups(payload, String(user.id))
      expect(groupWith(groups, ids.sms)).toBeUndefined()
    })
  })

  describe('category cleanup', () => {
    beforeAll(async () => {
      // Snacks: used twice (one in the trash), a reminder and a budget. Snack: once.
      ids.snacksTx = await tx(user, { title: 'Chips', amount: '30', date: at(-4 * DAY), category: ids.snacks })
      ids.snacksTrash = await tx(user, { title: 'Nuts', amount: '40', date: at(-4 * DAY), category: ids.snacks })
      await payload.update({ collection: 'transactions', id: ids.snacksTrash, data: { deletedAt: new Date().toISOString() } as any, context: { skipPush: true } })
      ids.reminder = await make(user, 'reminders', { title: 'Snack day', category: ids.snacks, type: 'expense', date: at(10 * DAY) })
      ids.budget = await make(user, 'budgets', { category: ids.snacks, amount: 500 })
      ids.rareTx = await tx(user, { title: 'Opera ticket', amount: '900', date: at(-5 * DAY), category: ids.rare })
    })

    it('suggests same-meaning pairs of the user\'s own categories (name fallback)', async () => {
      const res = await categoryCleanup(payload, String(user.id))
      const pair = res.similar.find((p) => [p.from.id, p.into.id].sort().join() === [ids.snack, ids.snacks].sort().join())
      expect(pair).toBeTruthy()
      expect(pair!.score).toBeGreaterThanOrEqual(0.8)
      expect(JSON.stringify(res)).not.toContain(ids.otherSnack)
      // Brand-new categories are never offered as unused.
      expect(res.unused).toHaveLength(0)
    })

    it('finds never-used and rarely-used categories once they are old enough', async () => {
      const later = new Date(Date.now() + 100 * DAY)
      const res = await categoryCleanup(payload, String(user.id), later)
      const old = res.unused.find((c) => c.id === ids.old)
      expect(old).toMatchObject({ reason: 'never-used', canDelete: true, count: 0 })
      expect(res.unused.find((c) => c.id === ids.rare)).toMatchObject({ reason: 'rarely-used', canDelete: false, count: 1 })
      // Parents with subcategories are not listed.
      expect(res.unused.some((c) => c.id === ids.food)).toBe(false)

      await keepCategories(payload, String(user.id), [ids.old])
      const after = await categoryCleanup(payload, String(user.id), later)
      expect(after.unused.some((c) => c.id === ids.old)).toBe(false)
    })

    it("refuses other types, other levels and other users' categories", async () => {
      const req = await createLocalReq({ user }, payload)
      await expect(mergeCategories(req, ids.snacks, ids.salary)).rejects.toThrow(/same type/)
      await expect(mergeCategories(req, ids.snacks, ids.food)).rejects.toThrow(/subcategory/)
      await expect(mergeCategories(req, ids.snacks, ids.otherSnack)).rejects.toThrow(/not found/i)
      const otherReq = await createLocalReq({ user: other }, payload)
      await expect(mergeCategories(otherReq, ids.otherSnack, ids.snack)).rejects.toThrow(/not found/i)
    })

    it('moves transactions (trash too), reminders and budgets, then deletes the merged one', async () => {
      const req = await createLocalReq({ user }, payload)
      const res = await mergeCategories(req, ids.snacks, ids.snack)
      expect(res).toMatchObject({ from: ids.snacks, into: ids.snack, transactions: 2, reminders: 1, budgets: 1 })

      const moved = await payload.find({ collection: 'transactions', where: { id: { in: [ids.snacksTx, ids.snacksTrash] } }, trash: true, depth: 0 } as any)
      expect(moved.docs.map((t: any) => String(t.category))).toEqual([ids.snack, ids.snack])
      const reminder = await payload.findByID({ collection: 'reminders', id: ids.reminder, depth: 0 })
      expect(String(reminder.category)).toBe(ids.snack)
      const budget = await payload.findByID({ collection: 'budgets', id: ids.budget, depth: 0 })
      expect(String(budget.category)).toBe(ids.snack)
      const gone = await payload.find({ collection: 'categories', where: { id: { equals: ids.snacks } } })
      expect(gone.docs).toHaveLength(0)
    })
  })
})
