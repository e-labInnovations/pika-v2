import crypto from 'crypto'

/**
 * Push pictures are fetched by the phone without an auth header, so their URL
 * carries its own permission: an HMAC-SHA256 over `kind|u|k|exp` with
 * PAYLOAD_SECRET, valid for 24 hours.
 *
 *   GET /api/push/image/<kind>.png?u=<userId>&k=<key>&exp=<unix>&sig=<hex>
 *
 * `campaign` is an admin campaign's uploaded picture (u = "campaign", k = the
 * campaign id), served as JPEG: media itself stays private.
 */

export const IMAGE_KINDS = ['digest', 'bills', 'balance', 'weekly', 'campaign'] as const
export type ImageKind = (typeof IMAGE_KINDS)[number]

/** File extension of each kind's picture: drawn ones are PNG, photos JPEG. */
export const IMAGE_EXT: Record<ImageKind, 'png' | 'jpg'> = {
  digest: 'png',
  bills: 'png',
  balance: 'png',
  weekly: 'png',
  campaign: 'jpg',
}

export const IMAGE_TTL_S = 24 * 60 * 60

function secret(): string {
  const s = process.env.PAYLOAD_SECRET
  if (!s) throw new Error('PAYLOAD_SECRET is not set')
  return s
}

export function imageSignature(kind: string, u: string, k: string, exp: number): string {
  return crypto.createHmac('sha256', secret()).update(`${kind}|${u}|${k}|${exp}`).digest('hex')
}

export function signedImageUrl(kind: ImageKind, userId: string, key: string, now = Date.now()): string {
  const exp = Math.floor(now / 1000) + IMAGE_TTL_S
  const q = new URLSearchParams({ u: userId, k: key, exp: String(exp), sig: imageSignature(kind, userId, key, exp) })
  const base = (process.env.NEXT_PUBLIC_SERVER_URL || 'http://localhost:3333').replace(/\/+$/, '')
  return `${base}/api/push/image/${kind}.${IMAGE_EXT[kind]}?${q.toString()}`
}

export type VerifyResult = { ok: true } | { ok: false; reason: 'bad-signature' | 'expired' | 'invalid' }

export function verifyImageSignature(
  kind: string,
  u: string,
  k: string,
  exp: string,
  sig: string,
  now = Date.now(),
): VerifyResult {
  const expN = Number(exp)
  if (!u || !k || !Number.isInteger(expN) || !/^[0-9a-f]{64}$/i.test(sig)) return { ok: false, reason: 'invalid' }
  const want = Buffer.from(imageSignature(kind, u, k, expN), 'hex')
  const got = Buffer.from(sig, 'hex')
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return { ok: false, reason: 'bad-signature' }
  if (expN * 1000 < now) return { ok: false, reason: 'expired' }
  // A signature claiming a lifetime longer than we ever issue was not made by us.
  if (expN * 1000 > now + IMAGE_TTL_S * 1000 + 60_000) return { ok: false, reason: 'invalid' }
  return { ok: true }
}
