import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execSync } from 'node:child_process'
import { scenarios } from './scenarios.js'
import type { BenchmarkConfig, BenchmarkOutput, ScenarioResult } from './types.js'

export interface RunOptions {
  framework: string
  library: string
  store: string
  runtime: 'node' | 'bun'
  versions: Record<string, string>
  fn: (key: string) => any
  isSync: boolean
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

export async function run(opts: RunOptions): Promise<void> {
  const { framework, library, store, runtime, versions, fn, isSync, cleanup } = opts
  const { warmupIterations, iterations, runs } = CONFIG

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

  for (let s = 0; s < scenarios.length; s++) {
    const scenario = scenarios[s]
    const keys = scenario.keys
    const keyCount = keys.length

    if (s > 0) await sleep(500)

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

    // Headline number: median of the per-run throughputs, so one noisy run
    // (GC pause, scheduler hiccup) cannot move it. spreadPct shows how far
    // apart the runs were; treat differences smaller than that as noise.
    const opsPerSec = Math.round(median(runOpsPerSec))
    const spreadPct = Math.round(((Math.max(...runOpsPerSec) - Math.min(...runOpsPerSec)) / opsPerSec) * 1000) / 10
    const stats = { opsPerSec, ...calcLatency(samples) }
    scenarioResults[scenario.name] = {
      description: scenario.description,
      keys: keyCount,
      memoryMB: Math.max(0, memoryMB),
      batchSize,
      runOpsPerSec,
      spreadPct,
      ...stats
    }

    console.log(`  ${scenario.name}: ${stats.opsPerSec.toLocaleString()} ops/sec ±${spreadPct}% across ${runs} runs (avg ${stats.latency.avgNs}ns, p99 ${stats.latency.p99Ns}ns, batch ${batchSize})`)
  }

  const output: BenchmarkOutput = {
    benchmark: { framework, library, store, runtime },
    environment,
    versions,
    config: { ...CONFIG, targetBatchNs: TARGET_BATCH_NS, maxBatchSize: MAX_BATCH_SIZE },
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
