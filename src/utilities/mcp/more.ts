import type { Payload, Where } from 'payload'
import type { User } from '@/payload-types'
import { calculateAccountBalance } from '../calculateAccountBalance'
import { calculateDashboard } from '../calculateDashboard'
import { calculatePersonBalance } from '../calculatePersonBalance'
import { budgetsOverview } from '../budgets'
import { calculateInsights } from '../insights'
import { confirmCapturedSms, dismissCapturedSms, markCapturedSmsDuplicate, undoAutoConfirmedSms, type ConfirmOverrides } from '../sms/confirm'
import { splitTransaction, type SmsPart } from '../sms/split'
import { loadContext, type Ctx } from './context'
import { makeResolver } from './resolve'
import { searchTransactions } from './transactions'
import { formatLocal, localDayBound, parseLocalDate, zoneOf } from './time'

const r2 = (n: number) => Math.round(n * 100) / 100

/** This month at a glance: balance, income/expenses, insights and budgets. */
export async function getOverview(payload: Payload, user: User) {
  const ctx = await loadContext(payload, user)
  const tz = zoneOf(ctx.timezone)
  const [dashboard, insights, budgets] = await Promise.all([
    calculateDashboard(payload, String(user.id), tz),
    calculateInsights(payload, String(user.id), tz),
    budgetsOverview(payload, String(user.id), tz),
  ])
  return {
    now: formatLocal(new Date(), tz),
    currency: ctx.currency,
    dashboard,
    insights: insights.map(({ title, message, kind }) => ({ kind, title, message })),
    budgets: budgets.filter((b) => !b.archived).map((b) => ({ category: b.category.name, limit: b.amount, spent: b.spent, left: b.left, percent: b.percent, status: b.status })),
  }
}

/** Account balances, and people with money outstanding either way. */
export async function getBalances(payload: Payload, user: User) {
  const ctx = await loadContext(payload, user)
  const accounts = (
    await Promise.all(
      ctx.accounts.map(async (a) => ({ name: a.name, id: a.id, archived: a.archived, balance: r2((await calculateAccountBalance(payload, a.id)).balance) })),
    )
  )
    // An archived account is listed only while money is left in it.
    .filter((a) => !a.archived || Math.abs(a.balance) >= 0.01)
  const people = (
    await Promise.all(
      ctx.people.map(async (p) => {
        const b = await calculatePersonBalance(payload, p.id)
        return { name: p.name, id: p.id, balance: r2(b.balance), open_shares: b.openShares.length }
      }),
    )
  )
    .filter((p) => Math.abs(p.balance) >= 0.01)
    .map(({ balance, ...p }) => (balance < 0 ? { ...p, owes_you: -balance } : { ...p, you_owe: balance }))
  return { currency: ctx.currency, accounts, people }
}

type PartIn = { title?: string; amount: number | string; category: string; tags?: string[]; person?: string | null }

/** Parts given by name → SmsPart with ids; errors listed per part. */
function resolveParts(ctx: Ctx, parts: PartIn[], type: 'income' | 'expense'): { parts: SmsPart[]; errors: string[] } {
  const r = makeResolver(ctx)
  const errors: string[] = []
  const out: SmsPart[] = []
  parts.forEach((p, i) => {
    const cat = r.category(p.category, type)
    const amount = Number(p.amount)
    if ('error' in cat) errors.push(`part ${i + 1}: ${cat.error}`)
    if (!(amount > 0)) errors.push(`part ${i + 1}: amount must be positive.`)
    const tags: string[] = []
    for (const t of p.tags ?? []) {
      const tr = r.tag(t)
      if ('error' in tr) errors.push(`part ${i + 1}: ${tr.error}`)
      else tags.push(tr.id)
    }
    let person: string | null = null
    if (p.person) {
      const pr = r.person(p.person)
      if ('error' in pr) errors.push(`part ${i + 1}: ${pr.error}`)
      else person = pr.id
    }
    if ('id' in cat) out.push({ title: (p.title ?? '').trim() || `Part ${i + 1}`, amount: amount.toFixed(2), category: cat.id, tags, person })
  })
  return { parts: out, errors }
}

