import fs from 'node:fs'
import { SQL } from 'bun'
import { run } from '../../../lib/runner.js'
import { Hono } from 'hono'
import { hitlimit } from '../../../../packages/hitlimit-bun/dist/hono.js'
import { postgresStore } from '../../../../packages/hitlimit-bun/dist/stores/postgres.js'

const version = fs.readFileSync(new URL('../../../../VERSION', import.meta.url), 'utf-8').trim()

const client = new SQL('postgres://hitlimit:hitlimit@localhost:5433/hitlimit_test')

try {
  await client`SELECT 1`
} catch {
  console.log('Postgres not available, skipping')
  process.exit(0)
}

// No cleanup tick during the run: on Bun 1.3.10 an extra query while 64 calls are in flight stalls Bun's SQL client
const store = postgresStore({ client, tablePrefix: 'bench_bun_hono_hl', cleanupInterval: 3_600_000 })
const app = new Hono()

app.use(hitlimit({
  // Same key source as the hono-rate-limiter benchmark's keyGenerator. Since 2.0 the
  // default key no longer trusts X-Forwarded-For (and app.request() has no connection
  // address), so without this every scenario would collapse to one key.
  key: (c) => c.req.header('x-forwarded-for') || 'unknown',
  limit: 1_000_000,
  window: '1m',
  store,
  headers: { standard: false, legacy: false }
}))
app.get('/test', (c) => c.text('ok'))

await run({
  framework: 'hono',
  library: 'hitlimit',
  store: 'postgres',
  runtime: 'bun',
  versions: {
    'hitlimit-bun': version,
    hono: JSON.parse(fs.readFileSync(new URL('../../../node_modules/hono/package.json', import.meta.url), 'utf-8')).version
  },
  fn: (key) => app.request('/test', { headers: { 'x-forwarded-for': key } }),
  isSync: false,
  cleanup: async () => {
    await client.unsafe('DROP TABLE IF EXISTS bench_bun_hono_hl_hits')
    await client.unsafe('DROP TABLE IF EXISTS bench_bun_hono_hl_bans')
    await client.unsafe('DROP TABLE IF EXISTS bench_bun_hono_hl_violations')
    await client.close()
  }
})
