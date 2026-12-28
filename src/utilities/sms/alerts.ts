import type { Payload } from 'payload'
import type { ParsedSms } from './parse'
import { checkBalances } from '../balanceCheck'

/** Confirmed SMS a merchant needs before its "usual" amount means anything. */
const MIN_HISTORY = 4
const UNUSUAL_RATIO = 3
/** Rupees: ₹40 where ₹10 is usual is not worth a warning. */
const UNUSUAL_MIN_GAP = 300
/** Per ingest call; the newest are enough to know a merchant's usual amount. */
const HISTORY_LIMIT = 2000

export type UnusualAlert = { usual: string }

export function median(values: number[]): number {
  const v = [...values].sort((a, b) => a - b)
  const mid = Math.floor(v.length / 2)
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2
}

/** An amount well above what this merchant is usually paid ("₹3,000 at a ₹300 tea shop"). */
export function unusualAmount(amount: number, past: number[]): UnusualAlert | null {
  if (past.length < MIN_HISTORY || !(amount > 0)) return null
  const usual = median(past)
  return amount > UNUSUAL_RATIO * usual && amount - usual >= UNUSUAL_MIN_GAP ? { usual: String(Math.round(usual)) } : null
}

/**
 * Past confirmed SMS expense amounts for each merchant key, in one query. `exclude`: the SMS
 * being summarised (an auto-confirmed one is already confirmed).
 */
export async function merchantAmounts(
  payload: Payload,
  userId: string,
  keys: string[],
  exclude: string[] = [],
): Promise<Map<string, number[]>> {
  const out = new Map<string, number[]>()
  if (!keys.length) return out
  const res = await payload.find({
    collection: 'captured-sms',
    where: {
      and: [
        { user: { equals: userId } },
        { merchantKey: { in: keys } },
        { status: { equals: 'confirmed' } },
        ...(exclude.length ? [{ id: { not_in: exclude } }] : []),
      ],
    },
    sort: '-receivedAt',
    limit: HISTORY_LIMIT,
    depth: 0,
    select: { merchantKey: true, parsed: true },
  })
  for (const d of res.docs) {
    const parsed = d.parsed as ParsedSms | null
    // Expense alerts compare with expenses only: a refund or a friend paying back is not "usual".
    if (parsed?.type !== 'expense') continue
    const amount = parseFloat(String(parsed.amount ?? ''))
    if (!d.merchantKey || !(amount > 0)) continue
    const list = out.get(d.merchantKey) ?? []
    list.push(amount)
    out.set(d.merchantKey, list)
  }
  return out
}

export type BalanceAlert = {
  account: { id: string; name: string }
  bankBalance: string
  pikaBalance: string
  difference: string
  asOf: string
  /** First disagreeing SMS since the last agreeing one: identifies this mismatch. */
  firstOffAt: string | null
}

/**
 * Accounts (of those given) whose latest bank-reported balance disagrees with Pika's,
 * for the phone to notify about. Never throws: a failed check is just no alert.
 */
export async function balanceAlerts(payload: Payload, userId: string, accountIds: string[]): Promise<BalanceAlert[]> {
  if (!accountIds.length) return []
  try {
    const off = (await checkBalances(payload, userId, accountIds)).filter((c) => !c.matched)
    if (!off.length) return []
    const accounts = await payload.find({
      collection: 'accounts',
      where: { and: [{ user: { equals: userId } }, { id: { in: off.map((c) => c.account) } }] },
      limit: off.length,
      depth: 0,
      select: { name: true },
    })
    const nameOf = new Map(accounts.docs.map((a) => [String(a.id), String(a.name ?? '')]))
    return off
      .filter((c) => nameOf.has(c.account))
      .map((c) => ({
        account: { id: c.account, name: nameOf.get(c.account)! },
        bankBalance: c.bankBalance.toFixed(2),
        pikaBalance: c.pikaBalance.toFixed(2),
        difference: c.difference.toFixed(2),
        asOf: c.asOf,
        firstOffAt: c.firstOffAt,
      }))
  } catch (e) {
    payload.logger.warn(`SMS balance check failed: ${(e as Error).message}`)
    return []
  }
}
