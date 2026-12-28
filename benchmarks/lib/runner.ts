import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execSync } from 'node:child_process'
import { scenarios, blockedScenario, customKeyScenario } from './scenarios.js'
import { resultsVersion, versionOverridden } from './version.js'
import type { BenchmarkConfig, BenchmarkOutput, ConcurrentResult, ScenarioConfig, ScenarioResult, VariantInfo } from './types.js'

export interface RunOptions {
  framework: string
  library: string
  store: string
  runtime: 'node' | 'bun'
  versions: Record<string, string>
  fn: (key: string) => any
  isSync: boolean
  /**
   * The same library set up with a limit of 1, used for the "blocked" scenario.
   * fn must return (or resolve to) true when the request was rejected, handling a
   * rejection the way an application would (e.g. catching the library's error).
   * The runner checks this before measuring, so a misconfigured benchmark fails
   * instead of silently timing the allowed path.
   */
  blocked?: {
    fn: (key: string) => boolean | Promise<boolean>
    isSync: boolean
  }
  /**
   * The same limiter keyed by a function the application supplies (an API key
   * read from a request header) instead of the library's default key.
   */
  customKey?: {
    fn: (key: string) => any
    isSync: boolean
  }
  /** Calls per run (default 50,000). Lowered for slow stores so a file stays within minutes. */
  iterations?: number
  /** Scenarios measured one call at a time only, on a store that is otherwise also measured concurrently */
  serialOnly?: string[]
  cleanup?: () => void | Promise<void>
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

// BENCH_SMOKE=1: a few thousand calls, two runs. Only to check that a benchmark file
// works (e.g. with BENCH_FROM_SRC=1 before a build); the numbers mean nothing.
const SMOKE = process.env.BENCH_SMOKE === '1'

const CONFIG: BenchmarkConfig = SMOKE
  ? { warmupIterations: 500, iterations: 2000, runs: 2 }
  : { warmupIterations: 5000, iterations: 50000, runs: 5 }

const TARGET_BATCH_NS = 100_000
const MAX_BATCH_SIZE = 1000

// Stores that answer over a socket. One-at-a-time timing of these measures the
// network round-trip; real servers issue the calls concurrently, so they are
// also measured with this many calls in flight.
const NETWORK_STORES = new Set(['redis', 'valkey', 'dragonfly', 'kividb', 'postgres', 'mongodb', 'mysql', 'redis-cluster', 'upstash', 'memcached', 'dynamodb', 'etcd'])
const CONCURRENCY_LEVELS = [16, 64]

function now(): number {
  if (typeof (globalThis as any).Bun !== 'undefined') {
    return (globalThis as any).Bun.nanoseconds()
  }
  return Number(process.hrtime.bigint())
}

function forceGC(): void {
  if (typeof (globalThis as any).Bun !== 'undefined') {
    (globalThis as any).Bun.gc(true)
  } else {
    (globalThis as any).gc?.()
  }
}

function getOSString(): string {
  const platform = os.platform()
  if (platform === 'darwin') {
    try {
      const version = execSync('/usr/bin/sw_vers -productVersion', { encoding: 'utf-8' }).trim()
      return `macOS ${version}`
    } catch {
      return `darwin ${os.release()}`
    }
  }
  if (platform === 'linux') return `Linux ${os.release()}`
  if (platform === 'win32') return `Windows ${os.release()}`
  return `${platform} ${os.release()}`
}

function detectDocker(): boolean {
  try {
    fs.accessSync('/.dockerenv')
    return true
  } catch {
    return false
  }
}

function getRuntimeVersion(): string {
  if (typeof (globalThis as any).Bun !== 'undefined') {
    return (globalThis as any).Bun.version
  }
  return process.version
}

function getEnvironment(): BenchmarkOutput['environment'] {
  return {
    runtimeVersion: getRuntimeVersion(),
    os: getOSString(),
    arch: os.arch(),
    cpu: os.cpus()[0].model,
    cpuCores: os.cpus().length,
    memoryGB: Math.round(os.totalmem() / 1024 / 1024 / 1024),
    docker: detectDocker()
  }
}

// Each sample is the mean ns/op of one timed batch. With batchSize 1 the
// percentiles are true per-call latencies; with larger batches they describe
// batch means, which is the only honest thing to report for calls that are
// shorter than a few clock ticks.
function calcLatency(samples: Float64Array): Pick<ScenarioResult, 'latency' | 'stdDev' | 'marginOfError'> {
  const sorted = Array.from(samples).sort((a, b) => a - b)
  const n = sorted.length

  let sum = 0
  for (let i = 0; i < n; i++) sum += sorted[i]
  const avg = sum / n

  let varianceSum = 0
  for (let i = 0; i < n; i++) {
    const diff = sorted[i] - avg
    varianceSum += diff * diff
  }
  const stdDev = Math.sqrt(varianceSum / n)

  return {
    latency: {
      avgNs: Math.round(avg),
      p50Ns: Math.round(sorted[Math.floor(n * 0.50)]),
      p95Ns: Math.round(sorted[Math.floor(n * 0.95)]),
      p99Ns: Math.round(sorted[Math.floor(n * 0.99)]),
      minNs: Math.round(sorted[0]),
      maxNs: Math.round(sorted[n - 1])
    },
    stdDev: Math.round(stdDev * 100) / 100,
    marginOfError: Math.round((1.96 * stdDev / Math.sqrt(n)) * 100) / 100
  }
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = sorted.length >> 1
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

// Pick how many calls go into one timed batch so a batch lasts at least
// TARGET_BATCH_NS. Timing single calls is wrong for fast paths: the clock
// ticks every ~42ns on Apple Silicon and reading it costs about as much as a
// memory-store hit, so per-call numbers measure the timer, not the limiter.
function pickBatchSize(nsPerOp: number): number {
  const size = Math.ceil(TARGET_BATCH_NS / Math.max(1, nsPerOp))
  return Math.min(MAX_BATCH_SIZE, Math.max(1, size))
}

type Measured = Omit<ScenarioResult, 'description'>

function summarizeRuns(runOpsPerSec: number[]): { opsPerSec: number; spreadPct: number } {
  // Headline number: median of the per-run throughputs, so one noisy run
  // (GC pause, scheduler hiccup) cannot move it. spreadPct shows how far
  // apart the runs were; treat differences smaller than that as noise.
  const opsPerSec = Math.round(median(runOpsPerSec))
  const spreadPct = Math.round(((Math.max(...runOpsPerSec) - Math.min(...runOpsPerSec)) / opsPerSec) * 1000) / 10
  return { opsPerSec, spreadPct }
}

// One call at a time, timed in batches.
async function measureSerial(fn: (key: string) => any, isSync: boolean, keys: string[], config: BenchmarkConfig = CONFIG): Promise<Measured> {
  const { warmupIterations, iterations, runs } = config
  const keyCount = keys.length

  // Warmup — not reported, but timed as a whole to size the batches
  const warmupStart = now()
  if (isSync) {
    for (let i = 0; i < warmupIterations; i++) {
      fn(keys[i % keyCount])
    }
  } else {
    for (let i = 0; i < warmupIterations; i++) {
      await fn(keys[i % keyCount])
    }
  }
  const batchSize = pickBatchSize((now() - warmupStart) / warmupIterations)
  const batchesPerRun = Math.ceil(iterations / batchSize)
  const opsPerRun = batchesPerRun * batchSize

  forceGC()
  const memBefore = process.memoryUsage().heapUsed

  const samples = new Float64Array(batchesPerRun * runs)
  const runOpsPerSec: number[] = []
  let sampleIndex = 0

  for (let r = 0; r < runs; r++) {
    forceGC()
    if (r > 0) await sleep(200)

    let i = 0
    let runNs = 0
    if (isSync) {
      for (let b = 0; b < batchesPerRun; b++) {
        const start = now()
        for (let j = 0; j < batchSize; j++) {
          fn(keys[i++ % keyCount])
        }
        const elapsed = now() - start
        runNs += elapsed
        samples[sampleIndex++] = elapsed / batchSize
      }
    } else {
      for (let b = 0; b < batchesPerRun; b++) {
        const start = now()
        for (let j = 0; j < batchSize; j++) {
          await fn(keys[i++ % keyCount])
        }
        const elapsed = now() - start
        runNs += elapsed
        samples[sampleIndex++] = elapsed / batchSize
      }
    }
    runOpsPerSec.push(Math.round(opsPerRun / (runNs / 1e9)))
  }

  const memAfter = process.memoryUsage().heapUsed
  const memoryMB = Math.round(((memAfter - memBefore) / 1024 / 1024) * 100) / 100

  return {
    keys: keyCount,
    memoryMB: Math.max(0, memoryMB),
    batchSize,
    runOpsPerSec,
    ...summarizeRuns(runOpsPerSec),
    ...calcLatency(samples)
  }
}

// `concurrency` calls in flight at all times. Throughput is calls / wall time;
// latency is timed per call, which is fine here because these calls take
// microseconds, not nanoseconds.
async function measureConcurrent(fn: (key: string) => Promise<any>, keys: string[], concurrency: number, config: BenchmarkConfig = CONFIG): Promise<ConcurrentResult> {
  const { iterations, runs } = config
  const keyCount = keys.length
  const samples = new Float64Array(iterations * runs)
  const runOpsPerSec: number[] = []
  let sampleIndex = 0

  for (let r = 0; r < runs; r++) {
    forceGC()
    if (r > 0) await sleep(200)

    let next = 0
    const worker = async () => {
      while (next < iterations) {
        const key = keys[next++ % keyCount]
        const start = now()
        await fn(key)
        samples[sampleIndex++] = now() - start
      }
    }

    const runStart = now()
    await Promise.all(Array.from({ length: concurrency }, worker))
    runOpsPerSec.push(Math.round(iterations / ((now() - runStart) / 1e9)))
  }

  return { runOpsPerSec, ...summarizeRuns(runOpsPerSec), ...calcLatency(samples.subarray(0, sampleIndex)) }
}

function report(name: string, r: Measured, runs = CONFIG.runs): void {
  console.log(`  ${name}: ${r.opsPerSec.toLocaleString()} ops/sec ±${r.spreadPct}% across ${runs} runs (avg ${r.latency.avgNs}ns, p99 ${r.latency.p99Ns}ns, batch ${r.batchSize})`)
  for (const [level, c] of Object.entries(r.concurrent ?? {})) {
    console.log(`    ${level} in flight: ${c.opsPerSec.toLocaleString()} ops/sec ±${c.spreadPct}% (p50 ${c.latency.p50Ns}ns, p99 ${c.latency.p99Ns}ns)`)
  }
}

// Take every key over its limit of 1, prove the next call is rejected, then time the rejection path.
async function measureBlocked(
  blockedFn: (key: string) => boolean | Promise<boolean>,
  isSync: boolean,
  label: string,
  config: BenchmarkConfig = CONFIG
): Promise<Measured> {
  const keys = blockedScenario.keys
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < keys.length; i++) await blockedFn(keys[i])
  }
  for (let i = 0; i < keys.length; i += 97) {
    if ((await blockedFn(keys[i])) !== true) {
      throw new Error(`${label}: blocked.fn did not report a rejected request for an over-limit key`)
    }
  }
  return measureSerial(blockedFn, isSync, keys, config)
}

