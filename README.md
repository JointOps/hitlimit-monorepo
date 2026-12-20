<p align="center">
  <img src="./assets/logo.svg" width="120" height="120" alt="hitlimit logo">
</p>

<h1 align="center">hitlimit</h1>

<p align="center">
  <b>Rate limiting for Node.js and Bun. We handle the hard parts, so you write one line.</b><br>
  Proxies, standard headers, outages, bans, tiers, sliding windows: built in, with sane defaults.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@joint-ops/hitlimit"><img src="https://img.shields.io/npm/v/@joint-ops/hitlimit.svg?label=%40joint-ops%2Fhitlimit" alt="npm version of @joint-ops/hitlimit"></a>
  <a href="https://www.npmjs.com/package/@joint-ops/hitlimit-bun"><img src="https://img.shields.io/npm/v/@joint-ops/hitlimit-bun.svg?label=%40joint-ops%2Fhitlimit-bun" alt="npm version of @joint-ops/hitlimit-bun"></a>
  <a href="https://github.com/JointOps/hitlimit-monorepo/actions/workflows/ci.yml"><img src="https://github.com/JointOps/hitlimit-monorepo/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/github/license/JointOps/hitlimit-monorepo" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/third--party%20dependencies-0-brightgreen.svg" alt="no third-party runtime dependencies">
</p>

<p align="center">
  <a href="https://hitlimit.jointops.dev">Documentation</a> ·
  <a href="https://hitlimit.jointops.dev/docs/benchmarks">Benchmarks</a> ·
  <a href="https://hitlimit.jointops.dev/docs/guides/migrating-to-2">Migrating to 2.0</a> ·
  <a href="https://github.com/JointOps/hitlimit-monorepo/discussions">Discussions</a>
</p>

```javascript
import { hitlimit } from '@joint-ops/hitlimit'

app.use(hitlimit()) // 100 requests per minute per client IP. Headers, 429 body, memory store: done.
```

