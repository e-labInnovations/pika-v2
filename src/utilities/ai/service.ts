import { withoutOrphans } from '../archived'
import type { Payload } from 'payload'
import { APIError } from 'payload'
import type { Category } from '../../payload-types'
import {
  callGeminiText,
  callGeminiImage,
  CATEGORY_SUGGESTION_RESPONSE_SCHEMA,
  SPLIT_RESPONSE_SCHEMA,
  classifyAIError,
  type GeminiUsage,
} from './gemini'
import { callHFText, callHFImage, type HFUsage } from './huggingface'
import {
  TEXT_TO_TRANSACTION_SYSTEM,
  IMAGE_TO_TRANSACTION_SYSTEM,
  CATEGORY_SUGGESTION_SYSTEM,
  buildTextToTransactionPrompt,
  buildImageToTransactionPrompt,
  buildCategorySuggestionPrompt,
} from './prompts'
import { applyTaggedEntities, normalizeShares, parseTaggedEntities, stripTags, verifyTaggedEntities } from './tagged-entities'
import { narrowLists, relevantEntities } from './narrow-context'
import { translateGeminiError, translateHFError } from './errors'
import {
  predictCategoryWithEmbeddings,
  resolveUserCategoryMethod,
  SCORE_THRESHOLD,
} from './minilm'
import { MAX_FALLBACK_MODELS, rankFallbackModels, type AIProvider } from './models'

// ─── Types ────────────────────────────────────────────────────────────────────

export type AIKeyType = 'user' | 'app' | 'user-hf' | 'app-hf' | 'local'

/** One model with the key to call it. */
export type AITarget = {
  provider: AIProvider
  apiKey: string
  apiKeyType: AIKeyType
  model: string
}

export type AICallOptions = {
  /**
   * Total wall time in ms for the whole call: every attempt, retry, backoff and fallback.
   * When it runs out the request is aborted and an APIError 504 (`ai_timeout`) is thrown.
   * Omit for no limit beyond the provider's own.
   */
  timeoutMs?: number
}

export type AIConfig = {
  enabled: boolean
  provider: AIProvider
  apiKey: string
  apiKeyType: AIKeyType
  model: string
  perUserDailyTokenLimit: number
  perUserMonthlyTokenLimit: number
  /** Other models to try when this one is overloaded or out of quota (user's allowFallback). */
  fallbacks?: AITarget[]
}

// Shared usage shape — both Gemini and HF return token counts
export type AIUsage = GeminiUsage | HFUsage

export type AITransactionResult = {
  data: Record<string, unknown>
  model: string
  latencyMs: number
  usage: AIUsage
  systemPrompt: string
  userPrompt: string
}

export type AICategorySuggestionResult = {
  category: Category | null
  reason: string
  model: string
  latencyMs: number
  usage: AIUsage
}

export type TxType = 'income' | 'expense' | 'transfer'

// ─── Config resolution ────────────────────────────────────────────────────────

export async function resolveAIConfig(payload: Payload, userId: string): Promise<AIConfig> {
  const [appSettingsResult, userSettingsResult] = await Promise.all([
    (payload as any).findGlobal({ slug: 'app-settings', depth: 0, context: { internal: true } }),
    payload.find({
      collection: 'user-settings',
      where: { user: { equals: userId } },
      limit: 1,
      depth: 0,
      context: { internal: true },
    }),
  ])

  const appAI = appSettingsResult?.ai ?? {}
  const userSettings = userSettingsResult.docs[0] as any

  // Build a lookup map from model ID → provider using the DB models list.
  // Falls back to name-based detection (gemini-* prefix) if a model isn't in the list.
  type DBModel = { id: string; provider: AIProvider; enabled: boolean }
  const dbModels: DBModel[] = ((appAI.models ?? []) as { id: string; provider: string; enabled?: boolean }[]).map(
    (m) => ({
      id: m.id,
      provider: (m.provider === 'huggingface' ? 'huggingface' : 'gemini') as AIProvider,
      enabled: m.enabled !== false,
    }),
  )

  function providerForModelId(modelId: string): AIProvider {
    return dbModels.find((m) => m.id === modelId)?.provider
      ?? (modelId.startsWith('gemini-') ? 'gemini' : 'huggingface')
  }

  const allowUserKey: boolean = appAI.allowUserApiKey !== false
  const allowFallback: boolean = userSettings?.allowFallback !== false

  const appDefaultModel: string = appAI.defaultModel || 'gemini-2.5-flash'

  // Determine effective model: user preference → app default
  const effectiveModel: string = userSettings?.preferredModel || appDefaultModel
  const provider = providerForModelId(effectiveModel)

  const keyOpts = {
    allowUserKey,
    userGeminiKey: userSettings?.geminiApiKey as string | undefined,
    userHfKey: userSettings?.hfApiKey as string | undefined,
    appGeminiKey: appAI.geminiApiKey as string | undefined,
    appHfKey: appAI.hfApiKey as string | undefined,
  }

  // Resolve API key for the effective provider
  const resolved = resolveKeyForProvider(provider, keyOpts)

  const fallbacksFor = (primary: string): AITarget[] => {
    if (!allowFallback) return []
    const out: AITarget[] = []
    for (const m of rankFallbackModels(dbModels, primary)) {
      const key = resolveKeyForProvider(m.provider, keyOpts)
      if (key) out.push({ provider: m.provider, model: m.id, ...key })
      if (out.length >= MAX_FALLBACK_MODELS) break
    }
    return out
  }

  // If no key for the effective provider and fallback is allowed, try the app default model.
  // This covers two cases: (a) user has a preferredModel but no key for it, and
  // (b) app default model's provider has no key but the other provider does.
  if (!resolved && allowFallback) {
    const fallbackProvider = providerForModelId(appDefaultModel)
    const fallbackResolved = resolveKeyForProvider(fallbackProvider, keyOpts)

    if (fallbackResolved) {
      return {
        enabled: appAI.enabled !== false,
        provider: fallbackProvider,
        apiKey: fallbackResolved.apiKey,
        apiKeyType: fallbackResolved.apiKeyType,
        model: appDefaultModel,
        perUserDailyTokenLimit: appAI.perUserDailyTokenLimit ?? 100000,
        perUserMonthlyTokenLimit: appAI.perUserMonthlyTokenLimit ?? 1000000,
        fallbacks: fallbacksFor(appDefaultModel),
      }
    }
  }

  // No key available — callers check config.apiKey and throw a 400.
  return {
    enabled: appAI.enabled !== false,
    provider,
    apiKey: resolved?.apiKey ?? '',
    apiKeyType: resolved?.apiKeyType ?? (provider === 'huggingface' ? 'app-hf' : 'app'),
    model: effectiveModel,
    perUserDailyTokenLimit: appAI.perUserDailyTokenLimit ?? 20,
    perUserMonthlyTokenLimit: appAI.perUserMonthlyTokenLimit ?? 200,
    fallbacks: resolved ? fallbacksFor(effectiveModel) : [],
  }
}

