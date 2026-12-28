import { cosine, embed } from '../ai/embeddings'

/** Words that add nothing to what a name means ("Food & Drinks" = "Food Drinks"). */
const FILLER = new Set(['and', 'the', 'of', 'for', 'a', 'an', 'to', 'my'])

/** "Groceries" → "grocery", "Bills" → "bill", "Taxes" → "tax"; short words stay. */
function singular(w: string): string {
  if (w.length <= 3) return w
  if (w.endsWith('ies')) return `${w.slice(0, -3)}y`
  if (/(ss|us|is)$/.test(w)) return w
  if (/(sses|shes|ches|xes|zes)$/.test(w)) return w.slice(0, -2)
  if (w.endsWith('s')) return w.slice(0, -1)
  return w
}

/** Lower-case, punctuation dropped, plurals folded, filler words removed. */
export function nameTokens(name: string): string[] {
  return name
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .split(' ')
    .filter((w) => w && !FILLER.has(w))
    .map(singular)
}

/**
 * Cheap similarity of two short names in [0, 1], no model needed:
 * 1 when they are the same after folding case, punctuation and plurals
 * ("Grocery" / "groceries"), 0.85 when one name's words all appear in the other
 * ("Food" / "Food Order"), else the share of words they have in common.
 */
export function nameSimilarity(a: string, b: string): number {
  const ta = nameTokens(a)
  const tb = nameTokens(b)
  if (!ta.length || !tb.length) return 0
  if (ta.join(' ') === tb.join(' ')) return 1
  if (ta.join('') === tb.join('')) return 1 // "E-Bill" / "Ebill"
  const sa = new Set(ta)
  const sb = new Set(tb)
  const common = [...sa].filter((w) => sb.has(w)).length
  if (common === sa.size || common === sb.size) return 0.85
  return common / new Set([...ta, ...tb]).size
}

/**
 * Similarity by meaning with the MiniLM model, falling back to nameSimilarity when the
 * model can't load (tests, a cold server without the weights). The result is the larger
 * of the two, so case/plural variants always score high even when the model is up.
 * Vectors are cached in `cache` (pass one Map per request).
 */
export async function textSimilarity(
  a: string,
  b: string,
  cache: Map<string, Float32Array | null> = new Map(),
): Promise<number> {
  const byName = nameSimilarity(a, b)
  if (byName >= 1) return 1
  const vec = async (t: string) => {
    const key = t.trim().toLowerCase()
    if (!cache.has(key)) cache.set(key, key ? await embed(key).catch(() => null) : null)
    return cache.get(key) ?? null
  }
  const [va, vb] = [await vec(a), await vec(b)]
  if (!va || !vb || va.length !== vb.length) return byName
  const sim = cosine(va, vb)
  return Number.isFinite(sim) ? Math.max(byName, sim) : byName
}
