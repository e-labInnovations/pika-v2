import type { Payload, PayloadRequest, Where } from 'payload'
import { sql } from '@payloadcms/db-postgres'
import { inTransaction } from './duplicates'
import { nameTokens, textSimilarity } from './similarity'

/**
 * Settings → Clean up → Categories: the user's own categories (the seeded ones belong
 * to the system user and are left alone) that are rarely used, and pairs that mean the
 * same thing ("Food" / "Food Order", "Grocery" / "Groceries").
 */

const DAY = 86_400_000
/** Not used for this long → offer to archive. */
const STALE_DAYS = 183
/** Fewer uses than this, on a category this old, → offer to archive. */
const RARE_USES = 3
const RARE_MIN_AGE_DAYS = 90
/** Brand-new categories are never flagged. */
const MIN_AGE_DAYS = 30
/** Names at least this similar mean the same thing. */
const SAME_MEANING = 0.8
/** Subcategories under different parents need more ("Food › Snacks" / "Travel › Snacks" is rare). */
const SAME_MEANING_OTHER_PARENT = 0.9
/** "Other", "Misc"… exist under every parent on purpose. */
const GENERIC = /^(other|others|misc|miscellaneous|general|default|uncategori[sz]ed)$/i
const MAX_PAIRS = 30

const idOf = (v: unknown): string | null =>
  v == null || v === '' ? null : String(typeof v === 'object' ? (v as { id: unknown }).id : v)

export type CleanupCategory = {
  id: string
  name: string
  type: string
  icon: string | null
  color: string | null
  bgColor: string | null
  parent: { id: string; name: string } | null
  /** Transactions in it (trash not counted). */
  count: number
  lastUsed: string | null
}

export type CategoryCleanup = {
  similar: { from: CleanupCategory; into: CleanupCategory; score: number }[]
  unused: (CleanupCategory & {
    reason: 'never-used' | 'not-recent' | 'rarely-used'
    /** Nothing points at it (transactions in the trash, budgets, subcategories), so it can be deleted. */
    canDelete: boolean
  })[]
}

type Db = { drizzle: { execute: (q: ReturnType<typeof sql>) => Promise<{ rows: Record<string, unknown>[] }> } }

/** Per category: transactions in use, last use, and all rows including the trash. */
async function usage(payload: Payload, userId: string) {
  const db = payload.db as unknown as Db
  const res = await db.drizzle.execute(sql`
    SELECT "category_id" AS id,
      count(*) FILTER (WHERE "deleted_at" IS NULL) AS used,
      count(*) AS total,
      max("date") FILTER (WHERE "deleted_at" IS NULL) AS last
    FROM "transactions" WHERE "user_id" = ${userId} AND "category_id" IS NOT NULL
    GROUP BY "category_id"`)
  return new Map(
    res.rows.map((r) => [
      String(r.id),
      { used: Number(r.used), total: Number(r.total), last: r.last ? new Date(r.last as string).toISOString() : null },
    ]),
  )
}