function resolveKeyForProvider(
  provider: AIProvider,
  opts: {
    allowUserKey: boolean
    userGeminiKey?: string
    userHfKey?: string
    appGeminiKey?: string
    appHfKey?: string
  },
): { apiKey: string; apiKeyType: AIKeyType } | null {
  if (provider === 'gemini') {
    if (opts.allowUserKey && opts.userGeminiKey) {
      return { apiKey: opts.userGeminiKey, apiKeyType: 'user' }
    }
    if (opts.appGeminiKey) {
      return { apiKey: opts.appGeminiKey, apiKeyType: 'app' }
    }
    return null
  }

  // huggingface
  if (opts.allowUserKey && opts.userHfKey) {
    return { apiKey: opts.userHfKey, apiKeyType: 'user-hf' }
  }
  if (opts.appHfKey) {
    return { apiKey: opts.appHfKey, apiKeyType: 'app-hf' }
  }
  return null
}

export async function checkRateLimits(
  payload: Payload,
  userId: string,
  dailyTokens: number,
  monthlyTokens: number,
): Promise<void> {
  if (dailyTokens <= 0 && monthlyTokens <= 0) return

  const now = new Date()
  const dayStart = new Date(now); dayStart.setHours(0, 0, 0, 0)
  const monthStart = new Date(Date.UTC(now.getFullYear(), now.getMonth(), 1))

  // App-key calls (both Gemini and HF) count against the per-user quota.
  // User-key calls use the user's own provider quota; local calls hit no external API.
  const baseWhere = {
    user: { equals: userId },
    status: { equals: 'success' },
    apiKeyType: { in: ['app', 'app-hf'] },
  }

  async function sumTokens(since: Date): Promise<number> {
    const result = await payload.find({
      collection: 'ai-usages',
      where: { and: [baseWhere, { createdAt: { greater_than_equal: since.toISOString() } }] },
      limit: 10000,
      pagination: false,
      depth: 0,
    })
    return result.docs.reduce((sum, r) => sum + ((r.totalTokens as number) ?? 0), 0)
  }

  const [dailyUsed, monthlyUsed] = await Promise.all([
    dailyTokens > 0 ? sumTokens(dayStart) : Promise.resolve(0),
    monthlyTokens > 0 ? sumTokens(monthStart) : Promise.resolve(0),
  ])

  if (dailyTokens > 0 && dailyUsed >= dailyTokens)
    throw new APIError(`Daily AI token limit of ${dailyTokens.toLocaleString()} reached`, 429, null, true)
  if (monthlyTokens > 0 && monthlyUsed >= monthlyTokens)
    throw new APIError(`Monthly AI token limit of ${monthlyTokens.toLocaleString()} reached`, 429, null, true)
}

