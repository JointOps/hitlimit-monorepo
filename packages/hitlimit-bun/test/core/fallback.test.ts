import { describe, it, expect, beforeEach, afterEach, setSystemTime } from 'bun:test'
import { describeFallback } from './fallback.suite'

describeFallback({
  describe, it, expect, beforeEach, afterEach,
  setNow: (ms) => { setSystemTime(ms) },
  realTime: () => { setSystemTime() }
})
