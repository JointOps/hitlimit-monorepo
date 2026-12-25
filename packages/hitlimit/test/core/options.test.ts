import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { describeOptions } from './options.suite.js'

describeOptions({
  describe, it, expect, beforeEach, afterEach,
  setNow: (ms) => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(ms) },
  realTime: () => { vi.useRealTimers() }
})
