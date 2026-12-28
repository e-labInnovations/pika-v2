import { APIError, type Payload } from 'payload'
import type { User } from '@/payload-types'
import type { ParsedSms } from './parse'
import { defaultNote, normPayee, payeeTokens, type SmsSuggestion } from './ingest'
import { checkPartsTotal, type SmsPart } from './split'
import { learnIdentifiers } from './accountLearning'
import { linkRepayment } from './repayment'

/** Fields the user may change before confirming. Anything omitted comes from the suggestion. */
export type ConfirmOverrides = Partial<{
  title: string
  type: ParsedSms['type']
  category: string
  account: string
  toAccount: string | null
  person: string | null
  tags: string[]
  note: string
  shares: { person: string; amount: string }[]
  /** Normally the bank's amount and time; editable for the rare SMS that gets them wrong. */
  amount: string
  date: string
  attachments: string[]
  /** Confirm as a split, one transaction per part; `[]` confirms a split suggestion as one. */
  parts: SmsPart[]
}>

/**
 * Writes here never need populated docs or account/person balances (each balance reads
 * the whole history).
 */
const QUIET = { depth: 0, context: { skipBalance: true } } as const

/**
 * Who is acting. `fromApp`: the phone (its REST/GraphQL calls, auto-confirm during
 * ingest, reply, "Add all") shows the result itself, so its transaction writes carry
 * `context.fromApp` and skip server push (utilities/push/triggers). Other callers
 * (MCP, web) leave it off, so a balance they move is still checked and pushed.
 */
export type SmsActionOptions = { fromApp?: boolean }

/** QUIET, plus `fromApp` for the transaction writes when the phone is acting. */
const quietTx = (opts: SmsActionOptions) =>
  ({ depth: 0, context: { skipBalance: true, ...(opts.fromApp ? { fromApp: true } : {}) } }) as const

const idOf = (v: unknown): string | null =>
  v == null ? null : String(typeof v === 'object' ? (v as { id: string }).id : v)

const words = (s: string) =>
  new Set(
    normPayee(s)
      .split(/[^a-z]+/)
      .filter((w) => w.length >= 3),
  )

/**
 * Whether an SMS payee can safely be remembered as this person: a UPI ID, or a name
 * sharing a word with theirs. A shop paid on someone's behalf ("HOTEL AKSHAY" with
 * person Ashar) is not.
 */
export function payeeBelongsTo(merchant: string, personName: string): boolean {
  if (merchant.includes('@')) return true
  const theirs = words(personName)
  return [...words(merchant)].some((w) => theirs.has(w))
}

/** Adds the SMS payee to the person's UPI IDs / SMS names, so the next SMS finds them. */
async function learnPayee(payload: Payload, user: User, personId: string, merchant: string | null) {
  if (!merchant) return
  const person = await payload.findByID({
    ...QUIET,
    collection: 'people',
    id: personId,
    depth: 0,
    user,
    overrideAccess: false,
  })
  const tokens = payeeTokens(person.upiIds)
  if (tokens.includes(normPayee(merchant)) || !payeeBelongsTo(merchant, person.name)) return
  const upiIds = [person.upiIds?.trim(), merchant.trim()].filter(Boolean).join(', ')
  await payload.update({
    ...QUIET,
    collection: 'people',
    id: personId,
    data: { upiIds },
    user,
    overrideAccess: false,
  })
}

async function loadOwn(payload: Payload, user: User, id: string) {
  // Access control applies: a user can only act on their own captured SMS.
  return payload.findByID({
    ...QUIET,
    collection: 'captured-sms',
    id,
    depth: 0,
    user,
    overrideAccess: false,
  })
}

export type ConfirmResult = {
  transaction: string
  /** Purchase a refund was linked to (`returned`). */
  linked: string | null
  /** Loans/shares this credit was linked to as their repayment (`repaid`); see linkRepayment. */
  repaid: string[]
}

/**
 * Turns a pending SMS into a transaction (source "sms", externalRef = bank ref) and
 * marks it confirmed. A Pluxee refund is also linked (`returned`) to the purchase it
 * reverses, when that purchase is found on the same account within two minutes.
 */
