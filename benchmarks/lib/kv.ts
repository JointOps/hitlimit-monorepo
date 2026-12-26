/**
 * DynamoDB, etcd and Memcached: one benchmark for all three stores, both libraries and both
 * runtimes. The files under <runtime>/store/<library>/<store>.ts only say which one to run.
 *
 * Both libraries talk to the same server with the same number of calls. Each gets the client
 * it is written for: the same package for etcd, the two faces of the AWS SDK for DynamoDB,
 * and `memcache-client` (hitlimit) against `memcached` (rate-limiter-flexible).
 */
import { run } from './runner.js'
import { depVersion, hitlimitModule, hitlimitVersion } from './pkg.js'

export type KvStore = 'dynamodb' | 'etcd' | 'memcached'
export type KvLibrary = 'hitlimit' | 'rate-limiter-flexible'
type Runtime = 'node' | 'bun'

interface Target {
  fn: (key: string) => Promise<unknown>
  versions: Record<string, string>
  cleanup: () => unknown
}

const WINDOW_MS = 60_000
const LIMIT = 1_000_000

// Every etcd write waits for the disk, and DynamoDB Local is an emulator: 50,000 calls a run
// would take hours. Memcached is as quick as Redis and keeps the default.
const ITERATIONS: Partial<Record<KvStore, number>> = { dynamodb: 5_000, etcd: 5_000 }

/** DynamoDB Local has no health check, so its container is "up" before it answers. */
async function answers(ping: () => Promise<unknown>): Promise<boolean> {
  for (let i = 0; i < 20; i++) {
    try {
      await ping()
      return true
    } catch {
      await new Promise((r) => setTimeout(r, 500))
    }
  }
  return false
}

async function openDynamo(library: KvLibrary, runtime: Runtime): Promise<Target | null> {
  const { DynamoDB } = await import('@aws-sdk/client-dynamodb')
  // DynamoDB extends DynamoDBClient: rate-limiter-flexible needs the former, hitlimit takes either
  const client = new DynamoDB({
    endpoint: 'http://127.0.0.1:8000', region: 'us-east-1', credentials: { accessKeyId: 'test', secretAccessKey: 'test' }
  })
  if (!(await answers(() => client.listTables({})))) return null
  const TableName = `bench_${runtime}_${library.replace(/-/g, '_')}`
  await client.deleteTable({ TableName }).catch(() => {})
  const cleanup = async () => {
    await client.deleteTable({ TableName }).catch(() => {})
    client.destroy()
  }
  const versions = { '@aws-sdk/client-dynamodb': depVersion('@aws-sdk/client-dynamodb') }
  if (library === 'hitlimit') {
    const { dynamoStore } = await hitlimitModule(runtime === 'bun' ? 'hitlimit-bun' : 'hitlimit', 'stores/dynamo.js')
    const store = dynamoStore({ client, tableName: TableName, createTable: true })
    await store.hit('ready', WINDOW_MS, LIMIT)
    return { fn: (key) => store.hit(key, WINDOW_MS, LIMIT), versions, cleanup }
  }
  const { RateLimiterDynamo } = await import('rate-limiter-flexible')
  const limiter = await new Promise<InstanceType<typeof RateLimiterDynamo>>((resolve, reject) => {
    const made = new RateLimiterDynamo(
      { storeClient: client, tableName: TableName, points: LIMIT, duration: WINDOW_MS / 1000 },
      (err?: unknown) => (err ? reject(err) : resolve(made))
    )
  })
  return { fn: (key) => limiter.consume(key), versions, cleanup }
}

async function openEtcd(library: KvLibrary, runtime: Runtime): Promise<Target | null> {
  const { Etcd3 } = await import('etcd3')
  const client = new Etcd3({ hosts: 'http://127.0.0.1:2379' })
  if (!(await answers(() => client.maintenance.status()))) return null
  const keyPrefix = `bench:${runtime}:${library}`
  const cleanup = async () => {
    await client.delete().prefix(keyPrefix)
    client.close()
  }
  await client.delete().prefix(keyPrefix)
  const versions = { etcd3: depVersion('etcd3') }
  if (library === 'hitlimit') {
    const { etcdStore } = await hitlimitModule(runtime === 'bun' ? 'hitlimit-bun' : 'hitlimit', 'stores/etcd.js')
    const store = etcdStore({ client, keyPrefix: `${keyPrefix}:` })
    return { fn: (key) => store.hit(key, WINDOW_MS, LIMIT), versions, cleanup }
  }
  // The atomic one: RateLimiterEtcdNonAtomic loses counts, so it is not the same job
  const { RateLimiterEtcd } = await import('rate-limiter-flexible')
  const limiter = new RateLimiterEtcd({ storeClient: client, points: LIMIT, duration: WINDOW_MS / 1000, keyPrefix })
  return { fn: (key) => limiter.consume(key), versions, cleanup }
}

async function openMemcached(library: KvLibrary, runtime: Runtime): Promise<Target | null> {
  const keyPrefix = `bench:${runtime}:${library}`
  if (library === 'hitlimit') {
    const { MemcacheClient } = await import('memcache-client')
    const client = new MemcacheClient({ server: '127.0.0.1:11211', cmdTimeout: 5000 })
    if (!(await answers(() => client.version()))) return null
    const { memcachedStore } = await hitlimitModule(runtime === 'bun' ? 'hitlimit-bun' : 'hitlimit', 'stores/memcached.js')
    const store = memcachedStore({ client, keyPrefix: `${keyPrefix}:` })
    return {
      fn: (key) => store.hit(key, WINDOW_MS, LIMIT),
      versions: { 'memcache-client': depVersion('memcache-client') },
      cleanup: () => client.shutdown()
    }
  }
  // @ts-ignore: the package has no types
  const { default: Memcached } = await import('memcached')
  const client = new Memcached('127.0.0.1:11211')
  const ping = () => new Promise<void>((resolve, reject) => client.version((err: unknown) => (err ? reject(err) : resolve())))
  if (!(await answers(ping))) return null
  const { RateLimiterMemcache } = await import('rate-limiter-flexible')
  const limiter = new RateLimiterMemcache({ storeClient: client, points: LIMIT, duration: WINDOW_MS / 1000, keyPrefix })
  return {
    fn: (key) => limiter.consume(key),
    versions: { memcached: depVersion('memcached') },
    cleanup: () => client.end()
  }
}

const OPEN = { dynamodb: openDynamo, etcd: openEtcd, memcached: openMemcached }

export async function runKv(store: KvStore, library: KvLibrary, runtime: Runtime): Promise<void> {
  const target = await OPEN[store](library, runtime)
  if (target === null) {
    console.log(`${store} not available, skipping`)
    process.exit(0)
  }
  const own = library === 'hitlimit'
    ? { [runtime === 'bun' ? 'hitlimit-bun' : 'hitlimit']: hitlimitVersion(runtime === 'bun' ? 'hitlimit-bun' : 'hitlimit') }
    : { 'rate-limiter-flexible': depVersion('rate-limiter-flexible') }
  await run({
    framework: 'store', library, store, runtime,
    versions: { ...own, ...target.versions },
    fn: target.fn,
    isSync: false,
    iterations: ITERATIONS[store],
    // Many calls at once on one key: rate-limiter-flexible's etcd limiter gives up after five
    // lost races, so there is nothing to compare. The other scenarios use different keys.
    serialOnly: store === 'etcd' ? ['single-ip'] : undefined,
    cleanup: async () => { await target.cleanup() }
  })
  process.exit(0)
}
