import type { Payload, PayloadRequest, RequestContext } from 'payload'
import type { ParsedSms } from '../sms/parse'
import type { SmsSuggestion } from '../sms/ingest'
import { buildSummaries, type SmsSummary } from '../sms/summary'
import { balanceContent, loadPrefs, money } from './content'
import { balanceMessage } from './messages'
import { hasPushDevice, pushConfigured, sendPush, type PushMessage } from './send'
import { forgetSent, markSent, sendOnce } from './log'

/**
 * Pushes outside the schedule, fired from transaction hooks:
 *
 * - transaction: a transaction created anywhere but the phone (web, MCP, Telegram,
 *   admin). The phone marks its own requests with the `x-pika-client: app` header;
 *   the SMS pipeline (confirm, auto-confirm, reply, Add all) sets
 *   `context.fromApp`. Bulk imports (`source: import`) are left out.
 * - balance: a change that leaves an SMS-tracked account disagreeing with the bank.
 *   Once per new mismatch (`firstOffAt`); the ones the phone's own SMS ingest already
 *   showed are marked sent there (see markBalanceAlertsSeen). A check that finds the
 *   account matched again forgets its sent ones, so the next mismatch pushes even
 *   when it starts at the same bank SMS.
 *
 * Nothing is read or built for a user without a registered phone (hasPushDevice).
 *
 * Both run a moment after the request, outside its database transaction (a rolled
 * back create is simply not found), and never throw into the write.
 */

export const APP_HEADER = 'x-pika-client'
const DELAY_MS = 2000
/** Per user per flush: a seed or script creating many rows must not flood the phone. */
const MAX_TX_PUSHES = 5

const idOf = (v: unknown): string | null =>
  v == null ? null : String(typeof v === 'object' ? (v as { id: string }).id : v)

/** True when the write came from the phone: its SMS pipeline, or a request it sent. */
export function isFromApp(req: Pick<PayloadRequest, 'headers'> | undefined, context: RequestContext | undefined): boolean {
  if (context?.fromApp) return true
  const h = req?.headers as Headers | Record<string, string> | undefined
  const value = typeof (h as Headers)?.get === 'function' ? (h as Headers).get(APP_HEADER) : (h as Record<string, string>)?.[APP_HEADER]
  return String(value ?? '').toLowerCase() === 'app'
}

type Queue = { tx: Map<string, string[]>; balance: Map<string, Set<string>> }
let queue: Queue = { tx: new Map(), balance: new Map() }
let timer: ReturnType<typeof setTimeout> | null = null
let payloadRef: Payload | null = null
let inFlight: Promise<void> = Promise.resolve()

function schedule(payload: Payload) {
  payloadRef = payload
  if (timer) return
  timer = setTimeout(() => {
    timer = null
    void flushPushTriggers()
  }, DELAY_MS)
  timer.unref?.()
}

export function queueTransactionPush(payload: Payload, userId: string, txId: string): void {
  if (!pushConfigured()) return
  const list = queue.tx.get(userId) ?? []
  if (!list.includes(txId)) list.push(txId)
  queue.tx.set(userId, list)
  schedule(payload)
}

export function queueBalanceCheck(payload: Payload, userId: string, accounts: (string | null)[]): void {
  const ids = accounts.filter((a): a is string => !!a)
  if (!ids.length || !pushConfigured()) return
  const set = queue.balance.get(userId) ?? new Set()
  ids.forEach((a) => set.add(a))
  queue.balance.set(userId, set)
  schedule(payload)
}

/** Runs everything queued now (tests await it; the timer calls it otherwise). */
export async function flushPushTriggers(): Promise<void> {
  if (timer) {
    clearTimeout(timer)
    timer = null
  }
  const payload = payloadRef
  const work = queue
  queue = { tx: new Map(), balance: new Map() }
  const run = inFlight.then(async () => {
    if (!payload) return
    for (const [userId, ids] of work.tx) {
      await pushTransactions(payload, userId, ids).catch((e) =>
        payload.logger.warn(`Transaction push failed: ${(e as Error).message}`),
      )
    }
    for (const [userId, accounts] of work.balance) {
      await pushBalance(payload, userId, [...accounts]).catch((e) =>
        payload.logger.warn(`Balance push failed: ${(e as Error).message}`),
      )
    }
  })
  inFlight = run.catch(() => {})
  await run
}

