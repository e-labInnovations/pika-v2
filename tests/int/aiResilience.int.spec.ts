import { getPayload, Payload } from 'payload'
import config from '@/payload.config'
import { describe, it, beforeAll, afterAll, beforeEach, expect, vi } from 'vitest'
import type { User } from '@/payload-types'

// Gemini is mocked per model: each test queues what every model returns.
type Outcome = Error | Record<string, unknown> | 'hang'
const queue = new Map<string, Outcome[]>()
const calls: { model: string; signal?: AbortSignal }[] = []
const geminiText = vi.fn(async (p: { model: string; abortSignal?: AbortSignal }) => {
  calls.push({ model: p.model, signal: p.abortSignal })
  const next = queue.get(p.model)?.shift() ?? new Error('no outcome queued')
  if (next === 'hang') {
    return new Promise<never>((_, reject) => {
      p.abortSignal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
    })
  }
  if (next instanceof Error) throw next
  return { data: next, usage: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 }, latencyMs: 5 }
})
vi.mock('@/utilities/ai/gemini', async (orig) => ({
  ...(await orig<typeof import('@/utilities/ai/gemini')>()),
  callGeminiText: (p: any) => geminiText(p),
}))

const { processStructuredText } = await import('@/utilities/ai/service')
const { CATEGORY_SUGGESTION_RESPONSE_SCHEMA } = await import('@/utilities/ai/gemini')

// Error bodies as the Gemini SDK reports them (seen in production ai-usages)
const overloaded = () =>
  Object.assign(
    new Error('got status: 503 Service Unavailable. {"error":{"code":503,"message":"This model is currently experiencing high demand.","status":"UNAVAILABLE"}}'),
    { status: 503 },
  )
