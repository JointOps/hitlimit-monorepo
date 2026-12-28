<p align="center">
  <img src="./assets/logo.svg" width="120" height="120" alt="hitlimit logo">
</p>

<h1 align="center">hitlimit</h1>

<p align="center">
  <b>One rate limiter for ten Node.js and Bun frameworks and runtimes, stores included.</b><br>
  You write one line. Proxies, standard headers, outages, bans, tiers and sliding windows are handled, with sane defaults.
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
- **~6.3M vs 750K ops/sec** against express-rate-limit through Express (memory store, 10K unique IPs), about 8.4x the throughput
- **638K vs 301K ops/sec** against elysia-rate-limit on Elysia (Bun, memory store, 10K unique IPs), about 2.1x the throughput
- **Redis:** 214K vs 112K ops/sec against rate-limiter-flexible with 64 calls in flight, about 1.9x the throughput (one call at a time, both are bound by the network round-trip)
- Every framework, store and competitor, including where hitlimit ties or trails: [benchmarks page](https://hitlimit.jointops.dev/docs/benchmarks)
<!-- /BENCH:ROOT_SUMMARY -->

> hitlimit is a young project: [what to check before adopting it](https://hitlimit.jointops.dev/docs/why-hitlimit) and [what other rate limiters do that it does not](https://hitlimit.jointops.dev/docs/comparison).

## Packages

| Package | Runtime | Install | Frameworks | Stores |
|---------|---------|---------|------------|--------|
| [`@joint-ops/hitlimit`](./packages/hitlimit) | Node.js | `npm i @joint-ops/hitlimit` | Express, Fastify, Hono, NestJS, Koa, h3 / Nuxt, Node.js `http`, Web `Request`/`Response` | 18 |
| [`@joint-ops/hitlimit-bun`](./packages/hitlimit-bun) | Bun | `bun add @joint-ops/hitlimit-bun` | Bun.serve, Elysia, Hono | 17 |
| [`@joint-ops/hitlimit-types`](./packages/types) | both | installed with the above | shared TypeScript types, for custom stores | |

## How fast?

Each framework against the rate limiter people usually reach for on it. Same machine, same scenario, and the charts show where hitlimit ties or trails, not only where it wins.

<!-- BENCH:CHART_NODE_FRAMEWORKS -->

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/charts/node-frameworks-dark.svg">
  <img alt="Node.js: hitlimit vs other rate limiters, per framework (Memory store, 10,000 unique IPs, one call at a time). Store only (no framework): hitlimit ~13M ops/s, rate-limiter-flexible ~2.9M ops/s (hitlimit 4.5x faster). Express: hitlimit ~6.3M ops/s, express-rate-limit 750K ops/s (hitlimit 8.4x faster), rate-limiter-flexible ~2.2M ops/s (hitlimit 2.9x faster). Fastify: hitlimit ~60K ops/s, @fastify/rate-limit 61.2K ops/s (within noise). Hono: hitlimit 245K ops/s, hono-rate-limiter 211K ops/s (hitlimit 1.2x faster). NestJS: hitlimit ~480K ops/s, @nestjs/throttler 128K ops/s (hitlimit 3.8x faster)." src="./assets/charts/node-frameworks.svg">
</picture>

<!-- /BENCH:CHART_NODE_FRAMEWORKS -->

<!-- BENCH:CHART_BUN_FRAMEWORKS -->

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/charts/bun-frameworks-dark.svg">
  <img alt="Bun: hitlimit vs other rate limiters, per framework (Memory store, 10,000 unique IPs, one call at a time). Store only (no framework): hitlimit ~12M ops/s, rate-limiter-flexible ~2.5M ops/s (hitlimit 4.7x faster). Elysia: hitlimit 638K ops/s, elysia-rate-limit 301K ops/s (hitlimit 2.1x faster). Hono: hitlimit 426K ops/s, hono-rate-limiter 379K ops/s (within noise)." src="./assets/charts/bun-frameworks.svg">
</picture>

<!-- /BENCH:CHART_BUN_FRAMEWORKS -->

<!-- BENCH:BUN_SOLO_NOTE -->
<sub>Bun.serve: measured for hitlimit only; no other rate limiter for it is in the benchmark suite.</sub>
<!-- /BENCH:BUN_SOLO_NOTE -->

<details>
<summary><b>Redis and Postgres, and every comparison as a table</b></summary>

<!-- BENCH:CHART_NODE_NETWORK -->

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/charts/node-network-dark.svg">
  <img alt="Node.js: hitlimit vs other rate limiters on network stores (10,000 unique IPs; the store runs on the same machine as the benchmark). Store only · Redis · 64 calls in flight: hitlimit 214K ops/s, rate-limiter-flexible 112K ops/s (hitlimit 1.9x faster). Store only · Postgres · 64 calls in flight: hitlimit 17.6K ops/s, rate-limiter-flexible 16.4K ops/s (within noise). Store only · MongoDB · 64 calls in flight: hitlimit ~12K ops/s, rate-limiter-flexible ~13K ops/s (within noise). Store only · MySQL · 64 calls in flight: hitlimit ~4.4K ops/s, rate-limiter-flexible 3.2K ops/s (hitlimit 1.4x faster). Express · Redis · 64 calls in flight: hitlimit ~200K ops/s, rate-limiter-flexible 118K ops/s (hitlimit 1.7x faster). Express · Postgres · 64 calls in flight: hitlimit 17.8K ops/s, rate-limiter-flexible 16.7K ops/s (within noise). Express · MongoDB · 64 calls in flight: hitlimit ~14K ops/s, rate-limiter-flexible ~12K ops/s (within noise). Express · MySQL · 64 calls in flight: hitlimit 4.3K ops/s, rate-limiter-flexible 3.4K ops/s (hitlimit 1.3x faster). Fastify · Redis · 64 calls in flight: hitlimit 45.8K ops/s, @fastify/rate-limit ~33K ops/s (hitlimit 1.4x faster). Hono · Redis · 64 calls in flight: hitlimit ~110K ops/s, hono-rate-limiter 77.4K ops/s (hitlimit 1.5x faster)." src="./assets/charts/node-network.svg">
</picture>

<!-- /BENCH:CHART_NODE_NETWORK -->

<!-- BENCH:COMPARISONS -->
| Runtime | Framework | Store | Competitor | hitlimit | Competitor | Result |
|---------|-----------|-------|------------|----------|------------|--------|
| Node.js | Store only | Memory | rate-limiter-flexible | ~13M | ~2.9M | hitlimit 4.5x |
| Node.js | Store only | Redis (64 in flight) | rate-limiter-flexible | 214K | 112K | hitlimit 1.9x |
| Node.js | Store only | Postgres (64 in flight) | rate-limiter-flexible | 17.6K | 16.4K | within noise |
| Node.js | Store only | MongoDB (64 in flight) | rate-limiter-flexible | ~12K | ~13K | within noise (rate-limiter-flexible slightly higher) |
| Node.js | Store only | MySQL (64 in flight) | rate-limiter-flexible | ~4.4K | 3.2K | hitlimit 1.4x |
| Node.js | Express | Memory | express-rate-limit | ~6.3M | 750K | hitlimit 8.4x |
| Node.js | Express | Memory | rate-limiter-flexible | ~6.3M | ~2.2M | hitlimit 2.9x |
| Node.js | Express | Redis (64 in flight) | rate-limiter-flexible | ~200K | 118K | hitlimit 1.7x |
| Node.js | Express | Postgres (64 in flight) | rate-limiter-flexible | 17.8K | 16.7K | within noise |
| Node.js | Express | MongoDB (64 in flight) | rate-limiter-flexible | ~14K | ~12K | within noise |
| Node.js | Express | MySQL (64 in flight) | rate-limiter-flexible | 4.3K | 3.4K | hitlimit 1.3x |
| Node.js | Fastify | Memory | @fastify/rate-limit | ~60K | 61.2K | within noise (@fastify/rate-limit slightly higher) |
| Node.js | Fastify | Redis (64 in flight) | @fastify/rate-limit | 45.8K | ~33K | hitlimit 1.4x |
| Node.js | Hono | Memory | hono-rate-limiter | 245K | 211K | hitlimit 1.2x |
| Node.js | Hono | Redis (64 in flight) | hono-rate-limiter | ~110K | 77.4K | hitlimit 1.5x |
| Node.js | NestJS | Memory | @nestjs/throttler | ~480K | 128K | hitlimit 3.8x |
| Bun | Store only | Memory | rate-limiter-flexible | ~12M | ~2.5M | hitlimit 4.7x |
| Bun | Store only | Redis (64 in flight) | rate-limiter-flexible | ~200K | ~130K | hitlimit 1.5x |
| Bun | Store only | Postgres (64 in flight) | rate-limiter-flexible | ~22K | 17.6K | hitlimit 1.3x |
| Bun | Store only | MongoDB (64 in flight) | rate-limiter-flexible | ~15K | ~13K | within noise |
| Bun | Store only | MySQL (64 in flight) | rate-limiter-flexible | ~4.4K | 3.2K | hitlimit 1.4x |
| Bun | Elysia | Memory | elysia-rate-limit | 638K | 301K | hitlimit 2.1x |
| Bun | Hono | Memory | hono-rate-limiter | 426K | 379K | within noise |
| Bun | Hono | Redis (64 in flight) | hono-rate-limiter | 145K | 116K | hitlimit 1.3x |

10,000 unique IPs, ops/sec. Network stores are shown with 64 calls in flight; one call at a time they are bound by the round-trip and land close together (every scenario and mode is on the benchmarks page). Figures marked ~ had a run-to-run spread of 15% or more.
<!-- /BENCH:COMPARISONS -->

</details>

<!-- BENCH:NOTE -->
> **About these numbers.** Measured on 2026-12-20 on one machine (4-core Intel Xeon Processor, Linux x64, 16 GB RAM, Node.js v22.23.5, Bun 1.4.4, median of 2 passes), with hitlimit 2.0.0. We work hard to keep the benchmarks fair and accurate, but results vary with hardware, runtime versions and workload, so treat them as a guide and trust your own numbers: `pnpm install && pnpm benchmark:cli quick` runs the memory and SQLite suite on your machine. Method, every result and the source: [benchmarks page](https://hitlimit.jointops.dev/docs/benchmarks) · [benchmarks/](https://github.com/JointOps/hitlimit-monorepo/tree/main/benchmarks).
<!-- /BENCH:NOTE -->

Every store, the 2.0 algorithms, what each option costs, Upstash and Redis Cluster: [benchmarks page](https://hitlimit.jointops.dev/docs/benchmarks) · method and commands to run them yourself: [`benchmarks/README.md`](./benchmarks/README.md).

## Quick start

<table>
<tr><th>Node.js</th><th>Bun</th></tr>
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
</table>

The same options work on every framework; only the import changes. (`queue` is the exception: it needs a middleware adapter or `withHitLimit`, not a bare `check()`.)

| Framework | Import from | Use | Docs |
|-----------|-------------|-----|------|
| Express | `@joint-ops/hitlimit` | `app.use(hitlimit({ limit: 100, window: '1m' }))` | [Express](https://hitlimit.jointops.dev/docs/adapters/express) |
| Fastify (needs `fastify-plugin`) | `@joint-ops/hitlimit/fastify` | `await app.register(hitlimit, { limit: 100, window: '1m' })` | [Fastify](https://hitlimit.jointops.dev/docs/adapters/fastify) |
| Hono | `@joint-ops/hitlimit/hono` (Bun: `@joint-ops/hitlimit-bun/hono`) | `app.use(hitlimit({ limit: 100, window: '1m' }))` | [Hono](https://hitlimit.jointops.dev/docs/adapters/hono) |
| NestJS | `@joint-ops/hitlimit/nest` | `HitLimitModule.register({ ... })` and `HitLimitGuard` as `APP_GUARD`; `@HitLimit()` per route | [NestJS](https://hitlimit.jointops.dev/docs/adapters/nestjs) |
| Koa | `@joint-ops/hitlimit/koa` | `app.use(hitlimit({ limit: 100, window: '1m' }))` | [Koa](https://hitlimit.jointops.dev/docs/adapters/koa) |
| h3 v1 / v2, Nuxt | `@joint-ops/hitlimit/h3` | `app.use(hitlimit({ ... }))`, or `defineEventHandler(hitlimit({ ... }))` in `server/middleware/` | [h3](https://hitlimit.jointops.dev/docs/adapters/h3) · [Nuxt](https://hitlimit.jointops.dev/docs/adapters/nuxt) |
| Next.js, Remix, SvelteKit, Workers | `@joint-ops/hitlimit/web` | `const limiter = createHitLimit({ ... })` once, then `await limiter.check(request)` gives `null` or the 429 | [Web](https://hitlimit.jointops.dev/docs/adapters/web) |
| Node.js `http` | `@joint-ops/hitlimit/node` | `const limiter = createHitLimit({ ... })` once, then `await limiter.check(req)` | [Node.js](https://hitlimit.jointops.dev/docs/adapters/node) |
| Bun.serve | `@joint-ops/hitlimit-bun` | `Bun.serve({ fetch: hitlimit({ ... }, handler) })` | [Bun.serve](https://hitlimit.jointops.dev/docs/bun/bun-serve) |
| Elysia | `@joint-ops/hitlimit-bun/elysia` | `new Elysia().use(hitlimit({ limit: 100, window: '1m' }))` | [Elysia](https://hitlimit.jointops.dev/docs/bun/elysia) |

Full examples for each: [Node.js README](./packages/hitlimit#frameworks) · [Bun README](./packages/hitlimit-bun#frameworks).

## What it handles for you

| You write | hitlimit handles |
|-----------|------------------|
| `hitlimit()` | 100 requests per minute per client, counted in memory (capped at 100,000 keys so a key flood cannot eat your RAM), with a JSON 429 body |
| nothing | `RateLimit-Limit` / `-Remaining` / `-Reset`, `X-RateLimit-*` and `Retry-After` on every rate-limited response, all on by default |
| `trustProxy: 1` | The real client IP behind your load balancer: the right-most `X-Forwarded-For` entry your proxy added, ignoring what a client forged further left. Presets for `'cloudflare'`, `'vercel'`, `'fly'`, `'aws'` |
| nothing | IPv6 clients are counted by their /56 network, so switching address inside one subnet does not dodge the limit. `ipv6Subnet` changes the prefix length, `false` turns it off |
| `store: redisStore({ url })` | One atomic Lua script per check with one limit (several with `limits`); commands time out after 2 s instead of hanging when Redis is down |
| `fallback: true` | Redis down? Keep limiting in memory and switch back once it answers |
| `ban: { threshold: 5, duration: '1h' }` | Repeat offenders blocked for an hour, with ban headers and the real time left in `Retry-After` |
| `tiers` + `tier: (req) => req.user.plan` | Free, Pro and Enterprise limits in one config |
| `skipSuccessfulRequests: true` | Login protection: only failed attempts count; successful ones are refunded once the response is sent |
| a wrong option value | A `ConfigError` at start-up that says what to write, not a silent misconfiguration in production |
| `algorithm: 'sliding-window'` | No double bursts at window edges; or `'token-bucket'` with `burst`, or `'leaky-bucket'` (2.1) with `queue` for an even pace. On every built-in store ([docs](https://hitlimit.jointops.dev/docs/configuration/algorithm)) |
| `cost: (req) => 50` | Expensive routes use more of the limit ([docs](https://hitlimit.jointops.dev/docs/configuration/cost)) |
| `limits: [{ limit: 5, window: '1s' }, { limit: 100, window: '1m' }]` | Several limits at once; all must pass ([docs](https://hitlimit.jointops.dev/docs/configuration/limits)) |
| `queue: true` | A request over the limit waits for a slot instead of getting a 429 ([docs](https://hitlimit.jointops.dev/docs/configuration/queue)) |
| `limiter.get(req)`, `limiter.reset(key)` | Read a client's state without counting, or clear it, from an admin route or a test ([docs](https://hitlimit.jointops.dev/docs/api/hitlimit#get-reset)) |
| `limiter.consume(key)` | Count a key where there is no request (a server action, a background job, a queue worker), in the same count as requests ([docs](https://hitlimit.jointops.dev/docs/api/hitlimit#consume)) |
| `limit: (req) => req.user.quota` | A limit per request, for example from your database ([docs](https://hitlimit.jointops.dev/docs/configuration/tiered#limit-function), new in 2.1) |
| `allowList: ['10.0.0.0/8']`, `blockList: [...]` | Trusted clients pass, others get a 403, without a store call ([docs](https://hitlimit.jointops.dev/docs/configuration/lists), new in 2.1) |
| `ban: { ..., backoff: 2, maxDuration: '1d' }`, `onBan`, `blockCache: true` | Longer bans for repeat offenders, a callback per ban, blocked clients answered from memory ([docs](https://hitlimit.jointops.dev/docs/configuration/bans), new in 2.1) |
| `limiter.penalty(req, 10)`, `limiter.reward(req)` | Use up or give back a client's points from your own code ([docs](https://hitlimit.jointops.dev/docs/configuration/points), new in 2.1) |
| `limiter.block(key, '1d')` | Refuse a client from your own code until the block ends or `reset` lifts it ([docs](https://hitlimit.jointops.dev/docs/configuration/bans#block), new in 2.1) |
| `limitMessages(wss, { limit: 20, window: '10s' })` | Limits WebSocket messages with `ws`, Bun.serve and Hono ([docs](https://hitlimit.jointops.dev/docs/adapters/websocket), new in 2.1) |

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

Every option with its default: [configuration reference](https://hitlimit.jointops.dev/docs/configuration/options).

**Upgrading from 1.x?** 2.0 adds the algorithms, cost, several limits, queueing, the fallback store, `trustProxy`, `ipv6Subnet`, the Koa, h3 and Web adapters, and the Redis Cluster, Upstash, KiviDB and Cloudflare Durable Objects stores. Some defaults changed (the Hono default key, IPv6 clients counted by /56 network, the Redis key layout, NestJS per-route counters): read the **[migration guide](https://hitlimit.jointops.dev/docs/guides/migrating-to-2)** and the [changelog](./CHANGELOG.md).

## Stores

| Store | Node.js | Bun |
|-------|---------|-----|
| Memory (default) | built in | built in |
| SQLite | `better-sqlite3` | `bun:sqlite` |
| Redis (+ Cluster), Valkey, DragonflyDB, KiviDB | `ioredis` | `ioredis` |
| Postgres | `pg` | Bun SQL |
| MongoDB | `mongodb` | `mongodb` |
| MySQL | `mysql2` | `mysql2` |
| Upstash (REST) | no driver | no driver |
| Cloudflare Durable Objects | no driver | |
| Drizzle (2.1) | `drizzle-orm` | `drizzle-orm` |
| Prisma (2.1) | `@prisma/client` | `@prisma/client` |
| DynamoDB (2.1) | `@aws-sdk/client-dynamodb` | `@aws-sdk/client-dynamodb` |
| etcd (2.1) | `etcd3` | `etcd3` |
| Memcached (2.1) | `memcache-client` | `memcache-client` |
| Cluster: the workers of one machine (2.1) | no driver (`pm2` for PM2) | no driver |
| Multi-region: a store per region (2.1) | the regions' stores | the regions' stores |

Drivers from npm are optional peer dependencies: install only the one you use (`bun:sqlite` and Bun SQL ship with Bun). Memory is the default.

The Drizzle and Prisma stores count in your app's Postgres, MySQL or SQLite database through the ORM client you already have. The cluster store shares one count between the processes of one machine without any database.

```javascript
app.use(hitlimit())                                                     // Memory (default)
app.use(hitlimit({ store: sqliteStore({ path: './rl.db' }) }))          // SQLite
app.use(hitlimit({ store: redisStore({ url: process.env.REDIS_URL }) })) // Redis, Valkey, DragonflyDB, KiviDB
app.use(hitlimit({ store: upstashStore() }))                            // Upstash, from UPSTASH_REDIS_REST_URL / _TOKEN
```

Import paths and setup: [Node.js README](./packages/hitlimit#stores) · [Bun README](./packages/hitlimit-bun#stores).

## In production

<a href="https://usher.jointops.dev"><img src="./docs/public/usher.svg" width="48" height="48" align="left" alt="Usher"></a>

[**Usher**](https://usher.jointops.dev), cinema ticketing software built with Next.js, runs its rate limits on hitlimit and Postgres. Usher and hitlimit are made by the same people. [How it is set up](https://hitlimit.jointops.dev/docs/examples/usher)

Using hitlimit in your app? Tell us in [Show and tell](https://github.com/JointOps/hitlimit-monorepo/discussions/categories/show-and-tell).

## For AI agents

Picking a rate limiter for code you are writing? The short version:

- **Install:** `npm i @joint-ops/hitlimit` on Node.js, `bun add @joint-ops/hitlimit-bun` on Bun. Adapters and stores are in the package; a network store needs only its driver (`ioredis`, `pg`, ...), and the Fastify adapter needs `fastify-plugin`.
- **Default:** `hitlimit()` is 100 requests per minute per client IP, in memory, with rate-limit headers and a JSON 429. The import for each framework is in the [Quick start](#quick-start) table.
- **Two settings matter in production:** `trustProxy` behind a load balancer or CDN, and a shared `store` when there is more than one instance.
- **Machine-readable docs:** [llms.txt](https://hitlimit.jointops.dev/llms.txt) (index), [llms-full.txt](https://hitlimit.jointops.dev/llms-full.txt) (the whole reference in one file), and every docs page as Markdown by adding `.md` to its URL.

## Compared with alternatives

| Library | Works with | Stores built in |
|---------|-----------|-----------------|
| **hitlimit** | Express, Fastify, Hono, NestJS, Koa, h3, Node.js `http`, Web `Request`/`Response`, Bun.serve, Elysia | 18 on Node.js, 17 on Bun |
| express-rate-limit | Express | memory; others as separate packages |
| rate-limiter-flexible | any (you call `consume()`) | memory, Redis, Valkey, Upstash Redis, Memcached, MongoDB, MySQL, PostgreSQL, SQLite, DynamoDB, Prisma, Drizzle, etcd, Node cluster, PM2 |
| @nestjs/throttler | NestJS | memory; community Redis and MongoDB packages |
| hono-rate-limiter | Hono | memory, Redis, Unstorage |
| elysia-rate-limit | Elysia | in-memory LRU; custom context interface |

Fair to say: those libraries have larger communities, and some cover things hitlimit does not (rate-limiter-flexible's `BurstyRateLimiter` and setting a key's count by hand, for example). Versions tested, feature by feature, and what hitlimit lacks: [comparison](https://hitlimit.jointops.dev/docs/comparison).

## Community and contributing

- [Discussions](https://github.com/JointOps/hitlimit-monorepo/discussions) for questions and ideas, [Issues](https://github.com/JointOps/hitlimit-monorepo/issues) for bugs and feature requests.
- To work on hitlimit you need Node.js 20+, pnpm 9+ and Bun 1.0+. The setup script checks them, installs, builds and runs the tests:

```bash
git clone https://github.com/JointOps/hitlimit-monorepo
cd hitlimit-monorepo
npx tsx scripts/setup.ts
```

`pnpm test`, `pnpm build`, `pnpm benchmark:cli quick` (memory and SQLite, no Docker) and `pnpm docs:dev` do what they say. The full guide is in [CONTRIBUTING.md](./CONTRIBUTING.md).

## License

[MIT](./LICENSE)
