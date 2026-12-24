/**
 * Offline check of SMS picks (purpose / category chips) and the new-merchant fallback
 * against real data. Read-only: it only runs SELECTs.
 *
 *   npx tsx scripts/replay-sms-picks.ts --db postgres://… --user <id> [--since 2026-10-01]
 *     [--no-named] [--no-recency]   (turn off the named history / recency weighting, to compare)
 *
 * Replays every confirmed SMS in time order. Each is given the picks the new ingest
 * would show, built only from what existed before it (earlier confirmed SMS with the
 * same merchant, earlier transactions with the same person, earlier embedded titles),
 * and is compared with the transaction the user actually saved.
 *
 * Not replayed: the cloud AI call for new merchants (it would need the production key
 * and the old day's model); the script counts how often it would be asked and scores
 * the MiniLM-over-category-names fallback instead. People are matched by their current
 * UPI IDs / SMS names, which may have been learned after the SMS (slightly optimistic).
 */

import { createRequire } from 'node:module'
import { cosine, embed, EMBEDDING_MODEL } from '../src/utilities/ai/embeddings'
import { HISTORY_FETCH_LIMIT } from '../src/utilities/ai/user-history'
import { SCORE_THRESHOLD } from '../src/utilities/ai/minilm'
import {
  categoryPicks,
  isMultiPurpose,
  mentionsPayee,
  mostFrequentCategory,
  payeeNameWord,
  purposePicks,
  withNamed,
  type PastUse,
  type SmsPick,
} from '../src/utilities/sms/picks'
import { askableMerchant } from '../src/utilities/sms/newMerchant'
import { aggregatorTitle, payeeTokens, normPayee } from '../src/utilities/sms/ingest'

// pg comes with the Postgres adapter; pnpm keeps it out of the top-level node_modules.
const require_ = createRequire(createRequire(import.meta.url).resolve('@payloadcms/db-postgres'))
type PgClient = {
  connect(): Promise<void>
  query(sql: string, params?: unknown[]): Promise<{ rows: unknown[] }>
  end(): Promise<void>
}
const { Client } = require_('pg') as { Client: new (opts: { connectionString: string }) => PgClient }

const args = process.argv.slice(2)
const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : null)
const db = option('--db') ?? 'postgres://postgres:local@127.0.0.1:55432/pika'
const userId = option('--user')
const since = option('--since') ?? '2000-01-01'
const useNamed = !args.includes('--no-named')
const useRecency = !args.includes('--no-recency')
if (!userId) {
  console.error('usage: npx tsx scripts/replay-sms-picks.ts --db <url> --user <id> [--since YYYY-MM-DD]')
  process.exit(1)
}

type Tx = {
  id: string
  title: string
  note: string | null
  source: string | null
  type: string
  category: string | null
  person: string | null
  date: string
  ms: number
  active: boolean
}
type Sms = {
  id: string
  receivedAt: string
  merchantKey: string | null
  parsed: { merchant: string | null; type: string; kind: string; occurredAt: string | null }
  suggestion: { title?: string; category?: string | null; from?: string } | null
  tx: Tx
}
type Cat = { id: string; name: string; type: string; parent: string | null; active: boolean; description: string | null }

const pct = (n: number, d: number) => (d ? `${((100 * n) / d).toFixed(1)}%` : '—')
const norm = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase()

