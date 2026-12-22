import { GoogleGenAI, Type } from '@google/genai'

export type GeminiUsage = {
  promptTokenCount: number
  candidatesTokenCount: number
  totalTokenCount: number
}

export type GeminiResult = {
  data: Record<string, unknown>
  usage: GeminiUsage
  latencyMs: number
}

// Shared response schema (Gemini SDK format uses Type enum)
// amount is STRING to match Transactions collection which stores decimals as text
export const TRANSACTION_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  required: ['title', 'amount', 'type', 'date', 'account', 'toAccount', 'category', 'tags', 'person', 'paidBy', 'shares', 'note'],
  properties: {
    title:     { type: Type.STRING, description: 'Short descriptive title for the transaction' },
    amount:    { type: Type.STRING, description: 'Positive numeric string, e.g. "500.00". No currency symbols.' },
    category:  { type: Type.STRING, description: 'Category ID from the provided list, or empty string' },
    tags:      { type: Type.ARRAY, items: { type: Type.STRING }, description: 'Array of tag IDs from the provided list' },
    date:      { type: Type.STRING, description: 'YYYY-MM-DD HH:MM:SS in user timezone. Use current datetime if unknown.' },
    type:      { type: Type.STRING, enum: ['income', 'expense', 'transfer'] },
    person:    { type: Type.STRING, description: 'Person ID from the provided list, or empty string' },
    paidBy:    { type: Type.STRING, description: 'Expenses only: person ID of a friend who paid this FOR the user (e.g. "Rony paid for my lunch"). Then account, person and shares are empty. Empty string otherwise.' },
    account:   { type: Type.STRING, description: 'Account ID. For expense/income: the primary account. For transfer: the source account.' },
    toAccount: { type: Type.STRING, description: 'Account ID for transfer destination. Empty string for income/expense.' },
    note:      { type: Type.STRING, description: 'Optional extra context or note' },
    shares: {
      type: Type.ARRAY,
      description: "Friends' shares when the user paid for a group (expense only). Empty array if not split.",
      items: {
        type: Type.OBJECT,
        required: ['person', 'amount'],
        properties: {
          person: { type: Type.STRING, description: 'Person ID from the provided list' },
          amount: { type: Type.STRING, description: 'That person\'s share, positive numeric string, e.g. "22.50"' },
        },
      },
    },
  },
}

export const CATEGORY_SUGGESTION_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  required: ['categoryId'],
  properties: {
    categoryId: { type: Type.STRING, description: 'Chosen child category ID from the provided list, or empty string if no match' },
  },
}

/** A payment split into parts (SMS split with AI). */
export const SPLIT_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  required: ['parts'],
  properties: {
    parts: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        required: ['title', 'amount', 'category', 'tags'],
        properties: {
          title: { type: Type.STRING, description: 'Short title for this part' },
          amount: { type: Type.STRING, description: 'Positive numeric string, e.g. "7000.00". No currency symbols.' },
          category: { type: Type.STRING, description: 'Child category ID from the provided list, or empty string' },
          tags: { type: Type.ARRAY, items: { type: Type.STRING }, description: 'Tag IDs from the provided list' },
        },
      },
    },
  },
}

export async function callGeminiText(params: {
  apiKey: string
  model: string
  systemPrompt: string
  userPrompt: string
  responseSchema?: unknown
  abortSignal?: AbortSignal
}): Promise<GeminiResult> {
  const ai = new GoogleGenAI({ apiKey: params.apiKey })
  const start = Date.now()

  const response = await ai.models.generateContent({
    model: params.model,
    config: {
      systemInstruction: params.systemPrompt,
      responseMimeType: 'application/json',
      responseSchema: (params.responseSchema ?? TRANSACTION_RESPONSE_SCHEMA) as typeof TRANSACTION_RESPONSE_SCHEMA,
      abortSignal: params.abortSignal,
    },
    contents: params.userPrompt,
  })

  const latencyMs = Date.now() - start

  let data: Record<string, unknown> = {}
  try {
    data = JSON.parse(response.text ?? '{}')
  } catch { /* unreadable — return empty */ }

  const usage: GeminiUsage = {
    promptTokenCount: response.usageMetadata?.promptTokenCount ?? 0,
    candidatesTokenCount: response.usageMetadata?.candidatesTokenCount ?? 0,
    totalTokenCount: response.usageMetadata?.totalTokenCount ?? 0,
  }

  return { data, usage, latencyMs }
}

