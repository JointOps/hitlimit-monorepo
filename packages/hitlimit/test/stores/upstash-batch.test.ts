import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { describeUpstashBatch } from './upstash-batch.suite.js'

describeUpstashBatch({ describe, it, expect, beforeAll, afterAll, beforeEach })
