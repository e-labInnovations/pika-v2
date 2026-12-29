import type { Payload } from 'payload'
import { classifyPaybacks, paidByOf } from './calculatePersonBalance'
import { openSince, type LedgerItem } from './openSince'

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
]

function r(n: number) { return Math.round(n * 100) / 100 }

export type PersonActivity = {
  id: string
  name: string
  email: string | null
  phone: string | null
  description: string | null
  balance: number
  totalAmount: number
  totalTransactionCount: number
  expenseAmount: number
  expenseTransactionCount: number
  incomeAmount: number
  incomeTransactionCount: number
  averagePerTransaction: number
  highestTransaction: number
  lowestTransaction: number
  lastTransactionAt: string | null
  /** When the oldest item still making up a non-zero balance happened (see utilities/openSince). */
  openSince: string | null
}

export type MonthlyPeopleResult = {
  data: PersonActivity[]
  meta: {
    month: number
    year: number
    monthName: string
    totalExpenses: number
    totalIncome: number
  }
}

export async function calculateMonthlyPeople(
  payload: Payload,
  userId: string | number,
  month: number,
  year: number,
  timezone: string,
): Promise<MonthlyPeopleResult> {
  const localFmt = new Intl.DateTimeFormat('en-CA', { timeZone: timezone })

  const startUTC = new Date(Date.UTC(year, month - 1, 1))
  startUTC.setDate(startUTC.getDate() - 1)
  const endUTC = new Date(Date.UTC(year, month, 1))
  endUTC.setDate(endUTC.getDate() + 1)

  const [peopleResult, monthlyTxResult, allTimeTxResult] = await Promise.all([
    payload.find({
      collection: 'people',
      // Archived people too; dropped below unless active this month or money is still open.
      where: { user: { equals: userId } },
      limit: 500,
      depth: 0,
    }),
    payload.find({
      collection: 'transactions',
      where: {
        and: [
          { user: { equals: userId } },
          { isActive: { equals: true } },
          { type: { not_equals: 'transfer' } },
          { date: { greater_than_equal: startUTC.toISOString() } },
          { date: { less_than: endUTC.toISOString() } },
        ],
      },
      limit: 10000,
      depth: 0,
    }),
    payload.find({
      collection: 'transactions',
      where: {
        and: [
          { user: { equals: userId } },
          { isActive: { equals: true } },
          { type: { not_equals: 'transfer' } },
        ],
      },
      limit: 0,
      pagination: false,
      depth: 0,
      // Only what the balances and ledgers below read (not joins like outgoingLinks).
      select: { type: true, amount: true, date: true, person: true, paidBy: true, shares: true },
    }),
  ])

  // All-time balance per person, with the same split-payback rule as Person.balance
  const allTimeBalance: Record<string, number> = {}
  const lastTxAt: Record<string, string> = {}
  const personOf = (tx: (typeof allTimeTxResult.docs)[number]) =>
    typeof tx.person === 'string' ? tx.person : (tx.person as any)?.id
  // Links of paybacks (incomes and friend-paid expenses) too: they say which loan or share a payback settles.
  const { splitPaybackIds, links } = await classifyPaybacks(
    payload,
    allTimeTxResult.docs
      .filter((tx) => tx.type === 'income' && personOf(tx))
      .map((tx) => ({ id: String(tx.id), person: String(personOf(tx)) })),
    allTimeTxResult.docs
      .filter((tx) => paidByOf(tx))
      .map((tx) => ({ id: String(tx.id), person: String(paidByOf(tx)) })),
  )
  // Every person's ledger, for how long their balance has been open.
  const ledger: Record<string, LedgerItem[]> = {}
  const addItem = (personId: string, tx: (typeof allTimeTxResult.docs)[number], effect: number) =>
    (ledger[personId] ??= []).push({ transaction: String(tx.id), date: String(tx.date ?? ''), effect })

  for (const tx of allTimeTxResult.docs) {
    const personId = personOf(tx)
    if (!personId) continue

    const amount = parseFloat((tx.amount as string) || '0')
    if (!allTimeBalance[personId]) allTimeBalance[personId] = 0
    if (tx.type === 'income') {
      if (!splitPaybackIds.has(String(tx.id))) {
        allTimeBalance[personId] += amount
        addItem(personId, tx, amount)
      }
    }
    else if (tx.type === 'expense') {
      allTimeBalance[personId] -= amount
      addItem(personId, tx, -amount)
    }

    const date = tx.date as string
    if (date && (!lastTxAt[personId] || date > lastTxAt[personId])) {
      lastTxAt[personId] = date
    }
  }

  // Friends' shares of shared expenses: each share is money that person owes you
  for (const tx of allTimeTxResult.docs) {
    if (tx.type !== 'expense') continue
    for (const s of (tx.shares ?? []) as { person?: unknown; amount?: string }[]) {
      const sp = typeof s.person === 'string' ? s.person : (s.person as any)?.id
      if (!sp) continue
      allTimeBalance[sp] = (allTimeBalance[sp] ?? 0) - parseFloat(s.amount || '0')
      addItem(sp, tx, -parseFloat(s.amount || '0'))
      const date = tx.date as string
      if (date && (!lastTxAt[sp] || date > lastTxAt[sp])) lastTxAt[sp] = date
    }
  }

  // Expenses a friend paid for you: you owe them (same rule as Person.balance)
  for (const tx of allTimeTxResult.docs) {
    const payer = paidByOf(tx)
    if (!payer) continue
    allTimeBalance[payer] = (allTimeBalance[payer] ?? 0) + parseFloat((tx.amount as string) || '0')
    addItem(payer, tx, parseFloat((tx.amount as string) || '0'))
    const date = tx.date as string
    if (date && (!lastTxAt[payer] || date > lastTxAt[payer])) lastTxAt[payer] = date
  }

  // Monthly stats per person
  type MonthStats = {
    expenseSum: number; expenseCount: number
    incomeSum: number; incomeCount: number
    hi: number; lo: number
  }
  const monthly: Record<string, MonthStats> = {}
  const stat = (id: string) =>
    (monthly[id] ??= { expenseSum: 0, expenseCount: 0, incomeSum: 0, incomeCount: 0, hi: 0, lo: Infinity })
  const record = (s: MonthStats, amount: number) => {
    if (amount > s.hi) s.hi = amount
    if (amount < s.lo) s.lo = amount
  }

  for (const tx of monthlyTxResult.docs) {
    const localDate = localFmt.format(new Date(tx.date as string))
    const [y, m] = localDate.split('-').map(Number)
    if (y !== year || m !== month) continue

    // A share counts as spent on that person, like an expense tagged with them
    if (tx.type === 'expense') {
      for (const sh of (tx.shares ?? []) as { person?: unknown; amount?: string }[]) {
        const sp = typeof sh.person === 'string' ? sh.person : (sh.person as any)?.id
        if (!sp) continue
        const amt = parseFloat(sh.amount || '0')
        const s = stat(sp)
        s.expenseSum += amt; s.expenseCount++
        record(s, amt)
      }
    }

    // An expense a friend paid for you counts as received from them
    const payer = paidByOf(tx)
    if (payer) {
      const amt = parseFloat((tx.amount as string) || '0')
      const s = stat(payer)
      s.incomeSum += amt; s.incomeCount++
      record(s, amt)
    }

    const personId =
      typeof tx.person === 'string' ? tx.person : (tx.person as any)?.id
    if (!personId) continue

    const amount = parseFloat((tx.amount as string) || '0')
    const s = stat(personId)
    if (tx.type === 'expense') { s.expenseSum += amount; s.expenseCount++ }
    else if (tx.type === 'income') { s.incomeSum += amount; s.incomeCount++ }
    record(s, amount)
  }

  const data: PersonActivity[] = peopleResult.docs.map((person) => {
    const stats = monthly[person.id as string]
    const totalCount = stats ? stats.expenseCount + stats.incomeCount : 0
    const totalSum = stats ? stats.expenseSum + stats.incomeSum : 0

    return {
      id: person.id as string,
      name: (person as any).name,
      email: (person as any).email ?? null,
      phone: (person as any).phone ?? null,
      description: (person as any).description ?? null,
      balance: r(allTimeBalance[person.id as string] ?? 0),
      totalAmount: stats ? r(stats.incomeSum - stats.expenseSum) : 0,
      totalTransactionCount: totalCount,
      expenseAmount: stats ? r(stats.expenseSum) : 0,
      expenseTransactionCount: stats?.expenseCount ?? 0,
      incomeAmount: stats ? r(stats.incomeSum) : 0,
      incomeTransactionCount: stats?.incomeCount ?? 0,
      averagePerTransaction: totalCount > 0 ? r(totalSum / totalCount) : 0,
      highestTransaction: stats ? r(stats.hi) : 0,
      lowestTransaction: stats && stats.lo !== Infinity ? r(stats.lo) : 0,
      lastTransactionAt: lastTxAt[person.id as string] ?? null,
      openSince: ledger[person.id as string] ? openSince(ledger[person.id as string], links) : null,
    }
  })

  const archived = new Set(peopleResult.docs.filter((p) => (p as any).isActive === false).map((p) => p.id as string))
  for (let i = data.length - 1; i >= 0; i--) {
    const p = data[i]
    if (archived.has(p.id) && p.totalTransactionCount === 0 && Math.abs(p.balance) < 0.01) data.splice(i, 1)
  }
  data.sort((a, b) => b.totalTransactionCount - a.totalTransactionCount || Math.abs(b.totalAmount) - Math.abs(a.totalAmount))

  const totalExpenses = r(data.reduce((s, p) => s + p.expenseAmount, 0))
  const totalIncome = r(data.reduce((s, p) => s + p.incomeAmount, 0))

  return {
    data,
    meta: { month, year, monthName: MONTH_NAMES[month - 1], totalExpenses, totalIncome },
  }
}