<!-- BENCH:ROOT_SUMMARY -->
- **~5.3M vs ~870K ops/sec** against express-rate-limit through Express (memory store, 10K unique IPs), about 6.1x the throughput
- **515K vs 242K ops/sec** against elysia-rate-limit on Elysia (Bun, memory store, 10K unique IPs), about 2.1x the throughput
- **Redis:** 134K vs 75.2K ops/sec against rate-limiter-flexible with 64 calls in flight, about 1.8x the throughput (one call at a time, both are bound by the network round-trip)
- Every framework, store and competitor, including where hitlimit ties or trails: [benchmarks page](https://hitlimit.jointops.dev/docs/benchmarks)
<!-- /BENCH:ROOT_SUMMARY -->

> Evaluating it? hitlimit is a young project. [Evaluating hitlimit](https://hitlimit.jointops.dev/docs/why-hitlimit) lists what to check before adopting it, the known limitations and when not to use it; the [comparison](https://hitlimit.jointops.dev/docs/comparison) covers what other rate limiters do that hitlimit does not.

## Packages

| Package | Runtime | Install | Frameworks | Stores |
|---------|---------|---------|------------|--------|
| [`@joint-ops/hitlimit`](./packages/hitlimit) | Node.js | `npm i @joint-ops/hitlimit` | Express, Fastify, Hono, NestJS, Koa, h3 / Nuxt, Node.js `http`, Web `Request`/`Response` | 11 |
| [`@joint-ops/hitlimit-bun`](./packages/hitlimit-bun) | Bun | `bun add @joint-ops/hitlimit-bun` | Bun.serve, Elysia, Hono | 10 |
| [`@joint-ops/hitlimit-types`](./packages/types) | both | installed with the above | shared TypeScript types, for custom stores | |

## How fast?

Each framework against the rate limiter people usually reach for on it. Same machine, same scenario, and the charts show where hitlimit ties or trails, not only where it wins.

<!-- BENCH:CHART_NODE_FRAMEWORKS -->

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/JointOps/hitlimit-monorepo/main/assets/charts/node-frameworks-dark.svg?v=2026-12-19">
  <img alt="Node.js: hitlimit vs other rate limiters, per framework (Memory store, 10,000 unique IPs, one call at a time). Store only (no framework): hitlimit ~13M ops/s, rate-limiter-flexible ~1.8M ops/s (hitlimit 6.9x faster). Express: hitlimit ~5.3M ops/s, express-rate-limit ~870K ops/s (hitlimit 6.1x faster), rate-limiter-flexible ~1.4M ops/s (hitlimit 3.7x faster). Fastify: hitlimit 58.1K ops/s, @fastify/rate-limit 58.1K ops/s (within noise). Hono: hitlimit 239K ops/s, hono-rate-limiter 200K ops/s (hitlimit 1.2x faster). NestJS: hitlimit 604K ops/s, @nestjs/throttler ~130K ops/s (hitlimit 4.5x faster)." src="https://raw.githubusercontent.com/JointOps/hitlimit-monorepo/main/assets/charts/node-frameworks.svg?v=2026-12-19">
</picture>

<!-- /BENCH:CHART_NODE_FRAMEWORKS -->

<!-- BENCH:CHART_BUN_FRAMEWORKS -->

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/JointOps/hitlimit-monorepo/main/assets/charts/bun-frameworks-dark.svg?v=2026-12-19">
  <img alt="Bun: hitlimit vs other rate limiters, per framework (Memory store, 10,000 unique IPs, one call at a time). Store only (no framework): hitlimit ~11M ops/s, rate-limiter-flexible ~1.9M ops/s (hitlimit 5.7x faster). Elysia: hitlimit 515K ops/s, elysia-rate-limit 242K ops/s (hitlimit 2.1x faster). Hono: hitlimit 403K ops/s, hono-rate-limiter 356K ops/s (hitlimit 1.1x faster)." src="https://raw.githubusercontent.com/JointOps/hitlimit-monorepo/main/assets/charts/bun-frameworks.svg?v=2026-12-19">
</picture>

<!-- /BENCH:CHART_BUN_FRAMEWORKS -->

<!-- BENCH:BUN_SOLO_NOTE -->
<sub>Bun.serve: measured for hitlimit only; no other rate limiter for it is in the benchmark suite.</sub>
<!-- /BENCH:BUN_SOLO_NOTE -->

Network stores, every store, the 2.0 algorithms, Upstash and Redis Cluster: [more benchmarks](#benchmarks) below.

## Quick start

<table>
<tr><th>Express</th><th>Bun.serve</th></tr>
<tr><td>

```javascript
import express from 'express'
import { hitlimit } from '@joint-ops/hitlimit'

const app = express()
app.use(hitlimit({ limit: 100, window: '1m' }))
app.listen(3000)
```

</td><td>

```typescript
import { hitlimit } from '@joint-ops/hitlimit-bun'

Bun.serve({
  port: 3000,
  fetch: hitlimit({ limit: 100, window: '1m' }, () => new Response('Hello!'))
})
```

</td></tr>
<tr><th>Fastify</th><th>Elysia</th></tr>
<tr><td>

```typescript
import { hitlimit } from '@joint-ops/hitlimit/fastify'

await app.register(hitlimit, { limit: 100, window: '1m' })
```

</td><td>

```typescript
import { Elysia } from 'elysia'
import { hitlimit } from '@joint-ops/hitlimit-bun/elysia'

new Elysia().use(hitlimit({ limit: 100, window: '1m' })).listen(3000)
```

</td></tr>
<tr><th>NestJS</th><th>Hono (Node.js or Bun)</th></tr>
<tr><td>

```typescript
import { APP_GUARD } from '@nestjs/core'
import { HitLimitModule, HitLimitGuard } from '@joint-ops/hitlimit/nest'

@Module({
  imports: [HitLimitModule.register({ limit: 100, window: '1m' })],
  providers: [{ provide: APP_GUARD, useClass: HitLimitGuard }]
})
export class AppModule {}
```

</td><td>

```typescript
import { hitlimit } from '@joint-ops/hitlimit/hono'
// on Bun: '@joint-ops/hitlimit-bun/hono'

app.use(hitlimit({ limit: 100, window: '1m' }))
```

</td></tr>
<tr><th>Next.js, Remix, SvelteKit, Workers (Web API)</th><th>Koa</th></tr>
<tr><td>

```typescript
import { createHitLimit } from '@joint-ops/hitlimit/web'

const limiter = createHitLimit({ limit: 100, window: '1m', trustProxy: 'vercel' })

export async function GET(request: Request) {
  const blocked = await limiter.check(request) // null, or the 429
  return blocked ?? Response.json({ ok: true })
}
```

</td><td>

```typescript
import Koa from 'koa'
import { hitlimit } from '@joint-ops/hitlimit/koa'

const app = new Koa()
app.use(hitlimit({ limit: 100, window: '1m' })) // keyed on ctx.ip
app.listen(3000)
```

</td></tr>
</table>

Also: h3 v1 / v2 and Nuxt (`@joint-ops/hitlimit/h3`) and raw Node.js `http` (`@joint-ops/hitlimit/node`). Examples for each are in the [Node.js README](./packages/hitlimit#frameworks).

## What you get without thinking about it

| You write | hitlimit handles |
|-----------|------------------|
| `hitlimit()` | 100 requests per minute per client, counted in memory (capped at 100,000 keys so a key flood cannot eat your RAM), with a JSON 429 body |
| nothing | `RateLimit-Limit` / `-Remaining` / `-Reset` (IETF), `X-RateLimit-*` and `Retry-After` on every 429, all on by default |
| `trustProxy: 1` | The real client IP behind your load balancer: the right-most `X-Forwarded-For` entry your proxy added, ignoring what a client forged further left. Presets for `'cloudflare'`, `'vercel'`, `'fly'`, `'aws'` |
| `store: redisStore({ url })` | One atomic Lua script per check; commands time out after 2 s instead of hanging when Redis is down |
| `fallback: true` | Redis down? Keep limiting in memory and switch back once it answers |
| `ban: { threshold: 5, duration: '1h' }` | Repeat offenders blocked for an hour, with ban headers and the real time left in `Retry-After` |
| `tiers` + `tier: (req) => req.user.plan` | Free, Pro and Enterprise limits in one config |
| `skipSuccessfulRequests: true` | Login protection: only failed attempts count; successful ones are refunded once the response is sent |
| a wrong value | A `ConfigError` at start-up that says what to write, not a silent misconfiguration in production |

```javascript
app.use('/api', hitlimit({
  trustProxy: 1,                                     // one load balancer in front
  store: redisStore({ url: process.env.REDIS_URL }), // shared across instances
  fallback: true,                                    // Redis down? count in memory meanwhile
  algorithm: 'sliding-window',                       // no double bursts at window edges
  tiers: { free: { limit: 100 }, pro: { limit: 5000 } },
  tier: (req) => req.user?.plan ?? 'free',
  ban: { threshold: 5, duration: '1h' }
}))
```

## What's new in 2.0

- **Algorithms:** `algorithm: 'sliding-window'` or `'token-bucket'` (with `burst`) on every built-in store ([docs](https://hitlimit.jointops.dev/docs/configuration/algorithm))
- **Request cost and several limits:** `cost: (req) => 50` for expensive routes, `limits: [{ limit: 5, window: '1s' }, { limit: 100, window: '1m' }]` ([cost](https://hitlimit.jointops.dev/docs/configuration/cost), [limits](https://hitlimit.jointops.dev/docs/configuration/limits))
- **Wait instead of 429:** `queue: true` ([docs](https://hitlimit.jointops.dev/docs/configuration/queue))
- **Fallback store:** `fallback: true` keeps limiting while Redis is down ([docs](https://hitlimit.jointops.dev/docs/configuration/fallback))
- **Count by response:** `skipSuccessfulRequests`, `skipFailedRequests`, `isFailure` ([docs](https://hitlimit.jointops.dev/docs/configuration/skip-responses))
- **Read or reset a client:** `limiter.get(req)` and `limiter.reset(key)` on every limiter ([docs](https://hitlimit.jointops.dev/docs/api/hitlimit#get-reset))
- **Proxy-aware client IP:** `trustProxy` on every adapter ([guide](https://hitlimit.jointops.dev/docs/guides/proxies)); IETF header drafts 6, 7 and 8 ([docs](https://hitlimit.jointops.dev/docs/configuration/headers))
- **New stores:** Redis Cluster, Upstash (REST, `fetch` only), KiviDB, and Cloudflare Durable Objects (Node.js package) ([stores](https://hitlimit.jointops.dev/docs/stores/overview))
- **New adapters:** Koa, h3 v1 and v2 with Nuxt 3 / 4, Web `Request`/`Response` ([Nuxt](https://hitlimit.jointops.dev/docs/adapters/nuxt), [Web](https://hitlimit.jointops.dev/docs/adapters/web))

Upgrading from 1.x? Some defaults changed (the Hono default key, the Redis key layout, NestJS per-route counters): read the **[migration guide](https://hitlimit.jointops.dev/docs/guides/migrating-to-2)** and the [changelog](./CHANGELOG.md).

## Stores

|  | Memory | SQLite | Redis (+ Cluster) | Valkey | DragonflyDB | KiviDB | Postgres | MongoDB | MySQL | Upstash | Cloudflare DO |
|---|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|
| **Node.js** | ✓ | ✓ `better-sqlite3` | ✓ `ioredis` | ✓ `ioredis` | ✓ `ioredis` | ✓ `ioredis` | ✓ `pg` | ✓ `mongodb` | ✓ `mysql2` | ✓ | ✓ |
| **Bun** | ✓ | ✓ `bun:sqlite` | ✓ `ioredis` | ✓ `ioredis` | ✓ `ioredis` | ✓ `ioredis` | ✓ Bun SQL | ✓ `mongodb` | ✓ `mysql2` | ✓ | |

The driver in each cell is an optional peer dependency: install only the one you use. Memory is the default.

```javascript
app.use(hitlimit())                                                     // Memory (default)
app.use(hitlimit({ store: sqliteStore({ path: './rl.db' }) }))          // SQLite
app.use(hitlimit({ store: redisStore({ url: process.env.REDIS_URL }) })) // Redis, Valkey, DragonflyDB, KiviDB
app.use(hitlimit({ store: upstashStore() }))                            // Upstash, from UPSTASH_REDIS_REST_URL / _TOKEN
```

Import paths and setup: [Node.js README](./packages/hitlimit#stores) · [Bun README](./packages/hitlimit-bun#stores).

## Benchmarks

<!-- BENCH:CHART_NODE_NETWORK -->

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/JointOps/hitlimit-monorepo/main/assets/charts/node-network-dark.svg?v=2026-12-19">
  <img alt="Node.js: hitlimit vs other rate limiters on network stores (10,000 unique IPs; the store runs on the same machine as the benchmark). Store only · Redis · 64 calls in flight: hitlimit 134K ops/s, rate-limiter-flexible 75.2K ops/s (hitlimit 1.8x faster). Express · Redis · 64 calls in flight: hitlimit 124K ops/s, rate-limiter-flexible 78.9K ops/s (hitlimit 1.6x faster). Express · Postgres · 64 calls in flight: hitlimit ~18K ops/s, rate-limiter-flexible 17K ops/s (within noise). Fastify · Redis · 64 calls in flight: hitlimit ~35K ops/s, @fastify/rate-limit 39.9K ops/s (within noise). Hono · Redis · 64 calls in flight: hitlimit 81.5K ops/s, hono-rate-limiter ~74K ops/s (within noise)." src="https://raw.githubusercontent.com/JointOps/hitlimit-monorepo/main/assets/charts/node-network.svg?v=2026-12-19">
</picture>

<!-- /BENCH:CHART_NODE_NETWORK -->

<!-- BENCH:COMPARISONS -->
| Runtime | Framework | Store | Competitor | hitlimit | Competitor | Result |
|---------|-----------|-------|------------|----------|------------|--------|
| Node.js | Store only | Memory | rate-limiter-flexible | ~13M | ~1.8M | hitlimit 6.9x |
| Node.js | Store only | Redis (64 in flight) | rate-limiter-flexible | 134K | 75.2K | hitlimit 1.8x |
| Node.js | Express | Memory | express-rate-limit | ~5.3M | ~870K | hitlimit 6.1x |
| Node.js | Express | Memory | rate-limiter-flexible | ~5.3M | ~1.4M | hitlimit 3.7x |
| Node.js | Express | Redis (64 in flight) | rate-limiter-flexible | 124K | 78.9K | hitlimit 1.6x |
| Node.js | Express | Postgres (64 in flight) | rate-limiter-flexible | ~18K | 17K | within noise |
| Node.js | Fastify | Memory | @fastify/rate-limit | 58.1K | 58.1K | within noise |
| Node.js | Fastify | Redis (64 in flight) | @fastify/rate-limit | ~35K | 39.9K | within noise (@fastify/rate-limit slightly higher) |
| Node.js | Hono | Memory | hono-rate-limiter | 239K | 200K | hitlimit 1.2x |
| Node.js | Hono | Redis (64 in flight) | hono-rate-limiter | 81.5K | ~74K | within noise |
| Node.js | NestJS | Memory | @nestjs/throttler | 604K | ~130K | hitlimit 4.5x |
| Bun | Store only | Memory | rate-limiter-flexible | ~11M | ~1.9M | hitlimit 5.7x |
| Bun | Store only | Redis (64 in flight) | rate-limiter-flexible | ~140K | 124K | within noise |
| Bun | Elysia | Memory | elysia-rate-limit | 515K | 242K | hitlimit 2.1x |
| Bun | Hono | Memory | hono-rate-limiter | 403K | 356K | hitlimit 1.1x |
| Bun | Hono | Redis (64 in flight) | hono-rate-limiter | 114K | 113K | within noise |

10,000 unique IPs, ops/sec. Network stores are shown with 64 calls in flight; one call at a time they are bound by the round-trip and land close together (every scenario and mode is on the benchmarks page). Figures marked ~ had a run-to-run spread of 15% or more.
<!-- /BENCH:COMPARISONS -->

<details>
<summary><b>hitlimit by store</b> (Node.js and Bun)</summary>

<!-- BENCH:CHART_NODE_STORES -->

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/JointOps/hitlimit-monorepo/main/assets/charts/node-stores-dark.svg?v=2026-12-19">
  <img alt="Node.js: hitlimit throughput by store (store.hit() called directly (no framework), 10,000 unique IPs). In-process stores · one call at a time: Memory ~13M ops/s, SQLite 481K ops/s. Network stores · 64 calls in flight: Redis 134K ops/s, Valkey ~140K ops/s." src="https://raw.githubusercontent.com/JointOps/hitlimit-monorepo/main/assets/charts/node-stores.svg?v=2026-12-19">
</picture>

<!-- /BENCH:CHART_NODE_STORES -->

<!-- BENCH:CHART_BUN_STORES -->

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/JointOps/hitlimit-monorepo/main/assets/charts/bun-stores-dark.svg?v=2026-12-19">
  <img alt="Bun: hitlimit throughput by store (store.hit() called directly (no framework), 10,000 unique IPs). In-process stores · one call at a time: Memory ~11M ops/s, bun:sqlite 601K ops/s. Network stores · 64 calls in flight: Redis ~140K ops/s, Valkey 160K ops/s." src="https://raw.githubusercontent.com/JointOps/hitlimit-monorepo/main/assets/charts/bun-stores.svg?v=2026-12-19">
</picture>

<!-- /BENCH:CHART_BUN_STORES -->

</details>

<details>
<summary><b>2.0: algorithms, option costs, Upstash, Redis Cluster</b></summary>

#### Algorithms

<!-- BENCH:CHART_NODE_ALGORITHMS -->

<!-- /BENCH:CHART_NODE_ALGORITHMS -->

<!-- BENCH:ALGORITHMS -->
_Algorithms were not measured in this run._
<!-- /BENCH:ALGORITHMS -->

#### What each 2.0 option costs

<!-- BENCH:FEATURES -->
_The 2.0 options were not measured in this run._
<!-- /BENCH:FEATURES -->

#### Upstash

<!-- BENCH:CHART_NODE_UPSTASH -->

<!-- /BENCH:CHART_NODE_UPSTASH -->

<!-- BENCH:UPSTASH -->
_Upstash REST was not measured in this run._
<!-- /BENCH:UPSTASH -->

#### Redis Cluster

<!-- BENCH:CHART_NODE_CLUSTER -->

<!-- /BENCH:CHART_NODE_CLUSTER -->

<!-- BENCH:CLUSTER -->
_Redis Cluster was not measured in this run._
<!-- /BENCH:CLUSTER -->

</details>

**How these are measured.** One machine, a controlled environment, the same scenario for every library; each figure is a median, and a gap smaller than the run-to-run spread is reported as "within noise", not as a win. Your hardware, runtime and workload will give different numbers, so run them yourself: [`benchmarks/README.md`](./benchmarks/README.md) explains the method and the commands. Every scenario, spread and result file: [benchmarks page](https://hitlimit.jointops.dev/docs/benchmarks) and [`benchmarks/results/`](./benchmarks/results).

<!-- BENCH:NOTE -->
> **About these numbers.** Measured on 2026-12-19 on one machine (4-core Intel Xeon Processor, Linux x64, 16 GB RAM, Node.js v22.23.5, Bun 1.4.4), with hitlimit 1.5.0. We work hard to keep the benchmarks fair and accurate, but results vary with hardware, runtime versions and workload, so treat them as a guide and trust your own numbers: `pnpm install && pnpm benchmark:cli quick` runs the memory and SQLite suite on your machine. Method, every result and the source: [benchmarks page](https://hitlimit.jointops.dev/docs/benchmarks) · [benchmarks/](https://github.com/JointOps/hitlimit-monorepo/tree/main/benchmarks).
<!-- /BENCH:NOTE -->

## Compared with alternatives

| Library | Works with | Stores built in |
|---------|-----------|-----------------|
| **hitlimit** | Express, Fastify, Hono, NestJS, Koa, h3, Node.js `http`, Web `Request`/`Response`, Bun.serve, Elysia | 11 on Node.js, 10 on Bun |
| express-rate-limit | Express | memory; others as separate packages |
| rate-limiter-flexible | any (you call `consume()`) | memory, Redis, Memcached, MongoDB, MySQL, PostgreSQL, DynamoDB, Prisma, Node cluster, PM2 |
| @nestjs/throttler | NestJS | memory; community Redis and MongoDB packages |
| hono-rate-limiter | Hono | memory, Redis, Unstorage |
| elysia-rate-limit | Elysia | in-memory LRU; custom context interface |

Fair to say: those libraries have larger communities, and some cover things hitlimit does not (rate-limiter-flexible's Memcached, DynamoDB and cluster/PM2 stores, for example). Versions checked, feature by feature, and what hitlimit lacks: [comparison](https://hitlimit.jointops.dev/docs/comparison).

## Community

- [Discussions](https://github.com/JointOps/hitlimit-monorepo/discussions): questions, ideas, show what you built
- [Issues](https://github.com/JointOps/hitlimit-monorepo/issues): bugs and feature requests
- [Documentation](https://hitlimit.jointops.dev): guides and API reference

## Contributing

We welcome contributions! After cloning the repo, run the setup script:

```bash
git clone https://github.com/JointOps/hitlimit-monorepo
cd hitlimit-monorepo
npx tsx scripts/setup.ts
```

The setup script will:
- Check that you have Node.js, pnpm, and Bun installed
- Provide helpful installation instructions if anything is missing
- Install all dependencies for both Node.js and Bun packages
- Build the three library packages (`@joint-ops/hitlimit-types`, `@joint-ops/hitlimit`, `@joint-ops/hitlimit-bun`)
- Run the Node and Bun test suites (failures are reported but do not abort setup)

**Requirements:**
- [Node.js](https://nodejs.org) 18.20.8+ (20+ recommended)
- [pnpm](https://pnpm.io) 9+ (or `corepack enable`)
- [Bun](https://bun.sh) 1.0+

**Quick Commands:**
```bash
pnpm test                  # Run all tests
pnpm build                 # Build all packages
pnpm benchmark:cli quick   # Run memory + SQLite benchmarks (no Docker)
pnpm docs:dev              # Start docs dev server
```

See [CONTRIBUTING.md](./CONTRIBUTING.md) for the full guide.

## License

[MIT](./LICENSE)
