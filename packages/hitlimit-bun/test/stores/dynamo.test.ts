import { describe, it, expect, beforeAll, afterAll } from 'bun:test'

// ---------------------------------------------------------------------------------------
// Everything below this line is the same in the Node and Bun packages.
// ---------------------------------------------------------------------------------------

import {
  DescribeTableCommand, DescribeTimeToLiveCommand, DeleteTableCommand, DynamoDBClient, GetItemCommand, ListTablesCommand
} from '@aws-sdk/client-dynamodb'
import { ConfigError, StoreError } from '@joint-ops/hitlimit-types'
import { dynamoStore } from '../../src/stores/dynamo.js'
import { describeKvStore, reachable, type KvConnection } from './kv.suite.js'

const url = new URL(process.env.DYNAMODB_URL || 'http://127.0.0.1:8000')
const host = url.hostname
const port = Number(url.port)
const tableName = `hitlimit_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
const clientFor = (h: string, p: number) => new DynamoDBClient({
  endpoint: `http://${h}:${p}`, region: 'us-east-1', credentials: { accessKeyId: 'test', secretAccessKey: 'test' }, maxAttempts: 1
})

const open = async (h: string, p: number): Promise<KvConnection> => {
  const client = clientFor(h, p)
  return {
    store: options => dynamoStore({ client, tableName, createTable: true, ...options }),
    raw: async (prefix, kind, key) => {
      const { Item: item } = await client.send(new GetItemCommand({ TableName: tableName, Key: { pk: { S: `${prefix}${kind}:${key}` } }, ConsistentRead: true }))
      if (item === undefined) return null
      return item.state?.S !== undefined ? JSON.parse(item.state.S) : [Number(item.count.N), Number(item.resetAt.N)]
    },
    ping: () => client.send(new ListTablesCommand({})),
    close: () => client.destroy()
  }
}

let up = false
const tables = [tableName]
beforeAll(async () => { up = await reachable(host, port) })
afterAll(async () => {
  if (!up) return
  const client = clientFor(host, port)
  for (const TableName of tables) await client.send(new DeleteTableCommand({ TableName })).catch(() => {})
  client.destroy()
})

describeKvStore({ describe, it, expect, beforeAll, afterAll }, {
  name: 'dynamoStore', host, port, required: process.env.DYNAMODB_URL !== undefined, open
})

describe('dynamoStore', () => {
  it('refuses missing or wrong options', () => {
    const client = clientFor(host, port)
    expect(() => dynamoStore({ tableName: 'x' } as any)).toThrow(ConfigError)
    expect(() => dynamoStore({ client } as any)).toThrow('tableName')
    expect(() => dynamoStore({ client, tableName: 'x', timeout: 0 })).toThrow('timeout')
    expect(() => dynamoStore({ client, tableName: 'x', keyPrefix: 'x'.repeat(1025) })).toThrow('keyPrefix')
    client.destroy()
  })

  it('without createTable a missing table is a StoreError that names it, and no table is made', async () => {
    if (!up) return
    const client = clientFor(host, port)
    const missing = `${tableName}_missing`
    const failed = await Promise.resolve(dynamoStore({ client, tableName: missing }).hit('k', 1000, 1)).catch(err => err)
    expect(failed).toBeInstanceOf(StoreError)
    expect(failed.message).toContain(missing)
    expect(failed.message).toContain('createTable')
    expect((await client.send(new ListTablesCommand({}))).TableNames).not.toContain(missing)
    client.destroy()
  })

  it('createTable: several stores starting at once make one table, on demand, with TTL on expiresAt', async () => {
    if (!up) return
    const client = clientFor(host, port)
    const made = `${tableName}_made`
    tables.push(made)
    const stores = Array.from({ length: 5 }, () => dynamoStore({ client, tableName: made, createTable: true, timeout: 10_000 }))
    const counts = await Promise.all(stores.map(async s => (await s.hit('k', 60_000, 10)).count))
    expect(counts.sort()).toEqual([1, 2, 3, 4, 5])
    const { Table: table } = await client.send(new DescribeTableCommand({ TableName: made }))
    expect(table!.KeySchema).toEqual([{ AttributeName: 'pk', KeyType: 'HASH' }])
    expect(table!.BillingModeSummary?.BillingMode).toBe('PAY_PER_REQUEST')
    let ttl
    for (let i = 0; i < 20 && ttl?.TimeToLiveStatus !== 'ENABLED'; i++) {
      ttl = (await client.send(new DescribeTimeToLiveCommand({ TableName: made }))).TimeToLiveDescription
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    expect(ttl).toMatchObject({ TimeToLiveStatus: 'ENABLED', AttributeName: 'expiresAt' })
    client.destroy()
  }, 20_000)

  it('a fixed-window request is one UpdateItem', async () => {
    if (!up) return
    const client = clientFor(host, port)
    const store = dynamoStore({ client, tableName, createTable: true, keyPrefix: `one${Date.now()}:` })
    await store.hit('k', 60_000, 10)
    const sent: string[] = []
    client.middlewareStack.add((next, context) => args => { sent.push(context.commandName as string); return next(args) }, { step: 'initialize' })
    await store.hit('k', 60_000, 10)
    await store.hit('k', 60_000, 10, 4)
    expect(sent).toEqual(['UpdateItemCommand', 'UpdateItemCommand'])
    client.destroy()
  })
})
