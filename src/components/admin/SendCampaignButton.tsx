'use client'

import React, { useState } from 'react'
import { Button, toast, useConfig, useDocumentInfo, useFormFields, useFormModified } from '@payloadcms/ui'

/**
 * "Send now" on a push campaign (sidebar). Calls POST /api/push-campaigns/:id/send,
 * which claims the campaign and sends it in the background; the page then reloads to
 * show the status and counters. The server refuses a second send (409). A sent
 * campaign where some phones failed offers "Retry failed" (the same endpoint).
 */
export default function SendCampaignButton() {
  const { id } = useDocumentInfo()
  const modified = useFormModified()
  const status = useFormFields(([fields]) => fields.status?.value as string | undefined)
  const failed = useFormFields(([fields]) => Number(fields.failed?.value ?? 0))
  const {
    config: { routes, serverURL },
  } = useConfig()
  const [busy, setBusy] = useState(false)

  // A sent campaign with failures can be sent again: only the phones it missed get it.
  const retry = status === 'sent' && failed > 0
  const sendable = !!id && !modified && (status === 'draft' || status === 'scheduled' || status === 'failed' || retry)
  const note = !id
    ? 'Save the campaign first.'
    : modified
      ? 'Save your changes first.'
      : status === 'sending'
        ? 'Sending… reload to see progress.'
        : retry
          ? `${failed} phone${failed === 1 ? '' : 's'} failed. Retry sends again only to those it did not reach.`
          : status === 'sent'
            ? 'Already sent. Duplicate it to send again.'
            : status === 'failed'
              ? 'Sends again to everyone it did not reach.'
              : 'Sends to the audience right away.'

  const send = async () => {
    if (!sendable || busy) return
    if (!window.confirm(retry ? 'Send again to those it did not reach?' : 'Send this notification now?')) return
    setBusy(true)
    try {
      const res = await fetch(`${serverURL ?? ''}${routes.api}/push-campaigns/${id}/send`, {
        method: 'POST',
        credentials: 'include',
      })
      const body = await res.json().catch(() => null)
      if (!res.ok) throw new Error(body?.errors?.[0]?.message || `Failed (${res.status})`)
      toast.success('Sending started.')
      // The form holds the old status; load the document again.
      window.setTimeout(() => window.location.reload(), 800)
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div style={{ marginBottom: 'var(--base)' }}>
      <Button buttonStyle="primary" size="medium" disabled={!sendable || busy} onClick={send} margin={false}>
        {busy ? 'Sending…' : retry ? 'Retry failed' : 'Send now'}
      </Button>
      <div style={{ fontSize: 12, opacity: 0.7, marginTop: 6 }}>{note}</div>
    </div>
  )
}
