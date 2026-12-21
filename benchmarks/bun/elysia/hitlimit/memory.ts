import fs from 'node:fs'
import { run } from '../../../lib/runner.js'
import { Elysia } from 'elysia'
import { hitlimit } from '../../../../packages/hitlimit-bun/dist/elysia.js'
import { memoryStore } from '../../../../packages/hitlimit-bun/dist/stores/memory.js'

const version = fs.readFileSync(new URL('../../../../VERSION', import.meta.url), 'utf-8').trim()
const store = memoryStore()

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

const blockedApp = new Elysia()
  .use(hitlimit({
    limit: 1,
    window: '1m',
    store: memoryStore(),
    key: ({ request }) => request.headers.get('x-forwarded-for') ?? 'unknown',
    headers: { standard: false, legacy: false, retryAfter: false }
  }))
  .get('/test', () => 'ok')

await run({
  framework: 'elysia',
  library: 'hitlimit',
  store: 'memory',
  runtime: 'bun',
  versions: { 'hitlimit-bun': version, elysia: JSON.parse(fs.readFileSync(new URL('../../../node_modules/elysia/package.json', import.meta.url), 'utf-8')).version },
  fn: (key) => app.handle(new Request('http://localhost/test', { headers: { 'x-forwarded-for': key } })),
  isSync: false, // app.handle returns Promise
  blocked: {
    fn: async (key) => (await blockedApp.handle(new Request('http://localhost/test', { headers: { 'x-forwarded-for': key } }))).status === 429,
    isSync: false
  },
  cleanup: () => store.shutdown?.()
})
