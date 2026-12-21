import { ConfigError } from '@joint-ops/hitlimit-types'
import { VALID_PREFIX } from './postgres.js'

// The server's clock in ms since the epoch (UTC_TIMESTAMP is fixed for the whole statement).
// Not UNIX_TIMESTAMP(NOW()): it reads NOW() back through the session time zone, which maps
// the repeated hour of a DST fall-back to one epoch. Not UNIX_TIMESTAMP(UTC_TIMESTAMP())
// either: that is off by the zone's offset. The difference between two UTC datetimes
// involves no time zone.
/** The length of the key column, in characters: `key` VARCHAR(MYSQL_KEY_LENGTH) in every table. */
export const MYSQL_KEY_LENGTH = 255

export const SERVER_NOW_MS = "(TIMESTAMPDIFF(MICROSECOND, '1970-01-01 00:00:00', UTC_TIMESTAMP(6)) DIV 1000)"

/**
 * Every statement the MySQL store sends, for one table prefix. Parameters are positional
 * `?`; the comment on each field lists its values in order. The texts (whitespace included)
 * are the ones the store has always sent, so several upserts appear in more than one form.
 */
export interface MySQLStatements {
  /** hits, bans, violations, buckets */
  ddl: string[]
  /** [key, resetAt, now, now, resetAt]; the count is then read with `hitRead` on the same connection */
  hit: string
  /** [key, cost, resetAt, now, cost, cost, now, resetAt] */
  hitCost: string
  /** [key]: LAST_INSERT_ID() AS count, reset_at */
  hitRead: string
  /** [cost, key, now] */
  refund: string
  /** [key, now]: count, reset_at of a live window */
  peek: string
  bucket: {
    /** the upsert, values in `writeOrder` */
    write: string
    /** cost 0: the refilled tokens, values in `readOrder` */
    read: string
    /** [key]: tokens, allowed */
    select: string
    writeOrder: readonly BucketParam[]
    readOrder: readonly BucketParam[]
    /** `write` and `read` with mysql2 named placeholders (:key, :cap, :rate, :cost), as the driver store sends them */
    named: { write: string; read: string }
  }
  hitWithBan: {
    /** [key, resetAt, key, now, now, now, resetAt]: the hit, skipped while banned */
    write: string
    /** [key, key, now]: LAST_INSERT_ID() AS count, reset_at, ban_expires_at */
    read: string
    /** [key, banExpiresAt, now, now, banExpiresAt]; then `violationRead` */
    violation: string
    /** [key, banExpiresAt, banExpiresAt] */
    ban: string
  }
  /** [key, now] */
  isBanned: string
  /** [key, now] */
  banExpiresAt: string
  /** [key, expiresAt, expiresAt] */
  ban: string
  /** [key, resetAt, now, now, resetAt]; then `violationRead` */
  violation: string
  /** [key]: LAST_INSERT_ID() AS count */
  violationRead: string
  /** hits, bans, violations, buckets (each takes the key) */
  reset: string[]
  /** hits, bans, violations take the time; buckets takes nothing (server clock) */
  cleanup: string[]
}

export type BucketParam = 'key' | 'cap' | 'rate' | 'cost'

/** A named-placeholder statement as positional text and the order of its values. */
function positional(named: string): { text: string; order: BucketParam[] } {
  const order: BucketParam[] = []
  const text = named.replace(/:(key|cap|rate|cost)\b/g, (_m, name: BucketParam) => { order.push(name); return '?' })
  return { text, order }
}

