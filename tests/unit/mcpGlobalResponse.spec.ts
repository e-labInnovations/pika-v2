import { NextResponse } from 'next/server'
import { describe, expect, it } from 'vitest'

// The MCP SDK's StreamableHTTPServerTransport builds a Hono request listener.
// Unpatched, that swaps globalThis.Response for Hono's class, after which every
// NextResponse fails Next's `instanceof Response` check ("No response is
// returned from route handler"), breaking /auth/callback until a restart.
describe('MCP transport keeps the global Response', () => {
  it('NextResponse is still a Response after creating an MCP transport', async () => {
    const before = globalThis.Response
    const { StreamableHTTPServerTransport } = await import(
      '@modelcontextprotocol/sdk/server/streamableHttp.js'
    )
    new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
    expect(globalThis.Response).toBe(before)
    expect(NextResponse.redirect('https://example.test/') instanceof Response).toBe(true)
  })
})
