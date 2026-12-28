import type { BalanceTx, PaidForEntry, ShareEntry } from './calculatePersonBalance'

/**
 * How long a person's balance has been open.
 *
 * Each ledger item moves the balance (sign as in the balance: negative = they owe you,
 * positive = you owe them). Items settle each other in two passes:
 *  1. A `repaid`/`returned` link settles the two linked items against each other first
 *     (a repayment pays the loan or share it names).
 *  2. Everything left is settled first-in, first-out, oldest to newest: a repayment pays
 *     the oldest open item on the other side.
 * What is left over is the open balance, all on one side; `openSince` is the date of its
 * oldest item. A settled balance has no date.
 */
export type LedgerItem = { transaction: string; title?: string; date: string; effect: number }
export type LedgerLink = { from: string; to: string }
export type OpenItem = LedgerItem & { remaining: number }

const EPS = 0.005
const round4 = (n: number) => Math.round(n * 10000) / 10000
const num = (v: unknown) => parseFloat(String(v ?? '')) || 0

/** The ledger items behind a person's balance, one per balance rule (pure; see sumPersonBalance). */
export function ledgerItems(l: {
  tagged: BalanceTx[]
  splitPaybackIds: ReadonlySet<string>
  shares: ShareEntry[]
  paidFor: PaidForEntry[]
}): LedgerItem[] {
  const out: LedgerItem[] = []
  for (const tx of l.tagged) {
    const base = { transaction: String(tx.id), title: String(tx.title ?? ''), date: String(tx.date ?? '') }
    // An old-style split payback settles a share that was never recorded: it moves nothing.
    if (tx.type === 'income' && !l.splitPaybackIds.has(String(tx.id))) out.push({ ...base, effect: num(tx.amount) })
    else if (tx.type === 'expense') out.push({ ...base, effect: -num(tx.amount) })
  }
  for (const s of l.shares)
    out.push({ transaction: s.transaction, title: s.title, date: String(s.date ?? ''), effect: -num(s.amount) })
  for (const p of l.paidFor)
    out.push({ transaction: p.transaction, title: p.title, date: String(p.date ?? ''), effect: num(p.amount) })
  return out
}

/** Settles the items against each other; returns the open ones, oldest first (pure). */
export function openItems(items: LedgerItem[], links: LedgerLink[] = []): OpenItem[] {
  const sorted = items
    .map((it, i) => ({ it, i }))
    .sort((a, b) => a.it.date.localeCompare(b.it.date) || a.i - b.i)
    .map(({ it }) => it)
  const rem = sorted.map((it) => it.effect)
  const settle = (a: number, b: number) => {
    const take = Math.min(Math.abs(rem[a]), Math.abs(rem[b]))
    rem[a] = round4(rem[a] - Math.sign(rem[a]) * take)
    rem[b] = round4(rem[b] - Math.sign(rem[b]) * take)
  }

  // 1. Linked items settle each other.
  const at = new Map<string, number[]>()
  sorted.forEach((it, i) => at.set(it.transaction, [...(at.get(it.transaction) ?? []), i]))
  const linked = links
    .map((l) => ({ from: at.get(l.from) ?? [], to: at.get(l.to) ?? [] }))
    .filter((l) => l.from.length && l.to.length)
    .sort((a, b) => a.from[0] - b.from[0])
  for (const l of linked)
    for (const a of l.from)
      for (const b of l.to)
        if (Math.abs(rem[a]) > EPS && Math.abs(rem[b]) > EPS && Math.sign(rem[a]) !== Math.sign(rem[b])) settle(a, b)

  // 2. First in, first out.
  const queue: number[] = []
  for (let i = 0; i < sorted.length; i++) {
    if (Math.abs(rem[i]) <= EPS) continue
    while (queue.length && Math.sign(rem[queue[0]]) !== Math.sign(rem[i]) && Math.abs(rem[i]) > EPS) {
      settle(queue[0], i)
      if (Math.abs(rem[queue[0]]) <= EPS) queue.shift()
    }
    if (Math.abs(rem[i]) > EPS) queue.push(i)
  }
  return queue.map((i) => ({ ...sorted[i], remaining: rem[i] }))
}

/** Date of the oldest item making up the open balance; null when settled (pure). */
export function openSince(items: LedgerItem[], links: LedgerLink[] = []): string | null {
  const open = openItems(items, links)
  const total = open.reduce((s, o) => s + o.remaining, 0)
  return Math.abs(total) >= 0.01 && open[0]?.date ? open[0].date : null
}
