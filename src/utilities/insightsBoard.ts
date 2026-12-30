import type { Payload, Where } from 'payload'
import { calculateMonthlyPeople } from './calculateMonthlyPeople'
import { localMidnight, monthKey, shift, userZone } from './localMonth'
import { titleKey } from './recurring'

/**
 * The Insights board: one call with everything the app's liveboard-style analytics page
 * shows for a period (and an optional period to compare with). Days and months are the
 * user's local ones (timezone setting; unset/UTC = India). Amounts count in full, as in
 * the other analytics: out = expenses, in = income, moved = transfers. Only active
 * transactions count (as in the dashboard analytics). Ratios (savingsRate, shares) are
 * fractions 0..1, rounded to 3 places.
 *
 * `computeInsightsBoard` is pure (rows in, board out); `insightsBoard` fetches the rows.
 */

export type BoardRow = {
  id: string
  type: string
  amount: number
  date: string
  title: string
  category: string | null
  account: string | null
  person: string | null
  shares: { person: string; amount: number }[]
}

export type BoardCategory = {
  id: string
  name: string
  parent: string | null
  icon: string | null
  /** Icon colour (often white). */
  color: string | null
  /** Tile colour: what charts should draw the category with. */
  bgColor?: string | null
}

export type BoardReminder = {
  title: string
  amount: number
  recurrenceType: string | null
  recurrencePeriod: number | null
  nextDueDate: string | null
}

export type BoardInput = {
  from: Date
  to: Date
  compare: { from: Date; to: Date } | null
  now: Date
  timeZone: string
  /** Every active transaction the board needs (see `fetchWindow`), any type. */
  rows: BoardRow[]
  /** Date of the user's first active transaction ever; null when there is none. */
  firstDate: string | null
  /** Payee keys (see `payeeKey`) of expenses before `from`. */
  priorPayees: Set<string>
  categories: BoardCategory[]
  accounts: { id: string; name: string }[]
  people: { id: string; name: string }[]
  reminders: BoardReminder[]
  /** Every person's all-time balance (negative = they owe you). */
  balances: number[]
}

export type Kpis = {
  spent: number
  received: number
  net: number
  savingsRate: number | null
  avgPerDay: number
  count: number
  moved: number
}

/** Widest range one call may ask for (each of the period and the compare period). */
const MAX_RANGE_MS = 400 * 24 * 60 * 60 * 1000
const DAY = 86_400_000
const MOVER_MIN = 200
const SLOTS = ['0-3', '3-6', '6-9', '9-12', '12-15', '15-18', '18-21', '21-24']
const CALENDAR_DAYS = 182
const AVG_MONTH_DAYS = 365 / 12

const r2 = (n: number) => Math.round(n * 100) / 100
const r3 = (n: number) => Math.round(n * 1000) / 1000
const idOf = (v: unknown): string | null => (v == null ? null : String(typeof v === 'object' ? (v as { id: unknown }).id : v))

/** "YYYY-MM-DD" ↔ day number, for calendar arithmetic on local days. */
const dayNum = (d: string) => Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10))) / DAY
const dayStr = (n: number) => new Date(n * DAY).toISOString().slice(0, 10)
const daysIn = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate()

/** A payee: the person when set, else the title without numbers, dates and noise. */
export function payeeKey(t: { person: string | null; title: string }): string {
  if (t.person) return `person:${t.person}`
  const title = String(t.title ?? '').trim()
  return `title:${titleKey(title) || title.toLowerCase()}`
}

type Local = { day: string; hour: number; minute: number; second: number }

function localizer(timeZone: string) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
  return (d: Date | string): Local => {
    const p: Record<string, string> = {}
    for (const x of fmt.formatToParts(new Date(d))) p[x.type] = x.value
    return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) % 24, minute: Number(p.minute), second: Number(p.second) }
  }
}

/** Validates a range: real dates, end not before start, at most 400 days. */
export function parseRange(from: string, to: string): { from: Date; to: Date } {
  const start = new Date(from)
  const end = new Date(to)
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) throw new Error('Invalid date range')
  if (end.getTime() - start.getTime() > MAX_RANGE_MS) throw new Error('Date range too long')
  return { from: start, to: end }
}

