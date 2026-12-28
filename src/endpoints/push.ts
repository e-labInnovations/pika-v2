import type { PayloadHandler } from 'payload'
import { IMAGE_EXT, IMAGE_KINDS, verifyImageSignature, type ImageKind } from '../utilities/push/sign'
import { campaignPicture } from '../utilities/push/campaignImage'
import { balanceContent, billsContent, digestContent, loadPrefs, parseDateKey, weeklyContent } from '../utilities/push/content'
import { refreshCampaignOpened } from '../utilities/push/campaigns'

const unauthorized = () => Response.json({ errors: [{ message: 'Unauthorized' }] }, { status: 401 })
const bad = (message: string) => Response.json({ errors: [{ message }] }, { status: 400 })

const TOKEN_RE = /^[A-Za-z0-9:_\-.]{20,4096}$/

async function readBody(req: Parameters<PayloadHandler>[0]): Promise<Record<string, unknown> | null> {
  try {
    const body = await req.json?.()
    return body && typeof body === 'object' ? (body as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/**
 * POST /api/push/register  { token, appVersion? }  (signed in)
 * Saves the phone's FCM token for this user. A token is one phone: if another user
 * had it (signed out, someone else signed in), it moves to this user.
 */
export const pushRegisterHandler: PayloadHandler = async (req) => {
  if (!req.user) return unauthorized()
  const body = await readBody(req)
  const token = typeof body?.token === 'string' ? body.token.trim() : ''
  if (!TOKEN_RE.test(token)) return bad('"token" must be an FCM registration token')
  const appVersion = typeof body?.appVersion === 'string' ? body.appVersion.slice(0, 64) : undefined
  const data = {
    user: req.user.id,
    lastSeenAt: new Date().toISOString(),
    ...(appVersion !== undefined ? { appVersion } : {}),
  }

  // Tokens are matched across users (moving one is the point), so this is an
  // administrative write: the token is the phone's proof, the user is req.user.
  const upsert = async () => {
    const existing = await req.payload.find({ collection: 'push-devices', where: { token: { equals: token } }, limit: 1, depth: 0 })
    if (existing.docs[0]) {
      return req.payload.update({ collection: 'push-devices', id: existing.docs[0].id, data, depth: 0 })
    }
    return req.payload.create({ collection: 'push-devices', data: { ...data, token, platform: 'android' }, depth: 0 })
  }
  try {
    const doc = await upsert().catch(async (e) => {
      // Two registrations of a new token raced: the other insert won, update it.
      const again = await req.payload.find({ collection: 'push-devices', where: { token: { equals: token } }, limit: 1, depth: 0 })
      if (!again.docs[0]) throw e
      return upsert()
    })
    return Response.json({ ok: true, id: doc.id })
  } catch (e) {
    req.payload.logger.warn(`Push register failed: ${(e as Error).message}`)
    return Response.json({ errors: [{ message: 'Could not register this device' }] }, { status: 500 })
  }
}

const LOG_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * POST /api/push/opened  { logId }  (signed in) — a Pika notification was tapped.
 * Sets push-log.openedAt the first time only, and only on the caller's own row; an
 * unknown, foreign or already opened id changes nothing. Always 204 once signed in and
 * well formed, so it tells nobody whether an id exists.
 */
export const pushOpenedHandler: PayloadHandler = async (req) => {
  if (!req.user) return unauthorized()
  const body = await readBody(req)
  const logId = typeof body?.logId === 'string' ? body.logId.trim() : ''
  if (!LOG_ID_RE.test(logId)) return bad('"logId" must be a push log id')
  try {
    // push-log is admin-only and read-only through the API, so this is an
    // administrative write; the row is pinned to req.user by the where clause.
    const res = await req.payload.update({
      collection: 'push-log',
      where: { and: [{ id: { equals: logId } }, { user: { equals: req.user.id } }, { openedAt: { exists: false } }] },
      data: { openedAt: new Date().toISOString() },
      depth: 0,
      select: { campaign: true },
    })
    const campaign = res.docs[0]?.campaign
    if (campaign) await refreshCampaignOpened(req.payload, String(typeof campaign === 'object' ? campaign.id : campaign))
  } catch (e) {
    req.payload.logger.warn(`Push opened ${logId} failed: ${(e as Error).message}`)
  }
  return new Response(null, { status: 204 })
}

/** DELETE /api/push/register  { token }  (signed in) — on logout. Only the caller's own token is removed. */
export const pushUnregisterHandler: PayloadHandler = async (req) => {
  if (!req.user) return unauthorized()
  const body = await readBody(req)
  const token = typeof body?.token === 'string' ? body.token.trim() : ''
  if (!token) return bad('"token" is required')
  const res = await req.payload.delete({
    collection: 'push-devices',
    where: { token: { equals: token } },
    user: req.user,
    overrideAccess: false,
  })
  return Response.json({ ok: true, removed: res.docs.length })
}

/**
 * GET /api/push/image/<kind>.png?u=&k=&exp=&sig=  (campaign: campaign.jpg)
 * The picture of a push notification. No auth header (the phone fetches it like any
 * image): the signed query is the permission. Data is read live for user `u`.
 */
export const pushImageHandler: PayloadHandler = async (req) => {
  const file = String(req.routeParams?.file ?? '')
  const dot = file.lastIndexOf('.')
  const kind = file.slice(0, dot)
  if (!(IMAGE_KINDS as readonly string[]).includes(kind) || file.slice(dot + 1) !== IMAGE_EXT[kind as ImageKind])
    return Response.json({ error: 'Not found' }, { status: 404 })

  const q = req.url ? new URL(req.url).searchParams : new URLSearchParams()
  const [u, k, exp, sig] = ['u', 'k', 'exp', 'sig'].map((n) => q.get(n) ?? '')
  const check = verifyImageSignature(kind, u, k, exp, sig)
  if (!check.ok) return Response.json({ error: check.reason }, { status: check.reason === 'expired' ? 410 : 403 })

  try {
    // Imported here: satori/resvg load only when a picture is drawn. Each image is
    // drawn in full before it is returned (`await`), so a render error lands below.
    if (kind === 'campaign') {
      const picture = await campaignPicture(req.payload, k)
      if (!picture) return Response.json({ error: 'Not found' }, { status: 404 })
      return new Response(new Uint8Array(picture), {
        status: 200,
        headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=3600' },
      })
    }
    const img = await import('../utilities/push/images')
    const prefs = await loadPrefs(req.payload, u)
    switch (kind as ImageKind) {
      case 'digest': {
        const d = await digestContent(req.payload, u)
        return await (d.pending ? img.digestImage(d) : img.emptyImage('All caught up'))
      }
      case 'bills': {
        if (!parseDateKey(k)) return bad('bad key')
        const b = await billsContent(req.payload, u, prefs.timezone, k)
        return await (b.items.length ? img.billsImage(b, prefs.currency) : img.emptyImage('Nothing due'))
      }
      case 'balance': {
        const c = await balanceContent(req.payload, u, k)
        return await (c ? img.balanceImage(c, prefs.currency) : img.emptyImage('Account not found'))
      }
      case 'weekly': {
        if (!parseDateKey(k)) return bad('bad key')
        return await img.weeklyImage(await weeklyContent(req.payload, u, prefs.timezone, k), prefs.currency)
      }
    }
    return Response.json({ error: 'Not found' }, { status: 404 })
  } catch (e) {
    req.payload.logger.error(`Push image ${kind} failed: ${(e as Error).message}`)
    return Response.json({ error: 'Could not draw the picture' }, { status: 500 })
  }
}
