<p align="center">
  <img src="../../assets/logo.svg" width="96" height="96" alt="hitlimit logo">
</p>

# @joint-ops/hitlimit-bun

> Rate limiting built for Bun. Not ported: built. Native `bun:sqlite`, Postgres through Bun SQL, and the hard parts handled for you.

[![npm version](https://img.shields.io/npm/v/@joint-ops/hitlimit-bun.svg)](https://www.npmjs.com/package/@joint-ops/hitlimit-bun)
[![CI](https://github.com/JointOps/hitlimit-monorepo/actions/workflows/ci.yml/badge.svg)](https://github.com/JointOps/hitlimit-monorepo/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/@joint-ops/hitlimit-bun.svg)](https://github.com/JointOps/hitlimit-monorepo/blob/main/LICENSE)
[![third-party dependencies: 0](https://img.shields.io/badge/third--party%20dependencies-0-brightgreen.svg)](https://www.npmjs.com/package/@joint-ops/hitlimit-bun?activeTab=dependencies)
[![TypeScript](https://img.shields.io/badge/TypeScript-types%20included-blue.svg)](https://www.typescriptlang.org/)

<!-- BENCH:BUN_HERO -->
**638K ops/sec on Elysia** (memory store, 10K unique IPs), against 301K for elysia-rate-limit in the same benchmark. Native bun:sqlite. Atomic Lua. Postgres via Bun SQL. No third-party runtime dependencies. <sub>Measured 2026-12-20 on a 4-core Intel Xeon Processor, Linux x64, 16 GB RAM; your numbers will differ. [How we measure](https://hitlimit.jointops.dev/docs/benchmarks).</sub>
<!-- /BENCH:BUN_HERO -->

```bash
bun add @joint-ops/hitlimit-bun
```

```typescript
import { hitlimit } from '@joint-ops/hitlimit-bun'

Bun.serve({
  port: 3000,
  fetch: hitlimit({}, (req) => new Response('Hello!')) // 100 requests per minute per client IP. Done.
})
```

Works with **Bun.serve**, **Elysia** and **Hono**. One package, no adapter packages to install.

**[Docs](https://hitlimit.jointops.dev/docs/bun/quick-start)** · **[Benchmarks](https://hitlimit.jointops.dev/docs/benchmarks)** · **[Migrating from 1.x](https://hitlimit.jointops.dev/docs/guides/migrating-to-2)** · **[GitHub](https://github.com/JointOps/hitlimit-monorepo)**

> hitlimit is a young project: [what to check before adopting it](https://hitlimit.jointops.dev/docs/why-hitlimit) and [what other rate limiters do that it does not](https://hitlimit.jointops.dev/docs/comparison).

---

## How fast?

Each Bun framework against its usual rate limiter. Same machine, same scenario, losses included.

<!-- BENCH:CHART_BUN_FRAMEWORKS -->

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../../assets/charts/bun-frameworks-dark.svg">
  <img alt="Bun: hitlimit vs other rate limiters, per framework (Memory store, 10,000 unique IPs, one call at a time). Store only (no framework): hitlimit ~12M ops/s, rate-limiter-flexible ~2.5M ops/s (hitlimit 4.7x faster). Elysia: hitlimit 638K ops/s, elysia-rate-limit 301K ops/s (hitlimit 2.1x faster). Hono: hitlimit 426K ops/s, hono-rate-limiter 379K ops/s (within noise)." src="../../assets/charts/bun-frameworks.svg">
</picture>

<!-- /BENCH:CHART_BUN_FRAMEWORKS -->

<!-- BENCH:BUN_SOLO_NOTE -->
<sub>Bun.serve: measured for hitlimit only; no other rate limiter for it is in the benchmark suite.</sub>
<!-- /BENCH:BUN_SOLO_NOTE -->

Network stores are under [Benchmarks](#benchmarks) below; every store, the 2.0 algorithms and the method are on the [benchmarks page](https://hitlimit.jointops.dev/docs/benchmarks).

---

## What you get without thinking about it

| You write | hitlimit handles |
|-----------|------------------|
| `hitlimit({}, handler)` | 100 requests per minute per client IP (from `server.requestIP()`), counted in memory, with a JSON 429 body |
| nothing | `RateLimit-Limit` / `-Remaining` / `-Reset`, `X-RateLimit-*` and `Retry-After` on every rate-limited response, all on by default |
| `trustProxy: 1` | The client IP behind your load balancer: the right-most `X-Forwarded-For` entry your proxy added, so addresses a client forges further left are ignored. Presets: `'cloudflare'`, `'vercel'`, `'fly'`, `'aws'` |
| nothing | IPv6 clients are counted by their /56 network, so switching address inside one subnet does not dodge the limit. `ipv6Subnet` changes the prefix length, `false` turns it off |
| `store: sqliteStore({ path: './ratelimit.db' })` | Persistence through Bun's built-in `bun:sqlite`: no native addon to compile, no driver to install |
| `store: redisStore({ url })` | One atomic Lua script per check with one limit (several with `limits`). Commands time out after 2 s (the `timeout` default) instead of hanging while Redis is down |
| `fallback: true` | Redis down? Keep limiting in memory, switch back once it answers |
| `ban: { threshold: 5, duration: '1h' }` | Repeat offenders blocked for an hour, with `X-RateLimit-Ban` headers and the real time left in `Retry-After` |
| a wrong option value | A `ConfigError` at start-up that says what to write, not a silent misconfiguration at 3 a.m. |

A realistic setup still fits in one object:

```typescript
import { hitlimit } from '@joint-ops/hitlimit-bun'
import { redisStore } from '@joint-ops/hitlimit-bun/stores/redis'

Bun.serve({
  fetch: hitlimit({
    trustProxy: 1,                                     // one load balancer in front
    store: redisStore({ url: process.env.REDIS_URL }), // shared across instances
    fallback: true,                                    // Redis down? count in memory meanwhile
    tiers: { free: { limit: 100 }, pro: { limit: 5000 } },
    tier: (req) => req.headers.get('x-plan') ?? 'free',
    ban: { threshold: 5, duration: '1h' }              // 5 strikes, out for an hour
  }, handler)
})
```

[Proxies guide](https://hitlimit.jointops.dev/docs/guides/proxies).

---

## New in 2.0

Sliding-window and token-bucket algorithms, request `cost`, several `limits`, `queue`, the `fallback` store, `trustProxy`, `ipv6Subnet`, `get()` / `reset()` (and `consume(key)` since 2.1) on every limiter, IETF header drafts, and the Redis Cluster, Upstash and KiviDB stores. All of it is shown under [Features](#features) and [Stores](#stores) below.

**Upgrading from 1.x?** A few defaults changed (for example the Hono default key, IPv6 clients counted by /56 network, and the Redis key layout): read the [migration guide](https://hitlimit.jointops.dev/docs/guides/migrating-to-2) and the [changelog](https://github.com/JointOps/hitlimit-monorepo/blob/main/CHANGELOG.md).

---

## Frameworks

```typescript
// Bun.serve
import { hitlimit } from '@joint-ops/hitlimit-bun'
Bun.serve({ fetch: hitlimit({ limit: 100, window: '1m' }, (req) => new Response('Hello!')) })

// Elysia: keyed on server.requestIP(request)
import { Elysia } from 'elysia'
import { hitlimit } from '@joint-ops/hitlimit-bun/elysia'
new Elysia().use(hitlimit({ limit: 100, window: '1m' })).get('/', () => 'Hello!').listen(3000)

// Hono: keyed on the connection address from Bun.serve
import { Hono } from 'hono'
import { hitlimit } from '@joint-ops/hitlimit-bun/hono'
const app = new Hono()
app.use(hitlimit({ limit: 100, window: '1m' }))
Bun.serve({ port: 3000, fetch: app.fetch })
```

Need to check the limit yourself? `createHitLimit(...).check(req, server)` gives the 429 `Response`, or `null` when the request may continue. It returns the value directly when the key, `skip` and store are all synchronous, and a promise otherwise, so always `await` it:

```typescript
import { createHitLimit } from '@joint-ops/hitlimit-bun'

const limiter = createHitLimit({ limit: 100, window: '1m' })

Bun.serve({
  async fetch(req, server) {
    const blocked = await limiter.check(req, server)
    if (blocked) return blocked
    return new Response('OK')
  }
})
```

---

## Stores

Swap one option; the rest of your config stays the same.

| Store | Import | Driver | Good for |
|-------|--------|--------|----------|
| Memory (default) | built in | none | one process; capped at 100,000 keys by default (`maxKeys`) |
| SQLite | `/stores/sqlite` | none (`bun:sqlite`) | one server; survives restarts when you pass `path` (in-memory without it) |
| Redis (+ Cluster) | `/stores/redis` | `ioredis` | many instances; `cluster: { nodes }` for Redis Cluster |
| Valkey | `/stores/valkey` | `ioredis` | Redis-compatible, BSD licensed |
| DragonflyDB | `/stores/dragonfly` | `ioredis` | Redis-compatible, multi-threaded |
| KiviDB | `/stores/kividb` | `ioredis` | Redis-compatible (needs a Lua-enabled build) |
| Postgres | `/stores/postgres` | none (Bun SQL) | the database you already run |
| MongoDB | `/stores/mongodb` | `mongodb` | MEAN / MERN stacks |
| MySQL | `/stores/mysql` | `mysql2` | LAMP stacks, RDS |
| Drizzle (new in 2.1) | `/stores/drizzle` | `drizzle-orm` + `pg` / `mysql2` (SQLite: `bun:sqlite`) | apps on Drizzle ORM: Postgres, MySQL or SQLite through your `db` |
| Prisma (new in 2.1) | `/stores/prisma` | `@prisma/client` 7 + driver adapter | apps on Prisma: Postgres, MySQL or SQLite through your `PrismaClient` |
| Upstash | `/stores/upstash` | none (`fetch`) | serverless, over the REST API |
| DynamoDB (new in 2.1) | `/stores/dynamo` | `@aws-sdk/client-dynamodb` | AWS and Lambda, one table |
| etcd (new in 2.1) | `/stores/etcd` | `etcd3` | etcd is what you have and traffic is moderate |
| Memcached (new in 2.1) | `/stores/memcached` | `memcache-client` | one Memcached server; counts may be evicted |
| Cluster (new in 2.1) | `/stores/cluster` | none | one count for all worker processes of one machine |
| Multi-region (new in 2.1) | `/stores/multi-region` | the regions' stores | one limit across regions, answered by the nearest store |

Import paths start with `@joint-ops/hitlimit-bun`. Every algorithm, `cost`, `limits` and bans work on every built-in store. (Cloudflare Durable Objects are in the Node.js package, [`@joint-ops/hitlimit`](https://www.npmjs.com/package/@joint-ops/hitlimit).)

```typescript
import { sqliteStore } from '@joint-ops/hitlimit-bun/stores/sqlite'
import { redisStore } from '@joint-ops/hitlimit-bun/stores/redis'
import { postgresStore } from '@joint-ops/hitlimit-bun/stores/postgres'
import { drizzleStore } from '@joint-ops/hitlimit-bun/stores/drizzle'
import { prismaStore } from '@joint-ops/hitlimit-bun/stores/prisma'
import { dynamoStore } from '@joint-ops/hitlimit-bun/stores/dynamo'
import { clusterStore } from '@joint-ops/hitlimit-bun/stores/cluster'

hitlimit({ store: sqliteStore({ path: './ratelimit.db' }) }, handler)
hitlimit({ store: redisStore({ url: 'redis://localhost:6379' }) }, handler)
hitlimit({ store: redisStore({ cluster: { nodes: [{ host: '10.0.0.1', port: 6379 }] } }) }, handler)
hitlimit({ store: postgresStore({ url: process.env.DATABASE_URL }) }, handler) // or { client: new SQL(...) }
hitlimit({ store: drizzleStore({ db }) }, handler)              // a drizzle() database
hitlimit({ store: prismaStore({ client: prisma, dialect: 'postgres' }) }, handler)
hitlimit({ store: dynamoStore({ client, tableName: 'rate-limits' }) }, handler)
hitlimit({ store: clusterStore() }, handler)                    // clusterPrimary() in the primary
```

Every store's options: [Bun stores docs](https://hitlimit.jointops.dev/docs/bun/api/stores).

---

## Features

```typescript
// Algorithms, cost, several limits
hitlimit({ limit: 100, window: '1m', algorithm: 'sliding-window' }, handler)
hitlimit({ limit: 100, window: '1m', algorithm: 'token-bucket', burst: 20 }, handler)
hitlimit({ limit: 10, window: '1s', algorithm: 'leaky-bucket', queue: true }, handler)  // new in 2.1: one request every 100 ms
hitlimit({ limits: [{ limit: 5, window: '1s' }, { limit: 100, window: '1m' }] }, handler)

// Tiers, groups, custom keys, skips
hitlimit({ tiers: { free: { limit: 100, window: '1h' }, pro: { limit: 5000, window: '1h' } }, tier: (req) => req.headers.get('x-tier') || 'free' }, handler)
hitlimit({ group: (req) => req.headers.get('x-team-id') || 'default' }, handler)
hitlimit({ key: (req) => req.headers.get('x-api-key') || 'anon' }, handler)
hitlimit({ skip: (req) => new URL(req.url).pathname === '/health' }, handler)

// 5 failed logins per 15 minutes; successful ones are refunded
hitlimit({ limit: 5, window: '15m', skipSuccessfulRequests: true }, handler)

// New in 2.1: a limit per request, allow and block lists, longer repeat bans
hitlimit({ limit: async (req) => (await getPlan(req)).limit, window: '1h' }, handler)
hitlimit({ allowList: ['10.0.0.0/8'], blockList: ['198.51.100.0/24'] }, handler)
hitlimit({
  ban: { threshold: 5, duration: '10m', backoff: 2, maxDuration: '1d' },
  onBan: ({ key, duration }) => console.warn(`${key} banned for ${duration} ms`),
  blockCache: true                                      // blocked clients answered from memory
}, handler)

// Wait instead of 429; keep limiting while the store is down
hitlimit({ limit: 10, window: '1s', queue: { maxWait: '2s', maxQueue: 20 } }, handler)
hitlimit({ store: redisStore({ url }), fallback: true }, handler)

// Decide per request when the store, key function or response formatter throws (default: 'allow')
hitlimit({ onStoreError: (err, req) => new URL(req.url).pathname.startsWith('/admin') ? 'deny' : 'allow' }, handler)
```

Read or reset a client from your own code:

```typescript
const fetch = hitlimit({ limit: 5, window: '15m', ban: { threshold: 10, duration: '1h' } }, handler)
Bun.serve({ fetch })

await fetch.get(req, server)      // { limit, remaining, resetIn, ... } or null, without counting
await fetch.reset('203.0.113.7')  // clears the count, ban and violations
await fetch.penalty('203.0.113.7', 10)  // new in 2.1: use up 10 points; reward() gives them back
await fetch.block('203.0.113.7', '1h')  // new in 2.1: refuse the client for an hour (needs the ban option)
```

### WebSocket messages

New in 2.1. `limitMessages` limits what a client sends after it connects, with the same options and stores; messages over the limit never reach your handler:

```typescript
import { limitMessages } from '@joint-ops/hitlimit-bun/ws'   // Hono: from '@joint-ops/hitlimit-bun/hono'

Bun.serve({
  fetch: (req, server) => server.upgrade(req) ? undefined : new Response('Expected a WebSocket'),
  websocket: limitMessages({ limit: 20, window: '10s' }, {
    message(ws, message) { ws.send(message) }                // onLimit: 'close' closes the socket instead of dropping
  })
})
```

[WebSocket docs](https://hitlimit.jointops.dev/docs/adapters/websocket).

### Limit without a request

A background job or a queue worker has a key but no request. `consume(key)` counts it as a request resolving to that key would be counted, in the same count:

```typescript
const { allowed, info } = await fetch.consume(`tenant:${id}`, { cost: recipients.length })  // info: null if the store failed
```

The top-level `limit` and `window` apply (not `tiers`); `key`, `skip` and a `cost` function are not called; no headers. The limiter's own `onStoreError` takes a request, so pass `consume(key, { onStoreError })` on a limiter that has one ([docs](https://hitlimit.jointops.dev/docs/bun/api/hitlimit#consume)).

Elysia: `ctx.hitlimit.get(ctx)`. `queue` works on `hitlimit(options, handler)` and the Elysia and Hono adapters, not on `createHitLimit().check()`.

Default 429 body (or pass `response` as an object or a function of `info`):

```json
{ "hitlimit": true, "message": "Whoa there! Rate limit exceeded.", "limit": 100, "remaining": 0, "resetIn": 42 }
```

Every option with its default: [Bun API reference](https://hitlimit.jointops.dev/docs/bun/api/hitlimit#options).

---

## Benchmarks

<!-- BENCH:CHART_BUN_NETWORK -->

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../../assets/charts/bun-network-dark.svg">
  <img alt="Bun: hitlimit vs other rate limiters on network stores (10,000 unique IPs; the store runs on the same machine as the benchmark). Store only · Redis · 64 calls in flight: hitlimit ~200K ops/s, rate-limiter-flexible ~130K ops/s (hitlimit 1.5x faster). Store only · Postgres · 64 calls in flight: hitlimit ~22K ops/s, rate-limiter-flexible 17.6K ops/s (hitlimit 1.3x faster). Store only · MongoDB · 64 calls in flight: hitlimit ~15K ops/s, rate-limiter-flexible ~13K ops/s (within noise). Store only · MySQL · 64 calls in flight: hitlimit ~4.4K ops/s, rate-limiter-flexible 3.2K ops/s (hitlimit 1.4x faster). Hono · Redis · 64 calls in flight: hitlimit 145K ops/s, hono-rate-limiter 116K ops/s (hitlimit 1.3x faster)." src="../../assets/charts/bun-network.svg">
</picture>

<!-- /BENCH:CHART_BUN_NETWORK -->

<details>
<summary>The numbers as tables</summary>

<!-- BENCH:BUN_COMPETITOR_TABLE -->
| Framework | hitlimit | Competitor | Result |
|-----------|----------|------------|--------|
| Store only | ~12M | rate-limiter-flexible: ~2.5M | hitlimit 4.7x |
| Elysia | 638K | elysia-rate-limit: 301K | hitlimit 2.1x |
| Hono | 426K | hono-rate-limiter: 379K | within noise |

Memory store, 10,000 unique IPs, ops/sec. "Within noise" means the gap is smaller than the run-to-run spread.
<!-- /BENCH:BUN_COMPETITOR_TABLE -->

<!-- BENCH:BUN_STORE_TABLE -->
| Store | 1 call at a time | 64 calls in flight | When to use |
|-------|------------------|------------------|-------------|
| Memory | ~12M | n/a (in-process) | Single server, no persistence needed |
| bun:sqlite | 591K | n/a (in-process) | Single server, need persistence |
| Redis | 12.3K | ~200K | Multi-server / distributed |
| Valkey | 12.4K | ~230K | Multi-server / Redis-compatible, open source |
| DragonflyDB | not re-measured for v2.0.0 | | Multi-server / Redis-compatible, multi-threaded |
| KiviDB | 12.1K | ~220K | Multi-server / Redis-compatible |
| Postgres | 5.7K | ~22K | Multi-server / already using Postgres |
| MongoDB | ~3K | ~15K | Multi-server / NoSQL infrastructure |
| MySQL | 2K | ~4.4K | Multi-server / existing MySQL |

Store only (`store.hit()` called directly, no framework), 10,000 unique IPs, ops/sec. Network stores ran on the same machine as the benchmark, so one call at a time measures the round-trip, not the store.
<!-- /BENCH:BUN_STORE_TABLE -->

</details>

<!-- BENCH:NOTE -->
> **About these numbers.** Measured on 2026-12-20 on one machine (4-core Intel Xeon Processor, Linux x64, 16 GB RAM, Node.js v22.23.5, Bun 1.4.4, median of 2 passes), with hitlimit 2.0.0. We work hard to keep the benchmarks fair and accurate, but results vary with hardware, runtime versions and workload, so treat them as a guide and trust your own numbers: `pnpm install && pnpm benchmark:cli quick` runs the memory and SQLite suite on your machine. Method, every result and the source: [benchmarks page](https://hitlimit.jointops.dev/docs/benchmarks) · [benchmarks/](https://github.com/JointOps/hitlimit-monorepo/tree/main/benchmarks).
<!-- /BENCH:NOTE -->

---

## For AI agents

- **Install:** `bun add @joint-ops/hitlimit-bun`. The adapters for Bun.serve, Elysia and Hono and every store are in this package; a network store needs only its driver.
- **Default:** with no options (`hitlimit({}, handler)` for Bun.serve, `hitlimit()` on Elysia and Hono) the limit is 100 requests per minute per client IP, in memory, with rate-limit headers and a JSON 429. Imports per framework are under [Frameworks](#frameworks).
- **Two settings matter in production:** `trustProxy` behind a load balancer or CDN, and a shared `store` when there is more than one instance.
- **Machine-readable docs:** [llms.txt](https://hitlimit.jointops.dev/llms.txt) (index), [llms-full.txt](https://hitlimit.jointops.dev/llms-full.txt) (the whole reference in one file), and every docs page as Markdown by adding `.md` to its URL.

---

## Compared with alternatives

| Library | Works with | Stores built in |
|---------|-----------|-----------------|
| **hitlimit-bun** | Bun.serve, Elysia, Hono | the 17 above |
| elysia-rate-limit | Elysia | in-memory LRU (5,000 entries by default); custom context interface |
| hono-rate-limiter | Hono | memory, Redis, Unstorage |
| rate-limiter-flexible | any (you call `consume()`) | memory, Redis, Valkey, Upstash Redis, Memcached, MongoDB, MySQL, PostgreSQL, SQLite, DynamoDB, Prisma, Drizzle, etcd, Node cluster, PM2 |

Fair to say: those libraries have larger communities, and some cover things hitlimit does not. Where hitlimit trails or ties in our benchmarks, the charts above show it. Details, versions checked and gaps: [comparison](https://hitlimit.jointops.dev/docs/comparison).

---

## Related

- **[@joint-ops/hitlimit](https://www.npmjs.com/package/@joint-ops/hitlimit)**: the same API for Node.js (Express, Fastify, Hono, NestJS, Koa, h3 / Nuxt, Node.js `http`, Web `Request`/`Response`), plus Cloudflare Durable Objects
- **[@joint-ops/hitlimit-types](https://www.npmjs.com/package/@joint-ops/hitlimit-types)**: the shared types, for custom stores

[Docs](https://hitlimit.jointops.dev/docs/bun/quick-start) · [Changelog](https://github.com/JointOps/hitlimit-monorepo/blob/main/CHANGELOG.md) · [Contributing](https://github.com/JointOps/hitlimit-monorepo/blob/main/CONTRIBUTING.md) · [Issues](https://github.com/JointOps/hitlimit-monorepo/issues)

## License

MIT