export const SMS_STATUSES = ['pending', 'confirmed', 'dismissed', 'duplicate'] as const
type SmsStatus = (typeof SMS_STATUSES)[number]

/** One SMS to confirm, with optional changes by name. `parts` confirms it as a split. */
export type SmsEdit = {
  id: string
  title?: string
  type?: 'expense' | 'income' | 'transfer'
  category?: string
  account?: string
  to_account?: string
  tags?: string[]
  /** null clears the suggested person. */
  person?: string | null
  note?: string
  amount?: number | string
  date?: string
  shares?: { person: string; amount: number | string }[]
  parts?: PartIn[]
}

type Many = { id?: string; ids?: string[] }

export type SmsQueueArgs =
  | { action: 'list'; status?: SmsStatus | 'all'; from?: string; to?: string; limit?: number; page?: number }
  | ({ action: 'confirm' } & Partial<SmsEdit> & { items?: SmsEdit[]; ids?: string[] })
  | { action: 'split'; id: string; parts: PartIn[] }
  | ({ action: 'dismiss' } & Many)
  | ({ action: 'undo' } & Many)
  | { action: 'duplicate'; id?: string; transaction_id?: string; items?: { id: string; transaction_id: string }[] }

export const MAX_SMS_BATCH = 50

const errorText = (e: any): string => e?.data?.errors?.map((x: any) => x.message).join('; ') || e?.message || 'Failed'

/**
 * Runs `fn` for every id: each SMS is handled on its own, so one that fails is reported
 * and the rest still go through.
 */
async function eachSms<T extends { id: string }>(
  list: T[],
  verb: string,
  done: string,
  fn: (item: T) => Promise<Record<string, unknown>>,
) {
  if (list.length > MAX_SMS_BATCH) return { error: `Up to ${MAX_SMS_BATCH} SMS per call.` }
  const results: Record<string, unknown>[] = []
  for (const item of list) {
    try {
      results.push(await fn(item))
    } catch (e) {
      results.push({ id: item.id, status: 'error', errors: [errorText(e)] })
    }
  }
  const count = (status: string) => results.filter((r) => r.status === status).length
  const already = count('already_confirmed')
  return { results, [verb]: count(done), ...(already ? { already_confirmed: already } : {}), failed: count('error') }
}

