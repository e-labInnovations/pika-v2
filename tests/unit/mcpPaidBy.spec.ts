import { describe, it, expect } from 'vitest'
import { buildData } from '@/utilities/mcp/transactions'
import type { Ctx } from '@/utilities/mcp/context'

const ctx: Ctx = {
  userId: 'u1',
  timezone: 'Asia/Kolkata',
  currency: 'INR',
  accounts: [{ id: 'a1', name: 'Federal' }],
  categories: [{ id: 'c1', name: 'Food', parent: 'Food & Drinks', type: 'expense' }],
  tags: [],
  people: [{ id: 'p1', name: 'Ashar' }],
} as unknown as Ctx

const lunch = { title: 'Lunch', amount: 200, date: '2026-12-06 13:00', type: 'expense' as const, category: 'Food' }

describe('MCP paid_by', () => {
  it('a friend-paid expense needs no account', () => {
    const { data, errors } = buildData({ ...lunch, paid_by: 'Ashar' } as never, ctx)
    expect(errors).toEqual([])
    expect(data.paidBy).toBe('p1')
    expect(data.account ?? null).toBeNull()
  })

  it('needs an account or a payer', () => {
    expect(buildData(lunch as never, ctx).errors).toContain('account or paid_by is required.')
  })

  it('a payer only on expenses', () => {
    const { errors } = buildData({ ...lunch, type: 'income', paid_by: 'Ashar', account: 'Federal' } as never, ctx)
    expect(errors).toContain('Only expenses can be paid by a friend.')
  })

  it('paid_by "" clears the payer on update', () => {
    expect(buildData({ paid_by: '' } as never, ctx, {}, true).data).toEqual({ paidBy: null })
  })
})
