import type { CollectionConfig } from 'payload'
import { isAdmin } from '../access/isAdmin'
import { PUSH_KINDS } from '../utilities/push/send'

/**
 * Every push attempt (all kinds: scheduled, triggered, admin campaigns), written by
 * sendPush. A row with a `key` is also a send-once claim for the scheduler and the
 * balance trigger: `key` is unique, so claiming it is the lock (utilities/push/log.ts).
 *
 * Read-only, admins only. No FCM tokens and no notification text beyond the title.
 */
export const PushLog: CollectionConfig = {
  slug: 'push-log',
  labels: { singular: 'Push log', plural: 'Push log' },
  admin: {
    useAsTitle: 'tag',
    defaultColumns: ['createdAt', 'kind', 'title', 'user', 'status', 'devices', 'sent', 'failed', 'openedAt', 'errorCodes'],
    listSearchableFields: ['title', 'tag'],
    group: 'Push notifications',
    description: 'Every push sent: scheduled, triggered and campaigns. Read-only.',
  },
  defaultSort: '-createdAt',
  access: {
    create: () => false,
    read: isAdmin,
    update: () => false,
    delete: isAdmin,
  },
  fields: [
    { name: 'user', type: 'relationship', relationTo: 'users', required: true, index: true, admin: { readOnly: true } },
    { name: 'kind', type: 'select', options: [...PUSH_KINDS], required: true, index: true, admin: { readOnly: true } },
    /** The FCM `tag` sent (what the phone replaces by). */
    { name: 'tag', type: 'text', admin: { readOnly: true } },
    { name: 'title', type: 'text', admin: { readOnly: true } },
    {
      name: 'status',
      type: 'select',
      index: true,
      options: [
        { label: 'Sent', value: 'sent' },
        { label: 'Failed', value: 'failed' },
        { label: 'No devices', value: 'no-devices' },
        { label: 'Sending', value: 'pending' },
        { label: 'Skipped (shown on the phone)', value: 'skipped' },
      ],
      admin: { readOnly: true },
    },
    {
      type: 'row',
      fields: [
        { name: 'devices', type: 'number', admin: { readOnly: true } },
        { name: 'sent', type: 'number', admin: { readOnly: true } },
        { name: 'failed', type: 'number', admin: { readOnly: true } },
      ],
    },
    /** Distinct FCM error codes, comma separated. */
    { name: 'errorCodes', type: 'text', admin: { readOnly: true } },
    { name: 'campaign', type: 'relationship', relationTo: 'push-campaigns', index: true, admin: { readOnly: true } },
    /**
     * First time the notification was tapped on a phone (POST /api/push/opened). Filter
     * "Opened exists" in the list for the opened ones. Silent kinds (sms_sync) are never opened.
     */
    {
      name: 'openedAt',
      label: 'Opened',
      type: 'date',
      index: true,
      admin: { readOnly: true, date: { pickerAppearance: 'dayAndTime' } },
    },
    /**
     * `<userId>:<dedupe id>` while this row claims a send-once push (`…:digest-2026-12-28`);
     * cleared when the claim is given back for a retry.
     */
    { name: 'key', type: 'text', unique: true, index: true, admin: { readOnly: true, position: 'sidebar' } },
  ],
}
