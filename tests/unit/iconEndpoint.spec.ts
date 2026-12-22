// @vitest-environment node
import { describe, it, expect } from 'vitest'
import sharp from 'sharp'
import { iconPngHandler } from '@/endpoints/icons'

const get = (file: string, query = '') =>
  iconPngHandler({ routeParams: { file }, url: `http://localhost/api/icons/${file}${query}` } as any) as Promise<Response>

describe('GET /api/icons/:name.png', () => {
  it('renders a lucide icon as a transparent PNG in the given colour and size', async () => {
    const res = await get('shopping-cart.png', '?color=ef4444&size=48')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/png')
    expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')

    const png = Buffer.from(await res.arrayBuffer())
    const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true })
    expect([info.width, info.height, info.channels]).toEqual([48, 48, 4])
    // Corner transparent; every visible pixel is the stroke colour
    expect(data[3]).toBe(0)
    let opaque = 0
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] === 255) {
        opaque++
        expect([data[i], data[i + 1], data[i + 2]]).toEqual([0xef, 0x44, 0x44])
      }
    }
    expect(opaque).toBeGreaterThan(20)
  })

  it('defaults to 64px and accepts a 3-digit colour', async () => {
    const res = await get('house.png', '?color=fff')
    expect(res.status).toBe(200)
    const meta = await sharp(Buffer.from(await res.arrayBuffer())).metadata()
    expect([meta.width, meta.height]).toEqual([64, 64])
  })

  it('serves the same bytes from its cache', async () => {
    const a = Buffer.from(await (await get('wallet.png', '?color=10b981&size=32')).arrayBuffer())
    const b = Buffer.from(await (await get('wallet.png', '?color=10b981&size=32')).arrayBuffer())
    expect(a.equals(b)).toBe(true)
  })

  it('404s unknown names, non-png files and anything that is not a plain icon name', async () => {
    for (const file of ['not-an-icon.png', 'house.svg', 'house', '..%2F..%2Fpackage.json.png', '../x.png', 'constructor.png', '__proto__.png', '.png']) {
      expect((await get(file)).status, file).toBe(404)
    }
  })

  it('400s a bad colour or size', async () => {
    for (const q of ['?color=red', '?color=12345', '?color=%3Cscript%3E', '?size=12', '?size=129', '?size=64.5', '?size=abc']) {
      expect((await get('house.png', q)).status, q).toBe(400)
    }
  })
})
