import type { CollectionBeforeChangeHook, CollectionConfig, FieldAccess, PayloadHandler } from 'payload'
import { APIError } from 'payload'
import { isAdmin } from '../access/isAdmin'
import { resolveUser } from '../access/isUser'
import { CAMPAIGN_IMAGE_TYPES, PATH_PATTERN, claimCampaign, startCampaignRun } from '../utilities/push/campaigns'
import { pushConfigured } from '../utilities/push/send'

/**
 * Admin push campaigns (FCM kind `announcement`). The admin writes the message and
 * picks the audience, then either presses "Send now" (POST
 * /api/push-campaigns/:id/send) or sets status "scheduled" with a time; the push
 * scheduler (every 5 minutes) sends it once due. Sending, sent and failed are the
 * server's to set. See utilities/push/campaigns.ts.
 */

const EDITABLE = ['draft', 'scheduled'] as const
const LOCKED = ['sending', 'sent'] as const

/** Set by the server only: the Local API (overrideAccess) writes them. */
const systemOnly: { create: FieldAccess; update: FieldAccess } = { create: () => false, update: () => false }

const guard: CollectionBeforeChangeHook = async ({ data, originalDoc, operation, context, req }) => {
  if (context.campaignSystem) return data
  const prev = (originalDoc?.status as string | undefined) ?? 'draft'
  if (operation === 'update' && (LOCKED as readonly string[]).includes(prev)) {
    throw new APIError(
      'This campaign was sent (or is sending) and can no longer be changed. Duplicate it to send a new one; if some phones failed, "Send now" retries just those.',
      400,
      null,
      true,
    )
  }
  const next = (data.status as string | undefined) ?? prev
  if (operation === 'create') {
    // A duplicate of a sent one starts over as a draft.
    if (!(EDITABLE as readonly string[]).includes(next)) data.status = 'draft'
  } else if (next !== prev && !(EDITABLE as readonly string[]).includes(next)) {
    throw new APIError('Status can only be set to Draft or Scheduled. Use "Send now" to send.', 400, null, true)
  }
  if (data.status === 'scheduled' && !data.scheduledAt) {
    throw new APIError('Pick a time in "Scheduled at" to schedule this campaign.', 400, null, true)
  }
  const image = data.image && typeof data.image === 'object' ? (data.image as { id: string }).id : data.image
  if (image) {
    const media = await req.payload.findByID({ collection: 'media', id: String(image), depth: 0, req }).catch(() => null)
    if (!media || !CAMPAIGN_IMAGE_TYPES.includes(String(media.mimeType))) {
      throw new APIError('The picture must be a JPEG, PNG, WebP or GIF image.', 400, null, true)
    }
  }
  return data
}

/**
 * POST /api/push-campaigns/:id/send  (admin)
 * Claims the campaign (draft, scheduled, failed, or sent with failures → sending)
 * and sends it in the background; answers 202 at once. A second click finds it
 * sending: 409. Sent again, it reaches only users without a copy yet (per-user claims).
 */
export const sendCampaignHandler: PayloadHandler = async (req) => {
  if (resolveUser(req.user)?.role !== 'admin') return Response.json({ errors: [{ message: 'Forbidden' }] }, { status: 403 })
  const id = String(req.routeParams?.id ?? '')
  const campaign = await req.payload.findByID({ collection: 'push-campaigns', id, depth: 0, user: req.user, overrideAccess: false }).catch(() => null)
  if (!campaign) return Response.json({ errors: [{ message: 'Campaign not found' }] }, { status: 404 })
  if (!pushConfigured()) {
    return Response.json({ errors: [{ message: 'Push is not configured on this server (FIREBASE_SERVICE_ACCOUNT).' }] }, { status: 400 })
  }
  if (!(await claimCampaign(req.payload, id, ['draft', 'scheduled', 'failed', 'sent']))) {
    const message =
      campaign.status === 'sent' ? 'This campaign already reached every phone it could.' : `This campaign is already ${campaign.status}.`
    return Response.json({ errors: [{ message }] }, { status: 409 })
  }
  void startCampaignRun(req.payload, id)
  return Response.json({ ok: true, status: 'sending' }, { status: 202 })
}

