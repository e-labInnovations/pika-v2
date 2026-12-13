/**
 * "Paid by a friend": an expense someone else paid for you. It uses no account and
 * moves that friend's balance toward "you owe them". Pure, so the collection hook,
 * the web form and tests share one set of rules.
 */
export type PaidByInput = {
  type?: string | null
  paidBy?: unknown
  account?: unknown
  toAccount?: unknown
  person?: unknown
  shares?: unknown[] | null
}

/** The id of a relationship value, whether stored as an id or populated. */
export function idOrNull(v: unknown): string | null {
  if (v == null || v === '') return null
  if (typeof v === 'object') {
    const id = (v as { id?: unknown }).id
    return id == null || id === '' ? null : String(id)
  }
  return String(v)
}

export function paidByErrors(tx: PaidByInput): { message: string; path: string }[] {
  if (!idOrNull(tx.paidBy)) return []
  const errors: { message: string; path: string }[] = []
  if (tx.type !== 'expense') errors.push({ message: 'Only expenses can be paid by a friend.', path: 'paidBy' })
  if (tx.shares?.length) errors.push({ message: 'An expense paid by a friend has no split shares.', path: 'shares' })
  if (idOrNull(tx.person))
    errors.push({ message: 'An expense paid by a friend cannot also be tagged with a person.', path: 'person' })
  return errors
}

/**
 * Normalises a write in place and returns the rule violations. On update Payload has
 * already filled `data` with the stored values of fields the client left out, so changes
 * are found by comparing with `originalDoc`, never by a field being missing:
 * - a type switched away from expense drops the payer;
 * - a newly chosen account on a friend-paid expense switches it back to the account;
 * - a friend-paid expense never keeps an account or transfer target.
 */
export function applyPaidBy(
  data: Record<string, unknown>,
  originalDoc?: Record<string, unknown> | null,
): { message: string; path: string }[] {
  const merged = { ...(originalDoc ?? {}), ...data } as PaidByInput
  const storedPayer = idOrNull(originalDoc?.paidBy)
  const payerChanged = data.paidBy !== undefined && idOrNull(data.paidBy) !== storedPayer
  if (storedPayer && !payerChanged) {
    const accountChosen = idOrNull(data.account) !== null && idOrNull(data.account) !== idOrNull(originalDoc?.account)
    if (merged.type !== 'expense' || accountChosen) {
      data.paidBy = null
      return []
    }
  }
  if (!idOrNull(merged.paidBy)) return []
  if (merged.type === 'expense') {
    data.account = null
    data.toAccount = null
  }
  return paidByErrors(merged)
}
