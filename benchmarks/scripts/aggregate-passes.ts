/**
 * Combine several passes of the benchmark suite into one result set.
 *
 * Each pass lives in results/v<version>/runs/<n>/ (a copy of the flat result
 * files from one full run). For every benchmark present in ALL passes this
 * writes results/v<version>/<file>.json where each scenario (and each
 * concurrency level) is the pass with the median throughput, plus:
 *
 *   passOpsPerSec  the throughput of every pass
 *   spreadPct      the larger of the within-pass spread and the spread across passes
 *
 * and the file gets a top-level `passes` count. Benchmarks missing from any
 * pass are reported and left untouched.
 *
 * Suite files (algorithms, features, cluster, upstash) are combined the same way: their
 * scenario keys ("sliding-window/multi-ip-10k") are just more scenarios, and the
 * top-level `suite` / `variants` fields are kept from the last pass.
 *
 * Usage: [BENCH_VERSION=2.0.0] npx tsx scripts/aggregate-passes.ts
 */
import fs from 'node:fs'
import path from 'node:path'
import { resultsVersion } from '../lib/version.js'

const benchmarksDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')
// BENCH_VERSION=2.0.0 picks results/v2.0.0/ (default: the VERSION file)
const version = resultsVersion()
const resultsDir = path.resolve(benchmarksDir, 'results', `v${version}`)
const runsDir = path.resolve(resultsDir, 'runs')

type Measure = { opsPerSec: number; spreadPct?: number; concurrent?: Record<string, Measure>; [k: string]: any }

function combine(passes: Measure[]): Measure {
  const ops = passes.map((p) => p.opsPerSec)
  const order = ops.map((v, i) => [v, i] as const).sort((a, b) => a[0] - b[0])
  // Middle pass (lower middle for an even count), so every figure in the
  // result (latency, batch size) comes from one real measurement.
  const pick = passes[order[Math.floor((order.length - 1) / 2)][1]]
  const acrossPct = Math.round(((Math.max(...ops) - Math.min(...ops)) / pick.opsPerSec) * 1000) / 10
  const withinPct = Math.max(...passes.map((p) => p.spreadPct ?? 0))
  const out: Measure = { ...pick, passOpsPerSec: ops, spreadPct: Math.max(acrossPct, withinPct) }
  if (pick.concurrent) {
    out.concurrent = {}
    for (const level of Object.keys(pick.concurrent)) {
      const levels = passes.map((p) => p.concurrent?.[level])
      if (levels.every(Boolean)) out.concurrent[level] = combine(levels as Measure[])
    }
  }
  return out
}

const passDirs = fs.existsSync(runsDir)
  ? fs.readdirSync(runsDir).filter((d) => fs.statSync(path.join(runsDir, d)).isDirectory()).sort()
  : []
if (passDirs.length < 2) {
  console.error(`Need at least 2 passes in ${runsDir}, found ${passDirs.length}`)
  process.exit(1)
}

const files = new Set<string>()
for (const d of passDirs) for (const f of fs.readdirSync(path.join(runsDir, d))) if (f.endsWith('.json')) files.add(f)

let written = 0
const incomplete: string[] = []
for (const file of [...files].sort()) {
  const present = passDirs.filter((d) => fs.existsSync(path.join(runsDir, d, file)))
  if (present.length !== passDirs.length) {
    incomplete.push(`${file} (${present.length}/${passDirs.length})`)
    continue
  }
  const passes = present.map((d) => JSON.parse(fs.readFileSync(path.join(runsDir, d, file), 'utf-8')))
  if (passes.some((p) => p.config?.smoke || p.versions?.source === 'src')) {
    incomplete.push(`${file} (a pass is a BENCH_SMOKE / BENCH_FROM_SRC run)`)
    continue
  }
  const last = passes[passes.length - 1]
  const scenarios: Record<string, Measure> = {}
  for (const name of Object.keys(last.scenarios)) {
    const each = passes.map((p) => p.scenarios[name])
    if (each.every(Boolean)) scenarios[name] = combine(each)
  }
  const out = { ...last, passes: passes.length, scenarios }
  fs.writeFileSync(path.join(resultsDir, file), JSON.stringify(out, null, 2) + '\n')
  written++
}

console.log(`Combined ${passDirs.length} passes (${passDirs.join(', ')}): ${written} files written`)
if (incomplete.length) console.log(`Left untouched (not in every pass, or a smoke run):\n  ${incomplete.join('\n  ')}`)
