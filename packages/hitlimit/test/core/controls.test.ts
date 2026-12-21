import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { describeControls } from './controls.suite.js'

describeControls({
  describe, it, expect, beforeEach, afterEach,
  setNow: (ms) => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(ms) },
  realTime: () => { vi.useRealTimers() }
})