/**
 * With BENCH_VERSION set, the hitlimit packages are recorded under that version: the
 * run measures the working tree that will be released as it, whatever package.json
 * says before the bump.
 */
function recordedVersions(versions: Record<string, string>): Record<string, string> {
  const out = { ...versions }
  if (versionOverridden()) for (const k of ['hitlimit', 'hitlimit-bun']) if (k in out) out[k] = resultsVersion()
  // Loaded from packages/*/src (lib/pkg.ts): marked so these files are never published
  if (process.env.BENCH_FROM_SRC === '1') out.source = 'src'
  return out
}

export async function run(opts: RunOptions): Promise<void> {
  const { framework, library, store, runtime, versions, fn, isSync, cleanup } = opts
  const benchmarksDir = path.resolve(new URL('.', import.meta.url).pathname, '..')
  const version = resultsVersion()

  const environment = getEnvironment()

  const scenarioResults: Record<string, ScenarioResult> = {}

  console.log(`\n${library} | ${store} | ${framework} | ${runtime}`)
  console.log('─'.repeat(50))

  const measureConcurrency = !isSync && NETWORK_STORES.has(store)
  const config: BenchmarkConfig = { ...CONFIG, ...(opts.iterations && !SMOKE ? { iterations: opts.iterations } : {}) }

  for (let s = 0; s < scenarios.length; s++) {
    const scenario = scenarios[s]
    if (s > 0) await sleep(500)

    const result = await measureSerial(fn, isSync, scenario.keys, config)
    if (measureConcurrency && !opts.serialOnly?.includes(scenario.name)) {
      result.concurrent = {}
      for (const level of CONCURRENCY_LEVELS) {
        await sleep(200)
        result.concurrent[level] = await measureConcurrent(fn, scenario.keys, level, config)
      }
    }
    scenarioResults[scenario.name] = { description: scenario.description, ...result }
    report(scenario.name, result)
  }

  if (opts.customKey) {
    await sleep(500)
    const result = await measureSerial(opts.customKey.fn, opts.customKey.isSync, customKeyScenario.keys, config)
    scenarioResults[customKeyScenario.name] = { description: customKeyScenario.description, ...result }
    report(customKeyScenario.name, result)
  }

  if (opts.blocked) {
    await sleep(500)
    const result = await measureBlocked(opts.blocked.fn, opts.blocked.isSync, `${library}/${store}/${framework}`, config)
    scenarioResults[blockedScenario.name] = { description: blockedScenario.description, ...result }
    report(blockedScenario.name, result)
  }

  const output: BenchmarkOutput = {
    benchmark: { framework, library, store, runtime },
    environment,
    versions: recordedVersions(versions),
    config: { ...config, ...(SMOKE ? { smoke: true } : {}), targetBatchNs: TARGET_BATCH_NS, maxBatchSize: MAX_BATCH_SIZE, ...(measureConcurrency ? { concurrencyLevels: CONCURRENCY_LEVELS } : {}) },
    date: new Date().toISOString(),
    scenarios: scenarioResults
  }

  const resultsDir = path.resolve(benchmarksDir, 'results', `v${version}`)
  fs.mkdirSync(resultsDir, { recursive: true })

  const filename = `${runtime}-${framework}-${library}-${store}.json`
  const filepath = path.resolve(resultsDir, filename)
  fs.writeFileSync(filepath, JSON.stringify(output, null, 2) + '\n')

  console.log(`\n  → ${filepath}\n`)

  if (cleanup) await cleanup()
}

