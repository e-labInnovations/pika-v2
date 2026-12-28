/**
 * Next.js calls `register()` once when a server process starts (Node and Edge
 * runtimes each). Payload otherwise initialises lazily, on the first request that
 * touches it — and its `onInit` is what starts the push scheduler, so after a pm2
 * crash-restart with no traffic the 9 pm digest or the morning bills could be missed.
 *
 * Here the server asks itself for `/api/access` (the deploy health check) as soon as
 * it listens, retrying until Payload answers. That initialises Payload through the
 * normal route handlers. It deliberately does not `getPayload()` in this file:
 * instrumentation is bundled in its own webpack layer, so the Payload instance (and
 * every collection hook with it) would run on module copies separate from the ones
 * the app routes and server actions import, splitting their in-memory state (push
 * queue, caches).
 *
 * Production server only: not during `next build`, `next dev`, or tests.
 * `PAYLOAD_BOOT_WARMUP=off` disables it.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return
  if (process.env.NEXT_PHASE === 'phase-production-build') return
  if (process.env.NODE_ENV !== 'production' || process.env.VITEST) return
  if (process.env.PAYLOAD_BOOT_WARMUP === 'off') return

  const PATH = '/api/access'
  const TRIES = 60
  const GAP_MS = 2_000

  const attempt = async (n: number): Promise<void> => {
    // PORT is set by Next once the server listens (standalone server.js and `next start`).
    const port = process.env.PORT
    if (port) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}${PATH}`, { signal: AbortSignal.timeout(120_000) })
        await res.body?.cancel().catch(() => {})
        if (res.status < 500) return
      } catch {
        // Not listening yet, or still migrating: try again.
      }
    }
    if (n + 1 >= TRIES) {
      console.warn(`Boot warm-up: ${PATH} did not answer; Payload starts on the first request instead.`)
      return
    }
    setTimeout(() => void attempt(n + 1), GAP_MS).unref?.()
  }
  setTimeout(() => void attempt(0), GAP_MS).unref?.()
}
