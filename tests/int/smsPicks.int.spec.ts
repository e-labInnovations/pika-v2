// @vitest-environment node
import { getPayload, Payload } from 'payload'
import config from '@/payload.config'
import { describe, it, beforeAll, afterAll, beforeEach, expect, vi } from 'vitest'
import type { User } from '@/payload-types'
import {
  categoryPicks,
  isMultiPurpose,
  usualPerson,
  mostFrequentCategory,
  pickLabel,
  purposePicks,
  type PastUse,
} from '@/utilities/sms/picks'
import { acceptTitle, askableMerchant } from '@/utilities/sms/newMerchant'

// The cloud AI is mocked: by default it is unavailable, as with no API key.
const aiAnswer = { current: null as Record<string, unknown> | null }
const structuredAI = vi.fn(async (..._args: unknown[]) => {
  if (!aiAnswer.current) throw new Error('No API key configured for the selected AI provider')
  return { data: aiAnswer.current, model: 'mock', usage: { promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 }, latencyMs: 1 }
})
vi.mock('@/utilities/ai/service', async (orig) => ({
  ...(await orig<typeof import('@/utilities/ai/service')>()),
  processStructuredText: (...a: unknown[]) => structuredAI(...a),
}))

const { ingestSms } = await import('@/utilities/sms/ingest')
const { confirmCapturedSms } = await import('@/utilities/sms/confirm')

const use = (title: string, category: string | null, date: string, person: string | null = null): PastUse => ({
  txId: `${title}-${date}`,
  title,
  category,
  person,
  date,
})

describe('SMS picks (pure)', () => {
  // Newest first, as loadPayeeHistory returns them.
  const kuri = [
    use('Kuri', 'c-kuri', '2026-12-10'),
    use('Diesel for Home', 'c-fuel', '2026-12-05'),
    use('kuri ', 'c-kuri', '2026-11-10'),
    use('Lent to Ashar', 'c-lent', '2026-11-01'),
    use('Diesel for Home', 'c-fuel', '2026-10-20'),
    use('Home wifi', 'c-bills', '2026-10-01'),
  ]

  it('calls a person, or a payee with 3+ titles in 2+ categories, multi-purpose', () => {
    expect(isMultiPurpose([], true)).toBe(true)
    expect(isMultiPurpose(kuri, false)).toBe(true)
    // One hotel, many dishes: titles vary, the category doesn't.
    const hotel = [use('Lunch', 'food', '3'), use('Tea', 'food', '2'), use('Porotta', 'food', '1')]
    expect(isMultiPurpose(hotel, false)).toBe(false)
    expect(isMultiPurpose([use('Lunch', 'food', '2'), use('lunch', 'food', '1'), use('Cake', 'bakery', '0')], false)).toBe(false)
    // Not saved on a person, but usually paid with one picked.
    expect(isMultiPurpose([use('Lent to Ashar', 'lent', '2', 'p-ashar'), use('Fuel', 'fuel', '1')], false)).toBe(true)
    expect(isMultiPurpose([use('Lunch', 'food', '3'), use('Lunch', 'food', '2'), use('Lunch for Ashar', 'food', '1', 'p-ashar')], false)).toBe(false)
  })

  it('keeps the person a payee is usually paid for, when not saved on them', () => {
    const dad = [use('Home', 'home', '3', 'p-dad'), use('Fuel', 'fuel', '2'), use('Medicine', 'health', '1', 'p-dad')]
    expect(usualPerson(dad)).toBe('p-dad')
    expect(usualPerson([use('Lent', 'lent', '2', 'p-a'), use('Lent', 'lent', '1', 'p-b')])).toBe('p-a')
    expect(usualPerson([use('A', 'x', '3', 'p-a'), use('B', 'x', '2'), use('C', 'x', '1')])).toBeNull()
    expect(usualPerson([])).toBeNull()
  })

  it('picks purposes by frequency, the most recent breaking ties', () => {
    expect(purposePicks(kuri)).toEqual([
      { category: 'c-kuri', title: 'Kuri' },
      { category: 'c-fuel', title: 'Diesel for Home' },
      { category: 'c-lent', title: 'Lent to Ashar' },
    ])
    expect(purposePicks([use('No category', null, '1')])).toEqual([])
    // One chip per title.
    expect(purposePicks([use('Payment to Anshid', 'a', '3'), use('Payment to Anshid', 'b', '2'), use('Payment to Anshid', 'b', '1')])).toEqual([
      { category: 'b', title: 'Payment to Anshid' },
    ])
    expect(mostFrequentCategory(kuri)).toBe('c-kuri')
    expect(mostFrequentCategory([use('a', 'x', '2'), use('b', 'y', '1')])).toBe('x')
    expect(mostFrequentCategory([])).toBeNull()
  })

  it('ranks categories: suggested, then the payee\'s own, then similar titles', () => {
    const history = [use('a', 'b', '3'), use('a', 'c', '2'), use('a', 'c', '1')]
    const neighbours = [
      { categoryId: 'd', sim: 0.9 },
      { categoryId: 'e', sim: 0.5 },
      { categoryId: 'e', sim: 0.5 },
    ]
    const all = () => true
    expect(categoryPicks('a', history, neighbours, all)).toEqual([{ category: 'a' }, { category: 'c' }, { category: 'b' }])
    expect(categoryPicks(null, [], neighbours, all)).toEqual([{ category: 'e' }, { category: 'd' }])
    // Not allowed (another type, archived): skipped, even when suggested.
    expect(categoryPicks('a', history, neighbours, (id) => id !== 'a' && id !== 'c')).toEqual([
      { category: 'b' },
      { category: 'e' },
      { category: 'd' },
    ])
  })

  it('labels a chip with the title or category name, at most 24 characters', () => {
    expect(pickLabel({ category: 'x' }, 'Groceries')).toBe('Groceries')
    expect(pickLabel({ category: 'x', title: 'Kuri' }, 'Savings')).toBe('Kuri')
    const long = pickLabel({ category: 'x', title: 'Sports wear shopping (tshirt) - Smart Tirura' }, 'Clothing')
    expect(long).toBe('Sports wear shopping (t…')
    expect(long.length).toBe(24)
  })

  it('accepts an AI title only when it is still the merchant', () => {
    expect(acceptTitle('Nanma Supermarket', 'Nanma superm')).toBe('Nanma Supermarket')
    expect(acceptTitle('  MKM   Chicken ', 'MKM CHIKEN 2')).toBe('MKM Chicken')
    expect(acceptTitle('Groceries', 'Nanma superm')).toBeNull()
    expect(acceptTitle('', 'Nanma superm')).toBeNull()
    expect(acceptTitle(42, 'Nanma superm')).toBeNull()
    expect(acceptTitle('x'.repeat(60), 'x')).toBeNull()
    expect(askableMerchant('Nanma superm')).toBe(true)
    expect(askableMerchant('rony@okaxis')).toBe(false)
    expect(askableMerchant('A 1')).toBe(false)
    expect(askableMerchant(null)).toBe(false)
  })
})