// ---------------------------------------------------------------------------
// Suites: one library on one store and entry point, measured in several variants
// (an algorithm, a feature switched on). Written as
//   results/v<version>/<runtime>-<suite>-<framework>-<library>-<store>.json
// with scenarios keyed "<variant>/<scenario>", e.g. "sliding-window/multi-ip-10k".
// The file carries `suite` and `variants` at the top level; files without `suite`
// are the core framework x store matrix.
// ---------------------------------------------------------------------------

export interface Variant {
  /** Stable id, used in scenario keys: "fixed-window", "sliding-window", "cost", ... */
  id: string
  label: string
  /** What this variant configures, in one line (stored in the result file) */
  setup: string
  fn: (key: string) => any
  /** Omit to detect it: one probe call, sync if it does not return a promise */
  isSync?: boolean
  /** Same as RunOptions.blocked, for this variant */
  blocked?: { fn: (key: string) => boolean | Promise<boolean>; isSync?: boolean }
  cleanup?: () => void | Promise<void>
}

export interface SuiteOptions {
  /** 'algorithms' | 'features' | 'cluster' | 'upstash' */
  suite: string
  framework: string
  library: string
  store: string
  runtime: 'node' | 'bun'
  versions: Record<string, string>
  variants: Variant[]
  /** Scenario names to run (default: single-ip, multi-ip-1k, multi-ip-10k) */
  scenarios?: string[]
  /** Calls per run (default 50,000). Lowered for slow stores so a file stays within minutes. */
  iterations?: number
  cleanup?: () => void | Promise<void>
}

