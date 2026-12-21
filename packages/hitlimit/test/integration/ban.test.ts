import { describe, it, expect, afterEach, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import { hitlimit } from '../../src/index.js'
import { memoryStore } from '../../src/stores/memory.js'
import { sqliteStore } from '../../src/stores/sqlite.js'
import type { HitLimitStore } from '@joint-ops/hitlimit-types'

const stores: Array<[string, () => HitLimitStore]> = [
  ['memory', () => memoryStore()],
  ['sqlite', () => sqliteStore()]
]

describe.each(stores)('ban on the %s store', (_name, makeStore) => {
  let store: HitLimitStore | undefined

  afterEach(() => {
    vi.useRealTimers()
    store?.shutdown?.()
    store = undefined
  })

  function app(s: HitLimitStore) {
    const a = express()
    a.use(hitlimit({ store: s, limit: 1, window: '1m', key: () => 'client', ban: { threshold: 1, duration: '10m' } }))
    a.get('/', (_req, res) => res.send('OK'))
    return a
  }

  it('reports the remaining ban time, not the full duration from now', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    store = makeStore()
    const a = app(store)

    expect((await request(a).get('/')).status).toBe(200)
    const banning = await request(a).get('/')
    expect(banning.status).toBe(429)
    expect(banning.headers['x-ratelimit-ban']).toBe('true')
    // The request that triggers the ban already reports the ban, not the hit window.
    expect(Number(banning.headers['retry-after'])).toBe(600)

    vi.setSystemTime(new Date('2026-01-01T00:04:00Z'))
    const banned = await request(a).get('/')
    expect(banned.status).toBe(429)
    expect(banned.headers['x-ratelimit-ban']).toBe('true')
    const retryAfter = Number(banned.headers['retry-after'])
    expect(retryAfter).toBeGreaterThanOrEqual(359)
    expect(retryAfter).toBeLessThanOrEqual(361)
    const banEnd = Date.parse('2026-01-01T00:10:00Z')
    expect(Number(banned.headers['ratelimit-reset'])).toBe(Math.ceil(banEnd / 1000))
    expect(Number(banned.headers['x-ratelimit-ban-expires'])).toBe(Math.ceil(banEnd / 1000))
  })

  it('lets the client back in once the ban has expired', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    store = makeStore()
    const a = app(store)

    await request(a).get('/')
    expect((await request(a).get('/')).status).toBe(429)

    vi.setSystemTime(new Date('2026-01-01T00:10:01Z'))
    const after = await request(a).get('/')
    expect(after.status).toBe(200)
    expect(after.headers['x-ratelimit-ban']).toBeUndefined()
  })

  it('does not count hits or violations while banned', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    store = makeStore()
    const a = app(store)

    await request(a).get('/')
    await request(a).get('/') // banned
    for (let i = 0; i < 5; i++) {
      expect((await request(a).get('/')).status).toBe(429)
    }

    // Ban over and the hit window long gone: a fresh start, one request allowed.
    vi.setSystemTime(new Date('2026-01-01T00:10:01Z'))
    const res = await request(a).get('/')
    expect(res.status).toBe(200)
    expect(res.headers['ratelimit-remaining']).toBe('0')
  })
})
