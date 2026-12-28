# @joint-ops/hitlimit-types

[![npm version](https://img.shields.io/npm/v/@joint-ops/hitlimit-types.svg)](https://www.npmjs.com/package/@joint-ops/hitlimit-types)
[![license](https://img.shields.io/npm/l/@joint-ops/hitlimit-types.svg)](https://github.com/JointOps/hitlimit-monorepo/blob/main/LICENSE)

> The shared TypeScript types of [@joint-ops/hitlimit](https://www.npmjs.com/package/@joint-ops/hitlimit) (Node.js) and [@joint-ops/hitlimit-bun](https://www.npmjs.com/package/@joint-ops/hitlimit-bun) (Bun).

You rarely install this yourself: both packages depend on it and re-export the types you need for everyday use. Reach for it directly when you write a **custom store** or a **logger**, or need a type the main packages do not re-export.

```typescript
// Everyday types: import them from the package you use
import type { HitLimitOptions, HitLimitInfo, HitLimitStore, StoreResult, Algorithm, LimitRule, TrustProxy } from '@joint-ops/hitlimit'

// Store and logger internals: from this package
import type { HitWithBanResult, BucketResult, SlidingResult, HitLimitLogger } from '@joint-ops/hitlimit-types'
import { ConfigError, StoreError } from '@joint-ops/hitlimit-types'
```

## Writing a custom store

Only `hit` and `reset` are required. Each optional method unlocks more of hitlimit, and every built-in store supports every feature (MySQL runs the sliding window through `hit` + `peek`, not `hitSliding`). Use `cost`, `limits`, the sliding window or the token bucket with a store that lacks what they need, and hitlimit throws a `ConfigError` at start-up naming the method to add.

```typescript
import type { HitLimitStore, StoreResult } from '@joint-ops/hitlimit-types'

const windows = new Map<string, StoreResult>()

// A minimal fixed-window store (what 1.x stores look like): enough for the default options
const store: HitLimitStore = {
  hit(key, windowMs) {
    const now = Date.now()
    let w = windows.get(key)
    if (!w || w.resetAt <= now) windows.set(key, (w = { count: 0, resetAt: now + windowMs }))
    w.count++
    return { count: w.count, resetAt: w.resetAt }
  },
  reset(key) {
    windows.delete(key)
  }
}

app.use(hitlimit({ store }))
```

| Method or flag | Unlocks |
|----------------|---------|
| `hit(key, windowMs, limit, cost?)` + `reset(key)` | the default fixed window (required) |
| `supportsCost: true` (and `hit` honouring `cost`, including 0 and refunds below 0) | `cost`, `penalty`, `reward`, `skipSuccessfulRequests` / `skipFailedRequests`, `queue` |
| `peek(key)` | `limiter.get()`; with `supportsCost`: `limits` and the sliding window |
| `hitSliding(...)` | a one-call sliding window (then `peek` is not needed for it) |
| `hitBucket(...)` | `algorithm: 'token-bucket'` and `'leaky-bucket'` |
| `isBanned` + `recordViolation` + `ban` | `ban`; `banExpiresAt(key)` adds the exact time left to `Retry-After`, and `hitWithBan` is an optional one-round-trip shortcut for the default fixed window |
| `isSync: true` | lets adapters skip promises when `hit` always returns a plain value |
| `shutdown()` | an optional hook to close connections and timers |

The exact contract of each method (what `cost: 0` returns, how refunds behave, what `hitBucket` and `hitSliding` must return) is documented on the [`HitLimitStore` interface](https://github.com/JointOps/hitlimit-monorepo/blob/main/packages/types/src/index.ts) and in the [custom store guide](https://hitlimit.jointops.dev/docs/stores/custom).

## Other exports

- **`HitLimitLogger`**: `{ debug, info, warn, error }`, each `(message, meta?)`. The `logger` option calls `info` on each 429 and each request refused by `blockList`, `warn` on store errors, bans and a switch to the fallback store, and `info` when the store recovers.
- **Errors**: `HitLimitError` (with a `code`), `ConfigError` (thrown at start-up for options that cannot work) and `StoreError`.
- **Constants**: `DEFAULT_LIMIT` (`100`), `DEFAULT_WINDOW` (`'1m'`), `DEFAULT_WINDOW_MS` (`60000`), `DEFAULT_MESSAGE`.

Full type reference: [docs](https://hitlimit.jointops.dev/docs/api/types).

## License

MIT
