import { describe, expect, it } from 'vitest'
import { buildStatement, statementEntries } from '@/utilities/personStatement'

const tx = (id: string, type: string, amount: number, date: string, title = id) => ({ id, type, amount, date, title })

describe('statementEntries', () => {
  it('turns each balance rule into a signed entry (negative: they owe you more)', () => {
    const entries = statementEntries({
      tagged: [tx('lend', 'expense', 500, '2026-10-01'), tx('back', 'income', 200, '2026-10-05'), tx('old', 'income', 50, '2026-10-06')],
      splitPaybackIds: new Set(['old']),
      shares: [{ transaction: 'dinner', title: 'Dinner', amount: 300, date: '2026-10-03' }],
      paidFor: [{ transaction: 'lunch', title: 'Lunch', amount: 120, date: '2026-10-04' }],
    })
    const byId = Object.fromEntries(entries.map((e) => [e.transaction, e]))
    expect(byId.lend).toMatchObject({ effect: -500, kind: 'lent' })
    expect(byId.back).toMatchObject({ effect: 200, kind: 'received' })
    expect(byId.old).toMatchObject({ effect: 0, kind: 'settled_share' })
    expect(byId.dinner).toMatchObject({ effect: -300, kind: 'share', title: 'Dinner' })
    expect(byId.lunch).toMatchObject({ effect: 120, kind: 'paid_for_you' })
  })
})

describe('buildStatement', () => {
  const entries = [
    { transaction: 'a', title: 'A', date: '2026-08-10T10:00:00.000Z', effect: -1000, kind: 'lent' as const },
    { transaction: 'b', title: 'B', date: '2026-10-02T10:00:00.000Z', effect: 300, kind: 'received' as const },
    { transaction: 'c', title: 'C', date: '2026-10-20T10:00:00.000Z', effect: -200, kind: 'share' as const },
    { transaction: 'd', title: 'D', date: '2026-11-05T10:00:00.000Z', effect: 100, kind: 'paid_for_you' as const },
  ]

  it('opening balance from before the range, rows oldest first with a running balance, closing at the end', () => {
    const s = buildStatement(entries, '2026-10-01T00:00:00.000Z', '2026-10-31T23:59:59.999Z')
    expect(s.opening).toBe(-1000)
    expect(s.rows.map((r) => [r.transaction, r.balance])).toEqual([['b', -700], ['c', -900]])
    expect(s.closing).toBe(-900)
    expect(s.totals).toEqual({ owed_more: 200, paid_back: 300 })
  })

  it('no range: everything, opening 0, closing = balance', () => {
    const s = buildStatement(entries)
    expect(s.opening).toBe(0)
    expect(s.rows).toHaveLength(4)
    expect(s.closing).toBe(-800)
  })
})
