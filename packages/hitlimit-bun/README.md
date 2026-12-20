# @joint-ops/hitlimit-bun

> Rate limiting built for Bun. Not ported — built.

<!-- BENCH:BUN_HERO -->
**515K ops/sec on Elysia** (memory store, 10K unique IPs), against 242K for elysia-rate-limit in the same benchmark. Native bun:sqlite. Atomic Lua. Postgres via Bun SQL. No third-party runtime dependencies. <sub>Measured 2026-12-19 on a 4-core Intel Xeon Processor, Linux x64, 16 GB RAM; your numbers will differ. [How we measure](https://hitlimit.jointops.dev/docs/benchmarks).</sub>
<!-- /BENCH:BUN_HERO -->

```bash
bun add @joint-ops/hitlimit-bun
```

Evaluating it? hitlimit is a young project. [Evaluating hitlimit](https://hitlimit.jointops.dev/docs/why-hitlimit) lists what to check before adopting it, the known limitations and when not to use it, and the [comparison](https://hitlimit.jointops.dev/docs/comparison) covers what other rate limiters do that hitlimit does not.

```typescript
import { hitlimit } from '@joint-ops/hitlimit-bun'

Bun.serve({
  fetch: hitlimit({}, (req) => new Response('Hello!'))
})
```

100 req/min per client IP on Bun.serve. Done. Works with **Bun.serve**, **Elysia**, and **Hono** — no adapter packages, no wrappers. On Elysia, the default key is the client IP from `server.requestIP(request)` (`'unknown'` when there is no server, e.g. `app.handle()` without `listen()`); on Hono, it is the connection address from the `Bun.serve` server (2.0: `X-Forwarded-For` is read only with `trustProxy`).

**[Full Docs](https://hitlimit.jointops.dev/docs/bun)** · **[GitHub](https://github.com/JointOps/hitlimit-monorepo)**

---

## Frameworks

### Bun.serve

```typescript
import { hitlimit } from '@joint-ops/hitlimit-bun'

Bun.serve({
  fetch: hitlimit({ limit: 100, window: '1m' }, (req) => {
    return new Response('Hello!')
  })
})
```

### Elysia

```typescript
import { Elysia } from 'elysia'
import { hitlimit } from '@joint-ops/hitlimit-bun/elysia'

new Elysia()
  .use(hitlimit({ limit: 100, window: '1m' }))
  .get('/', () => 'Hello!')
  .listen(3000)
```

### Hono

```typescript
import { Hono } from 'hono'
import { hitlimit } from '@joint-ops/hitlimit-bun/hono'

const app = new Hono()
app.use(hitlimit({ limit: 100, window: '1m' }))
app.get('/', (c) => c.text('Hello!'))
Bun.serve({ port: 3000, fetch: app.fetch })
```

---

## 10 Storage Backends

One line to swap. Your rate limiting logic stays exactly the same.

```
               Single Server                          Multi-Server
          ┌──────────────────────┐          ┌──────────────────────────┐
          │  Memory  │  SQLite   │          │  Redis   │  Postgres    │
          │ (default) (bun:sqlite)          │  Valkey  │  MongoDB     │
          │                      │          │ Dragonfly│  MySQL       │
          │                      │          │  KiviDB  │              │
          └──────────────────────┘          └──────────────────────────┘
```

<!-- BENCH:BUN_STORE_TABLE -->
| Store | 1 call at a time | 64 calls in flight | When to use |
|-------|------------------|------------------|-------------|
| Memory | ~11M | n/a (in-process) | Single server, no persistence needed |
| bun:sqlite | 601K | n/a (in-process) | Single server, need persistence |
| Redis | ~11K | ~140K | Multi-server / distributed |
| Valkey | 12.5K | 160K | Multi-server / Redis-compatible, open source |
| DragonflyDB | not re-measured for v1.5.0 | | Multi-server / Redis-compatible, multi-threaded |
| KiviDB | not measured yet | | Multi-server / Redis-compatible |
| Postgres | not measured in this run | | Multi-server / already using Postgres |
| MongoDB | not re-measured for v1.5.0 | | Multi-server / NoSQL infrastructure |
| MySQL | not measured yet | | Multi-server / existing MySQL |

Store only (`store.hit()` called directly, no framework), 10,000 unique IPs, ops/sec. Network stores ran on the same machine as the benchmark, so one call at a time measures the round-trip, not the store.
<!-- /BENCH:BUN_STORE_TABLE -->

Head to head on the memory store:

<!-- BENCH:BUN_COMPETITOR_TABLE -->
| Framework | hitlimit | Competitor | Result |
|-----------|----------|------------|--------|
| Store only | ~11M | rate-limiter-flexible: ~1.9M | hitlimit 5.7x |
| Elysia | 515K | elysia-rate-limit: 242K | hitlimit 2.1x |
| Hono | 403K | hono-rate-limiter: 356K | hitlimit 1.1x |

Memory store, 10,000 unique IPs, ops/sec. "Within noise" means the gap is smaller than the run-to-run spread.
<!-- /BENCH:BUN_COMPETITOR_TABLE -->

<!-- BENCH:NOTE -->
> **About these numbers.** Measured on 2026-12-19 on one machine (4-core Intel Xeon Processor, Linux x64, 16 GB RAM, Node.js v22.23.5, Bun 1.4.4), with hitlimit 1.5.0. We work hard to keep the benchmarks fair and accurate, but results vary with hardware, runtime versions and workload, so treat them as a guide and trust your own numbers: `pnpm install && pnpm benchmark:cli quick` runs the memory and SQLite suite on your machine. Method, every result and the source: [benchmarks page](https://hitlimit.jointops.dev/docs/benchmarks) · [benchmarks/](https://github.com/JointOps/hitlimit-monorepo/tree/main/benchmarks).
<!-- /BENCH:NOTE -->

### Memory — default, zero config, no driver needed

```typescript
Bun.serve({ fetch: hitlimit({}, handler) })
```

### bun:sqlite — native, no N-API, no C++ bindings, survives restarts

```typescript
import { sqliteStore } from '@joint-ops/hitlimit-bun/stores/sqlite'

Bun.serve({ fetch: hitlimit({ store: sqliteStore({ path: './ratelimit.db' }) }, handler) })
```

No peer dependency — `bun:sqlite` is built into Bun.

### Redis — distributed, atomic Lua scripts, single round-trip

```typescript
import { redisStore } from '@joint-ops/hitlimit-bun/stores/redis'

Bun.serve({ fetch: hitlimit({ store: redisStore({ url: 'redis://localhost:6379' }) }, handler) })

// ioredis options for the connection the store creates (TLS, timeouts, retries, ...)
redisStore({ url: 'rediss://cache:6380', redisOptions: { commandTimeout: 500 } })

// Or reuse your own ioredis client (the store does not close it on shutdown())
redisStore({ client: existingRedis })
```

Peer dep: `ioredis`. Valkey, DragonflyDB and KiviDB take the same options.

### Valkey — open-source Redis fork (BSD-3), drop-in replacement

```typescript
import { valkeyStore } from '@joint-ops/hitlimit-bun/stores/valkey'

Bun.serve({ fetch: hitlimit({ store: valkeyStore({ url: 'redis://localhost:6379' }) }, handler) })
```

Peer dep: `ioredis`

### DragonflyDB — Redis-compatible, handles more throughput

```typescript
import { dragonflyStore } from '@joint-ops/hitlimit-bun/stores/dragonfly'

Bun.serve({ fetch: hitlimit({ store: dragonflyStore({ url: 'redis://localhost:6379' }) }, handler) })
```

Peer dep: `ioredis`

### KiviDB — Redis-compatible, written in Rust, needs a Lua-enabled build

```typescript
import { kividbStore } from '@joint-ops/hitlimit-bun/stores/kividb'

Bun.serve({ fetch: hitlimit({ store: kividbStore({ url: 'redis://localhost:6380' }) }, handler) })
```

Peer dep: `ioredis`. Use a Lua-enabled KiviDB image (`-lua` or `-full`, e.g. `kividb/kividb:v1.3.0-lua`); the default image rejects `EVAL`. KiviDB listens on port 6380 by default.

### PostgreSQL — Bun native SQL, no extra driver needed

**Connection string (recommended):**

```typescript
import { postgresStore } from '@joint-ops/hitlimit-bun/stores/postgres'

Bun.serve({ fetch: hitlimit({ store: postgresStore({ url: process.env.DATABASE_URL }) }, handler) })
```

**Caller-owned `Bun.SQL` client:**

```typescript
import { SQL } from 'bun'
import { postgresStore } from '@joint-ops/hitlimit-bun/stores/postgres'

const sql = new SQL(process.env.DATABASE_URL)
Bun.serve({ fetch: hitlimit({ store: postgresStore({ client: sql }) }, handler) })
```

**Legacy `pg.Pool` (deprecated — `url` or `client` preferred):**

```typescript
import pg from 'pg'
import { postgresStore } from '@joint-ops/hitlimit-bun/stores/postgres'

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL })
Bun.serve({ fetch: hitlimit({ store: postgresStore({ pool }) }, handler) })
```

Optional peer dep: `pg` — only needed if you use the deprecated `{ pool }` option.

### MongoDB — TTL indexes, MEAN/MERN stacks

```typescript
import { MongoClient } from 'mongodb'
import { mongoStore } from '@joint-ops/hitlimit-bun/stores/mongodb'

const client = new MongoClient('mongodb://localhost:27017')
await client.connect()
Bun.serve({ fetch: hitlimit({ store: mongoStore({ db: client.db('myapp') }) }, handler) })
```

Peer dep: `mongodb`

### MySQL / MariaDB — LAMP stacks, PlanetScale, RDS

```typescript
import mysql from 'mysql2/promise'
import { mysqlStore } from '@joint-ops/hitlimit-bun/stores/mysql'

const pool = mysql.createPool({ host: 'localhost', database: 'myapp', user: 'root', password: '' })
Bun.serve({ fetch: hitlimit({ store: mysqlStore({ pool }) }, handler) })
```

Peer dep: `mysql2`

---

## Features

### Sliding window, token bucket, request cost, several limits

```typescript
hitlimit({ limit: 100, window: '1m', algorithm: 'sliding-window' }, handler)          // no double bursts at window edges
hitlimit({ limit: 100, window: '1m', algorithm: 'token-bucket', burst: 20 }, handler)  // bursts of 20, 100/min on average
hitlimit({ limits: [{ limit: 5, window: '1s' }, { limit: 100, window: '1m' }] }, handler)
hitlimit({ limit: 1000, window: '1h', cost: (req) => new URL(req.url).pathname === '/export' ? 50 : 1 }, handler)
```

Every algorithm works on every built-in store. A request that does not fit (its cost, or one of the `limits`) is blocked without being counted. Wrong combinations throw a `ConfigError` at start-up.

### Tiered limits — Free, Pro, Enterprise in one config

```typescript
hitlimit({
  tiers: {
    free:       { limit: 100,   window: '1h' },
    pro:        { limit: 5000,  window: '1h' },
    enterprise: { limit: 50000, window: '1h' }
  },
  tier: (req) => req.headers.get('x-tier') || 'free'
}, handler)
```

### Auto-ban — block repeat offenders automatically

```typescript
hitlimit({
  limit: 100,
  window: '1m',
  ban: {
    threshold: 5,   // ban after 5 violations
    duration: '1h'  // ban lasts 1 hour
  }
}, handler)
```

When a client is banned: response includes `X-RateLimit-Ban: true` and `X-RateLimit-Ban-Expires`, body includes `banned: true`.

### Group limits — namespace a client's counter by group

```typescript
// Each client's counter is namespaced by team (key becomes group:<teamId>:<client key>)
hitlimit({
  limit: 10000,
  window: '1h',
  group: (req) => new URL(req.url).searchParams.get('teamId') || 'default'
}, handler)
```

To make a whole team share one quota, also set a key that returns the same value for every member, e.g. `key: () => 'team'`.

### Custom rate limit key

```typescript
hitlimit({
  key: (req) => req.headers.get('x-api-key') || 'anon'
}, handler)
```

### Skip rules — whitelist whatever you want

```typescript
hitlimit({
  skip: (req) => new URL(req.url).pathname === '/health'
}, handler)
```

### Count only failed (or only successful) requests

```typescript
// 5 failed logins per 15 minutes; a successful login is refunded once its response is sent
hitlimit({ limit: 5, window: '15m', skipSuccessfulRequests: true }, handler)
```

`skipFailedRequests: true` does the opposite; `isFailure: (status) => status >= 500` changes what counts as a failure (default `status >= 400`). [Docs](https://hitlimit.jointops.dev/docs/configuration/skip-responses)

### Read or reset a client — `get()` and `reset()`

```typescript
const fetch = hitlimit({ limit: 5, window: '15m' }, handler)
Bun.serve({ fetch })

await fetch.get(req, server)      // { limit, remaining, resetIn, ... } or null, without counting
await fetch.reset('203.0.113.7')  // clears the count, ban and violations
```

Elysia: the `hitlimit` context decorator (`ctx.hitlimit.get(ctx)`) and `plugin.hitlimit`. [Docs](https://hitlimit.jointops.dev/docs/bun/api/hitlimit)

### Custom response body

```typescript
hitlimit({
  response: (info) => ({
    error: 'RATE_LIMITED',
    message: `Slow down. Try again in ${info.resetIn}s.`,
    limit: info.limit,
    remaining: info.remaining
  })
}, handler)
```

### Rate limit headers

```typescript
hitlimit({
  headers: {
    standard: true,   // RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset (IETF)
    legacy: true,     // X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset
    retryAfter: true  // Retry-After on 429 responses
  }
}, handler)
```

### Wait instead of 429 — request queueing

```typescript
// A request over the limit waits for room (up to 5s, 100 waiting per key) instead of a 429
hitlimit({ limit: 10, window: '1s', algorithm: 'token-bucket', queue: true }, handler)
hitlimit({ limit: 10, window: '1s', queue: { maxWait: '2s', maxQueue: 20 } }, handler)
```

### Keep limiting while Redis is down — fallback store

```typescript
// Counts in memory while the store fails, goes back to it once it answers
hitlimit({ store: redisStore({ url: 'redis://localhost:6379' }), fallback: true }, handler)
```

### Store error handling — allow or deny on failure

```typescript
hitlimit({
  // Called when the store (sync or async), the key function or the response formatter throws.
  // Errors thrown by skip propagate instead.
  onStoreError: (err, req) => {
    if (new URL(req.url).pathname.startsWith('/admin')) return 'deny'
    return 'allow'
  }
}, handler)
```

---

## `createHitLimit` — Manual Control

For when you need to check the limit yourself and handle the rest:

```typescript
import { createHitLimit } from '@joint-ops/hitlimit-bun'

const limiter = createHitLimit({ limit: 100, window: '1m' })

Bun.serve({
  fetch: async (req, server) => {
    const blocked = await limiter.check(req, server)
    if (blocked) return blocked  // 429 Response

    // Your logic here
    return new Response('OK')
  }
})
```

`check()` returns a `Response` if the request is blocked, `null` if it's allowed. Reset a key manually:

```typescript
await limiter.reset('some-key')
await limiter.get('some-key')           // read without counting, or null
await limiter.refund(req, res.status)   // with skipSuccessfulRequests / skipFailedRequests
```

---

## Default 429 Response

```json
{
  "hitlimit": true,
  "message": "Whoa there! Rate limit exceeded.",
  "limit": 100,
  "remaining": 0,
  "resetIn": 42
}
```

---

## All Options

```typescript
hitlimit({
  limit: 100,              // max requests per window (default: 100)
  window: '1m',            // time window: 's', 'm', 'h', 'd' or milliseconds (default: '1m')
  key: (req) => req.headers.get('x-api-key') || 'anon',  // what to rate limit by (default: the client IP; behind a proxy set trustProxy instead)

  algorithm: 'sliding-window',  // or 'token-bucket' (with burst: 20) or 'fixed-window' (default)
  cost: (req) => 1,        // how much a request counts (default: 1)
  // limits: [{ limit: 5, window: '1s' }, { limit: 100, window: '1m' }],  // instead of limit/window/tiers

  tiers: { free: { limit: 100, window: '1h' } },
  tier:  (req) => req.headers.get('x-tier') || 'free',

  ban: { threshold: 5, duration: '1h' },

  group: (req) => req.headers.get('x-team-id') || 'default',

  skip: (req) => new URL(req.url).pathname === '/health',
  skipSuccessfulRequests: false,  // true: count only failed responses (or skipFailedRequests: true)

  response: (info) => ({ error: 'Too many requests', retryAfter: info.resetIn }),

  headers: { standard: true, legacy: false, retryAfter: true },

  store: redisStore({ url: 'redis://localhost:6379' }),

  onStoreError: (err, req) => 'allow',

  queue: false,     // true or { maxWait: '5s', maxQueue: 100 }: wait instead of 429 (not with createHitLimit)
  fallback: false   // true: count in memory while the store is down (fallbackRetry: '1s')
}, handler)
```

---

## Related

- **[@joint-ops/hitlimit](https://www.npmjs.com/package/@joint-ops/hitlimit)** — same thing, built for Node.js (Express, Fastify, Hono, NestJS, Koa, h3, Node.js HTTP, Web Request/Response)

**[Full Documentation](https://hitlimit.jointops.dev/docs/bun)** · **[GitHub](https://github.com/JointOps/hitlimit-monorepo)**

## License

MIT
