import { createHash } from 'crypto'
import type { Payload } from 'payload'
import { isUpiAppSender, looksFinancial, parseMandateSetup, parseSms, providerForSender, type ParsedSms } from './parse'
import { reminderFromMandate } from './mandate'
import { lastAccountForProvider } from './accountLearning'
import { refineUpiCredit } from './upiApps'
import type { User } from '@/payload-types'
import { findPossibleDuplicates } from '../duplicates'
import { fixMealWord, refreshTitleMonth, userTimeZone } from './mealTitle'
import { historySplit, type SmsPart } from './split'
import { isConfidentPrediction, nearestHistory, predictCategoryFromHistory } from '../ai/user-history'
import { eligible, isTrusted, loadAutoConfirmSettings, type AutoConfirmSettings } from './autoConfirm'
import { confirmCapturedSms } from './confirm'
import {
  categoryPicks,
  isMultiPurpose,
  loadNamedHistory,
  loadPayeeHistory,
  mostFrequentCategory,
  withNamed,
  usualPerson,
  purposePicks,
  type PastUse,
  type PicksKind,
  type SmsPick,
} from './picks'
import { guessNewMerchant } from './newMerchant'
import { buildSummaries, plainSummary, type SmsSummary, type SummaryDraft } from './summary'

export type IncomingSms = { sender: string; body: string; receivedAt: string }

export type SmsSuggestion = {
  title: string
  type: ParsedSms['type']
  category: string | null
  tags: string[]
  person: string | null
  toAccount: string | null
  /** Friends' shares, when a reply to the notification described a split. */
  shares?: { person: string; amount: string }[]
  /** Where the suggestion came from, best first; `reply`: the user's reply to the notification. */
  from: 'sms' | 'note' | 'model' | 'default' | 'reply' | 'ai'
  /** A transaction that may already record this payment (added by hand, a bit apart in time). */
  possibleDuplicate?: { id: string; title: string; amount: string; date: string }
  /** The payment split into parts (2+), confirmed as one transaction each. */
  parts?: SmsPart[]
  /** `history`: the payee's last split payment; `ai`: Split with AI. */
  partsFrom?: 'history' | 'ai'
  /** One-tap alternatives: past purposes of a many-purpose payee, else likely categories. */
  picks?: SmsPick[]
  picksKind?: PicksKind | null
}

export type IngestResult = {
  sender: string
  receivedAt: string
  /** `auto`: confirmed on arrival (trusted merchant); `transaction` is set. */
  status: 'pending' | 'auto' | 'duplicate' | 'unparsed' | 'exists' | 'ignored'
  id?: string
  transaction?: string
  /** For new pending and auto items: everything the phone needs to draw the notification card. */
  summary?: SmsSummary
}

const idOf = (v: unknown): string | null =>
  v == null ? null : String(typeof v === 'object' ? (v as { id: string }).id : v)
const num = (v: unknown) => parseFloat(String(v ?? '')) || 0

/** Same message from the same user → same hash, whichever sender variant (AD-/AX-/-S) delivered it. */
export function smsHash(userId: string, body: string): string {
  return createHash('sha256').update(`${userId}\n${body.replace(/\s+/g, ' ').trim()}`).digest('hex')
}

/** Merchant key for learning: case, spacing and a trailing VPA suffix don't matter. */
export function merchantKey(merchant: string | null): string | null {
  if (!merchant) return null
  const k = merchant.toUpperCase().replace(/\s+/g, ' ').trim()
  return k.length >= 3 ? k : null
}

/** Account SMS identifiers: "X7497, xx7618, pluxee-meal" → {"7497","7618","pluxee-meal"}. */
export function identifierTokens(raw: string | null | undefined): Set<string> {
  const out = new Set<string>()
  for (const t of String(raw ?? '').split(/[,\s]+/)) {
    const tok = t.trim().toLowerCase()
    if (!tok) continue
    const digits = tok.replace(/\D/g, '')
    out.add(/^x*\d+$/.test(tok) && digits.length >= 4 ? digits.slice(-4) : tok)
  }
  return out
}

const KIND_TITLE: Partial<Record<ParsedSms['kind'], string>> = {
  atm_withdrawal: 'ATM withdrawal',
  cash_deposit: 'Cash deposit',
  meal_credit: 'Meal wallet credit',
  imps_credit: 'IMPS credit',
  reversal: 'Refund',
  account_debit: 'Bank transfer',
}

