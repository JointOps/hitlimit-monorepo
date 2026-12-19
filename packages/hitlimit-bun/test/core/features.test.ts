import { describe, it, expect, beforeEach, afterEach, setSystemTime } from 'bun:test'
import { describeFeatures } from './features.suite'

describeFeatures({
  describe, it, expect, beforeEach, afterEach,
  setNow: (ms) => { setSystemTime(ms) },
  realTime: () => { setSystemTime() }
})
