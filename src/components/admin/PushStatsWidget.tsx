import type { WidgetServerProps } from 'payload'
import type { User } from '@/payload-types'
import { PUSH_KINDS } from '@/utilities/push/send'

/**
 * Admin dashboard: push notifications in the last 7 days (sent vs failed per kind),
 * phones registered, and the latest campaigns. Admins only; Local API counts.
 */

const STATUS_COLOR: Record<string, string> = {
  draft: 'var(--theme-elevation-500)',
  scheduled: '#60a5fa',
  sending: '#fbbf24',
  sent: '#4ade80',
  failed: '#f87171',
}

const box = {
  background: 'var(--theme-elevation-50)',
  border: '1px solid var(--theme-border-color)',
  borderRadius: '0.75rem',
  padding: '1.25rem',
} as const

export default async function PushStatsWidget({ req }: WidgetServerProps) {
  const user = req.user as User | null
  if (!user || user.role !== 'admin') return null
  const { payload } = req
  const since = new Date(Date.now() - 7 * 24 * 60 * 60_000).toISOString()

  const count = async (kind: string, status: string) =>
    (
      await payload.count({
        collection: 'push-log',
        where: { and: [{ createdAt: { greater_than_equal: since } }, { kind: { equals: kind } }, { status: { equals: status } }] },
      })
    ).totalDocs

  const [rows, devices, phonesOf, campaigns] = await Promise.all([
    Promise.all(
      PUSH_KINDS.map(async (kind) => {
        const [sent, failed, none] = await Promise.all([count(kind, 'sent'), count(kind, 'failed'), count(kind, 'no-devices')])
        return { kind, sent, failed, none }
      }),
    ),
    payload.count({ collection: 'push-devices' }).then((r) => r.totalDocs),
    payload
      .find({ collection: 'push-devices', pagination: false, depth: 0, select: { user: true } })
      .then((r) => new Set(r.docs.map((d) => String(typeof d.user === 'object' ? d.user?.id : d.user))).size),
    payload.find({
      collection: 'push-campaigns',
      sort: '-updatedAt',
      limit: 5,
      depth: 0,
      select: { title: true, status: true, sent: true, failed: true, sentAt: true, scheduledAt: true },
    }),
  ])
  const max = Math.max(1, ...rows.map((r) => r.sent + r.failed))
  const totals = rows.reduce((a, r) => ({ sent: a.sent + r.sent, failed: a.failed + r.failed }), { sent: 0, failed: 0 })

  return (
    <div className="twp" style={box}>
      <h3 className="mb-1 text-base font-bold text-[var(--theme-text)]">
        Push notifications <span className="font-normal opacity-50">— last 7 days</span>
      </h3>
      <p className="mb-4 text-sm opacity-60">
        {`${totals.sent} sent · ${totals.failed} failed · ${devices} phone${devices === 1 ? '' : 's'} registered (${phonesOf} user${phonesOf === 1 ? '' : 's'})`}
      </p>

      <div className="space-y-2">
        {rows.map((r) => (
          <div key={r.kind} className="flex items-center gap-3 text-sm">
            <span className="w-28 flex-shrink-0 capitalize">{r.kind}</span>
            <div className="flex h-3 flex-1 overflow-hidden rounded-full" style={{ background: 'var(--theme-elevation-100)' }}>
              <div style={{ width: `${(r.sent / max) * 100}%`, background: '#4ade80' }} />
              <div style={{ width: `${(r.failed / max) * 100}%`, background: '#f87171' }} />
            </div>
            <span className="w-32 flex-shrink-0 text-right tabular-nums">
              <span style={{ color: '#4ade80' }}>{r.sent}</span>
              {' / '}
              <span style={{ color: r.failed ? '#f87171' : undefined }}>{r.failed}</span>
              {r.none ? <span className="opacity-50">{` · ${r.none} no phone`}</span> : null}
            </span>
          </div>
        ))}
      </div>

      <div className="mt-5 mb-2 flex items-center justify-between">
        <h4 className="text-sm font-bold">Latest campaigns</h4>
        <span className="text-sm">
          <a href="/admin/collections/push-campaigns/create">New</a>
          {' · '}
          <a href="/admin/collections/push-log">Log</a>
        </span>
      </div>
      {campaigns.docs.length === 0 ? (
        <p className="text-sm opacity-40">No campaigns yet.</p>
      ) : (
        <div className="space-y-1">
          {campaigns.docs.map((c) => (
            <a
              key={c.id}
              href={`/admin/collections/push-campaigns/${c.id}`}
              className="flex items-center gap-3 rounded-lg px-2 py-1.5 text-sm no-underline"
              style={{ background: 'var(--theme-elevation-100)', color: 'var(--theme-text)' }}
            >
              <span className="flex-1 truncate">{c.title}</span>
              <span className="tabular-nums opacity-70">{c.status === 'sent' || c.status === 'failed' ? `${c.sent ?? 0} sent · ${c.failed ?? 0} failed` : ''}</span>
              <span
                className="rounded-full px-2 py-0.5 text-xs font-semibold capitalize"
                style={{ color: STATUS_COLOR[String(c.status)] ?? 'inherit', border: `1px solid ${STATUS_COLOR[String(c.status)] ?? 'currentColor'}` }}
              >
                {c.status}
              </span>
            </a>
          ))}
        </div>
      )}
    </div>
  )
}
