import type { PushMessage } from './send'
import { signedImageUrl } from './sign'
import {
  isoWeek,
  money,
  type BalanceContent,
  type BillsContent,
  type DateKey,
  type DigestContent,
  type WeeklyContent,
} from './content'

/**
 * The FCM message for each scheduled kind. Text carries the full details (the
 * picture is a bonus); `tag` lets a newer one replace the old on the phone.
 */

const sign = (n: number) => (n > 0 ? '+' : n < 0 ? '-' : '')

export function digestMessage(userId: string, date: DateKey, d: DigestContent): PushMessage {
  const lines = d.items.map((i) => `${i.title} ${i.type === 'income' ? '+' : ''}${money(i.amount, d.currency)}`)
  const more = d.pending > d.items.length ? `\n+${d.pending - d.items.length} more` : ''
  const ready = d.complete > 0 ? `${d.complete} ready to add with one tap. ` : ''
  return {
    kind: 'digest',
    title: `${d.pending} bank SMS to review${parseFloat(d.total) ? ` · ${money(d.total, d.currency)}` : ''}`,
    body: `${ready}${lines.join('\n')}${more}`.trim(),
    tag: `digest-${date}`,
    url: '/sms',
    image: signedImageUrl('digest', userId, date),
    extra: {
      pending: String(d.pending),
      complete: String(d.complete),
      total: d.total,
      currency: d.currency,
      // The same object GET /api/sms/digest returns, for the native digest (with Add all).
      digest: JSON.stringify(d),
    },
  }
}

export function billsMessage(userId: string, b: BillsContent, currency: string): PushMessage {
  const n = b.items.length
  const lines = b.items.map((i) => (i.amount ? `${i.title} ${money(i.amount, currency)}` : i.title))
  return {
    kind: 'bills',
    title: n === 1 ? `Due tomorrow: ${b.items[0].title}` : `${n} bills due tomorrow${parseFloat(b.total) ? ` · ${money(b.total, currency)}` : ''}`,
    body: lines.join('\n'),
    tag: `bills-${b.date}`,
    url: '/',
    image: signedImageUrl('bills', userId, b.date),
  }
}

export function balanceMessage(userId: string, c: BalanceContent, currency: string): PushMessage {
  const diff = c.difference
  const hint =
    diff > 0
      ? `Pika is ${money(diff, currency)} short: an income is missing or an expense is extra.`
      : `Pika is ${money(-diff, currency)} over: an expense is missing or an income is extra.`
  return {
    kind: 'balance',
    title: `${c.account.name}: balance off by ${sign(diff)}${money(Math.abs(diff), currency)}`,
    body: `Bank ${money(c.bankBalance, currency)} · Pika ${money(c.pikaBalance, currency)}. ${hint}`,
    tag: `balance-${c.account.id}`,
    url: '/settings/accounts',
    image: signedImageUrl('balance', userId, c.account.id),
  }
}

export function weeklyMessage(userId: string, w: WeeklyContent, currency: string): PushMessage {
  const change = w.previousTotal > 0 ? Math.round(((w.total - w.previousTotal) / w.previousTotal) * 100) : null
  const vs =
    change === null ? '' : change === 0 ? ' · same as last week' : ` · ${Math.abs(change)}% ${change > 0 ? 'more' : 'less'} than last week`
  const lines = w.categories.map((c) => `${c.name} ${money(c.amount, currency)}`)
  return {
    kind: 'weekly',
    title: `This week: ${money(w.total, currency)} spent${vs}`,
    body: [`${w.label} · ${w.count} expense${w.count === 1 ? '' : 's'}`, ...lines].join('\n'),
    tag: `weekly-${isoWeek(w.end)}`,
    url: '/analytics/categories',
    image: signedImageUrl('weekly', userId, w.end),
  }
}