export async function buildUserContext(
  payload: Payload,
  userId: string,
  /** With text, only the categories/tags/people likely for it are listed (user setting aiNarrowPrompt). */
  narrow?: { text: string; taggedIds: string[] },
): Promise<{ categories: string; tags: string; accounts: string; people: string }> {
  const sysResult = await payload.find({ collection: 'users', where: { role: { equals: 'system' } }, limit: 100, depth: 0 })
  const sysIds = sysResult.docs.map((u) => u.id)
  const ownerOr = [{ user: { equals: userId } }, ...(sysIds.length ? [{ user: { in: sysIds } }] : [])]

  const [cats, tags, accounts, people] = await Promise.all([
    payload.find({ collection: 'categories', where: { and: [{ isActive: { equals: true } }, { or: ownerOr }] }, limit: 500, depth: 0 }),
    payload.find({ collection: 'tags', where: { and: [{ isActive: { equals: true } }, { or: ownerOr }] }, limit: 500, depth: 0 }),
    payload.find({ collection: 'accounts', where: { and: [{ isActive: { equals: true } }, { user: { equals: userId } }] }, limit: 200, depth: 0 }),
    payload.find({ collection: 'people', where: { and: [{ isActive: { equals: true } }, { user: { equals: userId } }] }, limit: 200, depth: 0 }),
  ])

  const fmt = (docs: any[], fields: string[]) =>
    docs.map((d) => `${d.id}: ${fields.map((f) => d[f]).filter(Boolean).join(' — ')}`).join('\n') || 'none'

  let lists = { categories: withoutOrphans(cats.docs as Category[]), tags: tags.docs as any[], people: people.docs as any[] }
  if (narrow?.text.trim() && (await narrowingEnabled(payload, userId))) {
    const relevant = await relevantEntities(payload, userId, narrow.text, lists, narrow.taggedIds).catch(() => null)
    if (relevant) lists = narrowLists(lists, relevant)
  }

  const categoriesStr = renderCategoryTree(lists.categories, { includeType: true }) || 'none'

  return {
    categories: categoriesStr,
    tags: fmt(lists.tags, ['name', 'description']),
    accounts: fmt(accounts.docs, ['name', 'description']),
    people: fmt(lists.people, ['name', 'email', 'phone', 'description']),
  }
}

async function narrowingEnabled(payload: Payload, userId: string): Promise<boolean> {
  const res = await payload.find({
    collection: 'user-settings',
    where: { user: { equals: userId } },
    limit: 1,
    depth: 0,
    context: { internal: true },
    select: { aiNarrowPrompt: true },
  })
  return res.docs[0]?.aiNarrowPrompt !== false
}

/**
 * Render Categories as a hierarchical tree for LLM prompts.
 *
 *   ### expense                        <- only when includeType=true
 *   ## Food & Dining — Eating out
 *   - <id>: Coffee & Snacks — Coffee shops
 *   - <id>: Groceries
 *
 *   ## Transportation
 *   - <id>: Fuel
 *
 * Emits only groups that have at least one child (the model picks child IDs).
 * Orphan children whose parent isn't in the list land under `## Other`.
 */
function renderCategoryTree(
  cats: Category[],
  opts: { includeType?: boolean } = {},
): string {
  type CatRow = {
    id: string
    name: string
    description: string
    parent: string | null
    type: TxType
  }

  const rows: CatRow[] = cats.map((c) => {
    const parentRef = c.parent
    const parentId =
      typeof parentRef === 'string'
        ? parentRef
        : parentRef && typeof parentRef === 'object'
          ? (parentRef as Category).id
          : null
    return {
      id: c.id,
      name: c.name ?? '',
      description: c.description ?? '',
      parent: parentId,
      type: (c.type ?? 'expense') as TxType,
    }
  })

  const typeOrder: TxType[] = ['expense', 'income', 'transfer']
  const rowsByType = new Map<TxType, CatRow[]>()
  for (const r of rows) {
    const arr = rowsByType.get(r.type) ?? []
    arr.push(r)
    rowsByType.set(r.type, arr)
  }

  const renderForRows = (typeRows: CatRow[]): string[] => {
    const parents = new Map<string, CatRow>()
    const childrenByParent = new Map<string, CatRow[]>()
    for (const r of typeRows) {
      if (!r.parent) {
        parents.set(r.id, r)
      } else {
        const arr = childrenByParent.get(r.parent) ?? []
        arr.push(r)
        childrenByParent.set(r.parent, arr)
      }
    }

    const out: string[] = []
    for (const [parentId, parent] of parents) {
      const children = childrenByParent.get(parentId) ?? []
      if (children.length === 0) continue
      const header = parent.description
        ? `## ${parent.name} — ${parent.description}`
        : `## ${parent.name}`
      const lines = children.map((c) =>
        c.description ? `- ${c.id}: ${c.name} — ${c.description}` : `- ${c.id}: ${c.name}`,
      )
      out.push([header, ...lines].join('\n'))
    }

    const orphans = typeRows.filter((r) => r.parent && !parents.has(r.parent))
    if (orphans.length > 0) {
      const lines = orphans.map((c) =>
        c.description ? `- ${c.id}: ${c.name} — ${c.description}` : `- ${c.id}: ${c.name}`,
      )
      out.push(['## Other', ...lines].join('\n'))
    }
    return out
  }

  if (!opts.includeType) {
    const all = Array.from(rowsByType.values()).flat()
    return renderForRows(all).join('\n\n')
  }

  const sections: string[] = []
  for (const t of typeOrder) {
    const typeRows = rowsByType.get(t) ?? []
    if (typeRows.length === 0) continue
    const groups = renderForRows(typeRows)
    if (groups.length === 0) continue
    sections.push(`### ${t}\n\n${groups.join('\n\n')}`)
  }
  return sections.join('\n\n')
}

