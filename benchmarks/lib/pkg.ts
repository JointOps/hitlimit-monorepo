import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..')

/**
 * Where the newer benchmark files (algorithms, features, cluster, upstash) load hitlimit from.
 *
 * Default: the built packages, packages/<name>/dist, like every other benchmark.
 * BENCH_FROM_SRC=1 loads packages/<name>/src instead (tsx and Bun run the TypeScript
 * directly). That is for smoke-testing a benchmark file before a build only: the source
 * is not the code users install, so never publish numbers measured that way. A result
 * file written in that mode records `"source": "src"` in its versions.
 */
export const FROM_SRC = process.env.BENCH_FROM_SRC === '1'

export function hitlimitModule(pkg: 'hitlimit' | 'hitlimit-bun', entry: string): Promise<any> {
  const dir = FROM_SRC ? 'src' : 'dist'
  const file = path.join(ROOT, 'packages', pkg, dir, entry.replace(/\.js$/, FROM_SRC ? '.ts' : '.js'))
  return import(pathToFileURL(file).href)
}

/** Installed version of a dependency of the benchmarks package */
export function depVersion(name: string): string {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'benchmarks', 'node_modules', name, 'package.json'), 'utf-8')).version
}

/** Version of the hitlimit package being measured, from its package.json (see also BENCH_VERSION in runner.ts) */
export function hitlimitVersion(pkg: 'hitlimit' | 'hitlimit-bun'): string {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'packages', pkg, 'package.json'), 'utf-8')).version
}
