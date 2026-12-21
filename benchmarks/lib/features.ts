/**
 * Feature variants for the `features` suite: the same limiter with one 2.0 option switched
 * on, measured against the default configuration on the same store. hitlimit only; these
 * numbers show what a feature costs, they are not a comparison with another library.
 *
 * Every variant allows every request (the limits leave far more room than the benchmark
 * uses), so the allowed path is what is timed:
 * - default:  limit 1,000,000 per minute (the core benchmarks' configuration)
 * - cost:     cost: 5 with limit 5,000,000 (a static cost)
 * - cost-fn:  cost: () => 5 with limit 5,000,000 (a cost function, decided per request)
 * - limits:   limits: [10,000,000 per second, 1,000,000 per minute] (two rules, both checked)
 * - queue:    queue: true (blocked requests would wait; none is blocked here)
 * - fallback: fallback: 'memory' (network stores; the primary store stays healthy)
 */
export const FEATURE_VARIANTS = {
  default: { label: 'Default', options: { limit: 1_000_000, window: '1m' }, setup: "limit: 1000000, window: '1m'" },
  cost: { label: 'Static cost', options: { limit: 5_000_000, window: '1m', cost: 5 }, setup: "cost: 5, limit: 5000000, window: '1m'" },
  'cost-fn': { label: 'Cost function', options: { limit: 5_000_000, window: '1m', cost: () => 5 }, setup: "cost: () => 5, limit: 5000000, window: '1m'" },
  limits: {
    label: 'Two limits',
    options: { limits: [{ limit: 10_000_000, window: '1s' }, { limit: 1_000_000, window: '1m' }] },
    setup: "limits: [{ limit: 10000000, window: '1s' }, { limit: 1000000, window: '1m' }]"
  },
  queue: { label: 'Queue', options: { limit: 1_000_000, window: '1m', queue: true }, setup: "queue: true, limit: 1000000, window: '1m'" },
  fallback: { label: 'Fallback store', options: { limit: 1_000_000, window: '1m', fallback: 'memory' }, setup: "fallback: 'memory', limit: 1000000, window: '1m'" }
} as const

export type FeatureId = keyof typeof FEATURE_VARIANTS
