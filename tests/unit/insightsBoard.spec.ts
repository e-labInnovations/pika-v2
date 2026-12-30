import { describe, it, expect } from 'vitest'
import { computeInsightsBoard, fetchWindow, parseRange, payeeKey, type BoardInput, type BoardRow } from '@/utilities/insightsBoard'

// India is UTC+5:30. December 2026 in India, compared with November.
const DEC = { from: new Date('2026-11-30T18:30:00.000Z'), to: new Date('2026-12-31T18:29:59.999Z') }
const NOV = { from: new Date('2026-10-31T18:30:00.000Z'), to: new Date('2026-11-30T18:29:59.999Z') }
const NOW = new Date('2026-12-20T06:00:00.000Z')

let n = 0
const row = (r: Partial<BoardRow> & Pick<BoardRow, 'type' | 'amount' | 'date'>): BoardRow => ({
  id: String(++n),
  title: '',
  category: null,
  account: null,
  person: null,
  shares: [],
  ...r,
})

const rows: BoardRow[] = [
  // Sat 5 Dec, 10:00 India
  row({ type: 'expense', amount: 300, date: '2026-12-05T04:30:00.000Z', title: 'Swiggy 123', category: 'pizza', account: 'bank' }),
  // 6 Dec at exactly 00:00 India: entered by hand without a time
  row({ type: 'expense', amount: 100, date: '2026-12-05T18:30:00.000Z', title: 'Milk', category: 'groceries', account: 'wallet' }),
  row({ type: 'income', amount: 50000, date: '2026-12-10T05:00:00.000Z', title: 'Salary', account: 'bank' }),
  row({ type: 'transfer', amount: 1000, date: '2026-12-10T06:00:00.000Z', title: 'To wallet', account: 'bank' }),
  // Sat 12 Dec, 20:00 India: paid for a friend, another friend's share
  row({ type: 'expense', amount: 400, date: '2026-12-12T14:30:00.000Z', title: 'Dinner', category: 'pizza', account: 'bank', person: 'p1', shares: [{ person: 'p2', amount: 150 }] }),
  row({ type: 'income', amount: 400, date: '2026-12-15T05:00:00.000Z', title: 'Back from Asha', person: 'p1', account: 'bank' }),
  // November
  row({ type: 'expense', amount: 1000, date: '2026-11-05T05:00:00.000Z', title: 'Swiggy 99', category: 'pizza', account: 'bank' }),
  row({ type: 'expense', amount: 200, date: '2026-11-10T05:00:00.000Z', title: 'Milk', category: 'groceries', account: 'wallet' }),
  // Last December
  row({ type: 'expense', amount: 700, date: '2025-12-03T05:00:00.000Z', title: 'Gift', category: 'groceries', account: 'bank' }),
]

const input = (over: Partial<BoardInput> = {}): BoardInput => ({
  ...DEC,
  compare: NOV,
  now: NOW,
  timeZone: 'Asia/Kolkata',
  rows,
  firstDate: '2025-06-01T05:00:00.000Z',
  priorPayees: new Set([payeeKey({ person: null, title: 'Swiggy 7' }), payeeKey({ person: null, title: 'Milk' })]),
  categories: [
    { id: 'food', name: 'Food', parent: null, icon: 'utensils', color: '#f00' },
    { id: 'pizza', name: 'Pizza', parent: 'food', icon: null, color: null },
    { id: 'groceries', name: 'Groceries', parent: null, icon: 'cart', color: '#0f0' },
  ],
  accounts: [
    { id: 'bank', name: 'Bank' },
    { id: 'wallet', name: 'Wallet' },
  ],
  people: [
    { id: 'p1', name: 'Asha' },
    { id: 'p2', name: 'Ravi' },
  ],
  reminders: [
    { title: 'Netflix - AutoPay', amount: 500, recurrenceType: 'monthly', recurrencePeriod: 1, nextDueDate: '2026-12-28T06:30:00.000Z' },
    { title: 'Insurance', amount: 1200, recurrenceType: 'yearly', recurrencePeriod: 1, nextDueDate: null },
    { title: 'Maid', amount: 100, recurrenceType: 'weekly', recurrencePeriod: null, nextDueDate: null },
  ],
  balances: [-250, 100, -0.001],
  ...over,
})