/** The phone's rich SMS card for a saved transaction (no Add button: `complete` is left out). */
export async function transactionCard(payload: Payload, userId: string, tx: Record<string, any>): Promise<SmsSummary> {
  const type = tx.type as ParsedSms['type']
  const parsed = {
    provider: 'federal',
    kind: type === 'income' ? 'credit' : 'debit',
    type,
    amount: (parseFloat(tx.amount) || 0).toFixed(2),
    occurredAt: new Date(tx.date).toISOString(),
    merchant: null,
    ref: null,
    accountHints: [],
    balance: null,
  } as unknown as ParsedSms
  const suggestion: SmsSuggestion = {
    title: String(tx.title ?? 'Transaction'),
    type,
    category: idOf(tx.category),
    tags: (tx.tags ?? []).map(idOf).filter(Boolean) as string[],
    person: idOf(tx.person),
    toAccount: idOf(tx.toAccount),
    shares: (tx.shares ?? []).map((s: { person: unknown; amount: string }) => ({ person: idOf(s.person)!, amount: String(s.amount) })),
    from: 'sms',
  }
  const [card] = await buildSummaries(payload, userId, [
    { parsed, suggestion, account: idOf(tx.account), receivedAt: parsed.occurredAt! },
  ])
  return card
}

export function transactionMessage(tx: Record<string, any>, card: SmsSummary): PushMessage {
  const sign = card.type === 'income' ? '+' : card.type === 'expense' ? '-' : ''
  const where =
    card.type === 'transfer'
      ? [card.account?.name, card.toAccount?.name].filter(Boolean).join(' → ')
      : card.account?.name ?? ''
  const details = [card.category?.name, where, card.person?.name, card.tags.map((t) => `#${t.name}`).join(' ')]
    .filter(Boolean)
    .join(' · ')
  return {
    kind: 'transaction',
    title: `${card.title} ${sign}${money(card.amount, card.currency)}`,
    body: `Added in Pika${details ? `: ${details}` : ''}`,
    tag: `tx-${tx.id}`,
    url: `/transactions/${tx.id}`,
    extra: { card: JSON.stringify(card), transaction: String(tx.id) },
  }
}

async function pushTransactions(payload: Payload, userId: string, ids: string[]) {
  if (!(await hasPushDevice(payload, userId))) return
  const prefs = await loadPrefs(payload, userId)
  if (!prefs.push.transactions) return
  if (ids.length > MAX_TX_PUSHES)
    payload.logger.info(`Transaction push: ${ids.length} new for ${userId}, sending the first ${MAX_TX_PUSHES}.`)
  for (const id of ids.slice(0, MAX_TX_PUSHES)) {
    const tx = await payload.findByID({ collection: 'transactions', id, depth: 0, context: { skipBalance: true } }).catch(() => null)
    if (!tx) continue
    const card = await transactionCard(payload, userId, tx)
    await sendPush(payload, userId, transactionMessage(tx, card))
  }
}

export const balancePushId = (account: string, since: string) => `balance-${account}-${since}`
const balancePushPrefix = (account: string) => `balance-${account}-`

async function pushBalance(payload: Payload, userId: string, accounts: string[]) {
  if (!(await hasPushDevice(payload, userId))) return
  const prefs = await loadPrefs(payload, userId)
  if (!prefs.push.balance) return
  for (const account of accounts) {
    const c = await balanceContent(payload, userId, account)
    if (!c) continue
    if (c.matched) {
      // Fixed: a later mismatch is new, even if it starts from the same bank SMS.
      await forgetSent(payload, userId, balancePushPrefix(account))
      continue
    }
    await sendOnce(payload, userId, balancePushId(account, c.firstOffAt ?? c.asOf), balanceMessage(userId, c, prefs.currency))
  }
}

/**
 * The phone's SMS ingest just showed these mismatches itself: record them, so a later
 * change elsewhere doesn't push the same one again. Never throws.
 */
export async function markBalanceAlertsSeen(
  payload: Payload,
  userId: string,
  alerts: { account: { id: string }; firstOffAt?: string | null; asOf: string }[],
): Promise<void> {
  if (!alerts.length || !pushConfigured()) return
  for (const a of alerts) {
    await markSent(payload, userId, balancePushId(a.account.id, a.firstOffAt ?? a.asOf), 'balance').catch(() => {})
  }
}
