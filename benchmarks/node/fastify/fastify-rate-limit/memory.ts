import fs from 'node:fs'
import Fastify from 'fastify'
import rateLimit from '@fastify/rate-limit'
import { run } from '../../../lib/runner.js'

const rateLimitPkg = JSON.parse(fs.readFileSync(new URL('../../../node_modules/@fastify/rate-limit/package.json', import.meta.url), 'utf-8'))
const fastifyVersion = JSON.parse(fs.readFileSync(new URL('../../../node_modules/fastify/package.json', import.meta.url), 'utf-8')).version

// The real plugin on a real Fastify instance, driven the same way as the
// hitlimit Fastify benchmark. Headers are off on both sides; the default
// keyGenerator is request.ip, same as hitlimit's.
const noHeaders = {
  'x-ratelimit-limit': false,
  'x-ratelimit-remaining': false,
  'x-ratelimit-reset': false,
  'retry-after': false
}

const app = Fastify()
await app.register(rateLimit, {
  max: 1_000_000,
  timeWindow: 60_000,
  addHeaders: noHeaders,
  addHeadersOnExceeding: noHeaders
})
app.get('/test', async () => 'ok')
await app.ready()

const blockedApp = Fastify()
await blockedApp.register(rateLimit, {
  max: 1,
  timeWindow: 60_000,
  addHeaders: noHeaders,
  addHeadersOnExceeding: noHeaders
})
blockedApp.get('/test', async () => 'ok')
await blockedApp.ready()

await run({
  framework: 'fastify',
  library: 'fastify-rate-limit',
  store: 'memory',
  runtime: 'node',
  versions: { '@fastify/rate-limit': rateLimitPkg.version, fastify: fastifyVersion },
  fn: (key) => app.inject({ method: 'GET', url: '/test', remoteAddress: key }),
  isSync: false, // app.inject returns a Promise
  blocked: {
    fn: async (key) => (await blockedApp.inject({ method: 'GET', url: '/test', remoteAddress: key })).statusCode === 429,
    isSync: false
  },
  cleanup: async () => {
    await app.close()
    await blockedApp.close()
  }
})
