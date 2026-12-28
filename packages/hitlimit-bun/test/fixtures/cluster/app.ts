// The app of the cluster store tests: a primary, and workers that use clusterStore(). Runs
// as real processes, on Node (bundled by the test) and Bun.
//
//   MODE=rpc     two workers answer store calls sent to them over HTTP; the primary prints
//                their ports as JSON and takes the commands `stop` and `start` on stdin
//   MODE=shared  as rpc, but the workers share one port, so the primary also hands out connections
//   MODE=exit    a worker makes a call, shuts its store down and lets go; everything must end
//   MODE=pm2     (under PM2) an HTTP app: `/hit` answers whether the request is allowed
//   MODE=pm2-primary   the separate process for clusterPrimary({ pm2 })
import cluster from 'node:cluster'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { clusterPrimary, clusterStore } from '../../../src/stores/cluster.js'

const mode = process.env.MODE
const timeout = Number(process.env.TIMEOUT || 1000)

if (mode === 'pm2-primary') {
  const { default: pm2 } = await import('pm2' as string)
  await clusterPrimary({ pm2 }).ready
  console.log('primary ready')
} else if (mode === 'pm2') {
  const store = clusterStore({ timeout })
  http.createServer(async (req, res) => {
    const key = new URL(req.url!, 'http://x').searchParams.get('key')!
    try {
      const { count } = await store.hit(key, 60_000, 50)
      res.end(JSON.stringify({ pid: process.pid, count }))
    } catch (err) {
      res.statusCode = 500
      res.end(String((err as Error).message))
    }
  }).listen(Number(process.env.PORT), '127.0.0.1')
} else if (cluster.isPrimary) {
  let primary = process.env.NO_PRIMARY ? undefined : clusterPrimary()
  const ports: number[] = []
  const workers = Number(process.env.WORKERS || 2)
  cluster.on('message', (_worker, message) => {
    if (typeof message?.port !== 'number') return
    ports.push(message.port)
    if (ports.length === workers) console.log(JSON.stringify(ports))
  })
  cluster.on('exit', (_worker, code) => {
    if (mode === 'exit') { console.log(`worker exit ${code}`) }
  })
  for (let i = 0; i < workers; i++) cluster.fork()
  if (mode === 'rpc' || mode === 'shared') {
    // The primary's own store, and when a bucket it keeps expires
    const own = clusterStore({ timeout })
    http.createServer((req, res) => void answer(own, req, res)).listen(0, '127.0.0.1', function (this: any) { console.log(`primary ${this.address().port}`) })
    process.stdin.on('data', chunk => {
      for (const command of String(chunk).trim().split('\n')) {
        if (command === 'stop') primary?.stop()
        if (command === 'start') primary = clusterPrimary()
        console.log(`done ${command}`)
      }
    })
    process.stdin.on('end', () => process.exit(0))
  }
} else if (mode === 'exit') {
  const store = clusterStore({ timeout })
  console.log(`count ${(await store.hit('k', 1000, 5)).count}`)
  store.shutdown!()
  cluster.worker!.disconnect()
} else {
  const store = clusterStore({ timeout })
  const server = http.createServer((req, res) => void answer(store, req, res))
  server.listen({ port: 0, host: '127.0.0.1', exclusive: mode !== 'shared' }, () => { process.send!({ port: (server.address() as AddressInfo).port }) })
}

async function answer(store: any, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  let body = ''
  for await (const chunk of req) body += chunk
  const { method, args } = JSON.parse(body)
  try {
    const value = method === 'bucketExpiresAt'
      ? (globalThis as any)[Symbol.for('hitlimit.clusterPrimary')].buckets.get(args[0])?.fullAt
      : await store[method](...args)
    res.end(JSON.stringify({ value: value ?? null }))
  } catch (err: any) {
    res.end(JSON.stringify({ error: { name: err.name, message: err.message } }))
  }
}
