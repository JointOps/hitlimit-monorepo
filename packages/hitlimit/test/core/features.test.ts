import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { describeFeatures } from './features.suite.js'

describeFeatures({
  describe, it, expect, beforeEach, afterEach,
  setNow: (ms) => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(ms) },
  realTime: () => { vi.useRealTimers() }
})
