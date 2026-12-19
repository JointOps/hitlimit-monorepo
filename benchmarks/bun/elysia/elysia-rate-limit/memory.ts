import fs from 'node:fs'
import { run } from '../../../lib/runner.js'
import { Elysia } from 'elysia'
import { rateLimit } from 'elysia-rate-limit'

const pkg = JSON.parse(fs.readFileSync(new URL('../../../node_modules/elysia-rate-limit/package.json', import.meta.url), 'utf-8'))
const elysiaPkg = JSON.parse(fs.readFileSync(new URL('../../../node_modules/elysia/package.json', import.meta.url), 'utf-8'))

const app = new Elysia()
  .use(rateLimit({
    max: 1_000_000,
    duration: 60_000,
    headers: false, // hitlimit runs with headers off too
    generator: (req) => req.headers.get('x-forwarded-for') ?? 'unknown'
  }))
  .get('/test', () => 'ok')

const blockedApp = new Elysia()
  .use(rateLimit({
    max: 1,
    duration: 60_000,
    headers: false,
    generator: (req) => req.headers.get('x-forwarded-for') ?? 'unknown'
  }))
  .get('/test', () => 'ok')

await run({
  framework: 'elysia',
  library: 'elysia-rate-limit',
  store: 'memory',
  runtime: 'bun',
  versions: { 'elysia-rate-limit': pkg.version, elysia: elysiaPkg.version },
  fn: (key) => app.handle(new Request('http://localhost/test', { headers: { 'x-forwarded-for': key } })),
  isSync: false, // app.handle returns Promise
  blocked: {
    fn: async (key) => (await blockedApp.handle(new Request('http://localhost/test', { headers: { 'x-forwarded-for': key } }))).status === 429,
    isSync: false
  },
  cleanup: () => {}
})
