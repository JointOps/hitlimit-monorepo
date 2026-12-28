import type { HitLimitStore } from '@joint-ops/hitlimit-types'

/**
 * On a store made of several stores: runs `run` on each of them and waits for all. Rejects
 * only when it failed on every one. `penalty` and `reward` use it, because how many points
 * a key can take or get back differs between stores whose counts differ.
 */
export const EVERY_MEMBER = Symbol.for('hitlimit.everyMember')

export type EveryMember = (run: (member: HitLimitStore) => Promise<void>) => Promise<void>

export const everyMember = (store: HitLimitStore): EveryMember | undefined =>
  (store as { [EVERY_MEMBER]?: EveryMember })[EVERY_MEMBER]
