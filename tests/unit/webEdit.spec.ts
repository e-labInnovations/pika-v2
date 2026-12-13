import { describe, it, expect } from 'vitest'
import { formToEdit } from '@/lib/web/edit'

const original = { title: 'Lunch', note: '', amount: '12.3456', date: '2026-11-08T14:30', category: 'c1', account: 'a1', person: null, tags: ['t1'], shares: [{ person: 'p9', amount: '50.00' }] }

describe('edit form → changes', () => {
  it('sends nothing when nothing changed', () => {
    expect(formToEdit({ title: 'Lunch', note: '', amount: '12.3456', date: '2026-11-08T14:30', category: 'c1', account: 'a1', person: '', tags: ['t1'], shares: [{ person: 'p9', amount: '50' }] }, original)).toEqual({})
  })
  it('sends only the changed fields', () => {
    expect(formToEdit({ title: 'Lunch!', note: '', amount: '12.3456', date: '2026-11-08T15:00', category: 'c1', account: 'a1', person: 'p1', tags: [] }, original)).toEqual({
      title: 'Lunch!',
      date: '2026-11-08 15:00',
      person: 'p1',
      tags: [],
    })
  })
  it('treats the same amount written differently as unchanged', () => {
    expect(formToEdit({ ...original, person: '', amount: '12.34560' }, original)).toEqual({})
    expect(formToEdit({ ...original, person: '', amount: '20' }, original)).toEqual({ amount: 20 })
  })
  it('clears the person with an empty value', () => {
    expect(formToEdit({ ...original, person: '' }, { ...original, person: 'p1' })).toEqual({ person: null })
  })
  it('sends shares only when they changed', () => {
    expect(formToEdit({ ...original, person: '', shares: [{ person: 'p9', amount: '50' }] }, original)).toEqual({})
    expect(formToEdit({ ...original, person: '', shares: [{ person: 'p9', amount: '40' }] }, original)).toEqual({ shares: [{ person: 'p9', amount: 40 }] })
    expect(formToEdit({ ...original, person: '', shares: [] }, original)).toEqual({ shares: [] })
  })
  it('switching to paid by a friend sends the payer only (the account is dropped server-side)', () => {
    const o = { ...original, paidBy: null }
    expect(formToEdit({ ...o, person: '', shares: o.shares, account: '', paidBy: 'p1' }, o)).toEqual({ paidBy: 'p1' })
  })

  it('switching back to an account clears the payer', () => {
    const o = { ...original, account: null, paidBy: 'p1' }
    expect(formToEdit({ ...o, person: '', shares: o.shares, account: 'a1', paidBy: '' }, o)).toEqual({ account: 'a1', paidBy: null })
  })

  it('a title edit on a friend-paid row leaves account and payer alone', () => {
    const o = { ...original, account: null, paidBy: 'p1' }
    expect(formToEdit({ title: 'Dinner' }, o)).toEqual({ title: 'Dinner' })
  })

  it('sends attachments only when the set changed', () => {
    const o = { ...original, attachments: ['m1', 'm2'] }
    expect(formToEdit({ ...o, person: '', shares: o.shares, attachments: ['m2', 'm1'] }, o)).toEqual({})
    expect(formToEdit({ ...o, person: '', shares: o.shares, attachments: ['m1'] }, o)).toEqual({ attachments: ['m1'] })
  })
})