describe('computeInsightsBoard', () => {
  const b = computeInsightsBoard(input())

  it('describes the period and the KPIs of both periods', () => {
    expect(b.period).toEqual({ from: DEC.from.toISOString(), to: DEC.to.toISOString(), days: 31, elapsedDays: 20, isCurrent: true })
    expect(b.compare).toEqual({ from: NOV.from.toISOString(), to: NOV.to.toISOString() })
    expect(b.kpis).toEqual({ spent: 800, received: 50400, net: 49600, savingsRate: 0.984, avgPerDay: 40, count: 6, moved: 1000 })
    expect(b.compareKpis).toEqual({ spent: 1200, received: 0, net: -1200, savingsRate: null, avgPerDay: 40, count: 2, moved: 0 })
  })

  it('gives 7 months of sparklines and 12 months of bars ending with the period', () => {
    expect(b.sparks.spent).toEqual([0, 0, 0, 0, 0, 1200, 800])
    expect(b.sparks.count).toEqual([0, 0, 0, 0, 0, 2, 6])
    expect(b.months).toHaveLength(12)
    expect(b.months[0].month).toBe('2026-01')
    expect(b.months[11]).toEqual({ month: '2026-12', out: 800, in: 50400, net: 49600, count: 6 })
  })

  it('paces a single month against the compare month and the usual', () => {
    expect(b.pace).not.toBeNull()
    const pace = b.pace!
    expect(pace.days).toHaveLength(20)
    expect(pace.days[4]).toEqual({ day: 5, cum: 300 })
    expect(pace.days[5]).toEqual({ day: 6, cum: 400 })
    expect(pace.days[19]).toEqual({ day: 20, cum: 800 })
    expect(pace.compareDays).toHaveLength(30)
    expect(pace.compareDays[9]).toEqual({ day: 10, cum: 1200 })
    expect(pace.projected).toBe(1240)
    // Jun..Nov: only November had spending (1200 / 6).
    expect(pace.usualTotal).toBe(200)
    expect(pace.usualDays).toHaveLength(31)
    expect(pace.usualDays[30]).toEqual({ day: 31, cum: 200 })
  })

  it('has no pace for a range that is not one calendar month', () => {
    const q = computeInsightsBoard(input({ from: new Date('2026-12-01T18:30:00.000Z'), compare: null }))
    expect(q.pace).toBeNull()
    expect(q.compareKpis).toBeNull()
    expect(q.movers).toEqual([])
    expect(q.categories.every((c) => c.compareAmount === null)).toBe(true)
  })

  it('compares the year with the last, nothing before the first data or in the future', () => {
    expect(b.yoy.year).toBe(2026)
    expect(b.yoy.months[11]).toEqual({ month: 12, thisYear: 800, lastYear: 700 })
    expect(b.yoy.months[0]).toEqual({ month: 1, thisYear: 0, lastYear: null })
    expect(b.yoy.months[5]).toEqual({ month: 6, thisYear: 0, lastYear: 0 })
    expect(b.yoy.thisYearToDate).toBe(2000)
    expect(b.yoy.lastYearToDate).toBe(700)
    const early = computeInsightsBoard(input({ now: new Date('2026-12-02T06:00:00.000Z') }))
    // Up to 2 Dec: last year's 3 Dec gift doesn't count yet.
    expect(early.yoy.lastYearToDate).toBe(0)
  })

  it('rolls categories up to the top level, with movers', () => {
    expect(b.categories).toEqual([
      { id: 'food', name: 'Food', icon: 'utensils', color: '#f00', bgColor: null, amount: 700, count: 2, compareAmount: 1000 },
      { id: 'groceries', name: 'Groceries', icon: 'cart', color: '#0f0', bgColor: null, amount: 100, count: 1, compareAmount: 200 },
    ])
    expect(b.movers).toEqual([{ id: 'food', name: 'Food', amount: 700, compareAmount: 1000, diff: -300 }])
  })

  it('ranks payees and finds new ones', () => {
    expect(b.payees).toEqual([
      { key: 'person:p1', name: 'Asha', personId: 'p1', amount: 400, count: 1 },
      { key: 'title:swiggy', name: 'Swiggy 123', personId: null, amount: 300, count: 1 },
      { key: 'title:milk', name: 'Milk', personId: null, amount: 100, count: 1 },
    ])
    expect(b.newPayees).toEqual([{ key: 'person:p1', name: 'Asha', firstDate: '2026-12-12T14:30:00.000Z' }])
    // No history before the period: nothing is "new".
    expect(computeInsightsBoard(input({ firstDate: '2026-12-05T04:30:00.000Z' })).newPayees).toEqual([])
  })

  it('maps spending to weekday × 3-hour slots, skipping entries without a time', () => {
    expect(b.heatmap.slots).toHaveLength(8)
    expect(b.heatmap.skipped).toBe(1)
    expect(b.heatmap.cells[5][3]).toBe(300) // Saturday 9-12
    expect(b.heatmap.cells[5][6]).toBe(400) // Saturday 18-21
    expect(b.heatmap.cells.flat().reduce((a, x) => a + x, 0)).toBe(700)
    expect(b.heatmap.busiest).toEqual({ weekday: 5, slot: 6, share: 0.571 })
  })

  it('splits spending by account', () => {
    expect(b.accounts).toEqual([
      { id: 'bank', name: 'Bank', amount: 700, count: 2 },
      { id: 'wallet', name: 'Wallet', amount: 100, count: 1 },
    ])
  })

  it('turns recurring bills into a monthly fixed cost', () => {
    expect(b.fixed.items).toEqual([
      { name: 'Netflix - AutoPay', amount: 500, nextDue: '2026-12-28T06:30:00.000Z' },
      { name: 'Maid', amount: 433.33, nextDue: null },
      { name: 'Insurance', amount: 100, nextDue: null },
    ])
    expect(b.fixed.total).toBe(1033.33)
    expect(b.fixed.count).toBe(3)
    // 800 over 20 days ≈ 1216.67 a month.
    expect(b.fixed.share).toBe(0.849)
  })

  it('sums money lent and got back, and what is still owed to you', () => {
    expect(b.people).toEqual({ lent: 550, gotBack: 400, open: 250, openPeople: 1 })
  })

  it('draws 182 days of spending ending today', () => {
    expect(b.calendar.days).toHaveLength(182)
    expect(b.calendar.days[0].day).toBe('2026-06-22')
    expect(b.calendar.days[181]).toEqual({ day: '2026-12-20', out: 0 })
    expect(b.calendar.days.find((d) => d.day === '2026-12-12')?.out).toBe(400)
    expect(b.calendar.noSpendDays).toBe(177)
    expect(b.calendar.longestNoSpendStreak).toBe(136) // 22 Jun – 4 Nov
    // Days before the first transaction are not no-spend days.
    const fresh = computeInsightsBoard(input({ firstDate: '2026-11-05T05:00:00.000Z' }))
    expect(fresh.calendar.noSpendDays).toBe(46 - 5)
  })

  it('handles a user with nothing at all', () => {
    const e = computeInsightsBoard(input({ rows: [], firstDate: null, reminders: [], balances: [] }))
    expect(e.kpis).toEqual({ spent: 0, received: 0, net: 0, savingsRate: null, avgPerDay: 0, count: 0, moved: 0 })
    expect(e.pace?.usualDays).toEqual([])
    expect(e.pace?.usualTotal).toBeNull()
    expect(e.yoy.months.every((m) => m.thisYear === null && m.lastYear === null)).toBe(true)
    expect(e.heatmap.busiest).toBeNull()
    expect(e.fixed).toEqual({ total: 0, count: 0, share: null, items: [] })
    expect(e.calendar.noSpendDays).toBe(0)
  })

  it('treats an unset (UTC) timezone as India', () => {
    expect(computeInsightsBoard(input({ timeZone: 'UTC' })).heatmap.skipped).toBe(1)
  })
})

describe('parseRange / fetchWindow', () => {
  it('rejects bad and too-long ranges', () => {
    expect(() => parseRange('nope', DEC.to.toISOString())).toThrow('Invalid')
    expect(() => parseRange(DEC.to.toISOString(), DEC.from.toISOString())).toThrow('Invalid')
    expect(() => parseRange('2025-01-01T00:00:00.000Z', DEC.to.toISOString())).toThrow('too long')
  })

  it('reads from 1 Jan last year to the period end', () => {
    const w = fetchWindow(DEC.from, DEC.to, NOW, 'Asia/Kolkata')
    expect(w.start.toISOString()).toBe('2024-12-31T18:30:00.000Z')
    expect(w.end.toISOString()).toBe(DEC.to.toISOString())
  })
})
