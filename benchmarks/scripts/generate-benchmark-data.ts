/**
 * Turns the raw result files in benchmarks/results/v{latest}/ into
 * docs/src/data/benchmarks.json (read by the docs site) and rewrites the
 * <!-- BENCH:NAME --> ... <!-- /BENCH:NAME --> blocks in the READMEs.
 *
 * Every number it writes comes from a result file or from measuring the built
 * packages. Nothing is carried over from an earlier run: a store, framework or
 * scenario without a result file is left out (or reported as "not measured"),
 * never filled in.
 *
 * Suite files (results with a top-level `suite`: algorithms, features, cluster, upstash)
 * never enter the core sections above; they go to the `suites` key only, so every
 * existing entry keeps its shape.
 *
 * Usage: cd benchmarks && [BENCH_VERSION=2.0.0] npx tsx scripts/generate-benchmark-data.ts
 * (BENCH_VERSION picks results/v<version>/; default: the newest version folder)
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { resultsVersion } from '../lib/version.js'

// ---------------------------------------------------------------------------
// Raw result file shape (see benchmarks/lib/types.ts)
// ---------------------------------------------------------------------------

interface RawLatency {
  avgNs: number
  p50Ns: number
  p95Ns: number
  p99Ns: number
  minNs?: number
  maxNs?: number
}

interface RawMeasured {
  opsPerSec: number
  spreadPct?: number
  runOpsPerSec?: number[]
  /** Present once several passes of the suite are combined */
  passOpsPerSec?: number[]
  latency: RawLatency
}

interface RawScenario extends RawMeasured {
  description?: string
  keys?: number
  memoryMB?: number
  batchSize?: number
  concurrent?: Record<string, RawMeasured>
}

interface RawResult {
  /** Suite files only (see runVariants in lib/runner.ts) */
  suite?: string
  variants?: { id: string; label: string; setup: string }[]
  benchmark: { framework: string; library: string; store: string; runtime: string }
  environment: {
    runtimeVersion: string
    os: string
    arch: string
    cpu: string
    cpuCores: number
    memoryGB: number
    docker?: boolean
  }
  versions: Record<string, string>
  config: {
    warmupIterations?: number
    iterations?: number
    runs?: number
    targetBatchNs?: number
    maxBatchSize?: number
    concurrencyLevels?: number[]
    smoke?: boolean
  }
  date: string
  /** Present once several passes of the suite are combined */
  passes?: number
  scenarios: Record<string, RawScenario>
}

// ---------------------------------------------------------------------------
// Output shape (docs/src/data/benchmarks.json, typed in docs/src/data/benchmarks.ts)
// ---------------------------------------------------------------------------

type ScenarioKey = 'singleIp' | 'multi1k' | 'multi10k' | 'blocked1k' | 'customKey10k'
type Runtime = 'node' | 'bun'

interface Measure {
  opsPerSec: number
  /** (fastest run - slowest run) / median, in percent. null if the file has no spread. */
  spreadPct: number | null
  latencyAvgNs: number
  latencyP50Ns: number
  latencyP95Ns: number
  latencyP99Ns: number
  /** Per-pass medians when several passes were combined */
  passOpsPerSec?: number[]
}

interface ScenarioData extends Measure {
  batchSize?: number
  memoryMB?: number
  /** Network stores only: results with N calls in flight, keyed by N */
  concurrent?: Record<string, Measure>
}

type ResultSet = Partial<Record<ScenarioKey, ScenarioData>>

type StoreStatus = 'measured' | 'partial' | 'not-measured'

interface StoreInfo {
  key: string
  label: string
  network: boolean
  status: Record<Runtime, StoreStatus>
  /** Human-readable status for stores without results, e.g. "Not measured yet" */
  statusNote: string | null
}

interface FrameworkInfo {
  key: string
  label: string
  /** Libraries measured on this framework (npm names), hitlimit first */
  libraries: string[]
}

interface Side {
  library: string
  opsPerSec: number
  spreadPct: number | null
}

type Verdict = 'ahead' | 'tie' | 'behind'

interface Pairing {
  hitlimit: Side
  competitor: Side
  /** hitlimit / competitor, rounded to 2 decimals */
  ratio: number
  /** Difference smaller than the larger of the two run-to-run spreads */
  verdict: Verdict
}

interface Comparison {
  runtime: Runtime
  framework: string
  frameworkLabel: string
  store: string
  storeLabel: string
  competitor: string
  /** Calls made one at a time */
  serial: Partial<Record<ScenarioKey, Pairing>>
  /** Network stores: calls in flight, keyed by N */
  concurrent: Record<string, Partial<Record<ScenarioKey, Pairing>>>
}

interface FileSize {
  bytes: number
  gzipBytes: number
}

interface BundleSize {
  package: string
  version: string
  /** dist/index.js on its own (the entry file; it imports other dist files) */
  indexJs: FileSize
  /** Every .js file in dist/ (all adapters and stores) */
  distJs: FileSize & { files: number }
}

interface OutputJson {
  /** Results directory the numbers came from, e.g. "1.5.0" */
  version: string
  hitlimitVersion: Record<Runtime, string | null>
  /** Date of the newest result file, YYYY-MM-DD */
  date: string
  dateRange: { from: string; to: string }
  /** Passes of the whole suite combined into these numbers (1 if the files carry no pass count) */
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
    /** One line, e.g. "4-core Intel Xeon Processor, Linux x64, 16 GB RAM" */
    machine: string
  }
  scenarios: Record<ScenarioKey, { id: string; label: string; description: string; keys: number }>
  stores: StoreInfo[]
  frameworks: Record<Runtime, FrameworkInfo[]>
  /** hitlimit, calling store.hit() directly (no framework), keyed by store */
  node: Record<string, ResultSet>
  bun: Record<string, ResultSet>
  /** Every result: results[runtime][framework][library (npm name)][store] */
  results: Record<Runtime, Record<string, Record<string, Record<string, ResultSet>>>>
  comparisons: Comparison[]
  bundleSize: Record<Runtime, BundleSize | null>
  /** Added in 2.0: one entry per suite with results (algorithms, features, cluster, upstash) */
  suites: Partial<Record<SuiteId, SuiteData>>
}

// ---------------------------------------------------------------------------
// Suites (2.0): one library on one store and entry point, in several variants
// ---------------------------------------------------------------------------

type SuiteId = 'algorithms' | 'features' | 'cluster' | 'upstash'

/** variant/baseline: 'faster' / 'slower' when the gap is larger than the larger run-to-run spread */
type BaselineVerdict = 'faster' | 'tie' | 'slower'

interface VsBaseline {
  /** variant ops/sec divided by baseline ops/sec, 2 decimals */
  ratio: number
  verdict: BaselineVerdict
}

