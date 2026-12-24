import type { Payload } from 'payload'
import type { ParsedSms } from './parse'
import { MAX_PICKS, pickLabel, type PicksKind } from './picks'
import { merchantKey, type SmsSuggestion } from './ingest'
import { merchantAmounts, unusualAmount, type UnusualAlert } from './alerts'

/**
 * What the phone needs to draw a pending / auto-added SMS as a transaction card in the
 * notification, names and colours included, so it never calls back to render one.
 */
export type SmsSummary = {
  amount: string
  type: ParsedSms['type']
  title: string
  /** Pending only: the suggestion has everything a transaction needs, so one tap can add it. */
  complete?: boolean
  date: string
  currency: string
  category: SummaryCategory | null
  account: { id: string; name: string } | null
  toAccount: { id: string; name: string } | null
  person: { id: string; name: string; avatarUrl: string | null } | null
  /** `color` is the text, `bgColor` the chip, as in the app. */
  tags: { id: string; name: string; color: string | null; bgColor: string | null }[]
  split: { parts: number } | null
  possibleDuplicate: { title: string; amount: string; date: string } | null
  /** An expense well above what this merchant is usually paid; `usual` is the median, whole rupees. */
  alert: UnusualAlert | null
  source: 'sms' | 'gpay' | 'phonepe'
  picks: { label: string; category: SummaryCategory; title?: string }[]
  picksKind: PicksKind | null
}

type SummaryCategory = { id: string; name: string; icon: string; color: string | null; bgColor: string | null }

export type SummaryDraft = {
  /** The captured SMS; left out of its merchant's usual amount. */
  id?: string
  parsed: ParsedSms
  suggestion: SmsSuggestion
  account: string | null
  receivedAt: string
  complete?: boolean
}

const uniq = (ids: (string | null | undefined)[]) => [...new Set(ids.filter((x): x is string => !!x))]

/** Media files are served to the signed-in phone at a stable URL (it sends its JWT). */
function mediaUrl(payload: Payload, filename: string): string {
  const base = (payload.config.serverURL || process.env.NEXT_PUBLIC_SERVER_URL || '').replace(/\/+$/, '')
  return `${base}/api/media/file/${encodeURIComponent(filename)}`
}

/** Ids only, no names: what the card falls back to when the lookups fail. */
export function plainSummary({ parsed, suggestion: x, receivedAt, complete }: SummaryDraft): SmsSummary {
  return {
    amount: parsed.amount,
    type: x.type,
    title: x.title,
    ...(complete !== undefined ? { complete } : {}),
    date: new Date(parsed.occurredAt ?? receivedAt).toISOString(),
    currency: 'INR',
    category: null,
    account: null,
    toAccount: null,
    person: null,
    tags: [],
    split: null,
    possibleDuplicate: null,
    alert: null,
    source: parsed.provider === 'gpay' || parsed.provider === 'phonepe' ? parsed.provider : 'sms',
    picks: [],
    picksKind: null,
  }
}