/**
 * Merchants that stand for many different purchases (delivery apps, marketplaces).
 * A past transaction there tells us the category, not what was bought this time, so
 * the title stays generic.
 */
const AGGREGATORS: [RegExp, string][] = [
  [/ETERNAL|ZOMATO/i, 'Zomato order'],
  [/SWIGGY ?INST/i, 'Swiggy Instamart'],
  [/SWIGGY/i, 'Swiggy order'],
  [/BLINKIT/i, 'Blinkit order'],
  [/BB ?NOW|BIG ?BASKET/i, 'BigBasket order'],
  [/AMAZON/i, 'Amazon'],
  [/FLIPKART/i, 'Flipkart'],
  [/IRCTC/i, 'Train ticket - IRCTC'],
]
export const aggregatorTitle = (merchant: string | null) =>
  merchant ? AGGREGATORS.find(([re]) => re.test(merchant))?.[1] ?? null : null

function defaultTitle(p: ParsedSms): string {
  const agg = aggregatorTitle(p.merchant)
  if (agg) return agg
  if (p.kind === 'gift_card') return p.merchant ? `Gift card from ${titleCase(p.merchant)}` : 'Gift card'
  if (KIND_TITLE[p.kind] && !p.merchant) return KIND_TITLE[p.kind]!
  if (p.kind === 'atm_withdrawal') return 'ATM withdrawal'
  if (p.merchant && !p.merchant.includes('@')) return titleCase(p.merchant)
  return p.merchant ? `UPI to ${p.merchant}` : KIND_TITLE[p.kind] ?? 'Transaction'
}

const titleCase = (s: string) =>
  s.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase())

/** The note saved on the confirmed transaction: what the SMS said, minus the boilerplate. */
export function defaultNote(p: ParsedSms): string {
  const parts = [
    p.ref ? `Ref ${p.ref}` : null,
    p.merchant ? `${p.type === 'income' ? 'from' : 'to'} ${p.merchant}` : null,
    p.balance ? `Bal Rs ${p.balance}` : null,
  ].filter(Boolean)
  return `From SMS (${p.provider} ${p.kind.replace(/_/g, ' ')}). ${parts.join(' · ')}`.trim()
}

/** Payee as people's UPI IDs / SMS names store it: case, spacing and trailing dots don't matter. */
export const normPayee = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').replace(/[\s.]+$/, '').trim()

export function payeeTokens(raw: string | null | undefined): string[] {
  return String(raw ?? '').split(',').map(normPayee).filter(Boolean)
}

export type PersonRow = { id: string; name: string; tokens: string[] }

export async function loadPeople(payload: Payload, userId: string): Promise<PersonRow[]> {
  const res = await payload.find({
    collection: 'people',
    where: { and: [{ user: { equals: userId } }, { upiIds: { exists: true } }] },
    pagination: false,
    depth: 0,
    select: { name: true, upiIds: true },
  })
  return res.docs.map((d) => ({ id: String(d.id), name: d.name as string, tokens: payeeTokens(d.upiIds as string) }))
}

/** The person whose UPI IDs / SMS names include this SMS payee. */
export function matchPerson(people: PersonRow[], merchant: string | null): PersonRow | null {
  if (!merchant) return null
  const m = normPayee(merchant)
  return people.find((p) => p.tokens.includes(m)) ?? null
}

type AccountRow = { id: string; tokens: Set<string> }

export async function loadAccounts(payload: Payload, userId: string): Promise<AccountRow[]> {
  const res = await payload.find({
    collection: 'accounts',
    where: { user: { equals: userId } },
    limit: 100,
    depth: 0,
    pagination: false,
  })
  return res.docs.map((a) => ({ id: String(a.id), tokens: identifierTokens((a as { smsIdentifiers?: string }).smsIdentifiers) }))
}

export function resolveAccount(accounts: AccountRow[], hints: string[]): string | null {
  const wanted = hints.map((h) => [...identifierTokens(h)][0]).filter(Boolean)
  // An account matching more hints wins (card digits + "pluxee-meal" beats either alone).
  let best: { id: string; score: number } | null = null
  for (const a of accounts) {
    const score = wanted.filter((h) => a.tokens.has(h)).length
    if (score > 0 && (!best || score > best.score)) best = { id: a.id, score }
  }
  return best?.id ?? null
}

