import type {
  BanInfo, HitLimitInfo, HitLimitOptions, HitLimitResult, LimitRule, ResolvedConfig, StoreResult, TierConfig
} from '@joint-ops/hitlimit-types'
import { ConfigError } from '@joint-ops/hitlimit-types'
import { resolveConfig } from './config.js'
import { checkLimit } from './limiter.js'
import { listsNeedAddress } from './lists.js'
import { logBlocked, logDenied, logHook, logStoreError } from './log.js'
import { simpleCounter } from './strategy.js'
import { memoryStore } from '../stores/memory.js'

// Limits the messages on WebSocket connections, for every adapter that has them (ws,
// Bun.serve, Hono). Each message is one request to the limiter; one over the limit is not
// handed to the app.
//
// Order is kept: with a synchronous store and key a message is decided and handed on in the
// same step. When an answer takes time, the checks run side by side but the messages are
// handed on one after another as they arrived, and the socket's `close` comes after them.

type MaybePromise<T> = T | Promise<T>
type PerSocket<TSocket, TRequest, T> = (socket: TSocket, request: TRequest) => MaybePromise<T>

/** What `onLimit` can be. */
export type OnLimit<TSocket> = 'drop' | 'close' | ((socket: TSocket, info: HitLimitInfo) => unknown)

type Changed =
  | 'key' | 'limit' | 'tier' | 'tiers' | 'limits' | 'group' | 'cost' | 'skip' | 'allowList' | 'blockList' | 'onBan' | 'onStoreError'
type NotOnASocket =
  | 'headers' | 'queue' | 'skipSuccessfulRequests' | 'skipFailedRequests' | 'isFailure' | 'response' | 'blockResponse'
type MessageLimit<TSocket, TRequest> = number | PerSocket<TSocket, TRequest, number>
type MessageList<TSocket, TRequest> = readonly string[] | ((socket: TSocket, key: string, request: TRequest) => MaybePromise<boolean>)

/**
 * The limiter's own options for messages on a WebSocket. The functions get the socket and
 * the request that opened it. Not available, because a socket has no response: `headers`,
 * `response`, `blockResponse`, `queue`, `skipSuccessfulRequests`, `skipFailedRequests` and
 * `isFailure` (a `ConfigError`).
 */
export interface MessageLimitOptions<TSocket, TRequest, TMessage> extends Omit<HitLimitOptions<never>, Changed | NotOnASocket> {
  /** Whose count a message goes to. Default: the client's address when the socket opened, so all of a client's connections share one count. Called for every message. */
  key?: PerSocket<TSocket, TRequest, string>
  /**
   * What happens to a message over the limit. It never reaches your handler.
   * - `'drop'` (default): nothing else.
   * - `'close'`: the socket is closed with code 1008.
   * - a function: called with the socket and the limit details, for example to tell the client.
   */
  onLimit?: OnLimit<TSocket>
  /** How much a message counts: a number, or a function that gets the message, for example to charge large ones more. Default 1. */
  cost?: number | ((message: TMessage, socket: TSocket, request: TRequest) => MaybePromise<number>)
  /** Messages to let through without counting. */
  skip?: (message: TMessage, socket: TSocket, request: TRequest) => MaybePromise<boolean>
  limit?: MessageLimit<TSocket, TRequest>
  tier?: PerSocket<TSocket, TRequest, string>
  tiers?: Record<string, Omit<TierConfig, 'limit'> & { limit: MessageLimit<TSocket, TRequest> }>
  limits?: Array<Omit<LimitRule, 'limit'> & { limit: MessageLimit<TSocket, TRequest> }>
  group?: string | PerSocket<TSocket, TRequest, string>
  /** As in `HitLimitOptions`; a message from a blocked client is treated like one over the limit. */
  allowList?: MessageList<TSocket, TRequest>
  /** As in `HitLimitOptions`; a message from a blocked client is treated like one over the limit. */
  blockList?: MessageList<TSocket, TRequest>
  /** As in `HitLimitOptions`; the socket and request are `undefined` when `consume(key)` caused the ban. */
  onBan?: (info: BanInfo, socket: TSocket | undefined, request: TRequest | undefined) => unknown
  /** Decides when the store (or one of your functions) fails: `'allow'` hands the message on, `'deny'` treats it as over the limit. Default: allow. */
  onStoreError?: (error: Error, socket: TSocket, request: TRequest) => MaybePromise<'allow' | 'deny'>
}

