import type { PayloadRequest } from 'payload'
import { z } from 'zod'
import type { User } from '../payload-types'
import { contextForModel, loadContext } from '../utilities/mcp/context'
import {
  getBalances,
  getOverview,
  getPerson,
  manageBudgets,
  smsQueue,
  splitTransactionByName,
  MAX_SMS_BATCH,
  SMS_STATUSES,
  type BudgetArgs,
  type SmsQueueArgs,
} from '../utilities/mcp/more'
import {
  addTransactions,
  deleteTransactions,
  searchTransactions,
  updateTransactions,
  MAX_BATCH,
  type AddItem,
  type SearchArgs,
  type UpdateItem,
} from '../utilities/mcp/transactions'

/**
 * Task tools for chat assistants (ChatGPT first): names instead of ids, local times,
 * batches. See docs/superpowers/specs/2026-11-08-mcp-v2-design.md.
 */

const text = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data) }] })

async function run(req: PayloadRequest, fn: (user: User) => Promise<unknown>) {
  if (!req.user) return text({ error: 'Unauthorized' })
  try {
    return text(await fn(req.user as User))
  } catch (e: any) {
    return text({ error: e?.data?.errors?.map((x: any) => x.message).join('; ') || e?.message || 'Failed' })
  }
}

const DATE = 'Local date/time as "YYYY-MM-DD" or "YYYY-MM-DD HH:mm" in the user\'s timezone (see get_context). Do NOT convert to UTC.'
const NAME = (what: string) => `${what} name (or id) from get_context.`

const txFields = {
  title: z.string().describe('Short title, e.g. "Lunch at Paragon".'),
  amount: z.number().positive().describe('Positive amount in the user\'s currency.'),
  date: z.string().describe(DATE),
  type: z.enum(['expense', 'income', 'transfer']),
  account: z.string().optional().describe(`${NAME('Account')} Required unless paid_by is given.`),
  paid_by: z
    .string()
    .optional()
    .describe('Expenses only: the person who paid this FOR the user (e.g. "Rony paid for my lunch"). No account is used; the user now owes them. Leave account empty.'),
  to_account: z.string().optional().describe('Transfers only: destination account name.'),
  category: z.string().describe(`${NAME('Category')} Must match the type; "Parent > Child" is accepted.`),
  tags: z.array(z.string()).optional().describe('Tag names.'),
  person: z.string().optional().describe('Person name: who was paid, or who paid you. For a friend who paid for the user, use paid_by instead.'),
  note: z.string().optional(),
  shares: z
    .array(z.object({ person: z.string().describe('Person name.'), amount: z.number().positive() }))
    .optional()
    .describe("Expenses only: friends' shares (money each owes you)."),
}

const partSchema = z.object({
  title: z.string().optional(),
  amount: z.number().positive(),
  category: z.string().describe(NAME('Category')),
  tags: z.array(z.string()).optional(),
  person: z.string().optional(),
})

/** Changes to an SMS before it is saved; all by name, like add_transactions. */
const smsChanges = {
  title: z.string().optional(),
  type: z.enum(['expense', 'income', 'transfer']).optional().describe('Only when the suggestion has it wrong.'),
  category: z.string().optional().describe(NAME('Category')),
  account: z.string().optional().describe(`${NAME('Account')} Only when the SMS was matched to the wrong account.`),
  to_account: z.string().optional().describe('Transfers only: destination account name.'),
  tags: z.array(z.string()).optional(),
  person: z.string().nullable().optional().describe('Person name; null clears the suggested one.'),
  note: z.string().optional(),
  amount: z.number().positive().optional().describe('Only when the bank amount is wrong.'),
  date: z.string().optional().describe(`Only when the bank time is wrong. ${DATE}`),
  shares: z
    .array(z.object({ person: z.string(), amount: z.number().positive() }))
    .optional()
    .describe("Expenses only: friends' shares (money each owes you)."),
  parts: z.array(partSchema).optional().describe('Save as a split: 2+ parts adding up to the SMS amount.'),
}

const smsEditSchema = z.object({ id: z.string(), transaction_id: z.string().optional(), ...smsChanges })

type PikaTool = {
  name: string
  description: string
  parameters: z.ZodRawShape
  handler: (args: Record<string, unknown>, req: PayloadRequest) => Promise<{ content: { type: 'text'; text: string }[] }>
}

