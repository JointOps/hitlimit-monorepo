import fs from 'node:fs'
import Fastify from 'fastify'
import rateLimit from '@fastify/rate-limit'
import Redis from 'ioredis'
import { run } from '../../../lib/runner.js'

const rateLimitPkg = JSON.parse(fs.readFileSync(new URL('../../../node_modules/@fastify/rate-limit/package.json', import.meta.url), 'utf-8'))
const fastifyVersion = JSON.parse(fs.readFileSync(new URL('../../../node_modules/fastify/package.json', import.meta.url), 'utf-8')).version

const redis = new Redis({ host: 'localhost', port: 6379, maxRetriesPerRequest: 1, lazyConnect: true })
try {
  await redis.connect()
  await redis.ping()
} catch {
  console.log('Redis not available, skipping')
  process.exit(0)
}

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
  redis,
  nameSpace: 'bench:node-fastify-frl:',
  addHeaders: noHeaders,
  addHeadersOnExceeding: noHeaders
})
app.get('/test', async () => 'ok')
await app.ready()

await run({
  framework: 'fastify',
  library: 'fastify-rate-limit',
  store: 'redis',
  runtime: 'node',
  versions: { '@fastify/rate-limit': rateLimitPkg.version, fastify: fastifyVersion, ioredis: JSON.parse(fs.readFileSync(new URL('../../../node_modules/ioredis/package.json', import.meta.url), 'utf-8')).version },
  fn: (key) => app.inject({ method: 'GET', url: '/test', remoteAddress: key }),
  isSync: false, // app.inject returns a Promise
  cleanup: async () => {
    await app.close()
    const keys = await redis.keys('bench:node-fastify-frl:*')
    if (keys.length) await redis.del(...keys)
    await redis.quit()
  }
})