export function mysqlStatements(tablePrefix: string): MySQLStatements {
  if (typeof tablePrefix !== 'string' || !VALID_PREFIX.test(tablePrefix)) {
    throw new ConfigError(`Invalid tablePrefix: ${tablePrefix}`)
  }
  const p = tablePrefix

  // Token bucket. One upsert does the refill, the decision and the take with the server's
  // clock. The ON DUPLICATE KEY UPDATE assignments run left to right, each seeing the ones
  // before: `allowed` from the old row, then `tokens` from `allowed`, then `expires_at` from
  // the new `tokens`, and `updated_at` last. A row whose expires_at has passed is a full bucket.
  const table = `${p}_buckets`
  const refilled = `LEAST(:cap, tokens + GREATEST(0, ${SERVER_NOW_MS} - updated_at) * :rate)`
  const bucketRead = `SELECT ${refilled} AS tokens FROM ${table} WHERE \`key\` = :key`
  const fresh = 'IF(:cap >= :cost, LEAST(:cap, :cap - :cost), :cap)'
  const bucketWrite = `
      INSERT INTO ${table} (\`key\`, tokens, updated_at, expires_at, allowed)
      VALUES (:key, ${fresh}, ${SERVER_NOW_MS}, CEIL(${SERVER_NOW_MS} + (:cap - ${fresh}) / :rate), :cap >= :cost)
      ON DUPLICATE KEY UPDATE
        allowed = ${refilled} >= :cost,
        tokens = IF(allowed, LEAST(:cap, ${refilled} - :cost), ${refilled}),
        expires_at = CEIL(${SERVER_NOW_MS} + (:cap - tokens) / :rate),
        updated_at = GREATEST(updated_at, ${SERVER_NOW_MS})
    `
  const write = positional(bucketWrite)
  const read = positional(bucketRead)

  return {
    ddl: [
      `
      CREATE TABLE IF NOT EXISTS ${p}_hits (
        \`key\` VARCHAR(${MYSQL_KEY_LENGTH}) NOT NULL PRIMARY KEY,
        count INT NOT NULL DEFAULT 1,
        reset_at BIGINT NOT NULL
      ) ENGINE=InnoDB
    `,
      `
      CREATE TABLE IF NOT EXISTS ${p}_bans (
        \`key\` VARCHAR(${MYSQL_KEY_LENGTH}) NOT NULL PRIMARY KEY,
        expires_at BIGINT NOT NULL
      ) ENGINE=InnoDB
    `,
      `
      CREATE TABLE IF NOT EXISTS ${p}_violations (
        \`key\` VARCHAR(${MYSQL_KEY_LENGTH}) NOT NULL PRIMARY KEY,
        count INT NOT NULL DEFAULT 1,
        reset_at BIGINT NOT NULL
      ) ENGINE=InnoDB
    `,
      `
      CREATE TABLE IF NOT EXISTS ${p}_buckets (
        \`key\` VARCHAR(${MYSQL_KEY_LENGTH}) NOT NULL PRIMARY KEY,
        tokens DOUBLE NOT NULL,
        updated_at DOUBLE NOT NULL,
        expires_at BIGINT NOT NULL,
        allowed BOOLEAN NOT NULL DEFAULT TRUE
      ) ENGINE=InnoDB
    `
    ],
    hit: `
        INSERT INTO ${p}_hits (\`key\`, count, reset_at)
        VALUES (?, LAST_INSERT_ID(1), ?)
        ON DUPLICATE KEY UPDATE
          count = LAST_INSERT_ID(IF(reset_at <= ?, 1, count + 1)),
          reset_at = IF(reset_at <= ?, ?, reset_at)
      `,
    // The same upsert as hit, adding the cost instead of 1.
    hitCost: `
          INSERT INTO ${p}_hits (\`key\`, count, reset_at)
          VALUES (?, LAST_INSERT_ID(?), ?)
          ON DUPLICATE KEY UPDATE
            count = LAST_INSERT_ID(IF(reset_at <= ?, ?, count + ?)),
            reset_at = IF(reset_at <= ?, ?, reset_at)
        `,
    hitRead: `SELECT LAST_INSERT_ID() AS count, reset_at FROM ${p}_hits WHERE \`key\` = ?`,
    // A refund changes only a live window, and never below 0. No matching row leaves
    // LAST_INSERT_ID() as it was, so the row is read with `peek` instead.
    refund: `
          UPDATE ${p}_hits SET count = LAST_INSERT_ID(GREATEST(count + ?, 0))
          WHERE \`key\` = ? AND reset_at > ?
        `,
    peek: `SELECT count, reset_at FROM ${p}_hits WHERE \`key\` = ? AND reset_at > ?`,
    bucket: {
      write: write.text,
      read: read.text,
      select: `SELECT tokens, allowed FROM ${table} WHERE \`key\` = ?`,
      writeOrder: write.order,
      readOrder: read.order,
      named: { write: bucketWrite, read: bucketRead }
    },
    // Ban check and hit share two round trips on one connection: the insert is skipped
    // while a ban is active, and the read that follows returns the ban (if any) alongside
    // the count.
    hitWithBan: {
      write: `
        INSERT INTO ${p}_hits (\`key\`, count, reset_at)
        SELECT ?, LAST_INSERT_ID(1), ? FROM DUAL
        WHERE NOT EXISTS (SELECT 1 FROM ${p}_bans WHERE \`key\` = ? AND expires_at > ?)
        ON DUPLICATE KEY UPDATE
          count = LAST_INSERT_ID(IF(reset_at <= ?, 1, count + 1)),
          reset_at = IF(reset_at <= ?, ?, reset_at)
      `,
      read: `SELECT LAST_INSERT_ID() AS count,
          (SELECT reset_at FROM ${p}_hits WHERE \`key\` = ?) AS reset_at,
          (SELECT expires_at FROM ${p}_bans WHERE \`key\` = ? AND expires_at > ?) AS ban_expires_at`,
      violation: `
          INSERT INTO ${p}_violations (\`key\`, count, reset_at)
          VALUES (?, LAST_INSERT_ID(1), ?)
          ON DUPLICATE KEY UPDATE
            count = LAST_INSERT_ID(IF(reset_at <= ?, 1, count + 1)),
            reset_at = IF(reset_at <= ?, ?, reset_at)
        `,
      ban: `
            INSERT INTO ${p}_bans (\`key\`, expires_at) VALUES (?, ?)
            ON DUPLICATE KEY UPDATE expires_at = ?
          `
    },
    isBanned: `SELECT 1 FROM ${p}_bans WHERE \`key\` = ? AND expires_at > ?`,
    banExpiresAt: `SELECT expires_at FROM ${p}_bans WHERE \`key\` = ? AND expires_at > ?`,
    ban: `
      INSERT INTO ${p}_bans (\`key\`, expires_at) VALUES (?, ?)
      ON DUPLICATE KEY UPDATE expires_at = ?
    `,
    violation: `
        INSERT INTO ${p}_violations (\`key\`, count, reset_at) VALUES (?, LAST_INSERT_ID(1), ?)
        ON DUPLICATE KEY UPDATE
          count = LAST_INSERT_ID(IF(reset_at <= ?, 1, count + 1)),
          reset_at = IF(reset_at <= ?, ?, reset_at)
      `,
    violationRead: `SELECT LAST_INSERT_ID() AS count FROM ${p}_violations WHERE \`key\` = ?`,
    reset: [
      `DELETE FROM ${p}_hits WHERE \`key\` = ?`,
      `DELETE FROM ${p}_bans WHERE \`key\` = ?`,
      `DELETE FROM ${p}_violations WHERE \`key\` = ?`,
      `DELETE FROM ${p}_buckets WHERE \`key\` = ?`
    ],
    cleanup: [
      `DELETE FROM ${p}_hits WHERE reset_at <= ?`,
      `DELETE FROM ${p}_bans WHERE expires_at <= ?`,
      `DELETE FROM ${p}_violations WHERE reset_at <= ?`,
      `DELETE FROM ${p}_buckets WHERE expires_at <= ${SERVER_NOW_MS}`
    ]
  }
}

/** The values of a bucket statement, in the order its positional placeholders take them. */
export function bucketValues(order: readonly BucketParam[], values: Record<BucketParam, unknown>): unknown[] {
  return order.map(name => values[name])
}
