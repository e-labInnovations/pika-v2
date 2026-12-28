import type { Payload } from 'payload'
import type { User } from '@/payload-types'
import { loadPersonLedger } from '../calculatePersonBalance'
import { ledgerItems, openItems, type OpenItem } from '../openSince'

const EPS = 0.005
const num = (v: unknown) => parseFloat(String(v ?? '')) || 0

/**
 * Which of a person's open items (money they owe you, oldest first) a credit of `amount`
 * repays (pure): all of them when it equals the whole amount they owe, else the oldest one
 * whose outstanding amount equals it exactly, else none. Never guesses at a partial payment.
 */
export function repaymentTargets(open: OpenItem[], amount: number): string[] {
  const owed = open.filter((o) => o.remaining < 0)
  const total = open.reduce((s, o) => s + o.remaining, 0)
  if (!(amount > 0) || total >= 0 || !owed.length) return []
  if (Math.abs(-total - amount) < EPS) return [...new Set(owed.map((o) => o.transaction))]
  const one = owed.find((o) => Math.abs(-o.remaining - amount) < EPS)
  return one ? [one.transaction] : []
}

/**
 * A credit from a person who owes the user money is linked (`repaid`) to the loan(s) or
 * share(s) it pays back, the same link the app makes for a payback from the person page.
 * Only an exact match (one open item, or the whole balance) is linked; the link can be
 * removed from the transaction screen. Returns the linked transactions.
 */
export async function linkRepayment(
  payload: Payload,
  user: User,
  credit: { id: string; person: string; amount: string | number },
): Promise<string[]> {
  // The person must be the user's own (loadPersonLedger itself reads without access control).
  const own = await payload.find({
    collection: 'people',
    where: { id: { equals: credit.person } },
    limit: 1,
    depth: 0,
    user,
    overrideAccess: false,
    context: { skipBalance: true },
    select: { name: true },
  })
  if (!own.docs.length) return []

  const ledger = await loadPersonLedger(payload, credit.person)
  // What was owed before this credit: leave the credit itself out.
  const items = ledgerItems(ledger).filter((i) => i.transaction !== credit.id)
  const links = ledger.links.filter((l) => l.from !== credit.id)
  const targets = repaymentTargets(openItems(items, links), num(credit.amount))

  for (const to of targets) {
    await payload.create({
      collection: 'transaction-links',
      depth: 0,
      user,
      overrideAccess: false,
      context: { skipBalance: true },
      data: { from: credit.id, to, type: 'repaid', note: 'Repayment from SMS' } as any,
    })
  }
  return targets
}