export const PushCampaigns: CollectionConfig = {
  slug: 'push-campaigns',
  labels: { singular: 'Push campaign', plural: 'Push campaigns' },
  admin: {
    useAsTitle: 'title',
    defaultColumns: ['title', 'status', 'audience', 'scheduledAt', 'sent', 'failed', 'opened', 'sentAt'],
    group: 'Push notifications',
    description: 'Send a notification to some users, a role or everyone. Save, then "Send now", or schedule it.',
  },
  defaultSort: '-createdAt',
  access: {
    create: isAdmin,
    read: isAdmin,
    update: isAdmin,
    delete: isAdmin,
  },
  hooks: { beforeChange: [guard] },
  endpoints: [{ path: '/:id/send', method: 'post', handler: sendCampaignHandler }],
  fields: [
    { name: 'title', type: 'text', required: true, maxLength: 100 },
    { name: 'body', label: 'Text', type: 'textarea', required: true, maxLength: 500 },
    {
      name: 'image',
      label: 'Picture',
      type: 'upload',
      relationTo: 'media',
      filterOptions: { mimeType: { in: CAMPAIGN_IMAGE_TYPES } },
      admin: { description: 'Optional. Shown big when the notification is expanded (2:1 looks best).' },
    },
    {
      name: 'url',
      label: 'Opens',
      type: 'text',
      defaultValue: '/',
      required: true,
      validate: (v: unknown) =>
        typeof v === 'string' && PATH_PATTERN.test(v.trim()) ? true : 'An in-app path starting with "/", e.g. / or /sms (no https://, no host).',
      admin: { description: 'In-app path opened on tap: / (home), /sms, /transactions, /settings/reminders…' },
    },
    {
      name: 'audience',
      type: 'select',
      required: true,
      defaultValue: 'users',
      options: [
        { label: 'Chosen users', value: 'users' },
        { label: 'Everyone with a role', value: 'role' },
        { label: 'All users', value: 'all' },
      ],
    },
    {
      name: 'users',
      type: 'relationship',
      relationTo: 'users',
      hasMany: true,
      filterOptions: { role: { not_equals: 'system' } },
      admin: { condition: (data) => data?.audience === 'users' },
      validate: (v: unknown, { siblingData }: { siblingData: Record<string, unknown> }) =>
        siblingData?.audience !== 'users' || (Array.isArray(v) && v.length > 0) ? true : 'Choose at least one user.',
    },
    {
      name: 'role',
      type: 'select',
      options: [
        { label: 'User', value: 'user' },
        { label: 'Admin', value: 'admin' },
      ],
      admin: { condition: (data) => data?.audience === 'role' },
      validate: (v: unknown, { siblingData }: { siblingData: Record<string, unknown> }) =>
        siblingData?.audience !== 'role' || !!v ? true : 'Choose a role.',
    },
    {
      name: 'sendNow',
      type: 'ui',
      admin: { position: 'sidebar', components: { Field: '@/components/admin/SendCampaignButton#default' } },
    },
    {
      name: 'status',
      type: 'select',
      required: true,
      defaultValue: 'draft',
      index: true,
      options: [
        { label: 'Draft', value: 'draft' },
        { label: 'Scheduled', value: 'scheduled' },
        { label: 'Sending', value: 'sending' },
        { label: 'Sent', value: 'sent' },
        { label: 'Failed', value: 'failed' },
      ],
      // Only Draft and Scheduled can be chosen; the others are shown when the server set them.
      filterOptions: ({ options, data }) =>
        options.filter((o) => {
          const v = typeof o === 'string' ? o : o.value
          return (EDITABLE as readonly string[]).includes(v) || v === data?.status
        }),
      admin: { position: 'sidebar', description: 'Scheduled: sent by the scheduler (every 5 minutes) once "Scheduled at" has passed.' },
    },
    {
      name: 'scheduledAt',
      type: 'date',
      index: true,
      admin: { position: 'sidebar', date: { pickerAppearance: 'dayAndTime' } },
    },
    { name: 'targetedUsers', type: 'number', access: systemOnly, admin: { position: 'sidebar', readOnly: true, description: 'Users in the audience.' } },
    { name: 'devices', type: 'number', access: systemOnly, admin: { position: 'sidebar', readOnly: true, description: 'Phones the push was offered to.' } },
    { name: 'sent', type: 'number', access: systemOnly, admin: { position: 'sidebar', readOnly: true } },
    { name: 'failed', type: 'number', access: systemOnly, admin: { position: 'sidebar', readOnly: true } },
    {
      name: 'opened',
      type: 'number',
      access: systemOnly,
      admin: { position: 'sidebar', readOnly: true, description: 'Users who tapped the notification (from the push log).' },
    },
    { name: 'sentAt', type: 'date', access: systemOnly, admin: { position: 'sidebar', readOnly: true, date: { pickerAppearance: 'dayAndTime' } } },
    { name: 'lastError', type: 'textarea', access: systemOnly, admin: { position: 'sidebar', readOnly: true } },
  ],
}
