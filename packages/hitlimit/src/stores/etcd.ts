import type { Etcd3 } from 'etcd3'
import type { HitLimitStore } from '@joint-ops/hitlimit-types'
import { ConfigError } from '@joint-ops/hitlimit-types'
import { CasStore, KINDS, checkTimeout, expiresAt, type Kind, type State, type Stored } from './cas.js'

export interface EtcdStoreOptions {
  /** An `Etcd3` client from the `etcd3` package. */
  client: Etcd3
  /** Key prefix. Default: 'hitlimit:' */
  keyPrefix?: string
  /** How long a call may take, in ms, before it fails with a `StoreError`. Default: 2000 */
  timeout?: number
}

const MIN_WIDTH = 10_000
/** Seconds a lease outlives the last state it holds, so it never takes a live one with it. */
const GRACE = 5

class EtcdStore extends CasStore {
  // One lease per key would mean one per client: states that expire at about the same time
  // share one. Expiry is rounded up to a slot of at most half the state's lifetime.
  private readonly leases = new Map<string, { end: number, id: Promise<string> }>()

  constructor(private readonly client: Etcd3, private readonly prefix: string, timeout: number) {
    super('etcdStore', timeout)
  }

  private id(kind: Kind, key: string): string {
    return `${this.prefix}${kind}:${key}`
  }

  protected async read(kind: Kind, key: string): Promise<Stored | null> {
    const { kvs } = await this.client.get(this.id(kind, key)).exec()
    return kvs.length === 0 ? null : { state: JSON.parse(kvs[0].value.toString()) as State, token: kvs[0].mod_revision }
  }

  // One transaction: put if the key's revision is still the one read (none: never created)
  protected async write(kind: Kind, key: string, state: State, token: unknown): Promise<boolean> {
    const id = this.id(kind, key)
    const { slot, lease } = this.lease(expiresAt(state))
    try {
      const condition = token === null ? this.client.if(id, 'Create', '==', 0) : this.client.if(id, 'Mod', '==', token as string)
      const { succeeded } = await condition.then(this.client.put(id).value(JSON.stringify(state)).lease(await lease)).commit()
      return succeeded
    } catch (err) {
      // Revoked, or the server lost it: get a new one and try again
      this.leases.delete(slot)
      if (/lease not found/i.test((err as Error)?.message ?? '')) return false
      throw err
    }
  }

  private lease(until: number): { slot: string, lease: Promise<string> } {
    const now = Date.now()
    const width = Math.max(MIN_WIDTH, 2 ** Math.floor(Math.log2(Math.max(1, until - now)) - 1))
    const end = (Math.floor(until / width) + 1) * width
    const slot = `${width}:${end}`
    const known = this.leases.get(slot)
    if (known !== undefined) return { slot, lease: known.id }
    for (const [name, { end }] of this.leases) if (end <= now) this.leases.delete(name)
    const id = this.client.leaseClient.leaseGrant({ TTL: Math.ceil((end - now) / 1000) + GRACE }).then(granted => String(granted.ID))
    this.leases.set(slot, { end, id })
    return { slot, lease: id }
  }

  protected remove(key: string): Promise<unknown> {
    return Promise.all(KINDS.map(kind => this.client.delete().key(this.id(kind, key)).exec()))
  }
}

/**
 * Counts in etcd: every request reads the key and writes it in a transaction on its
 * revision. Window ends follow this process's clock; leases only clean up.
 */
export function etcdStore(options: EtcdStoreOptions): HitLimitStore {
  const client = options?.client
  if (client == null || typeof client.if !== 'function' || client.leaseClient === undefined) {
    throw new ConfigError('etcdStore: client must be an Etcd3 client from the etcd3 package')
  }
  const { keyPrefix = 'hitlimit:' } = options
  if (typeof keyPrefix !== 'string') throw new ConfigError('etcdStore: keyPrefix must be a string')
  return new EtcdStore(client, keyPrefix, checkTimeout('etcdStore', options.timeout))
}