/** The board from the fetched rows (pure). */
export function computeInsightsBoard(input: BoardInput) {
  const { from, to, compare, now } = input
  const zone = userZone(input.timeZone)
  const local = localizer(zone)
  const rows = input.rows.map((r) => ({ ...r, at: Date.parse(r.date), local: local(r.date) }))
  type Row = (typeof rows)[number]
  const within = (r: Row, a: Date, b: Date) => r.at >= a.getTime() && r.at <= b.getTime()
  const inPeriod = rows.filter((r) => within(r, from, to))
  const inCompare = compare ? rows.filter((r) => within(r, compare.from, compare.to)) : []
  const expenses = inPeriod.filter((r) => r.type === 'expense')

  const today = local(now).day
  const firstDay = input.firstDate ? local(input.firstDate).day : null
  const firstMonth = firstDay?.slice(0, 7) ?? null

  // ── Period
  const span = (a: Date, b: Date) => {
    const startDay = local(a).day
    const endDay = local(b).day
    const days = dayNum(endDay) - dayNum(startDay) + 1
    const isCurrent = now >= a && now <= b
    const elapsedDays = now > b ? days : now < a ? 0 : dayNum(today) - dayNum(startDay) + 1
    return { startDay, endDay, days, elapsedDays, isCurrent }
  }
  const p = span(from, to)
  const c = compare ? span(compare.from, compare.to) : null

  const kpisOf = (list: Row[], perDayOver: number): Kpis => {
    let spent = 0
    let received = 0
    let moved = 0
    for (const r of list) {
      if (r.type === 'income') received += r.amount
      else if (r.type === 'transfer') moved += r.amount
      else spent += r.amount
    }
    return {
      spent: r2(spent),
      received: r2(received),
      net: r2(received - spent),
      savingsRate: received > 0 ? r3((received - spent) / received) : null,
      avgPerDay: perDayOver > 0 ? r2(spent / perDayOver) : 0,
      count: list.length,
      moved: r2(moved),
    }
  }
  const kpis = kpisOf(inPeriod, p.elapsedDays)
  const compareKpis = c ? kpisOf(inCompare, c.elapsedDays) : null

  // ── Calendar months (any rows fetched, not only the period)
  const byMonth = new Map<string, { out: number; in: number; count: number }>()
  for (const r of rows) {
    const key = r.local.day.slice(0, 7)
    let b = byMonth.get(key)
    if (!b) byMonth.set(key, (b = { out: 0, in: 0, count: 0 }))
    b.count++
    if (r.type === 'income') b.in += r.amount
    else if (r.type === 'expense') b.out += r.amount
  }
  const endY = Number(p.endDay.slice(0, 4))
  const endM = Number(p.endDay.slice(5, 7))
  const monthsEnding = (n: number) =>
    Array.from({ length: n }, (_, i) => {
      const s = shift(endY, endM, i - n + 1)
      return monthKey(s.y, s.m)
    })
  const monthRow = (key: string) => {
    const b = byMonth.get(key) ?? { out: 0, in: 0, count: 0 }
    return { month: key, out: r2(b.out), in: r2(b.in), net: r2(b.in - b.out), count: b.count }
  }
  const months = monthsEnding(12).map(monthRow)
  const sparkMonths = monthsEnding(7).map(monthRow)
  const sparks = {
    spent: sparkMonths.map((m) => m.out),
    received: sparkMonths.map((m) => m.in),
    net: sparkMonths.map((m) => m.net),
    count: sparkMonths.map((m) => m.count),
  }

  // ── Month pace: only when the period is exactly one calendar month
  const startY = Number(p.startDay.slice(0, 4))
  const startM = Number(p.startDay.slice(5, 7))
  const oneMonth =
    p.startDay.endsWith('-01') && p.startDay.slice(0, 7) === p.endDay.slice(0, 7) && Number(p.endDay.slice(8)) === daysIn(startY, startM)
  let pace: {
    days: { day: number; cum: number }[]
    compareDays: { day: number; cum: number }[]
    usualDays: { day: number; cum: number }[]
    projected: number | null
    usualTotal: number | null
  } | null = null
  if (oneMonth) {
    const len = daysIn(startY, startM)
    // Spend per day of the month, for any month.
    const dailyOf = (key: string, n: number) => {
      const out = new Array<number>(n + 1).fill(0)
      for (const r of rows) if (r.type === 'expense' && r.local.day.startsWith(key)) out[Number(r.local.day.slice(8))] += r.amount
      return out
    }
    const cumulative = (daily: number[], upTo: number, map: (d: number) => number = (d) => d) => {
      const res: { day: number; cum: number }[] = []
      let sum = 0
      for (let d = 1; d <= upTo; d++) {
        sum += daily[map(d)] ?? 0
        res.push({ day: d, cum: r2(sum) })
      }
      return res
    }
    const daily = new Array<number>(len + 1).fill(0)
    for (const r of expenses) daily[Number(r.local.day.slice(8))] += r.amount
    const shown = p.elapsedDays
    const days = cumulative(daily, shown)

    let compareDays: { day: number; cum: number }[] = []
    if (c && compare && c.startDay.endsWith('-01')) {
      // The whole compare month, even when the KPIs compare only up to the same day:
      // the pace chart shows where last month ended up.
      const cy = Number(c.startDay.slice(0, 4))
      const cm = Number(c.startDay.slice(5, 7))
      const cn = daysIn(cy, cm)
      compareDays = cumulative(dailyOf(monthKey(cy, cm), cn), cn)
    } else if (c && compare) {
      const cDaily = new Array<number>(c.days + 1).fill(0)
      const start = dayNum(c.startDay)
      for (const r of inCompare) if (r.type === 'expense') cDaily[dayNum(r.local.day) - start + 1] += r.amount
      compareDays = cumulative(cDaily, c.elapsedDays)
    }

    // Usual: the previous six full months, each by day of the month (shorter months stay flat at their end).
    const prior = [1, 2, 3, 4, 5, 6]
      .map((i) => shift(startY, startM, -i))
      .filter((s) => firstMonth != null && monthKey(s.y, s.m) >= firstMonth)
      .map((s) => {
        const n = daysIn(s.y, s.m)
        const d = dailyOf(monthKey(s.y, s.m), n)
        const cum: number[] = [0]
        for (let i = 1; i <= n; i++) cum.push(cum[i - 1] + d[i])
        return { n, cum }
      })
    const usualDays = prior.length
      ? Array.from({ length: len }, (_, i) => ({
          day: i + 1,
          cum: r2(prior.reduce((s, m) => s + m.cum[Math.min(i + 1, m.n)], 0) / prior.length),
        }))
      : []
    const usualTotal = prior.length ? r2(prior.reduce((s, m) => s + m.cum[m.n], 0) / prior.length) : null
    const projected = p.isCurrent ? r2((kpis.spent / Math.max(1, p.elapsedDays)) * p.days) : now > to ? kpis.spent : null
    pace = { days, compareDays, usualDays, projected, usualTotal }
  }

  // ── Year vs year (spend)
  const year = endY
  const todayMonth = today.slice(0, 7)
  const spendOf = (key: string) => r2(byMonth.get(key)?.out ?? 0)
  const yoyValue = (y: number, m: number) => {
    const key = monthKey(y, m)
    if (key > todayMonth || firstMonth == null || key < firstMonth) return null
    return spendOf(key)
  }
  const cutoff = today < `${year}-12-31` ? today : `${year}-12-31`
  const toDate = (y: number) => {
    const first = `${y}-01-01`
    const last = `${y}${cutoff.slice(4)}`
    if (cutoff.slice(0, 4) !== String(year)) return 0 // the year hasn't started
    let sum = 0
    for (const r of rows) if (r.type === 'expense' && r.local.day >= first && r.local.day <= last) sum += r.amount
    return r2(sum)
  }
  const yoy = {
    year,
    months: Array.from({ length: 12 }, (_, i) => ({ month: i + 1, thisYear: yoyValue(year, i + 1), lastYear: yoyValue(year - 1, i + 1) })),
    thisYearToDate: toDate(year),
    lastYearToDate: toDate(year - 1),
  }

  // ── Categories, rolled up to the top level
  const catById = new Map(input.categories.map((x) => [x.id, x]))
  const topOf = (id: string | null) => {
    let cat = id ? catById.get(id) : undefined
    const seen = new Set<string>()
    while (cat?.parent && catById.has(cat.parent) && !seen.has(cat.id)) {
      seen.add(cat.id)
      cat = catById.get(cat.parent)
    }
    return cat ?? null
  }
  const sumByCategory = (list: Row[]) => {
    const m = new Map<string | null, { amount: number; count: number }>()
    for (const r of list) {
      if (r.type !== 'expense') continue
      const top = topOf(r.category)
      const key = top?.id ?? null
      const b = m.get(key) ?? { amount: 0, count: 0 }
      b.amount += r.amount
      b.count++
      m.set(key, b)
    }
    return m
  }
  const catNow = sumByCategory(inPeriod)
  const catThen = compare ? sumByCategory(inCompare) : null
  const catInfo = (id: string | null) => {
    const cat = id ? catById.get(id) : undefined
    return {
      id,
      name: cat?.name ?? 'No category',
      icon: cat?.icon ?? null,
      color: cat?.color ?? null,
      bgColor: cat?.bgColor ?? null,
    }
  }
  const categories = [...catNow]
    .map(([id, b]) => ({
      ...catInfo(id),
      amount: r2(b.amount),
      count: b.count,
      compareAmount: catThen ? r2(catThen.get(id)?.amount ?? 0) : null,
    }))
    .sort((a, b) => b.amount - a.amount)

  const movers = catThen
    ? [...new Set([...catNow.keys(), ...catThen.keys()])]
        .map((id) => {
          const amount = r2(catNow.get(id)?.amount ?? 0)
          const compareAmount = r2(catThen.get(id)?.amount ?? 0)
          return { id, name: catInfo(id).name, amount, compareAmount, diff: r2(amount - compareAmount) }
        })
        .filter((m) => Math.abs(m.diff) >= MOVER_MIN)
        .sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff))
        .slice(0, 4)
    : []

  // ── Payees
  const personName = new Map(input.people.map((x) => [x.id, x.name]))
  const payeeMap = new Map<string, { personId: string | null; titles: Map<string, number>; amount: number; count: number; first: string }>()
  for (const r of expenses) {
    const key = payeeKey(r)
    let b = payeeMap.get(key)
    if (!b) payeeMap.set(key, (b = { personId: r.person, titles: new Map(), amount: 0, count: 0, first: r.date }))
    const title = r.title.trim()
    if (title) b.titles.set(title, (b.titles.get(title) ?? 0) + 1)
    b.amount += r.amount
    b.count++
    if (r.date < b.first) b.first = r.date
  }
  const payeeName = (b: { personId: string | null; titles: Map<string, number> }) =>
    b.personId
      ? (personName.get(b.personId) ?? 'Someone')
      : ([...b.titles].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]))[0]?.[0] ?? 'Untitled')
  const payees = [...payeeMap]
    .sort((a, b) => b[1].amount - a[1].amount)
    .slice(0, 10)
    .map(([key, b]) => ({ key, name: payeeName(b), personId: b.personId, amount: r2(b.amount), count: b.count }))
  // With no history before the period, every payee would be "new".
  const hasHistory = input.firstDate != null && Date.parse(input.firstDate) < from.getTime()
  const newPayees = hasHistory
    ? [...payeeMap]
        .filter(([key]) => !input.priorPayees.has(key))
        .sort((a, b) => b[1].first.localeCompare(a[1].first))
        .slice(0, 10)
        .map(([key, b]) => ({ key, name: payeeName(b), firstDate: b.first }))
    : []

  // ── When you spend: Mon..Sun × 3-hour slots. Entries at exactly 00:00 have no time; skip them.
  const cells = Array.from({ length: 7 }, () => new Array<number>(8).fill(0))
  let skipped = 0
  let heatTotal = 0
  for (const r of expenses) {
    const { day, hour, minute, second } = r.local
    if (hour === 0 && minute === 0 && second === 0) {
      skipped++
      continue
    }
    const weekday = (new Date(dayNum(day) * DAY).getUTCDay() + 6) % 7
    cells[weekday][Math.floor(hour / 3)] += r.amount
    heatTotal += r.amount
  }
  let busiest: { weekday: number; slot: number; share: number } | null = null
  if (heatTotal > 0) {
    let best = { weekday: 0, slot: 0, v: -1 }
    cells.forEach((row, w) => row.forEach((v, s) => v > best.v && (best = { weekday: w, slot: s, v })))
    busiest = { weekday: best.weekday, slot: best.slot, share: r3(best.v / heatTotal) }
  }
  const heatmap = { slots: SLOTS, cells: cells.map((row) => row.map(r2)), busiest, skipped }

  // ── By account
  const accountName = new Map(input.accounts.map((x) => [x.id, x.name]))
  const accMap = new Map<string | null, { amount: number; count: number }>()
  for (const r of expenses) {
    const b = accMap.get(r.account) ?? { amount: 0, count: 0 }
    b.amount += r.amount
    b.count++
    accMap.set(r.account, b)
  }
  const accounts = [...accMap]
    .map(([id, b]) => ({ id, name: id ? (accountName.get(id) ?? 'Account') : 'No account', amount: r2(b.amount), count: b.count }))
    .sort((a, b) => b.amount - a.amount)

  // ── Fixed costs: active recurring expense reminders (bills, AutoPay mandates), per month
  const monthly = (rem: BoardReminder) => {
    const every = rem.recurrencePeriod && rem.recurrencePeriod > 0 ? rem.recurrencePeriod : 1
    const perMonth =
      rem.recurrenceType === 'yearly'
        ? rem.amount / 12
        : rem.recurrenceType === 'weekly'
          ? (rem.amount * 52) / 12
          : rem.recurrenceType === 'daily'
            ? rem.amount * AVG_MONTH_DAYS
            : rem.amount
    return perMonth / every
  }
  const fixedItems = input.reminders
    .filter((x) => x.amount > 0)
    .map((x) => ({ name: x.title, amount: r2(monthly(x)), nextDue: x.nextDueDate ?? null }))
    .sort((a, b) => b.amount - a.amount)
  const fixedTotal = r2(fixedItems.reduce((s, x) => s + x.amount, 0))
  const spentPerMonth = p.elapsedDays > 0 ? (kpis.spent / p.elapsedDays) * AVG_MONTH_DAYS : 0
  const fixed = {
    total: fixedTotal,
    count: fixedItems.length,
    share: spentPerMonth > 0 ? r3(fixedTotal / spentPerMonth) : null,
    items: fixedItems,
  }

  // ── People: lent (tagged expenses and friends' shares) and got back (tagged income) in the period;
  // open = what people owe you now, all time.
  let lent = 0
  let gotBack = 0
  for (const r of inPeriod) {
    if (r.type === 'expense') {
      if (r.person) lent += r.amount
      for (const s of r.shares) lent += s.amount
    } else if (r.type === 'income' && r.person) gotBack += r.amount
  }
  const owing = input.balances.filter((b) => b <= -0.01)
  const people = {
    lent: r2(lent),
    gotBack: r2(gotBack),
    open: r2(owing.reduce((s, b) => s - b, 0)),
    openPeople: owing.length,
  }

  // ── Spend calendar: 182 days ending with the period's end (not after today)
  const calEnd = dayNum(p.endDay < today ? p.endDay : today)
  const calStart = calEnd - CALENDAR_DAYS + 1
  const outByDay = new Map<string, number>()
  for (const r of rows) if (r.type === 'expense') outByDay.set(r.local.day, (outByDay.get(r.local.day) ?? 0) + r.amount)
  const calDays = Array.from({ length: CALENDAR_DAYS }, (_, i) => {
    const day = dayStr(calStart + i)
    return { day, out: r2(outByDay.get(day) ?? 0) }
  })
  // Days before the first transaction aren't "no spend" days.
  let noSpendDays = 0
  let longestNoSpendStreak = 0
  let run = 0
  for (const d of calDays) {
    if (firstDay == null || d.day < firstDay || d.out > 0) {
      run = 0
      continue
    }
    noSpendDays++
    run++
    if (run > longestNoSpendStreak) longestNoSpendStreak = run
  }

  return {
    period: { from: from.toISOString(), to: to.toISOString(), days: p.days, elapsedDays: p.elapsedDays, isCurrent: p.isCurrent },
    compare: compare ? { from: compare.from.toISOString(), to: compare.to.toISOString() } : null,
    kpis,
    compareKpis,
    sparks,
    pace,
    months,
    yoy,
    categories,
    movers,
    payees,
    newPayees,
    heatmap,
    accounts,
    fixed,
    people,
    calendar: { days: calDays, noSpendDays, longestNoSpendStreak },
  }
}