async function uploadPromptImage(
  payload: Payload,
  userId: string,
  imageBase64: string,
  mimeType: string,
): Promise<string | null> {
  try {
    const ext = mimeType.split('/')[1] ?? 'jpg'
    const buffer = Buffer.from(imageBase64, 'base64')
    const media = await payload.create({
      collection: 'media',
      data: { user: userId, alt: 'AI prompt image', type: 'attachment', entityType: 'transaction' },
      file: { data: buffer, mimetype: mimeType, name: `prompt-${Date.now()}.${ext}`, size: buffer.length },
      overrideAccess: true,
    })
    return media.id as string
  } catch (e) {
    payload.logger.error({ err: e }, 'uploadPromptImage failed')
    return null
  }
}

export async function createAIPromptRecord(
  payload: Payload,
  userId: string,
  data: {
    inputType: 'text' | 'image'
    inputText?: string
    inputImageBase64?: string
    inputImageMimeType?: string
    systemPrompt: string
    userPrompt: string
    model: string
  },
): Promise<string | null> {
  try {
    let inputImageId: string | null = null
    if (data.inputType === 'image' && data.inputImageBase64 && data.inputImageMimeType) {
      inputImageId = await uploadPromptImage(payload, userId, data.inputImageBase64, data.inputImageMimeType)
    }

    const doc = await payload.create({
      collection: 'ai-prompts',
      data: {
        user: userId,
        inputType: data.inputType,
        inputText: data.inputText ?? null,
        inputImage: inputImageId ?? undefined,
        systemPrompt: data.systemPrompt,
        userPrompt: data.userPrompt,
        model: data.model,
      },
      overrideAccess: true,
    })
    return doc.id as string
  } catch (e) {
    payload.logger.error({ err: e }, 'createAIPromptRecord failed')
    return null
  }
}

export async function logUsage(
  payload: Payload,
  userId: string,
  params: {
    promptType: 'text' | 'image' | 'category-suggestion' | 'category-prediction'
    model: string
    apiKeyType: AIKeyType
    status: 'success' | 'error'
    usage?: AIUsage
    latencyMs?: number
    error?: string
  },
): Promise<void> {
  try {
    await payload.create({
      collection: 'ai-usages',
      data: {
        user: userId,
        promptType: params.promptType,
        model: params.model,
        apiKeyType: params.apiKeyType,
        status: params.status,
        promptTokens: params.usage?.promptTokenCount ?? 0,
        candidateTokens: params.usage?.candidatesTokenCount ?? 0,
        totalTokens: params.usage?.totalTokenCount ?? 0,
        latencyMs: params.latencyMs ?? 0,
        error: params.error ?? null,
      },
      overrideAccess: true,
    })
  } catch { /* non-critical */ }
}

function getLocalDatetime(timezone: string): string {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: timezone,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false,
  }).format(new Date()).replace('T', ' ')
}

async function getUserTimezone(payload: Payload, userId: string): Promise<string> {
  try {
    const s = await payload.find({
      collection: 'user-settings',
      where: { user: { equals: userId } },
      limit: 1, depth: 0,
      context: { internal: true },
    })
    return (s.docs[0] as any)?.timezone || 'UTC'
  } catch { return 'UTC' }
}

// ─── ID → full object resolver ────────────────────────────────────────────────

async function resolveAITransactionData(
  payload: Payload,
  raw: Record<string, unknown>,
  userId: string,
): Promise<Record<string, unknown>> {
  const categoryId = typeof raw.category === 'string' && raw.category ? raw.category : null
  const accountId  = typeof raw.account  === 'string' && raw.account  ? raw.account  : null
  const toAccountId = typeof raw.toAccount === 'string' && raw.toAccount ? raw.toAccount : null
  const personId   = typeof raw.person   === 'string' && raw.person   ? raw.person   : null
  const paidById   = typeof raw.paidBy   === 'string' && raw.paidBy   ? raw.paidBy   : null
  const tagIds: string[] = Array.isArray(raw.tags)
    ? raw.tags.filter((t): t is string => typeof t === 'string' && !!t)
    : []

  const accessOpts = { overrideAccess: true, depth: 0 }

  const txType = typeof raw.type === 'string' ? raw.type : null

  const [categoryResolved, account, toAccount, person, tags] = await Promise.all([
    categoryId
      ? payload.findByID({ collection: 'categories', id: categoryId, ...accessOpts }).catch(() => null)
      : Promise.resolve(null),
    accountId
      ? payload.findByID({ collection: 'accounts', id: accountId, ...accessOpts }).catch(() => null)
      : Promise.resolve(null),
    toAccountId
      ? payload.findByID({ collection: 'accounts', id: toAccountId, ...accessOpts }).catch(() => null)
      : Promise.resolve(null),
    personId
      ? payload.findByID({ collection: 'people', id: personId, ...accessOpts }).catch(() => null)
      : Promise.resolve(null),
    tagIds.length
      ? payload
          .find({ collection: 'tags', where: { id: { in: tagIds } }, limit: tagIds.length, ...accessOpts })
          .then((r) => r.docs)
          .catch(() => [] as any[])
      : Promise.resolve([] as any[]),
  ])

  const category = (() => {
    if (!categoryResolved) return null
    const cat = categoryResolved as Category
    const hasParent = !!cat.parent
    const typeMatches = !txType || cat.type === txType
    return hasParent && typeMatches ? cat : null
  })()

  // Shares: only the user's own people, cleaned so that saving them passes validateShares
  const sharePersonIds = Array.isArray(raw.shares)
    ? [...new Set((raw.shares as { person?: unknown }[]).map((s) => s?.person).filter((p): p is string => typeof p === 'string' && !!p))]
    : []
  const sharePeople = sharePersonIds.length
    ? (
        await payload.find({
          collection: 'people',
          where: { and: [{ id: { in: sharePersonIds } }, { user: { equals: userId } }] },
          limit: sharePersonIds.length,
          ...accessOpts,
        })
      ).docs
    : []
  // The friend who paid: only one of the user's own people
  const paidBy = paidById
    ? ((
        await payload.find({
          collection: 'people',
          where: { and: [{ id: { equals: paidById } }, { user: { equals: userId } }] },
          limit: 1,
          ...accessOpts,
        })
      ).docs[0] ?? null)
    : null
  if (paidBy) {
    // A friend-paid expense has no account, person or split (see validatePaidBy)
    return {
      ...raw,
      type: 'expense',
      category: category && category.type === 'expense' ? category : null,
      account: null,
      toAccount: null,
      person: null,
      paidBy,
      tags,
      shares: [],
    }
  }

  const personById = new Map(sharePeople.map((p) => [String(p.id), p]))
  const shares = normalizeShares(raw.shares, raw.amount, new Set(personById.keys())).map((s) => ({
    person: personById.get(s.person),
    amount: s.amount,
  }))
  const split = shares.length > 0

  return {
    ...raw,
    // A split is always an expense, so the form and validateShares accept it
    ...(split ? { type: 'expense' } : {}),
    category: category ?? null,
    account:  account  ?? null,
    toAccount: split ? null : (toAccount ?? null),
    person:   person   ?? null,
    paidBy:   null,
    tags,
    shares,
  }
}

