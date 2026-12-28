# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.1.0] - 2026-12-28

### Added

- **`consume(key, options?)` on every limiter** (Node.js and Bun: Express, Node.js HTTP, Web, Fastify, Hono, Koa, h3, NestJS `HitLimitService` and `HitLimitGuard`, Bun.serve, `createHitLimit()`, Elysia) — counts a key where there is no request (a server action, a background job, a queue worker) and returns `{ allowed, info }`. It counts exactly as a request whose `key` resolves to the same key, in the same count: `algorithm`, `limits`, `ban`, `fallback` and `queue` apply, with the key rules of a string passed to `get` (a static `group` prefix, the IPv6 network with the default key, the top-level `limit` and `window`, not `tiers`). `key`, `skip`, `tier` and a `cost` function are not called; no headers or response. `options.cost` is a whole number of at least 1 (default: the limiter's numeric `cost`, else 1), otherwise `ConfigError`. When the store fails, `info` is `null` and the call is allowed unless `options.onStoreError(error, key)` returns `'deny'`; on a limiter that has its own `onStoreError`, which is written for a request, `consume` throws a `ConfigError` until one is passed to it. NestJS: `consume(key, options?, route?)`; a route without a limiter is a `ConfigError`. `ConsumeOptions` and `ConsumeResult` are exported as types.
- **Web adapter: `get`, `reset` and `consume` with a string take no context** — `limiter.get('user:42')` type-checks on a limiter whose context is required; with a request the context is still required.
- **Drizzle store** (`@joint-ops/hitlimit/stores/drizzle`, `@joint-ops/hitlimit-bun/stores/drizzle`) — `drizzleStore({ db, dialect?, tablePrefix?, skipTableCreation?, cleanupInterval? })` counts through a Drizzle ORM database you already have, in the tables of the Postgres, MySQL or SQLite store and with the same statements (on Postgres each is followed by a comment that carries its parameters). It runs raw SQL through Drizzle and uses no schema model; the dialect is read from `db`. `db` may be the `tx` of your own `db.transaction()` on Postgres or MySQL: your commit or rollback then decides, a lock conflict is never retried (a `StoreError` for you to retry your transaction) and the store has no cleanup timer; on MySQL that needs `skipTableCreation: true`. `shutdown()` never closes `db`. Optional peer `drizzle-orm >=0.44.0`. Tested with drizzle-orm 0.45 on node-postgres, mysql2 and better-sqlite3 (Node.js) and node-postgres, mysql2 and `bun:sqlite` (Bun); asynchronous SQLite drivers are refused with a `ConfigError` (tested with `drizzle-orm/sqlite-proxy`). No benchmark has been run for it.
- **Prisma store** (`@joint-ops/hitlimit/stores/prisma`, `@joint-ops/hitlimit-bun/stores/prisma`) — `prismaStore({ client, dialect, tablePrefix?, skipTableCreation?, cleanupInterval? })` counts through a PrismaClient (Prisma 7 with a driver adapter) with `$queryRawUnsafe` / `$executeRawUnsafe`, in the same tables; nothing is added to your Prisma schema. `dialect` (`'postgres'`, `'mysql'` or `'sqlite'`) is required. `client` may be the transaction client of your own `prisma.$transaction()`: your commit or rollback then decides, a lock conflict is never retried and the store has no cleanup timer; on MySQL that needs `skipTableCreation: true`. The store never connects or disconnects the client. Optional peer `@prisma/client >=7.0.0`. Tested with Prisma 7.10 and `@prisma/adapter-pg`, `@prisma/adapter-mariadb` (on MySQL) and `@prisma/adapter-libsql` (a SQLite file), on Node.js 20 and 22 and on Bun. No benchmark has been run for it.
- **`limit` as a function** (`limit: (req) => number | Promise<number>`, every adapter; also on a tier and on a rule of `limits`) — decides the limit per request, once, after `skip` and after the key is resolved. Fractions are rounded down; a negative number, `NaN` or a non-number is an error for that request, handled by `onStoreError`.
- **`allowList`, `blockList` and `blockResponse`** (every adapter) — clients that are never limited and clients that are always refused, as IP addresses, CIDR ranges, keys or a function `(req, key) => boolean`. Neither counts or calls the store. A refused request gets a 403 with `{ hitlimit: true, message: 'Forbidden' }` unless `blockResponse` says otherwise; `HitLimitResult.status` carries it. A request on both lists is refused.
- **`penalty(keyOrRequest, points?)` and `reward(keyOrRequest, points?)` on every limiter** — use up points of a client's limit without a request, or give them back, with every algorithm, `limits` and `tiers`.
- **`block(keyOrRequest, duration?)` on every limiter** — refuses every request of a key until the block ends or `reset` lifts it, with every algorithm and built-in store, in every process on the same store. Needs the `ban` option; without it, a `ConfigError`.
- **Longer bans for repeat offenders** (`ban: { threshold, duration, backoff, maxDuration }`) — each further ban of a key lasts `backoff` times longer, up to `maxDuration`.
- **`onBan(info, req)`** — called once when a key becomes banned, with `{ key, duration, expiresAt }`; an error in it is logged and never affects the response.
- **`blockCache`** (`true` or `{ maxKeys }`) — keeps blocked keys (with `ban`, banned keys) in this process and answers them without a store call until the block ends. Not together with `queue`, `limits`, `skipSuccessfulRequests` or `skipFailedRequests`.
- **DynamoDB store** (`@joint-ops/hitlimit/stores/dynamo`, `@joint-ops/hitlimit-bun/stores/dynamo`) — `dynamoStore({ client, tableName, createTable?, keyPrefix?, timeout? })` counts in one table with conditional writes, through the AWS SDK v3. Tested on DynamoDB Local, not on the hosted service.
- **etcd store** (`@joint-ops/hitlimit/stores/etcd`, `@joint-ops/hitlimit-bun/stores/etcd`) — `etcdStore({ client, keyPrefix?, timeout? })` counts with transactions on key revisions, through `etcd3`.
- **Memcached store** (`@joint-ops/hitlimit/stores/memcached`, `@joint-ops/hitlimit-bun/stores/memcached`) — `memcachedStore({ client, keyPrefix?, timeout? })` counts with atomic increments and compare-and-swap on one server, through `memcache-client`.
- **Cluster store** (`@joint-ops/hitlimit/stores/cluster`, `@joint-ops/hitlimit-bun/stores/cluster`) — `clusterPrimary()` in the primary and `clusterStore({ timeout?, keyPrefix? })` in the workers share one count between the processes of one machine, without a database. On Node.js also for PM2's cluster mode, with `clusterPrimary({ pm2 })` in a separate process.
- **Multi-region store** (`@joint-ops/hitlimit/stores/multi-region`, `@joint-ops/hitlimit-bun/stores/multi-region`) — `multiRegionStore({ stores, wait?, logger? })` counts every request in a store per region and answers from the first (`wait: 'first'`, the default) or with the strictest answer (`'all'`). A region that fails is skipped.
- **`algorithm: 'leaky-bucket'`** (every store and adapter) — allows and blocks like `'token-bucket'`; with `queue`, requests that arrive together go on one per `window / limit` instead of all that fit at once, also across processes that share a store. With `queue` it cannot be combined with `skipSuccessfulRequests` or `skipFailedRequests`. The message for an unknown `algorithm` now names it too.
- **`limitMessages` for WebSocket messages** (`@joint-ops/hitlimit/ws` for the `ws` package, `@joint-ops/hitlimit-bun/ws` for Bun.serve, and the Hono adapter of both packages) — limits what a client sends after it connects, with every store and algorithm. Messages over the limit never reach the handler and the others keep their order; `onLimit` is `'drop'` (default), `'close'` or a function.

### Changed

- **Upstash store: calls made in the same turn share one HTTP request** (`upstashStore`, Node.js and Bun) — for example several clients checked with `Promise.all`; up to 4 per request, through Upstash's `/pipeline` endpoint. Each call still gets its own answer or error, and a call made alone is sent as before. If the shared request itself fails, every call in it fails.

### Fixed

- **Postgres `hitWithBan` over-counted in a burst** (Postgres store on Node.js and Bun) — once a ban was set, requests already waiting on the same key were still counted and added violations: 200 concurrent requests with a limit of 100 and a ban threshold of 50 counted 200 instead of 150. They are now reported banned and count nothing. No schema change. Things that change with it: the `<prefix>_bans` table also holds rows with `expires_at = 0` for keys that are not banned (filter on `expires_at > now` if you read it yourself; cleanup removes them); `hitWithBan` may send its statement twice for a key that has no bans row yet; the `pg` prepared statement is named `hl_hitban2_<prefix>`; the database role needs SELECT, INSERT and UPDATE on the bans and violations tables on every `hitWithBan`, not only when a request is over its limit. Counts are exact once every process runs 2.1. Inside your own `REPEATABLE READ` or `SERIALIZABLE` transaction the call fails instead of miscounting. Tested on PostgreSQL 16.
- **MySQL keys that differ only by case, accent or trailing space shared one count** (`mysqlStore`, Node.js and Bun) — the key column used the server's default collation. Keys are now compared byte for byte: the column is `VARBINARY(1020)`, and tables created by 2.0.0 are converted when the store starts (one `ALTER TABLE` per table; rows are kept). Read [Upgrading tables created by 2.0](https://hitlimit.jointops.dev/docs/stores/mysql#upgrading-from-2-0) before deploying: the `ALTER` needs the privilege, copies the table while writes wait, a ban stored as `Alice` no longer applies to `alice`, tables that are not `utf8mb4` need running processes restarted, and `skipTableCreation: true` means you run the `ALTER` yourself. Tested on MySQL 8.4; MariaDB and MySQL 5.7 are not tested.
- **MySQL keys longer than the key column** (`mysqlStore`, Node.js and Bun) — on a server without strict `sql_mode`, a too-long key was cut short and counted on another key's row. A key over 1020 bytes of UTF-8 is now refused with a `StoreError` before anything is sent, on reads and `reset` too. A table that still has the 2.0.0 `VARCHAR(255)` column keeps the old behaviour for keys between 256 characters and 1020 bytes until it is converted.
- **Postgres: stores creating their tables at the same moment** (Postgres store on Node.js and Bun) — on a fresh database, several stores or processes starting together could each fail their first call with a duplicate-key error from Postgres's catalog (`pg_type_typname_nsp_index`); with the default `onStoreError` that request passed unlimited. The store now sends the creation again when it loses that race. The Drizzle and Prisma stores create their tables in one transaction under a Postgres advisory lock taken only while a table is missing, and fall back to plain statements on a driver that has no transactions (tested with `drizzle-orm/pg-proxy`). A 2.0.0 process starting beside a 2.1 one can still fail its own first call. Tested on PostgreSQL 16.
- **MySQL: `CREATE TABLE` refused as a deadlock victim at start-up** (`mysqlStore`, Node.js and Bun) — rare, when several stores start together; the store now sends it again, up to 5 times.
- **`Bun.serve` adapter: TypeScript refused a handler that upgrades** — `hitlimit(options, handler)` had no `server.upgrade` in the handler's types and did not allow it to return `undefined`, though both work at run time. Types only.

## [2.0.0] - 2026-12-20

Upgrading from 1.x? The [migration guide](https://hitlimit.jointops.dev/docs/guides/migrating-to-2) lists every breaking change and what to do about it.

### Added

- **Error classes exported from the main entry** — `ConfigError`, `StoreError` and `HitLimitError` can be imported from `@joint-ops/hitlimit` and `@joint-ops/hitlimit-bun` (before, only from `@joint-ops/hitlimit-types`), for `instanceof` checks.

- **KiviDB store** (`@joint-ops/hitlimit/stores/kividb`, `@joint-ops/hitlimit-bun/stores/kividb`): thin wrapper over the Redis store for KiviDB, a Redis-compatible database. Requires a Lua-enabled KiviDB build (the `-lua` or `-full` image); tested against KiviDB 1.3.0.
- **Web Request/Response adapter** (`@joint-ops/hitlimit/web`) — `createHitLimit()` returns `{ check, limit, get, reset, refund }` and `withHitLimit(options, handler)` wraps a `(request, ...rest) => Response` handler, for Next.js route handlers and middleware, Remix, SvelteKit, Astro endpoints, Deno and Cloudflare Workers. Without `trustProxy` or `key`, the default key is the first `X-Forwarded-For` entry, then `X-Real-IP`, then `'unknown'`; clients can forge those headers, so a one-time warning at start-up says so and names the fix (`trustProxy`, or a `key`). `trustProxy: false` without a `key` throws `ConfigError`, since a Web `Request` has no connection address and every request would share one limit. `check()` and `limit()` return a plain value, not a promise, when the `key` function, `skip` function and store all answer synchronously. Tested on Node.js with the standard `Request`/`Response` classes, not inside those platforms.
- **Koa adapter** (`@joint-ops/hitlimit/koa`) — middleware keyed on `ctx.ip` by default. Tested on Koa 3; peer range `koa >=2`.
- **h3 adapter** (`@joint-ops/hitlimit/h3`) — event handler for h3 v1 (from 1.8: Nuxt 3 and 4, Nitro 2) and h3 v2, usable with `app.use()`, a v2 route's `middleware` array or as a Nitro `server/middleware/*.ts` default export, keyed on the connection address (`getRequestIP(event)`) by default. It does not import h3 at runtime, so it runs on whichever major the app installed; peer range `h3 >=1.8.0`. Its test suite runs against both majors. On h3 v2, a limiter called by hand without h3's `next` cannot see the response, so with `skipSuccessfulRequests` / `skipFailedRequests` it logs a one-time warning saying how to wire it (`app.use(limiter)`, a route's `middleware`, or `limiter(event, next)`). New docs page: Nuxt and Nitro.
- **Memory store `maxKeys`** (`memoryStore({ maxKeys })`, Node.js and Bun) — caps the keys held at once, default `100_000`; when full, a new key drops the oldest one, which starts over at its next request. Hits, bans and violations are capped separately. `Infinity` turns the cap off; `0`, negative, `NaN` or a non-number throws `ConfigError`. Before, a flood of distinct keys could grow memory until the sweep caught up.
- **`hitWithBan` on the memory and SQLite stores** — ban check, hit and violation tracking in one call (one transaction on SQLite), with the same results as the Redis store. `HitLimitStore.hitWithBan` may now return its result synchronously.
- **Store `peek(key)` and `cost` argument on `hit()`** (every built-in store, Node.js and Bun) — `hit(key, windowMs, limit, cost)` adds `cost` (default `1`); `0` returns the current count without changing it, and a negative cost refunds, never below 0. For `0` and negative costs an unknown or expired key returns `count: 0` and creates nothing. `peek(key)` reads the live window without counting, or returns `null`. Built-in stores set `supportsCost: true`. Custom stores without them keep working; features built on them throw `ConfigError` at start-up naming what the store must add. With the default cost every store sends the same commands and queries as before.
- **Store `hitBucket(key, capacity, refillPerMs, cost)`** (memory, SQLite, Redis, Valkey, DragonflyDB, KiviDB, Postgres, MySQL, MongoDB; Node.js and Bun) — an atomic token bucket that the `token-bucket` algorithm builds on. The bucket starts full, refills continuously (fractional tokens kept) and never holds more than `capacity`; a request is allowed when enough tokens are left, a denied one takes nothing, `cost: 0` reads, a negative cost puts tokens back, and a cost above `capacity` is always denied with `retryAfterMs` equal to a full refill. Returns `{ allowed, tokens, retryAfterMs }` with `tokens` unrounded. Redis-family stores run one Lua script on the server's `TIME`; Postgres one upsert, MySQL one upsert in a short transaction and MongoDB one pipeline update, all on the database server's clock. Bucket state is kept apart from the fixed-window counters (a `<keyPrefix>{<key>}:bucket` key, a new `buckets` table or collection, created by the store's usual setup, also next to existing 1.x tables), expires once the bucket would be full again, and is cleared by `reset(key)`. `requireCapabilities` takes `bucket: true`.
- **Redis-family store options** (Redis, Valkey, DragonflyDB, KiviDB; Node.js and Bun) — `redisOptions` is passed to the ioredis constructor, and `client` uses an existing ioredis client, which the store does not close on `shutdown()`. ioredis auto-pipelining stays off by default; turn it on with `redisOptions: { enableAutoPipelining: true }`.
- **Redis-family store `timeout`** (Redis, Valkey, DragonflyDB, KiviDB; Node.js and Bun) — milliseconds a command or connection attempt may take on the connection the store creates, default `2000`, `0` disables; `commandTimeout` and `connectTimeout` in `redisOptions` take precedence, and it is never applied to a client passed as `client`. A negative, `NaN` or infinite value throws `ConfigError`.
- **Upstash store** (`@joint-ops/hitlimit/stores/upstash`, `@joint-ops/hitlimit-bun/stores/upstash`) — `upstashStore({ url, token, keyPrefix?, timeout? })` counts in Upstash Redis over its REST API with `fetch` only: no dependencies and no Node.js built-ins, so it runs on Cloudflare Workers, Deno, Vercel Edge, Node.js 18+ and Bun. Runs the Redis store's Lua scripts with `EVALSHA` (falling back to `EVAL` when the script is not cached), so checks are atomic and take one HTTP request; supports `cost`, `peek`, bans and `hitBucket` (the Redis store's bucket script and key layout). `url` and `token` default to `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` where `process.env` exists; a missing value, a `redis://` URL or an invalid `timeout` (default `2000`) throws `ConfigError`, and a rejected token, an unreachable URL or a timeout fail with a message naming the cause. Tested on Node.js, Bun and in workerd (Miniflare) against serverless-redis-http in front of Redis; not against Upstash's hosted service.
- **Redis Cluster** (Redis store, Node.js and Bun) — `redisStore({ cluster: { nodes: [{ host, port }, ...], options? } })` connects to a cluster (ioredis `ClusterNode[]` and `ClusterOptions`, e.g. `natMap` for nodes that announce internal addresses), and `client` also accepts an ioredis `Cluster`. Hit, `cost`, `peek`, bans, `hitBucket` and `reset` all work on a cluster: every key for one client shares a hash tag (see Changed). `redisOptions` and `timeout` apply to every node connection; a cluster the store creates does not queue commands while no node is reachable: each waits up to `timeout` for the cluster to be ready, then goes to `onStoreError`. `cluster` with `url` or `client`, or an empty `nodes` list, throws `ConfigError`. Tested against a three-master Redis 7 cluster, which CI starts for both packages. `valkeyStore`, `dragonflyStore` and `kividbStore` take the same option, but the cluster modes of Valkey, DragonflyDB and KiviDB are not tested. `docker-compose.yml` has a `redis-cluster` service (profile `cluster`).
- **Cloudflare Durable Objects store** (`@joint-ops/hitlimit/stores/cloudflare`) — `durableObjectStore(env.HITLIMIT)` with the `HitLimitDurableObject` class re-exported from your Worker: one Durable Object per key, so counts are exact and strongly consistent without an external database; one Durable Object request per check; state is deleted by an alarm once it expires. Supports `cost`, `peek`, bans and `hitBucket` (bucket state kept in the key's object). A missing binding throws `ConfigError` showing the wrangler config to add. Tested in workerd through Miniflare; not deployed to Cloudflare in tests.
- **NestJS `@HitLimit({ shared: true })`** — counts a decorated route on the module-level counter, as 1.x did (see Changed).
- **`@joint-ops/hitlimit-bun/loggers/console`** — `consoleLogger()` and `silentLogger()` for Bun; the file existed but was not built or exported.
- **`trustProxy` option** (every adapter, Node.js and Bun) — where the default key reads the client address behind a proxy: a number `n` takes the `n`-th `X-Forwarded-For` entry from the right (`true` is `1`), so entries a client forged are ignored; `'cloudflare'`, `'vercel'`, `'fly'` and `'aws'` read `CF-Connecting-IP`, `X-Vercel-Forwarded-For`, `Fly-Client-IP` and the right-most `X-Forwarded-For` entry. A missing header, a list shorter than `n` or an entry that is not an IP address falls back to the connection address (or `'unknown'` where there is none); IPv6 is lower-cased and IPv4-mapped addresses become IPv4. A `key` function still wins. Unset, Express, NestJS and Fastify keep using `req.ip` (their own trust-proxy settings), Koa `ctx.ip`, h3 `getRequestIP(event)`. An invalid value throws `ConfigError` at start-up. New guide: Behind a Proxy.
- **`ipv6Subnet` option and `ipv6Subnet()` helper** (every adapter, Node.js and Bun) — the default key counts an IPv6 client by its network, not its single address, so switching address inside one subnet no longer dodges the limit. `ipv6Subnet` is the prefix length (a whole number from 1 to 128, default `56`); `false` or `128` counts every address on its own; anything else throws a `ConfigError` at start-up. It applies to the default key only, with or without `trustProxy`; a custom `key` is never changed. IPv4 clients, IPv4-mapped IPv6 (`::ffff:1.2.3.4`) and the loopback address `::1` keep their keys. `ipv6Subnet(ip, prefix?)`, exported by `@joint-ops/hitlimit` and `@joint-ops/hitlimit-bun`, does the same grouping for custom `key` functions.
- **IETF header drafts** (`headers.standard: 'draft-6' | 'draft-7' | 'draft-8'`, every adapter, Node.js and Bun) — `'draft-6'` sends the three `RateLimit-*` headers with the reset in seconds from now; `'draft-7'` sends `RateLimit: limit=L, remaining=R, reset=S` and `RateLimit-Policy: L;w=W`; `'draft-8'` sends `RateLimit: "default";r=R;t=S` and `RateLimit-Policy: "default";q=L;w=W`, with the policy named after the tier when `tiers` is used. `standard: true` (the default) is unchanged, Unix-timestamp reset included. Any other value throws `ConfigError` at start-up.

- **`algorithm` option** (every adapter and every built-in store, Node.js and Bun) — `'fixed-window'` (default, unchanged), `'sliding-window'` (weighted two-window counter built on `hit` + `peek`, so a burst at a window edge cannot double the limit; blocked requests are refunded and never push the reset later) or `'token-bucket'` (the store's `hitBucket`; `limit` tokens refilled at `limit` per `window`, optional `burst` for the bucket size). Headers describe the bucket for the token bucket (limit = bucket size, reset = until full). Unknown values, `burst` without the token bucket, a non-integer `burst`, `burst` with `tiers` or `limits`, and a store missing `hitBucket` (token bucket) or both `hitSliding` and `peek` + `supportsCost` (sliding window) throw a `ConfigError` at start-up.
- **`cost` option** (every adapter, Node.js and Bun) — how much one request counts: a whole number (default `1`) or `(req) => number | Promise<number>` (the Web adapter passes `(request, context)`). A request that does not fit is blocked and counts nothing (counted and refunded in the same check, so concurrent requests never over-admit). A function's result is rounded down; `0`, negative, `NaN` and non-numbers count `0` (checked, never blocked or counted); a result above the limit, `Infinity` included, can never fit and is blocked without counting (and never queued). A static cost that is not a whole number ≥ 1 or exceeds a limit throws a `ConfigError`. `HitLimitInfo.cost` holds the cost. A static cost stays on the synchronous fast path.
- **`limits` option** (every adapter, Node.js and Bun) — several limits on one route, e.g. `limits: [{ limit: 5, window: '1s' }, { limit: 100, window: '1m', name: 'minute' }]`. Every rule must allow the request; a request blocked by one rule counts against none (rules are read with `peek` first, concurrently on async stores). Headers and the new `HitLimitInfo.policy` describe the rule with the least left. Combines with `cost`, `algorithm`, `ban` and `group`; with `limit`, `window` or `tiers` it throws a `ConfigError` naming both options. NestJS route options with `limits` replace the module's `limit` / `window` / `tiers` for that route.
- **`skipSuccessfulRequests`, `skipFailedRequests` and `isFailure` options** (every adapter, Node.js and Bun) — count only failed responses (login protection) or only successful ones. Requests are still counted on the way in, so concurrent requests cannot get past the limit; once the response is sent, a request that should not count is refunded: its `cost`, in every rule of `limits`, in the window it was counted in (the sliding window's slot even after it rolled over; never into a newer fixed window), and tokens go back into the bucket. A failure is `status >= 400` unless `isFailure(status)` says otherwise; an error thrown by the handler counts as its `status`/`statusCode`, else 500. The 429 hitlimit sends is never refunded; an aborted response is not refunded and leaves no listeners behind; refund errors go to `logger.warn` and never reach the client. Setting both options, or `isFailure` alone, throws a `ConfigError`; the store must support `cost` (every built-in store does), checked at start-up. Without the options nothing runs after the response. Fastify adds an `onResponse` hook only when the options are set; Elysia an `onAfterResponse` hook. `createHitLimit()` (Node.js HTTP, Web, Bun) gains `refund(req, status?)` for `check()`, which never sees the response.
- **`get(keyOrRequest)` and `reset(keyOrRequest)` on every limiter** (Node.js and Bun) — read a client's state without counting (`HitLimitInfo` or `null`; `banned: true` when the key is banned) and clear it (counter, every window and rule, bucket, and on the built-in stores the ban and violation count). A request goes through `key`, `tier` and `group` like the middleware; a string is what `key` returns, with a static `group`'s prefix added. Express, Koa, Hono and h3: properties of the returned middleware; Bun.serve: properties of the returned fetch handler; Fastify: `fastify.hitlimit` (the first limiter registered in a scope; a limiter registered in a child scope decorates that scope with its own, and a second limiter in the same scope is reached through `name`, below); NestJS: new injectable `HitLimitService` (and the same methods on `HitLimitGuard`), with an optional route name for `@HitLimit()` counters; Elysia: a `hitlimit` context decorator and `plugin.hitlimit`; Node.js HTTP, Web and Bun `createHitLimit()`: next to `check()`. `get` returns `null` for a key with nothing counted, for every algorithm and store (also after every request was refunded), and throws a `ConfigError` when the store has no `peek` (every built-in store has it), except with the token bucket and a store's own `hitSliding`.
- **Store `hitSliding(key, windowMs, limit, cost, window?)`** (memory, SQLite, Redis, Valkey, DragonflyDB, KiviDB, Upstash, Cloudflare Durable Objects, Postgres, MongoDB; Node.js and Bun) — the sliding window in one atomic call, returning `{ allowed, current, previous, window, elapsedMs }`: a denied request counts nothing, `cost: 0` reads, a negative cost refunds from the window it was counted in (`window`), never below 0. `algorithm: 'sliding-window'` uses it when the store has it (chosen once, at start-up) and otherwise keeps building on `hit` + `peek`. Redis-family stores and Upstash run one Lua script on the server's `TIME` (one key, `<keyPrefix>{<key>}:sliding`), Postgres one upsert on `clock_timestamp()` and MongoDB one pipeline update on `$$NOW`; memory, SQLite and Durable Objects use the local clock. Sliding state is kept apart from the fixed-window counters (a new `sliding` table or collection, created by the store's usual setup) and cleared by `reset(key)`. MySQL keeps the generic path. On the memory store a sliding check takes about 130 ns instead of about 350 ns; on Redis one command instead of two (allowed) or three (blocked).
- **Store `banExpiresAt(key)`** (every built-in store, Node.js and Bun) — when the key's ban ends, or `null`. The limiter calls it instead of `isBanned`, with no extra round trip; custom stores with only `isBanned` keep working and report the full ban duration.
- **`queue` option** (every adapter that handles the request, Node.js and Bun) — `queue: true` or `queue: { maxWait, maxQueue }` (defaults `'5s'` and `100`) lets a request over the limit wait until it fits instead of getting a 429. Waiters are served first in, first out per key; how long to wait is worked out from the store's answer to the millisecond (the next fixed or sliding window, or the next token of the bucket) and the request is checked again on waking, so nothing is counted twice and a request is only counted once it is let through. A request that is certain not to fit within `maxWait` (its own wait, the first waiter's, or with the token bucket and the fixed window the room every waiter ahead of it needs), or arrives when `maxQueue` requests already wait for its key, gets the usual 429 with correct headers straight away; others may wait up to `maxWait` and then get the 429. A banned client is never queued, and a client banned while its request waits gets the ban's 429 when the request is checked again; a client that disconnects leaves the queue with no timer or listener behind, and is not counted even if it leaves while its check is running; `logger` only sees requests finally rejected. Waiting is per process. Works with every algorithm, `cost`, `limits`, `tiers`, `group`, `ban`, `skipSuccessfulRequests` / `skipFailedRequests` and `fallback`; a fixed window needs a store with `cost` support (every built-in store). `createHitLimit()` of the Node.js HTTP, Web and Bun adapters returns a decision instead of handling the request, so `queue` there throws a `ConfigError` (on the Web use `withHitLimit()`). Invalid values throw `ConfigError`. Without `queue` nothing changes. New docs page: Request Queueing.
- **`fallback` and `fallbackRetry` options** (every adapter, Node.js and Bun) — `fallback: true` (or `'memory'`, or any store) counts on a second store while `store` is failing, instead of handing each request to `onStoreError`. After a failure the store is skipped for `fallbackRetry` (default `'1s'`), then one request tries it again while the others keep using the fallback; when it answers, counting goes back to it. A probe that has not answered after another `fallbackRetry` is given up on and the next request probes again. Each switch is logged once (`warn('hitlimit: store failed, counting on the fallback store', { error, retryInMs })` and `info('hitlimit: store recovered, counting on it again')`), decisions made on the fallback carry `HitLimitInfo.fallback: true`, and `onStoreError` is only called if the fallback fails too. Synchronous stores stay synchronous when the fallback is too; features need both stores to support them (checked at start-up). `reset()` clears both stores (during an outage it still tries the failing store, outside the circuit breaker; if that fails it is logged with `warn('hitlimit: reset failed on the store, cleared on the fallback', { key, error })`), `get()` reads the one in use. With `skipSuccessfulRequests` / `skipFailedRequests` a refund goes to the store that counted the request; it is dropped when that is the failing store, or when the switch happened while the request was being counted. Where a blocked request is counted and then handed back (`cost`, `limits`, `queue` on the fixed window), a hand-back that fails on `store` is not replayed on the fallback, and a hand-back is never the request that probes `store`. Counts are per process while on the fallback and are not copied back. `fallbackRetry` without `fallback`, or the same store as both, throws `ConfigError`; without a `store` option `fallback` has no effect. New docs page: Fallback Store.
- **Fastify `name` option and `fastify.hitlimits`** — `register(hitlimit, { name: 'login', ... })` exposes that limiter's `get`/`reset` as `fastify.hitlimits.login`, so a second limiter (in the same scope or a child scope) is reachable from anywhere in the app. One `hitlimits` object per app, set on the scope of the first named registration and inherited by its child scopes; a duplicate name throws `ConfigError`.

### Fixed
- **Redis store console noise during an outage** (Node.js and Bun; `redisStore`, `valkeyStore`, `dragonflyStore` when the store creates the client from `url`) — the client had no `error` listener, so ioredis printed `Unhandled error event` on every reconnect attempt. Connection errors still reach you as rejected commands, through `onStoreError` or the `fallback` store.
- **Concurrent requests over the limit on the full path** (every adapter, Node.js and Bun; with `tiers`, `ban`, `group` or an async `key`, on the memory store) — the memory store answers `hit()` with one shared result object, and the limiter read it after an `await`, so another client's request could overwrite it first: an already blocked client could be let through (or a fresh one blocked) when several requests arrived together. The result is now read before anything else runs. Also in 1.x.
- **Start-up checks for windows, tiers and bans** (Node.js and Bun) — `window`, `tiers[name].window` and `ban.duration` must be a positive number of milliseconds or a string like `'30s'`, `'1m'`, `'1h'`, `'1d'`; `ban.threshold` a whole number ≥ 1; `limit` and `tiers[name].limit` a whole number or `Infinity` (no limit), `0` blocking every request (of the tier), and with the token bucket a tier's limit is its bucket size, so at least 1. Anything else throws a `ConfigError` naming the option. In 1.x `window: 0`, `NaN` or a negative number was accepted (and sent `NaN` headers with the sliding window), `'1 hour'` threw a plain `Error`, and a bad tier window threw on every request of that tier, which the default `onStoreError: 'allow'` turned into no limit at all. Tier windows are now parsed once at start-up instead of on every request.
- **Postgres and MySQL stores: `tablePrefix` is validated** (Node.js and Bun) — `tablePrefix` becomes part of the table names in every statement, and only Bun's `postgresStore` checked it. A prefix that is not letters, digits and `_` (not starting with a digit) now throws a `ConfigError` when the store is created. Bun's `postgresStore` also throws `ConfigError` instead of a plain `Error` for this and for a missing or duplicated connection option (`url`, `client`, `pool`); the messages are unchanged
- **`logger` option** (every adapter, Node.js and Bun) — was accepted but never called. It now logs `info('hitlimit: limit exceeded', { key, limit, resetIn })` on each 429, `warn('hitlimit: store error', { error, action })` whenever `onStoreError` decides, and `warn('hitlimit: banned', { key, banExpiresAt })` when a ban is applied. Allowed requests are not logged and nothing extra runs without a logger; a logger that throws or rejects never fails the request
- **Bans on the memory and SQLite stores** — a banned client's `Retry-After`, `RateLimit-Reset` and `X-RateLimit-Ban-Expires` showed the full ban duration counted from each new request instead of the time left on the ban
- **`hitWithBan` on an already-banned key** (Postgres, MySQL, MongoDB; Node.js and Bun) — returned `resetAt` as now + window; it is now the ban's expiry, as on the memory, SQLite and Redis-family stores. The limiter already used `banExpiresAt`, so headers did not change; code calling the store directly sees the corrected value
- **Ban headers on the request that triggers a ban** (every store) — `Retry-After` and `RateLimit-Reset` described the end of the rate limit window, though the client stays blocked until the ban ends; they now report the ban's end
- **Express adapter** — a rejected promise from an async `skip` or `onStoreError` is now passed to `next(err)`; on Express 4 it used to leave the request hanging
- **`Bun.serve` adapter** — one limiter shared by several servers could read the client IP from the wrong server when `tiers`, `ban` or `group` were set
- **Memory store** — no longer fails to construct on runtimes that refuse timers outside a request (e.g. Cloudflare Workers at module scope); the sweep timer starts on the first hit instead
- **Valkey and Dragonfly stores** (`@joint-ops/hitlimit`) — could not be imported in Node (`ERR_MODULE_NOT_FOUND`) because of an extensionless relative import in the built ESM output
- **`Bun.serve` adapter** — a handler that threw was treated as a store error and run a second time; handler errors now propagate and the handler runs once
- **`Bun.serve` adapter** — a `response` formatter function produced an empty 429 body on the fast paths; plain-object responses now also include `limit`, `remaining` and `resetIn` like every other path
- **`Bun.serve` adapter** — rate limit headers on a response could describe a different, overlapping request when the handler was async
- **SQLite store** — cleanup timer no longer keeps the process alive
- **Redis-family stores during an outage** — with Redis down, or accepting connections but never answering, a request waited in ioredis's offline queue about 10 s (nothing listening) or indefinitely (no reply) before `onStoreError` ran; with the new 2 s default `timeout` it is allowed (default `onStoreError`) after about 2 s. `shutdown()` now closes the connection instead of hanging or throwing when Redis does not answer `QUIT`.
- **`onStoreError` with synchronous stores** — errors thrown by the memory and SQLite stores, or by a `response` formatter, bypassed `onStoreError` on the synchronous fast path (default key, no `skip`, `tiers`, `ban` or `group`); every adapter (Express, Fastify, Hono, NestJS, Node.js HTTP on Node.js; Bun.serve, Elysia, Hono on Bun) now routes them through it on every path, as it already did for errors thrown by a `key` function. Errors thrown by `skip` are unchanged: on every adapter they are not sent to `onStoreError` and propagate to the framework (to the caller of `createHitLimit().check()`)
- **NestJS** — a `key` set in `HitLimitModule.register()` was ignored with synchronous stores unless `skip`, tiers, ban or group was set; it is now honoured for every route without its own `key`
- **Elysia plugin** — the default key was the constant `'unknown'`, so every client shared one counter; it is now the client IP from `server.requestIP(request)`, falling back to `'unknown'` when there is no server (e.g. `app.handle()` without `listen()`). `key`, `skip`, `tier`, `group` and `onStoreError` receive `{ request, server }`
- **Postgres, MySQL and MongoDB stores: schema setup at start-up** (Node.js and Bun) — with the database unreachable when the store was created, the background table or index creation raised an unhandled rejection (Postgres, MySQL) and every later call failed until the process restarted. A failed setup now rejects only the calls waiting for it (so `onStoreError` or `fallback` handles them), and the next call tries again, one attempt at a time
- **Redis-family stores: `recordViolation`** (Redis, Valkey, DragonflyDB; Node.js and Bun) — counted with `INCR` and set the expiry with a second `PEXPIRE` call; if that second call failed, the violation counter never expired. Both now run in one script, which also gives an expiry to a counter left without one

- **NestJS on `@nestjs/platform-fastify`** — rate limiting never worked: the guard wrote to the response with Express's `setHeader` / `status().json()`, which a `FastifyReply` does not have. With the default memory store every request failed with a 500; on the other path (a network store, or `skip` / `tiers` / `ban` / `group` / a route-level key) the `TypeError` went to `onStoreError`, whose default lets the request through, so every request passed without headers. The guard now writes to a `FastifyReply` with `header()` / `code(429).send()`; refunds (`skipSuccessfulRequests` / `skipFailedRequests`) and `queue` use `reply.raw`. Tested with a Nest app on `@nestjs/platform-fastify` 10.
- **NestJS: errors while writing the response** — only the `key` function, the store and the `response` formatter go to `onStoreError` now. An error while writing headers or the 429 propagates to Nest (500 through its exception handling) instead of letting the request through.
- **NestJS `@HitLimit()` limiters are built at start-up** — in 1.x a route's options were resolved when the route was requested, so a route whose options cannot work threw on every request to it instead of at start-up. The new `HitLimitService` builds every decorated handler's limiter when the module initialises (through Nest's `DiscoveryService`, so `HitLimitModule` imports `DiscoveryModule`); a route `ConfigError` fails `app.init()`. `HitLimitService.reset(key)` without a route clears the key on the module counter and every route counter (`reset(key, '')` only the module counter, `reset(key, route)` only that route).
- **A throwing `response` formatter left `Retry-After` on an allowed request** (Express) — on the paths where 1.x sent the formatter's error to `onStoreError` (an async store or a custom `key`, without `skip`, `tiers`, `ban` or `group`), `Retry-After` was set before the body was built, so when the formatter threw and `onStoreError` allowed the request, the handler's response went out with it. Every adapter now builds the body first; nothing of the 429 is set unless it is sent.
- **Hono: headers missing on a Response the handler built** (Node.js and Bun) — a handler that returned `new Response(...)` (or `Response.redirect()`, a proxied `fetch()`) got no rate limit headers, because `c.header()` only reaches responses built with the context helpers. The middleware now adds them after the handler ran, copying a response with immutable headers, and leaves a rate limit header the handler set itself alone.
- **`Bun.serve` adapter: WebSocket upgrades** — a handler that returned `undefined` after `server.upgrade(req)` made the limiter throw on `res.headers`. A value that is not a `Response` is now passed through unchanged, without headers or a refund.

### Changed

- **`ban` with a custom store that cannot ban** — **breaking:** `ban` now throws a `ConfigError` when the limiter is created if the store has neither `isBanned()` + `recordViolation()` + `ban()` nor (for the plain fixed window) `hitWithBan()`. In 1.x such a store was accepted and the ban never started. Built-in stores are not affected.
- **`RateLimit-Reset` header** — with `headers.standard: true` (the default) it is now a Unix timestamp in seconds on every adapter and path, as documented. In 1.x the adapters' fast paths sent the seconds left instead: Express and `Bun.serve` whenever `skip`, `tiers`, `ban` and `group` were all unset, and Fastify, Hono (Node.js and Bun), NestJS and Elysia when in addition the store was synchronous (memory, SQLite) and no custom `key` was set (NestJS: no route-level `key`); every other configuration, and `createHitLimit().check()`, already sent the timestamp. Only this header changed: `X-RateLimit-Reset` was already a Unix timestamp everywhere and `Retry-After` is still seconds. Clients that read `RateLimit-Reset` as a delta need to switch to `Retry-After`, subtract the current time, or set `headers: { standard: 'draft-6' }`, whose `RateLimit-Reset` is seconds from now.
- **Synchronous fast path** — with no tiers, ban or group, adapters no longer create a promise or wait a microtask when the `key` function, `skip` function and store all return plain values; only values that are promises are awaited. Applies to a custom `key` or `skip`, not just the defaults. The Hono middleware skips the awaits but remains an async function, as Hono requires
- **`createHitLimit().check()` may return a plain value** (Node.js HTTP and Bun) — a consequence of the above: `check()` returns its result directly, not a promise, whenever the `key` function, `skip` function and store all answer synchronously and no `tiers`, `ban`, `group`, `limits`, cost function or `skipSuccessfulRequests` / `skipFailedRequests` is set. In 1.x Node.js HTTP did so only with the default key and no `skip`, and Bun's `check()` always returned a promise. The declared return types already allowed both; code that calls `.then()` on the result must `await` it instead. On that path a `skip` that throws synchronously now makes `check()` throw instead of returning a rejected promise.
- **Redis-family stores: faster command path** (Redis, Valkey, DragonflyDB, KiviDB; Node.js and Bun) — on a single-node connection the store creates, commands sent in the same turn of the event loop leave in one socket write (flushed every 32 commands), scripts are sent as plain `EVALSHA` with an `EVAL` fallback instead of through ioredis `defineCommand`, and command timeouts use one shared timer instead of one per command, so the new `timeout` option is enforced by that timer there rather than by ioredis `commandTimeout` (a command can fail up to `timeout / 4`, at most 250 ms, after `timeout`). A `client` you pass in, a cluster, and connections with `enableAutoPipelining` or `showFriendlyErrorStack` in `redisOptions` keep using ioredis's own methods
- **Postgres store** — with `ban` configured, ban check, hit, violation count and ban run as one SQL statement (one round trip) instead of two to four queries
- **MySQL store** — with `ban` configured, the ban check is folded into the hit's two statements, one round trip fewer per request
- **NestJS per-route counters** — a handler with its own `@HitLimit` options now has its own counter: keys (bans and groups included) are prefixed with `ControllerName.handlerName:`. In 1.x every decorated route without its own `key` or `store` shared the client's module-level counter, so e.g. calls to a list route used up a login route's limit. Handlers without `@HitLimit` still share the module-level counter; `@HitLimit({ shared: true })` restores the old behaviour per route. Counters stored under 1.x keys are not carried over.
- **Hono default key** (Node.js and Bun) — no longer trusts `X-Forwarded-For` or `X-Real-IP`, which any client can set; it is the connection address from the server Hono runs on (`@hono/node-server`, `Bun.serve({ fetch: app.fetch })`, `Deno.serve`). Behind a proxy, add `trustProxy` (e.g. `1` or `'cloudflare'`). Where Hono exposes no address (Cloudflare Workers without `trustProxy`, `app.request()` without an env) the key is `'unknown'` and one warning says what to set (to `logger`, else `console.warn` once per process).
- **Default key for IPv6 clients** (every adapter, Node.js and Bun) — **breaking:** an IPv6 client is now counted under its /56 network, and the key is that network as text: `2001:db8:abcd:12ff::1` is counted under `2001:db8:abcd:1200::/56` (lower-case, with the prefix length). In 1.x the key was the full address, so each address had its own limit. `info.key`, log lines and store keys change accordingly for IPv6 clients (`get()` / `reset()` with the default key take either the full address or the network); with a persistent store their counts start over once. Set `ipv6Subnet: false` to keep full addresses. IPv4 clients and custom `key` functions are not affected.
- **Redis-family key layout** (Redis, Valkey, DragonflyDB, KiviDB, Upstash; Node.js and Bun) — **breaking for stored data:** keys now carry the rate-limit key in a hash tag so a cluster keeps them in one slot: `<keyPrefix>{<key>}:hits`, `:ban`, `:violations` and `:bucket` (1.x: `<keyPrefix><key>`, `<keyPrefix>ban:<key>`, `<keyPrefix>violations:<key>`). A key that is empty or contains `{` or `}` is stored as `<keyPrefix>{<key without braces>}~<key>:…`, so it still shares one slot and never collides. Counters and bans written by 1.x are not read by 2.0; they expire on their own, and during a rolling deploy 1.x and 2.0 instances count separately. `keyPrefix` may no longer contain `{` or `}` (`ConfigError`). `redisKeyBase(prefix, key)` (and `upstashKeyBase`) returns a key's name without the suffix. Requests still take one round trip and one command.
- **Elysia plugin decorates `hitlimit`** — handlers now see a `hitlimit` property on the context (`get` / `reset`); an app that decorates its own `hitlimit` keeps its value (Elysia does not overwrite an existing decorator).
- **Fastify plugin decorates `fastify.hitlimit`** — the plugin now adds a `hitlimit` decorator (`get` / `reset`) to the scope it is registered in, unless that scope already has its own `hitlimit`, which is kept.
- **`createHitLimit().reset()`** (Node.js HTTP, Bun) — also accepts a request, resolved through `key` / `group`; a string is still the key, now with a static `group`'s prefix added as the middleware stores it.
- **NestJS: one counter per `HitLimitModule` registration** — every `HitLimitGuard` built from the same module options (an `APP_GUARD`, `@UseGuards(HitLimitGuard)` in several modules) now counts on the same store and counters. Before, each guard instance without a `store` option created its own memory store, so two feature modules using the guard counted separately. A route guarded twice by the same registration (global `APP_GUARD` plus `@UseGuards(HitLimitGuard)`) is now counted twice on the default memory store, as it already was with a shared store such as Redis.

---

## [1.5.0] - 2026-05-18

### Changed
- **Bun postgres store** (`@joint-ops/hitlimit-bun`) — migrated from `pg` to Bun native SQL
  - New `url` option: pass a connection string, store creates and owns a `Bun.SQL` client (no extra dependencies)
  - New `client` option: pass a caller-owned `Bun.SQL` instance (store does not close it on `shutdown()`)
  - `pool` option (`pg.Pool`) is now **deprecated** — still works but `url` or `client` are preferred for Bun
  - Removed `--external=pg` from Bun build script — `pg` is no longer imported at build time
  - `pg` retained as an optional peer dependency for the deprecated `pool` path only
  - Full driver-matrix test suite covering all three connection modes

---

## [1.4.0] - 2026-03-09

### Added
- **MongoDB store** (`mongoStore()`) — NoSQL rate limiting with atomic `$inc` + `$setOnInsert` upserts, TTL indexes for auto-cleanup
  - Available for both Node.js (`@joint-ops/hitlimit`) and Bun (`@joint-ops/hitlimit-bun`)
  - Peer dependency: `mongodb` >=6.0.0 (optional)
  - Full test suites for both packages
  - Documentation page with usage guide
- **MySQL store** (`mysqlStore()`) — SQL rate limiting with atomic `INSERT ON DUPLICATE KEY UPDATE`, scheduled cleanup
  - Available for both Node.js (`@joint-ops/hitlimit`) and Bun (`@joint-ops/hitlimit-bun`)
  - Peer dependency: `mysql2` >=3.0.0 (optional)
  - Full test suites for both packages
  - Documentation page with usage guide
- **Benchmark CLI** (`benchmarks/cli.ts`) — interactive benchmark runner replacing legacy shell scripts
- **Benchmark data generator** — centralized `benchmarks.json` as single source of truth for all 50+ doc pages
- **34 benchmark result files** for v1.4.0 across Memory, SQLite, MongoDB stores on Express, Fastify, Hono, NestJS, Elysia, Bun.serve
- **CI/CD workflows** — benchmark, CI (with MongoDB/MySQL services), and release pipelines
- Docker Compose profiles for MongoDB and MySQL

### Changed
- **Bun SQLite store** — added `PRAGMA journal_mode = WAL` for parity with Node.js `better-sqlite3`
- **MongoDB query optimization** — replaced aggregation pipeline with direct `$inc` + `$setOnInsert` upserts (~2x throughput)
- All doc pages now consume benchmark data from centralized `benchmarks.json` via helper functions
- Overhauled READMEs with collapsible store sections and ASCII deployment diagrams
- Integrated docs build into Turbo pipeline
- Removed legacy `bench.sh` and `benchmark-all.sh` scripts

## [1.3.0] - 2026-02-26

### Added
- Valkey store (`valkeyStore()`) — open-source Redis alternative, uses same atomic Lua scripts
  - Available for both Node.js and Bun packages
  - Peer dependency: `ioredis` (shared with Redis store)
  - Full test suites for both packages
  - Documentation page and benchmarks
- DragonflyDB store (`dragonflyStore()`) — high-throughput Redis-compatible store
  - Available for both Node.js and Bun packages
  - Peer dependency: `ioredis` (shared with Redis store)
  - Full test suites for both packages
  - Documentation page and benchmarks
- Docker services for Valkey and DragonflyDB

### Changed
- Updated package exports, keywords, and Bun build config for new stores
- Updated docs: comparison table, store overview, SEO, and llms.txt

## [1.2.0] - 2026-02-22

### Added
- PostgreSQL store (`postgresStore()`) — distributed rate limiting with atomic upserts
  - Available for both Node.js and Bun packages
  - Peer dependency: `pg` (optional)
  - Full test suites for both packages
  - Documentation page with usage guide
- Comprehensive benchmark suite — all frameworks (Express, Fastify, Hono, NestJS, Bun.serve, Elysia) across all stores
- Benchmark methodology documentation with full transparency

### Changed
- Optimized Redis store — `ioredis` `defineCommand()` for native SHA caching
- Optimized Postgres store — named prepared statements + ready flag
- Async fast path for sync key extraction in middleware
- Improved benchmark runner fairness — `hrtime.bigint()`, GC between runs

## [1.1.3] - 2026-02-17

### Performance

- **Atomic Redis Lua scripts** — combine ban check + hit + violation tracking in a single `EVALSHA` round-trip
  - `HIT_SCRIPT`: atomic INCR + PTTL + PEXPIRE (1 round-trip, down from 1-2)
  - `HIT_WITH_BAN_SCRIPT`: atomic ban check + hit + violation + auto-ban (1 round-trip, down from 3-4)
- **EVALSHA with NOSCRIPT recovery** — scripts loaded once via `SCRIPT LOAD`, called by SHA hash. Auto-reload on Redis restart or script eviction
- Eliminates race conditions between separate ban check and hit calls

### Added

- `HitWithBanResult` interface on `HitLimitStore` — stores can declare atomic hit+ban support
- `hitWithBan` optional method on store interface — enables single round-trip path
- Dual-path limiter: atomic path (stores with `hitWithBan`) vs fallback path (separate calls)

### Internal

- Limiter detects `hitWithBan` on store and uses atomic path automatically
- Custom stores without `hitWithBan` continue to work via fallback path
- Legacy methods (`isBanned`, `ban`, `recordViolation`) preserved for backward compatibility
- Zero breaking changes — all existing code works identically

### Tests

- Added 12 new Redis Lua script tests per package (both Node.js and Bun):
  - Atomic hit counting, violation tracking, ban triggering
  - Already-banned detection, key independence, resetAt correctness
  - Legacy method round-trips, reset clearing all keys
  - Concurrent atomicity: parallel hits → sequential counts

## [1.1.2] - 2026-02-17

### Internal

- **Zero-allocation hot path** — reuse a single result object in memory store instead of creating a new one per hit
- **Sweep timer** — replace per-key setTimeout with a single setInterval (10s) for cleanup
  - Eliminates thousands of timer handles under high concurrency
  - Leaner entry objects (no more timeoutId per entry)
  - Inline expiry check handles entries that expire between sweeps
- Reduced GC pressure under sustained load
- Zero breaking changes — all existing code works identically

### Tests

- Added zero-allocation result reuse tests (both packages)
- Added sweep timer and inline expiry tests
- Added 100K key memory-bounded test

## [1.1.1] - 2026-02-16

### Performance

- **Sync fast path** for memory and SQLite stores — eliminates async/await overhead when store is synchronous
  - Node.js memory single-IP: 3.14M → 4.79M ops/sec (+52.5%)
  - Node.js memory 10K IPs: 2.45M → 3.26M ops/sec (+33.1%)
  - Node.js SQLite single-IP: 472K → 499K ops/sec (+5.7%)
  - Bun memory single-IP: 7.21M → 7.29M ops/sec (+1.1%)
- hitlimit now beats rate-limiter-flexible on ALL memory scenarios:
  - Single-IP: 4.79M vs 3.30M (1.45x faster)
  - 10K IPs: 3.26M vs 1.64M (2x faster)

### Added

- `isSync` optional property on `HitLimitStore` interface — stores can declare synchronous operation
- Sync fast path in all framework adapters: Express, Fastify, Hono, NestJS, Node.js HTTP, Bun.serve, Elysia
- New integration tests for sync fast path (Node.js + Bun)

### Internal

- Three-tier middleware architecture: sync fast path → async fast path → full checkLimit path
- Memory and SQLite stores marked with `isSync = true`
- Redis store remains async (no change)
- Zero breaking changes — all existing code works identically

## [1.1.0] - 2026-02-13

### Added

- Memory store as default (previously SQLite for Bun)
- Hono adapter for both Node.js and Bun packages

### Performance

- 15.7x faster default store (memory vs SQLite) for hitlimit-bun

## [1.0.6] - 2026-02-06

### Added

- Ban system — automatically ban repeat offenders after threshold violations
- Group rate limits — namespace each client's counter by groupId (to share one quota across a group, also use a key that is the same for every member)

## [1.0.0] - 2026-01-29

### Added

- Initial release
- Express, Fastify, NestJS, Node.js HTTP, Bun.serve, Elysia adapters
- Memory, SQLite, Redis stores
- Tiered rate limits
- Custom key extraction
- Standard and legacy headers
- Skip function
- Custom response formatting