const F = 'AD-FEDBNK-S'
const upi = (amt: string, to: string, ref: string, when: string) =>
  `Debited Rs ${amt} from a/c X6161 on ${when} via UPI to ${to}. Ref ${ref}.Bal Rs 1000.00. Not you?Call 18004251199 -Federal Bank`

describe('SMS suggestions with picks and a rich summary', () => {
  let payload: Payload
  let user: User
  let bank: string
  let cats: { id: string; name: string }[]
  const stamp = Date.now()
  let n = 0
  const ref = () => `63${String((stamp + ++n) % 1e10).padStart(10, '0')}`
  const ingest = async (amt: string, to: string, day: number, hour = 12) => {
    const dd = String(day).padStart(2, '0')
    const [r] = await ingestSms(payload, String(user.id), [
      {
        sender: F,
        body: upi(amt, to, ref(), `${dd}Nov26 ${String(hour).padStart(2, '0')}:10`),
        receivedAt: `2026-11-${dd}T${String(hour - 5).padStart(2, '0')}:40:30Z`,
      },
    ])
    return r
  }

  beforeAll(async () => {
    payload = await getPayload({ config: await config })
    user = (await payload.create({
      collection: 'users',
      data: { email: `picks-${stamp}@example.com`, password: 'x-Test-12345', name: 'Picks' } as any,
    })) as User
    await payload.update({
      collection: 'user-settings',
      where: { user: { equals: user.id } },
      data: { timezone: 'Asia/Calcutta', currency: 'INR', smsAutoConfirm: true, smsAutoConfirmMaxAmount: 5000 } as any,
    })
    bank = String(
      (await payload.create({ collection: 'accounts', user, overrideAccess: false, data: { name: 'Picks Bank', smsIdentifiers: 'X6161' } as any })).id,
    )
    const found = await payload.find({
      collection: 'categories',
      where: { and: [{ type: { equals: 'expense' } }, { parent: { exists: true } }, { isActive: { equals: true } }] },
      limit: 3,
      depth: 0,
    })
    cats = found.docs.map((c) => ({ id: String(c.id), name: c.name }))
    expect(cats.length).toBe(3)
  })

  beforeEach(() => {
    structuredAI.mockClear()
    aiAnswer.current = null
  })

  afterAll(async () => {
    const where = { user: { equals: user.id } }
    await payload.delete({ collection: 'captured-sms', where })
    await payload.delete({ collection: 'transactions', where, trash: true } as any)
    await payload.delete({ collection: 'accounts', where })
    await payload.delete({ collection: 'people', where })
    await payload.delete({ collection: 'tags', where })
    await payload.delete({ collection: 'media', where })
    await payload.delete({ collection: 'user-settings', where })
    await payload.delete({ collection: 'users', id: user.id })
  })

  it('asks the AI about a new merchant and keeps its category and cleaned title', async () => {
    aiAnswer.current = { categoryId: cats[1].id, title: 'Nanma Supermarket' }
    const r = await ingest('153.00', 'Nanma superm', 1)
    expect(structuredAI).toHaveBeenCalledTimes(1)
    const [, , params, opts] = structuredAI.mock.calls[0] as [unknown, unknown, { userPrompt: string }, { timeoutMs: number }]
    expect(params.userPrompt).toContain('Nanma superm')
    expect(params.userPrompt).toContain(cats[1].id)
    expect(opts.timeoutMs).toBeLessThanOrEqual(8000)
    const sms = await payload.findByID({ collection: 'captured-sms', id: r.id!, depth: 0 })
    expect(sms.suggestion).toMatchObject({ title: 'Nanma Supermarket', category: cats[1].id, from: 'ai' })
    expect(r.summary).toMatchObject({
      title: 'Nanma Supermarket',
      category: { id: cats[1].id, name: cats[1].name },
      picksKind: 'category',
      complete: true,
    })
    expect(r.summary!.picks[0]).toMatchObject({ label: cats[1].name, category: { id: cats[1].id } })
  })

  it('ignores an AI category outside the list and a title that is not the merchant', async () => {
    aiAnswer.current = { categoryId: 'not-a-category', title: 'Groceries' }
    const r = await ingest('60.00', 'DAMODARAN', 2)
    const sms = await payload.findByID({ collection: 'captured-sms', id: r.id!, depth: 0 })
    expect((sms.suggestion as any).title).toBe('Damodaran')
    expect((sms.suggestion as any).from).not.toBe('ai')
  })

  it('falls back without the AI (no key) and never asks about a bare UPI ID', async () => {
    const r = await ingest('99.00', 'QWXZ TRDRS', 3)
    expect(structuredAI).toHaveBeenCalledTimes(1)
    const sms = await payload.findByID({ collection: 'captured-sms', id: r.id!, depth: 0 })
    expect((sms.suggestion as any).title).toBe('Qwxz Trdrs')
    expect(['model', 'default']).toContain((sms.suggestion as any).from)

    structuredAI.mockClear()
    await ingest('10.00', 'someone@okaxis', 3, 13)
    expect(structuredAI).not.toHaveBeenCalled()
  })

  it('gives a person a neutral title, their past purposes as picks, and never auto-adds', async () => {
    // 1x1 transparent PNG
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64')
    const avatar = await payload.create({
      collection: 'media',
      data: { type: 'avatar', entityType: 'person' } as any,
      file: { data: png, mimetype: 'image/png', name: `rony-${stamp}.png`, size: png.length },
      user,
      overrideAccess: false,
    })
    const rony = await payload.create({
      collection: 'people',
      user,
      overrideAccess: false,
      data: { name: 'Rony Kurian', upiIds: 'RONY KURIAN', avatar: avatar.id } as any,
    })
    // History: Kuri twice, Diesel once, Lent once; the last one was "Lent".
    const past: [string, string][] = [
      ['Kuri', cats[0].id],
      ['Diesel for Home', cats[1].id],
      ['Kuri', cats[0].id],
      ['Lent to Rony', cats[2].id],
    ]
    for (const [i, [title, category]] of past.entries()) {
      const r = await ingest('500.00', 'RONY KURIAN', 4 + i)
      expect(r.status).toBe('pending')
      await confirmCapturedSms(payload, user, r.id!, { title, category, person: String(rony.id) })
    }

    const r = await ingest('500.00', 'RONY KURIAN', 10)
    expect(r.status).toBe('pending')
    expect(structuredAI).not.toHaveBeenCalled()
    expect(r.summary).toMatchObject({
      title: 'Payment - Rony Kurian',
      complete: false,
      picksKind: 'purpose',
      person: { id: rony.id, name: 'Rony Kurian' },
      category: { id: cats[0].id },
    })
    // Stable URL (no expiring token): the phone caches it and sends its JWT.
    expect(r.summary!.person!.avatarUrl).toMatch(new RegExp(`^https?://[^/]+/api/media/file/rony-${stamp}(-\\d+)?\\.png$`))
    expect(r.summary!.picks.map((p) => [p.label, p.title, p.category.id])).toEqual([
      ['Kuri', 'Kuri', cats[0].id],
      ['Lent to Rony', 'Lent to Rony', cats[2].id],
      ['Diesel for Home', 'Diesel for Home', cats[1].id],
    ])

    // A pick tap confirms with its category and title.
    const pick = r.summary!.picks[2]
    const { transaction } = await confirmCapturedSms(payload, user, r.id!, { category: pick.category.id, title: pick.title })
    const tx = await payload.findByID({ collection: 'transactions', id: transaction, depth: 0 })
    expect(tx).toMatchObject({ title: 'Diesel for Home', category: cats[1].id, person: rony.id })
  })

  it('treats a shop used for many things as multi-purpose', async () => {
    const past: [string, string][] = [
      ['Dress', cats[0].id],
      ['Shoes', cats[0].id],
      ['Snacks', cats[1].id],
    ]
    for (const [i, [title, category]] of past.entries()) {
      const r = await ingest('300.00', 'SMART TIRURA', 11 + i)
      await confirmCapturedSms(payload, user, r.id!, { title, category })
    }
    const r = await ingest('300.00', 'SMART TIRURA', 15)
    expect(r.summary).toMatchObject({ title: 'Payment - Smart Tirura', picksKind: 'purpose', complete: false })
    expect(r.summary!.picks).toHaveLength(3)
  })

  it('offers category picks, the learned one first, and fills the whole card', async () => {
    const tag = await payload.create({ collection: 'tags', user, overrideAccess: false, data: { name: 'office', color: '#ffffff', bgColor: '#ff0000' } as any })
    const first = await ingest('45.00', 'KITCHEN HUB', 16, 9)
    await confirmCapturedSms(payload, user, first.id!, { title: 'Breakfast - Kitchen Hub', category: cats[2].id, tags: [String(tag.id)] } as any)

    const r = await ingest('66.00', 'KITCHEN HUB', 17, 9)
    expect(r.status).toBe('pending')
    const s = r.summary!
    expect(s).toMatchObject({
      amount: '66.00',
      type: 'expense',
      title: 'Breakfast - Kitchen Hub',
      complete: true,
      currency: 'INR',
      date: '2026-11-17T03:40:00.000Z',
      account: { id: bank, name: 'Picks Bank' },
      toAccount: null,
      person: null,
      split: null,
      possibleDuplicate: null,
      source: 'sms',
      picksKind: 'category',
      tags: [{ id: tag.id, name: 'office', color: '#ffffff', bgColor: '#ff0000' }],
    })
    expect(s.category).toMatchObject({ id: cats[2].id, name: cats[2].name })
    expect(typeof s.category!.icon).toBe('string')
    expect(s.picks[0]).toEqual({
      label: cats[2].name,
      category: { id: cats[2].id, name: cats[2].name, icon: s.category!.icon, color: s.category!.color, bgColor: s.category!.bgColor },
    })
    expect(s.picks.length).toBeLessThanOrEqual(3)
    expect(new Set(s.picks.map((p) => p.category.id)).size).toBe(s.picks.length)
  })

  it('describes the auto-added transaction too', async () => {
    for (const day of [18, 19, 20]) {
      const r = await ingest('20.00', 'TEA STALL PX', day, 16)
      await confirmCapturedSms(payload, user, r.id!, { title: 'Tea', category: cats[1].id })
    }
    const r = await ingest('20.00', 'TEA STALL PX', 21, 16)
    expect(r.status).toBe('auto')
    expect(r.summary).toMatchObject({ title: 'Tea', category: { id: cats[1].id }, account: { name: 'Picks Bank' }, picksKind: 'category' })
  })
})
