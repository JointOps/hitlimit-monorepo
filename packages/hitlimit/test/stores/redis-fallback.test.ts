// `fallback` against a real Redis outage: a throwaway Redis container (never the shared
// docker-compose ones) is stopped while requests keep coming, then started again.
// Skipped when the docker CLI or the redis:7-alpine image is not available.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawnSync } from 'child_process'
import net from 'net'
import type { AddressInfo } from 'net'
import express from 'express'
import request from 'supertest'
import { hitlimit } from '../../src/index.js'
import { redisStore } from '../../src/stores/redis.js'
import type { HitLimitLogger, HitLimitStore } from '@joint-ops/hitlimit-types'

const docker = (...args: string[]) => spawnSync('docker', args, { encoding: 'utf8', timeout: 60_000 })
const available = (() => {
  const version = docker('version', '--format', '{{.Server.Version}}')
  if (version.status !== 0) return false
  return docker('image', 'inspect', 'redis:7-alpine').status === 0
})()

const name = `hitlimit-fallback-smoke-${process.pid}`

async function freePort(): Promise<number> {
  const server = net.createServer()
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  await new Promise<void>(resolve => server.close(() => resolve()))
  return port
}

async function redisReady(port: number): Promise<void> {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    const ok = await new Promise<boolean>(resolve => {
      const socket = net.connect(port, '127.0.0.1')
      socket.setTimeout(500, () => { socket.destroy(); resolve(false) })
      socket.once('error', () => resolve(false))
      socket.once('close', () => resolve(false))
      socket.once('connect', () => socket.write('PING\r\n'))
      socket.once('data', (data) => { socket.destroy(); resolve(data.toString().startsWith('+PONG')) })
    })
    if (ok) return
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error('throwaway Redis did not start')
}

describe.skipIf(!available)('fallback: real Redis outage (throwaway container)', () => {
  let port = 0
  let store: HitLimitStore

  beforeAll(async () => {
    port = await freePort()
    const run = docker('run', '-d', '--name', name, '-p', `127.0.0.1:${port}:6379`, 'redis:7-alpine')
    if (run.status !== 0) throw new Error(run.stderr)
    await redisReady(port)
    store = redisStore({ url: `redis://127.0.0.1:${port}`, timeout: 300 })
  }, 60_000)

  afterAll(async () => {
    try { await store?.shutdown?.() } catch { /* the container may be gone */ }
    docker('rm', '-f', name)
  }, 60_000)

  it('keeps limiting on the fallback while Redis is down, and moves back when it returns', async () => {
    const events: Array<[string, string]> = []
    const logger: HitLimitLogger = {
      debug() {}, error() {},
      info: (message) => { events.push(['info', message]) },
      warn: (message) => { events.push(['warn', message]) }
    }
    const app = express()
    app.use(hitlimit({ key: () => 'smoke', limit: 3, window: '1m', store, fallback: true, fallbackRetry: 300, logger }))
    app.get('/', (_req, res) => { res.send('ok') })
    const get = () => request(app).get('/')

    const first = await get()
    expect(first.status).toBe(200)
    expect(first.headers['ratelimit-remaining']).toBe('2')

    expect(docker('stop', '-t', '0', name).status).toBe(0)

    // Counted on the in-process fallback, which starts from zero
    const started = Date.now()
    const outage = [await get(), await get(), await get(), await get()]
    expect(outage.map(r => r.status)).toEqual([200, 200, 200, 429])
    // Only the first request waited for the Redis timeout; the circuit skipped Redis after that
    expect(Date.now() - started).toBeLessThan(2000)
    expect(events.filter(([, message]) => message === 'hitlimit: store failed, counting on the fallback store')).toHaveLength(1)
    expect(events.some(([, message]) => message === 'hitlimit: store error')).toBe(false)

    expect(docker('start', name).status).toBe(0)
    await redisReady(port)
    await new Promise(resolve => setTimeout(resolve, 400))

    // Back on Redis, which still holds the count from before the outage (1): this is the 2nd
    let back = await get()
    // ioredis may need a moment to reconnect; the probe then fails once more and retries
    for (let i = 0; i < 20 && back.headers['ratelimit-remaining'] !== '1'; i++) {
      await new Promise(resolve => setTimeout(resolve, 350))
      back = await get()
    }
    expect(back.status).toBe(200)
    expect(back.headers['ratelimit-remaining']).toBe('1')
    expect(events.filter(([, message]) => message === 'hitlimit: store recovered, counting on it again')).toHaveLength(1)
  }, 60_000)
})