/** Confirms one SMS. Name errors come back as {status: 'error'}; a refused save throws. */
async function confirmOne(payload: Payload, user: User, ctx: Ctx, edit: SmsEdit) {
  const r = makeResolver(ctx)
  const tz = zoneOf(ctx.timezone)
  const sms = await payload.findByID({ collection: 'captured-sms', id: edit.id, depth: 0, context: { skipBalance: true }, user, overrideAccess: false })
  // Retry-safe: a second confirm of the same SMS reports the first one's transaction.
  if (sms.status === 'confirmed') {
    return { id: edit.id, status: 'already_confirmed', transaction: sms.transaction ? String(typeof sms.transaction === 'object' ? sms.transaction.id : sms.transaction) : null }
  }
  const suggestion = (sms.suggestion ?? {}) as { type?: string; parts?: SmsPart[] }
  const parsedType = (sms.parsed as { type?: string } | null)?.type === 'income' ? 'income' : 'expense'
  const type = (edit.type ?? suggestion.type ?? parsedType) as 'expense' | 'income' | 'transfer'

  const overrides: ConfirmOverrides = { parts: [] }
  const errors: string[] = []
  if (edit.type) overrides.type = edit.type
  if (edit.title) overrides.title = edit.title
  if (edit.note) overrides.note = edit.note
  if (edit.parts?.length) {
    if (type === 'transfer') errors.push("A transfer can't be split.")
    else {
      const res = resolveParts(ctx, edit.parts, type)
      errors.push(...res.errors)
      overrides.parts = res.parts
    }
  }
  if (edit.category) {
    const c = r.category(edit.category, type)
    if ('error' in c) errors.push(c.error)
    else overrides.category = c.id
  }
  if (edit.account) {
    const a = r.account(edit.account)
    if ('error' in a) errors.push(a.error)
    else overrides.account = a.id
  }
  if (edit.to_account) {
    const a = r.account(edit.to_account)
    if ('error' in a) errors.push(`to_account: ${a.error}`)
    else overrides.toAccount = a.id
  }
  if (edit.person !== undefined) {
    if (edit.person === null) overrides.person = null
    else {
      const p = r.person(edit.person)
      if ('error' in p) errors.push(p.error)
      else overrides.person = p.id
    }
  }
  if (edit.tags) {
    overrides.tags = []
    for (const t of edit.tags) {
      const tr = r.tag(t)
      if ('error' in tr) errors.push(tr.error)
      else overrides.tags.push(tr.id)
    }
  }
  if (edit.amount !== undefined) {
    const n = Number(edit.amount)
    if (n > 0) overrides.amount = n.toFixed(2)
    else errors.push('amount must be positive.')
  }
  if (edit.date) {
    try {
      overrides.date = parseLocalDate(edit.date, tz).toISOString()
    } catch (e) {
      errors.push(errorText(e))
    }
  }
  if (edit.shares) {
    if (type !== 'expense' && edit.shares.length) errors.push('shares are only for expenses.')
    overrides.shares = []
    for (const s of edit.shares) {
      const who = r.person(s.person)
      const n = Number(s.amount)
      if ('error' in who) errors.push(who.error)
      else if (!(n > 0)) errors.push('share amount must be positive.')
      else overrides.shares.push({ person: who.id, amount: n.toFixed(2) })
    }
  }
  if (errors.length) return { id: edit.id, status: 'error', errors }

  // Keep a suggested split unless the caller changed the single transaction.
  const changed = Object.keys(overrides).some((k) => k !== 'parts')
  if (!edit.parts?.length && (suggestion.parts ?? []).length > 0 && !changed) delete overrides.parts
  const res = await confirmCapturedSms(payload, user, edit.id, overrides)
  return {
    id: edit.id,
    status: 'confirmed',
    transaction: res.transaction,
    ...(overrides.parts?.length ? { parts: overrides.parts.length } : {}),
  }
}

/**
 * Bank SMS for review: list (any status, by local date), confirm one or many (each with its
 * own changes by name), split, dismiss, mark a duplicate of a saved transaction, undo an
 * auto-confirm. A single `id` answers with one result and throws on a refused action;
 * `ids` / `items` answer with per-SMS results so one failure doesn't block the rest.
 */
