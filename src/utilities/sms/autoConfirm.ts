import type { Payload } from 'payload'
import type { ParsedSms } from './parse'
import type { SmsSuggestion } from './ingest'

/** Confirms in a row, all into the same category, before a merchant is trusted. */
export const TRUST_STREAK = 3

export type AutoConfirmSettings = { enabled: boolean; maxAmount: number }

const idOf = (v: unknown): string | null =>
  v == null ? null : String(typeof v === 'object' ? (v as { id: string }).id : v)

export async function loadAutoConfirmSettings(payload: Payload, userId: string): Promise<AutoConfirmSettings> {
  const res = await payload.find({
    collection: 'user-settings',
    where: { user: { equals: userId } },
    limit: 1,
    depth: 0,
    context: { internal: true },
    select: { smsAutoConfirm: true, smsAutoConfirmMaxAmount: true },
  })
  const s = res.docs[0]
  return { enabled: !!s?.smsAutoConfirm, maxAmount: Number(s?.smsAutoConfirmMaxAmount ?? 2000) }
}

/** Kinds of SMS that may be confirmed without review, given the user's settings. */
export function eligible(settings: AutoConfirmSettings, p: ParsedSms, s: SmsSuggestion, account: string | null): boolean {
  return (
    settings.enabled &&
    s.from === 'sms' &&
    // A split, or a payee paid for many different things, is always reviewed by hand.
    !s.parts?.length &&
    s.picksKind !== 'purpose' &&
    !!s.category &&
    !!account &&
    p.type !== 'transfer' &&
    s.type !== 'transfer' &&
    p.kind !== 'reversal' &&
    parseFloat(p.amount) <= settings.maxAmount
  )
}

/**
 * A merchant is trusted when its last TRUST_STREAK SMS were all confirmed into the
 * category this suggestion has, with no person and no split. Titles may differ (one
 * hotel, many dishes): the auto-added transaction takes the suggested title, which the
 * user can still edit. An undone auto-confirm among them breaks the streak.
 */
export async function isTrusted(payload: Payload, userId: string, merchantKey: string, s: SmsSuggestion): Promise<boolean> {
  if (!s.category || s.person || s.parts?.length || s.shares?.length) return false
  const recent = await payload.find({
    collection: 'captured-sms',
    where: {
      and: [
        { user: { equals: userId } },
        { merchantKey: { equals: merchantKey } },
        { or: [{ status: { equals: 'confirmed' } }, { autoUndone: { equals: true } }] },
      ],
    },
    sort: '-receivedAt',
    limit: TRUST_STREAK,
    depth: 1,
  })
  if (recent.docs.length < TRUST_STREAK) return false
  return recent.docs.every((d) => {
    const tx = d.transaction as Record<string, unknown> | null
    if (d.autoUndone || d.status !== 'confirmed' || !tx || typeof tx !== 'object') return false
    const split = (Array.isArray(d.parts) && d.parts.length > 1) || (Array.isArray(tx.shares) && tx.shares.length > 0)
    return tx.type === s.type && idOf(tx.category) === s.category && !idOf(tx.person) && !split
  })
}
