import { ConfigError, StoreError } from '@joint-ops/hitlimit-types'
import { VALID_PREFIX } from './postgres.js'
import { logSetupWarning } from '../../core/log.js'

// The server's clock in ms since the epoch (UTC_TIMESTAMP is fixed for the whole statement).
// Not UNIX_TIMESTAMP(NOW()): it reads NOW() back through the session time zone, which maps
// the repeated hour of a DST fall-back to one epoch. Not UNIX_TIMESTAMP(UTC_TIMESTAMP())
// either: that is off by the zone's offset. The difference between two UTC datetimes
// involves no time zone.
/** The widest VARCHAR/CHAR key column, in characters, that `convertMySQLKeyColumns` converts (the 2.0.0 column). */
export const MYSQL_KEY_LENGTH = 255
/**
 * The key column: `key` VARBINARY(MYSQL_KEY_BYTES), compared byte for byte. The longest key,
 * in bytes of UTF-8, that `checkMySQLKey` lets through.
 */
export const MYSQL_KEY_BYTES = 1020

/**
 * Throws a StoreError for a key whose UTF-8 encoding is longer than the key column. A strict
 * server would refuse it; a non-strict one cuts it short, onto another key's row. Called
 * before anything is sent.
 */
export function checkMySQLKey(key: string): void {
  // A UTF-16 code unit is at most 3 bytes of UTF-8, so a short key always fits.
  if (key.length <= MYSQL_KEY_BYTES / 3) return
  // One byte per code unit, plus what each needs beyond that.
  let bytes = key.length
  for (let i = 0; i < key.length; i++) {
    const c = key.charCodeAt(i)
    if (c < 0x80) continue
    if (c < 0x800) {
      bytes += 1
    } else {
      // A surrogate pair is 2 units and 4 bytes; any other unit (a lone surrogate is sent as
      // U+FFFD) is 3 bytes.
      bytes += 2
      if (c >= 0xd800 && c <= 0xdbff && i + 1 < key.length && (key.charCodeAt(i + 1) & 0xfc00) === 0xdc00) i++
    }
  }
  if (bytes > MYSQL_KEY_BYTES) {
    throw new StoreError(`Key is ${bytes} bytes long in UTF-8; the MySQL key column holds at most ${MYSQL_KEY_BYTES} bytes (VARBINARY(${MYSQL_KEY_BYTES}))`)
  }
}

export const SERVER_NOW_MS = "(TIMESTAMPDIFF(MICROSECOND, '1970-01-01 00:00:00', UTC_TIMESTAMP(6)) DIV 1000)"

/**
 * Every statement the MySQL store sends, for one table prefix. Parameters are positional
 * `?`; the comment on each field lists its values in order. The texts (whitespace included)
 * are the ones the store has always sent, so several upserts appear in more than one form.
 * Since 2.1 the key column is VARBINARY (it was VARCHAR, in the database's collation), and
 * `keyColumns` converts the tables made before.
 */
export interface MySQLStatements {
  /** hits, bans, violations, buckets */
  ddl: string[]
  /**
   * Tables created before the key column was binary. `check` returns one row per table whose key
   * column is not VARBINARY: its name as `t`, the column's character set as `cs`, its type as `dt`
   * and its length in characters as `len`. Only a varchar/char column of at most MYSQL_KEY_LENGTH
   * characters is converted: a longer value could be cut by a server without strict sql_mode.
   * `transcode[i]` makes the text of `tables[i]` utf8mb4 (sent only when `cs` is another character
   * set, and before `alter[i]`); `alter[i]` makes the key column of `tables[i]` binary.
   */
  keyColumns: { tables: string[]; check: string; transcode: string[]; alter: string[] }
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
  const tables = ['hits', 'bans', 'violations', 'buckets'].map(n => `${p}_${n}`)

