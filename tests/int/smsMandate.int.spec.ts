import { getPayload, Payload } from 'payload'
import config from '@/payload.config'
import { ingestSms } from '@/utilities/sms/ingest'
import { describe, it, beforeAll, afterAll, expect } from 'vitest'
import type { User } from '@/payload-types'
import { parseMandateSetup, parseSms } from '@/utilities/sms/parse'
import { firstDue, mandateTitle, reminderFromMandate } from '@/utilities/sms/mandate'

const F = 'AD-FEDBNK-S'
const SETUP = 'Dear Customer, You have successfully created a mandate on LinkedIn for a maximum amount of Rs 1058.26 - Federal Bank'

describe('parseMandateSetup', () => {
  it('reads merchant and max amount from the setup SMS, which parseSms ignores', () => {
    expect(parseSms(F, SETUP)).toBeNull()
    expect(parseMandateSetup(F, SETUP)).toEqual({
      provider: 'federal', merchant: 'LinkedIn', maxAmount: '1058.26', startDate: null, frequency: null,
    })
  })

  it('reads a start date and frequency when given', () => {
    expect(
      parseMandateSetup(F, 'You have successfully created a UPI AutoPay mandate for NETFLIX for maximum amount of INR 649.00, monthly, starting from 05-01-2027. -Federal Bank'),
    ).toEqual({ provider: 'federal', merchant: 'NETFLIX', maxAmount: '649.00', startDate: '2027-01-05T06:30:00.000Z', frequency: 'monthly' })
  })

  it('ignores other senders and other messages', () => {
    expect(parseMandateSetup('AT-AIRTEL', SETUP)).toBeNull()
    expect(parseMandateSetup(F, 'Your mandate with ref no- abc@okaxis registered against LinkedIn for Rs 2.00 successfully executed on 23-07-2026 19:21:18.')).toBeNull()
  })

  it('firstDue: a past start rolls forward a period at a time, a future one is kept', () => {
    const now = new Date('2026-12-22T00:00:00Z')
    expect(firstDue('2026-12-10T06:30:00.000Z', 'monthly', now)).toBe('2027-01-10T06:30:00.000Z')
    expect(firstDue('2027-01-05T06:30:00.000Z', 'monthly', now)).toBe('2027-01-05T06:30:00.000Z')
    expect(firstDue('2026-12-20T06:30:00.000Z', 'weekly', now)).toBe('2026-12-27T06:30:00.000Z')
    expect(firstDue('2025-12-30T06:30:00.000Z', 'yearly', now)).toBe('2026-12-30T06:30:00.000Z')
  })
})

describe('reminderFromMandate', () => {
  let payload: Payload
  let user: User
  let bank: string
  let subs: string
  const stamp = Date.now()

  beforeAll(async () => {
    payload = await getPayload({ config: await config })
    user = (await payload.create({
      collection: 'users',
      data: { email: `sms-mandate-${stamp}@example.com`, password: 'x-Test-12345', name: 'Mandate' } as any,
    })) as User
    bank = String((await payload.create({ collection: 'accounts', user, overrideAccess: false, data: { name: 'Mandate Bank' } as any })).id)
    subs = String((await payload.find({ collection: 'categories', where: { and: [{ type: { equals: 'expense' } }, { parent: { exists: true } }] }, limit: 1 })).docs[0].id)
    await payload.create({
      collection: 'transactions', user, overrideAccess: false,
      data: { title: 'LinkedIn Premium', amount: '1058.26', type: 'expense', category: subs, account: bank, date: '2026-11-23T05:00:00Z' } as any,
    })
  })

  afterAll(async () => {
    if (!user) return
    const where = { user: { equals: user.id } }
    await payload.delete({ collection: 'reminders', where })
    await payload.delete({ collection: 'transactions', where, trash: true } as any)
    await payload.delete({ collection: 'accounts', where })
    await payload.delete({ collection: 'user-settings', where })
    await payload.delete({ collection: 'users', id: user.id })
  })

  it('creates one monthly reminder per merchant, from past spending', async () => {
    const setup = parseMandateSetup(F, SETUP)!
    const at = '2026-12-21T10:00:00Z'
    const first = await reminderFromMandate(payload, String(user.id), setup, undefined, at)
    expect(first).toMatchObject({ created: true })
    const r = await payload.findByID({ collection: 'reminders', id: first!.id, depth: 0 })
    expect(r).toMatchObject({
      user: user.id, title: mandateTitle('LinkedIn'), amount: '1058.26', type: 'expense',
      isRecurring: true, recurrencePeriod: 1, recurrenceType: 'monthly', category: subs, account: bank,
    })
    expect(Date.parse(r.nextDueDate!)).toBeGreaterThan(Date.parse(at))

    // The same SMS again (or a second delivery) adds nothing.
    expect(await reminderFromMandate(payload, String(user.id), setup, undefined, at)).toEqual({ id: first!.id, created: false })
    // An executed debit for the same merchant reuses it, whatever the amount.
    const executed = parseSms(F, 'Dear Customer, Your mandate with ref no- abc@okaxis registered against LinkedIn for Rs 999.00 successfully executed on 23-12-2026 19:21:18. TXN Ref No -110200000099- Federal Bank')!
    expect(await reminderFromMandate(payload, String(user.id), executed)).toEqual({ id: first!.id, created: false })
    // The setup SMS again after the user edited the amount, or with a new max amount, adds nothing.
    await payload.update({ collection: 'reminders', id: first!.id, user, overrideAccess: false, data: { amount: '999' } })
    expect(await reminderFromMandate(payload, String(user.id), setup, undefined, at)).toEqual({ id: first!.id, created: false })
    expect(await reminderFromMandate(payload, String(user.id), { ...setup, maxAmount: '1200.00' }, undefined, at)).toEqual({ id: first!.id, created: false })
    const all = await payload.find({ collection: 'reminders', where: { user: { equals: user.id } } })
    expect(all.totalDocs).toBe(1)
  })

  it('skips the ₹1–₹2 verification debit and anything that is not a mandate', async () => {
    const check = parseSms(F, 'Dear Customer, Your mandate with ref no- abc@okaxis registered against Spotify for Rs 2.00 successfully executed on 23-07-2026 19:21:18. TXN Ref No -110200000098- Federal Bank')!
    expect(check.kind).toBe('mandate')
    expect(await reminderFromMandate(payload, String(user.id), check)).toBeNull()
    const upi = parseSms(F, 'Debited Rs 45.00 from a/c X7497 on 28Sep26 08:56 via UPI to HOTEL AKSHAY. Ref 627193615547.Bal Rs 258127.54.')!
    expect(await reminderFromMandate(payload, String(user.id), upi)).toBeNull()
    const found = await payload.find({ collection: 'reminders', where: { and: [{ user: { equals: user.id } }, { title: { contains: 'Spotify' } }] } })
    expect(found.totalDocs).toBe(0)
  })
  it('ingest turns a mandate setup SMS into a reminder and stores no pending item', async () => {
    const body = 'Dear Customer, You have successfully created a mandate on Netflix for a maximum amount of Rs 649.00 - Federal Bank'
    const [res] = await ingestSms(payload, String(user.id), [{ sender: F, body, receivedAt: '2026-12-21T10:00:00Z' }])
    expect(res.status).toBe('ignored')
    const found = await payload.find({ collection: 'reminders', where: { and: [{ user: { equals: user.id } }, { title: { contains: 'Netflix' } }] } })
    expect(found.totalDocs).toBe(1)
    const sms = await payload.find({ collection: 'captured-sms', where: { user: { equals: user.id } } })
    expect(sms.totalDocs).toBe(0)
  })
})
