import { describe, it, expect, beforeEach, afterEach, jest, setSystemTime } from 'bun:test'
import { hitlimit } from '../../src/index'
import { describeLeakyBucket } from './leaky.suite'

const flush = async () => { for (let i = 0; i < 50; i++) await Promise.resolve() }

describeLeakyBucket({
  describe, it, expect, beforeEach, afterEach,
  fakeTimers: (now) => { jest.useFakeTimers(); setSystemTime(now) },
  // bun:test has no async timer advance: step 1 ms at a time, running promise callbacks in between
  advance: async (ms) => {
    await flush()
    for (let i = 0; i < ms; i++) { jest.advanceTimersByTime(1); await flush() }
  },
  timerCount: () => jest.getTimerCount(),
  realTimers: () => { jest.useRealTimers(); setSystemTime() }
})

it('Bun.serve: requests that arrive together reach the handler one per interval', async () => {
  const times: number[] = []
  const server = Bun.serve({
    port: 0,
    fetch: hitlimit({ limit: 10, window: '1s', algorithm: 'leaky-bucket', queue: true, key: () => 'k' }, () => {
      times.push(Date.now())
      return new Response('ok')
    })
  })
  try {
    const replies = await Promise.all(Array.from({ length: 5 }, () => fetch(server.url)))
    expect(replies.map(r => r.status)).toEqual([200, 200, 200, 200, 200])
    for (let i = 1; i < 5; i++) expect(times[i] - times[0]).toBeGreaterThanOrEqual(i * 100 - 20)
  } finally {
    server.stop(true)
  }
})