// ─── Provider-aware call helpers ──────────────────────────────────────────────

type TextCallParams = {
  systemPrompt: string
  userPrompt: string
  useCategorySchema?: boolean
  useSplitSchema?: boolean
  /** Gemini-format schema; such calls only go to Gemini models (the HF path has fixed schemas). */
  responseSchema?: unknown
}

async function callTextProvider(target: AITarget, params: TextCallParams, abortSignal?: AbortSignal) {
  if (target.provider === 'huggingface') {
    return callHFText({
      apiKey: target.apiKey,
      model: target.model,
      systemPrompt: params.systemPrompt,
      userPrompt: params.userPrompt,
      useCategorySchema: params.useCategorySchema,
      useSplitSchema: params.useSplitSchema,
    })
  }
  return callGeminiText({
    apiKey: target.apiKey,
    model: target.model,
    systemPrompt: params.systemPrompt,
    userPrompt: params.userPrompt,
    responseSchema: params.responseSchema
      ?? (params.useSplitSchema
        ? SPLIT_RESPONSE_SCHEMA
        : params.useCategorySchema
          ? CATEGORY_SUGGESTION_RESPONSE_SCHEMA
          : undefined),
    abortSignal,
  })
}

async function callImageProvider(
  target: AITarget,
  params: { systemPrompt: string; userPrompt: string; imageBase64: string; mimeType: string },
  abortSignal?: AbortSignal,
) {
  if (target.provider === 'huggingface') {
    return callHFImage({
      apiKey: target.apiKey,
      model: target.model,
      systemPrompt: params.systemPrompt,
      userPrompt: params.userPrompt,
      imageBase64: params.imageBase64,
      mimeType: params.mimeType,
    })
  }
  return callGeminiImage({
    apiKey: target.apiKey,
    model: target.model,
    systemPrompt: params.systemPrompt,
    userPrompt: params.userPrompt,
    imageBase64: params.imageBase64,
    mimeType: params.mimeType,
    abortSignal,
  })
}

function translateProviderError(provider: AIProvider, err: unknown): APIError | null {
  if (err instanceof APIError) return err
  if (provider === 'huggingface') return translateHFError(err)
  return translateGeminiError(err)
}

// ─── Retry + model fallback ───────────────────────────────────────────────────

/** Wait before retrying an overloaded (503/500) model. */
export const TRANSIENT_BACKOFF_MS = 800
/** Don't start an attempt with less time than this left; it would only be aborted. */
export const MIN_ATTEMPT_MS = 1000

type UsagePromptType = 'text' | 'image' | 'category-suggestion' | 'category-prediction'

