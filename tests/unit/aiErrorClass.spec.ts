import { describe, it, expect } from 'vitest'
import { classifyAIError } from '@/utilities/ai/gemini'
import { rankFallbackModels } from '@/utilities/ai/models'

const geminiError = (status: number, error: Record<string, unknown>) =>
  Object.assign(new Error(`got status: ${status}. ${JSON.stringify({ error })}`), { status })

describe('classifyAIError', () => {
  it('treats overload and server errors as transient', () => {
    expect(classifyAIError(geminiError(503, { code: 503, status: 'UNAVAILABLE', message: 'high demand' })).kind).toBe('transient')
    expect(classifyAIError(geminiError(500, { code: 500, status: 'INTERNAL' })).kind).toBe('transient')
    expect(classifyAIError(Object.assign(new Error('HuggingFace API error 504: x'), { status: 504 })).kind).toBe('transient')
    expect(classifyAIError(new TypeError('fetch failed')).kind).toBe('transient')
  })

  it('retries a per-minute 429 only when the delay is short', () => {
    const rpm = (delay: string) =>
      geminiError(429, {
        code: 429,
        status: 'RESOURCE_EXHAUSTED',
        details: [
          { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier' }] },
          { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: delay },
        ],
      })
    expect(classifyAIError(rpm('4s'))).toEqual({ kind: 'rate-short', retryAfterMs: 4000 })
    expect(classifyAIError(rpm('2.5s'))).toEqual({ kind: 'rate-short', retryAfterMs: 2500 })
    expect(classifyAIError(rpm('45s')).kind).toBe('quota')
  })

  it('never retries the daily free-tier quota, even with a short RetryInfo', () => {
    const daily = geminiError(429, {
      code: 429,
      status: 'RESOURCE_EXHAUSTED',
      details: [
        { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }] },
        { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '5s' },
      ],
    })
    expect(classifyAIError(daily).kind).toBe('quota')
    expect(classifyAIError(Object.assign(new Error('HuggingFace API error 429: busy'), { status: 429 })).kind).toBe('quota')
  })

  it('leaves bad requests, auth and unknown errors fatal', () => {
    expect(classifyAIError(geminiError(400, { code: 400, status: 'INVALID_ARGUMENT' })).kind).toBe('fatal')
    expect(classifyAIError(geminiError(403, { code: 403, status: 'PERMISSION_DENIED' })).kind).toBe('fatal')
    expect(classifyAIError(new Error('boom')).kind).toBe('fatal')
    expect(classifyAIError(null).kind).toBe('fatal')
  })
})

describe('rankFallbackModels', () => {
  const m = (id: string, provider: 'gemini' | 'huggingface' = 'gemini', enabled = true) => ({ id, provider, enabled })

  it('prefers flash-lite, then flash, then other Gemini, then HuggingFace; skips the primary and disabled', () => {
    const ranked = rankFallbackModels(
      [m('gemini-2.5-flash'), m('gemini-2.5-pro'), m('Qwen/Qwen3-VL-8B-Instruct', 'huggingface'), m('gemini-2.0-flash'), m('gemini-2.5-flash-lite'), m('gemini-3-flash', 'gemini', false)],
      'gemini-2.5-flash',
    ).map((x) => x.id)
    expect(ranked).toEqual(['gemini-2.5-flash-lite', 'gemini-2.0-flash', 'gemini-2.5-pro', 'Qwen/Qwen3-VL-8B-Instruct'])
  })

  it('drops duplicates', () => {
    expect(rankFallbackModels([m('a-flash'), m('a-flash'), m('p')], 'p').map((x) => x.id)).toEqual(['a-flash'])
  })
})
