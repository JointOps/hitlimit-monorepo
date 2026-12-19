import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execSync } from 'node:child_process'
import { scenarios, blockedScenario, customKeyScenario } from './scenarios.js'
import type { BenchmarkConfig, BenchmarkOutput, ConcurrentResult, ScenarioResult } from './types.js'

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
  cleanup?: () => void | Promise<void>
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

const CONFIG: BenchmarkConfig = {
  warmupIterations: 5000,
  iterations: 50000,
  runs: 5
}

const TARGET_BATCH_NS = 100_000
const MAX_BATCH_SIZE = 1000

// Stores that answer over a socket. One-at-a-time timing of these measures the
// network round-trip; real servers issue the calls concurrently, so they are
// also measured with this many calls in flight.
const NETWORK_STORES = new Set(['redis', 'valkey', 'dragonfly', 'kividb', 'postgres', 'mongodb', 'mysql'])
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
async function measureSerial(fn: (key: string) => any, isSync: boolean, keys: string[]): Promise<Measured> {
  const { warmupIterations, iterations, runs } = CONFIG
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
async function measureConcurrent(fn: (key: string) => Promise<any>, keys: string[], concurrency: number): Promise<ConcurrentResult> {
  const { iterations, runs } = CONFIG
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

function report(name: string, r: Measured): void {
  console.log(`  ${name}: ${r.opsPerSec.toLocaleString()} ops/sec ±${r.spreadPct}% across ${CONFIG.runs} runs (avg ${r.latency.avgNs}ns, p99 ${r.latency.p99Ns}ns, batch ${r.batchSize})`)
  for (const [level, c] of Object.entries(r.concurrent ?? {})) {
    console.log(`    ${level} in flight: ${c.opsPerSec.toLocaleString()} ops/sec ±${c.spreadPct}% (p50 ${c.latency.p50Ns}ns, p99 ${c.latency.p99Ns}ns)`)
  }
}

export async function run(opts: RunOptions): Promise<void> {
  const { framework, library, store, runtime, versions, fn, isSync, cleanup } = opts
  const benchmarksDir = path.resolve(new URL('.', import.meta.url).pathname, '..')
  const version = fs.readFileSync(path.resolve(benchmarksDir, '..', 'VERSION'), 'utf-8').trim()

  const environment = {
    runtimeVersion: getRuntimeVersion(),
    os: getOSString(),
    arch: os.arch(),
    cpu: os.cpus()[0].model,
    cpuCores: os.cpus().length,
    memoryGB: Math.round(os.totalmem() / 1024 / 1024 / 1024),
    docker: detectDocker()
  }

  const scenarioResults: Record<string, ScenarioResult> = {}

  console.log(`\n${library} | ${store} | ${framework} | ${runtime}`)
  console.log('─'.repeat(50))

  const measureConcurrency = !isSync && NETWORK_STORES.has(store)

  for (let s = 0; s < scenarios.length; s++) {
    const scenario = scenarios[s]
    if (s > 0) await sleep(500)

    const result = await measureSerial(fn, isSync, scenario.keys)
    if (measureConcurrency) {
      result.concurrent = {}
      for (const level of CONCURRENCY_LEVELS) {
        await sleep(200)
        result.concurrent[level] = await measureConcurrent(fn, scenario.keys, level)
      }
    }
    scenarioResults[scenario.name] = { description: scenario.description, ...result }
    report(scenario.name, result)
  }

  if (opts.customKey) {
    await sleep(500)
    const result = await measureSerial(opts.customKey.fn, opts.customKey.isSync, customKeyScenario.keys)
    scenarioResults[customKeyScenario.name] = { description: customKeyScenario.description, ...result }
    report(customKeyScenario.name, result)
  }

  if (opts.blocked) {
    const { fn: blockedFn, isSync: blockedIsSync } = opts.blocked
    const keys = blockedScenario.keys
    await sleep(500)

    // Take every key over its limit of 1, then prove the next call is rejected.
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 0; i < keys.length; i++) await blockedFn(keys[i])
    }
    for (let i = 0; i < keys.length; i += 97) {
      if ((await blockedFn(keys[i])) !== true) {
        throw new Error(`${library}/${store}/${framework}: blocked.fn did not report a rejected request for an over-limit key`)
      }
    }

    const result = await measureSerial(blockedFn, blockedIsSync, keys)
    scenarioResults[blockedScenario.name] = { description: blockedScenario.description, ...result }
    report(blockedScenario.name, result)
  }

  const output: BenchmarkOutput = {
    benchmark: { framework, library, store, runtime },
    environment,
    versions,
    config: { ...CONFIG, targetBatchNs: TARGET_BATCH_NS, maxBatchSize: MAX_BATCH_SIZE, ...(measureConcurrency ? { concurrencyLevels: CONCURRENCY_LEVELS } : {}) },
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
