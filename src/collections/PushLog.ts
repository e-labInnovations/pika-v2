import type { CollectionConfig } from 'payload'
import { isAdmin } from '../access/isAdmin'

/**
 * Pushes already sent, so the scheduler (every 5 min, possibly after a restart) and
 * the balance trigger never send the same one twice. `key` is unique: claiming it
 * is the lock.
 */
export const PushLog: CollectionConfig = {
  slug: 'push-log',
  labels: { singular: 'Push log', plural: 'Push log' },
  admin: {
    useAsTitle: 'key',
    defaultColumns: ['key', 'kind', 'user', 'createdAt'],
    group: 'System',
  },
  access: {
    create: () => false,
    read: isAdmin,
    update: () => false,
    delete: isAdmin,
  },
  fields: [
    { name: 'user', type: 'relationship', relationTo: 'users', required: true, index: true },
    /** `<userId>:<dedupe id>`, e.g. `…:digest-2026-12-28`. */
    { name: 'key', type: 'text', required: true, unique: true, index: true },
    { name: 'kind', type: 'text', required: true },
    /** The FCM `tag` sent (what the phone replaces by). */
    { name: 'tag', type: 'text' },
  ],
}