export async function confirmCapturedSms(
  payload: Payload,
  user: User,
  id: string,
  overrides: ConfirmOverrides = {},
  opts: SmsActionOptions = {},
): Promise<ConfirmResult> {
  const sms = await loadOwn(payload, user, id)
  if (sms.status !== 'pending') throw new APIError(`This SMS is ${sms.status}, not pending.`, 409)
  const parsed = sms.parsed as ParsedSms | null
  if (!parsed) throw new APIError('This SMS could not be parsed.', 422)
  const s = (sms.suggestion ?? {}) as Partial<SmsSuggestion>

  const parts = overrides.parts ?? s.parts ?? []
  // The SMS matched no account and the user picked one: learn its identifiers, so the
  // next SMS from that account matches by itself. Best effort, after the confirm.
  const learn = async () => {
    if (idOf(sms.account) || !overrides.account || !parsed.accountHints?.length) return
    await learnIdentifiers(payload, user, overrides.account, parsed.accountHints).catch((e) =>
      payload.logger.warn(`Learning SMS identifiers failed: ${(e as Error).message}`),
    )
  }

  if (parts.length) {
    const result = await confirmSplit(payload, user, id, sms, parsed, s, parts, overrides, opts)
    await learn()
    return result
  }

  const type = overrides.type ?? s.type ?? parsed.type
  const category = overrides.category ?? s.category ?? null
  const account = overrides.account ?? idOf(sms.account)
  const toAccount = type === 'transfer' ? (overrides.toAccount ?? s.toAccount ?? null) : null
  if (!category)
    throw new APIError('Pick a category before confirming.', 400, { code: 'category_required' })
  if (!account)
    throw new APIError('Pick the account this SMS belongs to.', 400, { code: 'account_required' })
  if (type === 'transfer' && !toAccount)
    throw new APIError('Pick the account the money went to.', 400, { code: 'to_account_required' })

  const person =
    type === 'transfer'
      ? null
      : overrides.person !== undefined
        ? overrides.person
        : (s.person ?? null)

  const tx = await payload.create({
    ...quietTx(opts),
    collection: 'transactions',
    user,
    overrideAccess: false,
    data: {
      title: overrides.title ?? s.title ?? 'Transaction',
      amount: overrides.amount ?? parsed.amount,
      date: overrides.date ?? parsed.occurredAt ?? (sms.receivedAt as string),
      attachments: overrides.attachments ?? [],
      type,
      category,
      account,
      toAccount,
      person,
      tags: overrides.tags ?? s.tags ?? [],
      shares: type === 'expense' ? (overrides.shares ?? s.shares ?? []) : [],
      note: overrides.note ?? defaultNote(parsed),
      source: 'sms',
      externalRef: parsed.ref,
    } as any,
  })

  let linked: string | null = null
  if (parsed.reversalOf) {
    const at = new Date(parsed.reversalOf).getTime()
    const original = await payload.find({
      ...QUIET,
      collection: 'transactions',
      user,
      overrideAccess: false,
      where: {
        and: [
          { account: { equals: account } },
          { type: { equals: 'expense' } },
          { date: { greater_than_equal: new Date(at - 120_000).toISOString() } },
          { date: { less_than_equal: new Date(at + 120_000).toISOString() } },
        ],
      },
      limit: 1,
      depth: 0,
    })
    if (original.docs[0]) {
      linked = String(original.docs[0].id)
      await payload.create({
        ...QUIET,
        collection: 'transaction-links',
        user,
        overrideAccess: false,
        data: { from: tx.id, to: linked, type: 'returned', note: 'Refund from SMS' } as any,
      })
    }
  }

  // A credit from someone who owes the user: link it to what it pays back, on an exact match.
  let repaid: string[] = []
  if (type === 'income' && person && !parsed.reversalOf) {
    repaid = await linkRepayment(payload, user, { id: String(tx.id), person, amount: tx.amount as string }).catch((e) => {
      payload.logger.warn(`Linking SMS repayment failed: ${(e as Error).message}`)
      return []
    })
  }

  if (person) await learnPayee(payload, user, person, parsed.merchant)

  await payload.update({
    ...QUIET,
    collection: 'captured-sms',
    id,
    user,
    overrideAccess: false,
    data: { status: 'confirmed', transaction: tx.id, account, autoUndone: false },
  })
  await learn()
  return { transaction: String(tx.id), linked, repaid }
}

/**
 * A split SMS: one transaction per part, all with the bank's date, account and
 * reference. The parts must add up to the bank amount. If a part fails to save, the
 * parts already created are deleted again and the SMS stays pending.
 */