export async function smsQueue(payload: Payload, user: User, args: SmsQueueArgs) {
  const ctx = await loadContext(payload, user)
  const tz = zoneOf(ctx.timezone)
  const name = (list: { id: string; name: string }[], id: unknown) => list.find((x) => x.id === String(id))?.name ?? null
  const idOf = (v: unknown) => (v == null ? null : String(typeof v === 'object' ? (v as { id: unknown }).id : v))

  if (args.action === 'list') {
    const status = args.status ?? 'pending'
    const ands: Where[] = []
    if (status !== 'all') ands.push({ status: { equals: status } })
    if (args.from) ands.push({ receivedAt: { greater_than_equal: localDayBound(args.from, tz, false) } })
    if (args.to) ands.push({ receivedAt: { less_than_equal: localDayBound(args.to, tz, true) } })
    const res = await payload.find({
      collection: 'captured-sms',
      where: ands.length ? { and: ands } : {},
      sort: '-receivedAt',
      limit: Math.min(Math.max(Number(args.limit) || 20, 1), 50),
      page: Math.max(Number(args.page) || 1, 1),
      depth: 0,
      user,
      overrideAccess: false,
    })
    const pending =
      status === 'pending'
        ? res.totalDocs
        : (await payload.count({ collection: 'captured-sms', where: { status: { equals: 'pending' } }, user, overrideAccess: false })).totalDocs
    return {
      pending,
      total: res.totalDocs,
      page: res.page,
      pages: res.totalPages,
      sms: res.docs.map((d) => {
        const p = (d.parsed ?? {}) as { amount?: string; type?: string; merchant?: string; occurredAt?: string }
        const s = (d.suggestion ?? {}) as {
          title?: string
          type?: string
          category?: string
          tags?: string[]
          person?: string
          toAccount?: string
          shares?: { person: string; amount: string }[]
          parts?: SmsPart[]
        }
        const parts = (Array.isArray(d.parts) ? d.parts : []).map(idOf).filter(Boolean)
        return {
          id: String(d.id),
          status: d.status,
          when: formatLocal(String(p.occurredAt ?? d.receivedAt), tz),
          amount: Number(p.amount ?? 0),
          type: p.type,
          payee: p.merchant ?? null,
          account: name(ctx.accounts, d.account),
          text: d.body,
          ...(d.transaction ? { transaction: idOf(d.transaction) } : {}),
          ...(parts.length > 1 ? { transactions: parts } : {}),
          ...(d.autoConfirmed ? { auto_confirmed: true } : {}),
          suggested: {
            title: s.title ?? null,
            ...(s.type && s.type !== p.type ? { type: s.type } : {}),
            category: name(ctx.categories, s.category),
            tags: (s.tags ?? []).map((t) => name(ctx.tags, t)).filter(Boolean),
            person: name(ctx.people, s.person),
            ...(s.toAccount ? { to_account: name(ctx.accounts, s.toAccount) } : {}),
            ...(s.shares?.length ? { shares: s.shares.map((x) => ({ person: name(ctx.people, x.person), amount: Number(x.amount) })) } : {}),
            ...(s.parts?.length
              ? { split: s.parts.map((x) => ({ title: x.title, amount: Number(x.amount), category: name(ctx.categories, x.category) })) }
              : {}),
          },
        }
      }),
    }
  }

  if (args.action === 'confirm') {
    const { items, ids, action: _a, ...single } = args
    if (items || ids) return eachSms(items ?? (ids ?? []).map((id) => ({ id })), 'confirmed', 'confirmed', (e) => confirmOne(payload, user, ctx, e))
    if (!single.id) return { error: 'id, ids or items is required for confirm.' }
    return confirmOne(payload, user, ctx, single as SmsEdit)
  }

  if (args.action === 'split') return confirmOne(payload, user, ctx, { id: args.id, parts: args.parts ?? [] })

  if (args.action === 'dismiss' || args.action === 'undo') {
    const act = args.action === 'dismiss' ? dismissCapturedSms : undoAutoConfirmedSms
    const done = args.action === 'dismiss' ? 'dismissed' : 'pending'
    const one = async ({ id }: { id: string }) => {
      await act(payload, user, id)
      return { id, status: done }
    }
    if (args.ids) return eachSms(args.ids.map((id) => ({ id })), args.action === 'dismiss' ? 'dismissed' : 'undone', done, one)
    if (!args.id) return { error: `id or ids is required for ${args.action}.` }
    return one({ id: args.id })
  }

  // duplicate
  const one = async ({ id, transaction_id }: { id: string; transaction_id?: string }) => {
    if (!transaction_id) throw new Error('transaction_id is required (the saved transaction this SMS repeats).')
    await markCapturedSmsDuplicate(payload, user, id, transaction_id)
    return { id, status: 'duplicate', transaction: transaction_id }
  }
  if (args.items) return eachSms(args.items, 'marked', 'duplicate', one)
  if (!args.id) return { error: 'id or items is required for duplicate.' }
  return one({ id: args.id, transaction_id: args.transaction_id })
}

/** Split a saved transaction into parts given by name (it stays as the first part). */
export async function splitTransactionByName(payload: Payload, user: User, args: { id: string; parts: PartIn[] }) {
  const ctx = await loadContext(payload, user)
  const tx = await payload.findByID({ collection: 'transactions', id: args.id, depth: 0, user, overrideAccess: false })
  const { parts, errors } = resolveParts(ctx, args.parts ?? [], tx.type === 'income' ? 'income' : 'expense')
  if (errors.length) return { id: args.id, status: 'error', errors }
  const res = await splitTransaction(payload, user, args.id, parts)
  return { id: args.id, status: 'split', transactions: res.transactions }
}

