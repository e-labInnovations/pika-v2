import { getPayload, Payload } from 'payload'
import config from '@/payload.config'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { User } from '@/payload-types'

const { graphQLQueries } = await import('@/graphql')

describe('yearWrap query', () => {
  let payload: Payload
  let me: User
  let other: User
  const stamp = Date.now()
  const query = (user: User | null, year: number) => (graphQLQueries() as any).yearWrap.resolve(null, { year }, { req: { payload, user } })

  const seed = async (u: User, rows: { title: string; amount: string; date: string }[]) => {
    await payload.update({ collection: 'user-settings', where: { user: { equals: u.id } }, data: { timezone: 'Asia/Kolkata' } as any })
    const acct = await payload.create({ collection: 'accounts', user: u, overrideAccess: false, data: { name: `A ${stamp}` } as any })
    const cat = (await payload.find({ collection: 'categories', where: { type: { equals: 'expense' } }, limit: 1, user: u, overrideAccess: false })).docs[0]
    for (const r of rows) {
      await payload.create({ collection: 'transactions', user: u, overrideAccess: false, depth: 0, context: { skipEmbeddingHook: true }, data: { ...r, type: 'expense', category: cat.id, account: acct.id } as any })
    }
  }

  beforeAll(async () => {
    payload = await getPayload({ config: await config })
    me = (await payload.create({ collection: 'users', data: { email: `wrap-${stamp}@example.com`, password: 'x-Test-12345', name: 'Me' } as any })) as User
    other = (await payload.create({ collection: 'users', data: { email: `wrap2-${stamp}@example.com`, password: 'x-Test-12345', name: 'Other' } as any })) as User
    await seed(me, [
      { title: 'New year snack', amount: '100.00', date: '2025-12-31T20:00:00.000Z' }, // 1 Jan 2026 01:30 IST: in
      { title: 'Mid year', amount: '200.00', date: '2026-06-15T06:00:00.000Z' },
      { title: 'Next year', amount: '400.00', date: '2026-12-31T19:00:00.000Z' }, // 1 Jan 2027 00:30 IST: out
    ])
    await seed(other, [{ title: 'Not mine', amount: '9999.00', date: '2026-05-01T06:00:00.000Z' }])
  })

  afterAll(async () => {
    for (const u of [me, other]) {
      const where = { user: { equals: u.id } }
      await payload.delete({ collection: 'transactions', where, trash: true } as any)
      for (const c of ['accounts', 'user-settings'] as const) await payload.delete({ collection: c, where })
      await payload.delete({ collection: 'users', id: u.id })
    }
  })

  it("covers the user's own local year only", async () => {
    const w = await query(me, 2026)
    expect(w.totals.spent).toBe(300)
    expect(w.totals.transactions).toBe(2)
    expect(w.biggestExpense.title).toBe('Mid year')
    expect(w.timezone).toBe('Asia/Kolkata')
  })

  it('refuses signed-out users and silly years', async () => {
    await expect(query(null, 2026)).rejects.toThrow(/Unauthorized/)
    await expect(query(me, 1800)).rejects.toThrow(/year/)
  })
})
