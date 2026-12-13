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

describe('applyPaidBy', () => {
  it('clears the account and transfer target on a friend-paid expense', () => {
    const data = { type: 'expense', paidBy: 'p1', account: 'a1', toAccount: 'a2' }
    expect(applyPaidBy(data)).toEqual([])
    expect(data).toEqual({ type: 'expense', paidBy: 'p1', account: null, toAccount: null })
  })

  it('switching a friend-paid expense to income drops the payer', () => {
    const data: Record<string, unknown> = { type: 'income', account: 'a1' }
    expect(applyPaidBy(data, { type: 'expense', paidBy: 'p1', account: null })).toEqual([])
    expect(data.paidBy).toBeNull()
    expect(data.account).toBe('a1')
  })

  it('checks a partial update against the stored row', () => {
    const data: Record<string, unknown> = { person: 'p2' }
    expect(applyPaidBy(data, { type: 'expense', paidBy: 'p1' })).toEqual([
      { message: 'An expense paid by a friend cannot also be tagged with a person.', path: 'person' },
    ])
  })

  it('a title edit on a friend-paid row is fine', () => {
    const data: Record<string, unknown> = { title: 'Lunch' }
    expect(applyPaidBy(data, { type: 'expense', paidBy: 'p1', account: null })).toEqual([])
  })

  it('setting income with an explicit payer is an error', () => {
    expect(applyPaidBy({ type: 'income', paidBy: 'p1' })).toEqual([
      { message: 'Only expenses can be paid by a friend.', path: 'paidBy' },
    ])
  })

  it('leaves ordinary transactions alone', () => {
    const data = { type: 'expense', account: 'a1' }
    expect(applyPaidBy(data)).toEqual([])
    expect(data).toEqual({ type: 'expense', account: 'a1' })
  })
})
