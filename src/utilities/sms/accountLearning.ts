import type { Payload } from 'payload'
import type { User } from '@/payload-types'
import { identifierTokens } from './ingest'
import { parseSms, SMS_SENDERS, type ParsedSms, type SmsProvider } from './parse'

/**
 * How an SMS finds its account without setup: identifiers read from a pasted SMS,
 * identifiers learnt when the user picks the account while confirming, and the last
 * account used for the same bank when an SMS names no account at all.
 */

type AccountRow = { id: string; name: string; smsIdentifiers: string | null }

async function loadAccounts(payload: Payload, user: User): Promise<AccountRow[]> {
  const res = await payload.find({
    collection: 'accounts',
    where: { user: { equals: user.id } },
    user,
    overrideAccess: false,
    depth: 0,
    limit: 200,
    pagination: false,
    select: { name: true, smsIdentifiers: true },
  })
  return res.docs.map((a) => ({
    id: String(a.id),
    name: String((a as { name?: string }).name ?? ''),
    smsIdentifiers: ((a as { smsIdentifiers?: string | null }).smsIdentifiers ?? null) || null,
  }))
}

/** Hints as account identifiers, normalised the way matching does ("XX7497" → "7497"). */
export function hintTokens(hints: string[]): string[] {
  return [...new Set(hints.flatMap((h) => [...identifierTokens(h)]))]
}

export type SmsIdentifyResult = {
  /** False when no known bank / wallet format matched. */
  found: boolean
  provider: SmsProvider | null
  kind: ParsedSms['kind'] | null
  /** Identifiers to add, normalised (e.g. "7497", "pluxee-meal"). */
  identifiers: string[]
  /** The account this SMS goes to today, if any. */
  matchedAccount: { id: string; name: string } | null
  /** Identifiers another account already has (that account would keep winning). */
  conflicts: { identifier: string; account: { id: string; name: string } }[]
}

/**
 * Reads a pasted SMS. The sender isn't pasted, so every known sender is tried; the
 * first one whose format matches wins.
 */
export async function identifySms(payload: Payload, user: User, body: string, forAccount?: string | null): Promise<SmsIdentifyResult> {
  const text = body.trim()
  let parsed: ParsedSms | null = null
  for (const s of SMS_SENDERS) {
    parsed = parseSms(s.exact ? s.pattern : `AD-${s.pattern}-S`, text)
    if (parsed) break
  }
  if (!parsed) return { found: false, provider: null, kind: null, identifiers: [], matchedAccount: null, conflicts: [] }

  const identifiers = hintTokens(parsed.accountHints)
  const accounts = await loadAccounts(payload, user)
  let matched: AccountRow | null = null
  let best = 0
  for (const a of accounts) {
    const tokens = identifierTokens(a.smsIdentifiers)
    const score = identifiers.filter((t) => tokens.has(t)).length
    if (score > best) { best = score; matched = a }
  }
  const conflicts = identifiers.flatMap((identifier) =>
    accounts
      .filter((a) => a.id !== forAccount && identifierTokens(a.smsIdentifiers).has(identifier))
      .map((a) => ({ identifier, account: { id: a.id, name: a.name } })),
  )
  return {
    found: true,
    provider: parsed.provider,
    kind: parsed.kind,
    identifiers,
    matchedAccount: matched ? { id: matched.id, name: matched.name } : null,
    conflicts,
  }
}

/**
 * The user picked `accountId` for an SMS that matched no account: add the SMS's
 * identifiers to it, so the next one matches by itself. An identifier another account
 * already has is left alone (that account keeps it). Returns what was added.
 */
export async function learnIdentifiers(payload: Payload, user: User, accountId: string, hints: string[]): Promise<string[]> {
  const wanted = hintTokens(hints)
  if (!wanted.length) return []
  const accounts = await loadAccounts(payload, user)
  const target = accounts.find((a) => a.id === accountId)
  if (!target) return []
  const taken = new Set(accounts.flatMap((a) => [...identifierTokens(a.smsIdentifiers)]))
  const add = wanted.filter((t) => !taken.has(t))
  if (!add.length) return []
  const next = [target.smsIdentifiers?.trim(), ...add].filter(Boolean).join(', ')
  await payload.update({
    collection: 'accounts',
    id: accountId,
    data: { smsIdentifiers: next },
    user,
    overrideAccess: false,
    depth: 0,
  })
  return add
}

/**
 * For an SMS that names no account (some Federal UPI formats don't): the account the
 * user's latest confirmed SMS from the same bank went to.
 */
export async function lastAccountForProvider(payload: Payload, userId: string, provider: SmsProvider): Promise<string | null> {
  const res = await payload.find({
    collection: 'captured-sms',
    where: { and: [{ user: { equals: userId } }, { status: { equals: 'confirmed' } }, { account: { exists: true } }] },
    sort: '-receivedAt',
    limit: 50,
    depth: 0,
    select: { parsed: true, account: true },
  })
  for (const d of res.docs) {
    const p = (d as { parsed?: ParsedSms | null }).parsed
    const acct = (d as { account?: unknown }).account
    if (p?.provider === provider && acct) return String(typeof acct === 'object' ? (acct as { id: string }).id : acct)
  }
  return null
}