function aiTimeoutError(): APIError {
  return new APIError('The AI service took too long. Please try again.', 504, { code: 'ai_timeout' }, true)
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * Runs `call` against the config's model, then its fallbacks. Overload (503/500) and
 * short per-minute 429s get one retry on the same model; a daily-quota 429 moves straight
 * to the next model. Every attempt is logged in ai-usages. `timeoutMs` bounds the total
 * wall time: the running request is aborted and no new attempt starts past it.
 * Throws the last provider error, translated to an APIError.
 */
async function callWithResilience<R extends { usage: AIUsage; latencyMs: number }>(
  payload: Payload,
  userId: string,
  config: AIConfig,
  promptType: UsagePromptType,
  call: (target: AITarget, signal: AbortSignal) => Promise<R>,
  opts: AICallOptions & { geminiOnly?: boolean } = {},
): Promise<{ result: R; target: AITarget }> {
  const deadline = opts.timeoutMs && opts.timeoutMs > 0 ? Date.now() + opts.timeoutMs : Infinity
  const primary: AITarget = { provider: config.provider, apiKey: config.apiKey, apiKeyType: config.apiKeyType, model: config.model }
  const targets = [primary, ...(config.fallbacks ?? [])].filter((t) => !opts.geminiOnly || t.provider === 'gemini')
  if (targets.length === 0) throw new APIError('No Gemini model configured for this AI feature', 400, null, true)

  let lastError: unknown = null
  let lastProvider: AIProvider = targets[0].provider
  const quotaChecked = new Set<AIKeyType>()
  if (config.apiKeyType === 'app' || config.apiKeyType === 'app-hf') quotaChecked.add(config.apiKeyType)

  for (const [index, target] of targets.entries()) {
    if (index > 0 && (target.apiKeyType === 'app' || target.apiKeyType === 'app-hf') && !quotaChecked.has(target.apiKeyType)) {
      quotaChecked.add(target.apiKeyType)
      try {
        await checkRateLimits(payload, userId, config.perUserDailyTokenLimit, config.perUserMonthlyTokenLimit)
      } catch {
        break
      }
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      const remaining = deadline - Date.now()
      if (remaining < MIN_ATTEMPT_MS) {
        if (lastError) break
        throw aiTimeoutError()
      }

      const controller = new AbortController()
      let timer: ReturnType<typeof setTimeout> | undefined
      const timedOut = Number.isFinite(remaining)
        ? new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              controller.abort()
              reject(aiTimeoutError())
            }, remaining)
          })
        : null
      const started = Date.now()
      try {
        // The race also bounds providers that ignore the abort signal (HuggingFace fetch)
        const result = await (timedOut ? Promise.race([call(target, controller.signal), timedOut]) : call(target, controller.signal))
        await logUsage(payload, userId, {
          promptType,
          model: target.model,
          apiKeyType: target.apiKeyType,
          status: 'success',
          usage: result.usage,
          latencyMs: result.latencyMs,
        })
        return { result, target }
      } catch (e: any) {
        const aborted = controller.signal.aborted
        await logUsage(payload, userId, {
          promptType,
          model: target.model,
          apiKeyType: target.apiKeyType,
          status: 'error',
          latencyMs: Date.now() - started,
          error: aborted ? `Timed out after ${Date.now() - started}ms (call budget ${opts.timeoutMs}ms)` : e?.message,
        })
        if (aborted) throw aiTimeoutError()
        lastError = e
        lastProvider = target.provider

        const cls = classifyAIError(e)
        if (cls.kind === 'fatal') throw translateProviderError(target.provider, e) ?? e
        if (cls.kind === 'quota' || attempt === 1) break
        const wait = cls.kind === 'rate-short' ? (cls.retryAfterMs ?? TRANSIENT_BACKOFF_MS) : TRANSIENT_BACKOFF_MS
        // No point waiting if the retry couldn't start in time; try the next model now
        if (Date.now() + wait + MIN_ATTEMPT_MS > deadline) break
        await sleep(wait)
      } finally {
        if (timer) clearTimeout(timer)
      }
    }
  }

  if (!lastError) throw aiTimeoutError()
  throw translateProviderError(lastProvider, lastError) ?? lastError
}

/** Shared gate for cloud calls: AI on, a key, and the per-user quota for app keys. */
async function readyCloudConfig(payload: Payload, userId: string): Promise<AIConfig> {
  const config = await resolveAIConfig(payload, userId)
  if (!config.enabled) throw new APIError('AI features are disabled', 403, null, true)
  if (!config.apiKey) throw new APIError('No API key configured for the selected AI provider', 400, null, true)
  if (config.apiKeyType === 'app' || config.apiKeyType === 'app-hf') {
    await checkRateLimits(payload, userId, config.perUserDailyTokenLimit, config.perUserMonthlyTokenLimit)
  }
  return config
}

/**
 * One structured-JSON text call with retry, model fallback, rate limits and usage logging.
 * For features with their own prompt and schema (e.g. SMS new-merchant suggestions).
 * `responseSchema` is in Gemini format (`Type` from @google/genai), so only Gemini models
 * are tried. Pass `timeoutMs` to cap the total time. Throws APIError on any failure
 * (403 disabled, 400 no key/model, 429 quota, 503 unavailable, 504 `ai_timeout`).
 */
export async function processStructuredText(
  payload: Payload,
  userId: string,
  params: {
    systemPrompt: string
    userPrompt: string
    responseSchema: unknown
    promptType?: UsagePromptType
  },
  opts: AICallOptions = {},
): Promise<{ data: Record<string, unknown>; model: string; usage: AIUsage; latencyMs: number }> {
  const config = await readyCloudConfig(payload, userId)
  const { result, target } = await callWithResilience(
    payload,
    userId,
    config,
    params.promptType ?? 'text',
    (t, signal) =>
      callTextProvider(t, { systemPrompt: params.systemPrompt, userPrompt: params.userPrompt, responseSchema: params.responseSchema }, signal),
    { ...opts, geminiOnly: true },
  )
  return { data: result.data, model: target.model, usage: result.usage, latencyMs: result.latencyMs }
}