/**
 * An existing transaction this SMS describes: same bank reference (in `externalRef`
 * or quoted in the note), or else same account and amount within ±15 minutes.
 */
export async function findDuplicate(
  payload: Payload,
  userId: string,
  p: ParsedSms,
  accountId: string | null,
  receivedAt: string,
): Promise<string | null> {
  if (p.ref && p.ref.length >= 6) {
    const byRef = await payload.find({
      collection: 'transactions',
      where: {
        and: [
          { user: { equals: userId } },
          { or: [{ externalRef: { equals: p.ref } }, { note: { contains: p.ref } }] },
        ],
      },
      limit: 1,
      depth: 0,
    })
    if (byRef.docs[0]) return String(byRef.docs[0].id)
  }
  if (!accountId) return null
  const at = new Date(p.occurredAt ?? receivedAt).getTime()
  const window = 15 * 60_000
  const near = await payload.find({
    collection: 'transactions',
    where: {
      and: [
        { user: { equals: userId } },
        { or: [{ account: { equals: accountId } }, { toAccount: { equals: accountId } }] },
        { date: { greater_than_equal: new Date(at - window).toISOString() } },
        { date: { less_than_equal: new Date(at + window).toISOString() } },
      ],
    },
    limit: 20,
    depth: 0,
  })
  const hit = near.docs.find((t) => Math.abs(num(t.amount) - num(p.amount)) < 0.005)
  return hit ? String(hit.id) : null
}

type TxLike = { title?: string; type?: string; category?: unknown; tags?: unknown; person?: unknown; toAccount?: unknown }

const fromTx = (t: TxLike, from: SmsSuggestion['from']): SmsSuggestion => ({
  title: String(t.title ?? ''),
  type: (t.type as SmsSuggestion['type']) ?? 'expense',
  category: idOf(t.category),
  tags: Array.isArray(t.tags) ? (t.tags as unknown[]).map((x) => idOf(x)!).filter(Boolean) : [],
  person: idOf(t.person),
  toAccount: idOf(t.toAccount),
  from,
})

/**
 * Prefill for the pending item, from the user's own history:
 *  1. the transaction last confirmed from an SMS with the same merchant
 *  2. else the latest transaction whose note mentions the merchant (covers entries
 *     added by hand or imported before SMS capture existed)
 *  3. else just a category, from the MiniLM k-NN over past titles
 *  4. else (SMS only) the AI's guess for a merchant never paid before
 *
 * For SMS, a person or a payee paid for many different things gets a neutral title and
 * their past purposes as picks instead (their last title was usually wrong); everyone
 * else gets likely categories as picks.
 */
export async function suggest(
  payload: Payload,
  userId: string,
  p: ParsedSms,
  people: PersonRow[] = [],
  titleHint?: string | null,
  at?: Date,
  /** Epoch ms until which a new merchant may be asked about with the cloud AI. */
  aiDeadline?: number,
): Promise<SmsSuggestion> {
  // Bank statements (no time of day) keep the plain history suggestion.
  if (!at) return suggestSingle(payload, userId, p, people, titleHint)
  const key = merchantKey(p.merchant)
  const payee = matchPerson(people, p.merchant)
  const history = await loadPayeeHistory(payload, userId, { merchantKey: key, personId: payee?.id ?? null, type: p.type }).catch(
    () => [] as PastUse[],
  )
  const s =
    p.merchant && !aggregatorTitle(p.merchant) && isMultiPurpose(history, !!payee)
      ? await purposeSuggestion(payload, userId, p, payee, history, at)
      : await withCategoryPicks(payload, userId, await suggestSingle(payload, userId, p, people, titleHint, at, aiDeadline), history)
  // A payee last paid as a split is suggested split again.
  const parts = await historySplit(payload, userId, p, key, at).catch(() => null)
  return parts ? { ...s, parts, partsFrom: 'history' } : s
}

/**
 * A person or many-purpose payee: "Payment - Rony" in their usual category, with the
 * purposes they were paid for most often as picks. Never complete on its own.
 */
