import { describe, it, expect } from 'vitest'
import { CSV_HEADER, transactionCells } from '@/utilities/export/csv'

const fmt = { format: () => 'x' } as unknown as Intl.DateTimeFormat

describe('CSV paid-by column', () => {
  it('sits right after the account columns', () => {
    expect(CSV_HEADER.slice(6, 9)).toEqual(['Account', 'To account', 'Paid by'])
  })

  it('names the friend who paid and leaves the account empty', () => {
    const cells = transactionCells(
      { date: '2026-01-01T00:00:00.000Z', title: 'Lunch', type: 'expense', amount: '200', account: null, paidBy: { name: 'Ashar' } },
      fmt,
      fmt,
    )
    expect(cells[CSV_HEADER.indexOf('Account')]).toBe('')
    expect(cells[CSV_HEADER.indexOf('Paid by')]).toBe('Ashar')
    expect(cells).toHaveLength(CSV_HEADER.length)
  })
})
