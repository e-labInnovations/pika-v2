import type { Payload, Where } from 'payload'
import { toLocalWhere } from './searchSummary'

/**
 * Exact per-day and per-month totals for the History list. The app sends the same
 * `where` it lists with, plus the date range it has loaded, so a day split across
 * pages (or a month only partly scrolled) still shows its full totals.
 *
 * Days and months are the user's local calendar days (timezone setting).
 * out = expenses, in = income, moved = transfers between own accounts, all counted
 * in full (as the list's own day summary does).
 */
export type Totals = { count: number; out: number; in: number; moved: number }
export type HistoryTotals = {
  /** "2026-12-24" → totals, only days with transactions. */
  days: ({ day: string } & Totals)[]
  /** "2026-12" → totals, only months with transactions. */
  months: ({ month: string } & Totals)[]
}

/** Widest range one call may ask for, so a bad client can't load everything twice. */
const MAX_RANGE_MS = 400 * 24 * 60 * 60 * 1000

const r2 = (n: number) => Math.round(n * 100) / 100

export async function historyTotals(
  payload: Payload,
  userId: string,
  where: Record<string, unknown> | null | undefined,
  from: string,
  to: string,
  timeZone: string,
): Promise<HistoryTotals> {
  const start = new Date(from)
  const end = new Date(to)
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) {
    throw new Error('Invalid date range')
  }
  if (end.getTime() - start.getTime() > MAX_RANGE_MS) throw new Error('Date range too long')

  // Always the user's own rows, whatever the client sent.
  const scoped: Where = {
    and: [
      { user: { equals: userId } },
      { date: { greater_than_equal: start.toISOString() } },
      { date: { less_than_equal: end.toISOString() } },
      ...(where && Object.keys(where).length ? [toLocalWhere(where)] : []),
    ],
  }
  const res = await payload.find({
    collection: 'transactions',
    where: scoped,
    pagination: false,
    depth: 0,
    select: { type: true, amount: true, amountValue: true, date: true },
  })

  // A timezone never set is stored as UTC; the app's users are in India.
  const zone = !timeZone || timeZone === 'UTC' ? 'Asia/Kolkata' : timeZone
  const dayOf = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })

  const days = new Map<string, Totals>()
  const months = new Map<string, Totals>()
  const add = (map: Map<string, Totals>, key: string, type: unknown, amount: number) => {
    let b = map.get(key)
    if (!b) map.set(key, (b = { count: 0, out: 0, in: 0, moved: 0 }))
    b.count++
    if (type === 'income') b.in += amount
    else if (type === 'transfer') b.moved += amount
    else b.out += amount
  }
  for (const t of res.docs) {
    const amount = typeof t.amountValue === 'number' ? t.amountValue : Number(t.amount) || 0
    const day = dayOf.format(new Date(t.date as string))
    add(days, day, t.type, amount)
    add(months, day.slice(0, 7), t.type, amount)
  }
  const round = (b: Totals): Totals => ({ count: b.count, out: r2(b.out), in: r2(b.in), moved: r2(b.moved) })

  return {
    days: [...days].sort(([a], [b]) => a.localeCompare(b)).map(([day, b]) => ({ day, ...round(b) })),
    months: [...months].sort(([a], [b]) => a.localeCompare(b)).map(([month, b]) => ({ month, ...round(b) })),
  }
}
