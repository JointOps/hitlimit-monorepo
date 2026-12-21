import fs from 'node:fs'
import { run } from '../../../lib/runner.js'
import Fastify from 'fastify'
import { hitlimit } from '../../../../packages/hitlimit/dist/fastify.js'
import { memoryStore } from '../../../../packages/hitlimit/dist/stores/memory.js'

const version = fs.readFileSync(new URL('../../../../VERSION', import.meta.url), 'utf-8').trim()
const fastifyVersion = JSON.parse(fs.readFileSync(new URL('../../../node_modules/fastify/package.json', import.meta.url), 'utf-8')).version
const store = memoryStore()
const app = Fastify()
await app.register(hitlimit, {
  limit: 1_000_000,
  window: '1m',
  store,
  headers: { standard: false, legacy: false }
})
app.get('/test', async () => 'ok')
await app.ready()

const blockedApp = Fastify()
await blockedApp.register(hitlimit, {
  limit: 1,
  window: '1m',
  store: memoryStore(),
  headers: { standard: false, legacy: false, retryAfter: false }
})
blockedApp.get('/test', async () => 'ok')
await blockedApp.ready()

await run({
  framework: 'fastify',
  library: 'hitlimit',
  store: 'memory',
  runtime: 'node',
  versions: { hitlimit: version, fastify: fastifyVersion },
  fn: (key) => app.inject({ method: 'GET', url: '/test', remoteAddress: key }),
  isSync: false, // app.inject returns a Promise
  blocked: {
    fn: async (key) => (await blockedApp.inject({ method: 'GET', url: '/test', remoteAddress: key })).statusCode === 429,
    isSync: false
  },
  cleanup: () => store.shutdown?.()
})
