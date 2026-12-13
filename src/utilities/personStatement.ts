import type { Payload } from 'payload'
import type { User } from '@/payload-types'
import {
  computeOpenShares,
  loadPersonLedger,
  type BalanceTx,
  type PaidForEntry,
  type ShareEntry,
} from './calculatePersonBalance'

/**
 * A statement between the user and one person, for sharing with that person: what moved
 * the balance and when, with a running balance. Uses the same rules as the person balance
 * (sumPersonBalance), one entry per rule. Only titles, dates and amounts: no notes,
 * categories or accounts.
 *
 * Sign as in the balance: negative = they owe the user more, positive = towards the user owing them.
 */
export type StatementKind = 'lent' | 'received' | 'settled_share' | 'share' | 'paid_for_you'

export type StatementEntry = {
  transaction: string
  title: string
  date: string
  effect: number
  kind: StatementKind
}

const num = (v: unknown) => parseFloat(String(v ?? '')) || 0
const r2 = (n: number) => Math.round(n * 100) / 100

/** One signed entry per balance rule (pure). */
export function statementEntries(input: {
  tagged: BalanceTx[]
  splitPaybackIds: ReadonlySet<string>
  shares: ShareEntry[]
  paidFor: PaidForEntry[]
}): StatementEntry[] {
  const out: StatementEntry[] = []
  for (const tx of input.tagged) {
    const amount = num(tx.amount)
    const base = { transaction: tx.id, title: String(tx.title ?? ''), date: String(tx.date ?? '') }
    if (tx.type === 'income') {
      // An old-style split payback settles a share that was never recorded: no change.
      if (input.splitPaybackIds.has(tx.id)) out.push({ ...base, effect: 0, kind: 'settled_share' })
      else out.push({ ...base, effect: amount, kind: 'received' })
    } else if (tx.type === 'expense') {
      out.push({ ...base, effect: -amount, kind: 'lent' })
    }
  }
  for (const s of input.shares) {
    out.push({ transaction: s.transaction, title: s.title, date: String(s.date ?? ''), effect: -num(s.amount), kind: 'share' })
  }
  for (const p of input.paidFor) {
    out.push({ transaction: p.transaction, title: p.title, date: String(p.date ?? ''), effect: num(p.amount), kind: 'paid_for_you' })
  }
  return out
}

/** Opening balance before `from`, rows in [from, to] oldest first with a running balance, closing balance (pure). */
export function buildStatement(entries: StatementEntry[], from?: string | null, to?: string | null) {
  const sorted = [...entries].sort((a, b) => a.date.localeCompare(b.date))
  const fromMs = from ? new Date(from).getTime() : -Infinity
  const toMs = to ? new Date(to).getTime() : Infinity
  let opening = 0
  let balance = 0
  let owedMore = 0
  let paidBack = 0
  const rows: (StatementEntry & { balance: number })[] = []
  for (const e of sorted) {
    const at = new Date(e.date).getTime()
    if (at < fromMs) {
      opening += e.effect
      continue
    }
    if (at > toMs) continue
    if (!rows.length) balance = opening
    balance += e.effect
    if (e.effect < 0) owedMore += -e.effect
    else paidBack += e.effect
    rows.push({ ...e, effect: r2(e.effect), balance: r2(balance) })
  }
  return {
    opening: r2(opening),
    closing: r2(rows.length ? balance : opening),
    rows,
    totals: { owed_more: r2(owedMore), paid_back: r2(paidBack) },
  }
}

/** The statement for one of the user's people; null when the person is not theirs. */
export async function personStatement(
  payload: Payload,
  user: User,
  args: { person: string; from?: string | null; to?: string | null },
) {
  const found = await payload.find({
    collection: 'people',
    where: { id: { equals: args.person } },
    limit: 1,
    depth: 1,
    user,
    overrideAccess: false,
    context: { skipBalance: true },
  })
  const person = found.docs[0]
  if (!person) return null
  const ledger = await loadPersonLedger(payload, String(person.id))
  const statement = buildStatement(statementEntries(ledger), args.from, args.to)
  const all = buildStatement(statementEntries(ledger))
  return {
    person: {
      id: String(person.id),
      name: person.name,
      avatar: (person.avatar as { url?: string | null } | null)?.url ?? null,
    },
    from: args.from ?? null,
    to: args.to ?? null,
    ...statement,
    /** The balance today, whatever the range. */
    balance: all.closing,
    openShares: computeOpenShares(ledger.shares, ledger.sharePaybacks),
  }
}
