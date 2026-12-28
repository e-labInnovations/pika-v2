import fs from 'fs'
import type { Payload } from 'payload'
import type { Messaging } from 'firebase-admin/messaging'

/**
 * Server push through Firebase Cloud Messaging (HTTP v1, firebase-admin).
 *
 * Credentials, either:
 * - FIREBASE_SERVICE_ACCOUNT_FILE: path to the service account JSON key, or
 * - FIREBASE_SERVICE_ACCOUNT: the JSON key itself, as JSON or base64 of it
 *   (`base64 -i key.json | tr -d '\n'`), which keeps the .env line simple.
 * With neither set, every send is a logged no-op.
 *
 * Messages are data-only: the app's own FirebaseMessagingService draws every
 * notification, so the FCM `data` map below is the whole contract with the phone.
 */

export const PUSH_KINDS = ['digest', 'bills', 'balance', 'weekly', 'transaction', 'announcement', 'sms_sync'] as const

/** Kinds the phone never shows (no title or text is sent): they can't be opened. */
export const SILENT_KINDS: readonly PushKind[] = ['sms_sync']
export type PushKind = (typeof PUSH_KINDS)[number]

export type PushMessage = {
  kind: PushKind
  title: string
  body: string
  /** Stable id: a newer notification with the same tag replaces the older one. */
  tag: string
  /** In-app path opened on tap. */
  url: string
  /** Absolute signed PNG URL, drawn big when the notification is expanded. */
  image?: string
  /** Kind-specific extras (`card`, `pending`, `total` …); stringified as they are. */
  extra?: Record<string, string>
  /**
   * Nothing to show: `title` and `body` stay in push-log but are not sent, so a build
   * that doesn't know the kind (it draws any unknown kind that has a title) shows nothing.
   */
  silent?: boolean
}

export type PushResult = {
  sent: number
  failed: number
  /** Tokens dropped because FCM says they are gone (or belong to another Firebase project). */
  removed: number
  /** Failures that will fail the same way again (bad message, wrong project): not worth a retry. */
  permanent: number
  /** Phones (tokens) the message was offered to. */
  devices: number
  /** Distinct FCM error codes of the failures (`no-credentials` when push is off). */
  errorCodes: string[]
  skipped?: 'no-credentials' | 'no-devices'
}

export type SendOptions = {
  /** Update this push-log row (a sendOnce claim) instead of adding one. */
  logId?: string | null
  /** The admin campaign this push belongs to. */
  campaign?: string | null
}

const TTL_MS: Record<PushKind, number> = {
  transaction: 60 * 60_000,
  digest: 3 * 60 * 60_000,
  bills: 12 * 60 * 60_000,
  balance: 12 * 60 * 60_000,
  weekly: 12 * 60 * 60_000,
  announcement: 24 * 60 * 60_000,
  // A wake-up hours late is still worth it (the phone was off); a day late, the next one is due.
  sms_sync: 4 * 60 * 60_000,
}

/**
 * FCM error codes meaning the token will never work again. `mismatched-credential`:
 * the token belongs to another Firebase project (the project was switched); the app
 * registers a fresh one on its next start.
 */
const DEAD_TOKEN = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
  'messaging/installation-id-not-registered',
  'messaging/mismatched-credential',
])

/** Errors that a retry would only repeat: the message itself is refused. */
const FINAL_ERROR = new Set([
  ...DEAD_TOKEN,
  'messaging/invalid-argument',
  'messaging/invalid-payload',
  'messaging/invalid-data-payload-key',
  'messaging/payload-size-limit-exceeded',
  'messaging/invalid-options',
  'messaging/invalid-package-name',
])

const errorCode = (e: unknown): string => String((e as { code?: unknown } | null)?.code ?? '')

// ---- devices ----------------------------------------------------------------

const DEVICE_CACHE_MS = 60_000
const deviceCache = new Map<string, { has: boolean; at: number }>()

/**
 * Whether the user has any phone registered for push. Cached for a minute, so web/MCP
 * writes don't query (or build content) for a user without one; push-devices hooks
 * forget the cache on every change.
 */
