import { describe, it, expect, beforeEach, afterEach, setSystemTime } from 'bun:test'
import { describeOptions } from './options.suite'

describeOptions({
  describe, it, expect, beforeEach, afterEach,
  setNow: (ms) => { setSystemTime(ms) },
  realTime: () => { setSystemTime() }
})
