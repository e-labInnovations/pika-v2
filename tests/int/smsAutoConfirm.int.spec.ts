import { getPayload, Payload } from 'payload'
import config from '@/payload.config'
import { describe, it, beforeAll, afterAll, expect } from 'vitest'
import type { User } from '@/payload-types'
import { ingestSms, type SmsSuggestion } from '@/utilities/sms/ingest'
import { confirmCapturedSms } from '@/utilities/sms/confirm'
import { isTrusted } from '@/utilities/sms/autoConfirm'

const F = 'AD-FEDBNK-S'
const upi = (amt: string, to: string, ref: string, when: string) =>
  `Debited Rs ${amt} from a/c X5432 on ${when} via UPI to ${to}. Ref ${ref}.Bal Rs 1000.00. Not you?Call 18004251199 -Federal Bank`

describe('SMS auto-confirm trust rule', () => {
  let payload: Payload
  let user: User
  let bank: string
  let catA: string
  let catB: string
  let person: string
  const stamp = Date.now()
  let seq = 0

  beforeAll(async () => {
    payload = await getPayload({ config: await config })
    user = (await payload.create({
      collection: 'users',
      data: { email: `sms-trust-${stamp}@example.com`, password: 'x-Test-12345', name: 'Trust' } as any,
    })) as User
    await payload.update({
      collection: 'user-settings',
      where: { user: { equals: user.id } },
      data: { timezone: 'Asia/Calcutta', smsAutoConfirm: true, smsAutoConfirmMaxAmount: 500 } as any,
    })
    bank = String((await payload.create({ collection: 'accounts', user, overrideAccess: false, data: { name: 'Trust Bank', smsIdentifiers: 'X5432' } as any })).id)
    const cats = await payload.find({ collection: 'categories', where: { and: [{ type: { equals: 'expense' } }, { parent: { exists: true } }] }, limit: 2 })
    catA = String(cats.docs[0].id)
    catB = String(cats.docs[1].id)
    person = String((await payload.create({ collection: 'people', user, overrideAccess: false, data: { name: 'Trust Friend' } as any })).id)
  })

  afterAll(async () => {
    if (!user) return
    const where = { user: { equals: user.id } }
    await payload.delete({ collection: 'captured-sms', where })
    await payload.delete({ collection: 'transactions', where, trash: true } as any)
    await payload.delete({ collection: 'accounts', where })
    await payload.delete({ collection: 'people', where })
    await payload.delete({ collection: 'user-settings', where })
    await payload.delete({ collection: 'users', id: user.id })
  })

  /** A confirmed SMS for `key`, as the confirm flow leaves it. */
  const confirmed = async (key: string, tx: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
    seq++
    const t = await payload.create({
      collection: 'transactions',
      user,
      overrideAccess: false,
      data: { title: 'x', amount: '20', date: `2026-10-0${seq % 9 + 1}T10:00:00Z`, type: 'expense', category: catA, account: bank, ...tx } as any,
    })
    await payload.create({
      collection: 'captured-sms',
      data: {
        user: user.id, sender: F, body: `${key} ${stamp} ${seq}`, hash: `trust-${stamp}-${seq}`,
        receivedAt: new Date(Date.UTC(2026, 9, 1, 0, seq)).toISOString(),
        status: 'confirmed', merchantKey: key, transaction: t.id, ...extra,
      } as any,
    })
  }
  const sug = (over: Partial<SmsSuggestion> = {}): SmsSuggestion => ({
    title: 'Anything', type: 'expense', category: catA, tags: [], person: null, toAccount: null, from: 'sms', ...over,
  })

  it('trusts three confirms into one category even when the titles differ', async () => {
    const key = `HOTEL ${stamp}`
    for (const title of ['Idli', 'Dosa', 'Puttu']) await confirmed(key, { title })
    expect(await isTrusted(payload, String(user.id), key, sug())).toBe(true)
    expect(await isTrusted(payload, String(user.id), key, sug({ category: catB }))).toBe(false)
    // A suggestion naming a person, or a split, is never trusted.
    expect(await isTrusted(payload, String(user.id), key, sug({ person }))).toBe(false)
    expect(await isTrusted(payload, String(user.id), key, sug({ parts: [{ title: 'a', amount: '1', category: catA } as any] }))).toBe(false)
  })

  it('needs three, all in the same category', async () => {
    const key = `SHOP ${stamp}`
    await confirmed(key, { category: catB })
    await confirmed(key, {})
    expect(await isTrusted(payload, String(user.id), key, sug())).toBe(false)
    await confirmed(key, {})
    expect(await isTrusted(payload, String(user.id), key, sug())).toBe(false) // catB is in the last three
    await confirmed(key, {})
    expect(await isTrusted(payload, String(user.id), key, sug())).toBe(true)
  })

  it('a person, a split or an undone auto-confirm in the streak breaks it', async () => {
    const withPerson = `PAYEE ${stamp}`
    for (let i = 0; i < 3; i++) await confirmed(withPerson, i === 1 ? { person } : {})
    expect(await isTrusted(payload, String(user.id), withPerson, sug())).toBe(false)

    const split = `SPLIT ${stamp}`
    for (let i = 0; i < 3; i++) await confirmed(split, i === 2 ? { shares: [{ person, amount: '10' }] } : {})
    expect(await isTrusted(payload, String(user.id), split, sug())).toBe(false)

    const undone = `UNDONE ${stamp}`
    for (let i = 0; i < 2; i++) await confirmed(undone, {})
    seq++
    await payload.create({
      collection: 'captured-sms',
      data: {
        user: user.id, sender: F, body: `undone ${stamp}`, hash: `trust-${stamp}-${seq}`,
        receivedAt: new Date(Date.UTC(2026, 9, 1, 0, seq)).toISOString(),
        status: 'pending', merchantKey: undone, autoUndone: true,
      } as any,
    })
    expect(await isTrusted(payload, String(user.id), undone, sug())).toBe(false)
  })

  it('end to end: the 4th SMS is added on arrival with the suggested title', async () => {
    const to = `CAFE ${stamp % 1e5}`
    const sms = (n: number) => ({ sender: F, body: upi('30.00', to, `62720000${stamp % 1e4}${n}`, `0${n}Nov26 16:00`), receivedAt: `2026-11-0${n}T10:30:30Z` })
    for (const [n, title] of [[1, 'Cold coffee'], [2, 'Sandwich'], [3, 'Juice']] as const) {
      const [r] = await ingestSms(payload, String(user.id), [sms(n)])
      expect(r.status).toBe('pending')
      await confirmCapturedSms(payload, user, r.id!, { title, category: catA })
    }
    const [r4] = await ingestSms(payload, String(user.id), [sms(4)])
    expect(r4.status).toBe('auto')
    const tx = await payload.findByID({ collection: 'transactions', id: r4.transaction!, depth: 0 })
    expect(tx).toMatchObject({ title: 'Juice', category: catA, source: 'sms' })
  })
})
