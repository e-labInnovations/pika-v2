import type { PayloadHandler } from 'payload'
import type { User } from '@/payload-types'
import { smsSenderPatterns } from '../utilities/sms/parse'
import { ingestSmsBatch, type IncomingSms } from '../utilities/sms/ingest'
import { balanceAlerts } from '../utilities/sms/alerts'
import { confirmCompleteSms, smsDigest } from '../utilities/sms/digest'
import { confirmCapturedSms, dismissCapturedSms, undoAutoConfirmedSms, type ConfirmOverrides } from '../utilities/sms/confirm'
import { replyToSms } from '../utilities/sms/reply'
import { refineSms } from '../utilities/sms/refine'
import { markBalanceAlertsSeen } from '../utilities/push/triggers'

const MAX_BATCH = 200
const unauthorized = () => Response.json({ errors: [{ message: 'Unauthorized' }] }, { status: 401 })
const bad = (message: string) => Response.json({ errors: [{ message }] }, { status: 400 })

function errorResponse(e: any): Response {
  const status = typeof e?.status === 'number' ? e.status : 500
  return Response.json({ errors: [{ message: e?.message ?? 'Unknown error', code: e?.data?.code }] }, { status })
}

/**
 * GET /api/sms/senders
 * Sender ID substrings the phone should forward. Served from here so new banks can be
 * added with a deploy instead of an app release. Leaves out GPAY / PHONEPE: the phone
 * matches substrings, and allows its notification pseudo-senders on its own.
 */
export const smsSendersHandler: PayloadHandler = async (req) => {
  if (!req.user) return unauthorized()
  return Response.json({ senders: smsSenderPatterns() })
}

/**
 * POST /api/sms/ingest
 * Body: { messages: [{ sender, body, receivedAt }] } (at most 200)
 * Safe to retry: an SMS already received is reported as "exists".
 * `balanceAlerts`: accounts whose balance in these SMS disagrees with Pika's.
 */
export const smsIngestHandler: PayloadHandler = async (req) => {
  if (!req.user) return unauthorized()
  let body: { messages?: unknown } = {}
  try { body = await req.json?.() } catch { return bad('Invalid JSON body') }

  if (!Array.isArray(body.messages)) return bad('"messages" must be an array')
  if (body.messages.length > MAX_BATCH) return bad(`At most ${MAX_BATCH} messages per request`)
  const messages: IncomingSms[] = []
  for (const m of body.messages as Record<string, unknown>[]) {
    const receivedAt = new Date(String(m?.receivedAt ?? ''))
    if (typeof m?.sender !== 'string' || typeof m?.body !== 'string' || !m.body.trim() || isNaN(receivedAt.getTime()))
      return bad('Each message needs "sender", "body" and a valid "receivedAt"')
    messages.push({ sender: m.sender.slice(0, 64), body: m.body.slice(0, 2000), receivedAt: receivedAt.toISOString() })
  }

  try {
    const userId = String(req.user.id)
    const { results, balanceAccounts } = await ingestSmsBatch(req.payload, userId, messages)
    // Once per call, after every message is saved; never fails the ingest.
    const alerts = await balanceAlerts(req.payload, userId, balanceAccounts)
    // The phone shows these itself; server push must not repeat them.
    await markBalanceAlertsSeen(req.payload, userId, alerts)
    return Response.json({ results, balanceAlerts: alerts })
  } catch (e) {
    return errorResponse(e)
  }
}

/** POST /api/sms/:id/confirm  Body: optional overrides (title, category, account, tags, …) */
export const smsConfirmHandler: PayloadHandler = async (req) => {
  if (!req.user) return unauthorized()
  let overrides: ConfirmOverrides = {}
  try { overrides = (await req.json?.()) ?? {} } catch { overrides = {} }
  try {
    const result = await confirmCapturedSms(req.payload, req.user as User, String(req.routeParams?.id), overrides, { fromApp: true })
    return Response.json(result)
  } catch (e) {
    return errorResponse(e)
  }
}

/** POST /api/sms/:id/dismiss */
export const smsDismissHandler: PayloadHandler = async (req) => {
  if (!req.user) return unauthorized()
  try {
    await dismissCapturedSms(req.payload, req.user as User, String(req.routeParams?.id))
    return Response.json({ ok: true })
  } catch (e) {
    return errorResponse(e)
  }
}

/** POST /api/sms/:id/undo — reverse an auto-confirm */
export const smsUndoHandler: PayloadHandler = async (req) => {
  if (!req.user) return unauthorized()
  try {
    await undoAutoConfirmedSms(req.payload, req.user as User, String(req.routeParams?.id), { fromApp: true })
    return Response.json({ ok: true })
  } catch (e) {
    return errorResponse(e)
  }
}

/** POST /api/sms/:id/reply {text} — the reply typed into the notification */
export const smsReplyHandler: PayloadHandler = async (req) => {
  if (!req.user) return unauthorized()
  let text = ''
  try { text = String(((await req.json?.()) ?? {}).text ?? '') } catch { text = '' }
  try {
    return Response.json(await replyToSms(req.payload, req.user as User, String(req.routeParams?.id), text))
  } catch (e) {
    return errorResponse(e)
  }
}

/**
 * POST /api/sms/:id/refine
 * Body: { text?: string, image?: string (base64 or data URL), mimeType?: string }
 * Re-reads a pending SMS with the AI and saves the new suggestion (never confirms).
 */
export const smsRefineHandler: PayloadHandler = async (req) => {
  if (!req.user) return unauthorized()
  let body: { text?: string; image?: string; mimeType?: string } = {}
  try { body = (await req.json?.()) ?? {} } catch { return bad('Invalid JSON body') }
  try {
    return Response.json(
      await refineSms(req.payload, req.user as User, String(req.routeParams?.id), {
        text: typeof body.text === 'string' ? body.text : null,
        image: typeof body.image === 'string' && body.image ? { base64: body.image, mimeType: body.mimeType ?? 'image/jpeg' } : null,
      }),
    )
  } catch (e) {
    return errorResponse(e)
  }
}

/** GET /api/sms/digest — the evening reminder: pending count, one-tap count, total, newest five */
export const smsDigestHandler: PayloadHandler = async (req) => {
  if (!req.user) return unauthorized()
  try {
    return Response.json(await smsDigest(req.payload, req.user as User))
  } catch (e) {
    return errorResponse(e)
  }
}

/** POST /api/sms/confirm-complete — "Add all": confirms every pending SMS one tap could add */
export const smsConfirmCompleteHandler: PayloadHandler = async (req) => {
  if (!req.user) return unauthorized()
  try {
    return Response.json(await confirmCompleteSms(req.payload, req.user as User))
  } catch (e) {
    return errorResponse(e)
  }
}
