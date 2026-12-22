export type AIProvider = 'gemini' | 'huggingface'

/**
 * Derive the AI provider from a model ID.
 * Gemini models always start with "gemini-".
 * Everything else is treated as a HuggingFace model.
 */
export function getProviderForModel(modelId: string): AIProvider {
  return modelId.startsWith('gemini-') ? 'gemini' : 'huggingface'
}

/** Most other models tried after the user's model fails, so one call can't burn the day's quota. */
export const MAX_FALLBACK_MODELS = 2

/**
 * Orders the enabled models to try when `primary` fails: Gemini flash-lite first
 * (fast, own free-tier quota), then other flash models, then other Gemini models,
 * then HuggingFace. List order breaks ties.
 */
export function rankFallbackModels<T extends { id: string; provider: AIProvider; enabled: boolean }>(
  models: T[],
  primary: string,
): T[] {
  const rank = (m: T): number => {
    if (m.provider !== 'gemini') return 3
    if (/flash-lite/i.test(m.id)) return 0
    if (/flash/i.test(m.id)) return 1
    return 2
  }
  const seen = new Set<string>([primary])
  const candidates: T[] = []
  for (const m of models) {
    if (!m.enabled || !m.id || seen.has(m.id)) continue
    seen.add(m.id)
    candidates.push(m)
  }
  return candidates
    .map((m, i) => ({ m, i }))
    .sort((a, b) => rank(a.m) - rank(b.m) || a.i - b.i)
    .map(({ m }) => m)
}