interface SuiteData {
  id: SuiteId
  label: string
  description: string
  /** The variant the others are measured against (e.g. 'fixed-window', 'default') */
  baseline: string
  /** Every variant measured in this suite, in run order */
  variants: { id: string; label: string }[]
  /** What each library's variant configures: setup[library][variant] */
  setup: Record<string, Record<string, string>>
  /** Scenario keys present anywhere in this suite */
  scenarioKeys: ScenarioKey[]
  /** results[runtime][framework][library][store][variant] */
  results: Record<Runtime, Record<string, Record<string, Record<string, Record<string, ResultSet>>>>>
  /** Each non-baseline variant against the baseline, same runtime, framework, library and store */
  vsBaseline: Array<{
    runtime: Runtime
    framework: string
    frameworkLabel: string
    library: string
    store: string
    storeLabel: string
    variant: string
    variantLabel: string
    serial: Partial<Record<ScenarioKey, VsBaseline>>
    concurrent: Record<string, Partial<Record<ScenarioKey, VsBaseline>>>
  }>
  /** hitlimit against another library, same runtime, framework, store and variant */
  comparisons: Array<Comparison & { variant: string; variantLabel: string }>
  resultFiles: number
}

// ---------------------------------------------------------------------------
// Static catalog (labels only; no numbers)
// ---------------------------------------------------------------------------

const SCENARIO_MAP: Record<string, ScenarioKey> = {
  'single-ip': 'singleIp',
  'multi-ip-1k': 'multi1k',
  'multi-ip-10k': 'multi10k',
  'blocked-1k': 'blocked1k',
  'custom-key-10k': 'customKey10k',
}

const SCENARIO_INFO: OutputJson['scenarios'] = {
  singleIp: { id: 'single-ip', label: 'Single IP', description: 'Same key on every call', keys: 1 },
  multi1k: { id: 'multi-ip-1k', label: '1,000 IPs', description: '1,000 unique keys, a typical API', keys: 1000 },
  multi10k: { id: 'multi-ip-10k', label: '10,000 IPs', description: '10,000 unique keys, a busy API', keys: 10000 },
  customKey10k: { id: 'custom-key-10k', label: 'Custom key (10,000 clients)', description: '10,000 clients keyed by a function that reads an API-key header', keys: 10000 },
  blocked1k: { id: 'blocked-1k', label: 'Blocked (1,000 IPs)', description: '1,000 keys, every call over the limit (the rejection path)', keys: 1000 },
}

const STORES: { key: string; label: string; network: boolean }[] = [
  { key: 'memory', label: 'Memory', network: false },
  { key: 'sqlite', label: 'SQLite', network: false },
  { key: 'redis', label: 'Redis', network: true },
  { key: 'valkey', label: 'Valkey', network: true },
  { key: 'dragonfly', label: 'DragonflyDB', network: true },
  { key: 'kividb', label: 'KiviDB', network: true },
  { key: 'postgres', label: 'Postgres', network: true },
  { key: 'mongodb', label: 'MongoDB', network: true },
  { key: 'mysql', label: 'MySQL', network: true },
]

const FRAMEWORK_LABELS: Record<Runtime, Record<string, string>> = {
  node: { store: 'Store only', express: 'Express', fastify: 'Fastify', hono: 'Hono', nestjs: 'NestJS' },
  bun: { store: 'Store only', 'bun-serve': 'Bun.serve', elysia: 'Elysia', hono: 'Hono' },
}

const HITLIMIT = 'hitlimit'

/** Stores that appear only in suites (the core STORES list and its shape are unchanged) */
const SUITE_STORE_LABELS: Record<string, string> = {
  'redis-cluster': 'Redis Cluster',
  upstash: 'Upstash (REST)',
}

const SUITE_INFO: Record<SuiteId, { label: string; description: string; baseline: string }> = {
  algorithms: {
    label: 'Algorithms',
    description: 'hitlimit fixed window, sliding window and token bucket on the same store and entry point. hitlimit only: rate-limiter-flexible and the framework limiters measured here implement a fixed window only (that comparison is in comparisons).',
    baseline: 'fixed-window',
  },
  features: {
    label: '2.0 options',
    description: 'What one option costs on the allowed path, against the default configuration on the same store. hitlimit only; not a comparison with another library.',
    baseline: 'default',
  },
  cluster: {
    label: 'Redis Cluster',
    description: 'A 3-master Redis Cluster on the same machine, through an ioredis Cluster client. rate-limiter-flexible (fixed window only) uses the same client.',
    baseline: 'fixed-window',
  },
  upstash: {
    label: 'Upstash REST',
    description: 'hitlimit upstashStore against @upstash/ratelimit over the Upstash REST API, both against a local Upstash-compatible front (serverless-redis-http) for Redis on the same machine. Real Upstash adds an HTTPS round-trip to a region.',
    baseline: 'fixed-window',
  },
}

/** Result files name some libraries without their npm scope */
const LIBRARY_LABELS: Record<string, string> = {
  'fastify-rate-limit': '@fastify/rate-limit',
  'nestjs-throttler': '@nestjs/throttler',
  'upstash-ratelimit': '@upstash/ratelimit',
}

function libraryLabel(lib: string): string {
  return LIBRARY_LABELS[lib] ?? lib
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

const ROOT = path.resolve(import.meta.dirname, '..', '..')
const RESULTS_DIR = path.join(ROOT, 'benchmarks', 'results')
const OUTPUT_JSON = path.join(ROOT, 'docs', 'src', 'data', 'benchmarks.json')

const PACKAGES: Record<Runtime, string> = {
  node: path.join(ROOT, 'packages', 'hitlimit'),
  bun: path.join(ROOT, 'packages', 'hitlimit-bun'),
}

/** Files whose <!-- BENCH:NAME --> blocks are rewritten */
const README_FILES = [
  path.join(ROOT, 'README.md'),
  path.join(ROOT, 'packages', 'hitlimit', 'README.md'),
  path.join(ROOT, 'packages', 'hitlimit-bun', 'README.md'),
  path.join(ROOT, 'benchmarks', 'README.md'),
  path.join(ROOT, 'docs', 'public', 'llms.txt'),
  path.join(ROOT, 'docs', 'public', 'llms-full.txt'),
]

const DOCS_URL = 'https://hitlimit.jointops.dev/docs/benchmarks'
const SOURCE_URL = 'https://github.com/JointOps/hitlimit-monorepo/tree/main/benchmarks'
const RUN_COMMAND = 'pnpm install && pnpm benchmark:cli quick'

/** Runs further apart than this (percent) are shown rounded, with "~" */
const NOISY_SPREAD_PCT = 15

// ---------------------------------------------------------------------------
// Formatting helpers (kept in step with docs/src/data/benchmarks.ts)
// ---------------------------------------------------------------------------

function formatOps(n: number): string {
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

/** Rounded to two significant figures with "~" when the runs were far apart */
function formatOpsMeasured(m: { opsPerSec: number; spreadPct: number | null }): string {
  if (m.spreadPct === null || m.spreadPct < NOISY_SPREAD_PCT) return formatOps(m.opsPerSec)
  const digits = Math.floor(Math.log10(m.opsPerSec)) + 1
  const factor = 10 ** Math.max(0, digits - 2)
  return `~${formatOps(Math.round(m.opsPerSec / factor) * factor)}`
}

function formatRatio(r: number): string {
  return r >= 10 ? `${Math.round(r)}x` : `${r.toFixed(1)}x`
}

function formatBytes(n: number): string {
  return n >= 1000 ? `${parseFloat((n / 1000).toFixed(1))} kB` : `${n} B`
}

function formatRuntimeVersion(runtime: Runtime, v: string | null): string {
  if (!v) return runtime === 'node' ? 'Node.js' : 'Bun'
  return runtime === 'node' ? `Node.js ${v}` : `Bun ${v.replace(/^v/, '')}`
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

function parseSemver(v: string): [number, number, number] {
  const parts = v.replace(/^v/, '').split('.').map(Number)
  return [parts[0] || 0, parts[1] || 0, parts[2] || 0]
}

function compareSemver(a: string, b: string): number {
  const [a0, a1, a2] = parseSemver(a)
  const [b0, b1, b2] = parseSemver(b)
  return a0 - b0 || a1 - b1 || a2 - b2
}

function versionDirs(): string[] {
  return fs
    .readdirSync(RESULTS_DIR)
    .filter((d) => /^v\d/.test(d) && fs.statSync(path.join(RESULTS_DIR, d)).isDirectory())
    .sort(compareSemver)
}

function loadResults(versionDir: string): RawResult[] {
  const dir = path.join(RESULTS_DIR, versionDir)
  const results: RawResult[] = []
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf-8')) as RawResult
      if (!parsed?.benchmark || !parsed?.scenarios) throw new Error('missing benchmark or scenarios')
      if (parsed.config?.smoke || parsed.versions?.source === 'src') throw new Error('a BENCH_SMOKE / BENCH_FROM_SRC run, never published')
      results.push(parsed)
    } catch (err) {
      console.warn(`  Skipping ${file}: ${(err as Error).message}`)
    }
  }
  return results
}

function isNum(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n)
}

