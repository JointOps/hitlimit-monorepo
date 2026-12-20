# @joint-ops/hitlimit

> Rate limiting for Node.js. Serious one.

<!-- BENCH:NODE_HERO -->
**~5.3M ops/sec through Express** (memory store, 10K unique IPs), against ~870K for express-rate-limit in the same benchmark. No third-party runtime dependencies. One line to protect any Node.js API. <sub>Measured 2026-12-19 on a 4-core Intel Xeon Processor, Linux x64, 16 GB RAM; your numbers will differ. [How we measure](https://hitlimit.jointops.dev/docs/benchmarks).</sub>
<!-- /BENCH:NODE_HERO -->

```bash
npm install @joint-ops/hitlimit
```

Evaluating it? hitlimit is a young project. [Evaluating hitlimit](https://hitlimit.jointops.dev/docs/why-hitlimit) lists what to check before adopting it, the known limitations and when not to use it, and the [comparison](https://hitlimit.jointops.dev/docs/comparison) covers what other rate limiters do that hitlimit does not.

```javascript
import { hitlimit } from '@joint-ops/hitlimit'

app.use(hitlimit()) // 100 req/min per IP. Done.
```

Works with **Express**, **Fastify**, **Hono**, **NestJS**, **Koa**, **h3** (v2), raw **Node.js HTTP**, and any Web `Request`/`Response` handler (Next.js, Remix, SvelteKit, Astro, Deno, Cloudflare Workers) — no separate adapter packages (the Fastify adapter needs `fastify-plugin`), no wrappers, no boilerplate.

**[Full Docs](https://hitlimit.jointops.dev)** · **[GitHub](https://github.com/JointOps/hitlimit-monorepo)**

---

## Frameworks

### Express

```javascript
import { hitlimit } from '@joint-ops/hitlimit'

app.use(hitlimit({ limit: 100, window: '1m' }))

// Or per-route
app.post('/login', hitlimit({ limit: 5, window: '15m' }), handler)
```

### Fastify

```typescript
import { hitlimit } from '@joint-ops/hitlimit/fastify'

await app.register(hitlimit, { limit: 100, window: '1m' })
```

### Hono

```typescript
import { hitlimit } from '@joint-ops/hitlimit/hono'

app.use(hitlimit({ limit: 100, window: '1m' }))
```

### NestJS

```typescript
import { HitLimitModule, HitLimitGuard, HitLimit } from '@joint-ops/hitlimit/nest'

// Global guard via module
@Module({
  imports: [HitLimitModule.register({ limit: 100, window: '1m' })],
  providers: [{ provide: APP_GUARD, useClass: HitLimitGuard }]
})
export class AppModule {}

// Per-route override with decorator
@HitLimit({ limit: 5, window: '15m' })
@Post('/login')
login() {}

// Async config (ConfigService, env, etc.)
HitLimitModule.registerAsync({
  inject: [ConfigService],
  useFactory: (config: ConfigService) => ({
    limit: config.get('RATE_LIMIT'),
    window: '1m'
  })
})
```

### Raw Node.js HTTP

```javascript
import { createHitLimit } from '@joint-ops/hitlimit/node'

const limiter = createHitLimit({ limit: 100, window: '1m' })

const server = http.createServer(async (req, res) => {
  const result = await limiter.check(req)
  if (!result.allowed) return res.writeHead(429).end()
  // handle request
})
```

### Koa

```typescript
import Koa from 'koa'
import { hitlimit } from '@joint-ops/hitlimit/koa'

const app = new Koa()
app.use(hitlimit({ limit: 100, window: '1m' })) // keyed on ctx.ip (set app.proxy = true behind a trusted proxy)
```

Tested on Koa 3; the peer range is `koa >=2`.

### h3 (v1 and v2) and Nuxt

```typescript
import { H3, serve } from 'h3'
import { hitlimit } from '@joint-ops/hitlimit/h3'

const app = new H3()
app.use(hitlimit({ limit: 100, window: '1m' })) // keyed on getRequestIP(event)
app.get('/', () => 'Hello')
serve(app, { port: 3000 })
```

Works with h3 v1 (from 1.8) and v2. In Nuxt 3/4, export it from a Nitro server middleware: `export default defineEventHandler(hitlimit({ limit: 100, window: '1m' }))` in `server/middleware/ratelimit.ts`.

### Web Request/Response (Next.js, Remix, SvelteKit, Astro, Deno, Cloudflare Workers)

```typescript
import { createHitLimit, withHitLimit } from '@joint-ops/hitlimit/web'

// Next.js route handler
const limiter = createHitLimit({ limit: 10, window: '1m', key: (req) => req.headers.get('x-api-key') ?? 'anon' })

export async function GET(request: Request) {
  const { response, headers } = await limiter.limit(request)
  if (response) return response // the 429
  return Response.json({ hello: 'world' }, { headers })
}

// Or wrap a whole handler (Cloudflare Worker)
export default {
  fetch: withHitLimit(
    { limit: 100, window: '1m', trustProxy: 'cloudflare' },
    (req, env, ctx) => new Response('Hello')
  )
}
```

A `Request` has no socket address: set `trustProxy` (`'cloudflare'`, `'vercel'`, `'fly'`, `'aws'` or the number of proxies in front of you) or pass a `key`. With neither, the default key is the first `X-Forwarded-For` entry, then `X-Real-IP`, then `'unknown'`, and hitlimit warns once at start-up because clients can forge those headers. The adapter is tested on Node.js with the standard `Request`/`Response` classes, not inside Next.js, Deno or Workers.

---

## 11 Storage Backends

One line to swap. Your rate limiting logic stays exactly the same.

```
          Single Server                      Multi-Server
    ┌──────────────────────┐        ┌──────────────────────────┐
    │  Memory  │  SQLite   │        │  Redis   │  Postgres    │
    │ (default)            │        │  Valkey  │  MongoDB     │
    │                      │        │ Dragonfly│  MySQL       │
    │                      │        │  KiviDB  │              │
    └──────────────────────┘        └──────────────────────────┘
```

<!-- BENCH:NODE_STORE_TABLE -->
| Store | 1 call at a time | 64 calls in flight | When to use |
|-------|------------------|------------------|-------------|
| Memory | ~13M | n/a (in-process) | Single server, no persistence needed |
| SQLite | 481K | n/a (in-process) | Single server, need persistence |
| Redis | 11.1K | 134K | Multi-server / distributed |
| Valkey | 11.2K | ~140K | Multi-server / Redis-compatible, open source |
| DragonflyDB | not re-measured for v1.5.0 | | Multi-server / Redis-compatible, multi-threaded |
| KiviDB | not measured yet | | Multi-server / Redis-compatible |
| Postgres | not measured in this run | | Multi-server / already using Postgres |
| MongoDB | not re-measured for v1.5.0 | | Multi-server / NoSQL infrastructure |
| MySQL | not measured yet | | Multi-server / existing MySQL |

Store only (`store.hit()` called directly, no framework), 10,000 unique IPs, ops/sec. Network stores ran on the same machine as the benchmark, so one call at a time measures the round-trip, not the store.
<!-- /BENCH:NODE_STORE_TABLE -->

Head to head on the memory store:

<!-- BENCH:NODE_COMPETITOR_TABLE -->
| Framework | hitlimit | Competitor | Result |
|-----------|----------|------------|--------|
| Store only | ~13M | rate-limiter-flexible: ~1.8M | hitlimit 6.9x |
| Express | ~5.3M | express-rate-limit: ~870K | hitlimit 6.1x |
| Express | ~5.3M | rate-limiter-flexible: ~1.4M | hitlimit 3.7x |
| Fastify | 58.1K | @fastify/rate-limit: 58.1K | within noise |
| Hono | 239K | hono-rate-limiter: 200K | hitlimit 1.2x |
| NestJS | 604K | @nestjs/throttler: ~130K | hitlimit 4.5x |

Memory store, 10,000 unique IPs, ops/sec. "Within noise" means the gap is smaller than the run-to-run spread.
<!-- /BENCH:NODE_COMPETITOR_TABLE -->

<!-- BENCH:NOTE -->
> **About these numbers.** Measured on 2026-12-19 on one machine (4-core Intel Xeon Processor, Linux x64, 16 GB RAM, Node.js v22.23.5, Bun 1.4.4), with hitlimit 1.5.0. We work hard to keep the benchmarks fair and accurate, but results vary with hardware, runtime versions and workload, so treat them as a guide and trust your own numbers: `pnpm install && pnpm benchmark:cli quick` runs the memory and SQLite suite on your machine. Method, every result and the source: [benchmarks page](https://hitlimit.jointops.dev/docs/benchmarks) · [benchmarks/](https://github.com/JointOps/hitlimit-monorepo/tree/main/benchmarks).
<!-- /BENCH:NOTE -->

### Memory — default, zero config, no driver needed

```javascript
app.use(hitlimit()) // memory store is the default
```

### SQLite — survives restarts, zero network

```javascript
import { sqliteStore } from '@joint-ops/hitlimit/stores/sqlite'

app.use(hitlimit({ store: sqliteStore({ path: './ratelimit.db' }) }))
```

Peer dep: `better-sqlite3`

### Redis — distributed, atomic Lua scripts, single round-trip

```javascript
import { redisStore } from '@joint-ops/hitlimit/stores/redis'

app.use(hitlimit({ store: redisStore({ url: 'redis://localhost:6379' }) }))

// ioredis options for the connection the store creates (TLS, timeouts, retries, ...)
redisStore({ url: 'rediss://cache:6380', redisOptions: { commandTimeout: 500 } })

// Or reuse your own ioredis client (the store does not close it on shutdown())
redisStore({ client: existingRedis })
```

Peer dep: `ioredis`. Valkey, DragonflyDB and KiviDB take the same options.

### Valkey — open-source Redis fork (BSD-3), drop-in replacement

```javascript
import { valkeyStore } from '@joint-ops/hitlimit/stores/valkey'

app.use(hitlimit({ store: valkeyStore({ url: 'redis://localhost:6379' }) }))
```

Peer dep: `ioredis`

### DragonflyDB — Redis-compatible, multi-threaded

```javascript
import { dragonflyStore } from '@joint-ops/hitlimit/stores/dragonfly'

app.use(hitlimit({ store: dragonflyStore({ url: 'redis://localhost:6379' }) }))
```

Peer dep: `ioredis`

### KiviDB — Redis-compatible, written in Rust, needs a Lua-enabled build

```javascript
import { kividbStore } from '@joint-ops/hitlimit/stores/kividb'

app.use(hitlimit({ store: kividbStore({ url: 'redis://localhost:6380' }) }))
```

Peer dep: `ioredis`. Use a Lua-enabled KiviDB image (`-lua` or `-full`, e.g. `kividb/kividb:v1.3.0-lua`); the default image rejects `EVAL`. KiviDB listens on port 6380 by default.

### PostgreSQL — use the database you already run

```javascript
import pg from 'pg'
import { postgresStore } from '@joint-ops/hitlimit/stores/postgres'

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL })
app.use(hitlimit({ store: postgresStore({ pool }) }))
```

Peer dep: `pg`

### MongoDB — TTL indexes, MEAN/MERN stacks

```javascript
import { MongoClient } from 'mongodb'
import { mongoStore } from '@joint-ops/hitlimit/stores/mongodb'

const client = new MongoClient('mongodb://localhost:27017')
await client.connect()
app.use(hitlimit({ store: mongoStore({ db: client.db('myapp') }) }))
```

Peer dep: `mongodb`

### MySQL / MariaDB — LAMP stacks, PlanetScale, RDS

```javascript
import mysql from 'mysql2/promise'
import { mysqlStore } from '@joint-ops/hitlimit/stores/mysql'

const pool = mysql.createPool({ host: 'localhost', database: 'myapp', user: 'root', password: '' })
app.use(hitlimit({ store: mysqlStore({ pool }) }))
```

Peer dep: `mysql2`

---

## Features

### Sliding window, token bucket, request cost, several limits

```javascript
hitlimit({ limit: 100, window: '1m', algorithm: 'sliding-window' })          // no double bursts at window edges
hitlimit({ limit: 100, window: '1m', algorithm: 'token-bucket', burst: 20 })  // bursts of 20, 100/min on average
hitlimit({ limits: [{ limit: 5, window: '1s' }, { limit: 100, window: '1m' }] })
hitlimit({ limit: 1000, window: '1h', cost: (req) => req.path === '/export' ? 50 : 1 })
```

Every algorithm works on every built-in store. A request that does not fit (its cost, or one of the `limits`) is blocked without being counted. Wrong combinations throw a `ConfigError` at start-up.

### Tiered limits — Free, Pro, Enterprise in one config

```javascript
hitlimit({
  tiers: {
    free:       { limit: 100,   window: '1h' },
    pro:        { limit: 5000,  window: '1h' },
    enterprise: { limit: 50000, window: '1h' }
  },
  tier: (req) => req.user?.plan || 'free'
})
```

### Auto-ban — block repeat offenders automatically

```javascript
hitlimit({
  limit: 100,
  window: '1m',
  ban: {
    threshold: 5,    // ban after 5 violations
    duration: '1h'   // ban lasts 1 hour
  }
})
```

When a client is banned: response includes `X-RateLimit-Ban: true` and `X-RateLimit-Ban-Expires`, body includes `banned: true`.

### Group limits — namespace a client's counter by group

```javascript
// Each client's counter is namespaced by team (key becomes group:<teamId>:<client key>)
hitlimit({
  limit: 10000,
  window: '1h',
  group: (req) => req.user.teamId
})
```

To make a whole team share one quota, also set a key that returns the same value for every member, e.g. `key: () => 'team'`.

### Custom rate limit key

```javascript
hitlimit({
  key: (req) => req.headers['x-api-key'] || req.ip
})
```

### Skip rules — whitelist whatever you want

```javascript
hitlimit({
  skip: (req) => req.path === '/health' || req.user?.role === 'admin'
})
```

### Count only failed (or only successful) requests

```javascript
// 5 failed logins per 15 minutes; a successful login is refunded once its response is sent
app.post('/login', hitlimit({ limit: 5, window: '15m', skipSuccessfulRequests: true }), login)
```

`skipFailedRequests: true` does the opposite; `isFailure: (status) => status >= 500` changes what counts as a failure (default `status >= 400`). [Docs](https://hitlimit.jointops.dev/docs/configuration/skip-responses)

### Read or reset a client — `get()` and `reset()`

```javascript
const limiter = hitlimit({ limit: 5, window: '15m' })
app.post('/login', limiter, login)

await limiter.get(req)            // { limit, remaining, resetIn, ... } or null, without counting
await limiter.reset('203.0.113.7') // clears the count, ban and violations
```

Fastify: `fastify.hitlimit.get(request)`; NestJS: inject `HitLimitService`. [Docs](https://hitlimit.jointops.dev/docs/api/hitlimit#get-reset)

### Custom response body

```javascript
hitlimit({
  response: (info) => ({
    error: 'RATE_LIMITED',
    message: `Slow down. Try again in ${info.resetIn}s.`,
    limit: info.limit,
    remaining: info.remaining
  })
})
```

### Rate limit headers

```javascript
hitlimit({
  headers: {
    standard: true,   // RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset (IETF)
    legacy: true,     // X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset
    retryAfter: true  // Retry-After on 429 responses
  }
})
```

### Wait instead of 429 — request queueing

```javascript
// A request over the limit waits for room (up to 5s, 100 waiting per key) instead of a 429
hitlimit({ limit: 10, window: '1s', algorithm: 'token-bucket', queue: true })
hitlimit({ limit: 10, window: '1s', queue: { maxWait: '2s', maxQueue: 20 } })
```

### Keep limiting while Redis is down — fallback store

```javascript
// Counts in memory while the store fails, goes back to it once it answers
hitlimit({ store: redisStore({ url: 'redis://localhost:6379' }), fallback: true })
```

### Store error handling — allow or deny on failure

```javascript
hitlimit({
  onStoreError: (err, req) => {
    // Called when the store (sync or async), the key function or the response formatter throws.
    // Decide per request what to do. Errors thrown by skip propagate instead.
    if (req.path.startsWith('/admin')) return 'deny'
    return 'allow' // fail open for everything else
  }
})
```

### Logger adapters

Logger adapters are exported, but hitlimit does not emit log events yet — the `logger` option is accepted and currently unused.

```javascript
import { pinoLogger }   from '@joint-ops/hitlimit/loggers/pino'
import { winstonLogger } from '@joint-ops/hitlimit/loggers/winston'
import { consoleLogger } from '@joint-ops/hitlimit/loggers/console'

hitlimit({ logger: pinoLogger(pino) })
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

```javascript
hitlimit({
  limit: 100,              // max requests per window (default: 100)
  window: '1m',            // time window: 's', 'm', 'h', 'd' or milliseconds (default: '1m')
  key: (req) => req.ip,    // what to rate limit by (default: the client IP; behind a proxy set trustProxy instead)

  algorithm: 'sliding-window',  // or 'token-bucket' (with burst: 20) or 'fixed-window' (default)
  cost: (req) => 1,        // how much a request counts (default: 1)
  // limits: [{ limit: 5, window: '1s' }, { limit: 100, window: '1m' }],  // instead of limit/window/tiers

  tiers: { free: { limit: 100, window: '1h' } },
  tier:  (req) => req.user?.plan || 'free',

  ban: { threshold: 5, duration: '1h' },

  group: (req) => req.user?.teamId,

  skip: (req) => req.path === '/health',
  skipSuccessfulRequests: false,  // true: count only failed responses (or skipFailedRequests: true)

  response: (info) => ({ error: 'Too many requests', retryAfter: info.resetIn }),

  headers: { standard: true, legacy: false, retryAfter: true },

  store: redisStore({ url: 'redis://localhost:6379' }),

  onStoreError: (err, req) => 'allow',

  queue: false,            // true or { maxWait: '5s', maxQueue: 100 }: wait instead of 429
  fallback: false,         // true: count in memory while the store is down (fallbackRetry: '1s')

  logger: consoleLogger()  // blocked requests, store errors, bans, fallback switches
})
```

---

## Related

- **[@joint-ops/hitlimit-bun](https://www.npmjs.com/package/@joint-ops/hitlimit-bun)** — same thing, built for Bun (native bun:sqlite, Elysia, Bun.serve)

**[Full Documentation](https://hitlimit.jointops.dev)** · **[GitHub](https://github.com/JointOps/hitlimit-monorepo)**

## License

MIT
