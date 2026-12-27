<p align="center">
  <img src="../../assets/logo.svg" width="96" height="96" alt="hitlimit logo">
</p>

# @joint-ops/hitlimit

> One rate limiter for Express, Fastify, Hono, NestJS, Koa, h3 and Web handlers, stores included. One line to start; the hard parts (proxies, headers, outages, bans, fairness) are handled for you.

[![npm version](https://img.shields.io/npm/v/@joint-ops/hitlimit.svg)](https://www.npmjs.com/package/@joint-ops/hitlimit)
[![CI](https://github.com/JointOps/hitlimit-monorepo/actions/workflows/ci.yml/badge.svg)](https://github.com/JointOps/hitlimit-monorepo/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/@joint-ops/hitlimit.svg)](https://github.com/JointOps/hitlimit-monorepo/blob/main/LICENSE)
[![third-party dependencies: 0](https://img.shields.io/badge/third--party%20dependencies-0-brightgreen.svg)](https://www.npmjs.com/package/@joint-ops/hitlimit?activeTab=dependencies)
[![TypeScript](https://img.shields.io/badge/TypeScript-types%20included-blue.svg)](https://www.typescriptlang.org/)

<!-- BENCH:NODE_HERO -->
**~6.3M ops/sec through Express** (memory store, 10K unique IPs), against 750K for express-rate-limit in the same benchmark. No third-party runtime dependencies. One line to protect any Node.js API. <sub>Measured 2026-12-20 on a 4-core Intel Xeon Processor, Linux x64, 16 GB RAM; your numbers will differ. [How we measure](https://hitlimit.jointops.dev/docs/benchmarks).</sub>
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

> hitlimit is a young project: [what to check before adopting it](https://hitlimit.jointops.dev/docs/why-hitlimit) and [what other rate limiters do that it does not](https://hitlimit.jointops.dev/docs/comparison).

---

## How fast?

Every framework, against the rate limiter people usually reach for on it. Same machine, same scenario, losses included.

<!-- BENCH:CHART_NODE_FRAMEWORKS -->

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../../assets/charts/node-frameworks-dark.svg">
  <img alt="Node.js: hitlimit vs other rate limiters, per framework (Memory store, 10,000 unique IPs, one call at a time). Store only (no framework): hitlimit ~13M ops/s, rate-limiter-flexible ~2.9M ops/s (hitlimit 4.5x faster). Express: hitlimit ~6.3M ops/s, express-rate-limit 750K ops/s (hitlimit 8.4x faster), rate-limiter-flexible ~2.2M ops/s (hitlimit 2.9x faster). Fastify: hitlimit ~60K ops/s, @fastify/rate-limit 61.2K ops/s (within noise). Hono: hitlimit 245K ops/s, hono-rate-limiter 211K ops/s (hitlimit 1.2x faster). NestJS: hitlimit ~480K ops/s, @nestjs/throttler 128K ops/s (hitlimit 3.8x faster)." src="../../assets/charts/node-frameworks.svg">
</picture>

<!-- /BENCH:CHART_NODE_FRAMEWORKS -->

Network stores are under [Benchmarks](#benchmarks) below; every store, the 2.0 algorithms and the method are on the [benchmarks page](https://hitlimit.jointops.dev/docs/benchmarks).

---

## What you get without thinking about it

| You write | hitlimit handles |
|-----------|------------------|
| `hitlimit()` | 100 requests per minute per client, counted in memory, with a JSON 429 body |
| nothing | `RateLimit-Limit` / `-Remaining` / `-Reset`, `X-RateLimit-*` and `Retry-After` on every rate-limited response, all on by default |
| `trustProxy: 1` | The client IP behind your load balancer: the right-most `X-Forwarded-For` entry your proxy added, so addresses a client forges further left are ignored. Presets: `'cloudflare'`, `'vercel'`, `'fly'`, `'aws'` |
| nothing | IPv6 clients are counted by their /56 network, so switching address inside one subnet does not dodge the limit. `ipv6Subnet` changes the prefix length, `false` turns it off |
| `store: redisStore({ url })` | One atomic Lua script per check with one limit (several with `limits`). Commands time out after 2 s (the `timeout` default) instead of hanging while Redis is down |
| `fallback: true` | Redis down? Keep limiting in memory, switch back once it answers |
| `ban: { threshold: 5, duration: '1h' }` | Repeat offenders blocked for an hour, with `X-RateLimit-Ban` headers and the real time left in `Retry-After` |
| a wrong option value | A `ConfigError` at start-up that says what to write (`cost: 5 is more than limit: 2, so every request would be blocked. Lower the cost or raise the limit.`), not a silent misconfiguration at 3 a.m. |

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

Without `trustProxy`, Express, NestJS and Fastify key on `req.ip` and Koa on `ctx.ip`, so their own proxy settings keep working. [Proxies guide](https://hitlimit.jointops.dev/docs/guides/proxies).

---

## New in 2.0

Sliding-window and token-bucket algorithms, request `cost`, several `limits`, `queue`, the `fallback` store, `trustProxy`, `ipv6Subnet`, `limiter.get()` / `.reset()` (and `.consume(key)` since 2.1), IETF header drafts, the Koa, h3 / Nuxt and Web adapters, and the Redis Cluster, Upstash, KiviDB and Cloudflare Durable Objects stores. All of it is shown under [Features](#features) and [Stores](#stores) below.

**Upgrading from 1.x?** A few defaults changed (for example the Hono default key, IPv6 clients counted by /56 network, and the Redis key layout): read the [migration guide](https://hitlimit.jointops.dev/docs/guides/migrating-to-2) and the [changelog](https://github.com/JointOps/hitlimit-monorepo/blob/main/CHANGELOG.md).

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

**Raw Node.js HTTP**: `createHitLimit()` from `@joint-ops/hitlimit/node`, then `const result = await limiter.check(req)` and answer with `result.headers` and `result.body` when `result.allowed` is false. [Example](https://hitlimit.jointops.dev/docs/adapters/node).

**Web Request/Response** (Next.js route handlers, Remix, SvelteKit, Astro, Deno, Cloudflare Workers):

```typescript
import { createHitLimit } from '@joint-ops/hitlimit/web'

const limiter = createHitLimit({ limit: 10, window: '1m', trustProxy: 'vercel' })

export async function GET(request: Request) {
  const { response, headers } = await limiter.limit(request)
  if (response) return response // the 429
  return Response.json({ hello: 'world' }, { headers })
}
```

`withHitLimit(options, handler)` wraps a whole handler, for example a Cloudflare Worker's `fetch`. A `Request` has no socket address: set `trustProxy` or pass a `key`. With neither, the default key is the first `X-Forwarded-For` entry, then `X-Real-IP`, and hitlimit warns once at start-up because clients can forge those headers. The Web adapter is tested with the standard `Request`/`Response` classes on Node.js, not inside Next.js, Deno or Workers.

---

## Stores

Swap one option; the rest of your config stays the same. Drivers are optional peer dependencies: install only the one you use.

| Store | Import | Driver | Good for |
|-------|--------|--------|----------|
| Memory (default) | built in | none | one process; capped at 100,000 keys by default (`maxKeys`) |
| SQLite | `/stores/sqlite` | `better-sqlite3` | one server; survives restarts when you pass `path` (in-memory without it) |
| Redis (+ Cluster) | `/stores/redis` | `ioredis` | many instances; `cluster: { nodes }` for Redis Cluster |
| Valkey | `/stores/valkey` | `ioredis` | Redis-compatible, BSD licensed |
| DragonflyDB | `/stores/dragonfly` | `ioredis` | Redis-compatible, multi-threaded |
| KiviDB | `/stores/kividb` | `ioredis` | Redis-compatible (needs a Lua-enabled build) |
| Postgres | `/stores/postgres` | `pg` | the database you already run |
| MongoDB | `/stores/mongodb` | `mongodb` | MEAN / MERN stacks |
| MySQL | `/stores/mysql` | `mysql2` | LAMP stacks, RDS |
| Drizzle (new in 2.1) | `/stores/drizzle` | `drizzle-orm` + your driver | apps on Drizzle ORM: Postgres, MySQL or SQLite through your `db` |
| Prisma (new in 2.1) | `/stores/prisma` | `@prisma/client` 7 + driver adapter | apps on Prisma: Postgres, MySQL or SQLite through your `PrismaClient` |
| Upstash | `/stores/upstash` | none (`fetch`) | serverless and edge, over the REST API |
| Cloudflare Durable Objects | `/stores/cloudflare` | none | Workers: exact counts, no external database |
| DynamoDB (new in 2.1) | `/stores/dynamo` | `@aws-sdk/client-dynamodb` | AWS and Lambda, one table |
| etcd (new in 2.1) | `/stores/etcd` | `etcd3` | etcd is what you have and traffic is moderate |
| Memcached (new in 2.1) | `/stores/memcached` | `memcache-client` | one Memcached server; counts may be evicted |
| Cluster (new in 2.1) | `/stores/cluster` | none (`pm2` for PM2) | one count for all worker processes of one machine |
| Multi-region (new in 2.1) | `/stores/multi-region` | the regions' stores | one limit across regions, answered by the nearest store |

Import paths start with `@joint-ops/hitlimit`. Every algorithm, `cost`, `limits` and bans work on every built-in store.

```javascript
import { sqliteStore } from '@joint-ops/hitlimit/stores/sqlite'
import { redisStore } from '@joint-ops/hitlimit/stores/redis'
import { postgresStore } from '@joint-ops/hitlimit/stores/postgres'
import { upstashStore } from '@joint-ops/hitlimit/stores/upstash'
import { drizzleStore } from '@joint-ops/hitlimit/stores/drizzle'
import { prismaStore } from '@joint-ops/hitlimit/stores/prisma'
import { dynamoStore } from '@joint-ops/hitlimit/stores/dynamo'
import { clusterStore } from '@joint-ops/hitlimit/stores/cluster'

hitlimit({ store: sqliteStore({ path: './ratelimit.db' }) })
hitlimit({ store: redisStore({ url: 'redis://localhost:6379' }) })
hitlimit({ store: redisStore({ cluster: { nodes: [{ host: '10.0.0.1', port: 6379 }] } }) })
hitlimit({ store: postgresStore({ pool }) })                    // a pg.Pool
hitlimit({ store: upstashStore() })                             // reads UPSTASH_REDIS_REST_URL / _TOKEN
hitlimit({ store: drizzleStore({ db }) })                       // a drizzle() database
hitlimit({ store: prismaStore({ client: prisma, dialect: 'postgres' }) })
hitlimit({ store: dynamoStore({ client, tableName: 'rate-limits' }) })
hitlimit({ store: clusterStore() })                             // clusterPrimary() in the primary
```

Cloudflare Durable Objects need a binding and a re-exported class: see the [Cloudflare guide](https://hitlimit.jointops.dev/docs/stores/cloudflare). Every store's options: [stores docs](https://hitlimit.jointops.dev/docs/stores/overview).

---

## Features

```javascript
// Algorithms, cost, several limits
hitlimit({ limit: 100, window: '1m', algorithm: 'sliding-window' })
hitlimit({ limit: 100, window: '1m', algorithm: 'token-bucket', burst: 20 })
hitlimit({ limit: 10, window: '1s', algorithm: 'leaky-bucket', queue: true })  // new in 2.1: one request every 100 ms
hitlimit({ limits: [{ limit: 5, window: '1s' }, { limit: 100, window: '1m' }] })
hitlimit({ limit: 1000, window: '1h', cost: (req) => req.path === '/export' ? 50 : 1 })

// Tiers, groups, custom keys, skips
hitlimit({ tiers: { free: { limit: 100, window: '1h' }, pro: { limit: 5000, window: '1h' } }, tier: (req) => req.user?.plan || 'free' })
hitlimit({ group: (req) => req.user.teamId })           // key becomes group:<teamId>:<client key>
hitlimit({ key: (req) => req.headers['x-api-key'] || req.ip })
hitlimit({ skip: (req) => req.path === '/health' })

// New in 2.1: a limit per request, allow and block lists, longer repeat bans
hitlimit({ limit: async (req) => (await getPlan(req.user)).limit, window: '1h' })
hitlimit({ allowList: ['10.0.0.0/8'], blockList: ['198.51.100.0/24'] })
hitlimit({
  ban: { threshold: 5, duration: '10m', backoff: 2, maxDuration: '1d' },
  onBan: ({ key, duration }) => console.warn(`${key} banned for ${duration} ms`),
  blockCache: true                                      // blocked clients answered from memory
})

// Wait instead of 429; keep limiting while the store is down
hitlimit({ limit: 10, window: '1s', queue: { maxWait: '2s', maxQueue: 20 } })
hitlimit({ store: redisStore({ url }), fallback: true })

// Decide per request when the store, key function or response formatter throws (default: 'allow')
hitlimit({ onStoreError: (err, req) => req.path.startsWith('/admin') ? 'deny' : 'allow' })

// Logging: 429s, store errors, bans, fallback switches
import { pinoLogger } from '@joint-ops/hitlimit/loggers/pino'
hitlimit({ logger: pinoLogger(pino()) })
```

Read or reset a client from your own code (an admin endpoint, a test, a support tool):

```javascript
const limiter = hitlimit({ limit: 5, window: '15m', ban: { threshold: 10, duration: '1h' } })
app.post('/login', limiter, login)

await limiter.get(req)              // { limit, remaining, resetIn, ... } or null, without counting
await limiter.reset('203.0.113.7')  // clears the count, ban and violations
await limiter.penalty(req, 10)      // new in 2.1: use up 10 points; reward() gives them back
await limiter.block('203.0.113.7', '1h')  // new in 2.1: refuse the client for an hour (needs the ban option)
```

Fastify: `fastify.hitlimit.get(request)`; NestJS: inject `HitLimitService`.

### WebSocket messages

New in 2.1. `limitMessages` limits what a client sends after it connects, with the same options and stores; messages over the limit never reach your handler:

```javascript
import { limitMessages } from '@joint-ops/hitlimit/ws'   // Hono: from '@joint-ops/hitlimit/hono'

limitMessages(wss, { limit: 20, window: '10s' })         // wss: a WebSocketServer from ws; onLimit: 'close' closes the socket
```

[WebSocket docs](https://hitlimit.jointops.dev/docs/adapters/websocket).

### Limit without a request

A server action, a background job or a queue worker has a key but no request. `consume(key)` counts it as a request resolving to that key would be counted, in the same count:

```javascript
const { allowed, info } = await limiter.consume(email)          // { allowed, info } (info: null if the store failed)
await limiter.consume(`tenant:${id}`, { cost: recipients.length })
```

The top-level `limit` and `window` apply (not `tiers`); `key`, `skip` and a `cost` function are not called; no headers. The limiter's own `onStoreError` takes a request, so pass `consume(key, { onStoreError })` on a limiter that has one ([docs](https://hitlimit.jointops.dev/docs/api/hitlimit#consume)).

Default 429 body (or pass `response` as an object or a function of `info`):

```json
{ "hitlimit": true, "message": "Whoa there! Rate limit exceeded.", "limit": 100, "remaining": 0, "resetIn": 42 }
```

Every option with its default: [configuration reference](https://hitlimit.jointops.dev/docs/configuration/options).

---

## Benchmarks

<!-- BENCH:CHART_NODE_NETWORK -->

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../../assets/charts/node-network-dark.svg">
  <img alt="Node.js: hitlimit vs other rate limiters on network stores (10,000 unique IPs; the store runs on the same machine as the benchmark). Store only · Redis · 64 calls in flight: hitlimit 214K ops/s, rate-limiter-flexible 112K ops/s (hitlimit 1.9x faster). Store only · Postgres · 64 calls in flight: hitlimit 17.6K ops/s, rate-limiter-flexible 16.4K ops/s (within noise). Store only · MongoDB · 64 calls in flight: hitlimit ~12K ops/s, rate-limiter-flexible ~13K ops/s (within noise). Store only · MySQL · 64 calls in flight: hitlimit ~4.4K ops/s, rate-limiter-flexible 3.2K ops/s (hitlimit 1.4x faster). Express · Redis · 64 calls in flight: hitlimit ~200K ops/s, rate-limiter-flexible 118K ops/s (hitlimit 1.7x faster). Express · Postgres · 64 calls in flight: hitlimit 17.8K ops/s, rate-limiter-flexible 16.7K ops/s (within noise). Express · MongoDB · 64 calls in flight: hitlimit ~14K ops/s, rate-limiter-flexible ~12K ops/s (within noise). Express · MySQL · 64 calls in flight: hitlimit 4.3K ops/s, rate-limiter-flexible 3.4K ops/s (hitlimit 1.3x faster). Fastify · Redis · 64 calls in flight: hitlimit 45.8K ops/s, @fastify/rate-limit ~33K ops/s (hitlimit 1.4x faster). Hono · Redis · 64 calls in flight: hitlimit ~110K ops/s, hono-rate-limiter 77.4K ops/s (hitlimit 1.5x faster)." src="../../assets/charts/node-network.svg">
</picture>

<!-- /BENCH:CHART_NODE_NETWORK -->

<details>
<summary>The numbers as tables</summary>

<!-- BENCH:NODE_COMPETITOR_TABLE -->
| Framework | hitlimit | Competitor | Result |
|-----------|----------|------------|--------|
| Store only | ~13M | rate-limiter-flexible: ~2.9M | hitlimit 4.5x |
| Express | ~6.3M | express-rate-limit: 750K | hitlimit 8.4x |
| Express | ~6.3M | rate-limiter-flexible: ~2.2M | hitlimit 2.9x |
| Fastify | ~60K | @fastify/rate-limit: 61.2K | within noise (@fastify/rate-limit slightly higher) |
| Hono | 245K | hono-rate-limiter: 211K | hitlimit 1.2x |
| NestJS | ~480K | @nestjs/throttler: 128K | hitlimit 3.8x |

Memory store, 10,000 unique IPs, ops/sec. "Within noise" means the gap is smaller than the run-to-run spread.
<!-- /BENCH:NODE_COMPETITOR_TABLE -->

<!-- BENCH:NODE_STORE_TABLE -->
| Store | 1 call at a time | 64 calls in flight | When to use |
|-------|------------------|------------------|-------------|
| Memory | ~13M | n/a (in-process) | Single server, no persistence needed |
| SQLite | 489K | n/a (in-process) | Single server, need persistence |
| Redis | 11.5K | 214K | Multi-server / distributed |
| Valkey | 11.1K | 225K | Multi-server / Redis-compatible, open source |
| DragonflyDB | not re-measured for v2.0.0 | | Multi-server / Redis-compatible, multi-threaded |
| KiviDB | 10.4K | ~230K | Multi-server / Redis-compatible |
| Postgres | 5.3K | 17.6K | Multi-server / already using Postgres |
| MongoDB | ~2.8K | ~12K | Multi-server / NoSQL infrastructure |
| MySQL | ~1.7K | ~4.4K | Multi-server / existing MySQL |

Store only (`store.hit()` called directly, no framework), 10,000 unique IPs, ops/sec. Network stores ran on the same machine as the benchmark, so one call at a time measures the round-trip, not the store.
<!-- /BENCH:NODE_STORE_TABLE -->

</details>

<!-- BENCH:NOTE -->
> **About these numbers.** Measured on 2026-12-20 on one machine (4-core Intel Xeon Processor, Linux x64, 16 GB RAM, Node.js v22.23.5, Bun 1.4.4, median of 2 passes), with hitlimit 2.0.0. We work hard to keep the benchmarks fair and accurate, but results vary with hardware, runtime versions and workload, so treat them as a guide and trust your own numbers: `pnpm install && pnpm benchmark:cli quick` runs the memory and SQLite suite on your machine. Method, every result and the source: [benchmarks page](https://hitlimit.jointops.dev/docs/benchmarks) · [benchmarks/](https://github.com/JointOps/hitlimit-monorepo/tree/main/benchmarks).
<!-- /BENCH:NOTE -->

---

## For AI agents

- **Install:** `npm install @joint-ops/hitlimit`. The adapters for Express, Fastify, Hono, NestJS, Koa, h3 / Nuxt, Node.js `http` and Web `Request`/`Response` and every store are in this package; a network store needs only its driver.
- **Default:** `hitlimit()` is 100 requests per minute per client IP, in memory, with rate-limit headers and a JSON 429. Imports per framework are in the [Frameworks](#frameworks) table.
- **Two settings matter in production:** `trustProxy` behind a load balancer or CDN, and a shared `store` when there is more than one instance.
- **Machine-readable docs:** [llms.txt](https://hitlimit.jointops.dev/llms.txt) (index), [llms-full.txt](https://hitlimit.jointops.dev/llms-full.txt) (the whole reference in one file), and every docs page as Markdown by adding `.md` to its URL.

---

## Compared with alternatives

| Library | Works with | Stores built in |
|---------|-----------|-----------------|
| **hitlimit** | Express, Fastify, Hono, NestJS, Koa, h3, Node.js `http`, Web `Request`/`Response` (and Bun via `@joint-ops/hitlimit-bun`) | the 18 above |
| express-rate-limit | Express | memory; others as separate packages |
| rate-limiter-flexible | any (you call `consume()`) | memory, Redis, Valkey, Upstash Redis, Memcached, MongoDB, MySQL, PostgreSQL, SQLite, DynamoDB, Prisma, Drizzle, etcd, Node cluster, PM2 |
| @nestjs/throttler | NestJS | memory; community Redis and MongoDB packages |
| hono-rate-limiter | Hono | memory, Redis, Unstorage |

Fair to say: those libraries have larger communities, and some cover things hitlimit does not (rate-limiter-flexible's `BurstyRateLimiter` and setting a key's count by hand, for example). Where hitlimit trails or ties in our benchmarks, the charts above show it. Details, versions checked and gaps: [comparison](https://hitlimit.jointops.dev/docs/comparison).

---

## Related

- **[@joint-ops/hitlimit-bun](https://www.npmjs.com/package/@joint-ops/hitlimit-bun)**: the same API built for Bun (Bun.serve, Elysia, Hono, native `bun:sqlite`)
- **[@joint-ops/hitlimit-types](https://www.npmjs.com/package/@joint-ops/hitlimit-types)**: the shared types, for custom stores

[Docs](https://hitlimit.jointops.dev) · [Changelog](https://github.com/JointOps/hitlimit-monorepo/blob/main/CHANGELOG.md) · [Contributing](https://github.com/JointOps/hitlimit-monorepo/blob/main/CONTRIBUTING.md) · [Issues](https://github.com/JointOps/hitlimit-monorepo/issues)

## License

MIT