export async function hasPushDevice(payload: Payload, userId: string): Promise<boolean> {
  const hit = deviceCache.get(userId)
  if (hit && Date.now() - hit.at < DEVICE_CACHE_MS) return hit.has
  const res = await payload.find({
    collection: 'push-devices',
    where: { user: { equals: userId } },
    limit: 1,
    depth: 0,
    select: { user: true },
  })
  const has = res.docs.length > 0
  deviceCache.set(userId, { has, at: Date.now() })
  return has
}

/** Forget cached device presence (one user, or everyone). */
export function forgetPushDevices(userId?: string | null): void {
  if (userId) deviceCache.delete(String(userId))
  else deviceCache.clear()
}

const APP_NAME = 'pika-push'

let client: Promise<Messaging | null> | null = null
let warned = false

function readServiceAccount(): Record<string, unknown> | null {
  const file = process.env.FIREBASE_SERVICE_ACCOUNT_FILE?.trim()
  const inline = process.env.FIREBASE_SERVICE_ACCOUNT?.trim()
  let raw = file ? fs.readFileSync(file, 'utf8') : inline
  if (!raw) return null
  // Not JSON: base64 of the JSON key.
  if (!raw.trimStart().startsWith('{')) raw = Buffer.from(raw, 'base64').toString('utf8')
  return JSON.parse(raw) as Record<string, unknown>
}

/** Whether push credentials are configured (does not validate them). */
export function pushConfigured(): boolean {
  return !!(process.env.FIREBASE_SERVICE_ACCOUNT_FILE?.trim() || process.env.FIREBASE_SERVICE_ACCOUNT?.trim())
}

async function messaging(payload: Payload): Promise<Messaging | null> {
  client ??= (async () => {
    let account: Record<string, unknown> | null
    try {
      account = readServiceAccount()
    } catch (e) {
      payload.logger.error(`Push: cannot read the Firebase service account: ${(e as Error).message}`)
      return null
    }
    if (!account) return null
    const { initializeApp, getApps, cert } = await import('firebase-admin/app')
    const { getMessaging } = await import('firebase-admin/messaging')
    const app =
      getApps().find((a) => a.name === APP_NAME) ??
      initializeApp({ credential: cert(account as Parameters<typeof cert>[0]) }, APP_NAME)
    return getMessaging(app)
  })().catch((e) => {
    payload.logger.error(`Push: Firebase init failed: ${(e as Error).message}`)
    return null
  })
  return client
}

/** Forget the cached client, so changed credentials (tests) are read again. */
export function resetPushClient(): void {
  client = null
  warned = false
  deviceCache.clear()
}

/**
 * The FCM `data` map: every value a string. `logId` is the push-log row of this attempt:
 * the phone sends it back when the notification is tapped (POST /api/push/opened).
 */
export function pushData(message: PushMessage, logId?: string | null): Record<string, string> {
  const data: Record<string, string> = {
    kind: message.kind,
    ...(message.silent ? {} : { title: message.title, body: message.body }),
    tag: message.tag,
    url: message.url,
    ...(message.image ? { image: message.image } : {}),
  }
  for (const [k, v] of Object.entries(message.extra ?? {})) data[k] = String(v)
  if (logId) data.logId = logId
  return data
}

/** push-log status of one attempt. */
export function attemptStatus(r: PushResult): 'sent' | 'failed' | 'no-devices' {
  if (r.skipped === 'no-devices') return 'no-devices'
  return r.sent > 0 ? 'sent' : 'failed'
}

/**
 * Writes the attempt to push-log: who, which kind, the title, the outcome and FCM's
 * error codes. Never the FCM tokens, never the body text. Never throws.
 */
async function recordAttempt(payload: Payload, userId: string, message: PushMessage, r: PushResult, opts: SendOptions) {
  const data = {
    user: userId,
    kind: message.kind,
    tag: message.tag,
    title: message.title.slice(0, 200),
    status: attemptStatus(r),
    devices: r.devices,
    sent: r.sent,
    failed: r.failed,
    errorCodes: r.errorCodes.join(', ') || null,
    ...(opts.campaign ? { campaign: opts.campaign } : {}),
  }
  try {
    if (opts.logId) await payload.update({ collection: 'push-log', id: opts.logId, data, depth: 0 })
    else await payload.create({ collection: 'push-log', data, depth: 0 })
  } catch (e) {
    payload.logger.warn(`Push log for ${message.tag} failed: ${(e as Error).message}`)
  }
}

