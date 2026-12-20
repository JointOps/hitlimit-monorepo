<p align="center">
  <img src="https://raw.githubusercontent.com/JointOps/hitlimit-monorepo/main/assets/logo.svg" width="96" height="96" alt="hitlimit logo">
</p>

# @joint-ops/hitlimit

> Rate limiting for Node.js. One line to start; the hard parts (proxies, headers, outages, bans, fairness) are handled for you.

[![npm version](https://img.shields.io/npm/v/@joint-ops/hitlimit.svg)](https://www.npmjs.com/package/@joint-ops/hitlimit)
[![CI](https://github.com/JointOps/hitlimit-monorepo/actions/workflows/ci.yml/badge.svg)](https://github.com/JointOps/hitlimit-monorepo/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/@joint-ops/hitlimit.svg)](https://github.com/JointOps/hitlimit-monorepo/blob/main/LICENSE)
[![third-party dependencies: 0](https://img.shields.io/badge/third--party%20dependencies-0-brightgreen.svg)](https://www.npmjs.com/package/@joint-ops/hitlimit?activeTab=dependencies)
[![TypeScript](https://img.shields.io/badge/TypeScript-types%20included-blue.svg)](https://www.typescriptlang.org/)

<!-- BENCH:NODE_HERO -->
**~5.3M ops/sec through Express** (memory store, 10K unique IPs), against ~870K for express-rate-limit in the same benchmark. No third-party runtime dependencies. One line to protect any Node.js API. <sub>Measured 2026-12-19 on a 4-core Intel Xeon Processor, Linux x64, 16 GB RAM; your numbers will differ. [How we measure](https://hitlimit.jointops.dev/docs/benchmarks).</sub>
<!-- /BENCH:NODE_HERO -->

```bash
npm install @joint-ops/hitlimit
```

```javascript
import express from 'express'
import { hitlimit } from '@joint-ops/hitlimit'

const app = express()
app.use(hitlimit()) // 100 requests per minute per client IP. Done.
app.listen(3000)
```

Works with **Express**, **Fastify**, **Hono**, **NestJS**, **Koa**, **h3 / Nuxt**, raw **Node.js HTTP** and any Web `Request`/`Response` handler (Next.js, Remix, SvelteKit, Astro, Deno, Cloudflare Workers). One package, no adapter packages to install.

**[Docs](https://hitlimit.jointops.dev)** · **[Benchmarks](https://hitlimit.jointops.dev/docs/benchmarks)** · **[Migrating from 1.x](https://hitlimit.jointops.dev/docs/guides/migrating-to-2)** · **[GitHub](https://github.com/JointOps/hitlimit-monorepo)**

> Evaluating it? hitlimit is a young project. [Evaluating hitlimit](https://hitlimit.jointops.dev/docs/why-hitlimit) lists what to check before adopting it, the known limitations and when not to use it; the [comparison](https://hitlimit.jointops.dev/docs/comparison) covers what other rate limiters do that hitlimit does not.

---

## How fast?

Every framework, against the rate limiter people usually reach for on it. Same machine, same scenario, losses included.

<!-- BENCH:CHART_NODE_FRAMEWORKS -->

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/JointOps/hitlimit-monorepo/main/assets/charts/node-frameworks-dark.svg?v=2026-12-19">
  <img alt="Node.js: hitlimit vs other rate limiters, per framework (Memory store, 10,000 unique IPs, one call at a time). Store only (no framework): hitlimit ~13M ops/s, rate-limiter-flexible ~1.8M ops/s (hitlimit 6.9x faster). Express: hitlimit ~5.3M ops/s, express-rate-limit ~870K ops/s (hitlimit 6.1x faster), rate-limiter-flexible ~1.4M ops/s (hitlimit 3.7x faster). Fastify: hitlimit 58.1K ops/s, @fastify/rate-limit 58.1K ops/s (within noise). Hono: hitlimit 239K ops/s, hono-rate-limiter 200K ops/s (hitlimit 1.2x faster). NestJS: hitlimit 604K ops/s, @nestjs/throttler ~130K ops/s (hitlimit 4.5x faster)." src="https://raw.githubusercontent.com/JointOps/hitlimit-monorepo/main/assets/charts/node-frameworks.svg?v=2026-12-19">
</picture>

<!-- /BENCH:CHART_NODE_FRAMEWORKS -->

More charts (network stores, every store, 2.0 algorithms) and the method are in [Benchmarks](#benchmarks) below.

---

## What you get without thinking about it

| You write | hitlimit handles |
|-----------|------------------|
| `hitlimit()` | 100 requests per minute per client, counted in memory, with a JSON 429 body |
| nothing | `RateLimit-Limit` / `-Remaining` / `-Reset` (IETF), `X-RateLimit-*` and `Retry-After` on every 429, all on by default |
| `trustProxy: 1` | The client IP behind your load balancer: the right-most `X-Forwarded-For` entry your proxy added, so addresses a client forges further left are ignored. Presets: `'cloudflare'`, `'vercel'`, `'fly'`, `'aws'` |
| `store: redisStore({ url })` | One atomic Lua script per check. Commands time out after 2 s (the `timeout` default) instead of hanging while Redis is down |
| `fallback: true` | Redis down? Keep limiting in memory, switch back once it answers |
| `ban: { threshold: 5, duration: '1h' }` | Repeat offenders blocked for an hour, with `X-RateLimit-Ban` headers and the real time left in `Retry-After` |
| a wrong value | A `ConfigError` at start-up that says what to write (`cost: 5 is more than limit: 2, so every request would be blocked. Lower the cost or raise the limit.`), not a silent misconfiguration at 3 a.m. |

A realistic setup still fits in one object:

```javascript
import { hitlimit } from '@joint-ops/hitlimit'
import { redisStore } from '@joint-ops/hitlimit/stores/redis'

app.use('/api', hitlimit({
  trustProxy: 1,                                     // one load balancer in front
  store: redisStore({ url: process.env.REDIS_URL }), // shared across instances
  fallback: true,                                    // Redis down? count in memory meanwhile
  tiers: { free: { limit: 100 }, pro: { limit: 5000 } },
  tier: (req) => req.user?.plan ?? 'free',
  ban: { threshold: 5, duration: '1h' }              // 5 strikes, out for an hour
}))

// 5 failed logins per 15 minutes; successful logins are refunded
app.post('/login', hitlimit({ limit: 5, window: '15m', skipSuccessfulRequests: true }), login)
```

Without `trustProxy`, Express, NestJS and Fastify key on `req.ip`, so their own `trust proxy` settings keep working. [Proxies guide](https://hitlimit.jointops.dev/docs/guides/proxies).

---

## What's new in 2.0

| Feature | In one line |
|---------|-------------|
| **Algorithms** | `algorithm: 'sliding-window'` (no double bursts at window edges) or `'token-bucket'` (with `burst`), on every built-in store. [Docs](https://hitlimit.jointops.dev/docs/configuration/algorithm) |
| **Request cost** | `cost: (req) => req.path === '/export' ? 50 : 1`. A request that does not fit is blocked and counts nothing. [Docs](https://hitlimit.jointops.dev/docs/configuration/cost) |
| **Several limits** | `limits: [{ limit: 5, window: '1s' }, { limit: 100, window: '1m' }]`, all must pass. [Docs](https://hitlimit.jointops.dev/docs/configuration/limits) |
| **Wait instead of 429** | `queue: true` holds a request until it fits (up to 5 s, 100 per key by default). [Docs](https://hitlimit.jointops.dev/docs/configuration/queue) |
| **Fallback store** | `fallback: true` keeps limiting in memory while the store is down. [Docs](https://hitlimit.jointops.dev/docs/configuration/fallback) |
| **Count by response** | `skipSuccessfulRequests` / `skipFailedRequests` / `isFailure`. [Docs](https://hitlimit.jointops.dev/docs/configuration/skip-responses) |
| **Read or reset a client** | `limiter.get(req)` (without counting) and `limiter.reset(key)`. [Docs](https://hitlimit.jointops.dev/docs/api/hitlimit#get-reset) |
| **Proxy-aware client IP** | `trustProxy` on every adapter. [Guide](https://hitlimit.jointops.dev/docs/guides/proxies) |
| **IETF header drafts** | `headers: { standard: 'draft-6' \| 'draft-7' \| 'draft-8' }`. [Docs](https://hitlimit.jointops.dev/docs/configuration/headers) |
| **New stores** | Redis Cluster ([docs](https://hitlimit.jointops.dev/docs/stores/redis#cluster)), Upstash REST ([docs](https://hitlimit.jointops.dev/docs/stores/upstash)), Cloudflare Durable Objects ([docs](https://hitlimit.jointops.dev/docs/stores/cloudflare)), KiviDB ([docs](https://hitlimit.jointops.dev/docs/stores/kividb)) |
| **New adapters** | Koa, h3 v1 and v2 with Nuxt ([docs](https://hitlimit.jointops.dev/docs/adapters/nuxt)), Web `Request`/`Response` ([docs](https://hitlimit.jointops.dev/docs/adapters/web)) |

Upgrading from 1.x? A few defaults changed (for example the Hono default key and the Redis key layout): read the [migration guide](https://hitlimit.jointops.dev/docs/guides/migrating-to-2) and the [changelog](https://github.com/JointOps/hitlimit-monorepo/blob/main/CHANGELOG.md).

---

## Frameworks

| Framework | Import | Default key |
|-----------|--------|-------------|
| Express | `@joint-ops/hitlimit` | `req.ip` |
| Fastify (needs `fastify-plugin`) | `@joint-ops/hitlimit/fastify` | `request.ip` |
| Hono | `@joint-ops/hitlimit/hono` | connection address |
| NestJS | `@joint-ops/hitlimit/nest` | `req.ip` |
| Koa | `@joint-ops/hitlimit/koa` | `ctx.ip` |
| h3 v1 / v2, Nuxt 3 / 4 | `@joint-ops/hitlimit/h3` | `getRequestIP(event)` |
| Node.js `http` | `@joint-ops/hitlimit/node` | socket address |
| Web `Request` / `Response` | `@joint-ops/hitlimit/web` | set `trustProxy` or `key` |

```typescript
// Fastify
import { hitlimit } from '@joint-ops/hitlimit/fastify'
await app.register(hitlimit, { limit: 100, window: '1m' })

// Hono
import { hitlimit } from '@joint-ops/hitlimit/hono'
app.use(hitlimit({ limit: 100, window: '1m' }))

// Koa (set app.proxy = true behind a trusted proxy)
import { hitlimit } from '@joint-ops/hitlimit/koa'
app.use(hitlimit({ limit: 100, window: '1m' }))

// h3 v2 (app.use), or Nuxt: export default defineEventHandler(hitlimit({ ... })) in server/middleware/
import { hitlimit } from '@joint-ops/hitlimit/h3'
app.use(hitlimit({ limit: 100, window: '1m' }))
```

**NestJS**: a global guard, per-route overrides with a decorator, async config:

```typescript
import { APP_GUARD } from '@nestjs/core'
import { HitLimitModule, HitLimitGuard, HitLimit } from '@joint-ops/hitlimit/nest'

@Module({
  imports: [HitLimitModule.register({ limit: 100, window: '1m' })],
  providers: [{ provide: APP_GUARD, useClass: HitLimitGuard }]
})
export class AppModule {}

@HitLimit({ limit: 5, window: '15m' }) // this route gets its own counter
@Post('/login')
login() {}
```

**Raw Node.js HTTP**:

```javascript
import http from 'node:http'
import { createHitLimit } from '@joint-ops/hitlimit/node'

const limiter = createHitLimit({ limit: 100, window: '1m' })

http.createServer(async (req, res) => {
  const result = await limiter.check(req)
  if (!result.allowed) return res.writeHead(429, result.headers).end(JSON.stringify(result.body))
  res.end('hello')
}).listen(3000)
```

**Web Request/Response** (Next.js route handlers, Remix, SvelteKit, Astro, Deno, Cloudflare Workers):

```typescript
import { createHitLimit, withHitLimit } from '@joint-ops/hitlimit/web'

const limiter = createHitLimit({ limit: 10, window: '1m', trustProxy: 'vercel' })

export async function GET(request: Request) {
  const { response, headers } = await limiter.limit(request)
  if (response) return response // the 429
  return Response.json({ hello: 'world' }, { headers })
}

// Or wrap a whole handler (Cloudflare Worker)
export default {
  fetch: withHitLimit({ limit: 100, window: '1m', trustProxy: 'cloudflare' }, (req) => new Response('Hello'))
}
```

A `Request` has no socket address: set `trustProxy` or pass a `key`. With neither, the default key is the first `X-Forwarded-For` entry, then `X-Real-IP`, and hitlimit warns once at start-up because clients can forge those headers. The Web adapter is tested with the standard `Request`/`Response` classes on Node.js, not inside Next.js, Deno or Workers.

---

## Stores

Swap one option; the rest of your config stays the same. Drivers are optional peer dependencies: install only the one you use.

| Store | Import | Driver | Good for |
|-------|--------|--------|----------|
| Memory (default) | built in | none | one process; capped at 100,000 keys by default (`maxKeys`) |
| SQLite | `/stores/sqlite` | `better-sqlite3` | one server, survives restarts |
| Redis (+ Cluster) | `/stores/redis` | `ioredis` | many instances; `cluster: { nodes }` for Redis Cluster |
| Valkey | `/stores/valkey` | `ioredis` | Redis-compatible, BSD licensed |
| DragonflyDB | `/stores/dragonfly` | `ioredis` | Redis-compatible, multi-threaded |
| KiviDB | `/stores/kividb` | `ioredis` | Redis-compatible (needs a Lua-enabled build) |
| Postgres | `/stores/postgres` | `pg` | the database you already run |
| MongoDB | `/stores/mongodb` | `mongodb` | MEAN / MERN stacks |
| MySQL / MariaDB | `/stores/mysql` | `mysql2` | LAMP stacks, RDS |
| Upstash | `/stores/upstash` | none (`fetch`) | serverless and edge, over the REST API |
| Cloudflare Durable Objects | `/stores/cloudflare` | none | Workers: exact counts, no external database |

Import paths start with `@joint-ops/hitlimit`. Every algorithm, `cost`, `limits` and bans work on every built-in store.

```javascript
import { sqliteStore } from '@joint-ops/hitlimit/stores/sqlite'
import { redisStore } from '@joint-ops/hitlimit/stores/redis'
import { postgresStore } from '@joint-ops/hitlimit/stores/postgres'
import { upstashStore } from '@joint-ops/hitlimit/stores/upstash'

hitlimit({ store: sqliteStore({ path: './ratelimit.db' }) })
hitlimit({ store: redisStore({ url: 'redis://localhost:6379' }) })
hitlimit({ store: redisStore({ cluster: { nodes: [{ host: '10.0.0.1', port: 6379 }] } }) })
hitlimit({ store: postgresStore({ pool }) })                    // a pg.Pool
hitlimit({ store: upstashStore() })                             // reads UPSTASH_REDIS_REST_URL / _TOKEN
```

Cloudflare Durable Objects need a binding and a re-exported class: see the [Cloudflare guide](https://hitlimit.jointops.dev/docs/stores/cloudflare). Every store's options: [stores docs](https://hitlimit.jointops.dev/docs/stores/overview).

---

## Features

```javascript
// Algorithms, cost, several limits
hitlimit({ limit: 100, window: '1m', algorithm: 'sliding-window' })
hitlimit({ limit: 100, window: '1m', algorithm: 'token-bucket', burst: 20 })
hitlimit({ limits: [{ limit: 5, window: '1s' }, { limit: 100, window: '1m' }] })
hitlimit({ limit: 1000, window: '1h', cost: (req) => req.path === '/export' ? 50 : 1 })

// Tiers, groups, custom keys, skips
hitlimit({ tiers: { free: { limit: 100, window: '1h' }, pro: { limit: 5000, window: '1h' } }, tier: (req) => req.user?.plan || 'free' })
hitlimit({ group: (req) => req.user.teamId })           // key becomes group:<teamId>:<client key>
hitlimit({ key: (req) => req.headers['x-api-key'] || req.ip })
hitlimit({ skip: (req) => req.path === '/health' })

// Wait instead of 429; keep limiting while the store is down
hitlimit({ limit: 10, window: '1s', queue: { maxWait: '2s', maxQueue: 20 } })
hitlimit({ store: redisStore({ url }), fallback: true })

// Decide per request when the store, key function or response formatter throws (default: 'allow')
hitlimit({ onStoreError: (err, req) => req.path.startsWith('/admin') ? 'deny' : 'allow' })

// Logging: 429s, store errors, bans, fallback switches
import { pinoLogger } from '@joint-ops/hitlimit/loggers/pino'
hitlimit({ logger: pinoLogger(pino) })
```

Read or reset a client from your own code (an admin endpoint, a test, a support tool):

```javascript
const limiter = hitlimit({ limit: 5, window: '15m' })
app.post('/login', limiter, login)

await limiter.get(req)              // { limit, remaining, resetIn, ... } or null, without counting
await limiter.reset('203.0.113.7')  // clears the count, ban and violations
```

Fastify: `fastify.hitlimit.get(request)`; NestJS: inject `HitLimitService`.

Default 429 body (or pass `response` as an object or a function of `info`):

```json
{ "hitlimit": true, "message": "Whoa there! Rate limit exceeded.", "limit": 100, "remaining": 0, "resetIn": 42 }
```

Every option with its default: [configuration reference](https://hitlimit.jointops.dev/docs/configuration/options).

---

## Benchmarks

<!-- BENCH:CHART_NODE_NETWORK -->

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/JointOps/hitlimit-monorepo/main/assets/charts/node-network-dark.svg?v=2026-12-19">
  <img alt="Node.js: hitlimit vs other rate limiters on network stores (10,000 unique IPs; the store runs on the same machine as the benchmark). Store only · Redis · 64 calls in flight: hitlimit 134K ops/s, rate-limiter-flexible 75.2K ops/s (hitlimit 1.8x faster). Express · Redis · 64 calls in flight: hitlimit 124K ops/s, rate-limiter-flexible 78.9K ops/s (hitlimit 1.6x faster). Express · Postgres · 64 calls in flight: hitlimit ~18K ops/s, rate-limiter-flexible 17K ops/s (within noise). Fastify · Redis · 64 calls in flight: hitlimit ~35K ops/s, @fastify/rate-limit 39.9K ops/s (within noise). Hono · Redis · 64 calls in flight: hitlimit 81.5K ops/s, hono-rate-limiter ~74K ops/s (within noise)." src="https://raw.githubusercontent.com/JointOps/hitlimit-monorepo/main/assets/charts/node-network.svg?v=2026-12-19">
</picture>

<!-- /BENCH:CHART_NODE_NETWORK -->

<!-- BENCH:CHART_NODE_STORES -->

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/JointOps/hitlimit-monorepo/main/assets/charts/node-stores-dark.svg?v=2026-12-19">
  <img alt="Node.js: hitlimit throughput by store (store.hit() called directly (no framework), 10,000 unique IPs). In-process stores · one call at a time: Memory ~13M ops/s, SQLite 481K ops/s. Network stores · 64 calls in flight: Redis 134K ops/s, Valkey ~140K ops/s." src="https://raw.githubusercontent.com/JointOps/hitlimit-monorepo/main/assets/charts/node-stores.svg?v=2026-12-19">
</picture>

<!-- /BENCH:CHART_NODE_STORES -->

<!-- BENCH:NODE_SUITE_CHARTS -->
_The 2.0 suites (algorithms, Upstash, Redis Cluster) are not in this data yet._
<!-- /BENCH:NODE_SUITE_CHARTS -->

<details>
<summary>The numbers as tables</summary>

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

</details>

**How these are measured.** One machine, a controlled environment, the same scenario for every library; each figure is a median, and a gap smaller than the run-to-run spread is reported as "within noise", not as a win. Your hardware, runtime and workload will give different numbers, so run them yourself: see [`benchmarks/README.md`](https://github.com/JointOps/hitlimit-monorepo/blob/main/benchmarks/README.md). Every scenario, spread and result file: [benchmarks page](https://hitlimit.jointops.dev/docs/benchmarks).

<!-- BENCH:NOTE -->
> **About these numbers.** Measured on 2026-12-19 on one machine (4-core Intel Xeon Processor, Linux x64, 16 GB RAM, Node.js v22.23.5, Bun 1.4.4), with hitlimit 1.5.0. We work hard to keep the benchmarks fair and accurate, but results vary with hardware, runtime versions and workload, so treat them as a guide and trust your own numbers: `pnpm install && pnpm benchmark:cli quick` runs the memory and SQLite suite on your machine. Method, every result and the source: [benchmarks page](https://hitlimit.jointops.dev/docs/benchmarks) · [benchmarks/](https://github.com/JointOps/hitlimit-monorepo/tree/main/benchmarks).
<!-- /BENCH:NOTE -->

---

## Compared with alternatives

| Library | Works with | Stores built in |
|---------|-----------|-----------------|
| **hitlimit** | Express, Fastify, Hono, NestJS, Koa, h3, Node.js `http`, Web `Request`/`Response` (and Bun via `@joint-ops/hitlimit-bun`) | the 11 above |
| express-rate-limit | Express | memory; others as separate packages |
| rate-limiter-flexible | any (you call `consume()`) | memory, Redis, Memcached, MongoDB, MySQL, PostgreSQL, DynamoDB, Prisma, Node cluster, PM2 |
| @nestjs/throttler | NestJS | memory; community Redis and MongoDB packages |
| hono-rate-limiter | Hono | memory, Redis, Unstorage |

Fair to say: those libraries have larger communities, and some cover things hitlimit does not (rate-limiter-flexible's Memcached, DynamoDB and cluster/PM2 stores, for example). Where hitlimit trails or ties in our benchmarks, the charts above show it. Details, versions checked and gaps: [comparison](https://hitlimit.jointops.dev/docs/comparison).

---

## Related

- **[@joint-ops/hitlimit-bun](https://www.npmjs.com/package/@joint-ops/hitlimit-bun)**: the same API built for Bun (Bun.serve, Elysia, Hono, native `bun:sqlite`)
- **[@joint-ops/hitlimit-types](https://www.npmjs.com/package/@joint-ops/hitlimit-types)**: the shared types, for custom stores

[Docs](https://hitlimit.jointops.dev) · [Changelog](https://github.com/JointOps/hitlimit-monorepo/blob/main/CHANGELOG.md) · [Contributing](https://github.com/JointOps/hitlimit-monorepo/blob/main/CONTRIBUTING.md) · [Issues](https://github.com/JointOps/hitlimit-monorepo/issues)

## License

MIT
