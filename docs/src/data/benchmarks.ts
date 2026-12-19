/**
 * Benchmark data for the docs site.
 *
 * benchmarks.json is generated from benchmarks/results/v{latest}/ by
 * benchmarks/scripts/generate-benchmark-data.ts. Never edit numbers by hand:
 * re-run the generator. Anything a run did not measure is simply absent, so
 * every lookup here can return undefined and pages must handle that (show
 * "not measured" or leave the row out, never a fallback number).
 */
import data from './benchmarks.json'

export type Runtime = 'node' | 'bun'
export type ScenarioKey = 'singleIp' | 'multi1k' | 'multi10k' | 'blocked1k' | 'customKey10k'
export type Verdict = 'ahead' | 'tie' | 'behind'
export type StoreStatus = 'measured' | 'partial' | 'not-measured'

export interface Measure {
  opsPerSec: number
  /** (fastest run - slowest run) / median, percent */
  spreadPct: number | null
  latencyAvgNs: number
  latencyP50Ns: number
  latencyP95Ns: number
  latencyP99Ns: number
  passOpsPerSec?: number[]
}

export interface ScenarioData extends Measure {
  batchSize?: number
  memoryMB?: number
  concurrent?: Record<string, Measure>
}

export type ResultSet = Partial<Record<ScenarioKey, ScenarioData>>

export interface StoreInfo {
  key: string
  label: string
  network: boolean
  status: Record<Runtime, StoreStatus>
  statusNote: string | null
}

export interface FrameworkInfo {
  key: string
  label: string
  libraries: string[]
}

export interface Side {
  library: string
  opsPerSec: number
  spreadPct: number | null
}

export interface Pairing {
  hitlimit: Side
  competitor: Side
  ratio: number
  verdict: Verdict
}

export interface Comparison {
  runtime: Runtime
  framework: string
  frameworkLabel: string
  store: string
  storeLabel: string
  competitor: string
  serial: Partial<Record<ScenarioKey, Pairing>>
  concurrent: Record<string, Partial<Record<ScenarioKey, Pairing>>>
}

export interface FileSize {
  bytes: number
  gzipBytes: number
}

export interface BundleSize {
  package: string
  version: string
  indexJs: FileSize
  distJs: FileSize & { files: number }
}

export interface BenchData {
  version: string
  hitlimitVersion: Record<Runtime, string | null>
  date: string
  dateRange: { from: string; to: string }
  passes: number
  runsPerPass: number | null
  iterationsPerRun: number | null
  concurrencyLevels: number[]
  resultFiles: number
  environment: {
    cpu: string
    cpuCores: number | null
    arch: string
    os: string
    memoryGB: number | null
    nodeVersion: string | null
    bunVersion: string | null
    machine: string
  }
  scenarios: Record<ScenarioKey, { id: string; label: string; description: string; keys: number }>
  stores: StoreInfo[]
  frameworks: Record<Runtime, FrameworkInfo[]>
  node: Record<string, ResultSet>
  bun: Record<string, ResultSet>
  results: Record<Runtime, Record<string, Record<string, Record<string, ResultSet>>>>
  comparisons: Comparison[]
  bundleSize: Record<Runtime, BundleSize | null>
}

export const bench = data as unknown as BenchData

/** Command that runs the memory + SQLite suite locally (builds the packages first) */
export const RUN_COMMAND = 'pnpm install && pnpm benchmark:cli quick'
/** Full suite, network stores included (needs Docker) */
export const RUN_ALL_COMMAND = 'pnpm benchmark:cli all'
export const BENCH_SOURCE_URL = 'https://github.com/JointOps/hitlimit-monorepo/tree/main/benchmarks'
export const BENCH_PAGE = '/docs/benchmarks'

/** Runs further apart than this (percent) are shown rounded, with "~" */
export const NOISY_SPREAD_PCT = 15

/** Highest concurrency level measured for network stores (e.g. 64), or undefined */
export const topConcurrency: number | undefined = bench.concurrencyLevels[bench.concurrencyLevels.length - 1]

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

/** 12710415 → "12.7M", 5309373 → "5.31M", 872388 → "872K", 58137 → "58.1K" */
export function formatOps(n: number): string {
  if (n >= 1_000_000) {
    const m = n / 1_000_000
    return m >= 10 ? `${parseFloat(m.toFixed(1))}M` : `${parseFloat(m.toFixed(2))}M`
  }
  if (n >= 1_000) {
    const k = n / 1_000
    return k >= 100 ? `${Math.round(k)}K` : `${parseFloat(k.toFixed(1))}K`
  }
  return String(Math.round(n))
}

/** Whether the runs behind a figure were far apart */
export function isNoisy(m: { spreadPct: number | null } | undefined): boolean {
  return !!m && m.spreadPct !== null && m.spreadPct >= NOISY_SPREAD_PCT
}

/**
 * Format a measured figure. Figures whose runs were far apart are rounded to
 * two significant figures and marked "~": 12710415 at 16.6% spread → "~13M".
 */
export function formatOpsMeasured(m: { opsPerSec: number; spreadPct: number | null }): string {
  if (!isNoisy(m)) return formatOps(m.opsPerSec)
  const digits = Math.floor(Math.log10(m.opsPerSec)) + 1
  const factor = 10 ** Math.max(0, digits - 2)
  return `~${formatOps(Math.round(m.opsPerSec / factor) * factor)}`
}

