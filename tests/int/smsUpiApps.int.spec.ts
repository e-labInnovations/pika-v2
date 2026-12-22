import { getPayload, Payload } from 'payload'
import config from '@/payload.config'
import { describe, it, beforeAll, afterAll, expect } from 'vitest'
import type { User } from '@/payload-types'
import { parseSms, providerForSender, isUpiAppSender, SMS_SENDERS, smsSenderPatterns } from '@/utilities/sms/parse'
import { ingestSms } from '@/utilities/sms/ingest'

// Notification wording isn't documented; these are the shapes seen in the wild plus variants.
describe('parseSms — Google Pay / PhonePe notifications', () => {
  const credit = (sender: string, body: string) => {
    const p = parseSms(sender, body)
    return p && { kind: p.kind, type: p.type, amount: p.amount, merchant: p.merchant, provider: p.provider, accountHints: p.accountHints }
  }

  it('maps the app senders exactly, and does not serve them to the phone', () => {
    expect(providerForSender('GPAY')).toBe('gpay')
    expect(providerForSender('phonepe')).toBe('phonepe')
    // An SMS sender that merely contains the name is not an app notification.
    expect(providerForSender('VM-GPAYIN')).toBeNull()
    expect(isUpiAppSender('GPAY')).toBe(true)
    expect(isUpiAppSender('AD-FEDBNK-S')).toBe(false)
    expect(SMS_SENDERS.map((s) => s.pattern)).toEqual(expect.arrayContaining(['GPAY', 'PHONEPE']))
    // The phone matches served senders as substrings, so exact app senders are not served.
    expect(smsSenderPatterns()).not.toContain('GPAY')
    expect(smsSenderPatterns()).not.toContain('PHONEPE')
    expect(smsSenderPatterns()).toContain('FEDBNK')
  })

  it.each([
    ['GPAY', '₹500 received\nRony paid you ₹500.00', '500.00', 'Rony'],
    ['GPAY', 'Rony K paid you ₹500', '500.00', 'Rony K'],
    ['GPAY', 'Google Pay\nRONY K sent you ₹1,250.00', '1250.00', 'RONY K'],
    ['GPAY', 'Payment received\n₹75 from Anu Joseph', '75.00', 'Anu Joseph'],
    ['PHONEPE', 'Received ₹1,250.00 from RONY K', '1250.00', 'RONY K'],
    ['PHONEPE', 'Money received\nYou have received ₹50 from rony.k@okaxis in your Federal Bank account', '50.00', 'rony.k@okaxis'],
    ['PHONEPE', '₹200 received from Rony on PhonePe', '200.00', 'Rony'],
    ['PHONEPE', 'Money received\nYou received Rs. 99.50 from Mr. Arun T.', '99.50', 'Arun T'],
    ['GPAY', '₹300 credited from SHAHID M to your bank account', '300.00', 'SHAHID M'],
  ])('%s %j → income from the payer', (sender, body, amount, merchant) => {
    expect(credit(sender, body)).toEqual({
      kind: 'upi_credit', type: 'income', amount, merchant,
      provider: sender.toLowerCase(), accountHints: [sender.toLowerCase()],
    })
  })

  it.each([
    ['GPAY', 'Payment successful\nYou paid ₹120 to Hotel Akshay'],
    ['GPAY', '₹120 sent to Hotel Akshay'],
    ['GPAY', 'You won ₹15 cashback\nScratch card from your payment to Rony'],
    ['GPAY', 'Rony requested ₹500\nPay or decline the request'],
    ['PHONEPE', 'Electricity bill due\n₹1,240 due on 25 Dec. Pay now'],
    ['PHONEPE', 'Payment failed\n₹500 from Rony could not be received'],
    ['PHONEPE', 'Refund of ₹99 received from Amazon'],
    ['PHONEPE', 'Get flat ₹50 off on your next recharge'],
    ['GPAY', 'Rony is on Google Pay\nSay hi'],
    ['GPAY', 'Rony K sent you a message\nHey, I paid you ₹500 yesterday'],
    ['GPAY', 'Rony K\nHey, I paid you ₹500 yesterday'],
  ])('%s %j → ignored', (sender, body) => {
    expect(parseSms(sender, body)).toBeNull()
  })
})

