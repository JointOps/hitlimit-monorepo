import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..')

/**
 * The version a benchmark run is filed under: results/v<version>/.
 *
 * BENCH_VERSION (e.g. `BENCH_VERSION=2.0.0`) wins over the VERSION file at the
 * monorepo root, so a release can be measured before its version is bumped.
 * The runner, cli.ts, scripts/aggregate-passes.ts, scripts/generate-benchmark-data.ts
 * and scripts/run-passes.sh all read it the same way.
 */
export function resultsVersion(): string {
  const fromEnv = process.env.BENCH_VERSION?.trim().replace(/^v/, '')
  if (fromEnv) {
    if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(fromEnv)) {
      throw new Error(`BENCH_VERSION must look like 2.0.0 (got "${process.env.BENCH_VERSION}")`)
    }
    return fromEnv
  }
  try {
    return fs.readFileSync(path.join(ROOT, 'VERSION'), 'utf-8').trim()
  } catch {
    return 'dev'
  }
}

/** True when BENCH_VERSION is set (the run is filed under a version the packages may not carry yet) */
export function versionOverridden(): boolean {
  return !!process.env.BENCH_VERSION?.trim()
}