/** 6.09 → "6.1x", 12.4 → "12x" */
export function formatRatio(r: number): string {
  return r >= 10 ? `${Math.round(r)}x` : `${r.toFixed(1)}x`
}

/** Nanoseconds → "85μs", "1.2ms", "80ns" */
export function formatLatency(ns: number): string {
  if (ns >= 1_000_000) return `${parseFloat((ns / 1_000_000).toFixed(1))}ms`
  if (ns >= 1_000) {
    const us = ns / 1_000
    return us >= 100 ? `${Math.round(us)}μs` : `${parseFloat(us.toFixed(1))}μs`
  }
  return `${Math.round(ns)}ns`
}

/** 7717 → "7.7 kB" */
export function formatBytes(n: number): string {
  return n >= 1000 ? `${parseFloat((n / 1000).toFixed(1))} kB` : `${n} B`
}

export function formatSpread(m: { spreadPct: number | null } | undefined): string {
  return m && m.spreadPct !== null ? `±${Math.round(m.spreadPct)}%` : ''
}

// ---------------------------------------------------------------------------
// Lookups (all may return undefined)
// ---------------------------------------------------------------------------

/** hitlimit, store.hit() called directly (no framework) */
export function storeResult(runtime: Runtime, store: string, scenario: ScenarioKey = 'multi10k'): ScenarioData | undefined {
  return bench[runtime]?.[store]?.[scenario]
}

/** Any library on any framework */
export function result(
  runtime: Runtime,
  framework: string,
  library: string,
  store: string,
  scenario: ScenarioKey = 'multi10k'
): ScenarioData | undefined {
  return bench.results[runtime]?.[framework]?.[library]?.[store]?.[scenario]
}

export function comparison(runtime: Runtime, framework: string, store: string, competitor?: string): Comparison | undefined {
  return bench.comparisons.find(
    (c) =>
      c.runtime === runtime &&
      c.framework === framework &&
      c.store === store &&
      (competitor === undefined || c.competitor === competitor)
  )
}

export function comparisonsFor(runtime: Runtime, store?: string): Comparison[] {
  return bench.comparisons.filter((c) => c.runtime === runtime && (store === undefined || c.store === store))
}

/** One head-to-head figure: serial unless `inFlight` is given */
export function pairing(
  runtime: Runtime,
  framework: string,
  store: string,
  competitor: string,
  scenario: ScenarioKey = 'multi10k',
  inFlight?: number
): Pairing | undefined {
  const c = comparison(runtime, framework, store, competitor)
  if (!c) return undefined
  return inFlight === undefined ? c.serial[scenario] : c.concurrent[String(inFlight)]?.[scenario]
}

/** "~5.3M vs ~870K" */
export function vsText(p: Pairing): string {
  return `${formatOpsMeasured(p.hitlimit)} vs ${formatOpsMeasured(p.competitor)}`
}

/** "hitlimit 6.1x", "within noise", "within noise (@fastify/rate-limit slightly higher)" or "@fastify/rate-limit 1.1x" */
export function verdictText(p: Pairing): string {
  if (p.verdict === 'tie') return p.ratio < 1 ? `within noise (${p.competitor.library} slightly higher)` : 'within noise'
  if (p.verdict === 'ahead') return `hitlimit ${formatRatio(p.ratio)}`
  return `${p.competitor.library} ${formatRatio(1 / p.ratio)}`
}

export function storeInfo(key: string): StoreInfo | undefined {
  return bench.stores.find((s) => s.key === key)
}

/** Text for a store with no result on a runtime, e.g. "Not measured yet" */
export function notMeasuredText(store: string, runtime: Runtime): string {
  const s = storeInfo(store)
  if (s && s.status[runtime] === 'not-measured' && s.statusNote && s.status.node === s.status.bun) return s.statusNote
  return 'Not measured in this run'
}

/** "dist/index.js 7.7 kB (1.5 kB gzipped)" or undefined if the package was not built when the data was generated */
export function bundleText(runtime: Runtime): string | undefined {
  const b = bench.bundleSize[runtime]
  if (!b) return undefined
  return `dist/index.js ${formatBytes(b.indexJs.bytes)} (${formatBytes(b.indexJs.gzipBytes)} gzipped)`
}

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

/** "Node.js v22.23.5, Bun 1.4.4" */
export const runtimeVersions = [
  bench.environment.nodeVersion && `Node.js ${bench.environment.nodeVersion}`,
  bench.environment.bunVersion && `Bun ${bench.environment.bunVersion}`,
]
  .filter(Boolean)
  .join(', ')

/** "4-core Intel Xeon Processor, Linux x64, 16 GB RAM; Node.js v22.23.5, Bun 1.4.4" */
export const environmentText = `${bench.environment.machine}${runtimeVersions ? `; ${runtimeVersions}` : ''}`

/** "median of 5 runs" or "median of 3 passes of 5 runs" */
export const methodText =
  bench.passes > 1
    ? `median of ${bench.passes} passes${bench.runsPerPass ? ` of ${bench.runsPerPass} runs` : ''}`
    : bench.runsPerPass
      ? `median of ${bench.runsPerPass} runs`
      : 'median of several runs'
