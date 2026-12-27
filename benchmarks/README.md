# hitlimit Benchmarks

Performance benchmarks for hitlimit on the frameworks and stores listed below, on Node.js and Bun, run head to head against each framework's usual rate limiter.

## Latest Results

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

<!-- BENCH:NOTE -->
> **About these numbers.** Measured on 2026-12-20 on one machine (4-core Intel Xeon Processor, Linux x64, 16 GB RAM, Node.js v22.23.5, Bun 1.4.4, median of 2 passes), with hitlimit 2.0.0. We work hard to keep the benchmarks fair and accurate, but results vary with hardware, runtime versions and workload, so treat them as a guide and trust your own numbers: `pnpm install && pnpm benchmark:cli quick` runs the memory and SQLite suite on your machine. Method, every result and the source: [benchmarks page](https://hitlimit.jointops.dev/docs/benchmarks) · [benchmarks/](https://github.com/JointOps/hitlimit-monorepo/tree/main/benchmarks).
<!-- /BENCH:NOTE -->

Every result, including per-scenario numbers and spreads, is on the [benchmarks page](https://hitlimit.jointops.dev/docs/benchmarks) and in [`results/`](./results). Run them yourself with `pnpm benchmark:cli quick` from the monorepo root (memory + SQLite, no Docker) or `pnpm benchmark:cli all` (every store, needs Docker).

## What Are These Benchmarks?

These benchmarks measure how fast rate limiting libraries process requests. Instead of sending real HTTP traffic over a network, we call the rate limiter in-process — the store directly, the middleware or guard with mock request objects, or the framework's own in-process entry point (`app.inject()`, `app.request()`, `app.handle()`) — thousands of times per second, and measure how long each call takes.

Think of it like timing how fast a bouncer checks IDs at a club door. We're not measuring how long it takes someone to walk to the club (network latency) — we're measuring how fast the bouncer can look at an ID and say "you're in" or "you're out." That's what a rate limiter does: it checks if a request should be allowed or blocked.

### Why Not Use Real HTTP Requests?

Real HTTP benchmarks (like wrk, autocannon, or k6) measure the entire stack: TCP handshake, TLS negotiation, HTTP parsing, routing, middleware chain, response serialization, and network round-trip. The rate limiter is just one tiny piece of that pipeline. If the total request takes 5ms and the rate limiter takes 0.0002ms, you can't meaningfully measure the rate limiter's performance through HTTP.

By calling the rate limiter directly, we isolate its performance. This is how all serious library benchmarks work (V8 benchmarks don't measure Chrome's rendering pipeline).

### What Does Each Benchmark Test?

Each benchmark file tests ONE specific combination:
- **One library** (hitlimit, express-rate-limit, rate-limiter-flexible, etc.)
- **One store** (memory, SQLite, Redis, Valkey, DragonflyDB, KiviDB, Postgres, MongoDB, MySQL)
- **One framework** (Express, Fastify, Hono, NestJS, Bun.serve, Elysia)
- **One runtime** (Node.js or Bun)

For example, `node/fastify/hitlimit/redis.ts` tests hitlimit's Fastify plugin using a Redis store on Node.js.

Each benchmark runs 3 scenarios with different numbers of unique IP addresses, memory-store benchmarks add a fourth where every request is blocked, and network stores are also measured with many calls in flight (all explained below).

## Understanding the Results

### Key Metrics

Every result file contains these numbers. Here's what each one means:

#### `opsPerSec` — Operations Per Second (Throughput)

How many rate limit checks the library can perform in one second. Higher is better.

**Real-world meaning:** If your API gets 10,000 requests per second, and your rate limiter can do 4,000,000 ops/sec, the rate limiter uses about 0.25% of your server's capacity. If it can only do 50,000 ops/sec, the rate limiter itself becomes a bottleneck using 20% of your capacity.

<!-- BENCH:EXAMPLES -->
**Example values** (hitlimit, store only, 10K IPs, 2026-12-20 run):
- `~13M ops/sec` (Memory, in-process, no I/O)
- `489K ops/sec` (SQLite, local file)
- `11.5K ops/sec` (Redis, one call at a time, a network round-trip each)
- `214K ops/sec` (Redis, 64 calls in flight)
<!-- /BENCH:EXAMPLES -->

#### `avgNs` — Average Latency (Nanoseconds)

The average time a single rate limit check takes, measured in nanoseconds. Lower is better.

**Scale reference:**
- 1 nanosecond (ns) = 0.000000001 seconds
- 1 microsecond (μs) = 1,000 ns
- 1 millisecond (ms) = 1,000,000 ns
- 1 second = 1,000,000,000 ns

**Real-world meaning:** If `avgNs` is 200, each rate limit check takes 0.0000002 seconds — essentially instant. For a network store it is dominated by the round-trip to the server, which is tens of microseconds even on the same machine (compare `p50Ns` in a memory result file with a Redis one).

**Note:** when `batchSize` is greater than 1 (fast, in-process stores), latency figures are per-batch means, not single-call latencies; see [How the Benchmarks Work](#how-the-benchmarks-work-under-the-hood).

#### `p50Ns` — 50th Percentile Latency (Median)

If you sort all measured latencies from fastest to slowest, the p50 is the one right in the middle. 50% of requests were faster than this, 50% were slower.

**Why it matters:** The average (`avgNs`) can be skewed by a few extremely slow requests. The median (p50) tells you what a "typical" request actually experiences. If your average is 500ns but your p50 is 200ns, most requests are fast but a few outliers are pulling the average up.

#### `p95Ns` — 95th Percentile Latency

95% of requests were faster than this value. Only 5% were slower.

**Real-world meaning:** This is what matters for user experience. If your p95 is 250ns, 95 out of 100 users experience latency of 250ns or less. The remaining 5 might see something worse, but the vast majority are fine.

**Example:** A web app with 1,000 concurrent users — at p95 = 250ns, 950 users see ≤250ns latency. Only 50 users see something higher.

#### `p99Ns` — 99th Percentile Latency

99% of requests were faster than this. Only 1% were slower. This is the "tail latency" — the worst-case experience for almost everyone.

**Why track p99?** At scale (millions of requests), even 1% being slow means thousands of users per second hitting that tail. p99 tells you how bad that tail is. If p99 is 10x worse than p50, you have a latency spike problem.

#### `minNs` and `maxNs` — Minimum and Maximum Latency

The absolute fastest and slowest individual request in the entire benchmark run.

`minNs` shows the best-case scenario (everything in cache, no GC, no contention).
`maxNs` shows the worst-case scenario (GC pause, cache miss, OS scheduler interruption).

The `maxNs` is often 10-100x worse than `p99Ns` because it captures one-off extreme events. Don't optimize for `maxNs` — it's noise.

#### `stdDev` — Standard Deviation

Measures how much the latencies vary from the average. Lower means more consistent performance.

**Real-world analogy:** Two restaurants both serve food in 10 minutes on average. Restaurant A always takes 9-11 minutes (low stdDev). Restaurant B takes 2 minutes sometimes and 18 minutes other times (high stdDev). Same average, very different experience. Low stdDev = predictable. High stdDev = unpredictable.

**What's "good"?** If `stdDev` is less than 50% of `avgNs`, performance is consistent. If it's larger than `avgNs`, there's high variance — investigate GC, cache eviction, or contention.

#### `marginOfError` — 95% Confidence Interval

A statistical measure of how much you can trust the average. Calculated as `1.96 × stdDev / sqrt(sampleSize)`.

**What it means:** The true average latency is `avgNs ± marginOfError` with 95% probability. If `avgNs = 207` and `marginOfError = 0.54`, the real average is somewhere between 206.46 and 207.54 — very precise. If `marginOfError` is large relative to `avgNs`, the benchmark needs more iterations.

**Rule of thumb:** If `marginOfError / avgNs < 0.01` (less than 1%), the measurement is solid.

#### `memoryMB` — Memory Usage (Megabytes)

How much heap memory the rate limiter uses during the benchmark, in megabytes. Measured as `heapUsed` after the benchmark minus `heapUsed` before.

**Real-world meaning:** A rate limiter that uses 2MB for 1,000 IPs is fine. One that uses 200MB for 1,000 IPs will eat into your server's available memory. Memory matters most when you're tracking millions of unique keys (high-traffic APIs, DDoS mitigation).

### Scenarios

Every benchmark runs 3 scenarios to test different access patterns:

| Scenario | Unique IPs | What It Tests |
|----------|-----------|---------------|
| `single-ip` | 1 | Best case. One key, always in cache. Tests the library's raw speed without any key lookup overhead. |
| `multi-ip-1k` | 1,000 | Typical API. Simulates a normal application with 1,000 different clients. Tests hash map performance and memory usage. |
| `multi-ip-10k` | 10,000 | High traffic. Simulates a busy API with 10,000 different clients. Tests how the library scales with many keys. |

**Why these specific numbers?** Single-IP is the best case (best cache locality). 1K IPs is a typical API. 10K IPs stresses the data structures harder; we have not measured beyond it.

Two more measurements are taken where they apply:

| Measurement | Where | What It Tests |
|-------------|-------|---------------|
| `blocked-1k` | Benchmarks that provide a `blocked` limiter (the memory-store benchmarks) | 1,000 IPs, every request over the limit. Each library is set to a limit of 1 and every key is pushed over it before timing (the runner checks that the call really is rejected), so this measures the rejection path: the 429 response, its body and `Retry-After`, or the thrown error. It matters most under abuse, when most requests are being rejected. |
| `concurrent` | Network stores (Redis, Valkey, DragonflyDB, KiviDB, Postgres, MongoDB, MySQL), async libraries | The same scenario with **16 and 64 calls in flight**. One call at a time, a network store measures the round-trip, so every library lands close together; a real server issues many calls at once, which is what this shows. Stored under `concurrent["16"]` and `concurrent["64"]`, each with its own `opsPerSec`, `runOpsPerSec`, `spreadPct` and per-call `latency`. |

## What We Benchmark

### Frameworks × Stores × Runtimes

Benchmarks exist for these frameworks against 9 of the 18 stores (memory, SQLite, Redis, Valkey, DragonflyDB, KiviDB, Postgres, MongoDB, MySQL). Koa, h3, Node.js `http` and the Web adapter are not benchmarked, and DragonflyDB was not measured again for 2.0.0:

| Runtime | Package | Frameworks |
|---------|---------|------------|
| Node.js | `@joint-ops/hitlimit` | Store only, Express, Fastify, Hono, NestJS |
| Bun | `@joint-ops/hitlimit-bun` | Store only, Bun.serve, Elysia, Hono |

"Store only" calls `store.hit()` directly with no framework around it.

### Competitors

Each framework also benchmarks its usual rate limiting competitor (see the `bench:*` scripts in `package.json`):

| Runtime | Framework | Competitor | Stores |
|---------|-----------|-----------|--------|
| Node.js | Store only | rate-limiter-flexible | Memory, Redis, Postgres, MongoDB, MySQL |
| Node.js | Express   | express-rate-limit | Memory |
| Node.js | Express   | rate-limiter-flexible | Memory, Redis, Postgres, MongoDB, MySQL |
| Node.js | Fastify   | @fastify/rate-limit | Memory, Redis |
| Node.js | Hono      | hono-rate-limiter | Memory, Redis |
| Node.js | NestJS    | @nestjs/throttler | Memory |
| Bun | Store only | rate-limiter-flexible | Memory, Redis, Postgres, MongoDB, MySQL |
| Bun | Elysia    | elysia-rate-limit | Memory |
| Bun | Hono      | hono-rate-limiter | Memory, Redis |

### 2.0 Suites: Algorithms, Options, Redis Cluster, Upstash

Version 2.0 added rate-limiting algorithms, request cost, several limits per route, a fallback store, request queueing, a Redis Cluster mode and an Upstash REST store. Each gets its own suite: one library on one store and entry point, measured in several **variants** (an algorithm, or one option switched on). The files live in `<runtime>/<suite>/<framework>/<library>/<store>.ts`, and the shared setup each side uses is spelled out in [`lib/algorithms.ts`](./lib/algorithms.ts), [`lib/features.ts`](./lib/features.ts) and [`lib/upstash.ts`](./lib/upstash.ts).

| Suite | Files | What is measured | Against |
|-------|-------|------------------|---------|
| `algorithms` | `node/algorithms/{store,express}/hitlimit/{memory,redis}.ts`, `bun/algorithms/{store,bun-serve}/hitlimit/{memory,redis}.ts` | hitlimit's `fixed-window`, `sliding-window` and `token-bucket`, store calls directly (`hit`, `hitSliding`, `hitBucket`) and through the Express middleware / Bun.serve wrapper | hitlimit only (see below) |
| `features` | `node/features/express/hitlimit/{memory,redis}.ts`, `bun/features/bun-serve/hitlimit/memory.ts` | The default configuration, then `cost: 5`, `cost: () => 5`, `limits` (two rules), `queue: true`, and on Redis `fallback: 'memory'` | hitlimit's own default |
| `cluster` | `{node,bun}/cluster/store/{hitlimit,rate-limiter-flexible}/redis-cluster.ts` | A 3-master Redis Cluster (127.0.0.1:7000-7002) through an ioredis `Cluster` client: hitlimit's three algorithms, rate-limiter-flexible's fixed window | rate-limiter-flexible, fixed window |
| `upstash` | `{node,bun}/upstash/store/{hitlimit,upstash-ratelimit}/upstash.ts` | hitlimit's `upstashStore` and `@upstash/ratelimit`, each in fixed window, sliding window and token bucket, over the Upstash REST API | @upstash/ratelimit, same algorithm |

How the comparisons are kept honest:

- **Algorithms are hitlimit only.** rate-limiter-flexible (checked in its installed source and README: "It uses a fixed window") and the framework limiters benchmarked here (express-rate-limit, @fastify/rate-limit, hono-rate-limiter, elysia-rate-limit, @nestjs/throttler) implement a fixed window only, so there is no like-for-like competitor for a sliding window or a token bucket on these stores. Their fixed window against hitlimit's is already in the main comparisons. The algorithm table shows what each hitlimit algorithm costs next to its fixed window, nothing more.
- **Options are hitlimit only** and show the price of a feature on the allowed path: every variant leaves far more room than the benchmark uses, so no request is blocked. A static `cost` stays on the fast path; a cost function, `limits` and `queue` take the full path, and that difference is what the numbers show.
- **Elysia, blocked requests: the answers differ.** Each library sends its default one: hitlimit a JSON `Response` with the limit and when to retry, elysia-rate-limit the text `rate-limit reached`. Recent Elysia versions copy a `Response` a plugin returns, so the JSON answer costs more to send.
- **Upstash: same work on both sides.** One call per request that decides allowed or blocked for one key, limit 1,000,000 per minute, and the decision read from the result (`count <= limit` / `.allowed` for hitlimit, `.success` for @upstash/ratelimit). Both sliding windows are the same weighted two-window estimate; both token buckets hold 1,000,000 tokens and refill 1,000,000 per minute. Each library runs with its defaults: @upstash/ratelimit as its README sets it up (ephemeral cache on, timeout 5 s, analytics off), and @upstash/redis **auto-pipelines by default**, so with many calls in flight it batches several commands into one HTTP request. hitlimit 2.0.0, which the published figures measure, sends one request per call: a real difference between the libraries, not a benchmark setting, that shows only in the concurrent columns. Since 2.1 hitlimit also puts calls made in the same turn into one request.
- **Upstash runs locally.** Both libraries talk to [serverless-redis-http](https://github.com/hiett/serverless-redis-http), an Upstash-compatible REST front for the `redis` container (docker compose service `upstash-http`, port 8079), which @upstash/ratelimit supports. A real Upstash database adds an HTTPS round-trip to a region, so real-world numbers are far lower for both; these show client-side cost and the REST round-trip on one machine. Because each call is an HTTP request, Upstash files use 10,000 calls per run instead of 50,000 (recorded in each file's `config.iterations`).
- **Memcached, DynamoDB and etcd (2.1): store level only,** against rate-limiter-flexible (`lib/kv.ts`). DynamoDB runs on AWS's local emulator, so its figures compare the two libraries and say nothing about the hosted service. DynamoDB and etcd use 5,000 calls per run instead of 50,000. On etcd, many calls at once on a single key are not measured: rate-limiter-flexible gives up after five lost races.
- **In the cloud.** The manual `Benchmarks` workflow on GitHub Actions runs each store in its own job. Compare libraries within a job only: two jobs may get different machines.
- **Redis Cluster: same client.** hitlimit's `redisStore({ cluster: { nodes } })` creates an ioredis `Cluster`; rate-limiter-flexible's `RateLimiterRedis` is given one (`storeClient: new Cluster(nodes)`). Only the fixed window is compared, since that is all rate-limiter-flexible implements.
- **Network suites run the 10,000-key scenario** (cluster also runs `single-ip`), one call at a time and with 16 and 64 in flight, to keep each file within minutes. Memory suites run every scenario, and `algorithms` adds `blocked-1k` for each algorithm (the rejection path: a 429 through the middleware, `allowed: false` from the store).

<!-- BENCH:ALGORITHMS -->
| Runtime | Entry point | Store | Fixed window | Sliding window | Token bucket |
|---------|-------------|-------|---|---|---|
| Node.js | Express | Memory | ~6M | 4.56M | 4.31M |
| Node.js | Express | Redis (64 in flight) | 210K | 89.7K | 85.4K |
| Node.js | Store only | Memory | ~12M | ~9M | ~9.7M |
| Node.js | Store only | Redis (64 in flight) | 218K | 91K | 86.9K |
| Bun | Bun.serve | Memory | 3.87M | 2.37M | ~2.3M |
| Bun | Bun.serve | Redis (64 in flight) | ~200K | 89K | 85.1K |
| Bun | Store only | Memory | ~12M | ~8.3M | ~8.7M |
| Bun | Store only | Redis (64 in flight) | 211K | 85.7K | 86.6K |

hitlimit only, 10,000 unique IPs, ops/sec. The other libraries benchmarked here implement a fixed window only; for sliding window and token bucket against another library, see the Upstash comparison. Figures marked ~ had a run-to-run spread of 15% or more.
<!-- /BENCH:ALGORITHMS -->

<!-- BENCH:FEATURES -->
| Runtime | Entry point | Store | Option | ops/sec | Against the default |
|---------|-------------|-------|--------|---------|---------------------|
| Node.js | Express | Memory | Default | ~5.4M | baseline |
| Node.js | Express | Memory | Static cost | ~5.7M | within noise of default |
| Node.js | Express | Memory | Cost function | ~1.1M | 80% slower than default |
| Node.js | Express | Memory | Two limits | ~320K | 94% slower than default |
| Node.js | Express | Memory | Queue | 978K | 82% slower than default |
| Node.js | Express | Redis (64 in flight) | Default | 199K | baseline |
| Node.js | Express | Redis (64 in flight) | Static cost | 180K | within noise of default |
| Node.js | Express | Redis (64 in flight) | Two limits | 51.3K | 74% slower than default |
| Node.js | Express | Redis (64 in flight) | Queue | 183K | within noise of default |
| Node.js | Express | Redis (64 in flight) | Fallback store | 198K | within noise of default |
| Bun | Bun.serve | Memory | Default | ~3.2M | baseline |
| Bun | Bun.serve | Memory | Static cost | 2.96M | within noise of default |
| Bun | Bun.serve | Memory | Cost function | 761K | 76% slower than default |
| Bun | Bun.serve | Memory | Two limits | 362K | 89% slower than default |
| Bun | Bun.serve | Memory | Queue | 809K | 75% slower than default |

hitlimit only, 10,000 unique IPs, every request allowed. Shows what an option costs, not a comparison with another library.
<!-- /BENCH:FEATURES -->

<!-- BENCH:UPSTASH -->
| Runtime | Algorithm | Mode | hitlimit | Competitor | Result |
|---------|-----------|------|----------|------------|--------|
| Node.js | Fixed window | 1 at a time | ~1.6K | @upstash/ratelimit: 1.5K | within noise |
| Node.js | Fixed window | 64 in flight | ~6.3K | @upstash/ratelimit: 7.3K | @upstash/ratelimit 1.1x |
| Node.js | Sliding window | 1 at a time | ~1.6K | @upstash/ratelimit: 1.3K | hitlimit 1.2x |
| Node.js | Sliding window | 64 in flight | 6.4K | @upstash/ratelimit: 6.2K | within noise |
| Node.js | Token bucket | 1 at a time | ~1.4K | @upstash/ratelimit: ~1.3K | within noise |
| Node.js | Token bucket | 64 in flight | 6.5K | @upstash/ratelimit: 5.8K | within noise |
| Bun | Fixed window | 1 at a time | 2.9K | @upstash/ratelimit: ~2.3K | hitlimit 1.2x |
| Bun | Fixed window | 64 in flight | ~11K | @upstash/ratelimit: 8.4K | hitlimit 1.3x |
| Bun | Sliding window | 1 at a time | ~2.7K | @upstash/ratelimit: ~1.9K | hitlimit 1.4x |
| Bun | Sliding window | 64 in flight | 9.4K | @upstash/ratelimit: 6.3K | hitlimit 1.5x |
| Bun | Token bucket | 1 at a time | ~2.4K | @upstash/ratelimit: ~1.9K | hitlimit 1.3x |
| Bun | Token bucket | 64 in flight | 9.3K | @upstash/ratelimit: 5.9K | hitlimit 1.6x |

Store level, 10,000 unique IPs, ops/sec, against a local Upstash-compatible REST front. @upstash/redis auto-pipelines by default, so with many calls in flight it batches commands into fewer HTTP requests; hitlimit does the same since 2.1 (2.0.0 sends one request per call).
<!-- /BENCH:UPSTASH -->

<!-- BENCH:CLUSTER -->
| Runtime | Algorithm | Mode | hitlimit | Competitor | Result |
|---------|-----------|------|----------|------------|--------|
| Node.js | Fixed window | 1 at a time | 9.2K | rate-limiter-flexible: 9.7K | within noise (rate-limiter-flexible slightly higher) |
| Node.js | Fixed window | 64 in flight | 74.1K | rate-limiter-flexible: 71.8K | within noise |
| Bun | Fixed window | 1 at a time | 10.3K | rate-limiter-flexible: 9.9K | within noise |
| Bun | Fixed window | 64 in flight | ~91K | rate-limiter-flexible: 86K | within noise |

Store level, 10,000 unique IPs, ops/sec, 3-master Redis Cluster on the same machine, both through an ioredis Cluster client.
<!-- /BENCH:CLUSTER -->

## How to Run

### The Quick Way: the CLI

```bash
cd benchmarks
pnpm cli                 # interactive menu
pnpm cli doctor          # checks Node, Bun, Docker, the build and which stores are reachable
pnpm cli passes 3        # measures every file 3 times; resumable, shows progress and time left
pnpm cli results         # hitlimit next to each competitor, from the results on disk
```

`passes` and `results` take filters, so you can re-measure only what changed:

```bash
pnpm cli passes 3 --store redis,valkey --lib hitlimit --fresh   # re-measure hitlimit on Redis and Valkey
pnpm cli passes 1 --framework hono --runtime node --dry-run     # list what would run
pnpm cli results --store redis
```

`--fresh` deletes the selected results first (it asks, unless `--yes`). `passes` uses the stores that are already running and never stops them; a store that is down is skipped and tried again next time. `pnpm cli help` lists everything. The sections below describe what the CLI runs underneath.

### Prerequisites

- Node.js v20+ (for Node.js benchmarks)
- Bun v1.3+ (for Bun benchmarks)
- pnpm (package manager)
- Docker (optional, for the network-store benchmarks)

### Build First

Benchmarks import from `packages/hitlimit/dist/` and `packages/hitlimit-bun/dist/`, so you must build before running:

```bash
# From monorepo root
pnpm build:node   # @joint-ops/hitlimit-types + @joint-ops/hitlimit
pnpm build:bun    # @joint-ops/hitlimit-bun (outside the pnpm workspace, so `pnpm build` skips it)
```

### Run Everything

The CLI builds the packages, starts and stops each store's container, and runs every framework and competitor:

```bash
# From monorepo root
pnpm benchmark:cli quick          # Memory + SQLite only, no Docker
pnpm benchmark:cli all            # Every store (needs Docker)
pnpm benchmark:cli store redis    # One store, all frameworks
```

Or with the package scripts:

```bash
cd benchmarks
pnpm bench:all          # All benchmarks (Node.js + Bun)
```

### Several Passes (How the Published Numbers Are Made)

One run of the suite on a shared or busy machine can be off by more than the gap between two libraries, so the published numbers combine several **passes** (full runs). `scripts/run-passes.sh` runs every benchmark file once per pass, one at a time, and keeps each pass's copy under `results/v<version>/runs/<pass>/`:

```bash
# From monorepo root: build, start every store, then 3 passes
pnpm build:node && pnpm build:bun             # hitlimit-bun is outside the pnpm workspace
docker compose --profile all --profile cluster up -d --wait
cd benchmarks
BENCH_VERSION=2.0.0 BENCH_DRY_RUN=1 scripts/run-passes.sh 3   # list what would run
BENCH_VERSION=2.0.0 scripts/run-passes.sh 3                   # log: results/v2.0.0/runs/run-passes.log

# Combine the passes, then regenerate docs/src/data/benchmarks.json and the README blocks
BENCH_VERSION=2.0.0 pnpm bench:aggregate
BENCH_VERSION=2.0.0 pnpm bench:update-docs
```

- **Resumable.** A file whose copy is already in `runs/<pass>/` is skipped, so if the run is interrupted, run the same command again. Only one instance runs at a time (a lock in `runs/`; a second one waits, including for a benchmark a killed instance left running).
- **Clean between files.** Every store is flushed before each file (Redis/Valkey/Dragonfly `FLUSHDB`, the cluster nodes `FLUSHALL`, the Postgres schema and MongoDB/MySQL databases dropped and recreated). Don't point it at databases you use for anything else.
- **Refuses a stale build.** It stops if `packages/*/src` is newer than `dist/` (override with `BENCH_ALLOW_STALE_DIST=1`).
- **A file whose store is down** prints "not available", writes nothing, and is tried again next time; the end of the log lists every file still missing from a pass. `BENCH_STORES="memory redis"` limits a run to some stores.
- `aggregate-passes.ts` writes each file with the median pass per scenario, `passOpsPerSec` (every pass) and a `spreadPct` that is the larger of the within-pass and across-pass spread. Files missing from any pass are left out and listed.

### Smoke-Testing a Benchmark File

```bash
# Run against packages/*/src (no build needed), with a few thousand calls and two runs
BENCH_SMOKE=1 BENCH_FROM_SRC=1 BENCH_VERSION=0.0.0-smoke npx tsx node/algorithms/store/hitlimit/memory.ts
```

Only the 2.0 suite files can load the source (`BENCH_FROM_SRC=1`, see [`lib/pkg.ts`](./lib/pkg.ts)); the core files always import `dist/`. Files written in either mode are marked (`config.smoke`, `versions.source: "src"`) and are never aggregated or published.

### Run by Runtime

```bash
pnpm bench:node          # All Node.js benchmarks
pnpm bench:bun           # All Bun benchmarks
```

### Run by Framework

```bash
pnpm bench:node:express   # All Express benchmarks (hitlimit + competitors, all stores)
pnpm bench:node:fastify   # All Fastify benchmarks
pnpm bench:node:hono      # All Hono benchmarks
pnpm bench:node:nestjs    # All NestJS benchmarks
pnpm bench:node:store     # Raw store.hit() benchmarks (no framework overhead)

pnpm bench:bun:bun-serve  # All Bun.serve benchmarks
pnpm bench:bun:elysia     # All Elysia benchmarks
pnpm bench:bun:hono       # All Bun Hono benchmarks
pnpm bench:bun:store      # Raw store benchmarks on Bun
```

### Run by Store

```bash
pnpm bench:node:store:memory    # Memory store only (Node.js)
pnpm bench:node:express:memory  # Express + memory store only
pnpm bench:node:express:redis   # Express + Redis store only
pnpm bench:bun:store:memory     # Memory store only (Bun)
```

### Run a Single Benchmark

```bash
# Node.js (requires --expose-gc for accurate memory measurement)
node --expose-gc ./node_modules/.bin/tsx node/express/hitlimit/memory.ts

# Bun (GC exposed by default)
bun bun/elysia/hitlimit/memory.ts
```

### Network Store Benchmarks

The Redis, Valkey, DragonflyDB, KiviDB, Postgres, MongoDB, and MySQL benchmarks need running servers. `pnpm benchmark:cli all` starts and stops them for you; to manage them yourself, use Docker Compose from the monorepo root (each store has a profile of the same name in `docker-compose.yml`):

```bash
# Start all services (profile all covers redis, valkey, dragonfly, kividb, postgres,
# mongodb, mysql, memcached, dynamodb, etcd and the Upstash REST front; the Redis Cluster has its own profile)
docker compose --profile all --profile cluster up -d --wait

# Or start individual services
docker compose --profile mongodb up -d
docker compose --profile mysql up -d
```

Or start them manually:

```bash
# Redis
docker run -d --name bench-redis -p 6379:6379 redis:7-alpine

# Postgres
docker run -d --name bench-postgres -p 5433:5432 \
  -e POSTGRES_USER=hitlimit \
  -e POSTGRES_PASSWORD=hitlimit \
  -e POSTGRES_DB=hitlimit_test \
  postgres:16-alpine

# MongoDB
docker run -d --name bench-mongodb -p 27017:27017 mongo:7

# MySQL
docker run -d --name bench-mysql -p 3306:3306 \
  -e MYSQL_ROOT_PASSWORD=hitlimit \
  -e MYSQL_DATABASE=hitlimit_test \
  mysql:8
```

If a service isn't available, those benchmarks skip automatically with a "not available" message.

## Results

### Where Results Live

Results are saved to `results/v{VERSION}/` where `{VERSION}` comes from the `VERSION` file at the monorepo root, or from `BENCH_VERSION` when it is set (`BENCH_VERSION=2.0.0` files a run under `results/v2.0.0/` before the version is bumped, and records the hitlimit packages as that version). The runner, `cli.ts`, `run-passes.sh`, `aggregate-passes.ts` and `generate-benchmark-data.ts` all honour it. Older version folders were measured with earlier methods and on other machines; compare numbers only within one folder.

```
results/
└── v{VERSION}/
    ├── node-express-hitlimit-memory.json
    ├── node-express-hitlimit-redis.json
    ├── node-express-express-rate-limit-memory.json
    ├── node-fastify-hitlimit-memory.json
    ├── bun-elysia-hitlimit-memory.json
    └── ...
```

After a run, `pnpm bench:update-docs` (in `benchmarks/`) regenerates `docs/src/data/benchmarks.json` and the `<!-- BENCH:... -->` blocks in the READMEs from the newest folder (or the `BENCH_VERSION` one). Suite results go to the `suites` key of that JSON only; the core sections are built from the core files alone. `--out=<file>` writes the JSON elsewhere and leaves the docs and READMEs alone, to preview a run. Combinations without a result file are left out or marked "not measured", never filled in.

### File Naming

`{runtime}-{framework}-{library}-{store}.json`, and for the 2.0 suites `{runtime}-{suite}-{framework}-{library}-{store}.json` (the file's path with `/` turned into `-`). A suite file has a top-level `suite` and `variants` (`id`, `label`, and `setup`, a one-line description of what that variant configures), and its scenarios are keyed `{variant}/{scenario}`, e.g. `sliding-window/multi-ip-10k`.

Examples:
- `node-express-hitlimit-memory.json` — hitlimit on Express with memory store on Node.js
- `bun-elysia-hitlimit-redis.json` — hitlimit on Elysia with Redis store on Bun
- `node-store-rate-limiter-flexible-memory.json` — rate-limiter-flexible raw store on Node.js
- `node-algorithms-express-hitlimit-redis.json` — hitlimit's three algorithms through Express on Redis
- `bun-upstash-store-upstash-ratelimit-upstash.json` — @upstash/ratelimit over the Upstash REST API on Bun

### Finding Results

```bash
# All Redis benchmarks
ls results/v2.0.0/*redis*

# All Express benchmarks
ls results/v2.0.0/node-express-*

# All hitlimit benchmarks
ls results/v2.0.0/*hitlimit*

# Compare hitlimit vs express-rate-limit on Express
cat results/v2.0.0/node-express-hitlimit-memory.json
cat results/v2.0.0/node-express-express-rate-limit-memory.json
```

### Reading a Result File

Each JSON file is self-contained — everything you need to understand and reproduce the result. Trimmed excerpt of a network-store file (memory files have no `concurrent` block and add a `blocked-1k` scenario where the benchmark provides one):

```json
{
  "benchmark": { "framework": "store", "library": "hitlimit", "store": "redis", "runtime": "node" },
  "environment": {
    "runtimeVersion": "v22.23.5",
    "os": "Linux 6.18.44-fc-v3140",
    "arch": "x64",
    "cpu": "Intel(R) Xeon(R) Processor",
    "cpuCores": 4,
    "memoryGB": 16,
    "docker": false
  },
  "versions": { "hitlimit": "2.0.0", "ioredis": "5.9.2" },
  "config": {
    "warmupIterations": 5000,
    "iterations": 50000,
    "runs": 5,
    "targetBatchNs": 100000,
    "maxBatchSize": 1000,
    "concurrencyLevels": [16, 64]
  },
  "date": "2026-12-19T19:16:45.968Z",
  "scenarios": {
    "multi-ip-10k": {
      "description": "10,000 unique IPs, high traffic",
      "keys": 10000,
      "memoryMB": 4.4,
      "batchSize": 2,
      "runOpsPerSec": [11111, 11456, 11388, 10961, 10409],
      "opsPerSec": 11111,
      "spreadPct": 9.4,
      "latency": { "avgNs": 90482, "p50Ns": 84236, "p95Ns": 118762, "p99Ns": 183910, "minNs": 21530, "maxNs": 3373245 },
      "stdDev": 35470.44,
      "marginOfError": 196.64,
      "concurrent": {
        "64": {
          "runOpsPerSec": [133329, 133842, 131983, 139020, 139028],
          "opsPerSec": 133842,
          "spreadPct": 5.3,
          "latency": { "avgNs": 471759, "p50Ns": 438635, "p95Ns": 681865, "p99Ns": 1158392, "minNs": 150628, "maxNs": 6020997 }
        }
      }
    }
  }
}
```

| Field | Meaning |
|-------|---------|
| `opsPerSec` | Median of the per-run throughputs (the headline number) |
| `runOpsPerSec` | Throughput of each run |
| `spreadPct` | (fastest run − slowest run) / median, in percent. Treat a gap between two libraries smaller than this as noise |
| `batchSize` | Calls per timed batch (see below); 1 means latencies are true per-call figures |
| `latency` | `avgNs`, `p50Ns`, `p95Ns`, `p99Ns`, `minNs`, `maxNs`, per batch mean when `batchSize` > 1 |
| `concurrent` | Network stores only: the same scenario with 16 and 64 calls in flight, keyed by that number |
| `passes`, `passOpsPerSec` | Present when several passes of the whole suite were combined: the number of passes and each pass's median. `opsPerSec` is then the median across passes |

## Regression Checking

Compare the latest results against a previous version:

```bash
pnpm check-regression
```

Flags any benchmark that got >10% slower as a regression. Exits with code 1 if regressions found (useful in CI).

Manual comparison of two specific files:

```bash
tsx check-regression.ts results/v1.5.0/node-express-hitlimit-memory.json results/v2.0.0/node-express-hitlimit-memory.json
```

## How to Add a Competitor

1. Create a directory: `node/{framework}/{competitor-name}/`
2. Create a file per store: `memory.ts`, `redis.ts`, etc.
3. Follow the same pattern as existing files — import runner, set up library, call `run()`
4. Add the file to `package.json` scripts
5. Run it and verify JSON output appears in `results/`

## How the Benchmarks Work (Under the Hood)

1. **Pre-allocation:** All IP addresses, mock request objects, and response objects are created BEFORE timing starts. Nothing is allocated during the timed loop — this ensures we're measuring the rate limiter, not JavaScript's garbage collector.

2. **Warmup:** 5,000 iterations run before timing starts. This lets the JavaScript engine's JIT compiler optimize the hot path. Without warmup, the first few thousand iterations would be artificially slow.

3. **Measurement:** 5 runs of at least 50,000 calls each, one call at a time. Calls are timed in **batches**, not one at a time: the runner uses the warmup to estimate the cost of a call, then sizes each batch to last at least 100µs (capped at 1,000 calls). A memory-store hit takes tens of nanoseconds, which is about one tick of the system clock and about what reading the clock costs, so timing single calls measures the timer rather than the limiter.

   - `opsPerSec` is the **median of the 5 per-run throughputs**; `runOpsPerSec` lists all five and `spreadPct` is (fastest − slowest) / median. Treat a difference between two libraries that is smaller than their spread as noise.
   - `batchSize` is recorded per scenario. Latency figures (`avgNs`, `p50Ns`, `p99Ns`, …) are per-batch means when `batchSize` is greater than 1, and true per-call latencies when it is 1 (slow, network-backed stores).

4. **GC between runs:** Garbage collection is forced between runs so one run's leftover objects don't affect the next run's measurements.

5. **Cooldowns:** 200ms pause between runs, 500ms between benchmarks. Prevents CPU thermal throttling from compounding (laptop CPUs slow down when hot).

6. **Sync vs Async:** Memory and SQLite stores are synchronous — the benchmark uses a tight `for` loop with no `await`. Network stores are async — the benchmark uses `await` in the loop. This matters because `await` on a synchronous value still costs a trip through the microtask queue.

7. **Concurrency (network stores):** after the one-at-a-time runs, each scenario is run again with 16 and then 64 workers sharing the same 50,000 calls, so that many calls are always in flight. Throughput is calls divided by wall time; latency is timed per call. Same 5 runs, median and spread.

8. **Blocked requests:** benchmarks that provide a second limiter with a limit of 1 also run `blocked-1k`: every key is taken over its limit first, the runner checks that a call is reported as rejected, then the rejection path is timed like any other scenario.

9. **Passes:** a pass is one run of the whole suite. When several passes are combined, each file keeps the same shape, with `opsPerSec` the median across passes and `passes` / `passOpsPerSec` added.

### Keeping Comparisons Like-for-Like

Two benchmarks that are compared with each other must do the same work around the limiter:

- **Same key source.** If the competitor reads the client key from a header, hitlimit is configured to read the same header, and vice versa. On Elysia and Hono both libraries are given the same `x-forwarded-for` key function: since 2.0 hitlimit's Hono adapter no longer trusts `X-Forwarded-For` by default (and `app.request()` has no connection address), so without it every Hono scenario would count one key. Results before 2.0 used hitlimit's default key there.
- **Same header setting.** Rate limit headers are switched **off on both sides** everywhere, using each library's own option (`headers`, `standardHeaders`, `setHeaders`, `addHeaders`). Headers are on by default in most of these libraries, so real-world throughput is lower than these numbers for all of them.
- **Same entry point.** Fastify, Hono and Elysia benchmarks register the real plugin on a real app instance and drive it with `app.inject()` / `app.request()` / `app.handle()` for both libraries. Express and NestJS benchmarks call the middleware or guard directly with mock request/response objects, again for both libraries.

Note that the framework's own request handling is included wherever a real app instance is used, and it can be much larger than the limiter's cost. On Fastify, `app.inject()` costs far more than either limiter with a memory store, so the two libraries come out within noise of each other there.

### Why Some Libraries Are Faster (Sync vs Async)

You'll notice that hitlimit with an in-process store is usually well ahead of competitors on the same store (Fastify is the exception, where the framework's own request handling dominates and the two land within noise). A big reason for this is **synchronous vs asynchronous execution**.

When a rate limiter checks a request, it does something like: look up the IP in a store, increment a counter, and return "allowed" or "blocked." If the store is in-memory (a JavaScript Map), this entire operation takes nanoseconds and never needs to wait for anything — it's synchronous.

Some libraries (like `@nestjs/throttler` and `express-rate-limit`) wrap this result in a `Promise` even when the underlying store is synchronous. That means every single check goes through JavaScript's **microtask queue** — an internal scheduling step that costs a little on every call. When a check itself takes tens of nanoseconds, that cost is a large share of it.

hitlimit detects whether the store is synchronous and skips the Promise entirely. The result comes back as a plain value — no microtask queue, no scheduling overhead, just the answer.

**How the benchmarks handle this fairly:**

Each benchmark file has an `isSync` flag that tells the runner how to call the function:

- `isSync: true` → tight `for` loop, no `await` (used when the library returns a plain value)
- `isSync: false` → `for` loop with `await` (used when the library returns a Promise)

This flag is set based on what the library **actually returns in production**, not what we want it to return. If a library wraps its result in a Promise, the benchmark respects that and uses `await`. If a library returns a plain value, the benchmark respects that too.

We don't force `await` on synchronous libraries (that would add fake overhead) and we don't skip `await` on asynchronous libraries (that would measure nothing). Each library is benchmarked the way it actually behaves in your app.

**Quick reference — what's sync and what's async:**

| Store | hitlimit | express-rate-limit | @nestjs/throttler | rate-limiter-flexible | @fastify/rate-limit |
|-------|----------|-------------------|-------------------|----------------------|-------------------|
| Memory | Sync | Async (Promise) | Async (Promise) | Async (Promise) | Async (callback) |
| SQLite | Sync | — | — | — | — |
| Redis | Async | — | — | Async | Async |
| Postgres | Async | — | — | Async | — |
| MongoDB | Async | — | — | Async | — |
| MySQL | Async | — | — | Async | — |

Of the libraries in this table, only hitlimit stays synchronous for synchronous stores. This is an architectural choice, not a benchmark trick.
