// How many promise turns a check takes on the memory store. Each one costs time on every
// request, and unlike a speed measurement the number is exact. The test framework is passed
// in so the Node (vitest) and Bun (bun:test) packages run this exact file.
import type { HitLimitOptions } from '@joint-ops/hitlimit-types'
import { resolveConfig } from '../../src/core/config.js'
import { checkLimit } from '../../src/core/limiter.js'
import { memoryStore } from '../../src/stores/memory.js'

export interface TurnsTestApi {
  describe: (name: string, fn: () => void) => void
  it: (name: string, fn: () => Promise<void> | void) => void
  expect: any
}

const base = { limit: 100, window: '1m' }

/** The turns each took in 2.0.0. A new option must not make the others wait longer. */
const IN_2_0_0: Array<[name: string, turns: number, options: HitLimitOptions<any>]> = [
  ['no options', 3, base],
  ['a cost', 6, { ...base, cost: 5 }],
  ['a cost function', 7, { ...base, cost: () => 5 }],
  ['limits', 11, { limits: [{ limit: 100, window: '1s' }, { limit: 1000, window: '1m' }] }],
  ['queue', 6, { ...base, queue: true }],
  ['sliding window', 6, { ...base, algorithm: 'sliding-window' }],
  ['token bucket', 6, { ...base, algorithm: 'token-bucket' }],
  ['ban', 4, { ...base, ban: { threshold: 5, duration: '1h' } }],
  ['tiers', 4, { window: '1m', tiers: { a: { limit: 100 } }, tier: () => 'a' }],
  ['group', 3, { ...base, group: 'g' }],
  ['a group function', 4, { ...base, group: () => 'g' }],
  ['skipFailedRequests', 3, { ...base, skipFailedRequests: true }],
  ['fallback', 3, { ...base, fallback: 'memory' }]
]

export function describeTurns({ describe, it, expect }: TurnsTestApi): void {
  describe('promise turns per check', () => {
    for (const [name, most, options] of IN_2_0_0) {
      it(`${name}: no more than in 2.0.0 (${most})`, async () => {
        const store = memoryStore()
        const config = resolveConfig(options, store, () => 'client')
        let allowed: boolean | undefined
        checkLimit(config, {}).then(result => { allowed = result.allowed })
        let turns = 0
        while (allowed === undefined && turns < 100) {
          turns++
          await null
        }
        await store.shutdown?.()
        expect(allowed).toBe(true)
        expect(turns).toBeLessThanOrEqual(most)
      })
    }
  })
}
