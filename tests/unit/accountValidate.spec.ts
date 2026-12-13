import { describe, it, expect } from 'vitest'
import { Transactions } from '@/collections/Transactions'

// The account field's validator, called the way Payload does, with a request whose
// lookup returns only the user's own accounts.
const field = Transactions.fields.find((f) => 'name' in f && f.name === 'account') as any
const req = {
  t: (k: string) => k,
  user: { id: 'u1', collection: 'users' },
  payload: { collections: { accounts: {} }, db: { defaultIDType: 'text' }, logger: { error: () => {} } },
  payloadDataLoader: { find: async () => ({ docs: [{ id: 'mine' }] }) },
}
const run = (value: unknown, data: Record<string, unknown>) =>
  field.validate(value, { req, data, siblingData: data, user: req.user, operation: 'create', id: undefined, path: ['account'] })

describe('account field validation', () => {
  it("accepts the user's own account", async () => {
    expect(await run('mine', { type: 'expense' })).toBe(true)
  })

  it("rejects someone else's account", async () => {
    expect(await run('theirs', { type: 'expense' })).not.toBe(true)
  })

  it('needs an account unless a friend paid', async () => {
    expect(await run(null, { type: 'expense' })).toBe('Choose an account, or who paid.')
    expect(await run(null, { type: 'expense', paidBy: 'p1' })).toBe(true)
    expect(await run(null, { type: 'income', paidBy: 'p1' })).toBe('Choose an account, or who paid.')
  })
})
