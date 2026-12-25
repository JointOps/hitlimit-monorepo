import { describe, it, expect, afterEach } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { WebSocket as Client, WebSocketServer } from 'ws'
import { serve, upgradeWebSocket } from '@hono/node-server'
import { Hono } from 'hono'
import { limitMessages } from '../../src/ws.js'
import { limitMessages as limitHono } from '../../src/hono.js'
import { connect, describeMessages, type EchoServer } from './messages.suite.js'

// The suite's client: Node has a global WebSocket only from 22 on
globalThis.WebSocket = Client as any

const t = { describe, it, expect, afterEach }
const show = (data: any, binary: boolean) => binary ? `<${data.length} bytes>` : String(data)

async function serveWs(options: any, order: 'before' | 'after' = 'before'): Promise<EchoServer & { controls: any }> {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  const seen: string[] = []
  let controls: any
  if (order === 'before') controls = limitMessages(wss, options)
  wss.on('connection', socket => {
    socket.on('message', (data, binary) => { seen.push(show(data, binary)); socket.send(data, { binary }) })
    socket.on('close', code => { seen.push(`close:${code}`) })
  })
  if (order === 'after') controls = limitMessages(wss, options)
  await new Promise(resolve => wss.once('listening', resolve))
  return {
    url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`, seen, controls,
    stop: () => new Promise<void>(resolve => { for (const s of wss.clients) s.terminate(); wss.close(() => resolve()) })
  }
}

describeMessages(t, {
  name: 'ws',
  start: options => serveWs(options),
  create: options => limitMessages(new WebSocketServer({ noServer: true }), options),
  text: message => message.toString()
})

describeMessages(t, {
  name: 'Hono on Node',
  async start(options) {
    const seen: string[] = []
    const app = new Hono()
    app.get('/', upgradeWebSocket(limitHono(options, () => ({
      onMessage(event, ws) {
        const data = event.data as string | ArrayBuffer
        seen.push(typeof data === 'string' ? data : `<${data.byteLength} bytes>`)
        ws.send(data)
      },
      onClose(event) { seen.push(`close:${event.code}`) }
    }))))
    const wss = new WebSocketServer({ noServer: true })
    const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1', websocket: { server: wss } } as any) as http.Server
    await new Promise<void>(resolve => { if (server.listening) resolve(); else server.once('listening', resolve) })
    return {
      url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/`, seen,
      stop: () => new Promise<void>(resolve => { for (const s of wss.clients) s.terminate(); server.closeAllConnections(); server.close(() => resolve()) })
    }
  },
  create: options => limitHono(options, () => ({})),
  text: message => typeof message === 'string' ? message : Buffer.from(message).toString()
})

describe('ws: limitMessages', () => {
  let server: Awaited<ReturnType<typeof serveWs>>
  afterEach(() => server.stop())

  it('works when it is called after the app added its own connection handler', async () => {
    server = await serveWs({ limit: 1 }, 'after')
    const client = await connect(server.url)
    client.send('1')
    client.send('2')
    await client.replies(1)
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(server.seen).toEqual(['1'])
  })

  it('returns get, reset, consume, penalty and reward, on the key messages use', async () => {
    server = await serveWs({ limit: 5, key: () => 'user:1' })
    const client = await connect(server.url)
    client.send('1')
    await client.replies(1)
    await server.controls.penalty('user:1', 3)
    expect((await server.controls.get('user:1')).remaining).toBe(1)
    expect((await server.controls.consume('user:1')).allowed).toBe(true)
    expect((await server.controls.consume('user:1')).allowed).toBe(false)
    await server.controls.reset('user:1')
    client.send('2')
    expect(await client.replies(2)).toEqual(['1', '2'])
  })

  it('block drops the messages of a key until reset', async () => {
    server = await serveWs({ limit: 5, key: () => 'user:1', ban: { threshold: 3, duration: '1m' } })
    const client = await connect(server.url)
    await server.controls.block('user:1', '1h')
    client.send('1')
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(server.seen).toEqual([])
    await server.controls.reset('user:1')
    client.send('2')
    expect(await client.replies(1)).toEqual(['2'])
  })

  it('key, tier and limit get the socket and the upgrade request; trustProxy reads its headers', async () => {
    server = await serveWs({ limit: (_socket: any, request: any) => Number(request.headers['x-limit']), trustProxy: 1 })
    const from = async (ip: string, limit: number) => {
      const client = new Client(server.url, { headers: { 'x-forwarded-for': ip, 'x-limit': String(limit) } })
      const got: string[] = []
      client.on('message', data => { got.push(String(data)) })
      await new Promise(resolve => client.once('open', resolve))
      return { got, send: (m: string) => client.send(m) }
    }
    const a = await from('9.9.9.1', 1)
    const b = await from('9.9.9.2', 2)
    const a2 = await from('9.9.9.1', 1)
    for (const m of ['1', '2', '3']) { a.send(m); b.send(m) }
    await new Promise(resolve => setTimeout(resolve, 60))
    a2.send('4')
    await new Promise(resolve => setTimeout(resolve, 60))
    expect([a.got, b.got, a2.got]).toEqual([['1'], ['1', '2'], []])
    expect((await server.controls.get('9.9.9.1').catch((e: Error) => e.message))).toContain('limit')
  })

  it('an error the app throws in its message handler is still the app\'s own', async () => {
    const wss = new WebSocketServer({ noServer: true })
    limitMessages(wss, { limit: 5 })
    const { EventEmitter } = await import('node:events')
    const socket = new EventEmitter() as any
    wss.emit('connection', socket, { socket: { remoteAddress: '1.1.1.1' }, headers: {} } as any)
    socket.on('message', () => { throw new Error('app') })
    expect(() => socket.emit('message', Buffer.from('x'), false)).toThrow('app')
    server = await serveWs({})
  })
})

// Compile-time checks, run by `tsc -p test/types`
export const types = (wss: WebSocketServer) => {
  limitMessages(wss, { limit: 5, cost: (message, socket, request) => Buffer.isBuffer(message) ? message.length + socket.bufferedAmount : Number(request.url), onLimit: (socket, info) => socket.close(1013, String(info.resetIn)) })
  // @ts-expect-error no headers on a socket
  limitMessages(wss, { headers: { standard: true } })
  // @ts-expect-error no queue on a socket
  limitMessages(wss, { queue: true })
  // @ts-expect-error
  limitMessages(wss, { onLimit: 'kill' })
  limitHono({ key: (_ws, c) => c.req.header('x-user') ?? 'none', onLimit: 'close' }, (c) => ({ onMessage: (event, ws) => { ws.send(c.req.path + String(event.data)) } }))
}
