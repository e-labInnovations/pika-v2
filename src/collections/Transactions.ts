import type {
  CollectionAfterChangeHook,
  CollectionAfterDeleteHook,
  CollectionBeforeChangeHook,
  CollectionBeforeDeleteHook,
  CollectionConfig,
  RelationshipFieldSingleValidation,
  Where,
} from 'payload'
import type { User, Transaction } from '../payload-types'
import { isNotSystem } from '../access/isNotSystem'
import { isAdminOrOwn } from '../access/isAdminOrOwn'
import { setUserOnCreate } from '../hooks/setUserOnCreate'
import { userField } from '../fields'
import { ValidationError, validations } from 'payload'
import { scheduleTitleEmbedding, invalidateUserHistoryCache } from '../utilities/ai/user-history'
import { applyPaidBy } from '../utilities/paidBy'
import { isFromApp, queueBalanceCheck, queueTransactionPush } from '../utilities/push/triggers'

/**
 * Validate the destination account for transfers
 * - Destination account is required for transfers
 * - Destination account must differ from the source account
 */
/**
 * Embed the transaction title for later MiniLM-based category prediction,
 * and invalidate the user's in-memory history cache so the next prediction
 * picks up the fresh row. Fire-and-forget — never block the write response.
 */
const extractPromptId: CollectionBeforeChangeHook = ({ data, req, operation }) => {
  if (operation !== 'create') return data
  // REST clients: pass promptId in the request body
  // GraphQL clients: pass promptId via X-Prompt-Id header (GraphQL input types are strict)
  const promptId = (data as any).promptId ?? req.headers?.get?.('x-prompt-id') ?? (req.headers as any)?.['x-prompt-id']
  if (promptId) {
    req.context = { ...req.context, promptId }
    delete (data as any).promptId
  }
  return data
}

const afterCreateLinkPrompt: CollectionAfterChangeHook = ({ doc, req, operation }) => {
  if (operation !== 'create') return
  const promptId = req.context?.promptId
  if (!promptId) return
  req.payload.update({
    collection: 'ai-prompts',
    id: promptId as string,
    data: { transaction: doc.id },
    overrideAccess: true,
  }).catch(() => {})
}

const afterChangeEmbedTitle: CollectionAfterChangeHook = ({
  doc,
  previousDoc,
  req,
  context,
}) => {
  const userId = typeof doc.user === 'string' ? doc.user : doc.user?.id
  if (userId) invalidateUserHistoryCache(String(userId))

  if ((context as any)?.skipEmbeddingHook) return

  const titleChanged = doc.title !== previousDoc?.title
  if (!titleChanged) return

  // Schedule async — do not await. Errors are swallowed inside.
  scheduleTitleEmbedding(req.payload, doc.id, String(userId), doc.type, doc.title).catch(() => {})
}

const idOf = (v: unknown): string | null =>
  v == null ? null : String(typeof v === 'object' ? (v as { id: string }).id : v)

/** Fields that move an account's balance. */
const BALANCE_FIELDS = ['amount', 'type', 'date', 'account', 'toAccount', 'deletedAt'] as const

/**
 * Server push (utilities/push/triggers): a transaction added anywhere but the phone,
 * and a balance that stops agreeing with the bank. Queued to run after the request,
 * never awaited, never throws. `context.skipPush` turns both off (seeds, scripts).
 */
const afterChangePush: CollectionAfterChangeHook = ({ doc, previousDoc, operation, req, context }) => {
  if (context?.skipPush) return
  try {
    const userId = idOf(doc.user)
    if (!userId) return
    if (operation === 'create' && !isFromApp(req, context) && doc.source !== 'sms' && doc.source !== 'import') {
      queueTransactionPush(req.payload, userId, String(doc.id))
    }
    // The SMS pipeline's own changes are shown on the phone by its ingest call.
    if (context?.fromApp) return
    const moved =
      operation === 'create' ||
      BALANCE_FIELDS.some((f) => JSON.stringify(idOf(doc[f]) ?? doc[f] ?? null) !== JSON.stringify(idOf(previousDoc?.[f]) ?? previousDoc?.[f] ?? null))
    if (moved) {
      queueBalanceCheck(req.payload, userId, [
        idOf(doc.account),
        idOf(doc.toAccount),
        idOf(previousDoc?.account),
        idOf(previousDoc?.toAccount),
      ])
    }
  } catch (e) {
    req.payload.logger.warn(`Push trigger failed: ${(e as Error).message}`)
  }
}

