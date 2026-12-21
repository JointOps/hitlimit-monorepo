import { describe, it, expect, beforeEach, afterEach, setSystemTime } from 'bun:test'
import { describeControls } from './controls.suite'

describeControls({
  describe, it, expect, beforeEach, afterEach,
  setNow: (ms) => { setSystemTime(ms) },
  realTime: () => { setSystemTime() }
})
