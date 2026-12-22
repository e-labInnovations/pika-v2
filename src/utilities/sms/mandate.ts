import type { Payload, PayloadRequest } from 'payload'
import type { MandateSetup, ParsedSms } from './parse'
import { nextMonthly } from '../recurring'

/**
 * A UPI mandate (AutoPay) means a payment that repeats. Its setup SMS ("created a
 * mandate on LinkedIn for a maximum amount of Rs 1058.26") becomes a recurring
 * reminder, so the due-soon / missed checks in recurring.ts cover it without the user
 * tracking it by hand.
 */

export type MandateReminder = { id: string; created: boolean }

const DAY = 86_400_000
const IST_MS = 330 * 60_000
/** Executed debits this small are the bank's ₹1–₹2 checks when a mandate is set up, not the real charge. */
const MIN_EXECUTED_AMOUNT = 10

const idOf = (v: unknown): string | null =>
  v == null ? null : String(typeof v === 'object' ? (v as { id: string }).id : v)

/** "NETFLIX" → "Netflix"; a name already in mixed case ("LinkedIn") is kept. */
const displayName = (s: string) =>
  s === s.toUpperCase() ? s.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase()) : s

export const mandateTitle = (merchant: string) => `${displayName(merchant.trim())} - AutoPay`

type Frequency = NonNullable<MandateSetup['frequency']>

/** The first due date after `startIso` that isn't in the past, at noon IST. */
export function firstDue(startIso: string, frequency: Frequency, now = new Date()): string {
  const start = Date.parse(startIso)
  if (start > now.getTime()) return new Date(start).toISOString()
  let next = start
  const day = new Date(start + IST_MS).getUTCDate()
  while (next <= now.getTime()) {
    if (frequency === 'monthly') next = Date.parse(nextMonthly(new Date(next + IST_MS), day))
    else if (frequency === 'yearly') next = Date.UTC(new Date(next).getUTCFullYear() + 1, new Date(next).getUTCMonth(), new Date(next).getUTCDate(), 6, 30)
    else next += (frequency === 'weekly' ? 7 : 1) * DAY
  }
  return new Date(next).toISOString()
}

const isSetup = (m: MandateSetup | ParsedSms): m is MandateSetup => 'maxAmount' in m

/**
 * Creates a recurring reminder for a mandate, once per merchant, whatever its amount (an
 * archived one counts: the user said it isn't recurring). Takes the setup message (max
 * amount) or an executed mandate debit (kind `mandate`, its amount).
 * Category and account come from the latest expense mentioning the merchant, if any.
 * `at`: when the message arrived, used when it gives no start date.
 */
export async function reminderFromMandate(
  payload: Payload,
  userId: string,
  mandate: MandateSetup | ParsedSms,
  req?: Partial<PayloadRequest>,
  at: string = new Date().toISOString(),
): Promise<MandateReminder | null> {
  const setup = isSetup(mandate)
  if (!setup && mandate.kind !== 'mandate') return null
  const merchant = mandate.merchant?.trim()
  const amount = setup ? mandate.maxAmount : mandate.amount
  if (!merchant || !(parseFloat(amount) > 0)) return null
  if (!setup && parseFloat(amount) < MIN_EXECUTED_AMOUNT) return null

  const title = mandateTitle(merchant)
  const existing = await payload.find({
    collection: 'reminders',
    where: { and: [{ user: { equals: userId } }, { title: { like: title } }] },
    pagination: false,
    depth: 0,
    select: { title: true, amount: true },
    req,
  })
  const same = existing.docs.filter((r) => String(r.title).toLowerCase() === title.toLowerCase())
  // One reminder per merchant: the setup SMS is re-sent on every rescan, and the user may
  // have edited the amount (or an executed debit created it first), so the title decides.
  const hit = same[0]
  if (hit) return { id: String(hit.id), created: false }

  const like = await payload.find({
    collection: 'transactions',
    where: {
      and: [
        { user: { equals: userId } },
        { type: { equals: 'expense' } },
        { or: [{ title: { contains: merchant } }, { note: { contains: merchant } }] },
      ],
    },
    sort: '-date',
    limit: 1,
    depth: 0,
    select: { category: true, account: true },
    req,
  })
  const prev = like.docs[0]
  const frequency: Frequency = (setup ? mandate.frequency : null) ?? 'monthly'
  const start = (setup ? mandate.startDate : mandate.occurredAt) ?? at
  const due = firstDue(start, frequency)

  // The reminder's account/category pickers only accept the owner's records, so the create runs as them.
  const user = req?.user ?? (await payload.findByID({ collection: 'users', id: userId, depth: 0, req }))
  const doc = await payload.create({
    collection: 'reminders',
    user,
    overrideAccess: false,
    data: {
      user: userId,
      title,
      amount,
      type: 'expense',
      category: idOf(prev?.category) ?? undefined,
      account: idOf(prev?.account) ?? undefined,
      date: due,
      nextDueDate: due,
      isRecurring: true,
      recurrencePeriod: 1,
      recurrenceType: frequency,
    },
    req,
  })
  return { id: String(doc.id), created: true }
}
