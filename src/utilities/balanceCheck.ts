import type { Payload, Where } from 'payload'
import type { ParsedSms } from './sms/parse'

export type BalanceCheck = {
  account: string
  /** Balance the bank reported in its latest SMS. */
  bankBalance: number
  /** Pika's balance at that moment, counting pending SMS as if confirmed. */
  pikaBalance: number
  /** bankBalance - pikaBalance; positive means Pika is missing income (or has an extra expense). */
  difference: number
  matched: boolean
  /** When the latest SMS balance was reported. */
  asOf: string
  sms: string
  /** Last SMS balance that agreed with Pika; the missing transaction is after this. */
  lastMatchedAt: string | null
  /** First SMS balance after lastMatchedAt that disagreed. */
  firstOffAt: string | null
  /** Pending SMS on this account (already counted in pikaBalance). */
  pending: number
}

type Movement = { at: number; delta: number }
type Checkpoint = { at: number; balance: number; sms: string }

// SMS times are to the minute; a transaction in the same minute can land either side of it.
const WINDOW_MS = 60_000
const EPSILON = 0.005
const MAX_CHECKPOINTS = 200

const round2 = (n: number) => Math.round(n * 100) / 100

const MAX_SUBSET = 10

/**
 * Balances the account may have had at a checkpoint: the balance before the window plus
 * any subset of the movements inside it (their order within a minute is unknown).
 * The last value is the balance after the whole window.
 */
function candidateBalances(movements: Movement[], from: number, to: number): number[] {
  let before = 0
  const inside: number[] = []
  for (const m of movements) {
    if (m.at < from) before += m.delta
    else if (m.at <= to) inside.push(m.delta)
  }
  const all = before + inside.reduce((a, b) => a + b, 0)
  if (inside.length > MAX_SUBSET) return [before, all]
  const values: number[] = []
  for (let mask = 0; mask < 1 << inside.length; mask++) {
    let v = before
    for (let i = 0; i < inside.length; i++) if (mask & (1 << i)) v += inside[i]
    values.push(v)
  }
  values.push(all)
  return values
}

export function compareCheckpoints(movements: Movement[], checkpoints: Checkpoint[]) {
  checkpoints.sort((a, b) => b.at - a.at)

  const evaluate = (c: Checkpoint) => {
    const values = candidateBalances(movements, c.at - WINDOW_MS, c.at + WINDOW_MS)
    const hit = values.find((v) => Math.abs(v - c.balance) < EPSILON)
    return hit !== undefined ? { matched: true, pika: hit } : { matched: false, pika: values[values.length - 1] }
  }

  const latest = evaluate(checkpoints[0])
  let lastMatchedAt: number | null = null
  let firstOffAt: number | null = null
  if (latest.matched) {
    lastMatchedAt = checkpoints[0].at
  } else {
    firstOffAt = checkpoints[0].at
    for (const c of checkpoints.slice(1)) {
      if (evaluate(c).matched) {
        lastMatchedAt = c.at
        break
      }
      firstOffAt = c.at
    }
  }
  return { latest, lastMatchedAt, firstOffAt }
}

/** Captured SMS read per page while looking for the last balance that agreed. */
const SMS_PAGE = 25
/** At most this many SMS per account, as the check always read. */
const MAX_SMS = 1000

type Row = { id: string; status: string; parsed: ParsedSms; at: number }

const toRow = (d: { id: unknown; status?: unknown; parsed?: unknown; receivedAt?: unknown }): Row | null => {
  const parsed = d.parsed as ParsedSms | null
  if (!parsed) return null
  return { id: String(d.id), status: String(d.status), parsed, at: Date.parse(parsed.occurredAt ?? (d.receivedAt as string)) }
}

/** The user's accounts, when no list is given (the Balance check screen). */
async function userAccounts(payload: Payload, userId: string): Promise<string[]> {
  const res = await payload.find({
    collection: 'accounts',
    where: { user: { equals: userId } },
    pagination: false,
    depth: 0,
    select: { name: true },
  })
  return res.docs.map((a) => String(a.id))
}

/**
 * Pika's movements on the account up to `until`: its transactions plus its pending SMS
 * (counted as if confirmed). Later ones cannot change a balance at or before `until`.
 */