export interface MessageEventOf<TSocket, TRequest, TMessage> {
  socket: TSocket
  request: TRequest
  message: TMessage
  /** The client's address as the default key (grouped for IPv6) and as the lists compare it */
  address: string
  listAddress: string
}

/** What an adapter does with its kind of socket. */
export interface MessageAdapter<TSocket> {
  /** Named in errors */
  name: string
  close(socket: TSocket, code: number, reason: string): void
  /** Stops reading from the socket while too many messages wait for an answer. Without them, messages beyond `MAX_WAITING` are over the limit. */
  pause?(socket: TSocket): void
  resume?(socket: TSocket): void
}

export interface MessageConnection<TSocket, TMessage> {
  /** Decides a message and, when it is within the limit, calls `deliver`. Returns what a `deliver` called at once returned. */
  receive(socket: TSocket, message: TMessage, deliver: () => unknown): unknown
  /** Runs `fn` after every message received so far has been decided: at once when none is waiting. */
  after(fn: () => unknown): unknown
}

const NOT_ON_A_SOCKET: readonly NotOnASocket[] = [
  'headers', 'queue', 'skipSuccessfulRequests', 'skipFailedRequests', 'isFailure', 'response', 'blockResponse'
]

const CLOSE_CODE = 1008 // policy violation
const CLOSE_REASON = 'Rate limit exceeded'
const PAUSE_AT = 100
const RESUME_AT = 50
/** Per socket that cannot be paused: how many messages, or bytes, may wait for the store's answer. */
const MAX_WAITING = 10_000
const MAX_WAITING_BYTES = 16 * 1024 * 1024

const sizeOf = (message: any): number => message?.byteLength ?? message?.length ?? message?.size ?? 0
const isThenable = (value: unknown): value is Promise<unknown> =>
  value !== null && typeof value === 'object' && typeof (value as Promise<unknown>).then === 'function'

