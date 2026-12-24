import type { Payload } from 'payload'
import type { HistoryNeighbour } from '../ai/user-history'

/**
 * One-tap alternatives shown with a pending SMS. A purpose pick replaces the title
 * and category ("Kuri", "Diesel for Home" for a friend paid for many things); a
 * category pick only the category. The label is derived when the card is drawn.
 */
export type SmsPick = { category: string; title?: string }
export type PicksKind = 'category' | 'purpose'

/** A past payment to the same payee (the loader returns them newest first). */
export type PastUse = {
  txId: string
  title: string
  category: string | null
  person: string | null
  date: string
  /** Found by the payee's name in its title / note, not by the SMS merchant or person. */
  byName?: boolean
}

export const MAX_PICKS = 3
export const PICK_LABEL_MAX = 24

/** At least this many different titles and categories make a non-person payee "multi-purpose". */
const MULTI_TITLES = 3
const MULTI_CATEGORIES = 2
const HISTORY_LIMIT = 50
/** Uses this recent count double: purposes change (a loan repaid, a new monthly kuri). */
const RECENT_MS = 90 * 24 * 3600_000

const idOf = (v: unknown): string | null =>
  v == null ? null : String(typeof v === 'object' ? (v as { id: string }).id : v)

const titleKey = (t: string) => t.trim().replace(/\s+/g, ' ').toLowerCase()

/**
 * Past transactions to this payee of the same type, newest first: those confirmed from
 * an SMS with the same merchant, plus (for a person) anything recorded against them,
 * including entries added by hand.
 */
export async function loadPayeeHistory(
  payload: Payload,
  userId: string,
  q: { merchantKey: string | null; personId: string | null; type: string },
): Promise<PastUse[]> {
  const byId = new Map<string, PastUse>()
  const add = (t: Record<string, unknown> | null | undefined) => {
    if (!t || typeof t !== 'object' || t.type !== q.type || !String(t.title ?? '').trim()) return
    const id = String(t.id)
    if (!byId.has(id))
      byId.set(id, {
        txId: id,
        title: String(t.title).trim(),
        category: idOf(t.category),
        person: idOf(t.person),
        date: String(t.date ?? ''),
      })
  }
  const [sms, personal] = await Promise.all([
    q.merchantKey
      ? payload.find({
          collection: 'captured-sms',
          where: {
            and: [{ user: { equals: userId } }, { merchantKey: { equals: q.merchantKey } }, { status: { equals: 'confirmed' } }],
          },
          sort: '-receivedAt',
          limit: HISTORY_LIMIT,
          depth: 1,
          select: { transaction: true },
        })
      : null,
    q.personId
      ? payload.find({
          collection: 'transactions',
          where: { and: [{ user: { equals: userId } }, { person: { equals: q.personId } }, { type: { equals: q.type } }] },
          sort: '-date',
          limit: HISTORY_LIMIT,
          depth: 0,
          select: { title: true, type: true, category: true, person: true, date: true },
        })
      : null,
  ])
  for (const d of sms?.docs ?? []) add(d.transaction as Record<string, unknown> | null)
  for (const t of personal?.docs ?? []) add(t as Record<string, unknown>)
  return [...byId.values()].sort((a, b) => b.date.localeCompare(a.date))
}

/** The payee's name as typed in hand-entered titles: "FAISAL -" → "faisal", "anshid98mm@o" → "anshid". */
export function payeeNameWord(merchant: string | null | undefined): string | null {
  const word = String(merchant ?? '').toLowerCase().match(/[a-z]+/)?.[0] ?? null
  return word && word.length >= 3 ? word : null
}

/** Whether a title or note names the payee (as a word: "ash" is not in "cash"). */
export function mentionsPayee(word: string, ...texts: (string | null | undefined)[]): boolean {
  const re = new RegExp(`(^|[^a-z])${word}([^a-z]|$)`, 'i')
  return texts.some((t) => !!t && re.test(t))
}

/**
 * Transactions of the same type naming the payee in their title or note ("Lent to
 * Faisal" typed by hand), for a payee paid for many things. SMS-confirmed ones are left
 * out: their note names their own merchant, which may only share a first name.
 */
export async function loadNamedHistory(
  payload: Payload,
  userId: string,
  q: { merchant: string | null; type: string },
): Promise<PastUse[]> {
  const word = payeeNameWord(q.merchant)
  if (!word) return []
  const res = await payload.find({
    collection: 'transactions',
    where: {
      and: [
        { user: { equals: userId } },
        { type: { equals: q.type } },
        { or: [{ source: { exists: false } }, { source: { not_equals: 'sms' } }] },
        { or: [{ title: { contains: word } }, { note: { contains: word } }] },
      ],
    },
    sort: '-date',
    limit: HISTORY_LIMIT,
    depth: 0,
    select: { title: true, note: true, category: true, person: true, date: true },
  })
  return res.docs
    .filter((t) => String(t.title ?? '').trim() && mentionsPayee(word, t.title as string, t.note as string))
    .map((t) => ({
      txId: String(t.id),
      title: String(t.title).trim(),
      category: idOf(t.category),
      person: idOf(t.person),
      date: String(t.date ?? ''),
      byName: true,
    }))
}

