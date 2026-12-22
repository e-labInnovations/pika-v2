import type { PayloadHandler } from 'payload'
import sharp from 'sharp'

/**
 * GET /api/icons/:name.png?color=<hex>&size=<24..128>
 *
 * A lucide icon (the set the app and web pickers use) as a transparent PNG, for places
 * that can't draw SVG, like Android notification RemoteViews. Public: icons aren't private.
 */

type IconNode = [string, Record<string, string | number>][]

export const ICON_MIN_SIZE = 24
export const ICON_MAX_SIZE = 128
export const ICON_DEFAULT_SIZE = 64
const DEFAULT_COLOR = '000000'
const MAX_CACHED = 500

const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const HEX_RE = /^(?:[0-9a-f]{3}|[0-9a-f]{6})$/i
const ELEMENTS = new Set(['path', 'circle', 'rect', 'line', 'polyline', 'polygon', 'ellipse'])

let nodesPromise: Promise<Record<string, IconNode>> | null = null

// Imported (bundled at build time) rather than read from node_modules, so the standalone build carries it
function iconNodes(): Promise<Record<string, IconNode>> {
  nodesPromise ??= import('lucide-static/icon-nodes.json').then(
    (m) => ((m as { default?: unknown }).default ?? m) as Record<string, IconNode>,
  )
  return nodesPromise
}

const escapeAttr = (v: string | number) =>
  String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export function iconSvg(node: IconNode, color: string, size: number): string {
  const children = node
    .filter(([tag]) => ELEMENTS.has(tag))
    .map(([tag, attrs]) => {
      const a = Object.entries(attrs)
        .filter(([k]) => /^[a-z-]+$/i.test(k) && k !== 'key')
        .map(([k, v]) => `${k}="${escapeAttr(v)}"`)
        .join(' ')
      return `<${tag} ${a}/>`
    })
    .join('')
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 24 24" ` +
    `fill="none" stroke="#${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${children}</svg>`
  )
}

const cache = new Map<string, Uint8Array>()

function remember(key: string, png: Uint8Array) {
  if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value as string)
  cache.set(key, png)
}

const badRequest = (error: string) => Response.json({ error }, { status: 400 })
const notFound = () => Response.json({ error: 'Icon not found' }, { status: 404 })

export const iconPngHandler: PayloadHandler = async (req) => {
  const file = String(req.routeParams?.file ?? '')
  if (!file.endsWith('.png')) return notFound()
  const name = file.slice(0, -'.png'.length).toLowerCase()
  if (!NAME_RE.test(name)) return notFound()

  const params = req.url ? new URL(req.url).searchParams : new URLSearchParams()
  const color = (params.get('color') ?? DEFAULT_COLOR).replace(/^#/, '').toLowerCase()
  if (!HEX_RE.test(color)) return badRequest('color must be a 3 or 6 digit hex')
  const sizeParam = params.get('size')
  const size = sizeParam === null ? ICON_DEFAULT_SIZE : Number(sizeParam)
  if (!Number.isInteger(size) || size < ICON_MIN_SIZE || size > ICON_MAX_SIZE) {
    return badRequest(`size must be an integer from ${ICON_MIN_SIZE} to ${ICON_MAX_SIZE}`)
  }

  const nodes = await iconNodes()
  // Own-property check: names like "constructor" must not resolve to prototype members
  if (!Object.prototype.hasOwnProperty.call(nodes, name)) return notFound()

  const key = `${name}|${color}|${size}`
  let png = cache.get(key)
  if (!png) {
    const buf = await sharp(Buffer.from(iconSvg(nodes[name], color, size))).png().toBuffer()
    png = new Uint8Array(buf)
    remember(key, png)
  }

  return new Response(png as BodyInit, {
    status: 200,
    headers: {
      'Content-Type': 'image/png',
      'Content-Length': String(png.byteLength),
      'Cache-Control': 'public, max-age=31536000, immutable',
    },
  })
}
