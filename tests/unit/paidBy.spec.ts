import { describe, it, expect } from 'vitest'
import { applyPaidBy, paidByErrors, idOrNull } from '@/utilities/paidBy'

describe('paidByErrors', () => {
  it('accepts a plain friend-paid expense', () => {
    expect(paidByErrors({ type: 'expense', paidBy: 'p1' })).toEqual([])
  })

  it('accepts a populated payer', () => {
    expect(paidByErrors({ type: 'expense', paidBy: { id: 'p1' } })).toEqual([])
  })

  it('only expenses can be paid by a friend', () => {
    expect(paidByErrors({ type: 'income', paidBy: 'p1' })).toEqual([
      { message: 'Only expenses can be paid by a friend.', path: 'paidBy' },
    ])
  })

  it('rejects split shares on a friend-paid expense', () => {
    expect(paidByErrors({ type: 'expense', paidBy: 'p1', shares: [{ person: 'p2', amount: '5' }] })).toEqual([
      { message: 'An expense paid by a friend has no split shares.', path: 'shares' },
    ])
  })

  it('rejects a person tag on a friend-paid expense', () => {
    expect(paidByErrors({ type: 'expense', paidBy: 'p1', person: 'p2' })).toEqual([
      { message: 'An expense paid by a friend cannot also be tagged with a person.', path: 'person' },
    ])
  })

  it('has nothing to say without a payer', () => {
    expect(paidByErrors({ type: 'expense' })).toEqual([])
    expect(paidByErrors({ type: 'income', person: 'p2', shares: [] })).toEqual([])
  })
})

describe('idOrNull', () => {
  it('reads ids from strings and populated docs', () => {
    expect(idOrNull('a')).toBe('a')
    expect(idOrNull({ id: 'b' })).toBe('b')
    expect(idOrNull(null)).toBeNull()
    expect(idOrNull('')).toBeNull()
    expect(idOrNull(undefined)).toBeNull()
  })
})

// On update Payload passes `data` already filled from the stored row (beforeValidate
// fallback), so these tests send full rows, the way the hook really sees them.
describe('applyPaidBy', () => {
  const friendPaid = { type: 'expense', title: 'Lunch', account: null, paidBy: 'p1', person: null, shares: [] }
  const fromAccount = { type: 'expense', title: 'Lunch', account: 'a1', paidBy: null, person: null, shares: [] }

  it('clears the account and transfer target on a new friend-paid expense', () => {
    const data = { type: 'expense', paidBy: 'p1', account: 'a1', toAccount: 'a2' }
    expect(applyPaidBy(data)).toEqual([])
    expect(data).toEqual({ type: 'expense', paidBy: 'p1', account: null, toAccount: null })
  })

  it('switching a friend-paid expense to income drops the payer', () => {
    const data: Record<string, unknown> = { ...friendPaid, type: 'income', account: 'a1' }
    expect(applyPaidBy(data, friendPaid)).toEqual([])
    expect(data.paidBy).toBeNull()
    expect(data.account).toBe('a1')
  })

  it('choosing an account on a friend-paid expense switches it back to the account', () => {
    const data: Record<string, unknown> = { ...friendPaid, account: 'a1' }
    expect(applyPaidBy(data, friendPaid)).toEqual([])
    expect(data.paidBy).toBeNull()
    expect(data.account).toBe('a1')
  })

  it('choosing a payer on an account expense drops the account', () => {
    const data: Record<string, unknown> = { ...fromAccount, paidBy: 'p1' }
    expect(applyPaidBy(data, fromAccount)).toEqual([])
    expect(data.account).toBeNull()
    expect(data.paidBy).toBe('p1')
  })

  it('sending both a new payer and an account keeps the payer', () => {
    const data: Record<string, unknown> = { ...fromAccount, account: 'a2', paidBy: 'p1' }
    expect(applyPaidBy(data, fromAccount)).toEqual([])
    expect(data.account).toBeNull()
  })

  it('a title edit on a friend-paid row keeps it friend-paid', () => {
    const data: Record<string, unknown> = { ...friendPaid, title: 'Dinner' }
    expect(applyPaidBy(data, friendPaid)).toEqual([])
    expect(data.paidBy).toBe('p1')
    expect(data.account).toBeNull()
  })

  it('tagging a person on a friend-paid row is an error', () => {
    expect(applyPaidBy({ ...friendPaid, person: 'p2' }, friendPaid)).toEqual([
      { message: 'An expense paid by a friend cannot also be tagged with a person.', path: 'person' },
    ])
  })

  it('creating income with a payer is an error', () => {
    expect(applyPaidBy({ type: 'income', paidBy: 'p1' })).toEqual([
      { message: 'Only expenses can be paid by a friend.', path: 'paidBy' },
    ])
  })

  it('leaves ordinary transactions alone', () => {
    const data = { ...fromAccount, title: 'x' }
    expect(applyPaidBy(data, fromAccount)).toEqual([])
    expect(data).toEqual({ ...fromAccount, title: 'x' })
  })
})