const afterDeletePush: CollectionAfterDeleteHook = ({ doc, req, context }) => {
  if (context?.skipPush || context?.fromApp) return
  const userId = idOf(doc?.user)
  if (userId) queueBalanceCheck(req.payload, userId, [idOf(doc.account), idOf(doc.toAccount)])
}

const validateToAccount: CollectionBeforeChangeHook = async ({ data, operation, originalDoc }) => {
  const type = data?.type ?? (operation === 'update' ? originalDoc?.type : undefined)
  if (type === 'transfer') {
    const account = data?.account ?? originalDoc?.account
    const toAccount = data?.toAccount ?? originalDoc?.toAccount
    const errors: { message: string; path: string }[] = []
    if (!toAccount)
      errors.push({ message: 'Destination account is required for transfers.', path: 'toAccount' })
    if (toAccount && account && String(toAccount) === String(account))
      errors.push({
        message: 'Destination account must differ from the source account.',
        path: 'toAccount',
      })
    if (errors.length) throw new ValidationError({ errors })
  }
  return data
}

/**
 * Links and the title embedding point at the transaction with required columns that
 * are set to NULL on delete, so Postgres refuses to delete a transaction that still
 * has any. Remove them first, in the same database transaction.
 */
const deleteDependents: CollectionBeforeDeleteHook = async ({ req, id }) => {
  await req.payload.delete({
    collection: 'transaction-embeddings',
    where: { transaction: { equals: id } },
    req,
  })
  await req.payload.delete({
    collection: 'transaction-links',
    where: { or: [{ from: { equals: id } }, { to: { equals: id } }] },
    req,
  })
}

// Stored as text to preserve decimal precision (e.g. "1234.5600")
const validateAmount = (value: string | null | undefined) => {
  if (!value) return 'Amount is required'
  if (!/^\d+(\.\d{1,4})?$/.test(value))
    return 'Amount must be a positive number with up to 4 decimal places'
  return true
}

// Whole ten-thousandths, so share sums compare exactly
const toUnits = (v: unknown) => Math.round((parseFloat(String(v ?? '')) || 0) * 10000)

/**
 * Shares split an expense with friends: each entry is money that person owes you until
 * they pay it back. Only expenses can have shares, each person once, and together they
 * cannot exceed the amount (what is left is your own share).
 */
const validateShares: CollectionBeforeChangeHook = async ({ data, operation, originalDoc }) => {
  const shares = (data?.shares ?? (operation === 'update' ? originalDoc?.shares : undefined)) as
    | { person?: unknown; amount?: string }[]
    | undefined
  if (!shares?.length) return data

  const type = data?.type ?? originalDoc?.type
  const amount = data?.amount ?? originalDoc?.amount
  const errors: { message: string; path: string }[] = []
  if (type !== 'expense') errors.push({ message: 'Only expenses can be split into shares.', path: 'shares' })

  const people = shares.map((s) => String(typeof s.person === 'object' && s.person ? (s.person as { id: string }).id : s.person))
  if (new Set(people).size !== people.length)
    errors.push({ message: 'Each person can have only one share.', path: 'shares' })

  const total = shares.reduce((sum, s) => sum + toUnits(s.amount), 0)
  if (total > toUnits(amount))
    errors.push({ message: 'Shares add up to more than the amount.', path: 'shares' })

  if (errors.length) throw new ValidationError({ errors })
  return data
}

/** "Paid by a friend": no account, checked against the stored row on updates. */
const validatePaidBy: CollectionBeforeChangeHook = async ({ data, originalDoc }) => {
  if (!data) return data
  const errors = applyPaidBy(data, originalDoc)
  if (errors.length) throw new ValidationError({ errors })
  return data
}

