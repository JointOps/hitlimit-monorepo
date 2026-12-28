import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import readline from 'node:readline'
import { execSync, spawn } from 'node:child_process'
import * as p from '@clack/prompts'
import pc from 'picocolors'
import { resultsVersion } from './lib/version.js'

// ── Types ───────────────────────────────────────────────────

interface CliFlags {
  skipExisting: boolean
  noCompetitors: boolean
  /** Filters for `passes` and `results`: comma-separated names */
  stores?: string[]
  libs?: string[]
  frameworks?: string[]
  runtimes?: string[]
  /** `passes`: an extended regex on the file path, instead of the filters above */
  only?: string
  /** `passes`: delete the matching results first, so they are measured again */
  fresh: boolean
  dryRun: boolean
  yes: boolean
  noBuild: boolean
}

const defaultFlags = (): CliFlags => ({ skipExisting: false, noCompetitors: false, fresh: false, dryRun: false, yes: false, noBuild: false })

interface ScenarioResult {
  opsPerSec: number
  [key: string]: any
}

interface BenchmarkResult {
  benchmark: { framework: string; library: string; store: string; runtime: string }
  scenarios: Record<string, ScenarioResult>
}

// ── Constants ───────────────────────────────────────────────

const REPO_ROOT = path.resolve(new URL('.', import.meta.url).pathname, '..')
const BENCH_DIR = path.resolve(REPO_ROOT, 'benchmarks')
const RESULTS_DIR = path.resolve(BENCH_DIR, 'results')
const COMPOSE_FILE = path.resolve(REPO_ROOT, 'docker-compose.yml')
const COMPOSE = `docker compose -f "${COMPOSE_FILE}"`

// BENCH_VERSION=2.0.0 files the run under results/v2.0.0/ before the VERSION file is bumped
const VERSION = resultsVersion()
const VERSION_DIR = path.resolve(RESULTS_DIR, `v${VERSION}`)

const ALL_STORES = ['memory', 'sqlite', 'redis', 'postgres', 'valkey', 'dragonfly', 'kividb', 'mongodb', 'mysql', 'redis-cluster', 'upstash', 'memcached', 'dynamodb', 'etcd'] as const
const DOCKER_STORES = ['redis', 'postgres', 'valkey', 'dragonfly', 'kividb', 'mongodb', 'mysql', 'redis-cluster', 'upstash', 'memcached', 'dynamodb', 'etcd'] as const
const LOCAL_STORES = ['memory', 'sqlite'] as const
const NODE_FRAMEWORKS = ['store', 'express', 'fastify', 'hono', 'nestjs'] as const
const BUN_FRAMEWORKS = ['store', 'bun-serve', 'elysia', 'hono'] as const
// Suites: <runtime>/<suite>/<framework>/<library>/<store>.ts, one library measured in
// several variants (algorithms, 2.0 options). They run after the core files of the same store.
const SUITES = ['algorithms', 'features', 'cluster', 'upstash'] as const

// docker compose profiles each store needs (the Upstash REST front stores into the redis service)
const STORE_PROFILES: Record<string, string[]> = {
  'redis-cluster': ['cluster'],
  upstash: ['redis', 'upstash'],
}
type Store = (typeof ALL_STORES)[number]
type Runtime = 'node' | 'bun'

// ── Shell helpers ───────────────────────────────────────────

function exec(cmd: string, opts?: { cwd?: string; silent?: boolean }): string {
  return execSync(cmd, {
    cwd: opts?.cwd ?? REPO_ROOT,
    encoding: 'utf-8',
    stdio: opts?.silent ? 'pipe' : 'inherit',
  }) as string
}

function execSafe(cmd: string, opts?: { cwd?: string }): boolean {
  try {
    execSync(cmd, { cwd: opts?.cwd ?? REPO_ROOT, stdio: 'pipe', encoding: 'utf-8' })
    return true
  } catch {
    return false
  }
}

// ── Docker management ───────────────────────────────────────

function needsDocker(store: string): boolean {
  return store !== 'memory' && store !== 'sqlite'
}

function startStore(store: string): void {
  if (!needsDocker(store)) return
  const timeout = store === 'mysql' ? 120 : 60
  const s = p.spinner()
  s.start(`Starting ${store}...`)
  try {
    const profiles = (STORE_PROFILES[store] ?? [store]).map((p) => `--profile ${p}`).join(' ')
    exec(`${COMPOSE} ${profiles} up -d --wait --wait-timeout ${timeout}`, { silent: true })
    s.stop(pc.green(`${store} ready`))
  } catch {
    s.stop(pc.red(`Failed to start ${store}`))
    p.log.error('Is Docker running?')
    process.exit(1)
  }
}

function stopStore(store: string): void {
  if (!needsDocker(store)) return
  const s = p.spinner()
  s.start(`Stopping ${store}...`)
  execSafe(`${COMPOSE} ${(STORE_PROFILES[store] ?? [store]).map((p) => `--profile ${p}`).join(' ')} down`)
  s.stop(pc.dim(`${store} stopped`))
}

function stopAll(): void {
  execSafe(`${COMPOSE} --profile all --profile cluster down --remove-orphans`)
}

function cleanStore(store: string): void {
  switch (store) {
    case 'redis':
    case 'upstash':
      execSafe('docker exec hitlimit-redis redis-cli FLUSHDB'); break
    case 'redis-cluster':
      for (const port of [7000, 7001, 7002]) execSafe(`docker exec hitlimit-redis-cluster redis-cli -p ${port} FLUSHALL`)
      break
    case 'postgres':
      execSafe("docker exec hitlimit-postgres psql -U hitlimit -d hitlimit_test -c 'DROP SCHEMA public CASCADE; CREATE SCHEMA public;'"); break
    case 'valkey':
      execSafe('docker exec hitlimit-valkey valkey-cli FLUSHDB'); break
    case 'dragonfly':
      execSafe('docker exec hitlimit-dragonfly redis-cli FLUSHDB'); break
    case 'kividb':
      // The KiviDB image is distroless (no redis-cli inside), so flush through a client.
      execSafe('pnpm --filter hitlimit-benchmarks clean:kividb'); break
    case 'mongodb':
      execSafe("docker exec hitlimit-mongodb mongosh hitlimit_test --eval 'db.dropDatabase()'"); break
    case 'mysql':
      execSafe('docker exec hitlimit-mysql mysqladmin -uhitlimit -phitlimit drop hitlimit_test -f')
      execSafe('docker exec hitlimit-mysql mysqladmin -uhitlimit -phitlimit create hitlimit_test')
      break
  }
}