async function confirmSplit(
  payload: Payload,
  user: User,
  id: string,
  sms: { receivedAt?: unknown; account?: unknown },
  parsed: ParsedSms,
  s: Partial<SmsSuggestion>,
  parts: SmsPart[],
  overrides: ConfirmOverrides,
  opts: SmsActionOptions,
): Promise<ConfirmResult> {
  const type = overrides.type ?? s.type ?? parsed.type
  if (type === 'transfer')
    throw new APIError("A transfer can't be split.", 400, { code: 'split_transfer' })
  checkPartsTotal(parts, parsed.amount)
  if (parts.some((p) => !p.category)) {
    throw new APIError('Pick a category for every part.', 400, { code: 'category_required' })
  }
  const account = overrides.account ?? idOf(sms.account)
  if (!account)
    throw new APIError('Pick the account this SMS belongs to.', 400, { code: 'account_required' })

  const date = overrides.date ?? parsed.occurredAt ?? (sms.receivedAt as string)
  const note = overrides.note ?? defaultNote(parsed)
  const created: string[] = []
  try {
    for (const [i, p] of parts.entries()) {
      const tx = await payload.create({
        ...quietTx(opts),
        collection: 'transactions',
        user,
        overrideAccess: false,
        data: {
          title: p.title?.trim() || 'Transaction',
          amount: p.amount,
          date,
          attachments: i === 0 ? (overrides.attachments ?? []) : [],
          type,
          category: p.category,
          account,
          toAccount: null,
          person: p.person ?? null,
          tags: p.tags ?? [],
          shares: [],
          note: `${note} · part ${i + 1} of ${parts.length}`,
          source: 'sms',
          externalRef: parsed.ref,
        } as any,
      })
      created.push(String(tx.id))
    }
  } catch (e) {
    for (const txId of created) {
      await payload
        .delete({ ...quietTx(opts), collection: 'transactions', id: txId, user, overrideAccess: false })
        .catch(() => {})
    }
    throw e
  }

  await payload.update({
    ...QUIET,
    collection: 'captured-sms',
    id,
    user,
    overrideAccess: false,
    data: {
      status: 'confirmed',
      transaction: created[0],
      parts: created,
      account,
      autoUndone: false,
    } as any,
  })
  return { transaction: created[0], linked: null, repaid: [] }
}

/**
 * Reverses an auto-confirm: deletes the transaction it created and puts the SMS back
 * in the pending queue. The merchant stops being auto-confirmed until confirmed again.
 */
export async function undoAutoConfirmedSms(
  payload: Payload,
  user: User,
  id: string,
  opts: SmsActionOptions = {},
): Promise<void> {
  const sms = await loadOwn(payload, user, id)
  if (!sms.autoConfirmed || sms.status !== 'confirmed')
    throw new APIError('This SMS was not added automatically.', 409)
  const tx = idOf(sms.transaction)
  await payload.update({
    ...QUIET,
    collection: 'captured-sms',
    id,
    user,
    overrideAccess: false,
    data: { status: 'pending', transaction: null, autoConfirmed: false, autoUndone: true },
  })
  if (tx)
    await payload.delete({
      ...quietTx(opts),
      collection: 'transactions',
      id: tx,
      user,
      overrideAccess: false,
    })
}

export async function dismissCapturedSms(payload: Payload, user: User, id: string): Promise<void> {
  const sms = await loadOwn(payload, user, id)
  if (sms.status === 'confirmed') throw new APIError('This SMS is already confirmed.', 409)
  await payload.update({
    ...QUIET,
    collection: 'captured-sms',
    id,
    user,
    overrideAccess: false,
    data: { status: 'dismissed' },
  })
}

/**
 * The SMS describes a transaction already in Pika (added by hand): marks it a
 * duplicate of that one, and gives the transaction the bank reference if it had none,
 * so statement import matches it.
 */
export async function markCapturedSmsDuplicate(
  payload: Payload,
  user: User,
  id: string,
  transactionId: string,
): Promise<void> {
  const sms = await loadOwn(payload, user, id)
  if (sms.status !== 'pending') throw new APIError('This SMS is already handled.', 409)
  const tx = await payload.findByID({
    ...QUIET,
    collection: 'transactions',
    id: transactionId,
    depth: 0,
    user,
    overrideAccess: false,
  })
  const ref = (sms.parsed as { ref?: string | null } | null)?.ref
  if (ref && !tx.externalRef) {
    await payload.update({
      ...QUIET,
      collection: 'transactions',
      id: tx.id,
      data: { externalRef: ref },
      user,
      overrideAccess: false,
    })
  }
  await payload.update({
    ...QUIET,
    collection: 'captured-sms',
    id,
    user,
    overrideAccess: false,
    data: { status: 'duplicate', transaction: tx.id },
  })
}
