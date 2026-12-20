import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { describeFallback } from './fallback.suite.js'

describeFallback({
  describe, it, expect, beforeEach, afterEach,
  setNow: (ms) => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(ms) },
  realTime: () => { vi.useRealTimers() }
})
