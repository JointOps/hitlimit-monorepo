import {
  CreateTableCommand, DeleteItemCommand, GetItemCommand, PutItemCommand, UpdateItemCommand, UpdateTimeToLiveCommand,
  waitUntilTableExists, type AttributeValue, type DynamoDBClient
} from '@aws-sdk/client-dynamodb'
import type { HitLimitStore, StoreResult } from '@joint-ops/hitlimit-types'
import { ConfigError, StoreError } from '@joint-ops/hitlimit-types'
import { CasStore, KINDS, checkTimeout, expiresAt, hashKey, type Kind, type State, type Stored } from './cas.js'

export interface DynamoStoreOptions {
  /** A `DynamoDBClient` from `@aws-sdk/client-dynamodb` (v3). */
  client: DynamoDBClient
  /** The table: a string partition key named `pk` and no sort key. Turn on TTL for its `expiresAt` attribute. */
  tableName: string
  /**
   * Create the table on first use when it does not exist (on-demand billing, TTL on).
   * Calls made until it is there fail with a `StoreError` after `timeout`. Default: false
   */
  createTable?: boolean
  /** Prefix of the partition keys, at most 1,024 characters. Default: 'hitlimit:' */
  keyPrefix?: string
  /** How long a call may take, in ms, before it fails with a `StoreError`. Default: 2000 */
  timeout?: number
}

type Item = Record<string, AttributeValue>

/** What DynamoDB allows for a partition key. */
const MAX_KEY_BYTES = 2048
const ATTEMPTS = 20

const named = (err: unknown, name: string): boolean => (err as Error)?.name === name
const refused = (err: unknown): boolean => named(err, 'ConditionalCheckFailedException')
const N = (n: number): AttributeValue => ({ N: String(n) })
/** The TTL attribute is in whole seconds. DynamoDB deletes late, never early. */
const ttl = (until: number): AttributeValue => N(Math.ceil(until / 1000))

// Hits are two numbers (count, resetAt), so counting is one UpdateItem on the condition that
// the window is still running. The other states are JSON in one string attribute.
class DynamoStore extends CasStore {
  private tableReady: Promise<void> | null = null
  private isReady: boolean

  constructor(private readonly client: DynamoDBClient, private readonly table: string, create: boolean, private readonly prefix: string, timeout: number) {
    super('dynamoStore', timeout)
    this.isReady = !create
  }

  // One attempt at a time, not tied to the call that started it; the next call tries a failed one again
  protected override ready(): Promise<void> | void {
    if (this.isReady) return
    this.tableReady ??= this.create().then(() => { this.isReady = true }, err => {
      this.tableReady = null
      throw err
    })
    return this.tableReady
  }

  private async create(): Promise<void> {
    let created = true
    try {
      await this.client.send(new CreateTableCommand({
        TableName: this.table,
        AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
        BillingMode: 'PAY_PER_REQUEST'
      }))
    } catch (err) {
      if (!named(err, 'ResourceInUseException')) throw err
      created = false // it exists, or another process is creating it
    }
    await waitUntilTableExists({ client: this.client, maxWaitTime: 120, minDelay: 1, maxDelay: 5 }, { TableName: this.table })
    if (!created) return
    await this.client.send(new UpdateTimeToLiveCommand({
      TableName: this.table,
      TimeToLiveSpecification: { Enabled: true, AttributeName: 'expiresAt' }
    }))
  }

  protected override explain(err: unknown): StoreError | undefined {
    if (!named(err, 'ResourceNotFoundException')) return undefined
    return new StoreError(`dynamoStore: the table '${this.table}' does not exist in this region. Create it (partition key 'pk', a string), or set createTable: true.`, err as Error)
  }

  private key(kind: Kind, key: string): Item {
    const pk = `${this.prefix}${kind}:${key}`
    // ':' and '#' keep hashed keys apart from keys that look like a hash
    return { pk: { S: Buffer.byteLength(pk) <= MAX_KEY_BYTES ? pk : `${this.prefix}${kind}#${hashKey(key)}` } }
  }

  protected async read(kind: Kind, key: string): Promise<Stored | null> {
    const { Item: item } = await this.client.send(new GetItemCommand({ TableName: this.table, Key: this.key(kind, key), ConsistentRead: true }))
    if (item === undefined) return null
    return { state: item.state?.S !== undefined ? JSON.parse(item.state.S) as State : [Number(item.count.N), Number(item.resetAt.N)], token: item }
  }