// ── Results tracking ────────────────────────────────────────

function countResults(dir?: string): number {
  const d = dir ?? VERSION_DIR
  if (!fs.existsSync(d)) return 0
  return fs.readdirSync(d).filter(f => f.endsWith('.json')).length
}

function resultExists(name: string): boolean {
  return fs.existsSync(path.resolve(VERSION_DIR, `${name}.json`))
}

function getVersionDirs(): Array<{ version: string; count: number; isCurrent: boolean }> {
  if (!fs.existsSync(RESULTS_DIR)) return []
  return fs.readdirSync(RESULTS_DIR, { withFileTypes: true })
    .filter(d => d.isDirectory() && d.name.startsWith('v'))
    .map(d => ({
      version: d.name,
      count: countResults(path.resolve(RESULTS_DIR, d.name)),
      isCurrent: d.name === `v${VERSION}`,
    }))
    .sort((a, b) => compareSemver(a.version, b.version))
}

// ── Competitor discovery ────────────────────────────────────

function findCompetitors(runtime: Runtime, framework: string, store: string): string[] {
  const baseDir = path.resolve(BENCH_DIR, runtime, framework)
  if (!fs.existsSync(baseDir)) return []
  return fs.readdirSync(baseDir, { withFileTypes: true })
    .filter(d => d.isDirectory() && d.name !== 'hitlimit')
    .filter(d => fs.existsSync(path.resolve(baseDir, d.name, `${store}.ts`)))
    .map(d => d.name)
}

// ── Benchmark runner ────────────────────────────────────────

function runBench(runtime: Runtime, file: string): void {
  const fullPath = path.resolve(BENCH_DIR, file)
  if (!fs.existsSync(fullPath)) return

  p.log.info(pc.dim(`Running: ${file}`))
  const startMs = Date.now()
  try {
    if (runtime === 'node') {
      execSync(`npx tsx "${fullPath}"`, {
        cwd: BENCH_DIR,
        stdio: 'inherit',
        env: { ...process.env, NODE_OPTIONS: '--expose-gc' },
      })
    } else {
      execSync(`bun "${fullPath}"`, { cwd: BENCH_DIR, stdio: 'inherit' })
    }
    // A file that cannot reach its store says so and ends without an error
    const result = path.resolve(VERSION_DIR, resultNameOf(file))
    if (!fs.existsSync(result) || fs.statSync(result).mtimeMs < startMs - 1000) throw new Error('no result')
  } catch {
    p.log.warn(pc.yellow(`Benchmark failed: ${file}`))
    // Carry on with the rest, but let the command (and a CI job) end as failed
    process.exitCode = 1
  }
}

function runStoreBenchmarks(store: string, flags: CliFlags): number {
  let count = 0
  const runtimes: Array<{ runtime: Runtime; frameworks: readonly string[] }> = [
    { runtime: 'node', frameworks: NODE_FRAMEWORKS },
    { runtime: 'bun', frameworks: BUN_FRAMEWORKS },
  ]

  for (const { runtime, frameworks } of runtimes) {
    for (const fw of frameworks) {
      const file = `${runtime}/${fw}/hitlimit/${store}.ts`
      const resultName = `${runtime}-${fw}-hitlimit-${store}`

      if (!fs.existsSync(path.resolve(BENCH_DIR, file))) continue

      if (flags.skipExisting && resultExists(resultName)) {
        p.log.info(pc.dim(`Skip (exists): ${resultName}`))
        continue
      }

      runBench(runtime, file)
      count++

      if (!flags.noCompetitors) {
        const competitors = findCompetitors(runtime, fw, store)
        for (const comp of competitors) {
          if (needsDocker(store)) cleanStore(store)
          runBench(runtime, `${runtime}/${fw}/${comp}/${store}.ts`)
          count++
        }
      }
    }
  }

  count += runSuiteBenchmarks(store, flags)
  return count
}

// Suite files for one store: hitlimit first, then any competitor, both runtimes
function runSuiteBenchmarks(store: string, flags: CliFlags): number {
  let count = 0
  for (const runtime of ['node', 'bun'] as Runtime[]) {
    for (const suite of SUITES) {
      const suiteDir = path.resolve(BENCH_DIR, runtime, suite)
      if (!fs.existsSync(suiteDir)) continue
      for (const fw of fs.readdirSync(suiteDir).sort()) {
        const libs = fs.existsSync(path.resolve(suiteDir, fw)) && fs.statSync(path.resolve(suiteDir, fw)).isDirectory()
          ? fs.readdirSync(path.resolve(suiteDir, fw)).sort((a, b) => (a === 'hitlimit' ? -1 : b === 'hitlimit' ? 1 : a.localeCompare(b)))
          : []
        for (const lib of libs) {
          if (lib !== 'hitlimit' && flags.noCompetitors) continue
          const file = `${runtime}/${suite}/${fw}/${lib}/${store}.ts`
          if (!fs.existsSync(path.resolve(BENCH_DIR, file))) continue
          const resultName = `${runtime}-${suite}-${fw}-${lib}-${store}`
          if (flags.skipExisting && resultExists(resultName)) {
            p.log.info(pc.dim(`Skip (exists): ${resultName}`))
            continue
          }
          if (needsDocker(store)) cleanStore(store)
          runBench(runtime, file)
          count++
        }
      }
    }
  }
  return count
}

// ── Build step ──────────────────────────────────────────────

function buildPackages(): void {
  const s = p.spinner()
  s.start('Building packages...')
  // build:node = types + hitlimit; build:bun = hitlimit-bun (not in the pnpm workspace,
  // so the root `pnpm build` does not rebuild it and the Bun files would measure an old dist)
  try {
    exec('pnpm build:node --silent && pnpm build:bun', { silent: true })
    s.stop(pc.green('Packages built'))
  } catch {
    s.stop(pc.yellow('Retrying build (verbose)...'))
    exec('pnpm build:node && pnpm build:bun')
  }
}

// ── Timing ──────────────────────────────────────────────────