// ─── Core processors ──────────────────────────────────────────────────────────

export async function processTextToTransaction(
  payload: Payload,
  userId: string,
  text: string,
  _requestedModel?: string | null,
  opts: AICallOptions = {},
): Promise<AITransactionResult> {
  // requestedModel is deprecated — model comes from user/app settings now.
  // Keep the parameter for backward-compat with existing API callers.
  const config = await readyCloudConfig(payload, userId)

  const entities = await verifyTaggedEntities(payload, userId, parseTaggedEntities(text))
  const [timezone, context] = await Promise.all([
    getUserTimezone(payload, userId),
    buildUserContext(payload, userId, { text: stripTags(text), taggedIds: entities.map((e) => e.id) }),
  ])

  const userPrompt = buildTextToTransactionPrompt({ text, entities, ...context, timezone, currentDatetime: getLocalDatetime(timezone) })

  const { result, target } = await callWithResilience(
    payload, userId, config, 'text',
    (t, signal) => callTextProvider(t, { systemPrompt: TEXT_TO_TRANSACTION_SYSTEM, userPrompt }, signal),
    opts,
  )
  const model = target.model

  const resolved = await resolveAITransactionData(payload, applyTaggedEntities(result.data, entities), userId)
  return { data: resolved, model, usage: result.usage, latencyMs: result.latencyMs, systemPrompt: TEXT_TO_TRANSACTION_SYSTEM, userPrompt }
}

const SPLIT_SYSTEM = `You split one bank payment into the separate expenses it paid for.
Return JSON {"parts":[{"title","amount","category","tags"}]} with at least two parts.
Rules:
- The amounts MUST add up exactly to the payment total. If the user says "rest" or "remaining" for a part, give it the total minus the other parts.
- Use only category IDs from the list (a CHILD line); empty string if none fits. Tags only from the list.
- Titles are short, like the user's own past titles; include the month and year if they did.
- Never invent extra parts the user or the history does not suggest.`

/**
 * Splits one payment into parts with the AI: `text` is what the user typed plus the bank
 * SMS; `total` the bank amount the parts must add up to. Returns raw parts; the caller
 * checks the amounts and categories.
 */
export async function processTextToSplit(
  payload: Payload,
  userId: string,
  text: string,
  total: string,
  opts: AICallOptions = {},
): Promise<{ data: { parts?: unknown }; model: string; usage?: unknown; latencyMs?: number }> {
  const config = await readyCloudConfig(payload, userId)

  const entities = await verifyTaggedEntities(payload, userId, parseTaggedEntities(text))
  const context = await buildUserContext(payload, userId, { text: stripTags(text), taggedIds: entities.map((e) => e.id) })
  const tagged = entities.length
    ? `\nTAGGED BY THE USER (use these IDs): ${entities.map((e) => `${e.type} ${e.id}: ${e.name}`).join('; ')}\n`
    : ''
  const userPrompt = `PAYMENT TOTAL: ${total}

INPUT:
${text}
${tagged}
AVAILABLE CATEGORIES (tree — pick a CHILD id from "- <id>: name — desc" lines; "### <type>" and "## <parent>" are context only):
${context.categories}

AVAILABLE TAGS (use ID only):
${context.tags}`

  const { result, target } = await callWithResilience(
    payload, userId, config, 'text',
    (t, signal) => callTextProvider(t, { systemPrompt: SPLIT_SYSTEM, userPrompt, useSplitSchema: true }, signal),
    opts,
  )
  return { data: result.data as { parts?: unknown }, model: target.model, usage: result.usage, latencyMs: result.latencyMs }
}

export async function processImageToTransaction(
  payload: Payload,
  userId: string,
  imageBase64: string,
  mimeType: string,
  _requestedModel?: string | null,
  /** Optional note typed with the receipt, may contain tagged entities */
  text?: string | null,
  opts: AICallOptions = {},
): Promise<AITransactionResult> {
  const config = await readyCloudConfig(payload, userId)

  const [timezone, context] = await Promise.all([
    getUserTimezone(payload, userId),
    buildUserContext(payload, userId),
  ])

  const note = text?.trim() || ''
  const entities = note ? await verifyTaggedEntities(payload, userId, parseTaggedEntities(note)) : []
  const userPrompt = buildImageToTransactionPrompt({ text: note, entities, ...context, timezone, currentDatetime: getLocalDatetime(timezone) })

  const { result, target } = await callWithResilience(
    payload, userId, config, 'image',
    (t, signal) => callImageProvider(t, { systemPrompt: IMAGE_TO_TRANSACTION_SYSTEM, userPrompt, imageBase64, mimeType }, signal),
    opts,
  )
  const model = target.model

  const resolved = await resolveAITransactionData(payload, applyTaggedEntities(result.data, entities), userId)
  return { data: resolved, model, usage: result.usage, latencyMs: result.latencyMs, systemPrompt: IMAGE_TO_TRANSACTION_SYSTEM, userPrompt }
}

// ─── Category suggestion ──────────────────────────────────────────────────────