// A TEST-NET address that no scenario uses, for the one call that detects sync/async
const PROBE_KEY = '203.0.113.7'

function isThenable(v: unknown): v is PromiseLike<unknown> {
  return v !== null && (typeof v === 'object' || typeof v === 'function') && typeof (v as any).then === 'function'
}

async function detectSync(fn: (key: string) => any): Promise<boolean> {
  const r = fn(PROBE_KEY)
  if (isThenable(r)) {
    await r
    return false
  }
  return true
}

export async function runVariants(opts: SuiteOptions): Promise<void> {
  const { suite, framework, library, store, runtime, versions, variants } = opts
  const benchmarksDir = path.resolve(new URL('.', import.meta.url).pathname, '..')
  const version = resultsVersion()
  const config: BenchmarkConfig = { ...CONFIG, ...(opts.iterations && !SMOKE ? { iterations: opts.iterations } : {}) }
  const wanted = opts.scenarios ?? scenarios.map((s) => s.name)
  const chosen: ScenarioConfig[] = wanted.map((name) => {
    const found = scenarios.find((s) => s.name === name)
    if (!found) throw new Error(`Unknown scenario ${name}`)
    return found
  })

  console.log(`\n${library} | ${store} | ${framework} | ${runtime} | ${suite}: ${variants.map((v) => v.id).join(', ')}`)
  console.log('─'.repeat(50))

  const scenarioResults: Record<string, ScenarioResult> = {}
  let anyConcurrent = false

  for (let v = 0; v < variants.length; v++) {
    const variant = variants[v]
    if (v > 0) await sleep(500)
    const isSync = variant.isSync ?? (await detectSync(variant.fn))
    const measureConcurrency = !isSync && NETWORK_STORES.has(store)
    anyConcurrent ||= measureConcurrency
    console.log(`  [${variant.id}] ${variant.setup}${isSync ? ' (sync)' : ''}`)

    for (let s = 0; s < chosen.length; s++) {
      const scenario = chosen[s]
      if (s > 0) await sleep(500)
      const result = await measureSerial(variant.fn, isSync, scenario.keys, config)
      if (measureConcurrency) {
        result.concurrent = {}
        for (const level of CONCURRENCY_LEVELS) {
          await sleep(200)
          result.concurrent[level] = await measureConcurrent(variant.fn, scenario.keys, level, config)
        }
      }
      const name = `${variant.id}/${scenario.name}`
      scenarioResults[name] = { description: `${variant.label}: ${scenario.description}`, ...result }
      report(name, result, config.runs)
    }

    if (variant.blocked) {
      await sleep(500)
      const blockedIsSync = variant.blocked.isSync ?? (await detectSync(variant.blocked.fn))
      const result = await measureBlocked(variant.blocked.fn, blockedIsSync, `${library}/${store}/${framework}/${variant.id}`, config)
      const name = `${variant.id}/${blockedScenario.name}`
      scenarioResults[name] = { description: `${variant.label}: ${blockedScenario.description}`, ...result }
      report(name, result, config.runs)
    }

    if (variant.cleanup) await variant.cleanup()
  }

  const variantInfo: VariantInfo[] = variants.map((v) => ({ id: v.id, label: v.label, setup: v.setup }))
  const output: BenchmarkOutput = {
    benchmark: { framework, library, store, runtime },
    suite,
    variants: variantInfo,
    environment: getEnvironment(),
    versions: recordedVersions(versions),
    config: { ...config, ...(SMOKE ? { smoke: true } : {}), targetBatchNs: TARGET_BATCH_NS, maxBatchSize: MAX_BATCH_SIZE, ...(anyConcurrent ? { concurrencyLevels: CONCURRENCY_LEVELS } : {}) },
    date: new Date().toISOString(),
    scenarios: scenarioResults
  }

  const resultsDir = path.resolve(benchmarksDir, 'results', `v${version}`)
  fs.mkdirSync(resultsDir, { recursive: true })
  const filepath = path.resolve(resultsDir, `${runtime}-${suite}-${framework}-${library}-${store}.json`)
  fs.writeFileSync(filepath, JSON.stringify(output, null, 2) + '\n')
  console.log(`\n  → ${filepath}\n`)

  if (opts.cleanup) await opts.cleanup()
}