export const Transactions: CollectionConfig = {
  slug: 'transactions',
  trash: true,
  admin: {
    useAsTitle: 'title',
    defaultColumns: ['title', 'amount', 'type', 'date', 'account', 'paidBy', 'user'],
    group: 'Pika',
  },
  access: {
    create: isNotSystem,
    read: isAdminOrOwn,
    update: isAdminOrOwn,
    delete: isAdminOrOwn,
  },
  hooks: {
    beforeChange: [extractPromptId, setUserOnCreate, validateToAccount, validateShares, validatePaidBy],
    afterChange: [afterCreateLinkPrompt, afterChangeEmbedTitle, afterChangePush],
    beforeDelete: [deleteDependents],
    afterDelete: [afterDeletePush],
  },
  fields: [
    userField,
    {
      name: 'aiAssistant',
      type: 'ui',
      admin: {
        components: {
          Field: '@/components/admin/AITransactionPanel#AITransactionPanel',
        },
      },
    },
    {
      name: 'title',
      type: 'text',
      required: true,
    },
    {
      name: 'amount',
      type: 'text',
      required: true,
      validate: validateAmount,
    },
    {
      // `amount` is text (exact decimals), which the database compares as text ("900" >
      // "7000"). This is its number, kept in step on every save, for filtering and
      // sorting by amount.
      name: 'amountValue',
      type: 'number',
      index: true,
      admin: { hidden: true },
      access: { create: () => false, update: () => false },
      hooks: {
        beforeChange: [
          ({ siblingData, originalDoc }) => {
            const raw = siblingData?.amount ?? originalDoc?.amount
            const n = Number(raw)
            return raw != null && raw !== '' && Number.isFinite(n) ? n : null
          },
        ],
      },
    },
    {
      name: 'date',
      type: 'date',
      required: true,
      admin: {
        date: {
          pickerAppearance: 'dayAndTime',
          timeFormat: 'HH:mm',
          timeIntervals: 15,
          displayFormat: 'MMM d, yyyy HH:mm',
        },
      },
    },
    {
      name: 'type',
      type: 'select',
      options: [
        { label: 'Income', value: 'income' },
        { label: 'Expense', value: 'expense' },
        { label: 'Transfer', value: 'transfer' },
      ],
      required: true,
    },
    {
      name: 'category',
      type: 'relationship',
      relationTo: 'categories',
      required: true,
      validate: (async (value, { req, siblingData, id, operation }) => {
        if (!value) return true
        const category = await req.payload.findByID({
          collection: 'categories',
          id: value as string,
          depth: 0,
        })
        if (!category.parent)
          return 'Only child categories can be used. Please select a subcategory.'
        let txType = (siblingData as { type?: Transaction['type'] })?.type
        if (!txType && operation === 'update' && id) {
          const existing = await req.payload.findByID({
            collection: 'transactions',
            id: id as string,
            depth: 0,
          })
          txType = existing?.type as Transaction['type'] | undefined
        }
        if (txType && category.type !== txType)
          return `Category type must match transaction type. Expected "${txType}", got "${category.type}".`
        return true
      }) as RelationshipFieldSingleValidation,
      admin: {
        components: {
          Field: '@/components/admin/CategoryPickerField#CategoryPickerField',
        },
      },
      filterOptions: async ({ user, req, data }) => {
        if (!user) return true
        const u = user as User
        if (u.role === 'admin') return data?.type ? { type: { equals: data.type } } : true
        const found = await req.payload.find({
          collection: 'users',
          where: { role: { equals: 'system' } },
          limit: 100,
          depth: 0,
        })
        const sysIds = found.docs.map((u) => u.id)
        const ownerFilter = {
          or: [{ user: { equals: user.id } }, ...(sysIds.length ? [{ user: { in: sysIds } }] : [])],
        }
        if (!data?.type) return ownerFilter
        return { and: [ownerFilter, { type: { equals: data.type } }] } as Where
      },
    },
    {
      name: 'account',
      type: 'relationship',
      relationTo: 'accounts',
      // Required unless a friend paid (see paidBy). A custom validate replaces Payload's
      // default one, so a chosen account still goes through it: that check is what keeps
      // the account to the user's own (filterOptions).
      validate: (async (value, options) => {
        if (!value) {
          const d = options.data as Partial<Transaction> | undefined
          return d?.type === 'expense' && d?.paidBy ? true : 'Choose an account, or who paid.'
        }
        const self = Transactions.fields.find((f) => 'name' in f && f.name === 'account')
        return validations.relationship(value, { ...(self as object), ...options } as never)
      }) as RelationshipFieldSingleValidation,
      filterOptions: ({ user, data }) => {
        if (!user) return false
        if (data?.toAccount)
          return {
            and: [{ user: { equals: user.id } }, { id: { not_equals: data.toAccount } }],
          } as Where
        return { user: { equals: user.id } } as Where
      },
      admin: {
        condition: (data) => !data?.paidBy,
        components: {
          Field: '@/components/admin/AccountPickerField#AccountPickerField',
        },
      },
    },
    {
      name: 'toAccount',
      type: 'relationship',
      relationTo: 'accounts',
      filterOptions: ({ user, data }) => {
        if (!user) return false
        if (data?.account)
          return {
            and: [{ user: { equals: user.id } }, { id: { not_equals: data.account } }],
          } as Where
        return { user: { equals: user.id } } as Where
      },
      admin: {
        condition: (data) => data?.type === 'transfer',
        description: 'Destination account for transfers',
        components: {
          Field: '@/components/admin/AccountPickerField#AccountPickerField',
        },
      },
    },
    {
      name: 'person',
      type: 'relationship',
      relationTo: 'people',
      filterOptions: ({ user }) => {
        if (!user) return false
        return { user: { equals: user.id } }
      },
      admin: {
        condition: (data) => data?.type !== 'transfer',
      },
    },
    {
      name: 'paidBy',
      type: 'relationship',
      relationTo: 'people',
      index: true,
      filterOptions: ({ user }) => {
        if (!user) return false
        return { user: { equals: user.id } }
      },
      admin: {
        condition: (data) => data?.type === 'expense',
        description: 'Someone else paid this for you. You now owe them; no account is used.',
      },
    },
    {
      name: 'shares',
      type: 'array',
      admin: {
        condition: (data) => data?.type === 'expense',
        description:
          "Friends' shares of this payment. Each share is money that person owes you until they pay it back.",
      },
      fields: [
        {
          name: 'person',
          type: 'relationship',
          relationTo: 'people',
          required: true,
          filterOptions: ({ user }) => {
            if (!user) return false
            return { user: { equals: user.id } }
          },
        },
        {
          name: 'amount',
          type: 'text',
          required: true,
          validate: validateAmount,
        },
      ],
    },
    {
      // Your own part of the payment: the amount minus friends' shares
      name: 'myShare',
      type: 'number',
      virtual: true,
      admin: { readOnly: true, hidden: true },
      hooks: {
        afterRead: [
          ({ siblingData }) => {
            const shares = (siblingData?.shares ?? []) as { amount?: string }[]
            const left = toUnits(siblingData?.amount) - shares.reduce((s, x) => s + toUnits(x.amount), 0)
            return left / 10000
          },
        ],
      },
    },
    {
      name: 'tags',
      type: 'relationship',
      relationTo: 'tags',
      hasMany: true,
      admin: {
        components: {
          Field: '@/components/admin/TagPickerField#TagPickerField',
        },
      },
      filterOptions: async ({ user, req }) => {
        if (!user) return true
        const u = user as User
        if (u.role === 'admin') return true
        const found = await req.payload.find({
          collection: 'users',
          where: { role: { equals: 'system' } },
          limit: 100,
          depth: 0,
        })
        const sysIds = found.docs.map((u) => u.id)
        return {
          or: [{ user: { equals: user.id } }, ...(sysIds.length ? [{ user: { in: sysIds } }] : [])],
        }
      },
    },
    {
      name: 'attachments',
      type: 'relationship',
      relationTo: 'media',
      hasMany: true,
      filterOptions: ({ user }) => {
        if (!user) return false
        return { user: { equals: user.id } }
      },
    },
    {
      name: 'note',
      type: 'textarea',
    },
    {
      name: 'isActive',
      type: 'checkbox',
      defaultValue: true,
    },
    {
      name: 'source',
      type: 'select',
      options: [
        { label: 'Manual', value: 'manual' },
        { label: 'SMS', value: 'sms' },
        { label: 'AI', value: 'ai' },
        { label: 'Import', value: 'import' },
      ],
      admin: { position: 'sidebar', description: 'How this transaction was created. Empty for older entries.' },
    },
    {
      name: 'externalRef',
      type: 'text',
      index: true,
      admin: {
        position: 'sidebar',
        description: 'Bank reference (UPI/IMPS ref) from the SMS or statement. Used to avoid adding the same payment twice.',
      },
    },
    {
      name: 'outgoingLinks',
      type: 'join',
      collection: 'transaction-links',
      on: 'from',
      admin: {
        description: 'Links where this transaction is the source (e.g. this repaid another)',
      },
    },
    {
      name: 'incomingLinks',
      type: 'join',
      collection: 'transaction-links',
      on: 'to',
      admin: {
        description: 'Links where this transaction is the target (e.g. others repaid this)',
      },
    },
  ],
}
