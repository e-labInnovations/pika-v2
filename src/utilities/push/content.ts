import type { Payload } from 'payload'
import type { User } from '@/payload-types'
import { localMidnight, localParts, userZone } from '../localMonth'
import { smsDigest, type SmsDigest } from '../sms/digest'
import { checkBalances } from '../balanceCheck'

/**
 * The numbers behind each scheduled push, shared by the notification text and its
 * picture (the picture endpoint recomputes them from the same key).
 */

export type UserPrefs = {
  timezone: string
  currency: string
  push: { digest: boolean; bills: boolean; balance: boolean; weekly: boolean; transactions: boolean }
}

export async function loadPrefs(payload: Payload, userId: string): Promise<UserPrefs> {
  const res = await payload.find({
    collection: 'user-settings',
    where: { user: { equals: userId } },
    limit: 1,
    depth: 0,
    context: { internal: true },
    select: { timezone: true, currency: true, pushNotifications: true },
  })
  const s = res.docs[0]
  const p = (s?.pushNotifications ?? {}) as Partial<UserPrefs['push']>
  // A switch never saved (null) counts as on, like its default.
  const on = (v: boolean | null | undefined) => v !== false
  return {
    timezone: userZone(s?.timezone as string | undefined),
    currency: String(s?.currency || 'INR').toUpperCase(),
    push: { digest: on(p.digest), bills: on(p.bills), balance: on(p.balance), weekly: on(p.weekly), transactions: on(p.transactions) },
  }
}

// ---- dates ---------------------------------------------------------------

export type DateKey = string // YYYY-MM-DD, local

export const dateKey = (y: number, m: number, d: number): DateKey =>
  `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`

export function parseDateKey(k: string): { y: number; m: number; d: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(k)
  if (!m) return null
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]
  const t = new Date(Date.UTC(y, mo - 1, d))
  return t.getUTCMonth() === mo - 1 && t.getUTCDate() === d ? { y, m: mo, d } : null
}

export function addDays(k: DateKey, days: number): DateKey {
  const p = parseDateKey(k)!
  const t = new Date(Date.UTC(p.y, p.m - 1, p.d + days))
  return dateKey(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate())
}

/** First instant of local day `k`. */
export function dayStart(k: DateKey, tz: string): Date {
  const p = parseDateKey(k)!
  return localMidnight(p.y, p.m, p.d, tz)
}

/** Local date, hour, minute and weekday (0 = Sunday) of `now` in `tz`. */
export function localClock(now: Date, tz: string): { date: DateKey; hour: number; minute: number; weekday: number } {
  const p = localParts(now, tz)
  const hm = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: 'numeric', minute: 'numeric', hourCycle: 'h23' })
    .formatToParts(now)
    .reduce<Record<string, string>>((a, x) => ((a[x.type] = x.value), a), {})
  return {
    date: dateKey(p.y, p.m, p.d),
    hour: Number(hm.hour),
    minute: Number(hm.minute),
    weekday: new Date(Date.UTC(p.y, p.m - 1, p.d)).getUTCDay(),
  }
}

