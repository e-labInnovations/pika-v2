import type { Payload } from 'payload'
import type { User } from '@/payload-types'
import type { ParsedSms } from './parse'
import { isCompleteSuggestion, type SmsSuggestion } from './ingest'
import { confirmCapturedSms } from './confirm'

export type SmsDigest = {
  pending: number
  complete: number
  /** Sum of the pending expenses, 2 decimals. */
  total: string
  currency: string
  /** Newest first, at most five. */
  items: { id: string; title: string; amount: string; type: ParsedSms['type'] }[]
}

const DIGEST_ITEMS = 5

type PendingRow = { id: string; parsed: ParsedSms; suggestion: Partial<SmsSuggestion> | null; complete: boolean }

const idOf = (v: unknown): string | null =>
  v == null ? null : String(typeof v === 'object' ? (v as { id: string }).id : v)

/** The user's pending SMS, newest first, read with their own access. */
async function loadPending(payload: Payload, user: User): Promise<PendingRow[]> {
  const res = await payload.find({
    collection: 'captured-sms',
    where: { and: [{ user: { equals: user.id } }, { status: { equals: 'pending' } }] },
    sort: '-receivedAt',
    pagination: false,
    depth: 0,
    select: { parsed: true, suggestion: true, account: true },
    user,
    overrideAccess: false,
  })
  return res.docs
    .filter((d) => d.parsed)
    .map((d) => {
      const suggestion = (d.suggestion ?? null) as Partial<SmsSuggestion> | null
      return { id: String(d.id), parsed: d.parsed as ParsedSms, suggestion, complete: isCompleteSuggestion(suggestion, idOf(d.account)) }
    })
}

/** What the evening reminder shows: how many SMS wait, how many one tap can add. */
export async function smsDigest(payload: Payload, user: User): Promise<SmsDigest> {
  const [rows, settings] = await Promise.all([
    loadPending(payload, user),
    payload.find({
      collection: 'user-settings',
      where: { user: { equals: user.id } },
      limit: 1,
      depth: 0,
      context: { internal: true },
      select: { currency: true },
    }),
  ])
  const typeOf = (r: PendingRow) => (r.suggestion?.type ?? r.parsed.type) as ParsedSms['type']
  // Paise, so many small amounts add up exactly.
  const paise = rows
    .filter((r) => typeOf(r) === 'expense')
    .reduce((sum, r) => sum + Math.round((parseFloat(r.parsed.amount) || 0) * 100), 0)
  return {
    pending: rows.length,
    complete: rows.filter((r) => r.complete).length,
    total: (paise / 100).toFixed(2),
    currency: String(settings.docs[0]?.currency || 'INR').toUpperCase(),
    items: rows.slice(0, DIGEST_ITEMS).map((r) => ({
      id: r.id,
      title: String(r.suggestion?.title || r.parsed.merchant || 'Transaction'),
      amount: r.parsed.amount,
      type: typeOf(r),
    })),
  }
}

/** Runs in progress per user, so overlapping "Add all" calls (a double tap, a retry) run one after another. */
const running = new Map<string, Promise<unknown>>()

/**
 * Confirms every pending SMS that one tap could add, as suggested. One failure doesn't
 * stop the rest; a second call finds nothing left to do. Calls for the same user are
 * serialised (in this process), so two overlapping calls can't both add the same SMS.
 */
export async function confirmCompleteSms(payload: Payload, user: User): Promise<{ confirmed: number; failed: number }> {
  const key = String(user.id)
  const prev = running.get(key) ?? Promise.resolve()
  const run = prev.catch(() => {}).then(() => confirmCompleteNow(payload, user))
  running.set(key, run)
  try {
    return await run
  } finally {
    if (running.get(key) === run) running.delete(key)
  }
}

async function confirmCompleteNow(payload: Payload, user: User): Promise<{ confirmed: number; failed: number }> {
  const rows = (await loadPending(payload, user)).filter((r) => r.complete)
  let confirmed = 0
  let failed = 0
  // Oldest first, like confirming them one by one as they came.
  for (const r of rows.reverse()) {
    try {
      await confirmCapturedSms(payload, user, r.id, {}, { fromApp: true })
      confirmed++
    } catch (e) {
      failed++
      payload.logger.warn(`SMS confirm-complete failed for ${r.id}: ${(e as Error).message}`)
    }
  }
  return { confirmed, failed }
}