const tools: PikaTool[] = [
  {
    name: 'get_context',
    description:
      "Call this FIRST. Returns the user's current local date/time and timezone, currency, and every account, category (grouped by type and parent), tag and person with ids. Use these names in other tools; never guess ids.",
    parameters: {},
    handler: (_: Record<string, unknown>, req: PayloadRequest) =>
      run(req, async (user) => contextForModel(await loadContext(req.payload, user))),
  },
  {
    name: 'add_transactions',
    description: `Add 1–${MAX_BATCH} transactions in one call. Use names for account/category/tags/person and LOCAL dates. Each item is checked against existing transactions; a likely duplicate is not saved unless allow_duplicate is true. Use dry_run to preview. Returns a result per item (created / duplicate / error with the reason).`,
    parameters: {
      transactions: z
        .array(z.object({ ...txFields, allow_duplicate: z.boolean().optional() }))
        .min(1)
        .max(MAX_BATCH),
      dry_run: z.boolean().optional().describe('Check and preview without saving.'),
    },
    handler: (args: Record<string, unknown>, req: PayloadRequest) =>
      run(req, (user) => addTransactions(req.payload, user, args as { transactions: AddItem[]; dry_run?: boolean })),
  },
  {
    name: 'update_transactions',
    description: `Change 1–${MAX_BATCH} transactions by id (from search_transactions). Only the fields given change. Names and LOCAL dates as in add_transactions; person: "" or paid_by: "" clears it.`,
    parameters: {
      transactions: z
        .array(
          z.object({
            id: z.string(),
            title: txFields.title.optional(),
            amount: txFields.amount.optional(),
            date: txFields.date.optional(),
            type: txFields.type.optional(),
            account: txFields.account,
            paid_by: txFields.paid_by,
            to_account: txFields.to_account,
            category: z.string().optional().describe(NAME('Category')),
            tags: txFields.tags,
            person: txFields.person,
            note: txFields.note,
            shares: txFields.shares,
          }),
        )
        .min(1)
        .max(MAX_BATCH),
    },
    handler: (args: Record<string, unknown>, req: PayloadRequest) =>
      run(req, (user) => updateTransactions(req.payload, user, args as { transactions: UpdateItem[] })),
  },
  {
    name: 'delete_transactions',
    description: `Delete 1–${MAX_BATCH} transactions by id. Confirm with the user first.`,
    parameters: { ids: z.array(z.string()).min(1).max(MAX_BATCH) },
    handler: (args: Record<string, unknown>, req: PayloadRequest) =>
      run(req, (user) => deleteTransactions(req.payload, user, args as { ids: string[] })),
  },
  {
    name: 'search_transactions',
    description:
      "Find transactions and total them. 'query' matches title, note, category/tag/person/account names and exact amounts. Filters take names and LOCAL dates. Returns totals over ALL matches (count, spent, received, average), spending by month, and one page of rows (local times, names).",
    parameters: {
      query: z.string().optional(),
      type: z.enum(['expense', 'income', 'transfer']).optional(),
      categories: z.array(z.string()).optional().describe('Category names; a parent name includes its subcategories.'),
      tags: z.array(z.string()).optional(),
      people: z.array(z.string()).optional(),
      accounts: z.array(z.string()).optional(),
      date_from: z.string().optional().describe('Local date "YYYY-MM-DD", inclusive.'),
      date_to: z.string().optional().describe('Local date "YYYY-MM-DD", inclusive.'),
      amount_min: z.number().optional(),
      amount_max: z.number().optional(),
      sort: z.enum(['newest', 'oldest', 'highest', 'lowest']).optional(),
      limit: z.number().int().min(1).max(100).optional().describe('Rows per page (default 25).'),
      page: z.number().int().min(1).optional(),
    },
    handler: (args: Record<string, unknown>, req: PayloadRequest) =>
      run(req, (user) => searchTransactions(req.payload, user, args as SearchArgs)),
  },
  {
    name: 'get_overview',
    description:
      "This month at a glance: total balance, income, expenses, surplus, insights (what's unusual) and budget progress. Good for 'how am I doing?'.",
    parameters: {},
    handler: (_: Record<string, unknown>, req: PayloadRequest) => run(req, (user) => getOverview(req.payload, user)),
  },
  {
    name: 'get_balances',
    description: 'Balance of every account, and people with money outstanding (owes_you / you_owe).',
    parameters: {},
    handler: (_: Record<string, unknown>, req: PayloadRequest) => run(req, (user) => getBalances(req.payload, user)),
  },
  {
    name: 'sms_queue',
    description: [
      'Bank SMS captured on the phone, for review. Each pending SMS carries a suggestion (title, category, tags, person; sometimes a split).',
      "action 'list': SMS by status (default pending; or confirmed/dismissed/duplicate/all), newest first, optional local from/to dates, page.",
      "'confirm': save as a transaction. One SMS: id + any changes. Many: items [{id, ...changes}] (each SMS its own changes) or ids [...] to accept each suggestion as is; up to 50.",
      'Changes are by name: title, type, category, account, to_account (transfers), tags, person (null clears), note, amount, date (local), shares (expenses), parts (save as a split; must add up to the SMS amount).',
      "'split': one SMS into parts. 'dismiss': not a transaction (id or ids). 'duplicate': the SMS repeats a transaction already saved (id + transaction_id, or items [{id, transaction_id}]; find it with search_transactions).",
      "'undo': reverse an auto-confirmed SMS (id or ids): its transaction is deleted and the SMS is pending again.",
      'Many-SMS calls report each SMS separately: one failure does not stop the rest.',
    ].join(' '),
    parameters: {
      action: z.enum(['list', 'confirm', 'split', 'dismiss', 'duplicate', 'undo']),
      status: z.enum([...SMS_STATUSES, 'all']).optional().describe("list: which SMS (default 'pending')."),
      from: z.string().optional().describe(`list: received on/after this local date. ${DATE}`),
      to: z.string().optional().describe(`list: received on/before this local date. ${DATE}`),
      limit: z.number().int().min(1).max(50).optional(),
      page: z.number().int().min(1).optional(),
      id: z.string().optional().describe('One SMS id from list.'),
      ids: z.array(z.string()).max(MAX_SMS_BATCH).optional().describe('Many SMS ids (confirm as suggested, dismiss, undo).'),
      items: z.array(smsEditSchema).max(MAX_SMS_BATCH).optional().describe('confirm: [{id, ...changes}]. duplicate: [{id, transaction_id}].'),
      transaction_id: z.string().optional().describe('duplicate: the saved transaction this SMS repeats.'),
      ...smsChanges,
    },
    handler: (args: Record<string, unknown>, req: PayloadRequest) =>
      run(req, (user) => smsQueue(req.payload, user, args as SmsQueueArgs)),
  },
  {
    name: 'split_transaction',
    description:
      'Split a saved transaction (id from search_transactions) into parts by name; parts must add up to its amount. It stays as the first part; the rest are new transactions with the same date and account.',
    parameters: { id: z.string(), parts: z.array(partSchema).min(2) },
    handler: (args: Record<string, unknown>, req: PayloadRequest) =>
      run(req, (user) => splitTransactionByName(req.payload, user, args as { id: string; parts: any[] })),
  },
  {
    name: 'get_person',
    description:
      'One person in full: whether they owe the user or the user owes them (owes_you / you_owe), shared payments they have not fully paid back yet (open_shares, with transaction ids and what is left), totals and recent transactions. Use before recording a payback, to see which share it settles.',
    parameters: {
      person: z.string().describe(NAME('Person')),
      recent: z.number().int().min(1).max(50).optional().describe('How many recent transactions (default 10).'),
    },
    handler: (args: Record<string, unknown>, req: PayloadRequest) =>
      run(req, (user) => getPerson(req.payload, user, args as { person: string; recent?: number })),
  },
  {
    name: 'budgets',
    description:
      "Monthly spending limits per expense category (a parent category's budget includes its subcategories). action 'list': this month's spent / left / status for each. 'set': create or change the limit for a category (active false pauses it). 'remove': delete it.",
    parameters: {
      action: z.enum(['list', 'set', 'remove']),
      category: z.string().optional().describe(`${NAME('Category')} Expense categories only. Required for set/remove.`),
      amount: z.number().positive().optional().describe('set: monthly limit.'),
      active: z.boolean().optional().describe('set: false pauses the budget without deleting it.'),
    },
    handler: (args: Record<string, unknown>, req: PayloadRequest) => run(req, (user) => manageBudgets(req.payload, user, args as BudgetArgs)),
  },
]

/**
 * One log line per call (tool, action, batch size, duration, outcome), so a call a client
 * reports as failed can be matched to what the server did.
 */
export const pikaTools: PikaTool[] = tools.map((tool) => ({
  ...tool,
  handler: async (args, req) => {
    const started = Date.now()
    const batch = [args.items, args.ids, args.transactions].find(Array.isArray) as unknown[] | undefined
    const meta = { msg: 'mcp tool', tool: tool.name, action: args.action, items: batch?.length, user: req.user?.id }
    try {
      const res = await tool.handler(args, req)
      const text = res.content[0]?.text ?? ''
      const error = text.startsWith('{"error"') ? (JSON.parse(text) as { error: string }).error : undefined
      req.payload?.logger?.info({ ...meta, ms: Date.now() - started, bytes: text.length, ok: !error, ...(error ? { error } : {}) })
      return res
    } catch (e) {
      req.payload?.logger?.error({ ...meta, ms: Date.now() - started, ok: false, error: (e as Error)?.message })
      throw e
    }
  },
}))