async function main() {
  const client = new Client({ connectionString: db })
  await client.connect()
  // Belt and braces: nothing below writes, and the session refuses to.
  await client.query('SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY')
  const q = async <T>(sql: string, params: unknown[] = []) => (await client.query(sql, params)).rows as T[]

  const txs = await q<Tx>(
    `select id, coalesce(title,'') title, note, source::text source, type::text, category_id category, person_id person, to_json(date)#>>'{}' date,
            (coalesce(is_active,true) and deleted_at is null) active
       from transactions where user_id = $1 order by date`,
    [userId],
  )
  for (const t of txs) t.ms = Date.parse(t.date)
  const txById = new Map(txs.map((t) => [t.id, t]))
  const sms = (
    await q<{ id: string; received_at: Date; merchant_key: string | null; parsed: Sms['parsed']; suggestion: Sms['suggestion']; transaction_id: string }>(
      `select id, received_at, merchant_key, parsed, suggestion, transaction_id from captured_sms
        where user_id = $1 and status = 'confirmed' and transaction_id is not null order by received_at`,
      [userId],
    )
  )
    .map((r) => ({
      id: r.id,
      receivedAt: r.received_at.toISOString(),
      merchantKey: r.merchant_key || null,
      parsed: r.parsed,
      suggestion: r.suggestion,
      tx: txById.get(r.transaction_id)!,
    }))
    .filter((s) => s.tx && s.parsed)
  const cats = await q<Cat>(
    `select c.id, c.name, c.type::text, c.parent_id parent, coalesce(c.is_active,true) active, c.description
       from categories c join users u on u.id = c.user_id where c.user_id = $1 or u.role = 'system'`,
    [userId],
  )
  const catOf = new Map(cats.map((c) => [c.id, c]))
  const people = (await q<{ id: string; name: string; upi_ids: string | null }>(`select id, name, upi_ids from people where user_id = $1`, [userId])).map(
    (p) => ({ id: p.id, name: p.name, tokens: payeeTokens(p.upi_ids) }),
  )
  const embRows = await q<{ transaction_id: string; title_embedding: number[] }>(
    `select transaction_id, title_embedding from transaction_embeddings where user_id = $1 and title_embedding_model = $2`,
    [userId, EMBEDDING_MODEL],
  )
  await client.end()
  const vecOf = new Map(embRows.map((e) => [e.transaction_id, Float32Array.from(e.title_embedding)]))

  // Category-name vectors for the MiniLM fallback (same text shape as minilm.ts).
  const catVec = new Map<string, Float32Array>()
  for (const c of cats.filter((c) => c.parent && c.active)) {
    const parent = catOf.get(c.parent!)
    const lead = parent ? `${parent.name} / ${c.name}` : c.name
    const ctx = (c.description || parent?.description || '').trim()
    catVec.set(c.id, await embed(ctx ? `${lead} — ${ctx}` : lead))
  }

  const usable = (type: string) => (id: string) => {
    const c = catOf.get(id)
    return !!c && c.type === type && !!c.parent && c.active
  }

  const stats = {
    replayed: 0,
    purpose: { n: 0, cat: 0, title: 0, both: 0, withPicks: 0, oldTitleRight: 0, oldCatRight: 0, defaultCatRight: 0 },
    category: { n: 0, inPicks: 0, first: 0, oldCatRight: 0, noPicks: 0, sizes: [0, 0, 0, 0] },
    defaults: { n: 0, nowPurpose: 0, askAI: 0, fallbackFilled: 0, fallbackRight: 0, top1Right: 0, top3Right: 0, scores: [] as number[] },
  }
  const examples: string[] = []

  for (const s of sms) {
    const at = s.parsed.occurredAt ?? s.receivedAt
    if (at < since) continue
    const atMs = Date.parse(at)
    const type = s.tx.type
    const merchant = s.parsed.merchant
    const m = merchant ? normPayee(merchant) : null
    const payee = m ? (people.find((p) => p.tokens.includes(m)) ?? null) : null

    const seen = new Set<string>()
    const history: PastUse[] = []
    const add = (t: Tx | undefined) => {
      if (!t || !t.active || t.type !== type || !t.title.trim() || seen.has(t.id) || t.id === s.tx.id || t.ms >= atMs) return
      seen.add(t.id)
      history.push({ txId: t.id, title: t.title.trim(), category: t.category, person: t.person, date: t.date })
    }
    for (const e of sms) if (e.receivedAt < s.receivedAt && e.merchantKey && e.merchantKey === s.merchantKey) add(e.tx)
    if (payee) for (const t of txs) if (t.person === payee.id) add(t)
    history.sort((a, b) => b.date.localeCompare(a.date))
    stats.replayed++

    const final = { title: norm(s.tx.title), category: s.tx.category }
    const old = s.suggestion ?? {}
    const multi = !!merchant && !aggregatorTitle(merchant) && isMultiPurpose(history, !!payee)
    if (old.from === 'default') {
      stats.defaults.n++
      if (multi) stats.defaults.nowPurpose++
      else if (askableMerchant(merchant)) stats.defaults.askAI++
      // MiniLM over category names, on the title the old pipeline used.
      if (!multi && old.title) {
        const v = await embed(old.title)
        const ranked = [...catVec]
          .filter(([id]) => catOf.get(id)!.type === type)
          .map(([id, cv]) => ({ id, score: cosine(v, cv) }))
          .sort((a, b) => b.score - a.score)
        const best = ranked[0] ?? null
        if (best) stats.defaults.scores.push(best.score)
        if (best?.id === final.category) stats.defaults.top1Right++
        if (ranked.slice(0, 3).some((r) => r.id === final.category)) stats.defaults.top3Right++
        if (best && best.score >= SCORE_THRESHOLD) {
          stats.defaults.fallbackFilled++
          if (best.id === final.category) stats.defaults.fallbackRight++
        }
      }
    }

    let picks: SmsPick[]
    if (multi) {
      // Same rule as loadNamedHistory: hand-entered (non-SMS) transactions naming the payee.
      const word = useNamed ? payeeNameWord(merchant) : null
      const named: PastUse[] = word
        ? txs
            .filter((t) => t.active && t.type === type && t.source !== 'sms' && t.ms < atMs && t.id !== s.tx.id && t.title.trim())
            .filter((t) => mentionsPayee(word, t.title, t.note))
            .map((t) => ({ txId: t.id, title: t.title.trim(), category: t.category, person: t.person, date: t.date, byName: true }))
        : []
      const pool = withNamed(history, named)
      const when = useRecency ? new Date(atMs) : null
      picks = purposePicks(pool, when)
      const p = stats.purpose
      p.n++
      if (picks.length) p.withPicks++
      if (picks.some((x) => x.category === final.category)) p.cat++
      if (picks.some((x) => x.title && norm(x.title) === final.title)) p.title++
      if (picks.some((x) => x.category === final.category && x.title && norm(x.title) === final.title)) p.both++
      if (old.title && norm(old.title) === final.title) p.oldTitleRight++
      if (old.category === final.category) p.oldCatRight++
      if (mostFrequentCategory(pool) === final.category) p.defaultCatRight++
      if (examples.length < 12)
        examples.push(
          `  ${(merchant ?? '').padEnd(14)} final "${s.tx.title}" [${catOf.get(final.category ?? '')?.name}]  picks: ${picks.map((x) => x.title).join(' | ') || '—'}`,
        )
    } else {
      // Neighbours: embedded titles of transactions dated before this one (the latest window per type).
      const before = txs.filter((t) => t.active && t.category && t.ms < atMs && t.id !== s.tx.id && vecOf.has(t.id))
      const window = (['expense', 'income', 'transfer'] as const).flatMap((ty) => before.filter((t) => t.type === ty).slice(-HISTORY_FETCH_LIMIT))
      const title = old.title?.trim()
      let neighbours: { categoryId: string; sim: number }[] = []
      if (title) {
        const v = await embed(title)
        neighbours = window
          .map((t) => ({ categoryId: t.category!, sim: cosine(v, vecOf.get(t.id)!) }))
          .filter((n) => n.sim > 0.2)
          .sort((a, b) => b.sim - a.sim)
          .slice(0, 30)
      }
      picks = categoryPicks(old.category ?? null, history, neighbours, usable(type))
      const c = stats.category
      c.n++
      c.sizes[picks.length]++
      if (!picks.length) c.noPicks++
      if (picks.some((x) => x.category === final.category)) c.inPicks++
      if (picks[0]?.category === final.category) c.first++
      if (old.category === final.category) c.oldCatRight++
    }
  }

  const { purpose: p, category: c, defaults: d } = stats
  console.log(`\nReplayed ${stats.replayed} confirmed SMS since ${since}\n`)
  console.log(`Purpose picks (person or many-purpose payee): ${p.n}`)
  console.log(`  had at least one pick             ${pct(p.withPicks, p.n)}`)
  console.log(`  final category among the picks    ${pct(p.cat, p.n)}`)
  console.log(`  final title among the picks       ${pct(p.title, p.n)}`)
  console.log(`  a pick right on title + category  ${pct(p.both, p.n)}  (one tap)`)
  console.log(`  default (most used) category right ${pct(p.defaultCatRight, p.n)}`)
  console.log(`  old suggestion: title right ${pct(p.oldTitleRight, p.n)}, category right ${pct(p.oldCatRight, p.n)}`)
  console.log(examples.join('\n'))
  console.log(`\nCategory picks: ${c.n}`)
  console.log(`  final category among the picks    ${pct(c.inPicks, c.n)}`)
  console.log(`  final category is the first pick  ${pct(c.first, c.n)}`)
  console.log(`  old suggestion category right     ${pct(c.oldCatRight, c.n)}`)
  console.log(`  picks shown: 0=${c.sizes[0]} 1=${c.sizes[1]} 2=${c.sizes[2]} 3=${c.sizes[3]}`)
  console.log(`\nOld "default" suggestions (new merchant, nothing learned): ${d.n}`)
  console.log(`  now a person / many-purpose payee ${d.nowPurpose}`)
  console.log(`  the cloud AI would be asked       ${d.askAI}  (not called here)`)
  console.log(`  MiniLM category-name fallback filled ${d.fallbackFilled} (score >= ${SCORE_THRESHOLD}), right ${d.fallbackRight}`)
  const sc = d.scores.sort((a, b) => a - b)
  console.log(`  its best score: min ${sc[0]?.toFixed(2)}, median ${sc[Math.floor(sc.length / 2)]?.toFixed(2)}, max ${sc.at(-1)?.toFixed(2)}`)
  console.log(`  its top-1 right regardless of score ${d.top1Right}/${sc.length}, top-3 ${d.top3Right}/${sc.length}`)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
