// Shared tests for the background schema setup of the SQL and MongoDB stores (tables or
// indexes created from the constructor). The test framework is passed in so the Node
// (vitest) and Bun (bun:test) packages run this exact file.
//
// The setup must never raise an unhandled rejection (the database may be unreachable at
// start-up), must make the calls that wait for a failed attempt reject (so onStoreError or
// a fallback store handles them), and must be tried again by the next call, one attempt at
// a time, instead of failing until the process restarts.
import type { HitLimitStore } from '@joint-ops/hitlimit-types'
import type { TestApi } from './cost-peek.suite.js'

/** Shared with a stub driver: its schema statements fail while `down` is set. */
export interface SetupState {
  down: boolean
  /** schema statements that failed (each failed attempt stops at its first one) */
  failed: number
  /** schema statements that succeeded */
  succeeded: number
}

export interface SetupRetryCase {
  name: string
  /** A store over a stub driver whose schema statements follow `state`; queries return no rows. */
  stub: (state: SetupState) => HitLimitStore
  /**
   * A store over the real driver pointed at a closed port, and a function that closes the
   * driver afterwards. Optional.
   */
  unreachable?: () => { store: HitLimitStore; close: () => Promise<void> | void }
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** Records unhandled rejections from the moment it is called until `stop()`. */
function watchUnhandled(): { reasons: unknown[]; stop: () => void } {
  const reasons: unknown[] = []
  const onUnhandled = (reason: unknown) => { reasons.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  return { reasons, stop: () => { process.off('unhandledRejection', onUnhandled) } }
}

export function describeSetupRetry(t: TestApi, c: SetupRetryCase): void {
  const { describe, it, expect } = t

  describe(`${c.name}: background schema setup`, () => {
    it('a failed setup raises no unhandled rejection, rejects the waiting calls, and the next call retries', async () => {
      const unhandled = watchUnhandled()
      const state: SetupState = { down: true, failed: 0, succeeded: 0 }
      const store = c.stub(state)
      try {
        // the constructor's attempt fails with nobody waiting for it
        await sleep(20)
        expect(state.failed).toBe(1)
        expect(unhandled.reasons).toEqual([])

        // concurrent calls share one new attempt, and all reject with its error
        const settled = await Promise.allSettled(Array.from({ length: 5 }, () => store.isBanned!('k')))
        expect(settled.map(s => s.status)).toEqual(Array(5).fill('rejected'))
        expect(state.failed).toBe(2)

        // the database is back: the next call sets the schema up and works
        state.down = false
        expect(await store.isBanned!('k')).toBe(false)
        const statements = state.succeeded
        expect(statements).toBeGreaterThan(0)
        // and the setup is not run again
        expect(await store.isBanned!('k')).toBe(false)
        expect(state.succeeded).toBe(statements)
        expect(state.failed).toBe(2)

        await sleep(20)
        expect(unhandled.reasons).toEqual([])
      } finally {
        unhandled.stop()
        await store.shutdown?.()
      }
    })

    if (c.unreachable) {
      const unreachable = c.unreachable
      it('against a closed port: no unhandled rejection, and calls reject', async () => {
        const unhandled = watchUnhandled()
        const { store, close } = unreachable()
        try {
          // give the constructor's attempt time to fail with nobody waiting for it
          await sleep(600)
          expect(unhandled.reasons).toEqual([])
          await expect(store.isBanned!('k')).rejects.toBeDefined()
          await sleep(20)
          expect(unhandled.reasons).toEqual([])
        } finally {
          unhandled.stop()
          await store.shutdown?.()
          await close()
        }
      }, 15_000)
    }
  })
}
