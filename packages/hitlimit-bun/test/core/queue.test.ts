import { describe, it, expect, beforeEach, afterEach, jest, setSystemTime } from 'bun:test'
import { describeQueue } from './queue.suite'

const flush = async () => { for (let i = 0; i < 50; i++) await Promise.resolve() }

describeQueue({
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
