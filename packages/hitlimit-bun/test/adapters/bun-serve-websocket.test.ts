// A Bun.serve handler returns undefined after server.upgrade(req) hands the connection to
// the WebSocket handlers. The limiter must pass that through: no headers to add, nothing to refund.
import { describe, it, expect } from 'bun:test'
import { hitlimit } from '../../src/index'
import type { BunHitLimitOptions } from '../../src/index'

async function echo(options: BunHitLimitOptions): Promise<{ result: string; errors: string[]; plain: Response; limiter: ReturnType<typeof hitlimit> }> {
  const errors: string[] = []
  const limiter = hitlimit(options, (req, server: any) => {
    if (req.headers.get('upgrade') === 'websocket' && server.upgrade(req)) return undefined as unknown as Response
    return new Response('plain')
  })
  const server = Bun.serve({
    port: 0,
    fetch: limiter,
    websocket: { message(ws, message) { ws.send('echo:' + message) } },
    error(error) { errors.push(error.message); return new Response('error', { status: 500 }) }
  })
  try {
    const ws = new WebSocket(`ws://localhost:${server.port}/`)
    const result = await new Promise<string>((resolve) => {
      ws.onopen = () => ws.send('hi')
      ws.onmessage = (message) => { resolve(String(message.data)); ws.close() }
      ws.onerror = () => resolve('ws error')
      ws.onclose = (event) => resolve('closed ' + event.code)
      setTimeout(() => resolve('timeout'), 2000)
    })
    const plain = await fetch(`http://localhost:${server.port}/`)
    await plain.text()
    return { result, errors, plain, limiter }
  } finally {
    server.stop(true)
  }
}

describe('Bun.serve: a WebSocket upgrade passes through the limiter', () => {
  it('simple path (default headers)', async () => {
    const { result, errors, plain } = await echo({ limit: 10 })
    expect(result).toBe('echo:hi')
    expect(errors).toEqual([])
    // the upgrade was counted; plain responses still get their headers
    expect(plain.headers.get('ratelimit-remaining')).toBe('8')
  })

  it('full path (tiers)', async () => {
    const { result, errors, plain } = await echo({ key: () => 'k', tiers: { free: { limit: 10 } }, tier: () => 'free' })
    expect(result).toBe('echo:hi')
    expect(errors).toEqual([])
    expect(plain.headers.get('ratelimit-remaining')).toBe('8')
  })

  it('full path with skipFailedRequests: the upgrade is not settled (and not refunded)', async () => {
    const { result, errors, limiter } = await echo({ key: () => 'k', limit: 10, skipFailedRequests: true, skipSuccessfulRequests: false })
    expect(result).toBe('echo:hi')
    expect(errors).toEqual([])
    expect((await limiter.get('k'))!.remaining).toBe(8)
  })
})
