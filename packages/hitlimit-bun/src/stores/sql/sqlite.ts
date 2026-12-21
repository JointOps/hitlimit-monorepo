import type { BucketResult, SlidingResult } from '@joint-ops/hitlimit-types'
import { ConfigError } from '@joint-ops/hitlimit-types'
import { VALID_PREFIX } from './postgres.js'

/**
 * Every statement the SQLite store sends, for one table prefix. Parameters are positional
 * `?`; the comment on each field lists its values in order. The fixed-window table is
 * named by the prefix itself, the others by the prefix and a suffix (`hitlimit`,
 * `hitlimit_bans`, ... for the default prefix).
 */
export interface SqliteStatements {
  /** hits, bans, violations, sliding, buckets */
  ddl: string[]
  /** [key, resetAt, now, now]; then `hitRead` */
  hit: string
  /** [key, cost, resetAt, now, now]; then `hitRead` */
  hitCost: string
  /** [key]: count, reset_at */
  hitRead: string
  /** [cost, key, now]; then `peek` */
  refund: string
  /** [key, now]: count, reset_at of a live window */
  peek: string
  /** [key, now] */
  isBanned: string
  /** [key, expiresAt] */
  ban: string
  /** [key, now]: expires_at */
  banExpiresAt: string
  /** [key, resetAt, now, now]; then `violationRead` */
  violation: string
  /** [key]: count */
  violationRead: string
  /** get [key]: tokens, updated_at; set [key, ...bucketStep().write]; delete [key] */
  bucket: { get: string; set: string; delete: string }
  /** get [key]: win, ms, curr, prev; set [key, ...slideStep().write]; delete [key] */
  sliding: { get: string; set: string; delete: string }
  /** hits, bans, violations, buckets, sliding (each takes the key) */
  reset: string[]
  /** hits, bans, violations, buckets, sliding (each takes the time) */
  cleanup: string[]
}

export function sqliteStatements(tablePrefix: string): SqliteStatements {
  if (typeof tablePrefix !== 'string' || !VALID_PREFIX.test(tablePrefix)) {
    throw new ConfigError(`Invalid tablePrefix: ${tablePrefix}`)
  }
  const hits = tablePrefix
  const bans = `${tablePrefix}_bans`
  const violations = `${tablePrefix}_violations`
  const sliding = `${tablePrefix}_sliding`
  const buckets = `${tablePrefix}_buckets`

  return {
    ddl: [
      `
      CREATE TABLE IF NOT EXISTS ${hits} (
        key TEXT PRIMARY KEY,
        count INTEGER NOT NULL,
        reset_at INTEGER NOT NULL
      )
    `,
      `
      CREATE TABLE IF NOT EXISTS ${bans} (
        key TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      )
    `,
      `
      CREATE TABLE IF NOT EXISTS ${violations} (
        key TEXT PRIMARY KEY,
        count INTEGER NOT NULL DEFAULT 1,
        reset_at INTEGER NOT NULL
      )
    `,
      // Sliding windows: the current window's index, length and count, and the previous
      // window's count. The row can go once both windows are over (expires_at).
      `
      CREATE TABLE IF NOT EXISTS ${sliding} (
        key TEXT PRIMARY KEY,
        win INTEGER NOT NULL,
        ms INTEGER NOT NULL,
        curr INTEGER NOT NULL,
        prev INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      )
    `,
      // Token buckets: tokens (unrounded) as of updated_at; the row can go once expires_at
      // passes, because by then the bucket is full and a missing bucket reads as full.
      `
      CREATE TABLE IF NOT EXISTS ${buckets} (
        key TEXT PRIMARY KEY,
        tokens REAL NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      )
    `
    ],
    hit: `
      INSERT INTO ${hits} (key, count, reset_at) VALUES (?, 1, ?)
      ON CONFLICT(key) DO UPDATE SET
        count = CASE WHEN reset_at <= ? THEN 1 ELSE count + 1 END,
        reset_at = CASE WHEN reset_at <= ? THEN excluded.reset_at ELSE reset_at END
    `,
    // a positive cost other than 1: the same upsert, adding the cost instead of 1.
    hitCost: `
      INSERT INTO ${hits} (key, count, reset_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        count = CASE WHEN reset_at <= ? THEN excluded.count ELSE count + excluded.count END,
        reset_at = CASE WHEN reset_at <= ? THEN excluded.reset_at ELSE reset_at END
    `,
    hitRead: `SELECT count, reset_at FROM ${hits} WHERE key = ?`,
    // cost < 0 (a refund): only a live window changes, and never below 0.
    refund: `UPDATE ${hits} SET count = MAX(count + ?, 0) WHERE key = ? AND reset_at > ?`,
    peek: `SELECT count, reset_at FROM ${hits} WHERE key = ? AND reset_at > ?`,
    isBanned: `SELECT 1 FROM ${bans} WHERE key = ? AND expires_at > ?`,
    ban: `INSERT OR REPLACE INTO ${bans} (key, expires_at) VALUES (?, ?)`,
    banExpiresAt: `SELECT expires_at FROM ${bans} WHERE key = ? AND expires_at > ?`,
    violation: `
      INSERT INTO ${violations} (key, count, reset_at) VALUES (?, 1, ?)
      ON CONFLICT(key) DO UPDATE SET
        count = CASE WHEN reset_at <= ? THEN 1 ELSE count + 1 END,
        reset_at = CASE WHEN reset_at <= ? THEN excluded.reset_at ELSE reset_at END
    `,
    violationRead: `SELECT count FROM ${violations} WHERE key = ?`,
    bucket: {
      get: `SELECT tokens, updated_at FROM ${buckets} WHERE key = ?`,
      set: `INSERT OR REPLACE INTO ${buckets} (key, tokens, updated_at, expires_at) VALUES (?, ?, ?, ?)`,
      delete: `DELETE FROM ${buckets} WHERE key = ?`
    },
    sliding: {
      get: `SELECT win, ms, curr, prev FROM ${sliding} WHERE key = ?`,
      set: `INSERT OR REPLACE INTO ${sliding} (key, win, ms, curr, prev, expires_at) VALUES (?, ?, ?, ?, ?, ?)`,
      delete: `DELETE FROM ${sliding} WHERE key = ?`
    },
    reset: [
      `DELETE FROM ${hits} WHERE key = ?`,
      `DELETE FROM ${bans} WHERE key = ?`,
      `DELETE FROM ${violations} WHERE key = ?`,
      `DELETE FROM ${buckets} WHERE key = ?`,
      `DELETE FROM ${sliding} WHERE key = ?`
    ],
    cleanup: [
      `DELETE FROM ${hits} WHERE reset_at <= ?`,
      `DELETE FROM ${bans} WHERE expires_at <= ?`,
      `DELETE FROM ${violations} WHERE reset_at <= ?`,
      `DELETE FROM ${buckets} WHERE expires_at <= ?`,
      `DELETE FROM ${sliding} WHERE expires_at <= ?`
    ]
  }
}

