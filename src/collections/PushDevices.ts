import type { CollectionConfig } from 'payload'
import { isAdminOrOwn } from '../access/isAdminOrOwn'
import { ownRecordsOnly } from '../access/ownRecordsOnly'
import { forgetPushDevices } from '../utilities/push/send'

const userOf = (v: unknown): string | null =>
  v == null ? null : String(typeof v === 'object' ? (v as { id: string }).id : v)

/**
 * Phones that receive server push (FCM), one row per FCM token. Rows are only
 * written by POST/DELETE /api/push/register (endpoints/push.ts); a token FCM reports
 * as gone is dropped by sendPush.
 */
export const PushDevices: CollectionConfig = {
  slug: 'push-devices',
  admin: {
    useAsTitle: 'appVersion',
    defaultColumns: ['user', 'platform', 'appVersion', 'lastSeenAt'],
    group: 'System',
  },
  access: {
    create: () => false,
    // Admins see every phone (campaign audiences, support); others only their own.
    read: isAdminOrOwn,
    update: () => false,
    delete: ownRecordsOnly,
  },
  // sendPush/triggers cache whether a user has a phone; any change here (a token
  // moving between users included) makes them look again.
  hooks: {
    afterChange: [
      ({ doc, previousDoc }) => {
        forgetPushDevices(userOf(doc?.user))
        forgetPushDevices(userOf(previousDoc?.user))
      },
    ],
    afterDelete: [({ doc }) => forgetPushDevices(userOf(doc?.user))],
  },
  fields: [
    { name: 'user', type: 'relationship', relationTo: 'users', required: true, index: true },
    { name: 'token', type: 'text', required: true, unique: true, index: true, admin: { readOnly: true } },
    { name: 'platform', type: 'text', defaultValue: 'android' },
    { name: 'appVersion', type: 'text' },
    { name: 'lastSeenAt', type: 'date', admin: { date: { pickerAppearance: 'dayAndTime' } } },
  ],
}
