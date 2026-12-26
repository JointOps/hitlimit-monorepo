/**
 * The limiter behind the board on the landing page: hitlimit's own Web adapter and memory
 * store, bundled from this repository and running in the visitor's browser.
 */
import { createHitLimit } from '@joint-ops/hitlimit/web'

export const LIMIT = 100
export type Algorithm = 'fixed-window' | 'sliding-window' | 'token-bucket'

const make = (algorithm: Algorithm) =>
  createHitLimit({ limit: LIMIT, window: '10s', algorithm, key: () => 'visitor' })

export type Limiter = ReturnType<typeof make>
const limiters = new Map<Algorithm, Limiter>()

export function limiterFor(algorithm: Algorithm): Limiter {
  let limiter = limiters.get(algorithm)
  if (!limiter) limiters.set(algorithm, (limiter = make(algorithm)))
  return limiter
}
