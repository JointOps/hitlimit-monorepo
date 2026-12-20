<p align="center">
  <img src="https://raw.githubusercontent.com/JointOps/hitlimit-monorepo/main/assets/logo.svg" width="96" height="96" alt="hitlimit logo">
</p>

# @joint-ops/hitlimit-bun

> Rate limiting built for Bun. Not ported: built. Native `bun:sqlite`, Postgres through Bun SQL, and the hard parts handled for you.

[![npm version](https://img.shields.io/npm/v/@joint-ops/hitlimit-bun.svg)](https://www.npmjs.com/package/@joint-ops/hitlimit-bun)
[![CI](https://github.com/JointOps/hitlimit-monorepo/actions/workflows/ci.yml/badge.svg)](https://github.com/JointOps/hitlimit-monorepo/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/@joint-ops/hitlimit-bun.svg)](https://github.com/JointOps/hitlimit-monorepo/blob/main/LICENSE)
[![third-party dependencies: 0](https://img.shields.io/badge/third--party%20dependencies-0-brightgreen.svg)](https://www.npmjs.com/package/@joint-ops/hitlimit-bun?activeTab=dependencies)
[![TypeScript](https://img.shields.io/badge/TypeScript-types%20included-blue.svg)](https://www.typescriptlang.org/)

<!-- BENCH:BUN_HERO -->
**515K ops/sec on Elysia** (memory store, 10K unique IPs), against 242K for elysia-rate-limit in the same benchmark. Native bun:sqlite. Atomic Lua. Postgres via Bun SQL. No third-party runtime dependencies. <sub>Measured 2026-12-19 on a 4-core Intel Xeon Processor, Linux x64, 16 GB RAM; your numbers will differ. [How we measure](https://hitlimit.jointops.dev/docs/benchmarks).</sub>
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

> Evaluating it? hitlimit is a young project. [Evaluating hitlimit](https://hitlimit.jointops.dev/docs/why-hitlimit) lists what to check before adopting it, the known limitations and when not to use it; the [comparison](https://hitlimit.jointops.dev/docs/comparison) covers what other rate limiters do that hitlimit does not.

---

## How fast?

Each Bun framework against its usual rate limiter. Same machine, same scenario, losses included.

<!-- BENCH:CHART_BUN_FRAMEWORKS -->

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/JointOps/hitlimit-monorepo/main/assets/charts/bun-frameworks-dark.svg?v=2026-12-19">
  <img alt="Bun: hitlimit vs other rate limiters, per framework (Memory store, 10,000 unique IPs, one call at a time). Store only (no framework): hitlimit ~11M ops/s, rate-limiter-flexible ~1.9M ops/s (hitlimit 5.7x faster). Elysia: hitlimit 515K ops/s, elysia-rate-limit 242K ops/s (hitlimit 2.1x faster). Hono: hitlimit 403K ops/s, hono-rate-limiter 356K ops/s (hitlimit 1.1x faster)." src="https://raw.githubusercontent.com/JointOps/hitlimit-monorepo/main/assets/charts/bun-frameworks.svg?v=2026-12-19">
</picture>

<!-- /BENCH:CHART_BUN_FRAMEWORKS -->

<!-- BENCH:BUN_SOLO_NOTE -->
<sub>Bun.serve: measured for hitlimit only; no other rate limiter for it is in the benchmark suite.</sub>
<!-- /BENCH:BUN_SOLO_NOTE -->

More charts (network stores, every store, 2.0 algorithms) and the method are in [Benchmarks](#benchmarks) below.

---

## What you get without thinking about it

| You write | hitlimit handles |
|-----------|------------------|
| `hitlimit({}, handler)` | 100 requests per minute per client IP (from `server.requestIP()`), counted in memory, with a JSON 429 body |
| nothing | `RateLimit-Limit` / `-Remaining` / `-Reset` (IETF), `X-RateLimit-*` and `Retry-After` on every 429, all on by default |
| `trustProxy: 1` | The client IP behind your load balancer: the right-most `X-Forwarded-For` entry your proxy added, so addresses a client forges further left are ignored. Presets: `'cloudflare'`, `'vercel'`, `'fly'`, `'aws'` |
| `store: sqliteStore()` | Persistence through Bun's built-in `bun:sqlite`: no native addon to compile, no driver to install |
| `store: redisStore({ url })` | One atomic Lua script per check. Commands time out after 2 s (the `timeout` default) instead of hanging while Redis is down |
| `fallback: true` | Redis down? Keep limiting in memory, switch back once it answers |
| `ban: { threshold: 5, duration: '1h' }` | Repeat offenders blocked for an hour, with `X-RateLimit-Ban` headers and the real time left in `Retry-After` |
| a wrong value | A `ConfigError` at start-up that says what to write, not a silent misconfiguration at 3 a.m. |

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

## What's new in 2.0

| Feature | In one line |
|---------|-------------|
| **Algorithms** | `algorithm: 'sliding-window'` (no double bursts at window edges) or `'token-bucket'` (with `burst`), on every built-in store. [Docs](https://hitlimit.jointops.dev/docs/configuration/algorithm) |
| **Request cost** | `cost: (req) => new URL(req.url).pathname === '/export' ? 50 : 1`. A request that does not fit is blocked and counts nothing. [Docs](https://hitlimit.jointops.dev/docs/configuration/cost) |
| **Several limits** | `limits: [{ limit: 5, window: '1s' }, { limit: 100, window: '1m' }]`, all must pass. [Docs](https://hitlimit.jointops.dev/docs/configuration/limits) |
| **Wait instead of 429** | `queue: true` holds a request until it fits (up to 5 s, 100 per key by default). [Docs](https://hitlimit.jointops.dev/docs/configuration/queue) |
| **Fallback store** | `fallback: true` keeps limiting in memory while the store is down. [Docs](https://hitlimit.jointops.dev/docs/configuration/fallback) |
| **Count by response** | `skipSuccessfulRequests` / `skipFailedRequests` / `isFailure`. [Docs](https://hitlimit.jointops.dev/docs/configuration/skip-responses) |
| **Read or reset a client** | `fetch.get(req, server)` (without counting) and `fetch.reset(key)`. [Docs](https://hitlimit.jointops.dev/docs/bun/api/hitlimit#get-reset) |
| **Proxy-aware client IP** | `trustProxy` on every adapter. [Guide](https://hitlimit.jointops.dev/docs/guides/proxies) |
| **IETF header drafts** | `headers: { standard: 'draft-6' \| 'draft-7' \| 'draft-8' }`. [Docs](https://hitlimit.jointops.dev/docs/configuration/headers) |
| **New stores** | Redis Cluster ([docs](https://hitlimit.jointops.dev/docs/stores/redis#cluster)), Upstash REST ([docs](https://hitlimit.jointops.dev/docs/stores/upstash)), KiviDB ([docs](https://hitlimit.jointops.dev/docs/stores/kividb)) |

Upgrading from 1.x? A few defaults changed (for example the Hono default key, which no longer trusts `X-Forwarded-For`, and the Redis key layout): read the [migration guide](https://hitlimit.jointops.dev/docs/guides/migrating-to-2) and the [changelog](https://github.com/JointOps/hitlimit-monorepo/blob/main/CHANGELOG.md).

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

Need to check the limit yourself? `createHitLimit` returns the 429 `Response` or `null`:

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
| SQLite | `/stores/sqlite` | none (`bun:sqlite`) | one server, survives restarts |
| Redis (+ Cluster) | `/stores/redis` | `ioredis` | many instances; `cluster: { nodes }` for Redis Cluster |
| Valkey | `/stores/valkey` | `ioredis` | Redis-compatible, BSD licensed |
| DragonflyDB | `/stores/dragonfly` | `ioredis` | Redis-compatible, multi-threaded |
| KiviDB | `/stores/kividb` | `ioredis` | Redis-compatible (needs a Lua-enabled build) |
| Postgres | `/stores/postgres` | none (Bun SQL) | the database you already run |
| MongoDB | `/stores/mongodb` | `mongodb` | MEAN / MERN stacks |
| MySQL / MariaDB | `/stores/mysql` | `mysql2` | LAMP stacks, RDS |
| Upstash | `/stores/upstash` | none (`fetch`) | serverless, over the REST API |

Import paths start with `@joint-ops/hitlimit-bun`. Every algorithm, `cost`, `limits` and bans work on every built-in store. (Cloudflare Durable Objects are in the Node.js package, [`@joint-ops/hitlimit`](https://www.npmjs.com/package/@joint-ops/hitlimit).)

```typescript
import { sqliteStore } from '@joint-ops/hitlimit-bun/stores/sqlite'
import { redisStore } from '@joint-ops/hitlimit-bun/stores/redis'
import { postgresStore } from '@joint-ops/hitlimit-bun/stores/postgres'

hitlimit({ store: sqliteStore({ path: './ratelimit.db' }) }, handler)
hitlimit({ store: redisStore({ url: 'redis://localhost:6379' }) }, handler)
hitlimit({ store: redisStore({ cluster: { nodes: [{ host: '10.0.0.1', port: 6379 }] } }) }, handler)
hitlimit({ store: postgresStore({ url: process.env.DATABASE_URL }) }, handler) // or { client: new SQL(...) }
```

Every store's options: [Bun stores docs](https://hitlimit.jointops.dev/docs/bun/api/stores).

---

## Features

```typescript
// Algorithms, cost, several limits
hitlimit({ limit: 100, window: '1m', algorithm: 'sliding-window' }, handler)
hitlimit({ limit: 100, window: '1m', algorithm: 'token-bucket', burst: 20 }, handler)
hitlimit({ limits: [{ limit: 5, window: '1s' }, { limit: 100, window: '1m' }] }, handler)

// Tiers, groups, custom keys, skips
hitlimit({ tiers: { free: { limit: 100, window: '1h' }, pro: { limit: 5000, window: '1h' } }, tier: (req) => req.headers.get('x-tier') || 'free' }, handler)
hitlimit({ group: (req) => req.headers.get('x-team-id') || 'default' }, handler)
hitlimit({ key: (req) => req.headers.get('x-api-key') || 'anon' }, handler)
hitlimit({ skip: (req) => new URL(req.url).pathname === '/health' }, handler)

// 5 failed logins per 15 minutes; successful ones are refunded
hitlimit({ limit: 5, window: '15m', skipSuccessfulRequests: true }, handler)

// Wait instead of 429; keep limiting while the store is down
hitlimit({ limit: 10, window: '1s', queue: { maxWait: '2s', maxQueue: 20 } }, handler)
hitlimit({ store: redisStore({ url }), fallback: true }, handler)

// Decide per request when the store, key function or response formatter throws (default: 'allow')
hitlimit({ onStoreError: (err, req) => new URL(req.url).pathname.startsWith('/admin') ? 'deny' : 'allow' }, handler)
```

Read or reset a client from your own code:

```typescript
const fetch = hitlimit({ limit: 5, window: '15m' }, handler)
Bun.serve({ fetch })

await fetch.get(req, server)      // { limit, remaining, resetIn, ... } or null, without counting
await fetch.reset('203.0.113.7')  // clears the count, ban and violations
```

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
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/JointOps/hitlimit-monorepo/main/assets/charts/bun-network-dark.svg?v=2026-12-19">
  <img alt="Bun: hitlimit vs other rate limiters on network stores (10,000 unique IPs; the store runs on the same machine as the benchmark). Store only · Redis · 64 calls in flight: hitlimit ~140K ops/s, rate-limiter-flexible 124K ops/s (within noise). Hono · Redis · 64 calls in flight: hitlimit 114K ops/s, hono-rate-limiter 113K ops/s (within noise)." src="https://raw.githubusercontent.com/JointOps/hitlimit-monorepo/main/assets/charts/bun-network.svg?v=2026-12-19">
</picture>

<!-- /BENCH:CHART_BUN_NETWORK -->

<!-- BENCH:CHART_BUN_STORES -->

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/JointOps/hitlimit-monorepo/main/assets/charts/bun-stores-dark.svg?v=2026-12-19">
  <img alt="Bun: hitlimit throughput by store (store.hit() called directly (no framework), 10,000 unique IPs). In-process stores · one call at a time: Memory ~11M ops/s, bun:sqlite 601K ops/s. Network stores · 64 calls in flight: Redis ~140K ops/s, Valkey 160K ops/s." src="https://raw.githubusercontent.com/JointOps/hitlimit-monorepo/main/assets/charts/bun-stores.svg?v=2026-12-19">
</picture>

<!-- /BENCH:CHART_BUN_STORES -->

<!-- BENCH:BUN_SUITE_CHARTS -->
_The 2.0 suites (algorithms, Upstash, Redis Cluster) are not in this data yet._
<!-- /BENCH:BUN_SUITE_CHARTS -->

<details>
<summary>The numbers as tables</summary>

<!-- BENCH:BUN_COMPETITOR_TABLE -->
| Framework | hitlimit | Competitor | Result |
|-----------|----------|------------|--------|
| Store only | ~11M | rate-limiter-flexible: ~1.9M | hitlimit 5.7x |
| Elysia | 515K | elysia-rate-limit: 242K | hitlimit 2.1x |
| Hono | 403K | hono-rate-limiter: 356K | hitlimit 1.1x |

Memory store, 10,000 unique IPs, ops/sec. "Within noise" means the gap is smaller than the run-to-run spread.
<!-- /BENCH:BUN_COMPETITOR_TABLE -->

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

</details>

**How these are measured.** One machine, a controlled environment, the same scenario for every library; each figure is a median, and a gap smaller than the run-to-run spread is reported as "within noise", not as a win. Your hardware, runtime and workload will give different numbers, so run them yourself: see [`benchmarks/README.md`](https://github.com/JointOps/hitlimit-monorepo/blob/main/benchmarks/README.md). Every scenario, spread and result file: [benchmarks page](https://hitlimit.jointops.dev/docs/benchmarks).

<!-- BENCH:NOTE -->
> **About these numbers.** Measured on 2026-12-19 on one machine (4-core Intel Xeon Processor, Linux x64, 16 GB RAM, Node.js v22.23.5, Bun 1.4.4), with hitlimit 1.5.0. We work hard to keep the benchmarks fair and accurate, but results vary with hardware, runtime versions and workload, so treat them as a guide and trust your own numbers: `pnpm install && pnpm benchmark:cli quick` runs the memory and SQLite suite on your machine. Method, every result and the source: [benchmarks page](https://hitlimit.jointops.dev/docs/benchmarks) · [benchmarks/](https://github.com/JointOps/hitlimit-monorepo/tree/main/benchmarks).
<!-- /BENCH:NOTE -->

---

## Compared with alternatives

| Library | Works with | Stores built in |
|---------|-----------|-----------------|
| **hitlimit-bun** | Bun.serve, Elysia, Hono | the 10 above |
| elysia-rate-limit | Elysia | in-memory LRU (5,000 entries by default); custom context interface |
| hono-rate-limiter | Hono | memory, Redis, Unstorage |
| rate-limiter-flexible | any (you call `consume()`) | memory, Redis, Memcached, MongoDB, MySQL, PostgreSQL, DynamoDB, Prisma, Node cluster, PM2 |

Fair to say: those libraries have larger communities, and some cover things hitlimit does not. Where hitlimit trails or ties in our benchmarks, the charts above show it. Details, versions checked and gaps: [comparison](https://hitlimit.jointops.dev/docs/comparison).

---

## Related

- **[@joint-ops/hitlimit](https://www.npmjs.com/package/@joint-ops/hitlimit)**: the same API for Node.js (Express, Fastify, Hono, NestJS, Koa, h3 / Nuxt, Node.js `http`, Web `Request`/`Response`), plus Cloudflare Durable Objects
- **[@joint-ops/hitlimit-types](https://www.npmjs.com/package/@joint-ops/hitlimit-types)**: the shared types, for custom stores

[Docs](https://hitlimit.jointops.dev/docs/bun/quick-start) · [Changelog](https://github.com/JointOps/hitlimit-monorepo/blob/main/CHANGELOG.md) · [Contributing](https://github.com/JointOps/hitlimit-monorepo/blob/main/CONTRIBUTING.md) · [Issues](https://github.com/JointOps/hitlimit-monorepo/issues)

## License

MIT
