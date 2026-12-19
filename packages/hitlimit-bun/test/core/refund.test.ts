import { describe, it, expect, beforeEach, afterEach, setSystemTime } from 'bun:test'
import { describeRefunds } from './refund.suite'

describeRefunds({
  describe, it, expect, beforeEach, afterEach,
  setNow: (ms) => { setSystemTime(ms) },
  realTime: () => { setSystemTime() }
})
