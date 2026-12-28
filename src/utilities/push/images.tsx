import { readFileSync } from 'node:fs'
import path from 'node:path'
import { ImageResponse } from 'next/og'
import type { ReactElement, ReactNode } from 'react'
import type { BalanceContent, BillsContent, DigestContent, WeeklyContent } from './content'

/**
 * Notification pictures (BigPictureStyle), drawn with next/og (satori + resvg).
 * 1024×512, the app's dark theme. Inter (public/fonts/push, OFL) is bundled: its
 * Latin and Latin Extended files cover the rupee sign. Any glyph outside them would
 * make satori fetch a font from Google at render time, so other scripts are dropped.
 */

export const WIDTH = 1024
export const HEIGHT = 512

const C = {
  bg: '#0d1424',
  card: '#16203a',
  text: '#f1f5f9',
  muted: '#94a3b8',
  red: '#f87171',
  green: '#4ade80',
  amber: '#fbbf24',
  bar: '#60a5fa',
}

/** Only what the bundled fonts draw (see above); anything else dropped. */
const latin = (s: string) =>
  s
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[^\x20-\x7E\u00A0-\u024F\u20B9]/g, '').replace(/\s+/g, ' ').trim()

type Font = { name: string; data: Buffer; weight: 400 | 700; style: 'normal' }
let fonts: Font[] | null = null
/** Read once; `<cwd>/public` ships with the standalone build (like lucide.svg). */
function loadFonts(): Font[] {
  if (fonts) return fonts
  const dir = path.join(process.cwd(), 'public', 'fonts', 'push')
  const f = (name: string, file: string, weight: 400 | 700): Font => ({ name, data: readFileSync(path.join(dir, file)), weight, style: 'normal' })
  fonts = [
    // Separate family names: satori falls back by family, not between same-name files.
    f('Inter', 'inter-latin-400.ttf', 400),
    f('Inter', 'inter-latin-700.ttf', 700),
    f('InterExt', 'inter-latin-ext-400.ttf', 400),
    f('InterExt', 'inter-latin-ext-700.ttf', 700),
  ]
  return fonts
}

