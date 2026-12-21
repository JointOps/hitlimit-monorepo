import fs from 'node:fs'
import { SQL } from 'bun'
import { run } from '../../../lib/runner.js'
import { Elysia } from 'elysia'
import { hitlimit } from '../../../../packages/hitlimit-bun/dist/elysia.js'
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
const store = postgresStore({ client, tablePrefix: 'bench_bun_elysia_hl', cleanupInterval: 3_600_000 })

const app = new Elysia()
  .use(hitlimit({
    limit: 1_000_000,
    window: '1m',
    store,
    // Same key source as the elysia-rate-limit benchmark's generator. Without it the
    // adapter's default key is a constant and every scenario collapses to one key.
    key: ({ request }) => request.headers.get('x-forwarded-for') ?? 'unknown',
    headers: { standard: false, legacy: false }
  }))
  .get('/test', () => 'ok')

await run({
  framework: 'elysia',
  library: 'hitlimit',
  store: 'postgres',
  runtime: 'bun',
  versions: {
    'hitlimit-bun': version,
    elysia: JSON.parse(fs.readFileSync(new URL('../../../node_modules/elysia/package.json', import.meta.url), 'utf-8')).version
  },
  fn: (key) => app.handle(new Request('http://localhost/test', { headers: { 'x-forwarded-for': key } })),
  isSync: false,
  cleanup: async () => {
    await client.unsafe('DROP TABLE IF EXISTS bench_bun_elysia_hl_hits')
    await client.unsafe('DROP TABLE IF EXISTS bench_bun_elysia_hl_bans')
    await client.unsafe('DROP TABLE IF EXISTS bench_bun_elysia_hl_violations')
    await client.close()
  }
})
