import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import { describeClusterStore, startApp } from './cluster.suite.js'

const require = createRequire(import.meta.url)
const packageRoot = fileURLToPath(new URL('../../', import.meta.url))
// Inside the package, so the bundled app resolves pm2
const dir = mkdtempSync(join(packageRoot, 'node_modules', '.cluster-test-'))
const app = join(dir, 'app.mjs')
beforeAll(async () => {
  await build({
    entryPoints: [join(packageRoot, 'test/fixtures/cluster/app.ts')], outfile: app,
    bundle: true, platform: 'node', format: 'esm', target: 'node20', external: ['pm2']
  })
})
afterAll(() => { rmSync(dir, { recursive: true, force: true }) })

describeClusterStore({ describe, it, expect, beforeAll, afterAll }, 'clusterStore (Node cluster)', env => startApp(process.execPath, [app], env))

describe('clusterStore under PM2', () => {
  // Its own PM2 daemon, in its own directory, so one the machine already runs is not touched
  const home = mkdtempSync(join(tmpdir(), 'hl-pm2-'))
  const cli = require.resolve('pm2/bin/pm2')
  const pm2 = (args: string[], env: Record<string, string> = {}) =>
    promisify(execFile)(process.execPath, [cli, ...args], { env: { ...process.env, PM2_HOME: home, ...env } })
  let url = ''

  beforeAll(async () => {
    const free = createServer()
    await new Promise<void>(resolve => free.listen(0, '127.0.0.1', resolve))
    const port = (free.address() as AddressInfo).port
    await new Promise(resolve => free.close(resolve))
    url = `http://127.0.0.1:${port}`
    await pm2(['start', app, '--name', 'limits', '--no-autorestart'], { MODE: 'pm2-primary' })
    await pm2(['start', app, '--name', 'web', '-i', '3'], { MODE: 'pm2', PORT: String(port) })
    for (let i = 0; i < 200; i++) {
      if (await fetch(`${url}/hit?key=ready`).then(r => r.ok, () => false)) return
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    throw new Error(`the app under PM2 did not answer: ${(await pm2(['logs', '--nostream', '--lines', '30'])).stdout}`)
  }, 60_000)
  afterAll(async () => {
    await pm2(['kill'])
    rmSync(home, { recursive: true, force: true })
  }, 30_000)

  const hits = async (key: string, n: number) =>
    Promise.all(Array.from({ length: n }, async () => (await fetch(`${url}/hit?key=${key}`, { headers: { connection: 'close' } })).json() as Promise<{ pid: number; count: number }>))

  it('200 parallel requests over three instances with limit 50 allow exactly 50', async () => {
    const results = await hits('burst', 200)
    expect(results.filter(r => r.count <= 50).length).toBe(50)
    expect(results.map(r => r.count).sort((a, b) => a - b)).toEqual(Array.from({ length: 200 }, (_, i) => i + 1))
    expect(new Set(results.map(r => r.pid)).size).toBe(3)
  }, 30_000)

  it('counts survive a reload of the app, and calls fail with a StoreError while the primary is stopped', async () => {
    await hits('reload', 5)
    await pm2(['reload', 'web'])
    expect((await hits('reload', 1))[0].count).toBe(6)
    await pm2(['stop', 'limits'])
    const down = await fetch(`${url}/hit?key=reload`)
    expect([down.status, await down.text()]).toEqual([500, expect.stringContaining('clusterPrimary')])
    await pm2(['restart', 'limits'])
    let count = 0
    for (let i = 0; i < 100 && count === 0; i++) count = await fetch(`${url}/hit?key=reload`).then(r => r.ok ? r.json() : { count: 0 }).then((r: any) => r.count)
    expect(count).toBe(1) // kept in memory only
  }, 60_000)
})
