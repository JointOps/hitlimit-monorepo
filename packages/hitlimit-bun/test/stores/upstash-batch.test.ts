import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'bun:test'
import { describeUpstashBatch } from './upstash-batch.suite'

describeUpstashBatch({ describe, it, expect, beforeAll, afterAll, beforeEach })
