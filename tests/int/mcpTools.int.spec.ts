import { getPayload, Payload } from 'payload'
import config from '@/payload.config'
import { describe, it, beforeAll, afterAll, expect, vi } from 'vitest'
import type { User } from '@/payload-types'

const { parseLocalDate, formatLocal } = await import('@/utilities/mcp/time')
const { loadContext } = await import('@/utilities/mcp/context')
const { makeResolver } = await import('@/utilities/mcp/resolve')
const { addTransactions, updateTransactions, deleteTransactions, searchTransactions } = await import('@/utilities/mcp/transactions')
const { smsQueue, getBalances, getOverview, getPerson, manageBudgets } = await import('@/utilities/mcp/more')
const { pikaTools } = await import('@/plugins/mcp-tools')

const TZ = 'Asia/Calcutta'

describe('MCP dates', () => {
  it('reads plain dates and times as local, exact ISO as given', () => {
    expect(parseLocalDate('2026-11-07 14:30', TZ).toISOString()).toBe('2026-11-07T09:00:00.000Z')
    expect(parseLocalDate('2026-11-07T14:30:00', TZ).toISOString()).toBe('2026-11-07T09:00:00.000Z')
    expect(parseLocalDate('2026-11-07', TZ).toISOString()).toBe('2026-11-07T06:30:00.000Z') // noon local
    expect(parseLocalDate('2026-11-07T14:30:00Z', TZ).toISOString()).toBe('2026-11-07T14:30:00.000Z')
    expect(parseLocalDate('2026-11-07T14:30:00+05:30', TZ).toISOString()).toBe('2026-11-07T09:00:00.000Z')
  })
  it('rejects nonsense with a hint', () => {
    expect(() => parseLocalDate('yesterday', TZ)).toThrow(/YYYY-MM-DD/)
    expect(() => parseLocalDate('2026-13-40', TZ)).toThrow()
  })
  it('formats in local time with the offset', () => {
    expect(formatLocal(new Date('2026-11-07T09:00:00Z'), TZ)).toBe('2026-11-07 14:30 (+05:30)')
  })
})

