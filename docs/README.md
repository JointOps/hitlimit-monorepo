# hitlimit Documentation Website

The official documentation site for hitlimit, built with [Astro](https://astro.build).

## Development

```bash
# Install dependencies
pnpm install

# Start dev server
pnpm dev

# Build for production
pnpm build

# Preview production build
pnpm preview
```

## Structure

```
docs/
├── integrations/        # Build step that writes a .md copy of every docs page
├── public/              # Static assets (favicon, llms.txt, llms-full.txt, etc.)
├── src/
│   ├── components/      # Astro components
│   ├── data/
│   │   ├── benchmarks.json   # Single source of truth for ALL benchmark numbers
│   │   └── benchmarks.ts     # Formatting helpers (formatOps, formatLatency, etc.)
│   ├── layouts/         # Page layouts
│   ├── pages/           # File-based routing
│   │   ├── docs/        # Documentation pages
│   │   └── index.astro
│   └── styles/          # Global styles
├── astro.config.mjs
└── package.json
```

## Benchmark Data System

All benchmark numbers across the docs site come from a **single generated JSON file**. No page hard-codes a benchmark number: every ops/sec figure, ratio, environment string and date is read from this file at build time, and every place that shows a figure also shows the caveat (`<BenchmarkNote />`).

### How it works

```
benchmarks/results/v{latest}/*.json              ← raw benchmark outputs (one per runtime/framework/library/store)
        ↓
benchmarks/scripts/generate-benchmark-data.ts    ← generator (also measures dist/ sizes)
        ↓
docs/src/data/benchmarks.json                    ← single source of truth (never edit by hand)
        ↓
docs/src/data/benchmarks.ts                      ← types, lookups and formatting helpers
        ↓
docs/src/**/*.astro                              ← pages and components
```

### The data file: `src/data/benchmarks.json`

| Key | Contents |
|-----|----------|
| `version`, `hitlimitVersion`, `date`, `dateRange` | Results folder, package versions measured, date of the newest result file |
| `passes`, `runsPerPass`, `iterationsPerRun`, `concurrencyLevels` | How the numbers were taken (`passes` is 1 unless several passes of the suite were combined) |
| `environment` | CPU, cores, OS, arch, RAM, Node.js and Bun versions, plus a one-line `machine` string |
| `scenarios` | Labels for `singleIp`, `multi1k`, `multi10k`, `customKey10k`, `blocked1k` |
| `stores` | Every store with `status.node` / `status.bun` (`measured`, `partial`, `not-measured`) and a `statusNote` such as "Not measured yet" |
| `frameworks` | Frameworks measured per runtime and the libraries measured on each |
| `node`, `bun` | hitlimit store-only results keyed by store |
| `results` | Every result: `results[runtime][framework][library][store]` |
| `comparisons` | Every hitlimit vs competitor pairing: both numbers, spreads, `ratio` and a `verdict` (`ahead`, `tie` when the gap is within the run-to-run spread, `behind`), serial and per concurrency level |
| `bundleSize` | Raw and gzip size of `dist/index.js` and of all `dist/**/*.js`, per package (only when the packages were built) |
| `suites` | The extra suites: `algorithms`, `features`, `cluster`, `upstash` |
| `resultFiles` | How many result files were read |

Each scenario entry has `opsPerSec`, `spreadPct`, `latencyAvgNs`/`P50`/`P95`/`P99`, and optionally `batchSize`, `memoryMB`, `passOpsPerSec` and, for network stores, `concurrent["16"]` / `concurrent["64"]`. **Anything a run did not measure is absent**, so every lookup can be `undefined`; show "not measured" or leave the row out, never a fallback number.

### The helpers: `src/data/benchmarks.ts`

| Helper | What it does |
|--------|--------------|
| `storeResult(runtime, store, scenario?)` | hitlimit store-only result (default scenario `multi10k`) |
| `result(runtime, framework, library, store, scenario?)` | Any measured result |
| `comparison(...)`, `comparisonsFor(runtime, store?)`, `pairing(runtime, framework, store, competitor, scenario?, inFlight?)` | Head-to-head lookups |
| `formatOps(n)` | `5309373` → `"5.31M"` |
| `formatOpsMeasured(m)` | Same, but rounded with `~` when `spreadPct` ≥ 15: `"~5.3M"` |
| `vsText(p)` / `verdictText(p)` | `"~5.3M vs ~870K"` / `"hitlimit 6.1x"`, `"within noise"` |
| `notMeasuredText(store, runtime)` | `"Not measured yet"`, `"Not re-measured for v1.5.0"`, ... |
| `bundleText(runtime)` | `"dist/index.js 7.7 kB (1.5 kB gzipped)"` |
| `environmentText`, `methodText`, `RUN_COMMAND` | Strings for the caveat |

### Using benchmark data in Astro pages

```astro
---
import BenchmarkNote from '../../components/BenchmarkNote.astro';
import { pairing, vsText } from '../../data/benchmarks';
const express = pairing('node', 'express', 'memory', 'express-rate-limit');
---

{express && <p>{vsText(express)} ops/sec against express-rate-limit through Express.</p>}
<BenchmarkNote variant="compact" />
```

Use `<BenchmarkNote />` (full) next to tables and `<BenchmarkNote variant="compact" />` beside a single figure. For a store page's "Speed" line use `<StoreSpeed store="redis" />`.

### Updating benchmark numbers

```bash
cd benchmarks
pnpm bench:update-docs     # or: npx tsx scripts/generate-benchmark-data.ts
```

The generator reads `benchmarks/results/v{latest}/`, writes `docs/src/data/benchmarks.json`, measures `packages/*/dist` if built, writes the README charts to `assets/charts/`, and rewrites the `<!-- BENCH:NAME -->` blocks listed below. Re-running it is all that is needed after new results land.

### README benchmark markers

Files that can't import TypeScript use HTML comment markers; the generator replaces everything between `<!-- BENCH:NAME -->` and `<!-- /BENCH:NAME -->`:

- `README.md` — `ROOT_SUMMARY`, `CHART_NODE_FRAMEWORKS`, `CHART_BUN_FRAMEWORKS`, `BUN_SOLO_NOTE`, `CHART_NODE_NETWORK`, `COMPARISONS`, `NOTE`
- `packages/hitlimit/README.md` — `NODE_HERO`, `CHART_NODE_FRAMEWORKS`, `CHART_NODE_NETWORK`, `NODE_COMPETITOR_TABLE`, `NODE_STORE_TABLE`, `NOTE`
- `packages/hitlimit-bun/README.md` — `BUN_HERO`, `CHART_BUN_FRAMEWORKS`, `BUN_SOLO_NOTE`, `CHART_BUN_NETWORK`, `BUN_COMPETITOR_TABLE`, `BUN_STORE_TABLE`, `NOTE`
- `benchmarks/README.md` — `COMPARISONS`, `NOTE`, `EXAMPLES`, `ALGORITHMS`, `FEATURES`, `UPSTASH`, `CLUSTER`
- `docs/public/llms.txt` — `LLMS_FACTS`; `docs/public/llms-full.txt` — `LLMS_BENCHMARKS`

### Adding a new store to the docs

1. Add it to `STORES` in the generator (label and whether it is a network store) and run the benchmarks for it
2. Re-run the generator; tables built from `bench.stores` pick it up automatically
3. Use `<StoreSpeed store="newstore" />` on its store page

## Features

- Custom dark theme with Linear/Raycast inspired design
- Full-text search with Command+K modal
- Responsive sidebar with collapsible sections
- Table of contents with scroll spy
- Syntax highlighted code blocks
- Package manager tabs (npm, pnpm, yarn, bun)
- Centralized benchmark data — single JSON file drives all numbers site-wide

## License

MIT