function formatElapsed(startMs: number): string {
  const elapsed = Math.round((Date.now() - startMs) / 1000)
  const mins = Math.floor(elapsed / 60)
  const secs = elapsed % 60
  return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`
}

// ── Regression comparison ───────────────────────────────────

function compareSemver(a: string, b: string): number {
  const pa = a.replace(/^v/, '').split('.').map((n) => parseInt(n, 10))
  const pb = b.replace(/^v/, '').split('.').map((n) => parseInt(n, 10))
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0)
  }
  // A tagged folder (v2.0.0-m1) sorts before the plain version
  return Number(!a.includes('-')) - Number(!b.includes('-'))
}

function compareFiles(oldFile: string, newFile: string): { regressions: number; improvements: number } {
  const oldData: BenchmarkResult = JSON.parse(fs.readFileSync(oldFile, 'utf-8'))
  const newData: BenchmarkResult = JSON.parse(fs.readFileSync(newFile, 'utf-8'))
  const label = `${newData.benchmark.runtime}-${newData.benchmark.framework}-${newData.benchmark.library}-${newData.benchmark.store}`

  let regressions = 0
  let improvements = 0

  for (const [scenario, newResult] of Object.entries(newData.scenarios)) {
    const oldResult = oldData.scenarios[scenario]
    if (!oldResult) continue

    const diff = ((newResult.opsPerSec - oldResult.opsPerSec) / oldResult.opsPerSec) * 100
    const diffStr = diff > 0 ? `+${diff.toFixed(1)}%` : `${diff.toFixed(1)}%`
    const change = `${oldResult.opsPerSec.toLocaleString()} -> ${newResult.opsPerSec.toLocaleString()} (${diffStr})`

    if (diff < -10) {
      p.log.error(`${pc.red('REGRESSION')}  ${label} [${scenario}]: ${change}`)
      regressions++
    } else if (diff > 10) {
      p.log.success(`${pc.green('IMPROVED')}    ${label} [${scenario}]: ${change}`)
      improvements++
    } else {
      p.log.step(`${pc.dim('OK')}          ${label} [${scenario}]: ${change}`)
    }
  }

  return { regressions, improvements }
}

// ── Commands ────────────────────────────────────────────────

async function cmdAll(flags: CliFlags): Promise<void> {
  const existing = countResults()
  if (existing > 0 && !flags.skipExisting) {
    p.log.warn(`${existing} results already exist for v${VERSION}`)
    const skip = await p.confirm({ message: 'Skip already-completed benchmarks?' })
    if (p.isCancel(skip)) { p.cancel('Cancelled'); process.exit(0) }
    if (skip) flags.skipExisting = true
  }

  p.intro(pc.bold(pc.cyan(`Full Benchmark Suite — v${VERSION}`)))
  buildPackages()

  const startMs = Date.now()
  let total = 0

  // Phase 1: Local stores
  p.log.step(pc.bold('Phase 1: Local stores (no Docker)'))
  for (const store of LOCAL_STORES) {
    p.log.info(pc.cyan(`Benchmarking: ${store}`))
    total += runStoreBenchmarks(store, flags)
  }

  // Phase 2: Docker stores (isolated)
  p.log.step(pc.bold('Phase 2: Docker stores (isolated — one at a time)'))
  stopAll()

  for (const store of DOCKER_STORES) {
    p.log.info(pc.cyan(`Benchmarking: ${store}`))
    startStore(store)
    total += runStoreBenchmarks(store, flags)
    stopStore(store)
  }

  const finalCount = countResults()
  p.outro(`${pc.green(`${total} benchmarks executed`)} in ${formatElapsed(startMs)} | ${finalCount} total results in results/v${VERSION}/`)
}

async function cmdStore(storeNames: string[], flags: CliFlags): Promise<void> {
  let stores: string[]

  if (storeNames.length === 0) {
    const selected = await p.multiselect({
      message: 'Which stores to benchmark?',
      options: ALL_STORES.map(s => ({
        value: s,
        label: s,
        hint: needsDocker(s) ? 'Docker' : 'local',
      })),
      required: true,
    })
    if (p.isCancel(selected)) { p.cancel('Cancelled'); process.exit(0) }
    stores = selected as string[]
  } else {
    stores = storeNames
  }

  p.intro(pc.bold(pc.cyan(`Store Benchmark — v${VERSION}`)))
  buildPackages()
  stopAll()

  const startMs = Date.now()
  let total = 0

  for (const store of stores) {
    p.log.step(pc.cyan(`Benchmarking: ${store}`))
    if (needsDocker(store)) startStore(store)
    total += runStoreBenchmarks(store, flags)
    if (needsDocker(store)) stopStore(store)
  }

  p.outro(`${pc.green(`${total} benchmarks executed`)} in ${formatElapsed(startMs)}`)
}

async function cmdQuick(): Promise<void> {
  p.intro(pc.bold(pc.cyan(`Quick Benchmark — v${VERSION} (memory + sqlite)`)))
  buildPackages()

  const startMs = Date.now()
  let total = 0
  const flags = defaultFlags()

  for (const store of LOCAL_STORES) {
    p.log.step(pc.cyan(`Benchmarking: ${store}`))
    total += runStoreBenchmarks(store, flags)
  }

  p.outro(`${pc.green(`${total} benchmarks executed`)} in ${formatElapsed(startMs)}`)
}

async function cmdSingle(): Promise<void> {
  p.intro(pc.bold(pc.cyan(`Single Benchmark — v${VERSION}`)))

  const runtime = await p.select({
    message: 'Select runtime',
    options: [
      { value: 'node' as const, label: 'Node.js' },
      { value: 'bun' as const, label: 'Bun' },
    ],
  })
  if (p.isCancel(runtime)) { p.cancel('Cancelled'); process.exit(0) }

  const frameworks = runtime === 'node' ? NODE_FRAMEWORKS : BUN_FRAMEWORKS
  const framework = await p.select({
    message: 'Select framework',
    options: frameworks.map(f => ({ value: f, label: f })),
  })
  if (p.isCancel(framework)) { p.cancel('Cancelled'); process.exit(0) }

  const availableStores = ALL_STORES.filter(s =>
    fs.existsSync(path.resolve(BENCH_DIR, runtime as string, framework as string, 'hitlimit', `${s}.ts`))
  )
  if (availableStores.length === 0) {
    p.log.error(`No benchmarks found for ${runtime}/${framework}`)
    process.exit(1)
  }

  const store = await p.select({
    message: 'Select store',
    options: availableStores.map(s => ({
      value: s,
      label: s,
      hint: needsDocker(s) ? 'requires Docker' : 'local',
    })),
  })
  if (p.isCancel(store)) { p.cancel('Cancelled'); process.exit(0) }

  const competitors = findCompetitors(runtime as Runtime, framework as string, store as string)
  let includeCompetitors = false
  if (competitors.length > 0) {
    const answer = await p.confirm({
      message: `Include competitors? (${competitors.join(', ')})`,
    })
    if (p.isCancel(answer)) { p.cancel('Cancelled'); process.exit(0) }
    includeCompetitors = answer
  }

  buildPackages()

  if (needsDocker(store as string)) {
    stopAll()
    startStore(store as string)
  }

  p.log.step(pc.cyan(`Running: ${runtime} / ${framework} / ${store}`))
  runBench(runtime as Runtime, `${runtime}/${framework}/hitlimit/${store}.ts`)

  if (includeCompetitors) {
    for (const comp of competitors) {
      cleanStore(store as string)
      runBench(runtime as Runtime, `${runtime}/${framework}/${comp}/${store}.ts`)
    }
  }

  if (needsDocker(store as string)) {
    cleanStore(store as string)
    stopStore(store as string)
  }

  p.outro(pc.green('Done!'))
}

function cmdStatus(): void {
  p.intro(pc.bold(pc.cyan(`Results Status — v${VERSION}`)))

  const count = countResults()
  if (count === 0) {
    p.log.warn(`No results yet for v${VERSION}`)
  } else {
    p.log.success(`${count} results in results/v${VERSION}/`)

    const runtimes: Array<{ runtime: string; frameworks: readonly string[] }> = [
      { runtime: 'node', frameworks: NODE_FRAMEWORKS },
      { runtime: 'bun', frameworks: BUN_FRAMEWORKS },
    ]

    for (const { runtime, frameworks } of runtimes) {
      const lines: string[] = []
      for (const fw of frameworks) {
        const done: string[] = []
        const missing: string[] = []
        for (const store of ALL_STORES) {
          if (resultExists(`${runtime}-${fw}-hitlimit-${store}`)) {
            done.push(pc.green(store))
          } else {
            missing.push(pc.dim(store))
          }
        }
        lines.push(`  ${pc.bold(fw.padEnd(12))} ${[...done, ...missing].join('  ')}`)
      }
      p.note(lines.join('\n'), runtime)
    }
  }

  const perPass = passProgress()
  if (perPass.length > 0) {
    p.note(perPass.map(({ pass, done }) => `  pass ${pass}: ${done} file(s) measured`).join('\n'), 'Passes')
  }

  const versions = getVersionDirs()
  if (versions.length > 0) {
    const vLines = versions.map(v => {
      if (v.isCurrent) return `  ${pc.bold(`${v.version}`)} (${v.count} results) ${pc.cyan('<- current')}`
      return `  ${pc.dim(`${v.version} (${v.count} results)`)}`
    })
    p.note(vLines.join('\n'), 'All versions')
  }

  p.outro('')
}

async function cmdClean(target?: string): Promise<void> {
  p.intro(pc.bold(pc.cyan('Benchmark Results Cleanup')))

  if (!fs.existsSync(RESULTS_DIR)) {
    p.log.warn('No results directory found')
    p.outro('Nothing to clean')
    return
  }

  const versions = getVersionDirs()
  if (versions.length === 0) {
    p.log.warn('No version results found')
    p.outro('Nothing to clean')
    return
  }

  if (target) {
    const targetDir = path.resolve(RESULTS_DIR, target)
    if (fs.existsSync(targetDir)) {
      const c = countResults(targetDir)
      const ok = await p.confirm({ message: `Delete ${c} results from ${target}?` })
      if (!p.isCancel(ok) && ok) {
        fs.rmSync(targetDir, { recursive: true })
        p.log.success(`Deleted ${target}`)
      }
    } else {
      p.log.error(`Version ${target} not found`)
    }
    p.outro('')
    return
  }

  const choice = await p.select({
    message: 'Which version to clean?',
    options: [
      ...versions.map(v => ({
        value: v.version,
        label: `${v.version} (${v.count} results)`,
        hint: v.isCurrent ? 'current version' : undefined,
      })),
      { value: 'all-except-current', label: 'All except current version' },
      { value: 'cancel', label: 'Cancel' },
    ],
  })
  if (p.isCancel(choice) || choice === 'cancel') {
    p.cancel('Cancelled')
    return
  }

  if (choice === 'all-except-current') {
    for (const v of versions) {
      if (v.isCurrent) continue
      fs.rmSync(path.resolve(RESULTS_DIR, v.version), { recursive: true })
      p.log.success(`Deleted ${v.version}`)
    }
  } else {
    fs.rmSync(path.resolve(RESULTS_DIR, choice as string), { recursive: true })
    p.log.success(`Deleted ${choice}`)
  }

  p.outro('')
}

function cmdCompare(): void {
  p.intro(pc.bold(pc.cyan('Regression Check')))

  if (!fs.existsSync(RESULTS_DIR)) {
    p.log.warn('No results directory found')
    p.outro('Nothing to compare')
    return
  }

  const versions = fs.readdirSync(RESULTS_DIR)
    .filter(d => d.startsWith('v') && fs.statSync(path.join(RESULTS_DIR, d)).isDirectory())
    .sort(compareSemver)

  if (versions.length < 2) {
    p.log.warn(`Only ${versions.length} version(s) found — need at least 2`)
    p.outro('Nothing to compare')
    return
  }

  const oldVer = versions[versions.length - 2]
  const newVer = versions[versions.length - 1]
  const oldDir = path.join(RESULTS_DIR, oldVer)
  const newDir = path.join(RESULTS_DIR, newVer)

  p.log.step(`Comparing ${pc.bold(oldVer)} -> ${pc.bold(newVer)}`)

  const newFiles = fs.readdirSync(newDir).filter(f => f.endsWith('.json'))
  let totalRegressions = 0
  let totalImprovements = 0
  let compared = 0

  for (const file of newFiles) {
    const oldFile = path.join(oldDir, file)
    const newFile = path.join(newDir, file)

    if (!fs.existsSync(oldFile)) {
      p.log.info(pc.dim(`NEW  ${file} (no previous result)`))
      continue
    }

    const { regressions, improvements } = compareFiles(oldFile, newFile)
    totalRegressions += regressions
    totalImprovements += improvements
    compared++
  }

  const summary = `${compared} benchmarks compared: ${totalRegressions} regressions, ${totalImprovements} improvements`
  if (totalRegressions > 0) {
    p.note(pc.red(summary), 'FAILED — regressions detected')
    p.outro('')
    process.exit(1)
  } else {
    p.note(pc.green(summary), 'PASSED — no regressions')
    p.outro('')
  }
}


// ── Doctor: is this machine ready to benchmark? ─────────────

// Where each network store listens (docker-compose.yml)
const SERVICE_PORTS: Record<string, number> = {
  redis: 6379, valkey: 6381, dragonfly: 6382, kividb: 6383, postgres: 5433,
  mongodb: 27017, mysql: 3306, 'redis-cluster': 7000, upstash: 8079,
  memcached: 11211, dynamodb: 8000, etcd: 2379,
}

function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port })
    const finish = (ok: boolean) => { socket.destroy(); resolve(ok) }
    socket.setTimeout(700, () => finish(false))
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

function capture(cmd: string): string | null {
  try {
    return execSync(cmd, { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf-8' }).trim()
  } catch {
    return null
  }
}

function newestMtime(dir: string): number {
  let newest = 0
  if (!fs.existsSync(dir)) return 0
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    newest = Math.max(newest, entry.isDirectory() ? newestMtime(full) : fs.statSync(full).mtimeMs)
  }
  return newest
}

/** null when the build is current, otherwise why it is not */
function buildProblem(): string | null {
  const typesSrc = newestMtime(path.resolve(REPO_ROOT, 'packages/types/src'))
  for (const pkg of ['hitlimit', 'hitlimit-bun']) {
    const dist = path.resolve(REPO_ROOT, 'packages', pkg, 'dist/index.js')
    if (!fs.existsSync(dist)) return `packages/${pkg} is not built`
    const built = fs.statSync(dist).mtimeMs
    if (Math.max(typesSrc, newestMtime(path.resolve(REPO_ROOT, 'packages', pkg, 'src'))) > built) {
      return `packages/${pkg}/dist is older than its source`
    }
  }
  return null
}

async function cmdDoctor(): Promise<void> {
  p.intro(pc.bold(pc.cyan(`Benchmark check-up: v${VERSION}`)))
  const ok = (text: string) => `  ${pc.green('✓')} ${text}`
  const bad = (text: string, fix: string) => `  ${pc.red('✗')} ${text}\n      ${pc.dim(fix)}`

  const tools: string[] = []
  tools.push(ok(`Node.js ${process.version}`))
  const bun = capture('bun --version')
  tools.push(bun ? ok(`Bun ${bun}`) : bad('Bun not found', 'Install Bun (https://bun.sh) to run the Bun benchmarks'))
  const docker = capture('docker --version')
  tools.push(docker ? ok(docker.replace(/,.*/, '')) : bad('Docker not found', 'Only memory and sqlite can be measured without Docker'))
  const problem = buildProblem()
  tools.push(problem ? bad(problem, 'Fix: pnpm build:node && pnpm build:bun (the run commands do this for you)') : ok('packages are built and current'))
  p.note(tools.join('\n'), 'Tools and build')

  const services: string[] = []
  let down = 0
  for (const [store, port] of Object.entries(SERVICE_PORTS)) {
    if (await portOpen(port)) services.push(ok(`${store.padEnd(14)} localhost:${port}`))
    else { down++; services.push(bad(`${store.padEnd(14)} localhost:${port} not reachable`, `Fix: docker compose --profile ${(STORE_PROFILES[store] ?? [store]).join(' --profile ')} up -d --wait`)) }
  }
  p.note(services.join('\n'), 'Network stores')

  const perPass = passProgress()
  const lines = [`  ${countResults()} result file(s) in results/v${VERSION}/`]
  for (const { pass, done } of perPass) lines.push(`  pass ${pass}: ${done} file(s) measured`)
  p.note(lines.join('\n'), 'Results so far')

  p.outro(down === 0 && !problem
    ? pc.green('Ready. Start with: pnpm cli passes 3')
    : pc.yellow(`${down} store(s) down${problem ? ', build out of date' : ''}. Stores that are down are skipped, not failed.`))
}

// ── Passes: the measured runs the published numbers come from ─

function passProgress(): Array<{ pass: number; done: number }> {
  const runsDir = path.resolve(VERSION_DIR, 'runs')
  if (!fs.existsSync(runsDir)) return []
  return fs.readdirSync(runsDir, { withFileTypes: true })
    .filter(d => d.isDirectory() && /^\d+$/.test(d.name))
    .map(d => ({ pass: Number(d.name), done: countResults(path.resolve(runsDir, d.name)) }))
    .sort((a, b) => a.pass - b.pass)
}

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const group = (names: string[] | undefined) => names && names.length > 0 ? `(${names.map(escapeRegex).join('|')})` : '[^/]+'

/** The file filter run-passes.sh understands: <runtime>/[<suite>/]<framework>/<library>/<store>.ts */
function onlyRegex(flags: CliFlags): string | undefined {
  if (flags.only) return flags.only
  if (!flags.libs && !flags.frameworks && !flags.runtimes) return undefined
  return `^${group(flags.runtimes)}/([^/]+/)?${group(flags.frameworks)}/${group(flags.libs)}/[^/]+\\.ts$`
}

function passesEnv(flags: CliFlags): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, BENCH_VERSION: VERSION }
  if (flags.stores && flags.stores.length > 0) env.BENCH_STORES = flags.stores.join(' ')
  const only = onlyRegex(flags)
  if (only) env.BENCH_ONLY = only
  return env
}

/** Every file the filters select, whether or not it has a result yet */
function selectedFiles(flags: CliFlags): string[] {
  const only = onlyRegex(flags)
  const pattern = only ? new RegExp(only) : null
  const stores = flags.stores && flags.stores.length > 0 ? flags.stores : [...ALL_STORES]
  const files: string[] = []
  const walk = (dir: string, depth: number) => {
    for (const entry of fs.readdirSync(path.resolve(BENCH_DIR, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`
      if (entry.isDirectory()) { if (depth < 4) walk(rel, depth + 1) }
      else if (depth >= 3 && entry.name.endsWith('.ts') && stores.includes(entry.name.slice(0, -3)) && (!pattern || pattern.test(rel))) files.push(rel)
    }
  }
  for (const runtime of ['node', 'bun']) if (fs.existsSync(path.resolve(BENCH_DIR, runtime))) walk(runtime, 1)
  return files.sort()
}

