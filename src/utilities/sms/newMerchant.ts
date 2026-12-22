import { Type } from '@google/genai'
import type { Payload } from 'payload'
import { withoutOrphans } from '../archived'
import { processStructuredText } from '../ai/service'
import { predictCategoryWithEmbeddings, SCORE_THRESHOLD } from '../ai/minilm'
import type { Category } from '@/payload-types'
import type { ParsedSms } from './parse'

/**
 * Prefill for a payee the user has never paid before (no SMS, note or confident
 * history match). On production data these 25 SMS kept the bank's truncated name
 * ("Nanma superm") and no category, so every one was retyped.
 *
 * Order: the cloud AI (one short call, retried / switched model by the AI service),
 * then MiniLM over category names, then nothing.
 */
export type NewMerchantGuess = { title: string; category: string | null; from: 'ai' | 'model' | 'default' }

/** The phone waits ~35s for the whole ingest; one guess may take this long at most. */
export const NEW_MERCHANT_AI_TIMEOUT_MS = 8_000
const MIN_AI_MS = 1_500

const SYSTEM = `You help a personal finance app label a payment to a merchant the user has never paid before. The merchant name comes from an Indian bank SMS and is often cut off after about 12 characters. Return only JSON matching the schema.`

const SCHEMA = {
  type: Type.OBJECT,
  required: ['categoryId', 'title'],
  properties: {
    categoryId: { type: Type.STRING, description: 'One child category ID from the list, or empty string if none fits' },
    title: { type: Type.STRING, description: "The merchant's name, cleaned up" },
  },
}

export const titleCase = (s: string) => s.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase())

/** Worth asking about: a name, not a bare UPI ID or a couple of letters. */
export function askableMerchant(merchant: string | null): merchant is string {
  return !!merchant && !merchant.includes('@') && merchant.replace(/[^a-z]/gi, '').length >= 3
}

/**
 * The AI's title, if it is still clearly this merchant: it must keep the first word of
 * the SMS name ("Nanma superm" → "Nanma Supermarket", never "Groceries").
 */
export function acceptTitle(aiTitle: unknown, merchant: string): string | null {
  if (typeof aiTitle !== 'string') return null
  const t = aiTitle.replace(/\s+/g, ' ').trim()
  if (t.length < 3 || t.length > 40) return null
  const first = merchant.trim().split(/\s+/)[0]?.toLowerCase() ?? ''
  if (first.length >= 2 && !t.toLowerCase().startsWith(first)) return null
  return t
}

type CategoryRow = { id: string; name: string; parent: string }

async function childCategories(payload: Payload, userId: string, type: ParsedSms['type']): Promise<CategoryRow[]> {
  const sys = await payload.find({ collection: 'users', where: { role: { equals: 'system' } }, limit: 100, depth: 0 })
  const owners = [userId, ...sys.docs.map((u) => String(u.id))]
  const res = await payload.find({
    collection: 'categories',
    where: { and: [{ type: { equals: type } }, { isActive: { equals: true } }, { user: { in: owners } }] },
    limit: 500,
    depth: 0,
    select: { name: true, parent: true, user: true, type: true, isActive: true },
  })
  const all = withoutOrphans(res.docs as Category[])
  const nameOf = new Map(all.map((c) => [String(c.id), c.name]))
  return all
    .filter((c) => c.parent)
    .map((c) => {
      const pid = String(typeof c.parent === 'object' ? c.parent?.id : c.parent)
      return { id: String(c.id), name: c.name, parent: nameOf.get(pid) ?? '' }
    })
}

function localTime(at: Date, timeZone: string): string {
  const zone = !timeZone || timeZone === 'UTC' ? 'Asia/Kolkata' : timeZone
  try {
    return new Intl.DateTimeFormat('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: zone }).format(at)
  } catch {
    return at.toISOString()
  }
}

export function buildPrompt(p: ParsedSms, at: Date, timeZone: string, cats: CategoryRow[]): string {
  const list = cats.map((c) => `- ${c.id}: ${c.parent ? `${c.parent} / ` : ''}${c.name}`).join('\n')
  return `
PAYMENT:
- Merchant (as the bank wrote it): ${p.merchant}
- Kind: ${p.kind.replace(/_/g, ' ')} (${p.type})
- Amount: Rs ${p.amount}
- Local time: ${localTime(at, timeZone)}

CATEGORIES ("- <id>: Parent / Child"):
${list}

RULES:
- categoryId: the child category this payment most likely belongs to, judging by the merchant's name, the amount and the time. Empty string when the name says nothing about what was bought (a person's name, initials).
- title: the merchant's name in Title Case. Complete a word cut off at the end only when it is obvious ("Nanma superm" → "Nanma Supermarket", "MKM CHIKEN 2" → "MKM Chicken"). Never add words that are not there, never replace the name with a description. Keep the first word as written.
`.trim()
}

/**
 * Asks the AI for a category and a clean title. Null when AI is off, has no key, is
 * over quota, times out or answers with something unusable.
 */
async function askAI(
  payload: Payload,
  userId: string,
  p: ParsedSms & { merchant: string },
  at: Date,
  timeZone: string,
  timeoutMs: number,
): Promise<{ title: string | null; category: string | null } | null> {
  const cats = await childCategories(payload, userId, p.type)
  if (!cats.length) return null
  try {
    const { data } = await processStructuredText(
      payload,
      userId,
      { systemPrompt: SYSTEM, userPrompt: buildPrompt(p, at, timeZone, cats), responseSchema: SCHEMA, promptType: 'category-suggestion' },
      { timeoutMs },
    )
    const id = typeof data.categoryId === 'string' ? data.categoryId.trim() : ''
    return { category: cats.some((c) => c.id === id) ? id : null, title: acceptTitle(data.title, p.merchant) }
  } catch (e) {
    payload.logger.info(`SMS new-merchant AI skipped: ${(e as Error).message}`)
    return null
  }
}

export async function guessNewMerchant(
  payload: Payload,
  userId: string,
  p: ParsedSms,
  ctx: {
    at: Date
    timeZone: string
    /** Title the suggestion would get without AI (kind title, aggregator, Title-Cased name). */
    title: string
    /** Keep the given title (an aggregator's generic one) even when the AI offers another. */
    keepTitle?: boolean
    /** Wall time left for the AI; 0 skips it. */
    aiMs: number
  },
): Promise<NewMerchantGuess> {
  if (askableMerchant(p.merchant) && ctx.aiMs >= MIN_AI_MS) {
    const ai = await askAI(payload, userId, { ...p, merchant: p.merchant }, ctx.at, ctx.timeZone, Math.min(ctx.aiMs, NEW_MERCHANT_AI_TIMEOUT_MS))
    if (ai && (ai.category || ai.title)) {
      const title = ctx.keepTitle ? ctx.title : (ai.title ?? ctx.title)
      if (ai.category) return { title, category: ai.category, from: 'ai' }
      const model = await minilmCategory(payload, userId, p.type, title)
      return { title, category: model, from: model ? 'model' : 'ai' }
    }
  }
  const model = await minilmCategory(payload, userId, p.type, ctx.title)
  return { title: ctx.title, category: model, from: model ? 'model' : 'default' }
}

/** MiniLM's best category for the title, only when it clears the usual bar. */
async function minilmCategory(payload: Payload, userId: string, type: ParsedSms['type'], title: string): Promise<string | null> {
  try {
    const pred = await predictCategoryWithEmbeddings(payload, userId, { type, title })
    return pred.category && pred.score >= SCORE_THRESHOLD ? String(pred.category.id) : null
  } catch {
    return null
  }
}