export async function categoryCleanup(payload: Payload, userId: string, now = new Date()): Promise<CategoryCleanup> {
  const base = { pagination: false as const, limit: 0, depth: 0, overrideAccess: true }
  const [cats, used, budgets, dismissed] = await Promise.all([
    payload.find({
      collection: 'categories',
      where: { user: { equals: userId } },
      select: { name: true, type: true, parent: true, icon: true, color: true, bgColor: true, isActive: true, createdAt: true },
      ...base,
    }),
    usage(payload, userId),
    payload.find({ collection: 'budgets', where: { user: { equals: userId } }, select: { category: true }, ...base }),
    payload.find({ collection: 'duplicate-dismissals', where: { user: { equals: userId } }, select: { kind: true, ids: true }, ...base }),
  ])
  const keptPairs = new Set<string>()
  const keptUnused = new Set<string>()
  for (const d of dismissed.docs) {
    const ids = (Array.isArray(d.ids) ? d.ids : []).map(String).sort()
    if (d.kind === 'categories' && ids.length === 2) keptPairs.add(ids.join('|'))
    if (d.kind === 'unused-category') ids.forEach((id) => keptUnused.add(id))
  }
  const budgeted = new Set(budgets.docs.map((b) => idOf(b.category)).filter(Boolean) as string[])
  const all = cats.docs
  const nameOf = new Map(all.map((c) => [String(c.id), c.name]))
  const hasChildren = new Set(all.map((c) => idOf(c.parent)).filter(Boolean) as string[])
  const info = (c: (typeof all)[number]): CleanupCategory => {
    const id = String(c.id)
    const u = used.get(id)
    const parentId = idOf(c.parent)
    return {
      id,
      name: c.name,
      type: String(c.type),
      icon: c.icon ?? null,
      color: c.color ?? null,
      bgColor: c.bgColor ?? null,
      parent: parentId ? { id: parentId, name: nameOf.get(parentId) ?? '' } : null,
      count: u?.used ?? 0,
      lastUsed: u?.last ?? null,
    }
  }
  // Subcategories of the user's own may sit under a system parent; name those too.
  const missingParents = [...new Set(all.map((c) => idOf(c.parent)).filter((p): p is string => !!p && !nameOf.has(p)))]
  if (missingParents.length) {
    const parents = await payload.find({ collection: 'categories', where: { id: { in: missingParents } }, select: { name: true }, ...base })
    for (const p of parents.docs) nameOf.set(String(p.id), p.name)
  }

  const active = all.filter((c) => c.isActive !== false)
  const ageDays = (c: (typeof all)[number]) => (now.getTime() - new Date(c.createdAt).getTime()) / DAY

  // (a) Rarely used.
  const unused: CategoryCleanup['unused'] = []
  for (const c of active) {
    const id = String(c.id)
    if (keptUnused.has(id) || hasChildren.has(id) || ageDays(c) < MIN_AGE_DAYS) continue
    const u = used.get(id)
    const count = u?.used ?? 0
    const lastAge = u?.last ? (now.getTime() - new Date(u.last).getTime()) / DAY : Infinity
    const reason =
      count === 0 ? 'never-used' : lastAge > STALE_DAYS ? 'not-recent' : count < RARE_USES && ageDays(c) >= RARE_MIN_AGE_DAYS ? 'rarely-used' : null
    if (!reason) continue
    unused.push({ ...info(c), reason, canDelete: !u?.total && !budgeted.has(id) })
  }

  // (b) Same meaning: same type and level (both top-level, or both subcategories).
  const vectors = new Map<string, Float32Array | null>()
  const similar: CategoryCleanup['similar'] = []
  for (let i = 0; i < active.length; i++) {
    for (let j = i + 1; j < active.length; j++) {
      const a = active[i]
      const b = active[j]
      if (a.type !== b.type || !idOf(a.parent) !== !idOf(b.parent)) continue
      if (keptPairs.has([String(a.id), String(b.id)].sort().join('|'))) continue
      const sameParent = idOf(a.parent) === idOf(b.parent)
      if (!sameParent && (GENERIC.test(nameTokens(a.name).join(' ')) || GENERIC.test(nameTokens(b.name).join(' ')))) continue
      const score = await textSimilarity(a.name, b.name, vectors)
      if (score < (sameParent ? SAME_MEANING : SAME_MEANING_OTHER_PARENT)) continue
      const [ia, ib] = [info(a), info(b)]
      // Merge the less used one into the more used one.
      const [from, into] = ia.count > ib.count || (ia.count === ib.count && ia.name.length < ib.name.length) ? [ib, ia] : [ia, ib]
      similar.push({ from, into, score: Math.round(score * 100) / 100 })
    }
  }
  similar.sort((x, y) => y.score - x.score)
  unused.sort((x, y) => x.count - y.count || x.name.localeCompare(y.name))
  return { similar: similar.slice(0, MAX_PAIRS), unused }
}

/**
 * Moves everything in `fromId` to `intoId` and deletes `fromId`, in one database
 * transaction on `req`: transactions (the trash too), reminders, budgets (dropped when
 * `into` already has one), subcategories, and pending SMS suggestions. Both must be the
 * user's own, of the same type and level.
 */
