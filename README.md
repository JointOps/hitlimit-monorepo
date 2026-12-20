# hitlimit

[![npm version](https://img.shields.io/npm/v/@joint-ops/hitlimit.svg)](https://www.npmjs.com/package/@joint-ops/hitlimit)
[![npm version](https://img.shields.io/npm/v/@joint-ops/hitlimit-bun.svg?label=hitlimit-bun)](https://www.npmjs.com/package/@joint-ops/hitlimit-bun)
[![GitHub](https://img.shields.io/github/license/JointOps/hitlimit-monorepo)](https://github.com/JointOps/hitlimit-monorepo)
[![TypeScript](https://img.shields.io/badge/TypeScript-Ready-blue.svg)](https://www.typescriptlang.org/)

> Fast rate limiting for Node.js & Bun | express-rate-limit alternative

High-performance, framework-agnostic rate limiting for Node.js and Bun. A lighter alternative to express-rate-limit and rate-limiter-flexible, with open benchmarks against both.

**[Documentation](https://hitlimit.jointops.dev)** | **[GitHub](https://github.com/JointOps/hitlimit-monorepo)** | **[Discussions](https://github.com/JointOps/hitlimit-monorepo/discussions)**

Evaluating it? hitlimit is a young project. [Evaluating hitlimit](https://hitlimit.jointops.dev/docs/why-hitlimit) lists what to check before adopting it, the known limitations and when not to use it, and the [comparison](https://hitlimit.jointops.dev/docs/comparison) covers what other rate limiters do that hitlimit does not.

## Packages

| Package | Runtime | Install |
|---------|---------|---------|
| [`@joint-ops/hitlimit`](./packages/hitlimit) | Node.js | `npm i @joint-ops/hitlimit` |
| [`@joint-ops/hitlimit-bun`](./packages/hitlimit-bun) | Bun | `bun add @joint-ops/hitlimit-bun` |

## Quick Start

### Express

```javascript
import { hitlimit } from '@joint-ops/hitlimit'

app.use(hitlimit()) // 100 req/min per IP
```

### Bun

```javascript
import { hitlimit } from '@joint-ops/hitlimit-bun'

Bun.serve({
  fetch: hitlimit({}, (req) => new Response('Hello!'))
})
```

### Fastify

```typescript
import { hitlimit } from '@joint-ops/hitlimit/fastify'
await app.register(hitlimit, { limit: 100, window: '1m' })
```

### NestJS

```typescript
import { APP_GUARD } from '@nestjs/core'
import { HitLimitModule, HitLimitGuard } from '@joint-ops/hitlimit/nest'

@Module({
  imports: [HitLimitModule.register({ limit: 100, window: '1m' })],
  providers: [{ provide: APP_GUARD, useClass: HitLimitGuard }]
})
export class AppModule {}
```

### Elysia

```typescript
import { Elysia } from 'elysia'
import { hitlimit } from '@joint-ops/hitlimit-bun/elysia'

new Elysia()
  .use(hitlimit({ limit: 100, window: '1m' }))
  .listen(3000)
```

### Hono

```typescript
// Node.js
import { hitlimit } from '@joint-ops/hitlimit/hono'
app.use(hitlimit({ limit: 100, window: '1m' }))

// Bun
import { hitlimit } from '@joint-ops/hitlimit-bun/hono'
app.use(hitlimit({ limit: 100, window: '1m' }))
```

### Koa

```typescript
import { hitlimit } from '@joint-ops/hitlimit/koa'
app.use(hitlimit({ limit: 100, window: '1m' })) // keyed on ctx.ip
```

### h3 (v2)

```typescript
import { hitlimit } from '@joint-ops/hitlimit/h3'
app.use(hitlimit({ limit: 100, window: '1m' })) // h3 v1 (Nuxt 3/4) and v2
```

### Web Request/Response (Next.js, Remix, SvelteKit, Astro, Deno, Cloudflare Workers)

```typescript
import { createHitLimit } from '@joint-ops/hitlimit/web'

// A Request has no socket: say where the client address comes from
// (trustProxy: 'vercel' | 'cloudflare' | 'fly' | 'aws' | number of proxies), or pass a key.
const limiter = createHitLimit({ limit: 100, window: '1m', trustProxy: 'vercel' })

export async function GET(request: Request) {
  const blocked = await limiter.check(request) // null, or the 429 Response
  return blocked ?? Response.json({ ok: true })
}
```

## Why hitlimit

<!-- BENCH:ROOT_SUMMARY -->
- **~5.3M vs ~870K ops/sec** against express-rate-limit through Express (memory store, 10K unique IPs), about 6.1x the throughput
- **515K vs 242K ops/sec** against elysia-rate-limit on Elysia (Bun, memory store, 10K unique IPs), about 2.1x the throughput
- **Redis:** 134K vs 75.2K ops/sec against rate-limiter-flexible with 64 calls in flight, about 1.8x the throughput (one call at a time, both are bound by the network round-trip)
- Every framework, store and competitor, including where hitlimit ties or trails: [benchmarks page](https://hitlimit.jointops.dev/docs/benchmarks)
<!-- /BENCH:ROOT_SUMMARY -->
- **11 stores built in** — Memory, SQLite, Redis, Valkey, DragonflyDB, KiviDB, Postgres, MongoDB, MySQL, Upstash, Cloudflare Durable Objects (10 on Bun: all but Cloudflare)
- **No third-party runtime dependencies** — one internal package (`@joint-ops/hitlimit-types`); store drivers are optional peer dependencies
- **Tiered limits** — Free, Pro, Enterprise in one config
- **Auto-ban** — Block repeat offenders without custom code
- **Every framework** — Express, Fastify, Hono, NestJS, Koa, h3, raw Node.js HTTP and Web `Request`/`Response` handlers on Node.js; Bun.serve, Elysia and Hono on Bun
- **TypeScript-first** — Full type safety across both packages

<!-- BENCH:NOTE -->
> **About these numbers.** Measured on 2026-12-19 on one machine (4-core Intel Xeon Processor, Linux x64, 16 GB RAM, Node.js v22.23.5, Bun 1.4.4), with hitlimit 1.5.0. We work hard to keep the benchmarks fair and accurate, but results vary with hardware, runtime versions and workload, so treat them as a guide and trust your own numbers: `pnpm install && pnpm benchmark:cli quick` runs the memory and SQLite suite on your machine. Method, every result and the source: [benchmarks page](https://hitlimit.jointops.dev/docs/benchmarks) · [benchmarks/](https://github.com/JointOps/hitlimit-monorepo/tree/main/benchmarks).
<!-- /BENCH:NOTE -->

## 11 Storage Backends

Pick the right backend for your deployment. All 11 stores ship in the Node.js package (10 in the Bun package, which has no Cloudflare Durable Objects store). Install the matching driver (`better-sqlite3`, `ioredis`, `pg`, `mongodb` or `mysql2`) as needed.

```
            Single Server                          Multi-Server
       ┌──────────────────────┐          ┌──────────────────────────┐
       │  Memory  │  SQLite   │          │  Redis   │  Postgres    │
       │  (default)           │          │  Valkey  │  MongoDB     │
       │                      │          │  Dragonfly  MySQL       │
       │                      │          │  KiviDB  │              │
       └──────────────────────┘          └──────────────────────────┘
```

```javascript
app.use(hitlimit())                                            // Memory (default)
app.use(hitlimit({ store: sqliteStore({ path: './rl.db' }) })) // SQLite
app.use(hitlimit({ store: redisStore({ url: '...' }) }))       // Redis / Valkey / Dragonfly / KiviDB
app.use(hitlimit({ store: postgresStore({ pool }) }))           // PostgreSQL (pg.Pool)
app.use(hitlimit({ store: mongoStore({ db }) }))               // MongoDB
app.use(hitlimit({ store: mysqlStore({ pool }) }))             // MySQL
```

See the [Node.js README](./packages/hitlimit#pick-your-store) or [Bun README](./packages/hitlimit-bun#pick-your-store) for full import paths and setup.

## Configuration

```javascript
hitlimit({
  limit: 100,              // requests per window
  window: '15m',           // time window (s, m, h, d)
  key: (req) => req.ip,    // rate limit key

  algorithm: 'sliding-window', // or 'token-bucket' (burst: 20), default 'fixed-window'
  cost: (req) => req.path === '/export' ? 50 : 1,  // weighted requests (default 1)
  // limits: [{ limit: 5, window: '1s' }, { limit: 100, window: '1m' }],  // several limits instead of limit/window/tiers

  // Tiered limits
  tiers: {
    free: { limit: 100, window: '1h' },
    pro: { limit: 5000, window: '1h' },
    enterprise: { limit: Infinity }
  },
  tier: (req) => req.user?.plan || 'free',

  // Custom response
  response: (info) => ({
    error: 'RATE_LIMITED',
    message: 'Slow down cowboy!',
    retryAfter: info.resetIn
  }),

  // Headers
  headers: {
    standard: true,   // RateLimit-*
    legacy: true,     // X-RateLimit-*
    retryAfter: true  // Retry-After
  },

  // Store error handling (per-request). Called when the store (sync or async), the key function
  // or the response formatter throws. Errors thrown by skip propagate instead.
  onStoreError: (err, req) => {
    if (req.path.startsWith('/admin')) return 'deny'
    return 'allow'
  },

  // Skip rate limiting
  skip: (req) => req.path === '/health',

  queue: true,      // wait for room instead of a 429 (maxWait '5s', maxQueue 100)
  fallback: true    // with a store: count in memory while it is down
})
```

## Default Response (429)

```json
{
  "hitlimit": true,
  "message": "Whoa there! Rate limit exceeded.",
  "limit": 100,
  "remaining": 0,
  "resetIn": 42
}
```

## Community

- [Discussions](https://github.com/JointOps/hitlimit-monorepo/discussions) — Ask questions, share ideas, show off your projects
- [Issues](https://github.com/JointOps/hitlimit-monorepo/issues) — Report bugs and request features
- [Documentation](https://hitlimit.jointops.dev) — Comprehensive guides and API reference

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

## License

MIT
