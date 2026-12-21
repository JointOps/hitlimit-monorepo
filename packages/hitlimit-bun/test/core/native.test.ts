import { describe, it, expect, beforeEach, afterEach, setSystemTime } from 'bun:test'
import { describeNative } from './native.suite'

describeNative({
  describe, it, expect, beforeEach, afterEach,
  setNow: (ms) => { setSystemTime(ms) },
  realTime: () => { setSystemTime() }
})