/** History plus the named entries not already in it, newest first. */
export function withNamed(history: PastUse[], named: PastUse[]): PastUse[] {
  const seen = new Set(history.map((h) => h.txId))
  return [...history, ...named.filter((n) => !seen.has(n.txId))].sort((a, b) => b.date.localeCompare(a.date))
}

/**
 * A payee whose last title says little about this payment: a person (lent, rent, a
 * share of a bill), or a shop used for many different things. A payee not saved on a
 * person but mostly paid with one picked ("MOHAMMED ASH" → Ashar) counts as a person.
 */
export function isMultiPurpose(all: PastUse[], isPerson: boolean): boolean {
  if (isPerson) return true
  const history = all.filter((h) => !h.byName)
  if (history.length && history.filter((h) => h.person).length * 2 >= history.length) return true
  const titles = new Set(history.map((h) => titleKey(h.title)))
  const cats = new Set(history.map((h) => h.category).filter(Boolean))
  return titles.size >= MULTI_TITLES && cats.size >= MULTI_CATEGORIES
}

/**
 * The person this payee is usually paid for, when at least half the payments name the
 * same one ("ABDUL LATHEEF" filed under Dad), the most recent breaking ties.
 */
export function usualPerson(history: PastUse[]): string | null {
  const counts = new Map<string, { n: number; first: number }>()
  history.forEach((h, i) => {
    if (!h.person) return
    const c = counts.get(h.person) ?? { n: 0, first: i }
    c.n += 1
    counts.set(h.person, c)
  })
  const [top] = [...counts].sort((a, b) => b[1].n - a[1].n || a[1].first - b[1].first)
  return top && top[1].n * 2 >= history.length ? top[0] : null
}

/**
 * How much one past use counts: double within 90 days before `at`. A use found only by
 * the payee's name counts a quarter: it fills empty chips, rarely outranks a real one.
 */
export function useWeight(h: Pick<PastUse, 'date' | 'byName'>, at?: Date | null): number {
  const age = at ? at.getTime() - Date.parse(h.date) : NaN
  const recent = age >= 0 && age <= RECENT_MS ? 2 : 1
  return h.byName ? recent / 4 : recent
}

/**
 * The category used most often, the most recent use breaking ties. Plain counts over the
 * payee's own uses: recency weighting and named uses made it worse in the replay.
 */
export function mostFrequentCategory(history: PastUse[]): string | null {
  const counts = new Map<string, { n: number; first: number }>()
  history.forEach((h, i) => {
    if (!h.category || h.byName) return
    const c = counts.get(h.category) ?? { n: 0, first: i }
    c.n += 1
    counts.set(h.category, c)
  })
  return [...counts].sort((a, b) => b[1].n - a[1].n || a[1].first - b[1].first)[0]?.[0] ?? null
}

/**
 * The payee's most common (title, category) pairs; history is newest first, and uses in
 * the 90 days before `at` count double. One chip per title: the same title filed under
 * two categories keeps its more common one.
 */
export function purposePicks(history: PastUse[], at?: Date | null, limit = MAX_PICKS): SmsPick[] {
  const groups = new Map<string, { pick: SmsPick; n: number; first: number }>()
  history.forEach((h, i) => {
    if (!h.category) return
    const key = `${titleKey(h.title)}|${h.category}`
    const g = groups.get(key) ?? { pick: { category: h.category, title: h.title }, n: 0, first: i }
    g.n += useWeight(h, at)
    groups.set(key, g)
  })
  const titles = new Set<string>()
  return [...groups.values()]
    .sort((a, b) => b.n - a.n || a.first - b.first)
    .filter((g) => !titles.has(titleKey(g.pick.title!)) && !!titles.add(titleKey(g.pick.title!)))
    .slice(0, limit)
    .map((g) => g.pick)
}

/**
 * Up to three categories, best first: the suggested one, then the payee's own
 * categories by use, then what transactions with similar titles were filed under.
 * `allowed` drops categories of another type or no longer usable.
 */
export function categoryPicks(
  suggested: string | null,
  history: PastUse[],
  neighbours: Pick<HistoryNeighbour, 'categoryId' | 'sim'>[],
  allowed: (id: string) => boolean,
  limit = MAX_PICKS,
): SmsPick[] {
  const out: string[] = []
  const push = (id: string | null) => {
    if (id && !out.includes(id) && allowed(id) && out.length < limit) out.push(id)
  }
  push(suggested)
  const counts = new Map<string, { n: number; first: number }>()
  history.forEach((h, i) => {
    if (!h.category) return
    const c = counts.get(h.category) ?? { n: 0, first: i }
    c.n += 1
    counts.set(h.category, c)
  })
  for (const [id] of [...counts].sort((a, b) => b[1].n - a[1].n || a[1].first - b[1].first)) push(id)
  const weights = new Map<string, number>()
  for (const n of neighbours) weights.set(n.categoryId, (weights.get(n.categoryId) ?? 0) + n.sim)
  for (const [id] of [...weights].sort((a, b) => b[1] - a[1])) push(id)
  return out.map((category) => ({ category }))
}

/** Chip text: the purpose's title, else the category name; never longer than a chip. */
export function pickLabel(pick: SmsPick, categoryName: string): string {
  const text = (pick.title ?? categoryName).trim().replace(/\s+/g, ' ')
  return text.length <= PICK_LABEL_MAX ? text : `${text.slice(0, PICK_LABEL_MAX - 1).trimEnd()}…`
}