export async function callGeminiImage(params: {
  apiKey: string
  model: string
  systemPrompt: string
  userPrompt: string
  imageBase64: string
  mimeType: string
  abortSignal?: AbortSignal
}): Promise<GeminiResult> {
  const ai = new GoogleGenAI({ apiKey: params.apiKey })
  const start = Date.now()

  const response = await ai.models.generateContent({
    model: params.model,
    config: {
      systemInstruction: params.systemPrompt,
      responseMimeType: 'application/json',
      responseSchema: TRANSACTION_RESPONSE_SCHEMA,
      abortSignal: params.abortSignal,
    },
    contents: [
      {
        parts: [
          { inlineData: { mimeType: params.mimeType, data: params.imageBase64 } },
          { text: params.userPrompt },
        ],
      },
    ],
  })

  const latencyMs = Date.now() - start

  let data: Record<string, unknown> = {}
  try {
    data = JSON.parse(response.text ?? '{}')
  } catch { /* unreadable receipt — return empty */ }

  const usage: GeminiUsage = {
    promptTokenCount: response.usageMetadata?.promptTokenCount ?? 0,
    candidatesTokenCount: response.usageMetadata?.candidatesTokenCount ?? 0,
    totalTokenCount: response.usageMetadata?.totalTokenCount ?? 0,
  }

  return { data, usage, latencyMs }
}

// ─── Error classification (retry / fallback) ─────────────────────────────────

/**
 * - transient: overloaded or server error (503, 500, UNAVAILABLE); worth one retry
 * - rate-short: per-minute 429 that clears within the retry delay; worth one retry
 * - quota: daily quota or a long wait; skip straight to another model
 * - fatal: bad request, auth, unknown; retrying or switching model won't help
 */
export type AIErrorKind = 'transient' | 'rate-short' | 'quota' | 'fatal'

export type AIErrorClass = { kind: AIErrorKind; retryAfterMs?: number }

/** Longest provider-suggested wait still worth a same-model retry. */
export const SHORT_RETRY_MAX_MS = 10_000

const TRANSIENT_CODES = new Set([500, 502, 503, 504])
const TRANSIENT_STATUSES = new Set(['UNAVAILABLE', 'INTERNAL', 'DEADLINE_EXCEEDED'])

function parseProviderBody(message: string): any {
  const jsonStart = message.indexOf('{')
  if (jsonStart === -1) return null
  try {
    return JSON.parse(message.slice(jsonStart))?.error ?? null
  } catch {
    return null
  }
}

function delayMs(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined
  const m = value.match(/^(\d+(?:\.\d+)?)s$/)
  return m ? Math.ceil(parseFloat(m[1]) * 1000) : undefined
}

/**
 * Classifies an error from Gemini (JSON body in the message, `status` on the SDK error)
 * or HuggingFace (`status` on the error) for the retry/fallback loop.
 */
export function classifyAIError(err: unknown): AIErrorClass {
  const message = typeof (err as any)?.message === 'string' ? ((err as any).message as string) : ''
  const body = parseProviderBody(message)
  const code: number =
    typeof body?.code === 'number' ? body.code : typeof (err as any)?.status === 'number' ? (err as any).status : 0
  const status: string = typeof body?.status === 'string' ? body.status : ''

  if (code === 429 || status === 'RESOURCE_EXHAUSTED') {
    const details: any[] = Array.isArray(body?.details) ? body.details : []
    // Free-tier daily caps also carry a RetryInfo of a few seconds, but the quota stays empty until tomorrow
    const daily = details.some(
      (d) =>
        Array.isArray(d?.violations) &&
        d.violations.some((v: any) => typeof v?.quotaId === 'string' && /PerDay/i.test(v.quotaId)),
    )
    if (daily) return { kind: 'quota' }
    const retryInfo = details.find((d) => d?.['@type'] === 'type.googleapis.com/google.rpc.RetryInfo')
    const retryAfterMs = delayMs(retryInfo?.retryDelay)
    if (retryAfterMs !== undefined && retryAfterMs <= SHORT_RETRY_MAX_MS) return { kind: 'rate-short', retryAfterMs }
    return { kind: 'quota', retryAfterMs }
  }
  if (TRANSIENT_CODES.has(code) || TRANSIENT_STATUSES.has(status)) return { kind: 'transient' }
  // Network failures before any HTTP status
  if (!code && /fetch failed|ECONNRESET|ETIMEDOUT|socket hang up|network/i.test(message)) return { kind: 'transient' }
  return { kind: 'fatal' }
}