/**
 * Sends `message` to every phone the user registered, and logs the attempt in
 * push-log. Never throws: a failure is logged and counted. Tokens FCM reports as
 * unregistered/invalid are deleted.
 */
export async function sendPush(payload: Payload, userId: string, message: PushMessage, opts: SendOptions = {}): Promise<PushResult> {
  // The row exists before the send, so the message can carry its id (open tracking).
  const logId = opts.logId ?? (await openAttempt(payload, userId, message, opts))
  const result = await deliver(payload, userId, message, logId)
  await recordAttempt(payload, userId, message, result, { ...opts, logId })
  return result
}

/** A `pending` push-log row for an attempt that has no claim row; its id, or null (then recordAttempt adds one). */
async function openAttempt(payload: Payload, userId: string, message: PushMessage, opts: SendOptions): Promise<string | null> {
  try {
    const row = await payload.create({
      collection: 'push-log',
      data: {
        user: userId,
        kind: message.kind,
        tag: message.tag,
        title: message.title.slice(0, 200),
        status: 'pending',
        ...(opts.campaign ? { campaign: opts.campaign } : {}),
      },
      depth: 0,
    })
    return String(row.id)
  } catch (e) {
    payload.logger.warn(`Push log for ${message.tag} failed: ${(e as Error).message}`)
    return null
  }
}

async function deliver(payload: Payload, userId: string, message: PushMessage, logId: string | null): Promise<PushResult> {
  const fcm = await messaging(payload)
  if (!fcm) {
    if (!warned) {
      warned = true
      payload.logger.info('Push: FIREBASE_SERVICE_ACCOUNT(_FILE) not set; push notifications are off.')
    }
    return { sent: 0, failed: 0, removed: 0, permanent: 0, devices: 0, errorCodes: ['no-credentials'], skipped: 'no-credentials' }
  }

  const devices = await payload.find({
    collection: 'push-devices',
    where: { user: { equals: userId } },
    pagination: false,
    depth: 0,
    select: { token: true },
  })
  const tokens = devices.docs.map((d) => String(d.token)).filter(Boolean)
  if (!tokens.length) return { sent: 0, failed: 0, removed: 0, permanent: 0, devices: 0, errorCodes: [], skipped: 'no-devices' }

  try {
    const res = await fcm.sendEachForMulticast({
      tokens,
      data: pushData(message, logId),
      android: { priority: 'high', ttl: TTL_MS[message.kind] },
    })
    const dead = res.responses
      .map((r, i) => (!r.success && r.error && DEAD_TOKEN.has(r.error.code) ? tokens[i] : null))
      .filter((t): t is string => !!t)
    if (dead.length) {
      await payload.delete({ collection: 'push-devices', where: { token: { in: dead } } }).catch((e) =>
        payload.logger.warn(`Push: dropping dead tokens failed: ${(e as Error).message}`),
      )
    }
    let permanent = 0
    const codes = new Set<string>()
    for (const r of res.responses) {
      if (r.success || !r.error) continue
      codes.add(r.error.code)
      if (FINAL_ERROR.has(r.error.code)) permanent++
      if (!DEAD_TOKEN.has(r.error.code) || r.error.code === 'messaging/mismatched-credential')
        payload.logger.warn(`Push ${message.tag} failed: ${r.error.code} ${r.error.message}`)
    }
    return { sent: res.successCount, failed: res.failureCount, removed: dead.length, permanent, devices: tokens.length, errorCodes: [...codes] }
  } catch (e) {
    // The whole call failed: a refused message (final) or a network/server error (retry).
    const code = errorCode(e)
    const final = FINAL_ERROR.has(code)
    payload.logger.warn(`Push ${message.tag} failed: ${code || ''} ${(e as Error).message}`.replace(/\s+/g, ' '))
    return { sent: 0, failed: tokens.length, removed: 0, permanent: final ? tokens.length : 0, devices: tokens.length, errorCodes: [code || 'error'] }
  }
}
