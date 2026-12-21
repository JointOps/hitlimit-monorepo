import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { describeNative } from './native.suite.js'

describeNative({
  describe, it, expect, beforeEach, afterEach,
  setNow: (ms) => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(ms) },
  realTime: () => { vi.useRealTimers() }
})
