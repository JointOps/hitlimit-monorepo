import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import express from 'express'
import type { AddressInfo } from 'net'
import { hitlimit } from '../../src/index.js'
import { describeLeakyBucket } from './leaky.suite.js'

describeLeakyBucket({
  describe, it, expect, beforeEach, afterEach,
  fakeTimers: (now) => { vi.useFakeTimers({ now }) },
  advance: async (ms) => { await vi.advanceTimersByTimeAsync(ms) },
  timerCount: () => vi.getTimerCount(),
  realTimers: () => { vi.useRealTimers() }
})

it('express: requests that arrive together reach the handler one per interval', async () => {
  const app = express()
  app.use(hitlimit({ limit: 10, window: '1s', algorithm: 'leaky-bucket', queue: true, key: () => 'k' }))
  const times: number[] = []
  app.get('/', (_req, res) => { times.push(Date.now()); res.send('ok') })
  const server = app.listen(0)
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
    const replies = await Promise.all(Array.from({ length: 5 }, () => fetch(url)))
    expect(replies.map(r => r.status)).toEqual([200, 200, 200, 200, 200])
    for (let i = 1; i < 5; i++) expect(times[i] - times[0]).toBeGreaterThanOrEqual(i * 100 - 20)
  } finally {
    server.close()
  }
})
