import type { Payload } from 'payload'
import type { User } from '@/payload-types'
import { localToUtc, zoneOf } from './mcp/time'

/**
 * A year in review ("Pika Wrapped"): totals, top categories, biggest month, most frequent
 * payee, biggest expense, the friend in most transactions, and the longest run of days
 * without spending. Days and months are the user's local ones. Spent = expenses as in the
 * other analytics (full amounts); transfers count only towards the number of transactions.
 */

export type WrapTx = {
  id: string
  type: string
  amount: number | string
  date: string
  title: string
  category: string | null
  person: string | null
  paidBy: string | null
  shares: { person: string; amount: number | string }[]
  source?: string | null
}

type CategoryRow = { id: string; name: string; parent: string | null; icon?: string | null; color?: string | null }

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
const num = (v: unknown) => parseFloat(String(v ?? '')) || 0
const r2 = (n: number) => Math.round(n * 100) / 100

const dayFormatters = new Map<string, Intl.DateTimeFormat>()
/** "YYYY-MM-DD" of an instant in `timeZone`. */
function localDay(iso: string | Date, timeZone: string): string {
  let f = dayFormatters.get(timeZone)
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
    dayFormatters.set(timeZone, f)
  }
  return f.format(new Date(iso))
}

const nextDay = (d: string) => {
  const t = new Date(`${d}T00:00:00.000Z`)
  t.setUTCDate(t.getUTCDate() + 1)
  return t.toISOString().slice(0, 10)
}

/** The wrap from the year's transactions (pure). */
export function computeYearWrap(
  txs: WrapTx[],
  opts: { year: number; timeZone: string; now?: Date; categories: CategoryRow[]; people: { id: string; name: string }[] },
) {
  const { year, timeZone } = opts
  const now = opts.now ?? new Date()
  const catById = new Map(opts.categories.map((c) => [c.id, c]))
  const topLevel = (id: string | null) => {
    let c = id ? catById.get(id) : undefined
    while (c?.parent && catById.has(c.parent)) c = catById.get(c.parent)
    return c
  }
  const personName = new Map(opts.people.map((p) => [p.id, p.name]))

  let spent = 0
  let earned = 0
  let fromSms = 0
  const months = MONTH_NAMES.map((_, i) => ({ month: i + 1, spent: 0, earned: 0 }))
  const byCategory = new Map<string, number>()
  const payees = new Map<string, { titles: Map<string, number>; count: number; amount: number }>()
  const friends = new Map<string, { count: number; amount: number }>()
  const spendDays = new Set<string>()
  let biggest: { title: string; amount: number; date: string } | null = null

  const friend = (id: string | null, amount: number, seen: Set<string>) => {
    if (!id || seen.has(id)) return
    seen.add(id)
    const f = friends.get(id) ?? { count: 0, amount: 0 }
    f.count += 1
    f.amount += amount
    friends.set(id, f)
  }

  for (const tx of txs) {
    const amount = num(tx.amount)
    const day = localDay(tx.date, timeZone)
    const month = Number(day.slice(5, 7))
    if (tx.source === 'sms') fromSms += 1
    if (tx.type === 'income') {
      earned += amount
      months[month - 1].earned += amount
    } else if (tx.type === 'expense') {
      spent += amount
      months[month - 1].spent += amount
      spendDays.add(day)
      const top = topLevel(tx.category)
      if (top) byCategory.set(top.id, (byCategory.get(top.id) ?? 0) + amount)
      const title = String(tx.title ?? '').trim()
      const key = title.toLowerCase().replace(/\s+/g, ' ')
      if (key) {
        const p = payees.get(key) ?? { titles: new Map(), count: 0, amount: 0 }
        p.count += 1
        p.amount += amount
        p.titles.set(title, (p.titles.get(title) ?? 0) + 1)
        payees.set(key, p)
      }
      if (!biggest || amount > biggest.amount) biggest = { title, amount: r2(amount), date: tx.date }
    }
    if (tx.type !== 'transfer') {
      // One count per transaction per friend; their amount is their share, or the whole amount when tagged / paid by them.
      const seen = new Set<string>()
      for (const s of tx.shares ?? []) friend(s.person, num(s.amount), seen)
      friend(tx.person, amount, seen)
      friend(tx.paidBy, amount, seen)
    }
  }

  const topCategories = [...byCategory.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([id, amount]) => {
      const c = catById.get(id)!
      return { id, name: c.name, icon: c.icon ?? null, color: c.color ?? null, amount: r2(amount), share: spent ? amount / spent : 0 }
    })

  const bestMonth = months.reduce((a, b) => (b.spent > a.spent ? b : a), months[0])
  const payee = [...payees.values()].sort((a, b) => b.count - a.count || b.amount - a.amount)[0]
  const topFriendEntry = [...friends.entries()].sort((a, b) => b[1].count - a[1].count || b[1].amount - a[1].amount)[0]

  // Longest run of days with no expense, from 1 Jan to today (or 31 Dec for a past year).
  const first = `${year}-01-01`
  const todayLocal = localDay(now, timeZone)
  const last = todayLocal < `${year}-12-31` ? todayLocal : `${year}-12-31`
  let streak: { days: number; from: string; to: string } | null = null
  let runStart: string | null = null
  let runLen = 0
  if (first <= last) {
    for (let d = first; d <= last; d = nextDay(d)) {
      if (spendDays.has(d)) {
        runStart = null
        runLen = 0
        continue
      }
      if (!runStart) runStart = d
      runLen += 1
      if (!streak || runLen > streak.days) streak = { days: runLen, from: runStart, to: d }
    }
  }

  return {
    year,
    totals: {
      spent: r2(spent),
      earned: r2(earned),
      saved: r2(earned - spent),
      savingsRate: earned > 0 ? Math.round(((earned - spent) / earned) * 1000) / 1000 : null,
      transactions: txs.length,
      fromSms,
    },
    months: months.map((m) => ({ ...m, spent: r2(m.spent), earned: r2(m.earned) })),
    topCategories,
    biggestMonth: bestMonth.spent > 0 ? { month: bestMonth.month, name: MONTH_NAMES[bestMonth.month - 1], spent: r2(bestMonth.spent) } : null,
    topPayee: payee
      ? { title: [...payee.titles.entries()].sort((a, b) => b[1] - a[1])[0][0], count: payee.count, amount: r2(payee.amount) }
      : null,
    biggestExpense: biggest,
    topFriend: topFriendEntry
      ? { id: topFriendEntry[0], name: personName.get(topFriendEntry[0]) ?? 'Someone', count: topFriendEntry[1].count, amount: r2(topFriendEntry[1].amount) }
      : null,
    noSpendStreak: streak,
  }
}

