import { describe, it, expect, afterEach } from 'bun:test'
import { Hono } from 'hono'
import { upgradeWebSocket, websocket } from 'hono/bun'
import { limitMessages } from '../../src/ws'
import { limitMessages as limitHono } from '../../src/hono'
import { connect, describeMessages, type EchoServer } from './messages.suite'

const t = { describe, it, expect, afterEach }
const show = (data: any) => typeof data === 'string' ? data : `<${data.byteLength} bytes>`

async function start(options: any, data: any = undefined): Promise<EchoServer> {
  const seen: string[] = []
  const server = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    fetch(req, server) { return server.upgrade(req, { data } as any) ? undefined : new Response('no', { status: 400 }) },
    websocket: limitMessages<any>(options, {
      message(ws, message) { seen.push(show(message)); ws.send(message) },
      close(_ws, code) { seen.push(`close:${code}`) }
    })
  })
  return { url: `ws://127.0.0.1:${server.port}/`, seen, stop: () => server.stop(true) }
}

describeMessages(t, { name: 'Bun.serve', start, create: options => limitMessages(options, { message() {} }), text: message => typeof message === 'string' ? message : Buffer.from(message).toString() })

describeMessages(t, {
  name: 'Hono on Bun',
  async start(options) {
    const seen: string[] = []
    const app = new Hono()
    app.get('/', upgradeWebSocket(limitHono(options, () => ({
      onMessage(event: any, ws: any) { seen.push(show(event.data)); ws.send(event.data) },
      onClose(event: any) { seen.push(`close:${event.code}`) }
    }))))
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: app.fetch, websocket })
    return { url: `ws://127.0.0.1:${server.port}/`, seen, stop: () => server.stop(true) }
  },
  create: options => limitHono(options, () => ({})),
  text: message => typeof message === 'string' ? message : Buffer.from(message).toString()
})

describe('Bun.serve: limitMessages', () => {
  it('key reads ws.data; the other handlers and settings are kept', async () => {
    const calls: string[] = []
    const handlers = limitMessages<{ user: string }>({ limit: 1, key: ws => ws.data.user }, {
      open() { calls.push('open') },
      message(_ws, message) { calls.push(String(message)) },
      drain() {},
      maxPayloadLength: 1234
    })
    expect([typeof handlers.drain, handlers.maxPayloadLength]).toEqual(['function', 1234])
    let user = 0
    const server = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      fetch(req, server) { return server.upgrade(req, { data: { user: `u${user++}` } }) ? undefined : new Response('no') },
      websocket: handlers
    })
    const [a, b] = [await connect(`ws://127.0.0.1:${server.port}/`), await connect(`ws://127.0.0.1:${server.port}/`)]
    for (const [name, client] of [['a', a], ['b', b]] as const) { client.send(name); client.send(name) }
    await Bun.sleep(60)
    expect(calls.sort()).toEqual(['a', 'b', 'open', 'open'])
    server.stop(true)
  })

  it('trustProxy needs the upgrade request, which the handlers do not get: a ConfigError', () => {
    expect(() => limitMessages({ trustProxy: 1 } as any, { message() {} })).toThrow('trustProxy')
  })
})