/** The step's decision, and what to write for the key: `write` for `set` (after the key), or `remove` to delete the row. */
export interface Step<R> {
  result: R
  write?: unknown[]
  remove?: boolean
}

/**
 * The sliding window step, on the row read for the key (or none) at `now`. Run it between
 * the read and the write of one write transaction when it writes (cost other than 0).
 */
export function slideStep(row: any, now: number, windowMs: number, limit: number, cost: number, window: number | undefined): Step<SlidingResult> {
  const w = Math.floor(now / windowMs)
  const elapsedMs = now - w * windowMs
  const r = row == null ? null : { win: Number(row.win), ms: Number(row.ms), curr: Number(row.curr), prev: Number(row.prev) }
  const known = r != null && r.ms === windowMs
  let current = known && r.win === w ? r.curr : 0
  let previous = known ? (r.win === w ? r.prev : r.win === w - 1 ? r.curr : 0) : 0

  if (cost < 0) {
    let write: unknown[] | undefined
    if (known) {
      // A refund goes to the window the request was counted in, if it is still one of the two
      const target = window ?? w
      let curr = r.curr
      let prev = r.prev
      if (target === r.win) curr = Math.max(0, curr + cost)
      else if (target === r.win - 1) prev = Math.max(0, prev + cost)
      if (curr !== r.curr || prev !== r.prev) {
        write = [r.win, windowMs, curr, prev, (r.win + 2) * windowMs]
      }
      current = r.win === w ? curr : 0
      previous = r.win === w ? prev : r.win === w - 1 ? curr : 0
    }
    return { result: { allowed: true, current, previous, window: w, elapsedMs }, write }
  }

  const allowed = Math.floor(previous * (1 - elapsedMs / windowMs) + (current + cost)) <= limit
  if (allowed && cost > 0) {
    current += cost
    return { result: { allowed, current, previous, window: w, elapsedMs }, write: [w, windowMs, current, previous, (w + 2) * windowMs] }
  }
  return { result: { allowed, current, previous, window: w, elapsedMs } }
}

/**
 * The token bucket step, on the row read for the key (or none) at `now`. Cost 0 reads and
 * never writes; any other cost runs between the read and the write of one write transaction.
 */
export function bucketStep(row: any, now: number, capacity: number, refillPerMs: number, cost: number): Step<BucketResult> {
  let tokens = capacity
  if (row != null) tokens = Math.min(capacity, Number(row.tokens) + Math.max(0, now - Number(row.updated_at)) * refillPerMs)
  if (cost === 0) return { result: { allowed: true, tokens, retryAfterMs: 0 } }

  if (tokens < cost) {
    // Denied: nothing is taken (a cost above capacity never fits; it waits a full refill).
    const retryAfterMs = cost > capacity
      ? Math.ceil(capacity / refillPerMs)
      : Math.max(1, Math.ceil((cost - tokens) / refillPerMs))
    return { result: { allowed: false, tokens, retryAfterMs } }
  }

  tokens -= cost
  if (tokens >= capacity) {
    // Full again (a refund): a missing bucket reads as full, so keep nothing.
    return { result: { allowed: true, tokens: capacity, retryAfterMs: 0 }, remove: row != null }
  }
  return { result: { allowed: true, tokens, retryAfterMs: 0 }, write: [tokens, now, now + Math.ceil((capacity - tokens) / refillPerMs)] }
}