describe('MCP tools', () => {
  let payload: Payload
  let user: User
  const stamp = Date.now()
  let food: { id: string; name: string; parent: string }
  let sibling: { id: string; name: string }
  let incomeCat: { id: string; name: string }

  beforeAll(async () => {
    payload = await getPayload({ config: await config })
    user = (await payload.create({ collection: 'users', data: { email: `mcp-${stamp}@example.com`, password: 'x-Test-12345', name: 'Mcp' } as any })) as User
    await payload.update({ collection: 'user-settings', where: { user: { equals: user.id } }, data: { timezone: TZ } as any })
    for (const name of [`Federal ${stamp}`, `Cash ${stamp}`]) {
      await payload.create({ collection: 'accounts', user, overrideAccess: false, data: { name } as any })
    }
    await payload.create({ collection: 'people', user, overrideAccess: false, data: { name: `Rony ${stamp}` } as any })
    await payload.create({ collection: 'tags', user, overrideAccess: false, data: { name: `Office ${stamp}`, icon: 'tag' } as any })
    // Only categories this user can see (their own and system ones).
    const ctx = await loadContext(payload, user)
    const kids = ctx.categories.filter((c) => c.type === 'expense').sort((a, b) => a.name.localeCompare(b.name))
    const k = kids[0]
    food = { id: k.id, name: k.name, parent: String(k.parent) }
    const sib = kids.find((x) => x.parentId !== k.parentId && !x.name.toLowerCase().includes(k.name.toLowerCase()))!
    sibling = { id: sib.id, name: sib.name }
    const inc = ctx.categories.find((c) => c.type === 'income' && !ctx.categories.some((e) => e.type === 'expense' && e.name === c.name))!
    incomeCat = { id: inc.id, name: inc.name }
  })

  afterAll(async () => {
    const where = { user: { equals: user.id } }
    await payload.delete({ collection: 'captured-sms', where })
    await payload.delete({ collection: 'transactions', where, trash: true } as any)
    for (const c of ['budgets', 'tags', 'people', 'accounts', 'user-settings'] as const) await payload.delete({ collection: c, where })
    await payload.delete({ collection: 'users', id: user.id })
  })

  describe('context and names', () => {
    it('context lists accounts, categories (tree), tags and people with ids, and the timezone', async () => {
      const ctx = await loadContext(payload, user)
      expect(ctx.timezone).toBe(TZ)
      expect(ctx.accounts.map((a) => a.name)).toEqual(expect.arrayContaining([`Federal ${stamp}`, `Cash ${stamp}`]))
      expect(ctx.categories.find((c) => c.id === food.id)?.parent).toBe(food.parent)
    })

    it('resolves exact, partial, Parent > Child and ids; reports ambiguity and wrong types', async () => {
      const r = makeResolver(await loadContext(payload, user))
      expect(r.account(`federal ${stamp}`)).toEqual({ id: expect.any(String) })
      expect(r.account('Federal')).toEqual({ id: expect.any(String) }) // unique partial
      expect(r.account(String(stamp))).toMatchObject({ error: expect.stringMatching(/2 accounts match/) })
      expect(r.category(food.name, 'expense')).toEqual({ id: food.id })
      expect(r.category(`${food.parent} > ${food.name}`, 'expense')).toEqual({ id: food.id })
      expect(r.category(food.id, 'expense')).toEqual({ id: food.id })
      expect(r.category(incomeCat.name, 'expense')).toMatchObject({ error: expect.stringMatching(/income/) })
      expect(r.category('zzzz-none', 'expense')).toMatchObject({ error: expect.stringMatching(/No expense category/) })
      expect(r.person('rony')).toEqual({ id: expect.any(String) })
      expect(r.tag(`office ${stamp}`)).toEqual({ id: expect.any(String) })
    })
  })

  describe('add / update / delete', () => {
    it('adds a batch: local times stored correctly, names resolved, bad items reported, nothing else blocked', async () => {
      const res = await addTransactions(payload, user, {
        transactions: [
          { title: 'Lunch', amount: 250, date: '2026-11-07 13:15', type: 'expense', category: food.name, account: 'Federal', tags: [`Office ${stamp}`] },
          { title: 'Salary', amount: 50000, date: '2026-11-01', type: 'income', category: incomeCat.name, account: `Cash ${stamp}` },
          { title: 'Broken', amount: 10, date: '2026-11-07 10:00', type: 'expense', category: 'zzzz-none', account: 'Federal' },
        ],
      })
      expect(res.results.map((x) => x.status)).toEqual(['created', 'created', 'error'])
      expect(res.results[2].errors?.join(' ')).toMatch(/No expense category/)
      const lunch = await payload.findByID({ collection: 'transactions', id: res.results[0].id!, depth: 0 })
      expect(new Date(lunch.date).toISOString()).toBe('2026-11-07T07:45:00.000Z')
      expect(String(lunch.category)).toBe(food.id)
      expect(lunch.tags).toHaveLength(1)
    })

    it('dry run saves nothing; a likely duplicate is skipped unless allowed', async () => {
      const dry = await addTransactions(payload, user, {
        dry_run: true,
        transactions: [{ title: 'Tea', amount: 30, date: '2026-11-07 16:00', type: 'expense', category: food.name, account: 'Federal' }],
      })
      expect(dry.results[0].status).toBe('would_create')
      expect((await payload.count({ collection: 'transactions', where: { and: [{ user: { equals: user.id } }, { title: { equals: 'Tea' } }] } })).totalDocs).toBe(0)

      const again = await addTransactions(payload, user, {
        transactions: [{ title: 'Lunch', amount: 250, date: '2026-11-07 13:20', type: 'expense', category: food.name, account: 'Federal' }],
      })
      expect(again.results[0].status).toBe('duplicate')
      expect(again.results[0].duplicate_of).toBeTruthy()
      const forced = await addTransactions(payload, user, {
        transactions: [{ title: 'Lunch', amount: 250, date: '2026-11-07 13:20', type: 'expense', category: food.name, account: 'Federal', allow_duplicate: true }],
      })
      expect(forced.results[0].status).toBe('created')
    })

    it('updates by id with names and local time; deletes by id', async () => {
      const [{ id }] = (
        await addTransactions(payload, user, {
          transactions: [{ title: 'Snacks', amount: 99, date: '2026-11-06 18:00', type: 'expense', category: food.name, account: 'Federal' }],
        })
      ).results as { id: string }[]
      const up = await updateTransactions(payload, user, { transactions: [{ id, amount: 120, category: sibling.name, date: '2026-11-06 19:30' }] })
      expect(up.results[0].status).toBe('updated')
      const t = await payload.findByID({ collection: 'transactions', id, depth: 0 })
      expect([Number(t.amount), String(t.category), new Date(t.date).toISOString()]).toEqual([120, sibling.id, '2026-11-06T14:00:00.000Z'])

      const del = await deleteTransactions(payload, user, { ids: [id, '00000000-0000-4000-8000-000000000000'] })
      expect(del.results.map((x) => x.status)).toEqual(['deleted', 'error'])
    })
  })

  describe('search', () => {
    it('finds by category name and local date range, with totals and local times', async () => {
      const res = await searchTransactions(payload, user, { query: food.name, date_from: '2026-11-07', date_to: '2026-11-07' })
      expect(res.totals?.count).toBe(2) // the two Lunch entries
      expect(res.totals?.spent).toBe(500)
      expect(res.transactions[0].date).toMatch(/^2026-11-07 13:\d\d \(\+05:30\)$/)
      expect(res.transactions[0].category).toContain(food.name)
    })

    it('amount and type filters', async () => {
      const res = await searchTransactions(payload, user, { type: 'income', amount_min: 1000 })
      expect(res.transactions.map((t) => t.title)).toEqual(['Salary'])
    })
  })

  describe('sms queue, balances, overview', () => {
    const pendingSms = async (amount: string, n: number) => {
      const acct = (await payload.find({ collection: 'accounts', where: { user: { equals: user.id } }, limit: 1 })).docs[0]
      const doc = await payload.create({
        collection: 'captured-sms',
        data: {
          user: user.id,
          sender: 'AX-FEDBNK-T',
          body: `Debited Rs ${amount} via UPI to SHOP ${stamp}-${n}`,
          hash: `mcp-${stamp}-${n}`,
          receivedAt: '2026-11-05T06:00:00.000Z',
          status: 'pending',
          account: acct.id,
          merchantKey: `SHOP ${stamp}-${n}`,
          parsed: { amount, type: 'expense', merchant: `SHOP ${stamp}-${n}`, ref: `77${stamp}${n}`.slice(0, 12), occurredAt: '2026-11-05T06:00:00.000Z', kind: 'upi_debit', provider: 'federal' },
          suggestion: { title: 'Shop', type: 'expense', category: null, tags: [], person: null, toAccount: null, from: 'default' },
        } as any,
      })
      return String(doc.id)
    }

    it('lists pending SMS in local time and confirms one with names', async () => {
      const id = await pendingSms('321.00', 1)
      const list = await smsQueue(payload, user, { action: 'list' })
      const item = (list as any).sms.find((x: any) => x.id === id)
      expect(item.when).toBe('2026-11-05 11:30 (+05:30)')
      const res = await smsQueue(payload, user, { action: 'confirm', id, category: food.name, title: 'Groceries' })
      expect(res).toMatchObject({ status: 'confirmed' })
      const tx = await payload.findByID({ collection: 'transactions', id: (res as any).transaction, depth: 0 })
      expect([tx.title, String(tx.category)]).toEqual(['Groceries', food.id])
    })

    it('splits an SMS by names, and reports bad names without saving', async () => {
      const id = await pendingSms('500.00', 2)
      const bad = await smsQueue(payload, user, { action: 'split', id, parts: [{ amount: 300, category: 'zzzz-none' }, { amount: 200, category: food.name }] })
      expect(bad).toMatchObject({ status: 'error' })
      const ok = await smsQueue(payload, user, { action: 'split', id, parts: [{ title: 'A', amount: 300, category: food.name }, { title: 'B', amount: 200, category: sibling.name }] })
      expect(ok).toMatchObject({ status: 'confirmed', parts: 2 })
    })

    const smsStatus = async (id: string) => (await payload.findByID({ collection: 'captured-sms', id, depth: 0 })).status

    it('bulk confirm: each item with its own changes; a bad item is reported and stays pending', async () => {
      const a = await pendingSms('120.00', 10)
      const b = await pendingSms('80.00', 11)
      const res = (await smsQueue(payload, user, {
        action: 'confirm',
        items: [
          { id: a, title: 'Lunch', category: food.name, amount: 100, date: '2026-11-04 13:15', person: `Rony ${stamp}`, shares: [{ person: `Rony ${stamp}`, amount: 50 }] },
          { id: b, category: 'zzzz-none' },
        ],
      })) as any
      expect(res).toMatchObject({ confirmed: 1, failed: 1 })
      expect(res.results[0]).toMatchObject({ id: a, status: 'confirmed' })
      expect(res.results[1]).toMatchObject({ id: b, status: 'error' })
      const tx = await payload.findByID({ collection: 'transactions', id: res.results[0].transaction, depth: 0 })
      expect([tx.title, tx.amount, tx.date, (tx.shares ?? []).length]).toEqual(['Lunch', '100.00', '2026-11-04T07:45:00.000Z', 1])
      expect(await smsStatus(b)).toBe('pending')
    })

    it('retrying a confirm is safe: an SMS already confirmed is reported with its transaction, not as a failure', async () => {
      const id = await pendingSms('99.00', 19)
      const first = (await smsQueue(payload, user, { action: 'confirm', items: [{ id, category: food.name }] })) as any
      const again = (await smsQueue(payload, user, { action: 'confirm', items: [{ id, category: food.name }] })) as any
      expect(again).toMatchObject({ confirmed: 0, already_confirmed: 1, failed: 0 })
      expect(again.results[0]).toEqual({ id, status: 'already_confirmed', transaction: first.results[0].transaction })
      const txs = await payload.find({ collection: 'transactions', where: { and: [{ user: { equals: user.id } }, { amountValue: { equals: 99 } }] }, depth: 0 })
      expect(txs.totalDocs).toBe(1)
    })

    it('confirming does not compute account or person balances (no full-history queries)', async () => {
      const id = await pendingSms('41.00', 20)
      const find = vi.spyOn(payload, 'find')
      await smsQueue(payload, user, { action: 'confirm', id, category: food.name, person: `Rony ${stamp}`, shares: [{ person: `Rony ${stamp}`, amount: 10 }] })
      const fullHistory = find.mock.calls.filter(([a]: any[]) => a?.collection === 'transactions' && a?.pagination === false)
      find.mockRestore()
      expect(fullHistory).toHaveLength(0)
    })

    it('bulk confirm by ids uses each suggestion; confirm as a transfer by names', async () => {
      const a = await pendingSms('60.00', 12)
      await payload.update({ collection: 'captured-sms', id: a, data: { suggestion: { title: 'Tea', type: 'expense', category: food.id, tags: [], person: null, toAccount: null } } as any })
      const t = await pendingSms('900.00', 13)
      const res = (await smsQueue(payload, user, { action: 'confirm', ids: [a] })) as any
      expect(res).toMatchObject({ confirmed: 1, failed: 0 })
      const transferCat = (await loadContext(payload, user)).categories.find((c) => c.type === 'transfer')!
      const smsAcct = String((await payload.findByID({ collection: 'captured-sms', id: t, depth: 0 })).account)
      const other = (await loadContext(payload, user)).accounts.find((x) => x.id !== smsAcct)!
      const tr = (await smsQueue(payload, user, { action: 'confirm', id: t, type: 'transfer', to_account: other.name, category: transferCat.id })) as any
      expect(tr).toMatchObject({ status: 'confirmed' })
      const tx = await payload.findByID({ collection: 'transactions', id: tr.transaction, depth: 0 })
      expect(tx.type).toBe('transfer')
    })

    it('lists by status with the saved transaction; bulk dismiss reports what could not be dismissed', async () => {
      const done = await pendingSms('45.00', 14)
      const c = (await smsQueue(payload, user, { action: 'confirm', id: done, category: food.name })) as any
      const d1 = await pendingSms('10.00', 15)
      const d2 = await pendingSms('11.00', 16)
      const res = (await smsQueue(payload, user, { action: 'dismiss', ids: [d1, d2, done] })) as any
      expect(res).toMatchObject({ dismissed: 2, failed: 1 })
      const confirmed = (await smsQueue(payload, user, { action: 'list', status: 'confirmed' })) as any
      const row = confirmed.sms.find((x: any) => x.id === done)
      expect(row).toMatchObject({ status: 'confirmed', transaction: c.transaction })
      const pending = (await smsQueue(payload, user, { action: 'list' })) as any
      expect(pending.sms.some((x: any) => x.id === d1 || x.id === done)).toBe(false)
      const dated = (await smsQueue(payload, user, { action: 'list', status: 'all', from: '2026-11-06' })) as any
      expect(dated.sms.some((x: any) => x.id === done)).toBe(false)
    })

    it('marks an SMS as a duplicate of a saved transaction, and undoes an auto-confirm', async () => {
      const added = (await addTransactions(payload, user, { transactions: [{ title: 'By hand', amount: 77, date: '2026-11-05 11:30', type: 'expense', account: `Federal ${stamp}`, category: food.name }] } as any)) as any
      const txId = added.results[0].id
      const dup = await pendingSms('77.00', 17)
      const res = (await smsQueue(payload, user, { action: 'duplicate', id: dup, transaction_id: txId })) as any
      expect(res).toMatchObject({ status: 'duplicate' })
      expect(await smsStatus(dup)).toBe('duplicate')

      const auto = await pendingSms('33.00', 18)
      const c = (await smsQueue(payload, user, { action: 'confirm', id: auto, category: food.name })) as any
      await expect(smsQueue(payload, user, { action: 'undo', id: auto })).rejects.toThrow(/not added automatically/)
      await payload.update({ collection: 'captured-sms', id: auto, data: { autoConfirmed: true } as any })
      const undone = (await smsQueue(payload, user, { action: 'undo', ids: [auto] })) as any
      expect(undone).toMatchObject({ undone: 1, failed: 0 })
      expect(await smsStatus(auto)).toBe('pending')
      await expect(payload.findByID({ collection: 'transactions', id: c.transaction, depth: 0 })).rejects.toThrow()
    })

    it('balances and overview answer', async () => {
      const b = await getBalances(payload, user)
      expect(b.accounts.length).toBeGreaterThanOrEqual(2)
      const o = await getOverview(payload, user)
      expect(o.now).toMatch(/\(\+05:30\)$/)
      expect(Array.isArray(o.insights)).toBe(true)
    })
  })

  describe('person and budgets', () => {
    it('get_person: balance either way, open shares and recent activity, by name', async () => {
      const rony = `Meera ${stamp}`
      await payload.create({ collection: 'people', user, overrideAccess: false, data: { name: rony } as any })
      await addTransactions(payload, user, {
        transactions: [
          { title: 'Dinner', amount: 600, date: '2026-11-03 20:00', type: 'expense', account: `Federal ${stamp}`, category: food.name, shares: [{ person: rony, amount: 200 }] },
          { title: 'Snack he paid', amount: 50, date: '2026-11-04 16:00', type: 'expense', paid_by: rony, category: food.name },
        ],
      } as any)
      const p = (await getPerson(payload, user, { person: rony })) as any
      expect(p.name).toBe(rony)
      expect(p.owes_you).toBe(150)
      expect(p.open_shares).toEqual([expect.objectContaining({ title: 'Dinner', share: 200, remaining: 200, date: '2026-11-03 20:00 (+05:30)' })])
      expect(p.recent.map((t: any) => t.title)).toEqual(expect.arrayContaining(['Dinner', 'Snack he paid']))
      expect(await getPerson(payload, user, { person: 'zzzz-nobody' })).toHaveProperty('error')
    })

    it('budgets: set creates then updates one per category, list shows progress, remove deletes', async () => {
      const set1 = (await manageBudgets(payload, user, { action: 'set', category: food.name, amount: 5000 })) as any
      expect(set1).toMatchObject({ status: 'created', category: food.name, limit: 5000 })
      const set2 = (await manageBudgets(payload, user, { action: 'set', category: food.name, amount: 6000 })) as any
      expect(set2).toMatchObject({ status: 'updated', limit: 6000 })
      const list = (await manageBudgets(payload, user, { action: 'list' })) as any
      expect(list.budgets.filter((b: any) => b.category === food.name)).toEqual([expect.objectContaining({ limit: 6000, spent: expect.any(Number) })])
      expect(await manageBudgets(payload, user, { action: 'set', category: incomeCat.name, amount: 100 })).toHaveProperty('error')
      expect(await manageBudgets(payload, user, { action: 'set', category: food.name, amount: 0 })).toHaveProperty('error')
      const rm = (await manageBudgets(payload, user, { action: 'remove', category: food.name })) as any
      expect(rm).toMatchObject({ status: 'removed' })
      expect(((await manageBudgets(payload, user, { action: 'list' })) as any).budgets).toEqual([])
      expect(await manageBudgets(payload, user, { action: 'remove', category: food.name })).toHaveProperty('error')
    })
  })

  describe('registered tools', () => {
    const call = async (name: string, args: Record<string, unknown>) => {
      const tool = pikaTools.find((t) => t.name === name)!
      const res = await tool.handler(args, { payload, user } as any)
      return JSON.parse(res.content[0].text)
    }

    it('logs every tool call with its duration, action, batch size and outcome', async () => {
      const info = vi.spyOn(payload.logger, 'info')
      await call('sms_queue', { action: 'dismiss', ids: ['00000000-0000-0000-0000-000000000000'] })
      const line = info.mock.calls.map((c) => c[0] as any).find((x) => x?.msg === 'mcp tool')
      expect(line).toMatchObject({ tool: 'sms_queue', action: 'dismiss', items: 1, ok: true, ms: expect.any(Number) })
      info.mockRestore()
    })

    it('exposes the task tools', () => {
      expect(pikaTools.map((t) => t.name)).toEqual([
        'get_context', 'add_transactions', 'update_transactions', 'delete_transactions', 'search_transactions',
        'get_overview', 'get_balances', 'sms_queue', 'split_transaction', 'get_person', 'budgets',
      ])
    })

    it('get_context answers with local now and names; errors come back as {error}', async () => {
      const ctx = await call('get_context', {})
      expect(ctx.now).toMatch(/\(\+05:30\)$/)
      expect(ctx.categories.expense.length).toBeGreaterThan(0)
      const bad = await call('sms_queue', { action: 'confirm' })
      expect(bad.error).toMatch(/id, ids or items is required/)
      const bulk = await call('sms_queue', { action: 'dismiss', ids: ['00000000-0000-0000-0000-000000000000'] })
      expect(bulk).toMatchObject({ dismissed: 0, failed: 1 })
      const anon = JSON.parse((await pikaTools[0].handler({}, { payload } as any)).content[0].text)
      expect(anon.error).toBe('Unauthorized')
    })
  })
})