async function purposeSuggestion(
  payload: Payload,
  userId: string,
  p: ParsedSms,
  payee: PersonRow | null,
  history: PastUse[],
  at: Date,
): Promise<SmsSuggestion> {
  const name = payee?.name ?? titleCase(p.merchant ?? '')
  const [tz, named] = await Promise.all([
    userTimeZone(payload, userId),
    // Purposes typed by hand ("Lent to Faisal") fill the chips the payee's own history leaves.
    loadNamedHistory(payload, userId, { merchant: p.merchant, type: p.type }).catch(() => [] as PastUse[]),
  ])
  const picks = purposePicks(withNamed(history, named), at).map((pk) =>
    pk.title ? { ...pk, title: refreshTitleMonth(fixMealWord(pk.title, at, tz), at, tz) } : pk,
  )
  return {
    title: p.type === 'income' ? `From ${name}` : `Payment - ${name}`,
    type: p.type,
    category: mostFrequentCategory(history),
    tags: [],
    // A payee not saved on anyone but usually paid for one person keeps that person.
    person: payee?.id ?? usualPerson(history),
    toAccount: null,
    from: history.length ? 'sms' : 'default',
    picks,
    // Kept without picks too: it still must not be one-tap added or auto-confirmed.
    picksKind: 'purpose',
  }
}

/** Up to three likely categories, the suggested one first, as picks. */
async function withCategoryPicks(payload: Payload, userId: string, s: SmsSuggestion, history: PastUse[]): Promise<SmsSuggestion> {
  const neighbours = s.title.trim() ? ((await nearestHistory(payload, userId, s.title).catch(() => null)) ?? []) : []
  const ids = [...new Set([s.category, ...history.map((h) => h.category), ...neighbours.map((n) => n.categoryId)].filter((x): x is string => !!x))]
  if (!ids.length) return { ...s, picks: [], picksKind: null }
  const cats = await payload.find({
    collection: 'categories',
    where: { id: { in: ids } },
    limit: ids.length,
    depth: 0,
    select: { type: true, parent: true, isActive: true },
  })
  const usable = new Set(cats.docs.filter((c) => c.type === s.type && c.parent && c.isActive !== false).map((c) => String(c.id)))
  const picks = categoryPicks(s.category, history, neighbours, (id) => usable.has(id))
  return { ...s, picks, picksKind: picks.length ? 'category' : null }
}

async function suggestSingle(
  payload: Payload,
  userId: string,
  p: ParsedSms,
  people: PersonRow[] = [],
  /** Better title than the merchant when nothing was learned (e.g. a bank statement's note). */
  titleHint?: string | null,
  /** When the payment happened; a reused title's meal word is matched to it. */
  at?: Date,
  aiDeadline?: number,
): Promise<SmsSuggestion> {
  const key = merchantKey(p.merchant)
  // A payee saved on a person fills in the person, whichever way the rest is suggested.
  const payee = matchPerson(people, p.merchant)
  const withPerson = (s: SmsSuggestion): SmsSuggestion => (payee && !s.person ? { ...s, person: payee.id } : s)
  // A learned "Dinner - Zomato order" must not label a lunchtime order.
  // Only with a real time: statement rows have a date but no time of day.
  const when = at ?? null
  let tz: string | null = null
  const learnedTitle = async (title: string) => {
    if (!when) return title
    tz ??= await userTimeZone(payload, userId)
    return refreshTitleMonth(fixMealWord(title, when, tz), when, tz)
  }

  if (key) {
    const learned = await payload.find({
      collection: 'captured-sms',
      where: {
        and: [{ user: { equals: userId } }, { merchantKey: { equals: key } }, { status: { equals: 'confirmed' } }],
      },
      sort: '-receivedAt',
      limit: 5,
      depth: 1,
    })
    for (const c of learned.docs) {
      const tx = c.transaction as TxLike | null
      if (tx && typeof tx === 'object' && tx.type === p.type) {
        const s = fromTx(tx, 'sms')
        return withPerson({ ...s, title: await learnedTitle(s.title) })
      }
    }

    if (p.merchant && p.merchant.length >= 4) {
      const noted = await payload.find({
        collection: 'transactions',
        where: {
          and: [{ user: { equals: userId } }, { type: { equals: p.type } }, { note: { contains: p.merchant } }],
        },
        sort: '-date',
        limit: 1,
        depth: 0,
      })
      if (noted.docs[0]) {
        const s = fromTx(noted.docs[0] as TxLike, 'note')
        return withPerson({ ...s, title: aggregatorTitle(p.merchant) ?? (await learnedTitle(s.title)) })
      }
    }
  }

  const title =
    payee && p.type === 'expense' ? `Paid ${payee.name}` : payee ? `From ${payee.name}` : titleHint || defaultTitle(p)
  let category: string | null = null
  let tags: string[] = []
  let person: string | null = payee?.id ?? null
  try {
    const pred = await predictCategoryFromHistory(payload, userId, { type: p.type, title })
    if (pred?.category && isConfidentPrediction(pred)) {
      category = String(pred.category.id)
      tags = pred.tags
    }
    person ??= pred?.person ?? null
  } catch {
    // The embedding model may be unavailable; the user picks a category on confirm.
  }
  if (!category && at && !payee) {
    // Nothing learned about this payee: ask the AI, else MiniLM over category names.
    tz ??= await userTimeZone(payload, userId)
    const guess = await guessNewMerchant(payload, userId, p, {
      at,
      timeZone: tz,
      title,
      keepTitle: !!titleHint || !!aggregatorTitle(p.merchant),
      aiMs: aiDeadline ? aiDeadline - Date.now() : 0,
    })
    return { title: guess.title, type: p.type, category: guess.category, tags, person, toAccount: null, from: guess.from }
  }
  return { title, type: p.type, category, tags, person, toAccount: null, from: category ? 'model' : 'default' }
}