async function movementsUntil(payload: Payload, account: string, until: number, pending: Row[]): Promise<Movement[]> {
  const before = { date: { less_than_equal: new Date(until).toISOString() } }
  const [outgoing, incoming] = await Promise.all([
    payload.find({
      collection: 'transactions',
      where: { and: [{ account: { equals: account } }, before] },
      pagination: false,
      depth: 0,
      select: { type: true, amount: true, date: true },
    }),
    payload.find({
      collection: 'transactions',
      where: { and: [{ type: { equals: 'transfer' } }, { toAccount: { equals: account } }, before] },
      pagination: false,
      depth: 0,
      select: { amount: true, date: true },
    }),
  ])
  const movements: Movement[] = []
  for (const tx of outgoing.docs) {
    const amount = parseFloat(tx.amount as string) || 0
    movements.push({ at: Date.parse(tx.date as string), delta: tx.type === 'income' ? amount : -amount })
  }
  for (const tx of incoming.docs) {
    movements.push({ at: Date.parse(tx.date as string), delta: parseFloat(tx.amount as string) || 0 })
  }
  for (const r of pending) {
    const amount = parseFloat(r.parsed.amount) || 0
    movements.push({ at: r.at, delta: r.parsed.type === 'income' ? amount : -amount })
  }
  return movements
}

/**
 * One account's check. Reads only this account's SMS, newest first a page at a time, and
 * stops as soon as the answer is known: usually the latest balance agrees and one page is
 * enough. When it disagrees, older pages are read until a balance that agreed (or the
 * limits). Transactions are read only up to the newest SMS balance.
 */
async function checkAccount(payload: Payload, userId: string, account: string): Promise<BalanceCheck | null> {
  const mine: Where[] = [{ user: { equals: userId } }, { account: { equals: account } }]
  const pendingRes = await payload.find({
    collection: 'captured-sms',
    where: { and: [...mine, { status: { equals: 'pending' } }] },
    sort: '-receivedAt',
    limit: MAX_SMS,
    depth: 0,
    select: { status: true, parsed: true, receivedAt: true },
  })
  const pending = pendingRes.docs.map(toRow).filter((r): r is Row => r != null)

  const rows: Row[] = []
  let movements: Movement[] | null = null
  let until = -Infinity
  let result: ReturnType<typeof compareCheckpoints> | null = null
  let checkpoints: Checkpoint[] = []
  for (let page = 1; rows.length < MAX_SMS; page++) {
    const res = await payload.find({
      collection: 'captured-sms',
      where: { and: [...mine, { status: { not_equals: 'unparsed' } }] },
      sort: '-receivedAt',
      limit: Math.min(SMS_PAGE, MAX_SMS - rows.length),
      page,
      depth: 0,
      select: { status: true, parsed: true, receivedAt: true },
    })
    for (const d of res.docs) {
      const r = toRow(d)
      if (r) rows.push(r)
    }
    checkpoints = rows
      .filter((r) => r.parsed.balance != null)
      .slice(0, MAX_CHECKPOINTS)
      .map((r) => ({ at: r.at, balance: parseFloat(r.parsed.balance!), sms: r.id }))
    if (checkpoints.length) {
      const newest = Math.max(...checkpoints.map((c) => c.at)) + WINDOW_MS
      if (!movements || newest > until) {
        until = newest
        movements = await movementsUntil(payload, account, until, pending)
      }
      result = compareCheckpoints(movements, checkpoints)
      // Known once the latest agrees, or an older balance that agreed bounds the gap.
      if (result.latest.matched || result.lastMatchedAt != null || checkpoints.length >= MAX_CHECKPOINTS) break
    }
    if (!res.hasNextPage) break
  }
  if (!result) return null

  const { latest, lastMatchedAt, firstOffAt } = result
  const top = checkpoints[0]
  return {
    account,
    bankBalance: top.balance,
    pikaBalance: round2(latest.pika),
    difference: round2(top.balance - latest.pika),
    matched: latest.matched,
    asOf: new Date(top.at).toISOString(),
    sms: top.sms,
    lastMatchedAt: lastMatchedAt != null ? new Date(lastMatchedAt).toISOString() : null,
    firstOffAt: firstOffAt != null ? new Date(firstOffAt).toISOString() : null,
    pending: pending.length,
  }
}

/**
 * Compares each account's latest bank-reported balance (from captured SMS) with Pika's
 * balance at that time. Accounts without any SMS balance are left out. `accounts`
 * limits the check to those accounts (an SMS upload passes only the ones it touched).
 */
export async function checkBalances(payload: Payload, userId: string, accounts?: string[]): Promise<BalanceCheck[]> {
  const ids = [...new Set(accounts ?? (await userAccounts(payload, userId)))]
  const checks = await Promise.all(ids.map((a) => checkAccount(payload, userId, a)))
  return checks.filter((c): c is BalanceCheck => c != null)
}