const dailyQuota = () =>
  Object.assign(
    new Error(
      'got status: 429 Too Many Requests. ' +
        JSON.stringify({
          error: {
            code: 429,
            message: 'You exceeded your current quota',
            status: 'RESOURCE_EXHAUSTED',
            details: [
              { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier', quotaValue: '20' }] },
              { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '25s' },
            ],
          },
        }),
    ),
    { status: 429 },
  )
const badRequest = () =>
  Object.assign(new Error('{"error":{"code":400,"message":"bad","status":"INVALID_ARGUMENT"}}'), { status: 400 })

describe('AI calls retry and fall back to other models', () => {
  let payload: Payload
  let user: User
  let savedAI: Record<string, unknown> | undefined
  const stamp = Date.now()

  const run = (timeoutMs?: number) =>
    processStructuredText(
      payload,
      String(user.id),
      { systemPrompt: 'sys', userPrompt: 'merchant: Nanma superm', responseSchema: CATEGORY_SUGGESTION_RESPONSE_SCHEMA, promptType: 'category-suggestion' },
      { timeoutMs },
    )

  const usages = async () =>
    (
      await payload.find({ collection: 'ai-usages', where: { user: { equals: user.id } }, sort: 'createdAt', limit: 50, depth: 0 })
    ).docs.map((d) => `${d.model}:${d.status}`)

  beforeAll(async () => {
    payload = await getPayload({ config: await config })
    const settings = (await payload.findGlobal({ slug: 'app-settings', depth: 0, context: { internal: true } })) as any
    savedAI = settings.ai
    await payload.updateGlobal({
      slug: 'app-settings',
      data: {
        ai: {
          ...(settings.ai ?? {}),
          enabled: true,
          allowUserApiKey: true,
          defaultModel: 'gemini-2.5-flash',
          models: [
            { id: 'gemini-2.5-flash', name: 'Flash', provider: 'gemini', enabled: true },
            { id: 'gemini-2.5-pro', name: 'Pro', provider: 'gemini', enabled: true },
            { id: 'gemini-2.5-flash-lite', name: 'Flash Lite', provider: 'gemini', enabled: true },
            { id: 'gemini-2.0-flash', name: '2.0 Flash', provider: 'gemini', enabled: true },
            { id: 'Qwen/Qwen3-VL-8B-Instruct', name: 'Qwen', provider: 'huggingface', enabled: true },
          ],
        },
      } as any,
      context: { internal: true },
    })
    user = (await payload.create({
      collection: 'users',
      data: { email: `ai-resilience-${stamp}@example.com`, password: 'x-Test-12345', name: 'AI' } as any,
    })) as User
    // User key: these calls don't count against the app quota
    await payload.update({
      collection: 'user-settings',
      where: { user: { equals: user.id } },
      data: { geminiApiKey: 'test-user-key', hfApiKey: 'test-hf-key', allowFallback: true } as any,
    })
  })

  beforeEach(async () => {
    queue.clear()
    calls.length = 0
    geminiText.mockClear()
    await payload.delete({ collection: 'ai-usages', where: { user: { equals: user.id } } })
    await payload.update({ collection: 'user-settings', where: { user: { equals: user.id } }, data: { allowFallback: true } as any })
  })

  afterAll(async () => {
    const where = { user: { equals: user.id } }
    await payload.delete({ collection: 'ai-usages', where })
    await payload.delete({ collection: 'user-settings', where })
    await payload.delete({ collection: 'users', id: user.id })
    await payload.updateGlobal({ slug: 'app-settings', data: { ai: savedAI ?? {} } as any, context: { internal: true } })
  })

  it('retries an overloaded model once and returns its answer', async () => {
    queue.set('gemini-2.5-flash', [overloaded(), { categoryId: 'c1' }])
    const r = await run()
    expect(r.data).toEqual({ categoryId: 'c1' })
    expect(r.model).toBe('gemini-2.5-flash')
    expect(calls.map((c) => c.model)).toEqual(['gemini-2.5-flash', 'gemini-2.5-flash'])
    expect(await usages()).toEqual(['gemini-2.5-flash:error', 'gemini-2.5-flash:success'])
  })

  it('falls back to flash-lite when the model stays overloaded', async () => {
    queue.set('gemini-2.5-flash', [overloaded(), overloaded()])
    queue.set('gemini-2.5-flash-lite', [{ categoryId: 'c2' }])
    const r = await run()
    expect(r.model).toBe('gemini-2.5-flash-lite')
    expect(calls.map((c) => c.model)).toEqual(['gemini-2.5-flash', 'gemini-2.5-flash', 'gemini-2.5-flash-lite'])
    expect(await usages()).toEqual(['gemini-2.5-flash:error', 'gemini-2.5-flash:error', 'gemini-2.5-flash-lite:success'])
  })

  it('skips the retry on a daily-quota 429 and goes straight to the next model', async () => {
    queue.set('gemini-2.5-flash', [dailyQuota()])
    queue.set('gemini-2.5-flash-lite', [{ categoryId: 'c3' }])
    const r = await run()
    expect(r.model).toBe('gemini-2.5-flash-lite')
    expect(calls.map((c) => c.model)).toEqual(['gemini-2.5-flash', 'gemini-2.5-flash-lite'])
  })

  it('tries at most two other models, Gemini only for a custom schema', async () => {
    queue.set('gemini-2.5-flash', [dailyQuota()])
    queue.set('gemini-2.5-flash-lite', [dailyQuota()])
    queue.set('gemini-2.0-flash', [dailyQuota()])
    await expect(run()).rejects.toMatchObject({ status: 429 })
    expect(calls.map((c) => c.model)).toEqual(['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash'])
  })

  it('does not fall back when the user turned fallback off', async () => {
    await payload.update({ collection: 'user-settings', where: { user: { equals: user.id } }, data: { allowFallback: false } as any })
    queue.set('gemini-2.5-flash', [dailyQuota()])
    await expect(run()).rejects.toMatchObject({ status: 429 })
    expect(calls.map((c) => c.model)).toEqual(['gemini-2.5-flash'])
  })

  it('does not retry or fall back on a bad request', async () => {
    queue.set('gemini-2.5-flash', [badRequest()])
    await expect(run()).rejects.toMatchObject({ status: 400 })
    expect(calls).toHaveLength(1)
  })

  it('aborts a hanging call when the time budget runs out', async () => {
    queue.set('gemini-2.5-flash', ['hang'])
    const started = Date.now()
    await expect(run(1500)).rejects.toMatchObject({ status: 504 })
    const took = Date.now() - started
    expect(took).toBeLessThan(3000)
    expect(calls[0].signal?.aborted).toBe(true)
    expect(calls).toHaveLength(1)
    expect(await usages()).toEqual(['gemini-2.5-flash:error'])
  })

  it('never starts a retry it has no time for', async () => {
    // The backoff plus a minimal attempt doesn't fit in 1.5s after the first failure, so it moves on at once
    queue.set('gemini-2.5-flash', [overloaded()])
    queue.set('gemini-2.5-flash-lite', [{ categoryId: 'c4' }])
    const started = Date.now()
    const r = await run(1500)
    expect(Date.now() - started).toBeLessThan(1500)
    expect(r.model).toBe('gemini-2.5-flash-lite')
    expect(calls.map((c) => c.model)).toEqual(['gemini-2.5-flash', 'gemini-2.5-flash-lite'])
  })
})
