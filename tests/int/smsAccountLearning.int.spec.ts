// @vitest-environment node
import { getPayload, Payload } from 'payload'
import config from '@/payload.config'
import { describe, it, beforeAll, afterAll, expect } from 'vitest'
import type { User } from '@/payload-types'
import { ingestSms } from '@/utilities/sms/ingest'
import { confirmCapturedSms } from '@/utilities/sms/confirm'
import { hintTokens, identifySms } from '@/utilities/sms/accountLearning'

const F = 'AD-FEDBNK-S'
const debit = (acct: string, amt: string, to: string, ref: string) =>
  `Debited Rs ${amt} from a/c ${acct} on 28Sep26 08:56 via UPI to ${to}. Ref ${ref}.Bal Rs 1000.00. Not you?Call 18004251199 -Federal Bank`
const MEAL =
  'Rs. 164.69 spent from Pluxee  Meal wallet, card no.xx5678 on 27-09-2026 19:05:54 at ETERNAL LIM . Avl bal Rs.20602.63. Not you call 18002106919'
// A Federal format with no account number in it.
const NO_ACCT = (ref: string) => `Rs 75.00 sent via UPI on 17-06-2026 at 18:46:50 to Kaicho.Ref:${ref}.Not you? Call 18004251199 -Federal Bank`

describe('SMS account learning', () => {
  let payload: Payload
  let user: User
  let bank: string
  let other: string
  let expenseCat: string
  const stamp = Date.now()

  beforeAll(async () => {
    payload = await getPayload({ config: await config })
    user = (await payload.create({
      collection: 'users',
      data: { email: `sms-learn-${stamp}@example.com`, password: 'x-Test-12345', name: 'Learn' } as any,
    })) as User
    const acct = (name: string, smsIdentifiers?: string) =>
      payload.create({ collection: 'accounts', user, overrideAccess: false, data: { name, smsIdentifiers } as any })
    bank = String((await acct('Learn Bank', 'X4321')).id)
    other = String((await acct('Learn New Bank')).id)
    expenseCat = String(
      (await payload.find({ collection: 'categories', where: { and: [{ type: { equals: 'expense' } }, { parent: { exists: true } }] }, limit: 1 })).docs[0].id,
    )
  })

  afterAll(async () => {
    if (!user) return
    const where = { user: { equals: user.id } }
    await payload.delete({ collection: 'captured-sms', where })
    await payload.delete({ collection: 'transactions', where, trash: true } as any)
    await payload.delete({ collection: 'accounts', where })
    await payload.delete({ collection: 'user-settings', where })
    await payload.delete({ collection: 'users', id: user.id })
  })

  it('hintTokens normalises like matching does', () => {
    expect(hintTokens(['XX4321', '4321', 'pluxee-meal'])).toEqual(['4321', 'pluxee-meal'])
  })

  it('reads identifiers from a pasted SMS, with the account it matches today', async () => {
    const known = await identifySms(payload, user, debit('X4321', '10.00', 'SHOP', '627100009001'))
    expect(known).toMatchObject({ found: true, provider: 'federal', identifiers: ['4321'], matchedAccount: { id: bank } })

    const meal = await identifySms(payload, user, MEAL)
    expect(meal).toMatchObject({ found: true, provider: 'pluxee', identifiers: ['5678', 'pluxee-meal'], matchedAccount: null })

    // Editing another account with the same digits: the bank that already has them is a conflict.
    const clash = await identifySms(payload, user, debit('X4321', '10.00', 'SHOP', '627100009002'), other)
    expect(clash.conflicts).toEqual([{ identifier: '4321', account: { id: bank, name: 'Learn Bank' } }])

    expect(await identifySms(payload, user, 'Your OTP is 123456')).toMatchObject({ found: false, identifiers: [] })
  })

  it('learns identifiers when the account is picked on confirm, then matches by itself', async () => {
    const [first] = await ingestSms(payload, String(user.id), [
      { sender: F, body: debit('X9999', '20.00', 'NEW SHOP', '627100009101'), receivedAt: '2026-09-28T03:26:30Z' },
    ])
    expect(first.status).toBe('pending')
    expect((await payload.findByID({ collection: 'captured-sms', id: first.id!, depth: 0 })).account).toBeFalsy()

    await confirmCapturedSms(payload, user, first.id!, { account: other, category: expenseCat })
    const learnt = await payload.findByID({ collection: 'accounts', id: other, depth: 0 })
    expect((learnt as any).smsIdentifiers).toBe('9999')

    const [next] = await ingestSms(payload, String(user.id), [
      { sender: F, body: debit('X9999', '21.00', 'NEW SHOP', '627100009102'), receivedAt: '2026-09-28T04:26:30Z' },
    ])
    expect((await payload.findByID({ collection: 'captured-sms', id: next.id!, depth: 0 })).account).toBe(other)
  })

  it('never takes an identifier another account already has', async () => {
    const [sms] = await ingestSms(payload, String(user.id), [
      { sender: F, body: debit('X5555', '30.00', 'SHOP X', '627100009201'), receivedAt: '2026-09-28T05:26:30Z' },
    ])
    await payload.update({ collection: 'accounts', id: bank, data: { smsIdentifiers: 'X4321, 5555' } as any })
    await confirmCapturedSms(payload, user, sms.id!, { account: other, category: expenseCat })
    expect((await payload.findByID({ collection: 'accounts', id: other, depth: 0 }) as any).smsIdentifiers).toBe('9999')
  })

  it('an SMS with no account number goes to the account its bank last used', async () => {
    const [sms] = await ingestSms(payload, String(user.id), [{ sender: F, body: NO_ACCT('124892039761'), receivedAt: '2026-09-28T06:26:30Z' }])
    expect(sms.status).toBe('pending')
    // The latest confirmed Federal SMS went to `other`.
    expect((await payload.findByID({ collection: 'captured-sms', id: sms.id!, depth: 0 })).account).toBe(other)
  })
})