  return {
    ddl: [
      `
      CREATE TABLE IF NOT EXISTS ${p}_hits (
        \`key\` VARBINARY(${MYSQL_KEY_BYTES}) NOT NULL PRIMARY KEY,
        count INT NOT NULL DEFAULT 1,
        reset_at BIGINT NOT NULL
      ) ENGINE=InnoDB
    `,
      `
      CREATE TABLE IF NOT EXISTS ${p}_bans (
        \`key\` VARBINARY(${MYSQL_KEY_BYTES}) NOT NULL PRIMARY KEY,
        expires_at BIGINT NOT NULL
      ) ENGINE=InnoDB
    `,
      `
      CREATE TABLE IF NOT EXISTS ${p}_violations (
        \`key\` VARBINARY(${MYSQL_KEY_BYTES}) NOT NULL PRIMARY KEY,
        count INT NOT NULL DEFAULT 1,
        reset_at BIGINT NOT NULL
      ) ENGINE=InnoDB
    `,
      `
      CREATE TABLE IF NOT EXISTS ${p}_buckets (
        \`key\` VARBINARY(${MYSQL_KEY_BYTES}) NOT NULL PRIMARY KEY,
        tokens DOUBLE NOT NULL,
        updated_at DOUBLE NOT NULL,
        expires_at BIGINT NOT NULL,
        allowed BOOLEAN NOT NULL DEFAULT TRUE
      ) ENGINE=InnoDB
    `
    ],
    keyColumns: {
      tables,
      check: `SELECT TABLE_NAME AS t, CHARACTER_SET_NAME AS cs, DATA_TYPE AS dt, CHARACTER_MAXIMUM_LENGTH AS len FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${tables.map(t => `'${t}'`).join(', ')}) AND COLUMN_NAME = 'key' AND DATA_TYPE <> 'varbinary'`,
      // CONVERT TO acts on character columns only: on a table whose key column is already
      // binary it changes no key, so it is harmless when another process got there first.
      transcode: tables.map(t => `ALTER TABLE ${t} CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`),
      alter: tables.map(t => `ALTER TABLE ${t} MODIFY \`key\` VARBINARY(${MYSQL_KEY_BYTES}) NOT NULL`)
    },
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

/** The key column of `tables[i]` as the check reported it; null is "not reported". */
interface KeyColumn {
  i: number
  cs: string | null
  dt: string | null
  len: number | null
  /** varchar or char, at most MYSQL_KEY_LENGTH characters, in a known character set: no value can be cut. */
  safe: boolean
}

/** The check's rows for the store's own tables, in table order. Anything that is not such a row is ignored. */
function keyColumnsOf(s: MySQLStatements, rows: unknown): KeyColumn[] {
  if (!Array.isArray(rows)) return []
  const found: KeyColumn[] = []
  s.keyColumns.tables.forEach((table, i) => {
    const row = rows.find(r => r !== null && typeof r === 'object' && String(r.t).toLowerCase() === table.toLowerCase())
    if (row === undefined) return
    const cs = typeof row.cs === 'string' ? row.cs.toLowerCase() : null
    const dt = typeof row.dt === 'string' ? row.dt.toLowerCase() : null
    const n = row.len === null || row.len === undefined || row.len === '' ? NaN : Number(row.len)
    const len = Number.isFinite(n) ? n : null
    const safe = (dt === 'varchar' || dt === 'char') && len !== null && len <= MYSQL_KEY_LENGTH && cs !== null
    found.push({ i, cs, dt, len, safe })
  })
  return found
}

/** The first message along the error's `cause` chain. */
function reason(err: unknown): string {
  for (let e: any = err, depth = 0; e !== null && e !== undefined && depth < 10; e = e.cause, depth++) {
    if (typeof e.message === 'string' && e.message !== '') return e.message
  }
  return String(err)
}

/**
 * Converts the key column of tables created before 2.1 to VARBINARY, transcoding it to utf8mb4
 * first when it is in another character set (the column is read again between the two steps,
 * and made binary only once it reads utf8mb4). Never rejects: when the check or a conversion
 * fails, the tables are left as they are and one warning says which. A key column that is not
 * a VARCHAR or CHAR of at most MYSQL_KEY_LENGTH characters is never altered, and is named in
 * that warning. A second warning names the tables that were transcoded: other processes that
 * were already connected must be restarted.
 * `query` runs one statement outside any transaction and resolves with its rows.
 */
export async function convertMySQLKeyColumns(
  s: MySQLStatements,
  query: (text: string) => Promise<unknown>
): Promise<void> {
  const k = s.keyColumns
  let todo: KeyColumn[] = []
  let skipped: KeyColumn[] = []
  let left: KeyColumn[] = []
  let checked = false
  let failure: unknown
  let failed = false
  const done = new Set<number>()
  const transcoded: string[] = []
  try {
    const found = keyColumnsOf(s, await query(k.check))
    checked = true
    todo = found.filter(col => col.safe)
    skipped = found.filter(col => !col.safe)
    for (const col of todo) {
      if (col.cs !== 'utf8mb4') {
        await query(k.transcode[col.i])
        const now = keyColumnsOf(s, await query(k.check)).find(c => c.i === col.i)
        if (now !== undefined && now.safe && now.cs !== 'utf8mb4') {
          // Making this column binary would keep the bytes of the old character set.
          throw new Error(`the key column of ${k.tables[col.i]} is still ${now.cs} after the conversion to utf8mb4`)
        }
        transcoded.push(k.tables[col.i])
        if (now === undefined || !now.safe) {
          // Already binary (another process finished), or no longer a column that is safe to convert.
          if (now !== undefined) skipped.push(now)
          done.add(col.i)
          continue
        }
        col.cs = now.cs
      }
      await query(k.alter[col.i])
      done.add(col.i)
    }
  } catch (err) {
    failed = true
    failure = err
    try {
      // What is really left: another process may have finished the job.
      const again = keyColumnsOf(s, await query(k.check))
      left = again.filter(col => col.safe)
      skipped = again.filter(col => !col.safe)
    } catch {
      left = checked
        ? todo.filter(col => !done.has(col.i))
        : k.tables.map((_t, i) => ({ i, cs: null, dt: null, len: null, safe: false }))
    }
  }

  if (transcoded.length > 0) {
    logSetupWarning(undefined,
      `hitlimit: the MySQL key column on ${transcoded.join(', ')} was in a character set other than utf8mb4 and has been converted. ` +
      'Restart every other process that was connected to this database before the conversion (one running hitlimit 2.0.0, or one with skipTableCreation: true): ' +
      'until it is restarted it counts keys with non-ASCII characters on a separate row and does not see their bans. ' +
      'Keys of ASCII characters only are not affected.')
  }
  if (left.length === 0 && skipped.length === 0) return

  const parts: string[] = []
  if (failed && left.length > 0) {
    // The first step is offered unless the column is known to be utf8mb4: it changes nothing there.
    const statements = left.flatMap(col => col.cs === 'utf8mb4' ? [k.alter[col.i]] : [k.transcode[col.i], k.alter[col.i]])
    parts.push(
      `could not make the MySQL key column binary on ${left.map(col => k.tables[col.i]).join(', ')} (${reason(failure)}). ` +
      `To fix, run in this order: ${statements.join('; ')}.` +
      (checked ? '' : ' Run them only on a table whose key column is VARCHAR(255) or shorter.'))
  }
  skipped.sort((a, b) => a.i - b.i)
  if (skipped.length > 0) {
    const type = (col: KeyColumn) => col.dt === null ? 'of an unknown type' : col.len === null ? col.dt : `${col.dt}(${col.len})`
    parts.push(
      `left the MySQL key column unchanged on ${skipped.map(col => `${k.tables[col.i]}: key column is ${type(col)}`).join(', ')} ` +
      `(only a VARCHAR or CHAR column of at most ${MYSQL_KEY_LENGTH} characters with a known character set is converted automatically); ` +
      'convert it by hand to a VARBINARY wide enough for its keys.')
  }
  if (parts.length === 0) return
  parts.push('The store works, but on these tables keys that differ only by case or accent may still share one count.')
  logSetupWarning(undefined, `hitlimit: ${parts.join(' ')}`)
}
