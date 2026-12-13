import { describe, expect, it } from 'vitest'
import { computeYearWrap, type WrapTx } from '@/utilities/yearWrap'

const TZ = 'Asia/Kolkata'
const categories = [
  { id: 'food', name: 'Food', parent: null, icon: 'utensils', color: '#f00' },
  { id: 'rest', name: 'Restaurants', parent: 'food', icon: 'chef-hat', color: '#f80' },
  { id: 'travel', name: 'Travel', parent: null, icon: 'plane', color: '#00f' },
  { id: 'bills', name: 'Bills', parent: null, icon: 'receipt', color: '#0f0' },
  { id: 'salary', name: 'Salary', parent: null, icon: 'wallet', color: '#0a0' },
]
const people = [{ id: 'rony', name: 'Rony' }, { id: 'meera', name: 'Meera' }]
let n = 0
const t = (p: Partial<WrapTx>): WrapTx => ({
  id: `t${++n}`, type: 'expense', amount: 100, date: '2026-03-10T06:00:00.000Z', title: 'X',
  category: 'bills', person: null, paidBy: null, shares: [], source: 'manual', ...p,
})

describe('computeYearWrap', () => {
  const txs: WrapTx[] = [
    t({ type: 'income', amount: 50000, category: 'salary', title: 'Salary', date: '2026-01-31T05:00:00.000Z' }),
    // 2026-01-31 20:00 UTC is 1 Feb in IST: counts in February.
    t({ amount: 3000, category: 'rest', title: 'Paragon', date: '2026-01-31T20:00:00.000Z', shares: [{ person: 'rony', amount: 1000 }] }),
    t({ amount: 400, category: 'rest', title: 'paragon ', date: '2026-02-03T08:00:00.000Z', source: 'sms' }),
    t({ amount: 250, category: 'food', title: 'Paragon', date: '2026-02-10T08:00:00.000Z', person: 'rony', source: 'sms' }),
    t({ amount: 9000, category: 'travel', title: 'Flight to Delhi', date: '2026-02-20T08:00:00.000Z' }),
    t({ amount: 1200, category: 'bills', title: 'Electricity', date: '2026-03-10T06:00:00.000Z', paidBy: 'meera' }),
    t({ type: 'transfer', amount: 20000, category: null, title: 'To savings', date: '2026-03-11T06:00:00.000Z' }),
  ]
  const now = new Date('2026-03-31T12:00:00.000Z')
  const w = computeYearWrap(txs, { year: 2026, timeZone: TZ, now, categories, people })

  it('totals: spent and earned without transfers, savings rate, counts', () => {
    expect(w.totals).toEqual({ spent: 13850, earned: 50000, saved: 36150, savingsRate: 0.723, transactions: 7, fromSms: 2 })
  })

  it('top categories roll subcategories up to their parent, biggest first', () => {
    expect(w.topCategories.map((c) => [c.name, c.amount])).toEqual([['Travel', 9000], ['Food', 3650], ['Bills', 1200]])
    expect(w.topCategories[0].share).toBeCloseTo(9000 / 13850, 3)
  })

  it('months in local time; biggest spending month', () => {
    expect(w.months.find((m) => m.month === 1)!.spent).toBe(0)
    expect(w.months.find((m) => m.month === 2)!.spent).toBe(12650)
    expect(w.biggestMonth).toEqual({ month: 2, name: 'February', spent: 12650 })
  })

  it('most frequent payee by normalised title; biggest single expense', () => {
    expect(w.topPayee).toEqual({ title: 'Paragon', count: 3, amount: 3650 })
    expect(w.biggestExpense).toMatchObject({ title: 'Flight to Delhi', amount: 9000 })
  })

  it('top friend across tags, shares and paid-by', () => {
    expect(w.topFriend).toEqual({ id: 'rony', name: 'Rony', count: 2, amount: 1250 })
  })

  it('longest run of local days with no spending, up to today', () => {
    // Spending days (IST): Feb 1, 3, 10, 20, Mar 10. Jan 1 - Jan 31 is the longest gap (31 days).
    expect(w.noSpendStreak).toEqual({ days: 31, from: '2026-01-01', to: '2026-01-31' })
  })

  it('an empty year is all zeros and nulls', () => {
    const e = computeYearWrap([], { year: 2026, timeZone: TZ, now, categories, people })
    expect(e.totals.spent).toBe(0)
    expect(e.totals.savingsRate).toBeNull()
    expect([e.biggestMonth, e.topPayee, e.topFriend, e.biggestExpense]).toEqual([null, null, null, null])
    expect(e.topCategories).toEqual([])
  })
})