export function messageLimiter<TSocket, TRequest, TMessage>(
  options: MessageLimitOptions<TSocket, TRequest, TMessage>,
  adapter: MessageAdapter<TSocket>
): {
  config: ResolvedConfig<MessageEventOf<TSocket, TRequest, TMessage>>
  /** Whether a connection needs `listAddress` */
  needsListAddress: boolean
  connect(request: TRequest, address: string, listAddress: string): MessageConnection<TSocket, TMessage>
} {
  type Event = MessageEventOf<TSocket, TRequest, TMessage>
  const { onLimit = 'drop', cost, skip, key, tiers, limits, onBan, onStoreError } = options
  for (const name of NOT_ON_A_SOCKET) {
    if ((options as any)[name] !== undefined) {
      throw new ConfigError(`${name} is not available for WebSocket messages (${adapter.name}): there is no response to change or to wait for. Remove it.`)
    }
  }
  if (onLimit !== 'drop' && onLimit !== 'close' && typeof onLimit !== 'function') {
    throw new ConfigError(`onLimit must be 'drop', 'close' or a function (got ${typeof onLimit === 'string' ? `'${onLimit}'` : typeof onLimit})`)
  }

  const perSocket = (value: any) => typeof value === 'function' ? (e: Event) => value(e.socket, e.request) : value
  const list = (value: any) => typeof value === 'function' ? (e: Event, k: string) => value(e.socket, k, e.request) : value
  const withLimit = (rule: any) => rule !== null && typeof rule === 'object' ? { ...rule, limit: perSocket(rule.limit) } : rule
  const mapped: HitLimitOptions<Event> = {
    ...options as any,
    key: key === undefined ? undefined : perSocket(key),
    limit: perSocket(options.limit),
    tier: perSocket(options.tier),
    tiers: tiers !== null && typeof tiers === 'object' ? Object.fromEntries(Object.entries(tiers).map(([name, tier]) => [name, withLimit(tier)])) : tiers,
    limits: Array.isArray(limits) ? limits.map(withLimit) : limits,
    group: perSocket(options.group),
    cost: typeof cost === 'function' ? (e: Event) => cost(e.message, e.socket, e.request) : cost,
    skip: typeof skip === 'function' ? (e: Event) => skip(e.message, e.socket, e.request) : skip,
    allowList: list(options.allowList),
    blockList: list(options.blockList),
    onBan: typeof onBan === 'function' ? (info: BanInfo, e?: Event) => onBan(info, e?.socket, e?.request) : onBan,
    onStoreError: typeof onStoreError === 'function' ? (error: Error, e: Event) => onStoreError(error, e.socket, e.request) : onStoreError
  }
  const needsListAddress = listsNeedAddress(mapped)
  const config = resolveConfig(mapped, options.store ?? memoryStore(), (e: Event) => e.address, needsListAddress ? (e: Event) => e.listAddress : undefined)
  const { logger, limit, windowMs } = config

  const noInfo = (resetIn = 0): HitLimitInfo => ({ limit, remaining: 0, resetIn, resetAt: resetIn === 0 ? 0 : Date.now() + resetIn * 1000, key: '' })

  // null: hand it on; otherwise the details for onLimit
  type Verdict = HitLimitInfo | null

  const failed = async (error: unknown, e: Event): Promise<Verdict> => {
    const action = await config.onStoreError(error as Error, e)
    logStoreError(logger, error, action)
    return action === 'deny' ? noInfo() : null
  }

  const full = async (e: Event): Promise<Verdict> => {
    let result: HitLimitResult
    try {
      if (config.skip && await config.skip(e)) return null
      result = await checkLimit(config, e)
    } catch (error) {
      return failed(error, e)
    }
    if (result.allowed) return null
    logDenied(logger, result)
    return result.info
  }

  // The adapters' simple path: a plain key and a synchronous store decide without waiting
  const counter = config.tier && config.tiers || config.ban || config.group || config.skip ? null : simpleCounter(config)
  const simple = (e: Event): MaybePromise<Verdict> => {
    let id: MaybePromise<string>
    const judge = (name: string, { count, resetAt }: StoreResult): Verdict => {
      if (count <= limit) return null
      const resetIn = Math.max(0, Math.ceil((resetAt - Date.now()) / 1000))
      logBlocked(logger, name, limit, resetIn)
      return { limit, remaining: 0, resetIn, resetAt, key: name }
    }
    try {
      id = config.key(e)
      if (typeof id !== 'string') {
        return Promise.resolve(id).then(async name => judge(name, await counter!.hit(name, windowMs, limit))).catch(error => failed(error, e))
      }
      const name = id
      const result = counter!.hit(name, windowMs, limit)
      return isThenable(result) ? (result as Promise<StoreResult>).then(r => judge(name, r)).catch(error => failed(error, e)) : judge(name, result as StoreResult)
    } catch (error) {
      return failed(error, e)
    }
  }
  const decide = counter === null ? full : simple

  const hookFailed = (error: unknown) => logHook(logger, 'hitlimit: onLimit failed', { error })

  return {
    config,
    needsListAddress,
    connect(request, address, listAddress) {
      let waiting = 0
      let bytes = 0
      let closed = false
      let paused = false
      let tail: Promise<unknown> = Promise.resolve()

      const refuse = (socket: TSocket, info: HitLimitInfo) => {
        if (onLimit === 'drop') return
        if (onLimit === 'close') {
          closed = true
          adapter.close(socket, CLOSE_CODE, CLOSE_REASON)
          return
        }
        try {
          const done = onLimit(socket, info)
          if (isThenable(done)) done.then(undefined, hookFailed)
        } catch (error) {
          hookFailed(error)
        }
      }

      return {
        receive(socket, message, deliver) {
          if (closed) return
          const size = sizeOf(message)
          const overflow = adapter.pause === undefined && waiting > 0 && (waiting >= MAX_WAITING || bytes + size > MAX_WAITING_BYTES)
          const verdict = overflow ? noInfo(1) : decide({ socket, request, message, address, listAddress })
          if (waiting === 0 && !isThenable(verdict)) {
            return verdict === null ? deliver() : refuse(socket, verdict)
          }
          waiting++
          bytes += size
          if (waiting >= PAUSE_AT && !paused && adapter.pause !== undefined) {
            paused = true
            adapter.pause(socket)
          }
          tail = tail.then(() => verdict).then(info => {
            waiting--
            bytes -= size
            if (paused && waiting <= RESUME_AT) {
              paused = false
              adapter.resume!(socket)
            }
            if (closed) return
            if (info === null) deliver()
            else refuse(socket, info)
          }).catch(error => {
            // The app's handler threw: its own error, as if nothing were in between
            queueMicrotask(() => { throw error })
          })
        },
        after(fn) {
          if (waiting === 0) return fn()
          tail = tail.then(fn).catch(error => { queueMicrotask(() => { throw error }) })
        }
      }
    }
  }
}