/** Rich summaries for every draft, in order, from one batch of lookups. */
export async function buildSummaries(payload: Payload, userId: string, drafts: SummaryDraft[]): Promise<SmsSummary[]> {
  if (!drafts.length) return []
  const s = drafts.map((d) => d.suggestion)
  const catIds = uniq(s.flatMap((x) => [x.category, ...(x.picks ?? []).map((p) => p.category)]))
  const accountIds = uniq([...drafts.map((d) => d.account), ...s.map((x) => x.toAccount)])
  const personIds = uniq(s.map((x) => x.person))
  const tagIds = uniq(s.flatMap((x) => x.tags ?? []))
  const owned = { user: { equals: userId } }
  // A merchant's usual amount: expenses only, the drafts' own SMS left out.
  const keyOf = (d: SummaryDraft) => (d.suggestion.type === 'expense' && d.parsed.type === 'expense' ? merchantKey(d.parsed.merchant) : null)
  const merchantKeys = uniq(drafts.map(keyOf))

  const [cats, accounts, people, tags, settings, amounts] = await Promise.all([
    catIds.length
      ? payload.find({
          collection: 'categories',
          where: { id: { in: catIds } },
          limit: catIds.length,
          depth: 0,
          select: { name: true, icon: true, color: true, bgColor: true, type: true },
        })
      : null,
    accountIds.length
      ? payload.find({ collection: 'accounts', where: { and: [{ id: { in: accountIds } }, owned] }, limit: accountIds.length, depth: 0, select: { name: true } })
      : null,
    personIds.length
      ? payload.find({ collection: 'people', where: { and: [{ id: { in: personIds } }, owned] }, limit: personIds.length, depth: 0, select: { name: true, avatar: true } })
      : null,
    tagIds.length
      ? payload.find({ collection: 'tags', where: { and: [{ id: { in: tagIds } }, owned] }, limit: tagIds.length, depth: 0, select: { name: true, color: true, bgColor: true } })
      : null,
    payload.find({ collection: 'user-settings', where: owned, limit: 1, depth: 0, context: { internal: true }, select: { currency: true } }),
    merchantAmounts(payload, userId, merchantKeys, uniq(drafts.map((d) => d.id))),
  ])

  const avatarIds = uniq((people?.docs ?? []).map((p) => (p.avatar == null ? null : String(typeof p.avatar === 'object' ? p.avatar.id : p.avatar))))
  const media = avatarIds.length
    ? await payload.find({ collection: 'media', where: { id: { in: avatarIds } }, limit: avatarIds.length, depth: 0, select: { filename: true }, overrideAccess: true })
    : null
  const fileOf = new Map((media?.docs ?? []).filter((m) => m?.filename).map((m) => [String(m.id), m.filename as string]))

  const catOf = new Map((cats?.docs ?? []).map((c) => [String(c.id), c]))
  const accountOf = new Map((accounts?.docs ?? []).map((a) => [String(a.id), { id: String(a.id), name: String(a.name ?? '') }]))
  const personOf = new Map(
    (people?.docs ?? []).map((p) => {
      const avatar = p.avatar == null ? null : String(typeof p.avatar === 'object' ? p.avatar.id : p.avatar)
      const file = avatar ? fileOf.get(avatar) : undefined
      return [String(p.id), { id: String(p.id), name: String(p.name ?? ''), avatarUrl: file ? mediaUrl(payload, file) : null }]
    }),
  )
  const tagOf = new Map((tags?.docs ?? []).map((t) => [String(t.id), { id: String(t.id), name: String(t.name ?? ''), color: (t.color as string) || null, bgColor: (t.bgColor as string) || null }]))
  const currency = String(settings.docs[0]?.currency || 'INR').toUpperCase()

  const category = (id: string | null | undefined): SummaryCategory | null => {
    const c = id ? catOf.get(id) : undefined
    return c
      ? { id: String(c.id), name: String(c.name ?? ''), icon: String(c.icon || 'folder'), color: (c.color as string) || null, bgColor: (c.bgColor as string) || null }
      : null
  }

  return drafts.map((d) => {
    const { parsed, suggestion: x, account, receivedAt, complete } = d
    const key = keyOf(d)
    const picks = (x.picks ?? [])
      .map((p) => {
        const c = category(p.category)
        // A pick of another type could not be confirmed (e.g. an income category on a debit).
        if (!c || catOf.get(c.id)?.type !== x.type) return null
        // bgColor too: `color` is mostly the white icon drawn on it.
        return { label: pickLabel(p, c.name), category: c, ...(p.title ? { title: p.title } : {}) }
      })
      .filter((p): p is NonNullable<typeof p> => !!p)
      .slice(0, MAX_PICKS)
    const parts = x.parts?.length ? x.parts.length : x.shares?.length ? x.shares.length + 1 : 0
    return {
      amount: parsed.amount,
      type: x.type,
      title: x.title,
      ...(complete !== undefined ? { complete } : {}),
      date: new Date(parsed.occurredAt ?? receivedAt).toISOString(),
      currency,
      category: category(x.category),
      account: account ? (accountOf.get(account) ?? null) : null,
      toAccount: x.toAccount ? (accountOf.get(x.toAccount) ?? null) : null,
      person: x.person ? (personOf.get(x.person) ?? null) : null,
      tags: (x.tags ?? []).map((t) => tagOf.get(t)).filter((t): t is NonNullable<typeof t> => !!t),
      split: parts >= 2 ? { parts } : null,
      possibleDuplicate: x.possibleDuplicate
        ? { title: x.possibleDuplicate.title, amount: x.possibleDuplicate.amount, date: x.possibleDuplicate.date }
        : null,
      alert: key ? unusualAmount(parseFloat(parsed.amount), amounts.get(key) ?? []) : null,
      source: parsed.provider === 'gpay' || parsed.provider === 'phonepe' ? parsed.provider : 'sms',
      picks,
      picksKind: picks.length ? (x.picksKind ?? null) : null,
    }
  })
}
