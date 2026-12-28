import type { Payload } from 'payload'
import { sendPush, type PushMessage, type PushResult } from './send'

const keyOf = (userId: string, id: string) => `${userId}:${id}`

export async function alreadySent(payload: Payload, userId: string, id: string): Promise<boolean> {
  const res = await payload.find({ collection: 'push-log', where: { key: { equals: keyOf(userId, id) } }, limit: 1, depth: 0, select: { key: true } })
  return res.docs.length > 0
}

/** Records `id` as sent for the user; false when it already was (the unique key is the lock). */
async function claim(payload: Payload, userId: string, id: string, kind: string, tag: string | null): Promise<boolean> {
  if (await alreadySent(payload, userId, id)) return false
  try {
    await payload.create({ collection: 'push-log', data: { user: userId, key: keyOf(userId, id), kind, tag } })
    return true
  } catch {
    // Lost a race with another run, or the insert failed: either way, don't send.
    return false
  }
}

/** Marks `id` as handled without sending (e.g. the phone already showed it). */
export async function markSent(payload: Payload, userId: string, id: string, kind: string): Promise<void> {
  await claim(payload, userId, id, kind, null)
}

async function release(payload: Payload, userId: string, id: string): Promise<void> {
  await payload.delete({ collection: 'push-log', where: { key: { equals: keyOf(userId, id) } } }).catch(() => {})
}

/**
 * Sends `message` at most once per (user, `id`). The claim is given back so a later
 * run can retry when nothing reached any phone because of a passing error, or there
 * was nobody to send to (push not configured, no phone registered yet). Errors that
 * would only repeat (a refused message, tokens of another Firebase project) keep it.
 */
export async function sendOnce(payload: Payload, userId: string, id: string, message: PushMessage): Promise<PushResult | null> {
  if (!(await claim(payload, userId, id, message.kind, message.tag))) return null
  const result = await sendPush(payload, userId, message)
  const retryable = result.sent === 0 && result.failed > result.permanent
  if (retryable || result.skipped) await release(payload, userId, id)
  return result
}

/** Forgets every sent push whose id starts with `prefix` (e.g. a fixed balance's). */
export async function forgetSent(payload: Payload, userId: string, prefix: string): Promise<void> {
  const start = keyOf(userId, prefix)
  const found = await payload.find({
    collection: 'push-log',
    where: { and: [{ user: { equals: userId } }, { key: { contains: start } }] },
    pagination: false,
    depth: 0,
    select: { key: true },
  })
  const ids = found.docs.filter((d) => String(d.key).startsWith(start)).map((d) => d.id)
  if (ids.length) await payload.delete({ collection: 'push-log', where: { id: { in: ids } } })
}