  // On the condition that the item still holds what was read. An equal value is as good as
  // an unchanged one: the new state depends on nothing else.
  protected async write(kind: Kind, key: string, state: State, token: unknown): Promise<boolean> {
    const old = token as Item | null
    const names = kind === 'h' ? ['count', 'resetAt'] : ['state']
    const values: AttributeValue[] = kind === 'h' ? [N(state[0]), N(state[1])] : [{ S: JSON.stringify(state) }]
    try {
      await this.client.send(new PutItemCommand({
        TableName: this.table,
        Item: { ...this.key(kind, key), expiresAt: ttl(expiresAt(state)), ...Object.fromEntries(names.map((name, i) => [name, values[i]])) },
        ...(old === null
          ? { ConditionExpression: 'attribute_not_exists(pk)' }
          : {
              ConditionExpression: names.map((_, i) => `#${i} = :${i}`).join(' AND '),
              ExpressionAttributeNames: Object.fromEntries(names.map((name, i) => [`#${i}`, name])),
              ExpressionAttributeValues: Object.fromEntries(names.map((name, i) => [`:${i}`, old[name]]))
            })
      }))
      return true
    } catch (err) {
      if (refused(err)) return false
      throw err
    }
  }

  protected remove(key: string): Promise<unknown> {
    return Promise.all(KINDS.map(kind => this.client.send(new DeleteItemCommand({ TableName: this.table, Key: this.key(kind, key) }))))
  }

  // One write per request: add to the running window, or, when there is none, start one on
  // the condition that there still is none.
  override hit(key: string, windowMs: number, limit: number, cost = 1): Promise<StoreResult> {
    if (cost <= 0) return super.hit(key, windowMs, limit, cost)
    return this.call(async call => {
      const command = { TableName: this.table, Key: this.key('h', key), ReturnValues: 'ALL_NEW' as const }
      for (let attempt = 0; attempt < ATTEMPTS && !call.over; attempt++) {
        const now = Date.now()
        const names = { '#c': 'count', '#r': 'resetAt' }
        try {
          const { Attributes: item } = await this.client.send(new UpdateItemCommand({
            ...command,
            UpdateExpression: 'ADD #c :cost',
            ConditionExpression: '#r > :now',
            ExpressionAttributeNames: names,
            ExpressionAttributeValues: { ':cost': N(cost), ':now': N(now) }
          }))
          return { count: Number(item!.count.N), resetAt: Number(item!.resetAt.N) }
        } catch (err) {
          if (!refused(err)) throw err
        }
        try {
          await this.client.send(new UpdateItemCommand({
            ...command,
            UpdateExpression: 'SET #c = :cost, #r = :reset, #t = :ttl',
            ConditionExpression: 'attribute_not_exists(pk) OR #r <= :now',
            ExpressionAttributeNames: { ...names, '#t': 'expiresAt' },
            ExpressionAttributeValues: { ':cost': N(cost), ':now': N(now), ':reset': N(now + windowMs), ':ttl': ttl(now + windowMs) }
          }))
          return { count: cost, resetAt: now + windowMs }
        } catch (err) {
          if (!refused(err)) throw err // another request started the window: count in it
        }
      }
      throw new StoreError(`dynamoStore: the window kept ending while the request was being counted (tried ${ATTEMPTS} times)`)
    })
  }
}

/**
 * Counts in a DynamoDB table. A fixed-window request is one conditional `UpdateItem` (two
 * when it starts a window); sliding window, token bucket, bans and refunds read the item and
 * write it on the condition that it has not changed. Window ends follow this process's
 * clock; the TTL attribute only cleans up.
 */
export function dynamoStore(options: DynamoStoreOptions): HitLimitStore {
  if (options?.client == null || typeof options.client.send !== 'function') {
    throw new ConfigError('dynamoStore: client must be a DynamoDBClient from @aws-sdk/client-dynamodb')
  }
  const { client, tableName, createTable = false, keyPrefix = 'hitlimit:' } = options
  if (typeof tableName !== 'string' || tableName === '') throw new ConfigError('dynamoStore: tableName is required')
  if (typeof keyPrefix !== 'string' || Buffer.byteLength(keyPrefix) > 1024) throw new ConfigError('dynamoStore: keyPrefix must be a string of at most 1,024 bytes')
  return new DynamoStore(client, tableName, createTable === true, keyPrefix, checkTimeout('dynamoStore', options.timeout))
}