export async function mergeCategories(
  req: PayloadRequest,
  fromId: string,
  intoId: string,
): Promise<{ from: string; into: string; transactions: number; reminders: number; budgets: number; subcategories: number }> {
  const userId = idOf(req.user)
  if (!userId) throw new Error('Unauthorized')
  if (String(fromId) === String(intoId)) throw new Error('Pick two different categories.')
  const { payload } = req
  const own = { overrideAccess: true, depth: 0, req } as const

  return inTransaction(req, async () => {
    const found = await payload.find({
      collection: 'categories',
      where: { and: [{ user: { equals: userId } }, { id: { in: [String(fromId), String(intoId)] } }] },
      limit: 2,
      ...own,
    })
    const from = found.docs.find((c) => String(c.id) === String(fromId))
    const into = found.docs.find((c) => String(c.id) === String(intoId))
    if (!from || !into) throw new Error('Category not found.')
    if (from.type !== into.type) throw new Error('Only categories of the same type can be merged.')
    if (!idOf(from.parent) !== !idOf(into.parent))
      throw new Error('Merge a subcategory into another subcategory, or a main category into another main category.')

    const mine = (extra: Where): Where => ({ and: [{ user: { equals: userId } }, extra] })
    const tx = await payload.update({
      collection: 'transactions',
      where: mine({ category: { equals: from.id } }),
      data: { category: into.id },
      trash: true,
      context: { skipPush: true },
      ...own,
    })
    if (tx.errors?.length) throw new Error(tx.errors[0].message)

    const rem = await payload.update({
      collection: 'reminders',
      where: mine({ category: { equals: from.id } }),
      data: { category: into.id },
      ...own,
    })
    if (rem.errors?.length) throw new Error(rem.errors[0].message)

    const [fromBudgets, intoBudgets] = await Promise.all([
      payload.find({ collection: 'budgets', where: mine({ category: { equals: from.id } }), pagination: false, limit: 0, ...own }),
      payload.find({ collection: 'budgets', where: mine({ category: { equals: into.id } }), limit: 1, ...own }),
    ])
    for (const [i, b] of fromBudgets.docs.entries()) {
      if (intoBudgets.docs.length || i > 0) await payload.delete({ collection: 'budgets', id: b.id, ...own })
      else await payload.update({ collection: 'budgets', id: b.id, data: { category: into.id }, ...own })
    }

    const kids = await payload.update({
      collection: 'categories',
      where: mine({ parent: { equals: from.id } }),
      data: { parent: into.id },
      ...own,
    })
    if (kids.errors?.length) throw new Error(kids.errors[0].message)

    // Pending SMS whose prefill picked the merged category.
    const sms = await payload.find({
      collection: 'captured-sms',
      where: mine({ status: { equals: 'pending' } }),
      pagination: false,
      limit: 0,
      select: { suggestion: true },
      ...own,
    })
    for (const s of sms.docs) {
      const sug = s.suggestion as { category?: string | null; picks?: { category?: string }[] } | null
      if (!sug || !JSON.stringify(sug).includes(String(from.id))) continue
      const next = {
        ...sug,
        ...(sug.category === String(from.id) ? { category: String(into.id) } : {}),
        ...(sug.picks ? { picks: sug.picks.map((p) => (p.category === String(from.id) ? { ...p, category: String(into.id) } : p)) } : {}),
      }
      await payload.update({ collection: 'captured-sms', id: s.id, data: { suggestion: next }, ...own })
    }

    await payload.delete({ collection: 'categories', id: from.id, ...own })
    return {
      from: String(from.id),
      into: String(into.id),
      transactions: tx.docs.length,
      reminders: rem.docs.length,
      budgets: fromBudgets.docs.length,
      subcategories: kids.docs.length,
    }
  })
}

/**
 * "Keep": one id keeps a rarely used category off the list; two ids mark a suggested
 * pair as meant to be separate.
 */
export async function keepCategories(payload: Payload, userId: string, ids: string[]): Promise<boolean> {
  const list = [...new Set(ids.map(String))]
  if (list.length < 1 || list.length > 2) throw new Error('Pick one category, or the two of a pair.')
  const own = await payload.find({
    collection: 'categories',
    where: { and: [{ user: { equals: userId } }, { id: { in: list } }] },
    limit: 2,
    depth: 0,
    overrideAccess: true,
  })
  if (own.docs.length !== list.length) throw new Error('Category not found.')
  await payload.create({
    collection: 'duplicate-dismissals',
    data: { user: userId, kind: list.length === 1 ? 'unused-category' : 'categories', ids: list },
    overrideAccess: true,
  })
  return true
}
