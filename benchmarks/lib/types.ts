export interface ScenarioConfig {
  name: string
  description: string
  keys: string[]
}

export interface BenchmarkConfig {
  warmupIterations: number
  /** Minimum measured calls per run (rounded up to a whole number of batches) */
  iterations: number
  runs: number
  /** A timed batch is sized to last at least this long */
  targetBatchNs?: number
  maxBatchSize?: number
  concurrencyLevels?: number[]
  /** Written by BENCH_SMOKE=1 runs; such files are never published */
  smoke?: boolean
}

export interface ScenarioResult {
  description: string
  keys: number
  /** Median of runOpsPerSec */
  opsPerSec: number
  /** Throughput of each run */
  runOpsPerSec?: number[]
  /** (fastest run - slowest run) / median, in percent */
  spreadPct?: number
  /** Calls per timed batch. Latency figures are per-batch means when this is > 1 */
  batchSize?: number
  /** Network stores only: results with N calls in flight, keyed by N */
  concurrent?: Record<string, ConcurrentResult>
  latency: {
    avgNs: number
    p50Ns: number
    p95Ns: number
    p99Ns: number
    minNs: number
    maxNs: number
  }
  stdDev: number
  marginOfError: number
  memoryMB: number
}

export interface ConcurrentResult {
  opsPerSec: number
  runOpsPerSec: number[]
  spreadPct: number
  /** Per-call latency while N calls are in flight */
  latency: ScenarioResult['latency']
  stdDev: number
  marginOfError: number
}

/** One variant of a suite file (see runVariants in runner.ts) */
export interface VariantInfo {
  id: string
  label: string
  /** What the variant configures, in one line */
  setup: string
}

export interface BenchmarkOutput {
  /** Suite files only ('algorithms', 'features', 'cluster', 'upstash'); absent in the core matrix */
  suite?: string
  /** Suite files only: the variants, in run order. Scenario keys are "<variant id>/<scenario>" */
  variants?: VariantInfo[]
  benchmark: {
    framework: string
    library: string
    store: string
    runtime: string
  }
  environment: {
    runtimeVersion: string
    os: string
    arch: string
    cpu: string
    cpuCores: number
    memoryGB: number
    docker: boolean
  }
  versions: Record<string, string>
  config: BenchmarkConfig
  date: string
  scenarios: Record<string, ScenarioResult>
}