describe('ingest — UPI app credits', () => {
  let payload: Payload
  let user: User
  let bank: string
  let splitRepaid: string
  let loanRepaid: string
  let rony: string
  let anu: string
  const stamp = Date.now()

  beforeAll(async () => {
    payload = await getPayload({ config: await config })
    user = (await payload.create({
      collection: 'users',
      data: { email: `sms-upi-${stamp}@example.com`, password: 'x-Test-12345', name: 'UPI' } as any,
    })) as User
    await payload.update({ collection: 'user-settings', where: { user: { equals: user.id } }, data: { timezone: 'Asia/Calcutta' } as any })
    bank = String((await payload.create({ collection: 'accounts', user, overrideAccess: false, data: { name: 'UPI Bank', smsIdentifiers: 'X6543, gpay, phonepe' } as any })).id)
    const cat = async (name: string, parent?: string) =>
      String((await payload.create({ collection: 'categories', user, overrideAccess: false, data: { name, type: 'income', icon: 'circle', parent } as any })).id)
    const people = await cat(`People ${stamp}`)
    splitRepaid = await cat('Split repayment', people)
    loanRepaid = await cat('Loan Repaid', people)
    const spend = (await payload.find({ collection: 'categories', where: { and: [{ type: { equals: 'expense' } }, { parent: { exists: true } }] }, limit: 1 })).docs[0].id
    rony = String((await payload.create({ collection: 'people', user, overrideAccess: false, data: { name: `Rony ${stamp % 1e5}` } as any })).id)
    anu = String((await payload.create({ collection: 'people', user, overrideAccess: false, data: { name: `Anu ${stamp % 1e5}` } as any })).id)
    const tx = (data: Record<string, unknown>) =>
      payload.create({ collection: 'transactions', user, overrideAccess: false, data: { amount: '600', type: 'expense', category: spend, account: bank, ...data } as any })
    // Rony: lent money, then a split later on (the split is the latest) → Split repayment.
    await tx({ title: 'Lent to Rony', person: rony, date: '2026-11-01T05:00:00Z' })
    await tx({ title: 'Dinner', date: '2026-11-20T05:00:00Z', shares: [{ person: rony, amount: '300' }] })
    // Anu: only lent → Loan Repaid.
    await tx({ title: 'Lent to Anu', person: anu, date: '2026-11-10T05:00:00Z' })
  })

  afterAll(async () => {
    if (!user) return
    const where = { user: { equals: user.id } }
    await payload.delete({ collection: 'captured-sms', where })
    await payload.delete({ collection: 'transactions', where, trash: true } as any)
    await payload.delete({ collection: 'accounts', where })
    await payload.delete({ collection: 'people', where })
    // Children first: a parent with subcategories can't go.
    await payload.delete({ collection: 'categories', where: { and: [where, { parent: { exists: true } }] } })
    await payload.delete({ collection: 'categories', where })
    await payload.delete({ collection: 'user-settings', where })
    await payload.delete({ collection: 'users', id: user.id })
  })

  it('a received payment is pending income on the app\'s account, from the person, as a repayment', async () => {
    const [r] = await ingestSms(payload, String(user.id), [
      { sender: 'GPAY', body: `₹300 received\nRony ${stamp % 1e5} paid you ₹300.00`, receivedAt: '2026-12-01T10:00:00Z' },
    ])
    expect(r.status).toBe('pending')
    const sms = await payload.findByID({ collection: 'captured-sms', id: r.id!, depth: 0 })
    expect(sms.account).toBe(bank)
    expect(sms.parsed).toMatchObject({ kind: 'upi_credit', provider: 'gpay', type: 'income', amount: '300.00' })
    expect(sms.suggestion).toMatchObject({ type: 'income', person: rony, category: splitRepaid, title: `From Rony ${stamp % 1e5}` })

    const [a] = await ingestSms(payload, String(user.id), [
      { sender: 'PHONEPE', body: `Received ₹500 from Anu ${stamp % 1e5}`, receivedAt: '2026-12-01T11:00:00Z' },
    ])
    const anuSms = await payload.findByID({ collection: 'captured-sms', id: a.id!, depth: 0 })
    expect(anuSms.suggestion).toMatchObject({ person: anu, category: loanRepaid })
  })

  it('a stranger\'s payment is titled "From …" with no person', async () => {
    const [r] = await ingestSms(payload, String(user.id), [
      { sender: 'PHONEPE', body: 'Money received\n₹40 from SOME STRANGER', receivedAt: '2026-12-02T10:00:00Z' },
    ])
    expect(r.status).toBe('pending')
    const sms = await payload.findByID({ collection: 'captured-sms', id: r.id!, depth: 0 })
    expect(sms.suggestion).toMatchObject({ title: 'From Some Stranger', person: null })
  })

  it('anything else from the apps is dropped, not stored as unparsed', async () => {
    const res = await ingestSms(payload, String(user.id), [
      { sender: 'GPAY', body: 'Payment successful\nYou paid Rs 120 to Hotel Akshay', receivedAt: '2026-12-01T10:00:00Z' },
      { sender: 'PHONEPE', body: 'You won ₹15 cashback', receivedAt: '2026-12-01T10:00:00Z' },
    ])
    expect(res.map((r) => r.status)).toEqual(['ignored', 'ignored'])
    const stored = await payload.find({ collection: 'captured-sms', where: { and: [{ user: { equals: user.id } }, { body: { contains: 'Hotel Akshay' } }] } })
    expect(stored.totalDocs).toBe(0)
  })

  it('the same credit already recorded (e.g. from a bank SMS) is a duplicate', async () => {
    await payload.create({
      collection: 'transactions', user, overrideAccess: false,
      data: { title: 'IMPS credit', amount: '777', type: 'income', category: loanRepaid, account: bank, date: '2026-12-03T10:00:00Z', source: 'sms' } as any,
    })
    const [r] = await ingestSms(payload, String(user.id), [
      { sender: 'GPAY', body: 'SOMEONE ELSE paid you ₹777', receivedAt: '2026-12-03T10:02:00Z' },
    ])
    expect(r.status).toBe('duplicate')
  })

  it('the same words a month later are a new payment; a re-sent notification is not', async () => {
    const body = 'TENANT X paid you ₹5,000'
    const [first] = await ingestSms(payload, String(user.id), [{ sender: 'GPAY', body, receivedAt: '2026-11-05T09:00:00Z' }])
    expect(first.status).toBe('pending')
    const [again] = await ingestSms(payload, String(user.id), [{ sender: 'GPAY', body, receivedAt: '2026-11-05T09:00:00Z' }])
    expect(again).toMatchObject({ status: 'exists', id: first.id })
    const [next] = await ingestSms(payload, String(user.id), [{ sender: 'GPAY', body, receivedAt: '2026-12-05T09:00:00Z' }])
    expect(next.status).toBe('pending')
    expect(next.id).not.toBe(first.id)
  })
})