function toMeasure(raw: RawMeasured): Measure | null {
  if (!isNum(raw?.opsPerSec) || raw.opsPerSec <= 0 || !raw.latency) return null
  const m: Measure = {
    opsPerSec: raw.opsPerSec,
    spreadPct: isNum(raw.spreadPct) ? raw.spreadPct : null,
    latencyAvgNs: raw.latency.avgNs,
    latencyP50Ns: raw.latency.p50Ns,
    latencyP95Ns: raw.latency.p95Ns,
    latencyP99Ns: raw.latency.p99Ns,
  }
  if (Array.isArray(raw.passOpsPerSec) && raw.passOpsPerSec.every(isNum)) m.passOpsPerSec = raw.passOpsPerSec
  return m
}

function toResultSet(r: RawResult, prefix = ''): ResultSet {
  const set: ResultSet = {}
  for (const [fullName, raw] of Object.entries(r.scenarios)) {
    if (prefix && !fullName.startsWith(prefix)) continue
    const name = fullName.slice(prefix.length)
    const key = SCENARIO_MAP[name]
    if (!key) continue
    const base = toMeasure(raw)
    if (!base) continue
    const data: ScenarioData = { ...base }
    if (isNum(raw.batchSize)) data.batchSize = raw.batchSize
    if (isNum(raw.memoryMB) && raw.memoryMB > 0) data.memoryMB = raw.memoryMB
    if (raw.concurrent) {
      const concurrent: Record<string, Measure> = {}
      for (const [level, c] of Object.entries(raw.concurrent)) {
        const m = toMeasure(c)
        if (m) concurrent[level] = m
      }
      if (Object.keys(concurrent).length > 0) data.concurrent = concurrent
    }
    set[key] = data
  }
  return set
}

// ---------------------------------------------------------------------------
// Building the JSON
// ---------------------------------------------------------------------------

function unique<T>(values: (T | undefined | null)[]): T[] {
  return [...new Set(values.filter((v): v is T => v !== undefined && v !== null))]
}

function cleanCpu(cpu: string): string {
  return cpu.replace(/\((R|TM)\)/gi, '').replace(/\s+CPU\s+@.*$/i, '').replace(/\s+/g, ' ').trim()
}

function buildEnvironment(results: RawResult[]): OutputJson['environment'] {
  const envs = results.map((r) => r.environment)
  const cpus = unique(envs.map((e) => cleanCpu(e.cpu)))
  const cores = unique(envs.map((e) => e.cpuCores))
  const archs = unique(envs.map((e) => e.arch))
  const oses = unique(envs.map((e) => e.os?.split(' ')[0]))
  const mems = unique(envs.map((e) => e.memoryGB))
  if (cpus.length > 1 || cores.length > 1 || mems.length > 1) {
    console.warn(`  Warning: result files come from more than one machine (${cpus.join(', ')})`)
  }
  const nodeVersions = unique(results.filter((r) => r.benchmark.runtime === 'node').map((r) => r.environment.runtimeVersion))
  const bunVersions = unique(results.filter((r) => r.benchmark.runtime === 'bun').map((r) => r.environment.runtimeVersion))

  const cpu = cpus.join(' / ') || 'unknown CPU'
  const cpuCores = cores.length === 1 ? cores[0] : null
  const arch = archs.join('/') || 'unknown'
  const os = oses.join('/') || 'unknown OS'
  const memoryGB = mems.length === 1 ? mems[0] : null

  const machine = [
    cpuCores ? `${cpuCores}-core ${cpu}` : cpu,
    `${os} ${arch}`,
    memoryGB ? `${memoryGB} GB RAM` : null,
  ]
    .filter(Boolean)
    .join(', ')

  return {
    cpu,
    cpuCores,
    arch,
    os,
    memoryGB,
    nodeVersion: nodeVersions.join(' / ') || null,
    bunVersion: bunVersions.map((v) => v.replace(/^v/, '')).join(' / ') || null,
    machine,
  }
}

function storeMeasuredBefore(store: string, currentVersion: string): boolean {
  return versionDirs()
    .filter((v) => v !== currentVersion)
    .some((v) => fs.readdirSync(path.join(RESULTS_DIR, v)).some((f) => f.endsWith(`-${store}.json`)))
}

function buildStores(results: RawResult[], version: string): StoreInfo[] {
  return STORES.map((s) => {
    const status = {} as Record<Runtime, StoreStatus>
    for (const runtime of ['node', 'bun'] as Runtime[]) {
      const files = results.filter((r) => r.benchmark.runtime === runtime && r.benchmark.store === s.key)
      const storeOnly = files.find((r) => r.benchmark.framework === 'store' && r.benchmark.library === HITLIMIT)
      const complete =
        storeOnly && ['single-ip', 'multi-ip-1k', 'multi-ip-10k'].every((k) => storeOnly.scenarios[k])
      status[runtime] = files.length === 0 ? 'not-measured' : complete ? 'measured' : 'partial'
    }
    let statusNote: string | null = null
    if (status.node === 'not-measured' && status.bun === 'not-measured') {
      statusNote = storeMeasuredBefore(s.key, version) ? `Not re-measured for v${version}` : 'Not measured yet'
    } else if (status.node !== 'measured' || status.bun !== 'measured') {
      statusNote = 'Partly measured in this run'
    }
    return { ...s, status, statusNote }
  })
}

function hitlimitLibrary(lib: string): boolean {
  return lib === HITLIMIT
}

