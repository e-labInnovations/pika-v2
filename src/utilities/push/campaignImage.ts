import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { Payload } from 'payload'
import sharp from 'sharp'
import { CAMPAIGN_IMAGE_TYPES } from './campaigns'

/**
 * A campaign's uploaded picture, made phone-sized: upright (EXIF), at most
 * 1024 px on its long side, transparency flattened on the app's dark background,
 * JPEG. The phone takes up to 4 MB; this stays far below.
 *
 * Every phone of the audience fetches it within minutes, so the last few are kept
 * in memory (keyed by the media file, so a changed picture is drawn again). The
 * cache holds the drawing itself, not just its result: requests arriving together
 * share one decode of the original (up to 20 MB) instead of each starting their own.
 * A drawing that fails (or finds no file) is dropped, so the next request tries again.
 */

export const CAMPAIGN_PICTURE_MAX = 1024

export async function toCampaignPicture(input: Buffer): Promise<Buffer> {
  return sharp(input, { failOn: 'none', animated: false })
    .rotate()
    .resize({ width: CAMPAIGN_PICTURE_MAX, height: CAMPAIGN_PICTURE_MAX, fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#0d1424' })
    .jpeg({ quality: 85 })
    .toBuffer()
}

const cache = new Map<string, Promise<Buffer | null>>()
const CACHE_SIZE = 4

async function draw(file: string): Promise<Buffer | null> {
  const bytes = await readFile(file).catch(() => null)
  return bytes ? toCampaignPicture(bytes) : null
}

/** The JPEG for campaign `id`, or null when it (or its picture) is gone. */
export async function campaignPicture(payload: Payload, id: string): Promise<Buffer | null> {
  const campaign = await payload.findByID({ collection: 'push-campaigns', id, depth: 0 }).catch(() => null)
  const mediaId = campaign?.image == null ? null : typeof campaign.image === 'object' ? campaign.image.id : campaign.image
  if (!mediaId) return null
  const media = await payload.findByID({ collection: 'media', id: String(mediaId), depth: 0 }).catch(() => null)
  if (!media?.filename || !CAMPAIGN_IMAGE_TYPES.includes(String(media.mimeType))) return null

  const key = `${media.id}:${media.filename}:${media.updatedAt}`
  const hit = cache.get(key)
  if (hit) return hit

  // Where Payload's own file route reads it (local disk, upload.staticDir).
  const dir = payload.collections.media.config.upload?.staticDir || 'media'
  const file = path.resolve(dir, path.basename(String(media.filename)))
  const drawing = draw(file)
  const forget = () => {
    if (cache.get(key) === drawing) cache.delete(key)
  }
  drawing.then((out) => out ?? forget(), forget)
  cache.set(key, drawing)
  while (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value!)
  return drawing
}
