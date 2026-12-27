# Contributing to hitlimit

Thank you for your interest in contributing to hitlimit! This guide will help you get started.

## Prerequisites

Before you begin, make sure you have the following installed:

| Tool | Minimum Version | Installation |
|------|-----------------|--------------|
| **Node.js** | 20+ (the test runner needs it; the package itself supports 18) | [nodejs.org](https://nodejs.org) or `nvm install 20` |
| **pnpm** | 9.0.0 | `npm install -g pnpm` or `corepack enable` |
| **Bun** | 1.0.0 | [bun.sh](https://bun.sh) or `curl -fsSL https://bun.sh/install \| bash` |

## Getting Started

### 1. Clone the repository

```bash
git clone https://github.com/JointOps/hitlimit-monorepo
cd hitlimit-monorepo
```

### 2. Run the setup script

```bash
npx tsx scripts/setup.ts
```

The setup script will:
- Verify all prerequisites are installed
- Provide helpful error messages if anything is missing
- Install Node.js dependencies (pnpm)
- Build the Node.js packages, then install Bun dependencies (bun) and build hitlimit-bun
- Run the Node and Bun test suites (failures are reported but do not abort setup)

### 3. Start developing!

You're all set. See the commands below for common development tasks.

## Project Structure

```
hitlimit-monorepo/
├── packages/
│   ├── types/           # @joint-ops/hitlimit-types - Shared TypeScript types
│   ├── hitlimit/        # hitlimit - Node.js rate limiter
│   └── hitlimit-bun/    # hitlimit-bun - Bun rate limiter
├── docs/                # Documentation site (Astro)
├── benchmarks/          # Performance benchmarks
└── scripts/             # Build, test, and release scripts
```

## Development Commands

### All Packages

```bash
pnpm test              # Run all tests
pnpm build             # Build every pnpm package (not hitlimit-bun: pnpm build:bun)
pnpm clean             # Clean all build artifacts and delete node_modules
pnpm typecheck         # Type-check the pnpm packages (not hitlimit-bun)
```

### Node.js Packages Only

```bash
pnpm test:node         # Test hitlimit (the types package has no tests)
pnpm build:node        # Build @joint-ops/hitlimit-types and hitlimit
```

### Bun Package Only

```bash
pnpm test:bun          # Test hitlimit-bun
pnpm build:bun         # Build hitlimit-bun
```

### Documentation

```bash
pnpm docs:dev          # Start docs dev server at localhost:4321
pnpm docs:build        # Build docs for production
pnpm docs:preview      # Preview production build
```

### Benchmarks

```bash
pnpm benchmark:cli quick                         # Memory + SQLite benchmarks (no Docker)
pnpm --filter hitlimit-benchmarks bench:all:memory  # Memory store only, all frameworks
pnpm benchmark:all                               # Run ALL benchmarks (requires Docker)
```

## Hybrid Package Manager Architecture

This monorepo uses a **hybrid architecture**:

- **Node.js packages** (`@joint-ops/hitlimit-types`, `hitlimit`, `docs`, `benchmarks`) use **pnpm**
- **Bun package** (`hitlimit-bun`) uses **bun** natively

This allows each runtime to use its optimal tooling:
- pnpm for Node.js workspaces and dependencies
- Bun for native bun:sqlite and Bun-specific optimizations

## Code Style

- Comments explain why, not what
- Performance first - every line matters
- Clean, small functions
- Full TypeScript strict mode
- ESM only (`import`/`export`)

## Making Changes

### 1. Create a branch

```bash
git checkout -b feature/my-feature
# or
git checkout -b fix/my-bugfix
```

### 2. Make your changes

- Follow the existing code style
- Add tests for new functionality
- Update documentation if needed

### 3. Run tests

```bash
pnpm test
```

### 4. Create a pull request

- Use a clear, descriptive title
- Reference any related issues
- Describe what changes you made and why

## Testing

We use **Vitest** for Node.js packages and **Bun's built-in test runner** for hitlimit-bun.

### Run all tests (Node.js + Bun)

```bash
pnpm test                # Runs ./scripts/test-all.sh
```

### Run tests by runtime

```bash
pnpm test:node           # Node.js only (hitlimit via Vitest)
pnpm test:bun            # Bun only (hitlimit-bun via bun test)
```

### Run a single test file

```bash
# Node.js (Vitest)
cd packages/hitlimit
pnpm vitest run test/stores/redis.test.ts

# Bun
cd packages/hitlimit-bun
bun test test/stores/memory.test.ts
```

### Test structure

```
packages/hitlimit/test/
├── core/           # limiter, config, headers, response, utils
├── stores/         # memory, sqlite, redis, valkey, dragonfly, kividb, postgres, mongodb, mysql, drizzle, prisma, upstash, cloudflare, dynamo, etcd, memcached, cluster, multi-region, redis-cluster
├── adapters/       # express, fastify, hono, node, nest, koa, h3, web, ws
├── integration/    # performance, tiered, concurrency, error-handling, store-errors
└── loggers/        # logger tests

packages/hitlimit-bun/test/
├── core/           # limiter, config, headers, response, utils
├── stores/         # memory, sqlite, redis, valkey, dragonfly, kividb, postgres, mongodb, mysql, drizzle, prisma, upstash, dynamo, etcd, memcached, cluster, multi-region, redis-cluster
├── adapters/       # bun-serve, elysia, hono, ws
├── integration/    # performance, tiered, concurrency, error-handling, store-errors
└── loggers/        # logger tests
```

### Notes on store tests

- **Memory and SQLite** tests need no services
- Store tests for **Postgres, MongoDB, MySQL, Redis, Valkey, DragonflyDB, KiviDB, Upstash, DynamoDB, etcd and Memcached** need a running service (`pnpm docker:up`). Without one they skip silently (each test returns early and passes)
- **CI** provides all of them, in the Node.js and the Bun jobs (see `.github/workflows/ci.yml`)
- **KiviDB** tests connect to `KIVIDB_URL` (default `redis://localhost:6383`, the `kividb` docker-compose service). The service uses the Lua-enabled image (`kividb/kividb:v1.3.0-lua`); the default KiviDB image has no Lua and rejects `EVAL`

## Benchmarks

Benchmarks live in the `benchmarks/` directory, organized by runtime and framework.

### Quick benchmarks (no Docker needed)

```bash
pnpm benchmark:cli quick                            # Memory + SQLite (no Docker)
pnpm --filter hitlimit-benchmarks bench:all:memory  # Memory store only
```

### Full benchmarks (requires Docker)

```bash
# Run all benchmarks (Docker services start/stop automatically per store)
pnpm benchmark:all                         # Full suite

# Interactive CLI with all options
pnpm benchmark:cli                         # Interactive menu
npx tsx benchmarks/cli.ts store redis      # Specific store only
npx tsx benchmarks/cli.ts quick            # Memory + SQLite (no Docker)
npx tsx benchmarks/cli.ts status           # View existing results
npx tsx benchmarks/cli.ts compare          # Regression check
```

### Updating docs after benchmarks

All benchmark numbers across the docs site and READMEs are driven by a single JSON file. After running benchmarks:

```bash
cd benchmarks
pnpm bench:update-docs     # Auto-generates docs/src/data/benchmarks.json + updates READMEs
cd ../docs
pnpm build                 # Verify the docs build with the new numbers
```

See [`docs/README.md`](docs/README.md#benchmark-data-system) for full details on how the benchmark data system works.

### Benchmark structure

```
benchmarks/
├── cli.ts                 # Interactive benchmark CLI
├── node/
│   ├── store/              # Raw store benchmarks (hitlimit vs rate-limiter-flexible)
│   ├── express/            # Express middleware (hitlimit vs express-rate-limit vs rate-limiter-flexible)
│   ├── fastify/            # Fastify plugin (hitlimit vs @fastify/rate-limit)
│   ├── hono/               # Hono middleware (hitlimit vs hono-rate-limiter)
│   ├── nestjs/             # NestJS guard (hitlimit vs @nestjs/throttler)
│   └── algorithms/, features/, cluster/, upstash/   # The 2.0 suites
├── bun/
│   ├── store/              # Raw store benchmarks
│   ├── bun-serve/          # Bun.serve benchmarks
│   ├── elysia/             # Elysia plugin (hitlimit vs elysia-rate-limit)
│   ├── hono/               # Hono on Bun (hitlimit vs hono-rate-limiter)
│   └── algorithms/, features/, cluster/, upstash/   # The 2.0 suites
├── lib/                    # Shared benchmark runner, scenarios, types
├── scripts/                # generate-benchmark-data.ts (docs data, README blocks, charts), multi-pass runner
└── results/                # Saved benchmark results
```

Each benchmark tests across stores: memory, sqlite, redis, valkey, dragonfly, kividb, postgres, mongodb, mysql.

## Releasing

Releases are handled by maintainers:

```bash
# 1. Update VERSION file (CI validates tag matches this)
echo "2.0.0" > VERSION

# 2. Bump all package versions
./scripts/bump-version.sh

# 3. Commit
git add VERSION packages/*/package.json
git commit -m "chore: bump version to 2.0.0"

# 4. Merge that to main, then on an up-to-date main:
./scripts/release.sh
```

`release.sh` does not publish. It runs the verification (versions, build, tests), asks for confirmation, then creates the `v<version>` tag and pushes it. The tag starts `.github/workflows/release.yml`, which:

- checks that the tag, the `VERSION` file and the three package versions agree
- runs the Node.js and Bun test suites against the same services as CI
- publishes `@joint-ops/hitlimit-types`, `@joint-ops/hitlimit` and `@joint-ops/hitlimit-bun` to npm (needs the `NPM_TOKEN` repository secret)
- creates the GitHub release

A version with a suffix, such as `2.1.0-rc.1`, is a prerelease. `release.sh` may tag it on its own branch, before the merge. It is published under npm's `next` tag (`npm i @joint-ops/hitlimit@next`), `latest` does not move, and the GitHub release is marked as a prerelease with the changelog section of the version it leads to (`2.1.0`).

If the workflow fails part-way, fix the cause and re-run the failed jobs: a package version that is already on npm is skipped. Nothing is unpublished, because npm never allows a version number to be reused.

## Getting Help

- **Questions**: Open a [Discussion](https://github.com/JointOps/hitlimit-monorepo/discussions)
- **Bugs**: Open an [Issue](https://github.com/JointOps/hitlimit-monorepo/issues)

## License

By contributing to hitlimit, you agree that your contributions will be licensed under its MIT license.