export type InsightsBoard = ReturnType<typeof computeInsightsBoard>

/**
 * The span of transactions the board reads: the period, 24 months for year-vs-year, 182 days for the calendar.
 * The compare range is read on its own (see `insightsBoard`), so a far-off compare range can't stretch this.
 */
export function fetchWindow(from: Date, to: Date, now: Date, timeZone: string) {
  const zone = userZone(timeZone)
  const local = localizer(zone)
  const end = local(to).day
  const y = Number(end.slice(0, 4))
  const m = Number(end.slice(5, 7))
  const lastYearStart = localMidnight(y - 1, 1, 1, zone)
  const firstMonth = shift(y, m, -11)
  const today = local(now).day
  const calEnd = end < today ? end : today
  const cal = dayStr(dayNum(calEnd) - CALENDAR_DAYS + 1)
  const calStart = localMidnight(Number(cal.slice(0, 4)), Number(cal.slice(5, 7)), Number(cal.slice(8, 10)), zone)
  const starts = [from, lastYearStart, localMidnight(firstMonth.y, firstMonth.m, 1, zone), calStart]
  // Year vs year shows this year up to today, even past the period's end.
  const yearEnd = new Date(localMidnight(y + 1, 1, 1, zone).getTime() - 1)
  const ends = [to, now < yearEnd ? now : yearEnd]
  return {
    start: new Date(Math.min(...starts.map((d) => d.getTime()))),
    end: new Date(Math.max(...ends.map((d) => d.getTime()))),
  }
}

