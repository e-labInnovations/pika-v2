import { commitTransaction, initTransaction, killTransaction, type Payload, type PayloadRequest } from 'payload'
import type { Transaction } from '../../payload-types'
import { textSimilarity } from './similarity'

/**
 * Settings → Clean up → Duplicates: the same payment recorded twice somewhere in the
 * last year, usually a bank SMS (or statement import) and a hand entry for it.
 *
 * The rule builds on findPossibleDuplicates (utilities/duplicates.ts), which checks one
 * new entry against a two-hour window. Two of the user's transactions of the same type
 * and amount are the same payment when:
 * - they carry the same bank reference (externalRef), or
 * - they were recorded within 20 minutes of each other, or
 * - one is from the bank (SMS / import) and the other by hand, within 2 hours, or
 * - one is from the bank and the other by hand, within 2 days, with similar titles, or
 * - both by hand (or both from the bank), within 2 hours, with near-identical titles.
 * The 2-day reach is only for bank + hand pairs because a hand entry is often typed the
 * next day, while daily habits (₹20 tea) of one kind sit a day apart and must stay quiet.
 *
 * Never grouped: two different bank references, transfers that aren't between the same
 * two accounts in the same direction, parts of one split SMS, transactions linked to
 * each other (repaid, returned…), and pairs the user answered "Not duplicates" for.
 */

const HOUR = 60 * 60_000
const SAME_MOMENT_MS = 20 * 60_000
const CLOSE_MS = 2 * HOUR
const FAR_MS = 48 * HOUR
/** Bank payee vs hand title ("SWIGGY" / "Swiggy lunch"), as findPossibleDuplicates uses. */
const SIMILAR_TITLE = 0.6
/** Two entries of the same kind need titles that say the same thing. */
const SAME_TITLE = 0.9
const MAX_GROUPS = 50
const MAX_GROUP_SIZE = 6

type Ref = { id: string; name?: string | null } | string | null | undefined
const idOf = (v: unknown): string | null =>
  v == null || v === '' ? null : String(typeof v === 'object' ? (v as { id: unknown }).id : v)
