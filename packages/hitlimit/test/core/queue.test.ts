import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { describeQueue } from './queue.suite.js'

describeQueue({
  describe, it, expect, beforeEach, afterEach,
  fakeTimers: (now) => { vi.useFakeTimers({ now }) },
  advance: async (ms) => { await vi.advanceTimersByTimeAsync(ms) },
  timerCount: () => vi.getTimerCount(),
  realTimers: () => { vi.useRealTimers() }
})