async function runLocalCategorySuggestion(
  payload: Payload,
  userId: string,
  args: { type: TxType; title: string },
): Promise<AICategorySuggestionResult> {
  if (!args.title) throw new APIError('"title" is required', 400, null, true)

  let best: Awaited<ReturnType<typeof predictCategoryWithEmbeddings>> | null = null
  let status: 'success' | 'error' = 'success'
  let errorMessage: string | undefined
  try {
    best = await predictCategoryWithEmbeddings(payload, userId, args)
  } catch (e: any) {
    status = 'error'
    errorMessage = e?.message ?? 'Prediction failed'
  }

  await logUsage(payload, userId, {
    promptType: 'category-suggestion',
    model: best?.model ?? 'Xenova/all-MiniLM-L6-v2',
    apiKeyType: 'local',
    status,
    latencyMs: best?.latencyMs ?? 0,
    error: errorMessage,
  })

  if (status === 'error')
    throw new APIError(errorMessage ?? 'Prediction failed', 500, null, true)

  const passes = !!best?.category && best.score >= SCORE_THRESHOLD
  return {
    category: passes ? best!.category : null,
    reason: passes
      ? `Matched locally (score ${(best!.score).toFixed(2)})`
      : 'No confident local match.',
    model: best?.model ?? 'Xenova/all-MiniLM-L6-v2',
    latencyMs: best?.latencyMs ?? 0,
    usage: { promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 },
  }
}

async function buildFilteredCategoriesForSuggestion(
  payload: Payload,
  userId: string,
  txType: TxType,
): Promise<string> {
  const sysResult = await payload.find({
    collection: 'users',
    where: { role: { equals: 'system' } },
    limit: 100,
    depth: 0,
  })
  const sysIds = sysResult.docs.map((u) => u.id)
  const ownerOr = [
    { user: { equals: userId } },
    ...(sysIds.length ? [{ user: { in: sysIds } }] : []),
  ]

  const cats = await payload.find({
    collection: 'categories',
    where: {
      and: [
        { isActive: { equals: true } },
        { type: { equals: txType } },
        { or: ownerOr },
      ],
    },
    limit: 500,
    depth: 0,
  })

  return renderCategoryTree(withoutOrphans(cats.docs as Category[]), { includeType: false }) || 'none'
}

async function resolvePersonName(
  payload: Payload,
  userId: string,
  personId: string,
): Promise<string | undefined> {
  try {
    const person = await payload.findByID({
      collection: 'people',
      id: personId,
      depth: 0,
      overrideAccess: true,
    })
    const ownerId = typeof (person as any).user === 'string' ? (person as any).user : (person as any).user?.id
    if (String(ownerId) !== String(userId)) return undefined
    return (person as any).name as string | undefined
  } catch {
    return undefined
  }
}

export async function processCategorySuggestion(
  payload: Payload,
  userId: string,
  args: {
    type: TxType
    title: string
    amount?: string
    date?: string
    note?: string
    personId?: string
    /**
     * Optional one-off override of the user's `categoryAiMethod` setting.
     * Used by the client's "Try with AI" fallback when MiniLM doesn't match.
     */
    forceMethod?: 'minilm' | 'cloud'
  },
  _requestedModel?: string | null,
  opts: AICallOptions = {},
): Promise<AICategorySuggestionResult> {
  const method = args.forceMethod ?? (await resolveUserCategoryMethod(payload, userId))
  if (method === 'minilm') {
    return runLocalCategorySuggestion(payload, userId, {
      type: args.type,
      title: args.title.trim(),
    })
  }

  const config = await readyCloudConfig(payload, userId)

  const [categoriesStr, personName] = await Promise.all([
    buildFilteredCategoriesForSuggestion(payload, userId, args.type),
    args.personId ? resolvePersonName(payload, userId, args.personId) : Promise.resolve(undefined),
  ])

  const userPrompt = buildCategorySuggestionPrompt({
    type: args.type,
    title: args.title,
    amount: args.amount,
    date: args.date,
    note: args.note,
    personName,
    categories: categoriesStr,
  })

  const { result, target } = await callWithResilience(
    payload, userId, config, 'category-suggestion',
    (t, signal) => callTextProvider(t, { systemPrompt: CATEGORY_SUGGESTION_SYSTEM, userPrompt, useCategorySchema: true }, signal),
    opts,
  )
  const model = target.model

  const raw = result.data
  const categoryId = typeof raw.categoryId === 'string' && raw.categoryId ? raw.categoryId : ''
  const reason = typeof raw.reason === 'string' ? raw.reason : ''

  let category: Category | null = null
  if (categoryId) {
    try {
      const fetched = (await payload.findByID({
        collection: 'categories',
        id: categoryId,
        depth: 1,
        overrideAccess: true,
      })) as Category
      const hasParent = !!fetched.parent
      const typeMatches = fetched.type === args.type
      const ownerId = typeof fetched.user === 'string' ? fetched.user : (fetched.user as any)?.id
      let ownerOk = String(ownerId) === String(userId)
      if (!ownerOk) {
        const sysResult = await payload.find({
          collection: 'users',
          where: { role: { equals: 'system' } },
          limit: 100,
          depth: 0,
        })
        ownerOk = sysResult.docs.some((u) => String(u.id) === String(ownerId))
      }
      if (hasParent && typeMatches && ownerOk) category = fetched
    } catch {
      category = null
    }
  }

  return {
    category,
    reason,
    model,
    latencyMs: result.latencyMs,
    usage: result.usage,
  }
}