/**
 * One person in full: who owes whom, the shared payments not yet paid back (with the
 * transaction ids a payback links to), totals and recent activity. Only the user's own people.
 */
export async function getPerson(payload: Payload, user: User, args: { person: string; recent?: number }) {
  const ctx = await loadContext(payload, user)
  const tz = zoneOf(ctx.timezone)
  const who = makeResolver(ctx, { allowArchived: true }).person(String(args.person ?? ''))
  if ('error' in who) return { error: who.error }
  const p = ctx.people.find((x) => x.id === who.id)!
  const [b, recent] = await Promise.all([
    calculatePersonBalance(payload, who.id),
    searchTransactions(payload, user, { people: [who.id], limit: Math.min(Math.max(Number(args.recent) || 10, 1), 50) }),
  ])
  const balance = r2(b.balance)
  return {
    id: who.id,
    name: p.name,
    ...(p.archived ? { archived: true } : {}),
    ...(balance < 0 ? { owes_you: -balance } : balance > 0 ? { you_owe: balance } : { settled: true }),
    totals: {
      spent_on_them: r2(b.totalSummary.totalSpent),
      received_from_them: r2(b.totalSummary.totalReceived),
      transactions: b.totalTransactions,
    },
    ...(b.lastTransactionAt ? { last_activity: formatLocal(b.lastTransactionAt, tz) } : {}),
    open_shares: b.openShares.map((s) => ({
      transaction: s.transaction,
      title: s.title,
      date: s.date ? formatLocal(s.date, tz) : null,
      share: r2(s.share),
      paid: r2(s.paid),
      remaining: r2(s.remaining),
    })),
    recent: 'transactions' in recent ? recent.transactions : [],
  }
}

export type BudgetArgs =
  | { action: 'list' }
  | { action: 'set'; category: string; amount: number; active?: boolean }
  | { action: 'remove'; category: string }

/** Monthly budgets by expense category name: list with this month's progress, set (create or change), remove. */
export async function manageBudgets(payload: Payload, user: User, args: BudgetArgs) {
  const ctx = await loadContext(payload, user)
  const tz = zoneOf(ctx.timezone)
  const catName = (id: unknown) => ctx.categories.find((c) => c.id === String(id))?.name ?? null

  if (args.action === 'list') {
    const [progress, paused] = await Promise.all([
      budgetsOverview(payload, String(user.id), tz),
      payload.find({ collection: 'budgets', where: { isActive: { equals: false } }, pagination: false, depth: 0, user, overrideAccess: false }),
    ])
    return {
      currency: ctx.currency,
      budgets: progress
        .filter((b) => !b.archived)
        .map((b) => ({ category: b.category.name, limit: b.amount, spent: b.spent, left: b.left, percent: b.percent, status: b.status })),
      ...(paused.docs.length ? { paused: paused.docs.map((d) => ({ category: catName(d.category), limit: Number(d.amount) })) } : {}),
    }
  }

  const cat = makeResolver(ctx).category(String(args.category ?? ''), 'expense')
  if ('error' in cat) return { error: cat.error }
  const name = catName(cat.id)
  const existing = (
    await payload.find({ collection: 'budgets', where: { category: { equals: cat.id } }, limit: 1, depth: 0, user, overrideAccess: false })
  ).docs[0]

  if (args.action === 'remove') {
    if (!existing) return { error: `No budget for ${name}.` }
    await payload.delete({ collection: 'budgets', id: existing.id, user, overrideAccess: false })
    return { status: 'removed', category: name }
  }

  const amount = Number(args.amount)
  if (!(amount >= 1)) return { error: 'amount must be at least 1 (a monthly limit).' }
  const data = { category: cat.id, amount, isActive: args.active ?? true }
  const doc = existing
    ? await payload.update({ collection: 'budgets', id: existing.id, data, user, overrideAccess: false })
    : await payload.create({ collection: 'budgets', data: data as any, user, overrideAccess: false })
  return { status: existing ? 'updated' : 'created', category: name, limit: Number(doc.amount), active: doc.isActive !== false }
}