const resultNameOf = (file: string) => file.replace(/\.ts$/, '').split('/').join('-') + '.json'

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '?'
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  return h > 0 ? `${h}h ${m}m` : m > 0 ? `${m}m` : `${Math.round(seconds)}s`
}

async function cmdPasses(args: string[], flags: CliFlags): Promise<void> {
  const passes = args[0] === undefined ? 3 : Number(args[0])
  if (!Number.isInteger(passes) || passes < 1) {
    p.log.error(`passes takes a whole number of passes, e.g. "passes 3" (got "${args[0]}")`)
    process.exit(1)
  }
  for (const store of flags.stores ?? []) {
    if (!(ALL_STORES as readonly string[]).includes(store)) {
      p.log.error(`Unknown store "${store}". Stores: ${ALL_STORES.join(', ')}`)
      process.exit(1)
    }
  }

  p.intro(pc.bold(pc.cyan(`Benchmark passes: v${VERSION}`)))
  const files = selectedFiles(flags)
  if (files.length === 0) {
    p.log.error('No benchmark file matches these filters.')
    p.log.info(pc.dim('Files are <runtime>/[<suite>/]<framework>/<library>/<store>.ts, e.g. node/hono/hitlimit/redis.ts'))
    process.exit(1)
  }

  // --fresh: forget what was measured for the selected files, in every pass asked for
  if (flags.fresh) {
    const stale: string[] = []
    for (const file of files) {
      const name = resultNameOf(file)
      for (let pass = 1; pass <= passes; pass++) {
        const kept = path.resolve(VERSION_DIR, 'runs', String(pass), name)
        if (fs.existsSync(kept)) stale.push(kept)
      }
      const latest = path.resolve(VERSION_DIR, name)
      if (fs.existsSync(latest)) stale.push(latest)
    }
    if (stale.length > 0 && !flags.dryRun) {
      if (!flags.yes) {
        const sure = await p.confirm({ message: `--fresh: delete ${stale.length} existing result file(s) for ${files.length} benchmark(s) and measure them again?` })
        if (p.isCancel(sure) || !sure) { p.cancel('Nothing deleted'); process.exit(0) }
      }
      for (const file of stale) fs.rmSync(file)
      p.log.info(`Deleted ${stale.length} old result file(s)`)
    } else if (flags.dryRun) {
      p.log.info(`--fresh would delete ${stale.length} existing result file(s)`)
    }
  }

  // What is left to run, counted the same way the runner does
  const todo: string[] = []
  for (let pass = 1; pass <= passes; pass++) {
    for (const file of files) {
      const measured = fs.existsSync(path.resolve(VERSION_DIR, 'runs', String(pass), resultNameOf(file)))
      if (!measured || (flags.fresh && flags.dryRun)) todo.push(`pass ${pass}: ${file}`)
    }
  }
  p.log.info(`${files.length} benchmark file(s) selected, ${passes} pass(es): ${pc.bold(String(todo.length))} run(s) to do, ${files.length * passes - todo.length} already measured`)
  if (flags.dryRun) {
    for (const line of todo) console.log(`  ${pc.dim(line)}`)
    p.outro('Dry run: nothing was started')
    return
  }
  if (todo.length === 0) {
    p.outro(pc.green('Everything selected is already measured. Use --fresh to measure it again.'))
    return
  }

  if (!flags.noBuild && buildProblem()) buildPackages()
  const down: string[] = []
  for (const store of new Set(files.map(f => path.basename(f, '.ts')))) {
    const port = SERVICE_PORTS[store]
    if (port && !(await portOpen(port))) down.push(store)
  }
  if (down.length > 0) p.log.warn(`Not reachable, so their files will be skipped: ${down.join(', ')} (see "doctor" for how to start them)`)

  const logFile = path.resolve(VERSION_DIR, 'runs', 'run-passes.log')
  p.log.info(pc.dim(`Full output: ${path.relative(REPO_ROOT, logFile)}   Stop with Ctrl+C, run the same command to resume.`))

  const startMs = Date.now()
  let finished = 0
  let failed = 0
  let skipped = 0
  let current = ''
  const interactive = process.stdout.isTTY === true
  const spin = interactive ? p.spinner() : null
  const status = () => {
    const perRun = finished > 0 ? (Date.now() - startMs) / 1000 / finished : NaN
    const eta = formatDuration(perRun * (todo.length - finished))
    return `[${finished}/${todo.length}] ${current}${finished > 0 ? `  ${pc.dim(`about ${eta} left`)}` : ''}`
  }
  spin?.start(status())

  const child = spawn('bash', [path.resolve(BENCH_DIR, 'scripts/run-passes.sh'), String(passes)], {
    cwd: BENCH_DIR,
    env: passesEnv(flags),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  activeChild = child
  const say = (line: string) => { if (spin) { spin.stop(line); spin.start(status()) } else console.log(line) }
  const stderr: string[] = []
  readline.createInterface({ input: child.stderr }).on('line', line => stderr.push(line))
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    let m: RegExpMatchArray | null
    if ((m = line.match(/^### pass=(\d+) (\S+)/))) {
      current = `pass ${m[1]} · ${m[2]}`
      if (spin) spin.message(status())
      else console.log(status())
    } else if ((m = line.match(/^### done pass=(\d+) (\S+)/))) {
      finished++
      spin?.message(status())
    } else if ((m = line.match(/^### no result pass=(\d+) (\S+)/))) {
      finished++; skipped++
      say(pc.yellow(`skipped (store not reachable): pass ${m[1]} · ${m[2]}`))
    } else if ((m = line.match(/^### FAILED exit=(\d+) pass=(\d+) (\S+)/))) {
      finished++; failed++
      say(pc.red(`failed (exit ${m[1]}): pass ${m[2]} · ${m[3]}`))
    } else if (/another run-passes\.sh holds the lock/.test(line)) {
      say(pc.yellow('Another benchmark run is in progress; waiting for it to finish'))
    }
  })

  const code: number = await new Promise(resolve => child.on('close', c => resolve(c ?? 1)))
  activeChild = null
  const measured = finished - failed - skipped
  const summary = `${measured} measured, ${skipped} skipped, ${failed} failed in ${formatElapsed(startMs)}`
  if (code !== 0) {
    spin?.stop(pc.red('The runner stopped'))
    for (const line of stderr.slice(-5)) p.log.error(line)
    p.outro(pc.red(summary))
    process.exit(code)
  }
  spin?.stop(failed > 0 ? pc.yellow('Finished with failures') : pc.green('Finished'))
  if (failed > 0) p.log.warn(`Failed files are tried again when you run the same command. Details: ${path.relative(REPO_ROOT, logFile)}`)
  p.outro(`${failed > 0 ? pc.yellow(summary) : pc.green(summary)}\n   Next: ${pc.cyan('pnpm cli results')} to compare, ${pc.cyan('pnpm bench:aggregate')} to combine the passes`)
}

let activeChild: ReturnType<typeof spawn> | null = null

// ── Results: hitlimit next to each competitor ───────────────

function loadResults(): BenchmarkResult[] {
  if (!fs.existsSync(VERSION_DIR)) return []
  const out: BenchmarkResult[] = []
  for (const file of fs.readdirSync(VERSION_DIR).filter(f => f.endsWith('.json'))) {
    try {
      const data = JSON.parse(fs.readFileSync(path.resolve(VERSION_DIR, file), 'utf-8'))
      // Suite files (algorithms, features, ...) have variant/scenario keys and no competitor
      if (data?.benchmark && data.scenarios?.['multi-ip-10k']) out.push(data)
    } catch { /* a file being written: skip it */ }
  }
  return out
}

const compact = (n: number) => n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}k` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(Math.round(n))

function cmdResults(flags: CliFlags): void {
  p.intro(pc.bold(pc.cyan(`Results: v${VERSION}`)) + pc.dim('  requests/second, 10,000 keys, latest run of each file'))
  const all = loadResults().filter(r =>
    (!flags.stores || flags.stores.includes(r.benchmark.store)) &&
    (!flags.frameworks || flags.frameworks.includes(r.benchmark.framework)) &&
    (!flags.runtimes || flags.runtimes.includes(r.benchmark.runtime)))
  if (all.length === 0) {
    p.log.warn('No results match. Run "pnpm cli passes 1" first, or check the filters.')
    p.outro('')
    return
  }
  // Network stores are compared at 64 requests in flight, in-process stores one call at a time
  const rate = (r: BenchmarkResult): { value: number; mode: string } => {
    const s = r.scenarios['multi-ip-10k']
    const c64 = s.concurrent?.['64']?.opsPerSec
    return typeof c64 === 'number' ? { value: c64, mode: '64 in flight' } : { value: s.opsPerSec, mode: 'sequential' }
  }
  const key = (r: BenchmarkResult) => `${r.benchmark.runtime}/${r.benchmark.framework}/${r.benchmark.store}`
  const ours = new Map(all.filter(r => r.benchmark.library === 'hitlimit').map(r => [key(r), r]))

  const versus: string[] = []
  for (const theirs of all.filter(r => r.benchmark.library !== 'hitlimit').sort((a, b) => key(a).localeCompare(key(b)))) {
    const mine = ours.get(key(theirs))
    if (!mine) continue
    const a = rate(mine)
    const b = rate(theirs)
    const ratio = a.value / b.value
    const verdict = ratio >= 1.05 ? pc.green(`${ratio.toFixed(2)}x faster`) : ratio <= 0.95 ? pc.red(`${Math.round((1 - ratio) * 100)}% slower`) : pc.dim('level')
    versus.push(`  ${key(theirs).padEnd(28)} ${pc.bold(compact(a.value).padStart(7))}  vs ${compact(b.value).padStart(7)} ${theirs.benchmark.library.padEnd(22)} ${verdict}  ${pc.dim(a.mode)}`)
  }
  if (versus.length > 0) p.note(versus.join('\n'), 'hitlimit vs competitors')
  else p.log.info('No competitor results for these filters yet.')

  if (!flags.noCompetitors) {
    const solo = [...ours.values()].sort((a, b) => key(a).localeCompare(key(b)))
      .map(r => `  ${key(r).padEnd(28)} ${pc.bold(compact(rate(r).value).padStart(7))}  ${pc.dim(rate(r).mode)}`)
    p.note(solo.join('\n'), 'hitlimit, every store')
  }
  const perPass = passProgress()
  p.outro(pc.dim(perPass.length > 1
    ? `${perPass.length} passes on disk. These are single runs; "pnpm bench:aggregate" combines the passes.`
    : 'Single runs on this machine: expect a few percent of run-to-run noise.'))
}

// ── Interactive menu ────────────────────────────────────────

async function interactiveMenu(): Promise<void> {
  const existing = countResults()
  const subtitle = existing > 0 ? pc.dim(` | ${existing} results exist`) : ''

  p.intro(`${pc.bold('hitlimit benchmark suite')} ${pc.dim(`v${VERSION}`)}${subtitle}`)

  const command = await p.select({
    message: 'What would you like to do?',
    options: [
      { value: 'doctor',  label: 'Check this machine',     hint: 'tools, build, which stores are up' },
      { value: 'passes',  label: 'Run measured passes',    hint: '3 passes, resumable: what the published numbers use' },
      { value: 'results', label: 'Show results',           hint: 'hitlimit next to each competitor' },
      { value: 'all',     label: 'Run ALL benchmarks once', hint: 'starts and stops Docker stores one at a time' },
      { value: 'store',   label: 'Run by store',           hint: 'pick specific stores' },
      { value: 'quick',   label: 'Quick run',              hint: 'memory + sqlite, no Docker' },
      { value: 'single',  label: 'Run single benchmark',   hint: 'interactive picker' },
      { value: 'status',  label: 'View results status',    hint: 'completed benchmarks grid' },
      { value: 'clean',   label: 'Clean old results',      hint: 'delete version results' },
      { value: 'compare', label: 'Compare versions',       hint: 'regression check' },
    ],
  })
  if (p.isCancel(command)) { p.cancel('Cancelled'); process.exit(0) }

  const flags = defaultFlags()

  switch (command) {
    case 'doctor':  return cmdDoctor()
    case 'passes':  return cmdPasses([], flags)
    case 'results': return cmdResults(flags)
    case 'all':     return cmdAll(flags)
    case 'store':   return cmdStore([], flags)
    case 'quick':   return cmdQuick()
    case 'single':  return cmdSingle()
    case 'status':  return cmdStatus()
    case 'clean':   return cmdClean()
    case 'compare': return cmdCompare()
  }
}

// ── Usage ───────────────────────────────────────────────────

function showUsage(): void {
  console.log(`
${pc.bold('  hitlimit benchmark suite')}

${pc.bold('  Usage:')}
    npx tsx benchmarks/cli.ts [command] [options]

${pc.bold('  Start here:')}
    ${pc.cyan('doctor')}               Check tools, the build and which stores are reachable
    ${pc.cyan('passes')} [n]           Measure every file n times (default 3). Resumable: run it
                         again after Ctrl+C or a reboot and it carries on. Uses the
                         stores that are already running; never stops them
    ${pc.cyan('results')}              hitlimit next to each competitor, from what is on disk

${pc.bold('  Filters for passes and results:')}
    --store a,b          Only these stores           e.g. --store redis,valkey
    --lib a,b            Only these libraries        e.g. --lib hitlimit
    --framework a,b      Only these frameworks       e.g. --framework hono,fastify
    --runtime node|bun   Only this runtime
    --only <regex>       passes: any regex on the file path (node/hono/hitlimit/redis.ts)
    --fresh              passes: delete the selected results first and measure them again
    --dry-run            passes: list what would run and stop
    --yes                Do not ask before deleting
    --no-build           passes: do not rebuild an out-of-date build

${pc.bold('  One-off runs:')}
    ${pc.cyan('all')}                  Run ALL benchmarks once (starts/stops Docker stores itself)
    ${pc.cyan('store')} [names...]     Run all frameworks for specific store(s)
    ${pc.cyan('quick')}                Run memory + sqlite only (no Docker)
    ${pc.cyan('single')}               Interactive single benchmark picker
    ${pc.cyan('status')}               Show which benchmarks exist for current version
    ${pc.cyan('clean')} [version]      Clean benchmark results
    ${pc.cyan('compare')}              Compare latest two versions (regression check)

${pc.bold('  Options for all and store:')}
    --skip-existing      Skip benchmarks that already have results
    --no-competitors     Skip competitor library benchmarks

${pc.bold('  Environment:')}
    BENCH_VERSION=2.0.0  File results under results/v2.0.0/ (default: the VERSION file)

${pc.bold('  Examples:')}
    ${pc.dim('npx tsx benchmarks/cli.ts')}                          Interactive menu
    ${pc.dim('npx tsx benchmarks/cli.ts doctor')}                   Is everything ready?
    ${pc.dim('npx tsx benchmarks/cli.ts passes 3')}                 The full measured run
    ${pc.dim('npx tsx benchmarks/cli.ts passes 3 --store redis --fresh')}   Re-measure Redis only
    ${pc.dim('npx tsx benchmarks/cli.ts passes 1 --lib hitlimit --framework hono --dry-run')}
    ${pc.dim('npx tsx benchmarks/cli.ts results --store redis')}    Compare on Redis
    ${pc.dim('npx tsx benchmarks/cli.ts all')}                      Full suite
    ${pc.dim('npx tsx benchmarks/cli.ts all --skip-existing')}      Resume interrupted run
    ${pc.dim('npx tsx benchmarks/cli.ts store redis postgres')}     Specific stores only
    ${pc.dim('npx tsx benchmarks/cli.ts quick')}                    Memory + SQLite only
    ${pc.dim('npx tsx benchmarks/cli.ts single')}                   Pick one benchmark
    ${pc.dim('npx tsx benchmarks/cli.ts status')}                   View results
    ${pc.dim('npx tsx benchmarks/cli.ts clean')}                    Clean old results
    ${pc.dim('npx tsx benchmarks/cli.ts compare')}                  Check regressions
`)
}

// ── CLI argument parsing ────────────────────────────────────

function parseArgs(): { command: string | null; args: string[]; flags: CliFlags } {
  const rawArgs = process.argv.slice(2)
  const flags = defaultFlags()
  const positional: string[] = []
  const lists: Record<string, 'stores' | 'libs' | 'frameworks' | 'runtimes'> = {
    '--store': 'stores', '--stores': 'stores', '--lib': 'libs', '--libs': 'libs',
    '--framework': 'frameworks', '--frameworks': 'frameworks', '--runtime': 'runtimes', '--runtimes': 'runtimes',
  }

  for (let i = 0; i < rawArgs.length; i++) {
    let arg = rawArgs[i]
    // --name=value and --name value are the same
    let value: string | undefined
    if (arg.startsWith('--') && arg.includes('=')) [arg, value] = [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)]
    const takeValue = (): string => {
      const v = value ?? rawArgs[++i]
      if (v === undefined || v.startsWith('--')) {
        console.error(pc.red(`${arg} needs a value, e.g. ${arg} ${arg === '--only' ? "'^node/hono/'" : 'redis,valkey'}`))
        process.exit(1)
      }
      return v
    }
    if (arg === '--skip-existing') flags.skipExisting = true
    else if (arg === '--no-competitors') flags.noCompetitors = true
    else if (arg === '--fresh') flags.fresh = true
    else if (arg === '--dry-run') flags.dryRun = true
    else if (arg === '--yes' || arg === '-y') flags.yes = true
    else if (arg === '--no-build') flags.noBuild = true
    else if (arg === '--only') flags.only = takeValue()
    else if (lists[arg]) flags[lists[arg]] = takeValue().split(',').map(s => s.trim()).filter(Boolean)
    else if (arg === '--help' || arg === '-h') positional.unshift('help')
    else if (arg.startsWith('-')) {
      console.error(pc.red(`Unknown option ${arg}`) + pc.dim('   (see: npx tsx benchmarks/cli.ts help)'))
      process.exit(1)
    }
    else positional.push(arg)
  }

  return { command: positional[0] || null, args: positional.slice(1), flags }
}

// ── Main ────────────────────────────────────────────────────

process.on('SIGINT', () => {
  console.log()
  if (activeChild) {
    // passes: the stores were not started by this command, so they are left running
    activeChild.kill('SIGTERM')
    p.cancel('Stopped. Run the same command again to carry on where it left off.')
    process.exit(130)
  }
  p.cancel('Interrupted')
  try { stopAll() } catch {}
  process.exit(130)
})

async function main(): Promise<void> {
  const { command, args, flags } = parseArgs()

  if (!command) return interactiveMenu()

  switch (command) {
    case 'doctor':  return cmdDoctor()
    case 'passes':  return cmdPasses(args, flags)
    case 'results': return cmdResults(flags)
    case 'all':     return cmdAll(flags)
    case 'store':   return cmdStore(args, flags)
    case 'quick':   return cmdQuick()
    case 'single':  return cmdSingle()
    case 'status':  return cmdStatus()
    case 'clean':   return cmdClean(args[0])
    case 'compare': return cmdCompare()
    case 'help':    return showUsage()
    default:
      p.log.error(`Unknown command: ${command}`)
      showUsage()
      process.exit(1)
  }
}

main().catch(err => {
  p.log.error(err.message ?? err)
  process.exit(1)
})