const idOf = (v: unknown): string | null => (v == null ? null : String(typeof v === 'object' ? (v as { id: unknown }).id : v))

/** The signed-in user's wrap for `year` (their own transactions, categories and people only). */
export async function yearWrap(payload: Payload, user: User, year: number) {
  const settings = (
    await payload.find({ collection: 'user-settings', where: { user: { equals: user.id } }, limit: 1, depth: 0, overrideAccess: true })
  ).docs[0] as { timezone?: string | null; currency?: string | null } | undefined
  const timeZone = zoneOf(settings?.timezone)
  const from = localToUtc(year, 1, 1, 0, 0, 0, timeZone).toISOString()
  const to = new Date(localToUtc(year + 1, 1, 1, 0, 0, 0, timeZone).getTime() - 1).toISOString()
  const own = { user, overrideAccess: false as const, pagination: false as const, depth: 0, context: { skipBalance: true } }
  const [txRes, catRes, peopleRes] = await Promise.all([
    payload.find({
      collection: 'transactions',
      where: { and: [{ date: { greater_than_equal: from } }, { date: { less_than_equal: to } }] },
      ...own,
    }),
    payload.find({ collection: 'categories', ...own }),
    payload.find({ collection: 'people', ...own }),
  ])
  const txs: WrapTx[] = txRes.docs.map((d: any) => ({
    id: String(d.id),
    type: d.type,
    amount: d.amount,
    date: d.date,
    title: d.title ?? '',
    category: idOf(d.category),
    person: idOf(d.person),
    paidBy: idOf(d.paidBy),
    shares: (d.shares ?? []).map((s: any) => ({ person: idOf(s.person)!, amount: s.amount })).filter((s: any) => s.person),
    source: d.source ?? null,
  }))
  const wrap = computeYearWrap(txs, {
    year,
    timeZone,
    categories: catRes.docs.map((c: any) => ({ id: String(c.id), name: c.name, parent: idOf(c.parent), icon: c.icon, color: c.color })),
    people: peopleRes.docs.map((p: any) => ({ id: String(p.id), name: p.name })),
  })
  return { ...wrap, currency: settings?.currency ?? null, timezone: timeZone }
}