const amountOf = (t: { amountValue?: unknown; amount?: unknown }) =>
  typeof t.amountValue === 'number' ? t.amountValue : parseFloat(String(t.amount ?? '')) || 0

/** The signed-in user's board. Every query is scoped to `userId`. */
export async function insightsBoard(
  payload: Payload,
  userId: string,
  args: { from: string; to: string; compareFrom?: string | null; compareTo?: string | null },
  timeZone: string,
  now: Date = new Date(),
): Promise<InsightsBoard> {
  const { from, to } = parseRange(args.from, args.to)
  if (!args.compareFrom !== !args.compareTo) throw new Error('Invalid compare range')
  const compare = args.compareFrom && args.compareTo ? parseRange(args.compareFrom, args.compareTo) : null
  const zone = userZone(timeZone)
  const window = fetchWindow(from, to, now, zone)
  const endDay = localizer(zone)(to).day

  const own = { user: { equals: userId } }
  const active = { isActive: { equals: true } }
  const txSelect = { type: true, amount: true, amountValue: true, date: true, title: true, category: true, account: true, person: true, shares: true } as const
  const between = (start: Date, end: Date) => ({
    and: [own, active, { date: { greater_than_equal: start.toISOString() } }, { date: { less_than_equal: end.toISOString() } }],
  })
  // The compare range is read on its own unless the window already holds it (each range is capped at 400 days).
  const compareOutside = compare && (compare.from < window.start || compare.to > window.end)
  const [txRes, compareRes, firstRes, remRes, peopleRes, monthPeople, sysRes] = await Promise.all([
    payload.find({ collection: 'transactions', where: between(window.start, window.end), pagination: false, depth: 0, select: txSelect }),
    compareOutside
      ? payload.find({ collection: 'transactions', where: between(compare.from, compare.to), pagination: false, depth: 0, select: txSelect })
      : null,
    payload.find({
      collection: 'transactions',
      where: { and: [own, active] },
      sort: 'date',
      limit: 1,
      depth: 0,
      select: { date: true },
    }),
    payload.find({
      collection: 'reminders',
      where: { and: [own, { archived: { not_equals: true } }, { isRecurring: { equals: true } }, { type: { equals: 'expense' } }] },
      pagination: false,
      depth: 0,
    }),
    payload.find({
      collection: 'people',
      where: own,
      pagination: false,
      depth: 0,
      select: { name: true },
      context: { skipBalance: true },
    }),
    calculateMonthlyPeople(payload, userId, Number(endDay.slice(5, 7)), Number(endDay.slice(0, 4)), zone),
    payload.find({ collection: 'users', where: { role: { equals: 'system' } }, limit: 100, depth: 0, select: { role: true } }),
  ])

  const seen = new Set<string>()
  const rows: BoardRow[] = [...txRes.docs, ...(compareRes?.docs ?? [])]
    .filter((t) => !seen.has(String(t.id)) && !!seen.add(String(t.id)))
    .map((t) => ({
      id: String(t.id),
      type: String(t.type ?? 'expense'),
      amount: amountOf(t),
      date: String(t.date),
      title: String(t.title ?? ''),
      category: idOf(t.category),
      account: idOf(t.account),
      person: idOf(t.person),
      shares: ((t.shares ?? []) as { person?: unknown; amount?: unknown }[])
        .map((s) => ({ person: idOf(s.person) ?? '', amount: parseFloat(String(s.amount ?? '')) || 0 }))
        .filter((s) => s.person),
    }))

  // Payees seen before the period, for "new payees": only the people in the period's expenses, and the
  // distinct titles of expenses with no person (titles are matched after `titleKey`, so not by the query).
  const before: Where[] = [own, active, { type: { equals: 'expense' } }, { date: { less_than: from.toISOString() } }]
  const periodPersons = [
    ...new Set(
      rows
        .filter((r) => r.type === 'expense' && r.person && Date.parse(r.date) >= from.getTime() && Date.parse(r.date) <= to.getTime())
        .map((r) => r.person as string),
    ),
  ]
  const [priorPersons, priorTitles] = await Promise.all([
    periodPersons.length
      ? payload.findDistinct({ collection: 'transactions', field: 'person', where: { and: [...before, { person: { in: periodPersons } }] }, depth: 0 })
      : null,
    payload.findDistinct({ collection: 'transactions', field: 'title', where: { and: [...before, { person: { exists: false } }] } }),
  ])
  const priorPayees = new Set([
    ...(priorPersons?.values ?? []).map((v) => idOf(v.person)).filter((x): x is string => !!x).map((person) => payeeKey({ person, title: '' })),
    ...priorTitles.values.map((v) => payeeKey({ person: null, title: String(v.title ?? '') })),
  ])

  // Categories the rows use, and their parents: the user's own and the system ones only.
  const sysIds = sysRes.docs.map((u) => u.id)
  const catOwner = { or: [{ user: { equals: userId } }, ...(sysIds.length ? [{ user: { in: sysIds } }] : [])] }
  const categories = new Map<string, BoardCategory>()
  let want = [...new Set(rows.map((r) => r.category).filter((x): x is string => !!x))]
  for (let depth = 0; want.length && depth < 4; depth++) {
    const res = await payload.find({ collection: 'categories', where: { and: [catOwner, { id: { in: want } }] }, pagination: false, depth: 0 })
    for (const cat of res.docs as any[]) {
      categories.set(String(cat.id), {
        id: String(cat.id),
        name: String(cat.name ?? ''),
        parent: idOf(cat.parent),
        icon: cat.icon ?? null,
        color: cat.color ?? null,
        bgColor: cat.bgColor ?? null,
      })
    }
    want = [...new Set([...categories.values()].map((x) => x.parent).filter((x): x is string => !!x && !categories.has(x)))]
  }

  const accountIds = [...new Set(rows.map((r) => r.account).filter((x): x is string => !!x))]
  const accRes = accountIds.length
    ? await payload.find({
        collection: 'accounts',
        where: { and: [own, { id: { in: accountIds } }] },
        pagination: false,
        depth: 0,
        select: { name: true },
      })
    : { docs: [] as { id: unknown; name?: unknown }[] }

  return computeInsightsBoard({
    from,
    to,
    compare,
    now,
    timeZone: zone,
    rows,
    firstDate: firstRes.docs[0]?.date ? String(firstRes.docs[0].date) : null,
    priorPayees,
    categories: [...categories.values()],
    accounts: accRes.docs.map((a) => ({ id: String(a.id), name: String(a.name ?? '') })),
    people: peopleRes.docs.map((x) => ({ id: String(x.id), name: String(x.name ?? '') })),
    reminders: remRes.docs.map((x) => ({
      title: String(x.title ?? ''),
      amount: parseFloat(String(x.amount ?? '')) || 0,
      recurrenceType: (x.recurrenceType as string | null) ?? null,
      recurrencePeriod: typeof x.recurrencePeriod === 'number' ? x.recurrencePeriod : null,
      nextDueDate: (x.nextDueDate as string | null) ?? null,
    })),
    balances: monthPeople.data.map((x) => x.balance),
  })
}