const clip = (s: string, n: number) => {
  const t = latin(s)
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}...` : t
}

const CODE: Record<string, string> = { INR: '₹', USD: '$', EUR: 'EUR ', GBP: 'GBP ' }

export function imgMoney(amount: number | string, currency: string): string {
  const n = typeof amount === 'number' ? amount : parseFloat(amount) || 0
  const frac = Math.round(Math.abs(n) * 100) % 100 ? 2 : 0
  const s = Math.abs(n).toLocaleString('en-IN', { minimumFractionDigits: frac, maximumFractionDigits: frac })
  return `${n < 0 ? '-' : ''}${CODE[currency] ?? `${currency} `}${s}`
}

function Frame({ label, title, accent, children }: { label: string; title: string; accent: string; children: ReactNode }) {
  return (
    <div style={{ width: WIDTH, height: HEIGHT, display: 'flex', flexDirection: 'column', fontFamily: 'Inter, InterExt', background: C.bg, color: C.text, padding: '40px 56px' }}>
      <div style={{ display: 'flex', alignItems: 'center', fontSize: 24, color: C.muted, letterSpacing: 2 }}>
        <div style={{ width: 14, height: 14, borderRadius: 7, background: accent, marginRight: 14 }} />
        {`PIKA · ${clip(label, 40).toUpperCase()}`}
      </div>
      <div style={{ display: 'flex', fontSize: 52, fontWeight: 700, lineHeight: 1.25, marginTop: 10, marginBottom: 18 }}>{clip(title, 34)}</div>
      <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1 }}>{children}</div>
    </div>
  )
}

function Row({ left, right, color }: { left: string; right: string; color?: string }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 32, padding: '10px 0', borderBottom: `1px solid ${C.card}` }}>
      <div style={{ display: 'flex', maxWidth: 640, whiteSpace: 'nowrap', overflow: 'hidden' }}>{clip(left, 30)}</div>
      <div style={{ display: 'flex', flexShrink: 0, whiteSpace: 'nowrap', color: color ?? C.text }}>{right}</div>
    </div>
  )
}

/** A colour from the data (a category's) only when it is plain hex; satori is not fed anything else. */
const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i
export const safeColor = (c: unknown, fallback: string): string => (typeof c === 'string' && HEX.test(c.trim()) ? c.trim() : fallback)

/**
 * Draws the picture completely before answering. ImageResponse renders lazily in
 * its body stream, so a render error would otherwise surface as a truncated 200;
 * here it rejects, and the endpoint answers 500.
 */
async function png(node: ReactNode): Promise<Response> {
  const img = new ImageResponse(node as ReactElement, { width: WIDTH, height: HEIGHT, fonts: loadFonts() })
  const bytes = await new Response(img.body).arrayBuffer()
  return new Response(bytes, {
    status: 200,
    headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, max-age=300' },
  })
}

export function digestImage(d: DigestContent): Promise<Response> {
  const more = d.pending - d.items.length
  return png(
    <Frame label="To review" title={`${d.pending} SMS · ${imgMoney(d.total, d.currency)}`} accent={C.amber}>
      {d.items.map((i) => (
        <Row
          key={i.id}
          left={i.title}
          right={`${i.type === 'income' ? '+' : ''}${imgMoney(i.amount, d.currency)}`}
          color={i.type === 'income' ? C.green : C.text}
        />
      ))}
      {more > 0 ? <div style={{ display: 'flex', fontSize: 26, color: C.muted, marginTop: 10 }}>{`+${more} more`}</div> : null}
    </Frame>,
  )
}

export function billsImage(b: BillsContent, currency: string): Promise<Response> {
  const shown = b.items.slice(0, 5)
  return png(
    <Frame label={`Due ${b.label}`} title={`${b.items.length} due · ${imgMoney(b.total, currency)}`} accent={C.red}>
      {shown.map((i) => (
        <Row key={i.id} left={i.title} right={i.amount ? imgMoney(i.amount, currency) : '-'} />
      ))}
      {b.items.length > shown.length ? (
        <div style={{ display: 'flex', fontSize: 26, color: C.muted, marginTop: 10 }}>{`+${b.items.length - shown.length} more`}</div>
      ) : null}
    </Frame>,
  )
}

function Stat({ label, value, color }: { label: string; value: string; color?: string }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', background: C.card, borderRadius: 20, padding: '24px 28px', width: 290 }}>
      <div style={{ display: 'flex', fontSize: 26, color: C.muted }}>{label}</div>
      <div style={{ display: 'flex', fontSize: 34, fontWeight: 700, marginTop: 8, whiteSpace: 'nowrap', color: color ?? C.text }}>{value}</div>
    </div>
  )
}

export function balanceImage(c: BalanceContent, currency: string): Promise<Response> {
  const diff = c.difference
  return png(
    <Frame label="Balance check" title={c.account.name} accent={c.matched ? C.green : C.red}>
      <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 10 }}>
        <Stat label="Bank says" value={imgMoney(c.bankBalance, currency)} />
        <Stat label="Pika says" value={imgMoney(c.pikaBalance, currency)} />
        <Stat
          label="Difference"
          value={`${diff > 0 ? '+' : ''}${imgMoney(diff, currency)}`}
          color={c.matched ? C.green : C.red}
        />
      </div>
      <div style={{ display: 'flex', fontSize: 28, color: C.muted, marginTop: 36 }}>
        {c.matched
          ? 'Pika agrees with the bank again.'
          : diff > 0
            ? 'An income is missing in Pika, or an expense is extra.'
            : 'An expense is missing in Pika, or an income is extra.'}
      </div>
    </Frame>,
  )
}

export function weeklyImage(w: WeeklyContent, currency: string): Promise<Response> {
  const max = Math.max(1, ...w.categories.map((c) => c.amount))
  const change = w.previousTotal > 0 ? Math.round(((w.total - w.previousTotal) / w.previousTotal) * 100) : null
  return png(
    <Frame label={w.label} title={`${imgMoney(w.total, currency)} spent`} accent={C.bar}>
      {change !== null ? (
        <div style={{ display: 'flex', fontSize: 26, color: change > 0 ? C.red : C.green, marginTop: -8, marginBottom: 14 }}>
          {`${change > 0 ? '+' : ''}${change}% vs last week (${imgMoney(w.previousTotal, currency)})`}
        </div>
      ) : null}
      {w.categories.slice(0, 6).map((c) => (
        <div key={c.name} style={{ display: 'flex', alignItems: 'center', fontSize: 26, marginTop: 10 }}>
          <div style={{ display: 'flex', width: 240, flexShrink: 0, whiteSpace: 'nowrap', overflow: 'hidden' }}>{clip(c.name, 15)}</div>
          <div style={{ display: 'flex', flexGrow: 1, flexBasis: 0, height: 26, background: C.card, borderRadius: 13 }}>
            <div style={{ display: 'flex', width: `${Math.max(2, (c.amount / max) * 100)}%`, height: 26, borderRadius: 13, background: safeColor(c.color, C.bar) }} />
          </div>
          <div style={{ display: 'flex', width: 200, flexShrink: 0, justifyContent: 'flex-end', whiteSpace: 'nowrap' }}>{imgMoney(c.amount, currency)}</div>
        </div>
      ))}
    </Frame>,
  )
}

/** Shown for a valid link whose data is gone (e.g. the account was deleted). */
export function emptyImage(text: string): Promise<Response> {
  return png(
    <Frame label="Pika" title={text} accent={C.muted}>
      <div style={{ display: 'flex' }} />
    </Frame>,
  )
}
