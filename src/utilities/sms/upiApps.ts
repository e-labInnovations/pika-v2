import type { Payload, Where } from 'payload'
import type { ParsedSms } from './parse'
import type { SmsSuggestion } from './ingest'

/**
 * Money received through Google Pay / PhonePe (kind `upi_credit`, see parse.ts).
 * Federal Bank sends no SMS for incoming UPI, so these notifications are the only
 * record. Account: the one whose SMS identifiers include "gpay" / "phonepe".
 */

// Same as ingest's normPayee; not imported, as ingest imports this file.
const normPayee = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').replace(/[\s.]+$/, '').trim()

const idOf = (v: unknown): string | null =>
  v == null ? null : String(typeof v === 'object' ? (v as { id: string }).id : v)

/** Category names a repayment goes to, by what the person last owed for. */
const LOAN_REPAID = /^loan repaid$/i
const SPLIT_REPAID = /^split repayment$/i

async function categoryNamed(payload: Payload, userId: string, re: RegExp): Promise<string | null> {
  const res = await payload.find({
    collection: 'categories',
    // Transactions take only subcategories.
    where: { and: [{ user: { equals: userId } }, { type: { equals: 'income' } }, { parent: { exists: true } }] },
    pagination: false,
    depth: 0,
    select: { name: true },
  })
  const hit = res.docs.find((c) => re.test(String(c.name ?? '').trim()))
  return hit ? String(hit.id) : null
}

/** The person whose name is exactly the payer's ("RONY K" ↔ "Rony K"): apps show the UPI name, not the SMS-truncated one. */
async function personByName(payload: Payload, userId: string, payer: string | null): Promise<{ id: string; name: string } | null> {
  if (!payer) return null
  const res = await payload.find({
    collection: 'people',
    where: { user: { equals: userId } },
    pagination: false,
    depth: 0,
    select: { name: true },
  })
  const want = normPayee(payer)
  const hits = res.docs.filter((p) => normPayee(String(p.name ?? '')) === want)
  return hits.length === 1 ? { id: String(hits[0].id), name: String(hits[0].name) } : null
}

/**
 * What the person last owed for: money lent to them (an expense with them as the
 * person) or their share of a split. The more recent one wins.
 */
async function lastOwed(payload: Payload, userId: string, personId: string): Promise<'loan' | 'split' | null> {
  const latest = (where: Where) =>
    payload
      .find({
        collection: 'transactions',
        where: { and: [{ user: { equals: userId } }, { type: { equals: 'expense' } }, where] },
        sort: '-date',
        limit: 1,
        depth: 0,
        select: { date: true },
      })
      .then((r) => (r.docs[0]?.date ? Date.parse(String(r.docs[0].date)) : 0))
  const [lent, split] = await Promise.all([
    latest({ person: { equals: personId } }),
    latest({ 'shares.person': { equals: personId } }),
  ])
  if (!lent && !split) return null
  return split > lent ? 'split' : 'loan'
}

/**
 * Fills in what history couldn't for a UPI app credit: the payer as a person (by exact
 * name), "From <name>" as the title, and "Loan Repaid" / "Split repayment" as the
 * category when the person owed for a loan or a split and the user has that category.
 * Only touches a suggestion not learned from the user's own confirms (`model`,
 * `default`, or `ai`, whose title is kept unless the payer turns out to be a person).
 */
export async function refineUpiCredit(
  payload: Payload,
  userId: string,
  p: ParsedSms,
  s: SmsSuggestion,
): Promise<SmsSuggestion> {
  if (p.kind !== 'upi_credit' || (s.from !== 'model' && s.from !== 'default' && s.from !== 'ai')) return s
  let out = s
  if (!out.person) {
    const byName = await personByName(payload, userId, p.merchant)
    // A bare payer name reads like an expense; "From …" says it was received.
    out = byName
      ? { ...out, person: byName.id, title: `From ${byName.name}` }
      : s.from !== 'ai' && p.merchant && !/^from /i.test(out.title)
        ? { ...out, title: `From ${out.title}` }
        : out
  }
  const person = idOf(out.person)
  if (!person) return out
  const owed = await lastOwed(payload, userId, person)
  const category = owed ? await categoryNamed(payload, userId, owed === 'split' ? SPLIT_REPAID : LOAN_REPAID) : null
  return category ? { ...out, category, from: out.from === 'default' ? 'model' : out.from } : out
}