/** Cloud AI time for one ingest call, shared by all its new merchants (the phone waits ~35s). */
export const INGEST_AI_BUDGET_MS = 20_000

/**
 * A suggestion one tap can add: it has a category and account (and a destination for a
 * transfer). A possible duplicate needs a look, not a one-tap Add; so does a many-purpose payee.
 */
export function isCompleteSuggestion(s: Partial<SmsSuggestion> | null | undefined, account: string | null): boolean {
  return (
    !!s &&
    !!s.category &&
    !!account &&
    (s.type !== 'transfer' || !!s.toAccount) &&
    !s.possibleDuplicate &&
    s.picksKind !== 'purpose'
  )
}

/** Stores new SMS as pending items (or duplicates / unparsed). Re-sending the same SMS is a no-op. */
export async function ingestSms(payload: Payload, userId: string, messages: IncomingSms[]): Promise<IngestResult[]> {
  return (await ingestSmsBatch(payload, userId, messages)).results
}

/**
 * `ingestSms`, plus the accounts whose balance this batch's new SMS reported (for the
 * balance check after it).
 */
export async function ingestSmsBatch(
  payload: Payload,
  userId: string,
  messages: IncomingSms[],
): Promise<{ results: IngestResult[]; balanceAccounts: string[] }> {
  const balanceAccounts = new Set<string>()
  let accounts: AccountRow[] | null = null
  let people: PersonRow[] | null = null
  let auto: AutoConfirmSettings | null = null
  const lastByProvider = new Map<ParsedSms['provider'], string | null>()
  const results: IngestResult[] = []
  // Pending / auto results still waiting for their card summary, filled in one batch.
  const drafts: { result: IngestResult; draft: SummaryDraft }[] = []
  const aiDeadline = Date.now() + INGEST_AI_BUDGET_MS

  for (const msg of messages) {
    const base = { sender: msg.sender, receivedAt: msg.receivedAt }
    if (!providerForSender(msg.sender)) {
      results.push({ ...base, status: 'ignored' })
      continue
    }
    // A UPI app notification has no ref or time in it ("Rony paid you ₹5,000" every
    // month), so its post time (stable across re-posts and retries) makes it unique.
    const hash = smsHash(userId, isUpiAppSender(msg.sender) ? `${msg.body}\n@${msg.receivedAt}` : msg.body)
    const existing = await payload.find({ collection: 'captured-sms', where: { hash: { equals: hash } }, limit: 1, depth: 0 })
    if (existing.docs[0]) {
      results.push({ ...base, status: 'exists', id: String(existing.docs[0].id) })
      continue
    }

    const parsed = parseSms(msg.sender, msg.body)
    // A mandate set up (no money moves) or charged means a recurring payment: keep a
    // reminder for it. Never fails the ingest.
    const mandate = parsed?.kind === 'mandate' ? parsed : parsed ? null : parseMandateSetup(msg.sender, msg.body)
    if (mandate) {
      await reminderFromMandate(payload, userId, mandate, undefined, msg.receivedAt).catch((e) =>
        payload.logger.warn(`Mandate reminder failed: ${(e as Error).message}`),
      )
    }
    if (!parsed && (isUpiAppSender(msg.sender) || !looksFinancial(msg.body))) {
      results.push({ ...base, status: 'ignored' })
      continue
    }

    let account: string | null = null
    let duplicateOf: string | null = null
    let suggestion: SmsSuggestion | null = null
    if (parsed) {
      accounts ??= await loadAccounts(payload, userId)
      account = resolveAccount(accounts, parsed.accountHints)
      // No account number in the SMS at all: the account its bank's SMS last went to.
      if (!account && !parsed.accountHints.length) {
        if (!lastByProvider.has(parsed.provider))
          lastByProvider.set(parsed.provider, await lastAccountForProvider(payload, userId, parsed.provider))
        account = lastByProvider.get(parsed.provider) ?? null
      }
      duplicateOf = await findDuplicate(payload, userId, parsed, account, msg.receivedAt)
      if (!duplicateOf) {
        people ??= await loadPeople(payload, userId)
        suggestion = await suggest(payload, userId, parsed, people, null, new Date(parsed.occurredAt ?? msg.receivedAt), aiDeadline)
        suggestion = await refineUpiCredit(payload, userId, parsed, suggestion)
        // A category changed after picking (UPI app credits) still leads the picks.
        const picked = suggestion.category
        if (picked && suggestion.picksKind === 'category' && suggestion.picks?.[0]?.category !== picked) {
          suggestion.picks = [{ category: picked }, ...(suggestion.picks ?? []).filter((x) => x.category !== picked)].slice(0, 3)
        }
        const [dup] = await findPossibleDuplicates(payload, userId, {
          type: parsed.type,
          amount: parsed.amount,
          date: parsed.occurredAt ?? msg.receivedAt,
          title: suggestion.title,
          fromSms: true,
        }).catch(() => [])
        if (dup) suggestion.possibleDuplicate = { id: dup.id, title: dup.title, amount: dup.amount, date: dup.date }
      }
    }

    if (parsed?.balance != null && account) balanceAccounts.add(account)
    const status: IngestResult['status'] = !parsed ? 'unparsed' : duplicateOf ? 'duplicate' : 'pending'
    const doc = await payload.create({
      collection: 'captured-sms',
      data: {
        user: userId,
        sender: msg.sender,
        body: msg.body,
        receivedAt: msg.receivedAt,
        hash,
        status,
        parsed: parsed ?? undefined,
        merchantKey: merchantKey(parsed?.merchant ?? null),
        suggestion: suggestion ?? undefined,
        account,
        transaction: duplicateOf,
      },
    })
    const draft: SummaryDraft | null =
      parsed && suggestion
        ? { id: String(doc.id), parsed, suggestion, account, receivedAt: msg.receivedAt, complete: isCompleteSuggestion(suggestion, account) }
        : null

    if (status === 'pending' && parsed && suggestion && !suggestion.possibleDuplicate && suggestion.picksKind !== 'purpose') {
      auto ??= await loadAutoConfirmSettings(payload, userId)
      const key = merchantKey(parsed.merchant)
      if (key && eligible(auto, parsed, suggestion, account) && (await isTrusted(payload, userId, key, suggestion))) {
        try {
          const user = (await payload.findByID({ collection: 'users', id: userId, depth: 0 })) as User
          const { transaction } = await confirmCapturedSms(payload, user, String(doc.id), {}, { fromApp: true })
          await payload.update({ collection: 'captured-sms', id: doc.id, data: { autoConfirmed: true } })
          const result: IngestResult = { ...base, status: 'auto', id: String(doc.id), transaction }
          results.push(result)
          drafts.push({ result, draft: draft! })
          continue
        } catch (e) {
          // Leave it pending for review; the user sees it as usual.
          payload.logger.warn(`SMS auto-confirm failed for ${doc.id}: ${(e as Error).message}`)
        }
      }
    }

    const result: IngestResult = { ...base, status, id: String(doc.id) }
    results.push(result)
    if (status === 'pending' && draft) drafts.push({ result, draft })
  }

  if (drafts.length) {
    // The items are saved already; a failed lookup must not lose the response.
    const summaries = await buildSummaries(payload, userId, drafts.map((d) => d.draft)).catch((e) => {
      payload.logger.warn(`SMS summary lookup failed: ${(e as Error).message}`)
      return drafts.map(({ draft }) => plainSummary(draft))
    })
    drafts.forEach((d, i) => (d.result.summary = summaries[i]))
  }
  return { results, balanceAccounts: [...balanceAccounts] }
}
