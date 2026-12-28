import type { CollectionConfig } from 'payload'
import { isAdminOrOwn } from '../access/isAdminOrOwn'
import { isNotSystem } from '../access/isNotSystem'
import { setUserOnCreate } from '../hooks/setUserOnCreate'
import { userField } from '../fields'

/**
 * "Not duplicates" / "Keep" answers from Settings → Clean up, so the same suggestion
 * isn't offered again (utilities/cleanup). One row per answer:
 * - transactions: these transactions are separate payments (every pair among `ids`)
 * - categories: these two categories are meant to be separate
 * - unused-category: keep this category even though it is rarely used
 *
 * A collection rather than a JSON field on user-settings: answers pile up over time,
 * and each is its own small row the user can see and remove in the admin panel.
 */
export const DuplicateDismissals: CollectionConfig = {
  slug: 'duplicate-dismissals',
  admin: {
    useAsTitle: 'kind',
    defaultColumns: ['kind', 'ids', 'user', 'createdAt'],
    group: 'Pika',
  },
  access: {
    create: isNotSystem,
    read: isAdminOrOwn,
    update: isAdminOrOwn,
    delete: isAdminOrOwn,
  },
  hooks: { beforeChange: [setUserOnCreate] },
  fields: [
    { ...userField, index: true },
    {
      name: 'kind',
      type: 'select',
      required: true,
      defaultValue: 'transactions',
      options: [
        { label: 'Transactions', value: 'transactions' },
        { label: 'Categories', value: 'categories' },
        { label: 'Unused category', value: 'unused-category' },
      ],
    },
    {
      name: 'ids',
      type: 'json',
      required: true,
      admin: { description: 'Transaction or category ids this answer is about.' },
    },
  ],
  timestamps: true,
}