const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`)
const cents = (v: unknown) => Math.round((parseFloat(String(v ?? '')) || 0) * 100)
const fromBank = (source: unknown) => source === 'sms' || source === 'import'

export type DuplicateItem = {
  id: string
  title: string
  amount: string
  date: string
  type: string
  /** 'sms' (bank SMS or statement import) or 'hand'. */
  source: 'sms' | 'hand'
  account: { id: string; name: string } | null
  toAccount: { id: string; name: string } | null
  category: { id: string; name: string; icon: string | null; color: string | null; bgColor: string | null } | null
  person: { id: string; name: string } | null
  tags: number
  note: string | null
  externalRef: string | null
}

export type DuplicateGroup = {
  /** Stable for the same set of transactions. */
  key: string
  /** Why these look like one payment. */
  reason: 'reference' | 'same-time' | 'sms-and-hand' | 'similar-title'
  items: DuplicateItem[]
}

type Row = {
  id: string
  title: string
  date: string
  at: number
  type: string
  cents: number
  bank: boolean
  account: string | null
  toAccount: string | null
  externalRef: string | null
}

/** Pairs of the user's transactions that must stay separate. */
async function separatePairs(payload: Payload, userId: string): Promise<{ pairs: Set<string>; splitOf: Map<string, string> }> {
  const base = { pagination: false as const, limit: 0, depth: 0, overrideAccess: true }
  const [links, dismissed, splits] = await Promise.all([
    payload.find({ collection: 'transaction-links', where: { user: { equals: userId } }, select: { from: true, to: true }, ...base }),
    payload.find({
      collection: 'duplicate-dismissals',
      where: { and: [{ user: { equals: userId } }, { kind: { equals: 'transactions' } }] },
      select: { ids: true },
      ...base,
    }),
    payload.find({
      collection: 'captured-sms',
      where: { and: [{ user: { equals: userId } }, { parts: { exists: true } }] },
      select: { parts: true },
      ...base,
    }),
  ])
  const pairs = new Set<string>()
  for (const l of links.docs) {
    const a = idOf(l.from)
    const b = idOf(l.to)
    if (a && b) pairs.add(pairKey(a, b))
  }
  for (const d of dismissed.docs) {
    const ids = Array.isArray(d.ids) ? d.ids.map(String) : []
    for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) pairs.add(pairKey(ids[i], ids[j]))
  }
  const splitOf = new Map<string, string>()
  for (const s of splits.docs) {
    const parts = (s.parts ?? []).map(idOf).filter(Boolean) as string[]
    if (parts.length > 1) for (const p of parts) splitOf.set(p, String(s.id))
  }
  return { pairs, splitOf }
}

/** Why a and b look like one payment, or null. Same type and amount already checked. */
async function sameReason(
  a: Row,
  b: Row,
  sim: (x: string, y: string) => Promise<number>,
): Promise<DuplicateGroup['reason'] | null> {
  if (a.externalRef && b.externalRef) return a.externalRef === b.externalRef ? 'reference' : null
  if (a.type === 'transfer' && (a.account !== b.account || a.toAccount !== b.toAccount)) return null
  const gap = Math.abs(a.at - b.at)
  if (gap <= SAME_MOMENT_MS) return 'same-time'
  const mixed = a.bank !== b.bank
  if (mixed && gap <= CLOSE_MS) return 'sms-and-hand'
  const reach = mixed ? FAR_MS : CLOSE_MS
  if (gap > reach || !a.title.trim() || !b.title.trim()) return null
  const s = await sim(a.title, b.title)
  return s >= (mixed ? SIMILAR_TITLE : SAME_TITLE) ? 'similar-title' : null
}

/**
 * Likely duplicate groups among the user's transactions of the last `months` months,
 * newest first. Titles are compared with MiniLM when it's available, by name otherwise.
 */
export async function duplicateGroups(
  payload: Payload,
  userId: string,
  { months = 12, now = new Date() }: { months?: number; now?: Date } = {},
): Promise<DuplicateGroup[]> {
  const since = new Date(now)
  since.setMonth(since.getMonth() - months)
  const [txs, { pairs, splitOf }] = await Promise.all([
    payload.find({
      collection: 'transactions',
      where: { and: [{ user: { equals: userId } }, { date: { greater_than_equal: since.toISOString() } }] },
      pagination: false,
      limit: 0,
      depth: 0,
      sort: 'date',
      overrideAccess: true,
      select: { title: true, amount: true, date: true, type: true, source: true, account: true, toAccount: true, externalRef: true },
    }),
    separatePairs(payload, userId),
  ])

  // Same type and amount, in date order.
  const buckets = new Map<string, Row[]>()
  for (const t of txs.docs) {
    const row: Row = {
      id: String(t.id),
      title: t.title ?? '',
      date: String(t.date),
      at: new Date(t.date).getTime(),
      type: String(t.type),
      cents: cents(t.amount),
      bank: fromBank(t.source),
      account: idOf(t.account),
      toAccount: idOf(t.toAccount),
      externalRef: t.externalRef?.trim() || null,
    }
    if (!Number.isFinite(row.at) || row.cents <= 0) continue
    const k = `${row.type}|${row.cents}`
    const list = buckets.get(k) ?? []
    list.push(row)
    buckets.set(k, list)
  }

  const vectors = new Map<string, Float32Array | null>()
  const sim = (x: string, y: string) => textSimilarity(x, y, vectors)
  const parent = new Map<string, string>()
  const find = (x: string): string => {
    const p = parent.get(x) ?? x
    if (p === x) return x
    const root = find(p)
    parent.set(x, root)
    return root
  }
  const edges: { a: string; reason: DuplicateGroup['reason'] }[] = []
  const rows = new Map<string, Row>()

  for (const list of buckets.values()) {
    if (list.length < 2) continue
    for (let i = 0; i < list.length; i++) {
      const a = list[i]
      for (let j = i + 1; j < list.length; j++) {
        const b = list[j]
        if (b.at - a.at > FAR_MS) break
        if (pairs.has(pairKey(a.id, b.id))) continue
        const split = splitOf.get(a.id)
        if (split && split === splitOf.get(b.id)) continue
        const reason = await sameReason(a, b, sim)
        if (!reason) continue
        rows.set(a.id, a)
        rows.set(b.id, b)
        const ra = find(a.id)
        const rb = find(b.id)
        if (ra !== rb) parent.set(ra, rb)
        edges.push({ a: a.id, reason })
      }
    }
  }
  if (!rows.size) return []

  const grouped = new Map<string, Row[]>()
  for (const r of rows.values()) {
    const root = find(r.id)
    const g = grouped.get(root) ?? []
    g.push(r)
    grouped.set(root, g)
  }
  // The strongest reason in a group wins: a shared reference, then timing, then titles.
  const ORDER: DuplicateGroup['reason'][] = ['reference', 'same-time', 'sms-and-hand', 'similar-title']
  const reasons = new Map<string, DuplicateGroup['reason']>()
  for (const e of edges) {
    const root = find(e.a)
    const prev = reasons.get(root)
    if (!prev || ORDER.indexOf(e.reason) < ORDER.indexOf(prev)) reasons.set(root, e.reason)
  }
  const groups = [...grouped.entries()]
    .map(([root, items]) => ({ root, items: items.sort((x, y) => x.at - y.at).slice(0, MAX_GROUP_SIZE) }))
    .sort((x, y) => y.items[y.items.length - 1].at - x.items[x.items.length - 1].at)
    .slice(0, MAX_GROUPS)

  const ids = groups.flatMap((g) => g.items.map((i) => i.id))
  const full = await payload.find({
    collection: 'transactions',
    where: { id: { in: ids } },
    pagination: false,
    limit: 0,
    depth: 1,
    overrideAccess: true,
    select: {
      title: true, amount: true, date: true, type: true, source: true, account: true, toAccount: true,
      category: true, person: true, tags: true, note: true, externalRef: true,
    },
  })
  const byId = new Map(full.docs.map((t) => [String(t.id), t]))
  const named = (v: Ref) => (v && typeof v === 'object' ? { id: String(v.id), name: v.name ?? '' } : null)

  return groups.map(({ root, items }) => ({
    key: items.map((i) => i.id).sort().join(','),
    reason: reasons.get(root) ?? 'same-time',
    items: items.flatMap((r) => {
      const t = byId.get(r.id)
      if (!t) return []
      const c = t.category && typeof t.category === 'object' ? t.category : null
      return [
        {
          id: r.id,
          title: t.title ?? '',
          amount: String(t.amount),
          date: String(t.date),
          type: String(t.type),
          source: fromBank(t.source) ? ('sms' as const) : ('hand' as const),
          account: named(t.account as Ref),
          toAccount: named(t.toAccount as Ref),
          category: c ? { id: String(c.id), name: c.name, icon: c.icon ?? null, color: c.color ?? null, bgColor: c.bgColor ?? null } : null,
          person: named(t.person as Ref),
          tags: Array.isArray(t.tags) ? t.tags.length : 0,
          note: t.note ?? null,
          externalRef: t.externalRef ?? null,
        },
      ]
    }),
  })).filter((g) => g.items.length > 1)
}

/** Runs `fn` inside the request's database transaction (one is started if needed). */
export async function inTransaction<T>(req: PayloadRequest, fn: () => Promise<T>): Promise<T> {
  const shouldCommit = await initTransaction(req)
  try {
    const out = await fn()
    if (shouldCommit) await commitTransaction(req)
    return out
  } catch (e) {
    if (shouldCommit) await killTransaction(req)
    throw e
  }
}

const unique = (ids: (string | null)[]) => [...new Set(ids.filter(Boolean) as string[])]

/**
 * Keeps `keepId` and moves the removed transactions to the trash, all in one database
 * transaction on `req` (whose user must own every row). What the kept one lacks is
 * copied over from the removed ones: note, person, bank reference, friends' shares;
 * tags and attachments are combined. Links (repaid, returned…) and captured SMS that
 * pointed at a removed one now point at the kept one.
 */
export async function mergeDuplicates(
  req: PayloadRequest,
  keepId: string,
  removeIds: string[],
): Promise<{ kept: string; removed: string[] }> {
  const userId = idOf(req.user)
  if (!userId) throw new Error('Unauthorized')
  const remove = unique(removeIds.map(String)).filter((id) => id !== String(keepId))
  if (!remove.length) throw new Error('Pick at least one other transaction to remove.')
  const { payload } = req

  return inTransaction(req, async () => {
    const found = await payload.find({
      collection: 'transactions',
      where: { and: [{ user: { equals: userId } }, { id: { in: [String(keepId), ...remove] } }] },
      pagination: false,
      limit: 0,
      depth: 0,
      overrideAccess: true,
      req,
    })
    const byId = new Map(found.docs.map((t) => [String(t.id), t]))
    const keep = byId.get(String(keepId))
    const gone = remove.map((id) => byId.get(id))
    if (!keep || gone.some((t) => !t)) throw new Error('Transaction not found.')
    const removed = gone as Transaction[]
    if (removed.some((t) => t.type !== keep.type)) throw new Error('Only transactions of the same type can be merged.')

    // Fill in what the kept one lacks.
    const data: Partial<Transaction> = {}
    const first = <K extends keyof Transaction>(k: K) => removed.map((t) => t[k]).find((v) => v != null && v !== '')
    if (!keep.note?.trim()) {
      const note = first('note')
      if (note) data.note = note as string
    }
    if (!idOf(keep.person)) {
      const person = removed.map((t) => idOf(t.person)).find(Boolean)
      if (person) data.person = person
    }
    if (!idOf(keep.category)) {
      const category = removed.map((t) => idOf(t.category)).find(Boolean)
      if (category) data.category = category
    }
    if (!keep.externalRef?.trim()) {
      const ref = first('externalRef')
      if (ref) data.externalRef = ref as string
    }
    const tags = unique([...(keep.tags ?? []), ...removed.flatMap((t) => t.tags ?? [])].map(idOf))
    if (tags.length !== (keep.tags ?? []).length) data.tags = tags
    const media = unique([...(keep.attachments ?? []), ...removed.flatMap((t) => t.attachments ?? [])].map(idOf))
    if (media.length !== (keep.attachments ?? []).length) data.attachments = media
    if (keep.type === 'expense' && !keep.shares?.length && !keep.paidBy) {
      const withShares = removed.find((t) => t.shares?.length && cents(t.amount) <= cents(keep.amount) && !t.paidBy)
      if (withShares) data.shares = withShares.shares!.map((s) => ({ person: idOf(s.person)!, amount: s.amount }))
    }
    if (Object.keys(data).length) {
      await payload.update({ collection: 'transactions', id: keep.id, data, depth: 0, overrideAccess: true, req })
    }

    // Links: point them at the kept one; drop any that would link it to itself or repeat one it has.
    const swap = (id: string | null) => (id && remove.includes(id) ? String(keep.id) : id)
    const links = await payload.find({
      collection: 'transaction-links',
      where: { and: [{ user: { equals: userId } }, { or: [{ from: { in: remove } }, { to: { in: remove } }] }] },
      pagination: false,
      limit: 0,
      depth: 0,
      overrideAccess: true,
      req,
    })
    const existing = await payload.find({
      collection: 'transaction-links',
      where: { and: [{ user: { equals: userId } }, { or: [{ from: { equals: keep.id } }, { to: { equals: keep.id } }] }] },
      pagination: false,
      limit: 0,
      depth: 0,
      overrideAccess: true,
      req,
    })
    const seen = new Set(existing.docs.map((l) => `${idOf(l.from)}|${idOf(l.to)}|${l.type}`))
    for (const l of links.docs) {
      const from = swap(idOf(l.from))
      const to = swap(idOf(l.to))
      const key = `${from}|${to}|${l.type}`
      if (!from || !to || from === to || seen.has(key)) {
        await payload.delete({ collection: 'transaction-links', id: l.id, overrideAccess: true, req })
        continue
      }
      seen.add(key)
      await payload.update({ collection: 'transaction-links', id: l.id, data: { from, to }, depth: 0, overrideAccess: true, req })
    }

    // Captured SMS that confirmed into (or duplicated) a removed one.
    const sms = await payload.find({
      collection: 'captured-sms',
      where: { and: [{ user: { equals: userId } }, { or: [{ transaction: { in: remove } }, { parts: { in: remove } }] }] },
      pagination: false,
      limit: 0,
      depth: 0,
      overrideAccess: true,
      req,
    })
    for (const s of sms.docs) {
      const parts = s.parts?.length ? unique(s.parts.map((p) => swap(idOf(p)))) : undefined
      await payload.update({
        collection: 'captured-sms',
        id: s.id,
        data: { transaction: swap(idOf(s.transaction)), ...(parts ? { parts } : {}) },
        depth: 0,
        overrideAccess: true,
        req,
      })
    }

    // To the trash (restorable from the admin panel), as deleting from the app does.
    await payload.update({
      collection: 'transactions',
      where: { id: { in: remove } },
      data: { deletedAt: new Date().toISOString() } as never,
      depth: 0,
      overrideAccess: true,
      req,
    })
    return { kept: String(keep.id), removed: remove }
  })
}

/** "Not duplicates": these transactions (the user's own) are separate payments. */
export async function dismissDuplicates(payload: Payload, userId: string, ids: string[]): Promise<boolean> {
  const list = unique(ids.map(String))
  if (list.length < 2) throw new Error('Pick at least two transactions.')
  const own = await payload.find({
    collection: 'transactions',
    where: { and: [{ user: { equals: userId } }, { id: { in: list } }] },
    limit: list.length,
    depth: 0,
    overrideAccess: true,
    select: { title: true },
  })
  if (own.docs.length !== list.length) throw new Error('Transaction not found.')
  await payload.create({
    collection: 'duplicate-dismissals',
    data: { user: userId, kind: 'transactions', ids: list },
    overrideAccess: true,
  })
  return true
}