/** ISO week id (`2026-W52`) of local date `k`. */
export function isoWeek(k: DateKey): string {
  const p = parseDateKey(k)!
  const t = new Date(Date.UTC(p.y, p.m - 1, p.d))
  const day = t.getUTCDay() || 7
  t.setUTCDate(t.getUTCDate() + 4 - day)
  const yearStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1))
  const week = Math.ceil(((t.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7)
  return `${t.getUTCFullYear()}-W${String(week).padStart(2, '0')}`
}

const dayLabel = (k: DateKey) => {
  const p = parseDateKey(k)!
  return new Date(Date.UTC(p.y, p.m - 1, p.d)).toLocaleDateString('en-IN', { timeZone: 'UTC', day: 'numeric', month: 'short' })
}

// ---- money ---------------------------------------------------------------

const SYMBOL: Record<string, string> = { INR: '₹', USD: '$', EUR: '€', GBP: '£' }

/** "₹1,234.50" for notification text (the phone's font has the symbols). */
export function money(amount: number | string, currency: string): string {
  const n = typeof amount === 'number' ? amount : parseFloat(amount) || 0
  const frac = Math.round(Math.abs(n) * 100) % 100 ? 2 : 0
  const s = Math.abs(n).toLocaleString('en-IN', { minimumFractionDigits: frac, maximumFractionDigits: frac })
  return `${n < 0 ? '-' : ''}${SYMBOL[currency] ?? `${currency} `}${s}`
}

const units = (v: unknown) => Math.round((parseFloat(String(v ?? '')) || 0) * 100)

// ---- digest --------------------------------------------------------------

export type DigestContent = SmsDigest

export async function digestContent(payload: Payload, userId: string): Promise<DigestContent> {
  const user = (await payload.findByID({ collection: 'users', id: userId, depth: 0 })) as User
  return smsDigest(payload, user)
}

// ---- bills ---------------------------------------------------------------

export type BillsContent = {
  date: DateKey
  label: string
  items: { id: string; title: string; amount: string | null; type: string | null }[]
  /** Sum of the expense amounts, 2 decimals. */
  total: string
}

/** Reminders falling due on local day `date` (not archived, not already ticked off). */
export async function billsContent(payload: Payload, userId: string, tz: string, date: DateKey): Promise<BillsContent> {
  const from = dayStart(date, tz).toISOString()
  const to = new Date(dayStart(addDays(date, 1), tz).getTime() - 1).toISOString()
  const inRange = { greater_than_equal: from, less_than_equal: to }
  const res = await payload.find({
    collection: 'reminders',
    where: {
      and: [
        { user: { equals: userId } },
        { archived: { not_equals: true } },
        {
          or: [
            { nextDueDate: inRange },
            { and: [{ nextDueDate: { exists: false } }, { date: inRange }] },
          ],
        },
      ],
    },
    sort: 'title',
    limit: 50,
    depth: 0,
    select: { title: true, amount: true, type: true, completedDates: true },
  })
  const items = res.docs
    .filter((r) => !(r.completedDates ?? []).some((c) => c?.date && c.date >= from && c.date <= to))
    .map((r) => ({ id: String(r.id), title: String(r.title ?? 'Bill'), amount: (r.amount as string) || null, type: (r.type as string) || null }))
  const total = items.filter((i) => i.type !== 'income').reduce((s, i) => s + units(i.amount), 0)
  return { date, label: dayLabel(date), items, total: (total / 100).toFixed(2) }
}

// ---- balance -------------------------------------------------------------

export type BalanceContent = {
  account: { id: string; name: string }
  bankBalance: number
  pikaBalance: number
  difference: number
  matched: boolean
  asOf: string
  firstOffAt: string | null
  pending: number
}

export async function balanceContent(payload: Payload, userId: string, accountId: string): Promise<BalanceContent | null> {
  const [check] = await checkBalances(payload, userId, [accountId])
  if (!check) return null
  const account = await payload
    .find({ collection: 'accounts', where: { and: [{ id: { equals: accountId } }, { user: { equals: userId } }] }, limit: 1, depth: 0, select: { name: true } })
    .then((r) => r.docs[0])
  if (!account) return null
  return {
    account: { id: accountId, name: String(account.name ?? 'Account') },
    bankBalance: check.bankBalance,
    pikaBalance: check.pikaBalance,
    difference: check.difference,
    matched: check.matched,
    asOf: check.asOf,
    firstOffAt: check.firstOffAt,
    pending: check.pending,
  }
}

// ---- weekly --------------------------------------------------------------

export type WeeklyContent = {
  /** Last local day of the week (the Sunday). */
  end: DateKey
  label: string
  total: number
  previousTotal: number
  count: number
  /** Biggest first; the tail folded into "Other". */
  categories: { name: string; amount: number; color: string | null }[]
}

const WEEKLY_BARS = 5

/** Your own share of the expenses in the 7 local days ending `end`, by category, and the week before. */
export async function weeklyContent(payload: Payload, userId: string, tz: string, end: DateKey): Promise<WeeklyContent> {
  const start = addDays(end, -6)
  const range = (a: DateKey, b: DateKey) => ({
    greater_than_equal: dayStart(a, tz).toISOString(),
    less_than: dayStart(addDays(b, 1), tz).toISOString(),
  })
  const query = (r: ReturnType<typeof range>) =>
    payload.find({
      collection: 'transactions',
      where: { and: [{ user: { equals: userId } }, { type: { equals: 'expense' } }, { date: r }] },
      pagination: false,
      depth: 0,
      select: { amount: true, shares: true, category: true },
    })
  const [week, before] = await Promise.all([query(range(start, end)), query(range(addDays(start, -7), addDays(end, -7)))])
  const own = (t: { amount?: unknown; shares?: { amount?: unknown }[] | null }) =>
    units(t.amount) - (t.shares ?? []).reduce((s, x) => s + units(x.amount), 0)

  const byCat = new Map<string, number>()
  for (const t of week.docs) {
    const c = t.category == null ? '' : String(typeof t.category === 'object' ? t.category.id : t.category)
    byCat.set(c, (byCat.get(c) ?? 0) + own(t))
  }
  const ids = [...byCat.keys()].filter(Boolean)
  const cats = ids.length
    ? await payload.find({ collection: 'categories', where: { id: { in: ids } }, limit: ids.length, depth: 0, select: { name: true, color: true, bgColor: true } })
    : null
  const catOf = new Map((cats?.docs ?? []).map((c) => [String(c.id), c]))
  const sorted = [...byCat.entries()]
    .filter(([, v]) => v > 0)
    .map(([id, v]) => {
      const c = catOf.get(id)
      return { name: String(c?.name ?? 'Uncategorised'), amount: v, color: ((c?.bgColor || c?.color) as string) || null }
    })
    .sort((a, b) => b.amount - a.amount)
  const top = sorted.slice(0, WEEKLY_BARS)
  const rest = sorted.slice(WEEKLY_BARS).reduce((s, c) => s + c.amount, 0)
  if (rest > 0) top.push({ name: 'Other', amount: rest, color: null })

  return {
    end,
    label: `${dayLabel(start)} – ${dayLabel(end)}`,
    total: sorted.reduce((s, c) => s + c.amount, 0) / 100,
    previousTotal: before.docs.reduce((s, t) => s + own(t), 0) / 100,
    count: week.docs.length,
    categories: top.map((c) => ({ ...c, amount: c.amount / 100 })),
  }
}
