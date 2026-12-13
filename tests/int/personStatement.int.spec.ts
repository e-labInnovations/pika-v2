import { getPayload, Payload } from 'payload'
import config from '@/payload.config'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { User } from '@/payload-types'

const { graphQLQueries } = await import('@/graphql')

describe('personStatement query', () => {
  let payload: Payload
  let me: User
  let other: User
  let rony: { id: string }
  const stamp = Date.now()
  const query = (user: User | null, args: Record<string, unknown>) =>
    (graphQLQueries() as any).personStatement.resolve(null, args, { req: { payload, user } })

  beforeAll(async () => {
    payload = await getPayload({ config: await config })
    me = (await payload.create({ collection: 'users', data: { email: `ps-${stamp}@example.com`, password: 'x-Test-12345', name: 'Me' } as any })) as User
    other = (await payload.create({ collection: 'users', data: { email: `ps2-${stamp}@example.com`, password: 'x-Test-12345', name: 'Other' } as any })) as User
    const acct = await payload.create({ collection: 'accounts', user: me, overrideAccess: false, data: { name: `Cash ${stamp}` } as any })
    rony = (await payload.create({ collection: 'people', user: me, overrideAccess: false, data: { name: `Rony ${stamp}` } as any })) as any
    const cats = await payload.find({ collection: 'categories', where: { type: { equals: 'expense' } }, limit: 1, user: me, overrideAccess: false })
    const inc = await payload.find({ collection: 'categories', where: { type: { equals: 'income' } }, limit: 1, user: me, overrideAccess: false })
    const add = (data: Record<string, unknown>) =>
      payload.create({ collection: 'transactions', user: me, overrideAccess: false, depth: 0, context: { skipEmbeddingHook: true }, data: { account: acct.id, ...data } as any })
    await add({ title: 'Loan', amount: '1000.00', date: '2026-09-15T06:00:00.000Z', type: 'expense', category: cats.docs[0].id, person: rony.id, note: 'private note' })
    await add({ title: 'Paid back', amount: '400.00', date: '2026-10-10T06:00:00.000Z', type: 'income', category: inc.docs[0].id, person: rony.id })
    await add({ title: 'Lunch he paid', amount: '150.00', date: '2026-10-20T06:00:00.000Z', type: 'expense', category: cats.docs[0].id, account: null, paidBy: rony.id })
  })

  afterAll(async () => {
    for (const u of [me, other]) {
      const where = { user: { equals: u.id } }
      await payload.delete({ collection: 'transactions', where, trash: true } as any)
      for (const c of ['people', 'accounts', 'user-settings'] as const) await payload.delete({ collection: c, where })
      await payload.delete({ collection: 'users', id: u.id })
    }
  })

  it('statement for a range: opening, rows with running balance, closing, today\'s balance; no private fields', async () => {
    const s = await query(me, { person: rony.id, from: '2026-10-01T00:00:00.000Z', to: '2026-10-31T23:59:59.999Z' })
    expect(s.person.name).toBe(`Rony ${stamp}`)
    expect(s.opening).toBe(-1000)
    expect(s.rows.map((r: any) => [r.title, r.effect, r.balance])).toEqual([
      ['Paid back', 400, -600],
      ['Lunch he paid', 150, -450],
    ])
    expect(s.closing).toBe(-450)
    expect(s.balance).toBe(-450)
    expect(JSON.stringify(s)).not.toContain('private note')
  })

  it("someone else's person is not found; signed-out is refused", async () => {
    expect(await query(other, { person: rony.id })).toBeNull()
    await expect(query(null, { person: rony.id })).rejects.toThrow(/Unauthorized/)
  })
})