function buildMatrix(results: RawResult[]): OutputJson['results'] {
  const matrix: OutputJson['results'] = { node: {}, bun: {} }
  for (const r of results) {
    const { runtime, framework, store } = r.benchmark
    const library = libraryLabel(r.benchmark.library)
    if (runtime !== 'node' && runtime !== 'bun') continue
    const set = toResultSet(r)
    if (Object.keys(set).length === 0) continue
    matrix[runtime][framework] ??= {}
    matrix[runtime][framework][library] ??= {}
    matrix[runtime][framework][library][store] = set
  }
  return matrix
}

function buildFrameworks(matrix: OutputJson['results']): OutputJson['frameworks'] {
  const out = { node: [], bun: [] } as OutputJson['frameworks']
  for (const runtime of ['node', 'bun'] as Runtime[]) {
    const order = Object.keys(FRAMEWORK_LABELS[runtime])
    const keys = Object.keys(matrix[runtime]).sort((a, b) => {
      const ia = order.indexOf(a)
      const ib = order.indexOf(b)
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib)
    })
    for (const key of keys) {
      const libs = Object.keys(matrix[runtime][key]).sort((a, b) =>
        hitlimitLibrary(a) ? -1 : hitlimitLibrary(b) ? 1 : a.localeCompare(b)
      )
      out[runtime].push({ key, label: FRAMEWORK_LABELS[runtime][key] ?? key, libraries: libs.map(libraryLabel) })
    }
  }
  return out
}

function pair(h: Measure | undefined, c: Measure | undefined, competitor: string): Pairing | null {
  if (!h || !c) return null
  const ratio = h.opsPerSec / c.opsPerSec
  const diffPct = (Math.abs(h.opsPerSec - c.opsPerSec) / Math.min(h.opsPerSec, c.opsPerSec)) * 100
  const noise = Math.max(h.spreadPct ?? 0, c.spreadPct ?? 0)
  const verdict: Verdict = diffPct <= noise ? 'tie' : ratio > 1 ? 'ahead' : 'behind'
  return {
    hitlimit: { library: HITLIMIT, opsPerSec: h.opsPerSec, spreadPct: h.spreadPct },
    competitor: { library: competitor, opsPerSec: c.opsPerSec, spreadPct: c.spreadPct },
    ratio: Math.round(ratio * 100) / 100,
    verdict,
  }
}

function buildComparisons(matrix: OutputJson['results'], frameworks: OutputJson['frameworks']): Comparison[] {
  const out: Comparison[] = []
  for (const runtime of ['node', 'bun'] as Runtime[]) {
    for (const fw of frameworks[runtime]) {
      const libs = matrix[runtime][fw.key]
      const mine = libs[HITLIMIT]
      if (!mine) continue
      for (const competitor of Object.keys(libs).filter((l) => !hitlimitLibrary(l)).sort()) {
        for (const s of STORES) {
          const h = mine[s.key]
          const c = libs[competitor][s.key]
          if (!h || !c) continue
          const serial: Comparison['serial'] = {}
          const concurrent: Comparison['concurrent'] = {}
          for (const key of Object.values(SCENARIO_MAP)) {
            const p = pair(h[key], c[key], libraryLabel(competitor))
            if (p) serial[key] = p
            for (const level of Object.keys(h[key]?.concurrent ?? {})) {
              const pc = pair(h[key]?.concurrent?.[level], c[key]?.concurrent?.[level], libraryLabel(competitor))
              if (pc) (concurrent[level] ??= {})[key] = pc
            }
          }
          if (Object.keys(serial).length === 0) continue
          out.push({
            runtime,
            framework: fw.key,
            frameworkLabel: fw.label,
            store: s.key,
            storeLabel: s.label,
            competitor: libraryLabel(competitor),
            serial,
            concurrent,
          })
        }
      }
    }
  }
  return out
}

function gzipSize(buf: Buffer): number {
  return zlib.gzipSync(buf, { level: 9 }).length
}

function listJs(dir: string): string[] {
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) return listJs(p)
    return e.name.endsWith('.js') ? [p] : []
  })
}

function measureBundle(runtime: Runtime, previous: Partial<OutputJson> | null): BundleSize | null {
  const pkgDir = PACKAGES[runtime]
  const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf-8')) as { name: string; version: string }
  const index = path.join(pkgDir, 'dist', 'index.js')
  if (!fs.existsSync(index)) {
    // Not built here. Keep an earlier measurement only if it was of this exact version.
    const prev = previous?.bundleSize?.[runtime]
    if (prev && prev.package === pkg.name && prev.version === pkg.version && prev.indexJs) {
      console.log(`  ${pkg.name}: dist/ not built, keeping the earlier measurement of ${pkg.version}`)
      return prev
    }
    console.log(`  ${pkg.name}: dist/ not built, bundle size left out (run pnpm build first)`)
    return null
  }
  const indexBuf = fs.readFileSync(index)
  const files = listJs(path.join(pkgDir, 'dist'))
  let bytes = 0
  let gzipBytes = 0
  for (const f of files) {
    const buf = fs.readFileSync(f)
    bytes += buf.length
    gzipBytes += gzipSize(buf)
  }
  return {
    package: pkg.name,
    version: pkg.version,
    indexJs: { bytes: indexBuf.length, gzipBytes: gzipSize(indexBuf) },
    distJs: { bytes, gzipBytes, files: files.length },
  }
}

function buildOutputJson(all: RawResult[], version: string, previous: Partial<OutputJson> | null): OutputJson {
  // The core matrix is built from core files only; suite files go to `suites`
  const results = all.filter((r) => !r.suite)
  const suiteFiles = all.filter((r) => r.suite)
  const matrix = buildMatrix(results)
  const frameworks = buildFrameworks(matrix)

  const dates = results.map((r) => r.date).filter(Boolean).sort()
  const day = (d: string | undefined) => (d ? d.split('T')[0] : 'unknown')

  const passCounts = unique(results.map((r) => (isNum(r.passes) ? r.passes : 1)))
  const runs = unique(results.map((r) => r.config?.runs))
  const iterations = unique(results.map((r) => r.config?.iterations))
  const levels = unique(results.flatMap((r) => r.config?.concurrencyLevels ?? [])).sort((a, b) => a - b)

  const hitlimitVersion = (runtime: Runtime, lib: string) =>
    unique(results.filter((r) => r.benchmark.runtime === runtime).map((r) => r.versions?.[lib]))[0] ?? null

  return {
    version: version.replace(/^v/, ''),
    hitlimitVersion: { node: hitlimitVersion('node', 'hitlimit'), bun: hitlimitVersion('bun', 'hitlimit-bun') },
    date: day(dates[dates.length - 1]),
    dateRange: { from: day(dates[0]), to: day(dates[dates.length - 1]) },
    passes: Math.min(...passCounts),
    runsPerPass: runs.length === 1 ? runs[0] : null,
    iterationsPerRun: iterations.length === 1 ? iterations[0] : null,
    concurrencyLevels: levels,
    resultFiles: results.length,
    environment: buildEnvironment(results),
    scenarios: SCENARIO_INFO,
    stores: buildStores(results, version.replace(/^v/, '')),
    frameworks,
    node: matrix.node.store?.[HITLIMIT] ?? {},
    bun: matrix.bun.store?.[HITLIMIT] ?? {},
    results: matrix,
    comparisons: buildComparisons(matrix, frameworks),
    bundleSize: { node: measureBundle('node', previous), bun: measureBundle('bun', previous) },
    suites: buildSuites(suiteFiles),
  }
}

function suiteStoreLabel(key: string): string {
  return STORES.find((s) => s.key === key)?.label ?? SUITE_STORE_LABELS[key] ?? key
}

function vsBaseline(v: Measure | undefined, b: Measure | undefined): VsBaseline | null {
  if (!v || !b) return null
  const ratio = v.opsPerSec / b.opsPerSec
  const diffPct = (Math.abs(v.opsPerSec - b.opsPerSec) / Math.min(v.opsPerSec, b.opsPerSec)) * 100
  const noise = Math.max(v.spreadPct ?? 0, b.spreadPct ?? 0)
  return { ratio: Math.round(ratio * 100) / 100, verdict: diffPct <= noise ? 'tie' : ratio > 1 ? 'faster' : 'slower' }
}

function buildSuites(files: RawResult[]): OutputJson['suites'] {
  const out: OutputJson['suites'] = {}
  for (const id of Object.keys(SUITE_INFO) as SuiteId[]) {
    const mine = files.filter((r) => r.suite === id)
    if (mine.length === 0) continue
    const info = SUITE_INFO[id]
    const variants: { id: string; label: string }[] = []
    const setup: SuiteData['setup'] = {}
    const results: SuiteData['results'] = { node: {}, bun: {} }
    const scenarioKeys = new Set<ScenarioKey>()

    for (const r of mine) {
      const { runtime, framework, store } = r.benchmark
      if (runtime !== 'node' && runtime !== 'bun') continue
      const library = libraryLabel(r.benchmark.library)
      for (const v of r.variants ?? []) {
        if (!variants.some((x) => x.id === v.id)) variants.push({ id: v.id, label: v.label })
        ;(setup[library] ??= {})[v.id] = v.setup
        const set = toResultSet(r, `${v.id}/`)
        if (Object.keys(set).length === 0) continue
        for (const k of Object.keys(set) as ScenarioKey[]) scenarioKeys.add(k)
        ;((((results[runtime][framework] ??= {})[library] ??= {})[store] ??= {}))[v.id] = set
      }
    }

    const label = (v: string) => variants.find((x) => x.id === v)?.label ?? v
    const vs: SuiteData['vsBaseline'] = []
    const comparisons: SuiteData['comparisons'] = []
    for (const runtime of ['node', 'bun'] as Runtime[]) {
      for (const [framework, libs] of Object.entries(results[runtime])) {
        const frameworkLabel = FRAMEWORK_LABELS[runtime][framework] ?? framework
        for (const [library, stores] of Object.entries(libs)) {
          for (const [store, byVariant] of Object.entries(stores)) {
            const base = byVariant[info.baseline]
            if (!base) continue
            for (const [variant, set] of Object.entries(byVariant)) {
              if (variant === info.baseline) continue
              const serial: Partial<Record<ScenarioKey, VsBaseline>> = {}
              const concurrent: Record<string, Partial<Record<ScenarioKey, VsBaseline>>> = {}
              for (const key of Object.keys(set) as ScenarioKey[]) {
                const x = vsBaseline(set[key], base[key])
                if (x) serial[key] = x
                for (const level of Object.keys(set[key]?.concurrent ?? {})) {
                  const c = vsBaseline(set[key]?.concurrent?.[level], base[key]?.concurrent?.[level])
                  if (c) (concurrent[level] ??= {})[key] = c
                }
              }
              if (Object.keys(serial).length === 0) continue
              vs.push({ runtime, framework, frameworkLabel, library, store, storeLabel: suiteStoreLabel(store), variant, variantLabel: label(variant), serial, concurrent })
            }
          }
        }
        const mineLib = libs[HITLIMIT]
        if (!mineLib) continue
        for (const competitor of Object.keys(libs).filter((l) => !hitlimitLibrary(l)).sort()) {
          for (const [store, byVariant] of Object.entries(mineLib)) {
            for (const [variant, h] of Object.entries(byVariant)) {
              const c = libs[competitor][store]?.[variant]
              if (!c) continue
              const serial: Comparison['serial'] = {}
              const concurrent: Comparison['concurrent'] = {}
              for (const key of Object.values(SCENARIO_MAP)) {
                const p = pair(h[key], c[key], competitor)
                if (p) serial[key] = p
                for (const level of Object.keys(h[key]?.concurrent ?? {})) {
                  const pc = pair(h[key]?.concurrent?.[level], c[key]?.concurrent?.[level], competitor)
                  if (pc) (concurrent[level] ??= {})[key] = pc
                }
              }
              if (Object.keys(serial).length === 0) continue
              comparisons.push({
                runtime, framework, frameworkLabel, store, storeLabel: suiteStoreLabel(store), competitor,
                serial, concurrent, variant, variantLabel: label(variant),
              })
            }
          }
        }
      }
    }

    out[id] = {
      id,
      label: info.label,
      description: info.description,
      baseline: info.baseline,
      variants,
      setup,
      scenarioKeys: Object.values(SCENARIO_MAP).filter((k) => scenarioKeys.has(k)),
      results,
      vsBaseline: vs,
      comparisons,
      resultFiles: mine.length,
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// README blocks
// ---------------------------------------------------------------------------

function findComparison(data: OutputJson, runtime: Runtime, framework: string, store: string, competitor?: string) {
  return data.comparisons.find(
    (c) =>
      c.runtime === runtime &&
      c.framework === framework &&
      c.store === store &&
      (competitor === undefined || c.competitor === competitor)
  )
}

function storeLabel(key: string): string {
  return STORES.find((s) => s.key === key)?.label ?? key
}

function describePairing(p: Pairing): string {
  if (p.verdict === 'tie') return p.ratio < 1 ? `within noise (${p.competitor.library} slightly higher)` : 'within noise'
  if (p.verdict === 'ahead') return `hitlimit ${formatRatio(p.ratio)}`
  return `${p.competitor.library} ${formatRatio(1 / p.ratio)}`
}

/** "about 6.1x the throughput", "within noise", "rate-limiter-flexible 1.2x ahead" */
function summaryPhrase(p: Pairing): string {
  if (p.verdict === 'tie') return p.ratio < 1 ? `within noise of each other (${p.competitor.library} slightly higher)` : 'within noise of each other'
  if (p.verdict === 'ahead') return `about ${formatRatio(p.ratio)} the throughput`
  return `${p.competitor.library} about ${formatRatio(1 / p.ratio)} ahead`
}

function environmentLine(data: OutputJson): string {
  const e = data.environment
  const runtimes = [e.nodeVersion && `Node.js ${e.nodeVersion}`, e.bunVersion && `Bun ${e.bunVersion}`].filter(Boolean).join(', ')
  return `${e.machine}${runtimes ? `, ${runtimes}` : ''}`
}

function generateNote(data: OutputJson): string {
  const passes = data.passes > 1 ? `, median of ${data.passes} passes` : ''
  return (
    `> **About these numbers.** Measured on ${data.date} on one machine (${environmentLine(data)}${passes}), with hitlimit ${data.hitlimitVersion.node ?? data.version}. ` +
    `We work hard to keep the benchmarks fair and accurate, but results vary with hardware, runtime versions and workload, so treat them as a guide and trust your own numbers: ` +
    `\`${RUN_COMMAND}\` runs the memory and SQLite suite on your machine. ` +
    `Method, every result and the source: [benchmarks page](${DOCS_URL}) · [benchmarks/](${SOURCE_URL}).`
  )
}

function generateRootSummary(data: OutputJson): string {
  const lines: string[] = []
  const express = findComparison(data, 'node', 'express', 'memory', 'express-rate-limit')?.serial.multi10k
  if (express) {
    lines.push(
      `- **${formatOpsMeasured(express.hitlimit)} vs ${formatOpsMeasured(express.competitor)} ops/sec** against express-rate-limit through Express (memory store, 10K unique IPs), ${summaryPhrase(express)}`
    )
  }
  const elysia = findComparison(data, 'bun', 'elysia', 'memory', 'elysia-rate-limit')?.serial.multi10k
  if (elysia) {
    lines.push(
      `- **${formatOpsMeasured(elysia.hitlimit)} vs ${formatOpsMeasured(elysia.competitor)} ops/sec** against elysia-rate-limit on Elysia (Bun, memory store, 10K unique IPs), ${summaryPhrase(elysia)}`
    )
  }
  const redis = findComparison(data, 'node', 'store', 'redis', 'rate-limiter-flexible')
  const top = data.concurrencyLevels[data.concurrencyLevels.length - 1]
  const redisC = top ? redis?.concurrent[String(top)]?.multi10k : undefined
  if (redisC) {
    lines.push(
      `- **Redis:** ${formatOpsMeasured(redisC.hitlimit)} vs ${formatOpsMeasured(redisC.competitor)} ops/sec against rate-limiter-flexible with ${top} calls in flight, ${summaryPhrase(redisC)} (one call at a time, both are bound by the network round-trip)`
    )
  }
  if (lines.length === 0) lines.push('- Benchmarks for this version are still being measured.')
  lines.push(`- Every framework, store and competitor, including where hitlimit ties or trails: [benchmarks page](${DOCS_URL})`)
  return lines.join('\n')
}

function generateNodeHero(data: OutputJson): string {
  const p = findComparison(data, 'node', 'express', 'memory', 'express-rate-limit')?.serial.multi10k
  if (!p) return 'Fast rate limiting for Node.js. No third-party runtime dependencies. One line to protect any Node.js API.'
  return (
    `**${formatOpsMeasured(p.hitlimit)} ops/sec through Express** (memory store, 10K unique IPs), against ${formatOpsMeasured(p.competitor)} for express-rate-limit in the same benchmark. ` +
    `No third-party runtime dependencies. One line to protect any Node.js API. ` +
    `<sub>Measured ${data.date} on a ${data.environment.machine}; your numbers will differ. [How we measure](${DOCS_URL}).</sub>`
  )
}

function generateBunHero(data: OutputJson): string {
  const p = findComparison(data, 'bun', 'elysia', 'memory', 'elysia-rate-limit')?.serial.multi10k
  if (!p) return 'Fast rate limiting built for Bun. Native bun:sqlite. Atomic Lua. Postgres via Bun SQL. No third-party runtime dependencies.'
  return (
    `**${formatOpsMeasured(p.hitlimit)} ops/sec on Elysia** (memory store, 10K unique IPs), against ${formatOpsMeasured(p.competitor)} for elysia-rate-limit in the same benchmark. ` +
    `Native bun:sqlite. Atomic Lua. Postgres via Bun SQL. No third-party runtime dependencies. ` +
    `<sub>Measured ${data.date} on a ${data.environment.machine}; your numbers will differ. [How we measure](${DOCS_URL}).</sub>`
  )
}

/** Mirrors notMeasuredText() in docs/src/data/benchmarks.ts */
function notMeasuredNote(s: StoreInfo, runtime: Runtime): string {
  if (s.status[runtime] === 'not-measured' && s.statusNote && s.status.node === s.status.bun) return s.statusNote.toLowerCase()
  return 'not measured in this run'
}

const USE_CASES: Record<string, string> = {
  memory: 'Single server, no persistence needed',
  sqlite: 'Single server, need persistence',
  redis: 'Multi-server / distributed',
  valkey: 'Multi-server / Redis-compatible, open source',
  dragonfly: 'Multi-server / Redis-compatible, multi-threaded',
  kividb: 'Multi-server / Redis-compatible',
  postgres: 'Multi-server / already using Postgres',
  mongodb: 'Multi-server / NoSQL infrastructure',
  mysql: 'Multi-server / existing MySQL',
}

function generateStoreTable(data: OutputJson, runtime: Runtime): string {
  const top = data.concurrencyLevels[data.concurrencyLevels.length - 1]
  const lines = [
    `| Store | 1 call at a time | ${top ? `${top} calls in flight` : 'Concurrent'} | When to use |`,
    '|-------|------------------|------------------|-------------|',
  ]
  for (const s of data.stores) {
    const label = runtime === 'bun' && s.key === 'sqlite' ? 'bun:sqlite' : s.label
    const m = data[runtime][s.key]?.multi10k
    if (!m) {
      const note = notMeasuredNote(s, runtime)
      lines.push(`| ${label} | ${note} | | ${USE_CASES[s.key]} |`)
      continue
    }
    const c = top ? m.concurrent?.[String(top)] : undefined
    lines.push(`| ${label} | ${formatOpsMeasured(m)} | ${c ? formatOpsMeasured(c) : s.network ? '' : 'n/a (in-process)'} | ${USE_CASES[s.key]} |`)
  }
  lines.push('')
  lines.push(
    `Store only (\`store.hit()\` called directly, no framework), 10,000 unique IPs, ops/sec. Network stores ran on the same machine as the benchmark, so one call at a time measures the round-trip, not the store.`
  )
  return lines.join('\n')
}

function generateCompetitorTable(data: OutputJson, runtime: Runtime): string {
  const rows = data.comparisons.filter((c) => c.runtime === runtime && c.store === 'memory' && c.serial.multi10k)
  if (rows.length === 0) return '_No head-to-head results in this run._'
  const lines = ['| Framework | hitlimit | Competitor | Result |', '|-----------|----------|------------|--------|']
  for (const c of rows) {
    const p = c.serial.multi10k!
    lines.push(
      `| ${c.frameworkLabel} | ${formatOpsMeasured(p.hitlimit)} | ${c.competitor}: ${formatOpsMeasured(p.competitor)} | ${describePairing(p)} |`
    )
  }
  lines.push('')
  lines.push('Memory store, 10,000 unique IPs, ops/sec. "Within noise" means the gap is smaller than the run-to-run spread.')
  return lines.join('\n')
}

function generateComparisons(data: OutputJson): string {
  if (data.comparisons.length === 0) return '_No head-to-head results in this run._'
  const top = data.concurrencyLevels[data.concurrencyLevels.length - 1]
  const lines = [
    `| Runtime | Framework | Store | Competitor | hitlimit | Competitor | Result |`,
    '|---------|-----------|-------|------------|----------|------------|--------|',
  ]
  for (const c of data.comparisons) {
    const serial = c.serial.multi10k
    const conc = top ? c.concurrent[String(top)]?.multi10k : undefined
    const p = conc ?? serial
    if (!p) continue
    const mode = conc ? ` (${top} in flight)` : ''
    lines.push(
      `| ${c.runtime === 'node' ? 'Node.js' : 'Bun'} | ${c.frameworkLabel} | ${c.storeLabel}${mode} | ${c.competitor} | ${formatOpsMeasured(p.hitlimit)} | ${formatOpsMeasured(p.competitor)} | ${describePairing(p)} |`
    )
  }
  lines.push('')
  lines.push(
    `10,000 unique IPs, ops/sec. Network stores are shown with ${top ?? 'several'} calls in flight; one call at a time they are bound by the round-trip and land close together (every scenario and mode is on the benchmarks page). Figures marked ~ had a run-to-run spread of ${NOISY_SPREAD_PCT}% or more.`
  )
  return lines.join('\n')
}

function generateExamples(data: OutputJson): string {
  const lines: string[] = [`**Example values** (hitlimit, store only, 10K IPs, ${data.date} run):`]
  const add = (store: string, what: string) => {
    const m = data.node[store]?.multi10k
    if (!m) return
    lines.push(`- \`${formatOpsMeasured(m)} ops/sec\` (${storeLabel(store)}, ${what})`)
  }
  add('memory', 'in-process, no I/O')
  add('sqlite', 'local file')
  add('redis', 'one call at a time, a network round-trip each')
  const top = data.concurrencyLevels[data.concurrencyLevels.length - 1]
  const rc = top ? data.node.redis?.multi10k?.concurrent?.[String(top)] : undefined
  if (rc) lines.push(`- \`${formatOpsMeasured(rc)} ops/sec\` (Redis, ${top} calls in flight)`)
  return lines.join('\n')
}

/** Short bullets for docs/public/llms.txt */
function generateLlmsFacts(data: OutputJson): string {
  const lines = generateRootSummary(data)
    .split('\n')
    .map((l) => l.replace(/\*\*/g, ''))
  lines.push(
    `- Benchmark caveat: measured ${data.date} on one machine (${environmentLine(data)}). Results vary with hardware, runtime versions and workload; run them yourself with \`${RUN_COMMAND}\` and trust your own numbers.`
  )
  return lines.join('\n')
}

/** Full benchmark section for docs/public/llms-full.txt */
function generateLlmsBenchmarks(data: OutputJson): string {
  return [
    generateNote(data),
    '',
    '### Head to head (10,000 unique IPs)',
    '',
    generateComparisons(data),
    '',
    '### hitlimit by store (Node.js)',
    '',
    generateStoreTable(data, 'node'),
    '',
    '### hitlimit by store (Bun)',
    '',
    generateStoreTable(data, 'bun'),
  ].join('\n')
}

/** The headline figure of a result set: multi10k at the top concurrency level when measured, else one at a time */
function headline(set: ResultSet | undefined, top: number | undefined): { m: Measure; mode: string } | null {
  const m = set?.multi10k
  if (!m) return null
  const c = top ? m.concurrent?.[String(top)] : undefined
  return c ? { m: c, mode: `${top} in flight` } : { m, mode: '1 at a time' }
}

function describeVsBaseline(v: VsBaseline | undefined, baselineLabel: string): string {
  if (!v) return ''
  if (v.verdict === 'tie') return `within noise of ${baselineLabel.toLowerCase()}`
  const pct = Math.round(Math.abs(v.ratio - 1) * 100)
  return `${pct}% ${v.verdict === 'faster' ? 'faster' : 'slower'} than ${baselineLabel.toLowerCase()}`
}

/** hitlimit's algorithms side by side, 10,000 keys */
function generateAlgorithms(data: OutputJson): string {
  const suite = data.suites.algorithms
  if (!suite) return '_Algorithms were not measured in this run._'
  const top = data.concurrencyLevels[data.concurrencyLevels.length - 1]
  const ids = suite.variants.map((v) => v.id)
  const lines = [
    `| Runtime | Entry point | Store | ${suite.variants.map((v) => v.label).join(' | ')} |`,
    `|---------|-------------|-------|${suite.variants.map(() => '---').join('|')}|`,
  ]
  for (const runtime of ['node', 'bun'] as Runtime[]) {
    for (const [framework, libs] of Object.entries(suite.results[runtime])) {
      for (const [store, byVariant] of Object.entries(libs[HITLIMIT] ?? {})) {
        const cells = ids.map((id) => {
          const h = headline(byVariant[id], top)
          return h ? formatOpsMeasured(h.m) : ''
        })
        const mode = headline(byVariant[ids[0]], top)?.mode
        lines.push(`| ${runtime === 'node' ? 'Node.js' : 'Bun'} | ${FRAMEWORK_LABELS[runtime][framework] ?? framework} | ${suiteStoreLabel(store)}${mode && mode !== '1 at a time' ? ` (${mode})` : ''} | ${cells.join(' | ')} |`)
      }
    }
  }
  lines.push('')
  lines.push(`hitlimit only, 10,000 unique IPs, ops/sec. The other libraries benchmarked here implement a fixed window only; for sliding window and token bucket against another library, see the Upstash comparison. Figures marked ~ had a run-to-run spread of ${NOISY_SPREAD_PCT}% or more.`)
  return lines.join('\n')
}

/** What each 2.0 option costs against the default configuration */
function generateFeatures(data: OutputJson): string {
  const suite = data.suites.features
  if (!suite) return '_The 2.0 options were not measured in this run._'
  const top = data.concurrencyLevels[data.concurrencyLevels.length - 1]
  const baseLabel = suite.variants.find((v) => v.id === suite.baseline)?.label ?? suite.baseline
  const lines = ['| Runtime | Entry point | Store | Option | ops/sec | Against the default |', '|---------|-------------|-------|--------|---------|---------------------|']
  for (const runtime of ['node', 'bun'] as Runtime[]) {
    for (const [framework, libs] of Object.entries(suite.results[runtime])) {
      for (const [store, byVariant] of Object.entries(libs[HITLIMIT] ?? {})) {
        for (const v of suite.variants) {
          const h = headline(byVariant[v.id], top)
          if (!h) continue
          const row = suite.vsBaseline.find((x) => x.runtime === runtime && x.framework === framework && x.store === store && x.library === HITLIMIT && x.variant === v.id)
          const cmp = h.mode === '1 at a time' ? row?.serial.multi10k : row?.concurrent[String(top)]?.multi10k
          lines.push(`| ${runtime === 'node' ? 'Node.js' : 'Bun'} | ${FRAMEWORK_LABELS[runtime][framework] ?? framework} | ${suiteStoreLabel(store)}${h.mode !== '1 at a time' ? ` (${h.mode})` : ''} | ${v.label} | ${formatOpsMeasured(h.m)} | ${v.id === suite.baseline ? 'baseline' : describeVsBaseline(cmp, baseLabel)} |`)
        }
      }
    }
  }
  lines.push('')
  lines.push('hitlimit only, 10,000 unique IPs, every request allowed. Shows what an option costs, not a comparison with another library.')
  return lines.join('\n')
}

/** Suite head-to-heads (Upstash, Redis Cluster), one row per runtime, variant and mode */
function generateSuiteComparisons(data: OutputJson, id: 'upstash' | 'cluster'): string {
  const suite = data.suites[id]
  if (!suite || suite.comparisons.length === 0) return `_${SUITE_INFO[id].label} was not measured in this run._`
  const top = data.concurrencyLevels[data.concurrencyLevels.length - 1]
  const lines = ['| Runtime | Algorithm | Mode | hitlimit | Competitor | Result |', '|---------|-----------|------|----------|------------|--------|']
  for (const c of suite.comparisons) {
    const modes: [string, Pairing | undefined][] = [['1 at a time', c.serial.multi10k], [`${top} in flight`, top ? c.concurrent[String(top)]?.multi10k : undefined]]
    for (const [mode, p] of modes) {
      if (!p) continue
      lines.push(`| ${c.runtime === 'node' ? 'Node.js' : 'Bun'} | ${c.variantLabel} | ${mode} | ${formatOpsMeasured(p.hitlimit)} | ${c.competitor}: ${formatOpsMeasured(p.competitor)} | ${describePairing(p)} |`)
    }
  }
  lines.push('')
  lines.push(id === 'upstash'
    ? 'Store level, 10,000 unique IPs, ops/sec, against a local Upstash-compatible REST front. @upstash/redis auto-pipelines by default, so with many calls in flight it batches commands into fewer HTTP requests; hitlimit sends one request per call.'
    : 'Store level, 10,000 unique IPs, ops/sec, 3-master Redis Cluster on the same machine, both through an ioredis Cluster client.')
  return lines.join('\n')
}

type GeneratorMap = Record<string, (data: OutputJson) => string>

const GENERATORS: GeneratorMap = {
  NOTE: generateNote,
  ROOT_SUMMARY: generateRootSummary,
  NODE_HERO: generateNodeHero,
  BUN_HERO: generateBunHero,
  NODE_STORE_TABLE: (d) => generateStoreTable(d, 'node'),
  BUN_STORE_TABLE: (d) => generateStoreTable(d, 'bun'),
  NODE_COMPETITOR_TABLE: (d) => generateCompetitorTable(d, 'node'),
  BUN_COMPETITOR_TABLE: (d) => generateCompetitorTable(d, 'bun'),
  COMPARISONS: generateComparisons,
  EXAMPLES: generateExamples,
  LLMS_FACTS: generateLlmsFacts,
  LLMS_BENCHMARKS: generateLlmsBenchmarks,
  // 2.0 suites; a file without these markers is left alone
  ALGORITHMS: generateAlgorithms,
  FEATURES: generateFeatures,
  UPSTASH: (d) => generateSuiteComparisons(d, 'upstash'),
  CLUSTER: (d) => generateSuiteComparisons(d, 'cluster'),
}

function updateReadme(filePath: string, data: OutputJson): void {
  if (!fs.existsSync(filePath)) {
    console.log(`  Skipping ${path.relative(ROOT, filePath)} (not found)`)
    return
  }
  let content = fs.readFileSync(filePath, 'utf-8')
  let count = 0
  for (const [marker, generator] of Object.entries(GENERATORS)) {
    const openTag = `<!-- BENCH:${marker} -->`
    const closeTag = `<!-- /BENCH:${marker} -->`
    let from = 0
    // A marker may appear more than once in a file
    while (true) {
      const openIdx = content.indexOf(openTag, from)
      if (openIdx === -1) break
      const closeIdx = content.indexOf(closeTag, openIdx)
      if (closeIdx === -1) break
      const generated = generator(data)
      content = `${content.slice(0, openIdx + openTag.length)}\n${generated}\n${content.slice(closeIdx)}`
      from = openIdx + openTag.length + generated.length + 2 + closeTag.length
      count++
    }
  }
  if (count > 0) {
    fs.writeFileSync(filePath, content, 'utf-8')
    console.log(`  Updated ${count} block(s) in ${path.relative(ROOT, filePath)}`)
  } else {
    console.log(`  No markers found in ${path.relative(ROOT, filePath)}`)
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function main(): void {
  console.log('Generating benchmark data...\n')

  const dirs = versionDirs()
  if (dirs.length === 0) throw new Error(`No version directories found in ${RESULTS_DIR}`)
  // BENCH_VERSION=2.0.0 picks results/v2.0.0/; otherwise the newest version folder
  const latest = process.env.BENCH_VERSION?.trim() ? `v${resultsVersion()}` : dirs[dirs.length - 1]
  if (!dirs.includes(latest)) throw new Error(`No results folder ${latest} in ${RESULTS_DIR}`)
  const results = loadResults(latest)
  console.log(`Loaded ${results.length} result files from ${latest}\n`)
  if (results.length === 0) throw new Error(`No usable result files in ${latest}`)

  let previous: Partial<OutputJson> | null = null
  if (fs.existsSync(OUTPUT_JSON)) {
    try {
      previous = JSON.parse(fs.readFileSync(OUTPUT_JSON, 'utf-8'))
    } catch {
      previous = null
    }
  }

  console.log('Measuring built packages...')
  const output = buildOutputJson(results, latest, previous)

  // --out=<file>: write the JSON there instead and leave the docs and READMEs untouched (a preview)
  const outArg = process.argv.find((a) => a.startsWith('--out='))
  const outFile = outArg ? path.resolve(outArg.slice('--out='.length)) : OUTPUT_JSON
  fs.mkdirSync(path.dirname(outFile), { recursive: true })
  fs.writeFileSync(outFile, JSON.stringify(output, null, 2) + '\n', 'utf-8')
  console.log(`\nWrote ${path.relative(ROOT, outFile)}`)
  for (const s of output.stores) {
    console.log(`  ${s.label.padEnd(12)} node: ${s.status.node.padEnd(13)} bun: ${s.status.bun}${s.statusNote ? `  (${s.statusNote})` : ''}`)
  }
  console.log(`  ${output.comparisons.length} head-to-head comparisons`)
  for (const suite of Object.values(output.suites)) {
    console.log(`  suite ${suite!.id}: ${suite!.resultFiles} files, ${suite!.variants.length} variants, ${suite!.comparisons.length} comparisons`)
  }
  for (const runtime of ['node', 'bun'] as Runtime[]) {
    const b = output.bundleSize[runtime]
    if (b) console.log(`  ${b.package}@${b.version}: dist/index.js ${formatBytes(b.indexJs.bytes)} (${formatBytes(b.indexJs.gzipBytes)} gzip), dist .js total ${formatBytes(b.distJs.bytes)} in ${b.distJs.files} files`)
  }

  if (outArg) {
    console.log('\n--out given: READMEs left untouched. README blocks this data would write:')
    for (const [marker, generator] of Object.entries(GENERATORS)) {
      if (['ALGORITHMS', 'FEATURES', 'UPSTASH', 'CLUSTER'].includes(marker)) console.log(`\n<!-- BENCH:${marker} -->\n${generator(output)}`)
    }
    return
  }

  console.log('\nUpdating READMEs...')
  for (const readme of README_FILES) updateReadme(readme, output)

  console.log('\nDone.')
}

main()
