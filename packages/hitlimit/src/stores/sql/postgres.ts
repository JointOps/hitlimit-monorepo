import type { HitWithBanResult, SlidingResult } from '@joint-ops/hitlimit-types'
import { ConfigError, StoreError } from '@joint-ops/hitlimit-types'

// tablePrefix is interpolated into SQL as an identifier, so it must be a plain one.
export const VALID_PREFIX = /^[A-Za-z_][A-Za-z0-9_]*$/

/** Every statement the Postgres store sends, for one table prefix. Parameters are $1, $2, ... */
export interface PostgresStatements {
  /** hits, bans, violations, buckets, sliding */
  ddl: string[]
  /**
   * Sent before `ddl`, in one transaction with it, by the stores that have a transaction
   * (see `creatingTables`): while any of the tables is missing, it takes an advisory lock on
   * this prefix in the current schema, held until that transaction ends, so stores that
   * start together create the tables in turn. With the tables there it locks nothing.
   */
  ddlLock: string
  hit: string
  hitCost: string
  refund: string
  peek: string
  bucket: { write: string; read: string }
  sliding: { write: string; read: string; refund: string }
  hitWithBan: string
  isBanned: string
  banExpiresAt: string
  ban: string
  violation: string
  /** hits, bans, violations, buckets, sliding (each takes the key) */
  reset: string[]
  /** hits, bans, violations take the time; buckets and sliding take nothing */
  cleanup: string[]
}

export function postgresStatements(tablePrefix: string): PostgresStatements {
  if (typeof tablePrefix !== 'string' || !VALID_PREFIX.test(tablePrefix)) {
    throw new ConfigError(`Invalid tablePrefix: ${tablePrefix}`)
  }
  const t = tablePrefix

  // Sliding window statements (server clock). The state row holds the current window's index
  // (win), length (ms) and count (curr), the previous window's count (prev), and when it was
  // last written (ts). `allowed` is stored only so RETURNING can report the decision.
  // Postgres evaluates every SET expression against the old row, so the rolled-over counts
  // are spelled out in each.
  const now = 'floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint'
  // The clock is read before the upsert waits for the row lock, so a request can get the
  // row after another one, whose clock was later, has rolled it over. The time used on an
  // update is therefore the later of the stored and the new one: the window never moves
  // backwards, and a late request is counted in the window the row is already in.
  const at = '(CASE WHEN s.ms = EXCLUDED.ms THEN GREATEST(s.ts, EXCLUDED.ts) ELSE EXCLUDED.ts END)'
  const win = `(${at} / EXCLUDED.ms)`
  const same = `(s.ms = EXCLUDED.ms AND s.win = ${win})`
  const next = `(s.ms = EXCLUDED.ms AND s.win = ${win} - 1)`
  const curr = `(CASE WHEN ${same} THEN s.curr ELSE 0 END)`
  const prev = `(CASE WHEN ${same} THEN s.prev WHEN ${next} THEN s.curr ELSE 0 END)`
  const elapsed = `(${at} - ${win} * EXCLUDED.ms)`
  const ok = `(floor(${prev}::float8 * (1 - ${elapsed}::float8 / EXCLUDED.ms::float8) + (${curr} + $4::int)::float8) <= $3::int)`

  // Token bucket: one upsert does the refill, the decision and the take, using the
  // server's clock. `allowed` is stored with the row only so RETURNING can report the
  // decision. A row whose expires_at has passed is a full bucket; cleanup deletes it.
  const cap = '$2::float8'
  const rate = '$3::float8'
  const cost = '$4::float8'
  const avail = `LEAST(${cap}, b.tokens + GREATEST(0, EXCLUDED.updated_at - b.updated_at) * ${rate})`
  const taken = `CASE WHEN ${avail} >= ${cost} THEN LEAST(${cap}, ${avail} - ${cost}) ELSE ${avail} END`
  const fresh = `CASE WHEN ${cap} >= ${cost} THEN LEAST(${cap}, ${cap} - ${cost}) ELSE ${cap} END`
  const bucketText = `WITH c AS (SELECT (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS now) INSERT INTO ${t}_buckets AS b (key, tokens, updated_at, expires_at, allowed) SELECT $1::text, ${fresh}, c.now, ceil(c.now + (${cap} - ${fresh}) / ${rate})::bigint, ${cap} >= ${cost} FROM c ON CONFLICT (key) DO UPDATE SET tokens = ${taken}, updated_at = GREATEST(b.updated_at, EXCLUDED.updated_at), expires_at = ceil(EXCLUDED.updated_at + (${cap} - ${taken}) / ${rate})::bigint, allowed = ${avail} >= ${cost} RETURNING tokens, allowed`
  // cost 0: read with the same refill, writing nothing.
  const bucketReadText = `SELECT LEAST($2::float8, tokens + GREATEST(0, (extract(epoch FROM clock_timestamp()) * 1000)::float8 - updated_at) * $3::float8) AS tokens FROM ${t}_buckets WHERE key = $1::text`

  return {
    ddl: [
      `
      CREATE TABLE IF NOT EXISTS ${t}_hits (
        key TEXT PRIMARY KEY,
        count INTEGER NOT NULL DEFAULT 1,
        reset_at BIGINT NOT NULL
      )
    `,
      `
      CREATE TABLE IF NOT EXISTS ${t}_bans (
        key TEXT PRIMARY KEY,
        expires_at BIGINT NOT NULL
      )
    `,
      `
      CREATE TABLE IF NOT EXISTS ${t}_violations (
        key TEXT PRIMARY KEY,
        count INTEGER NOT NULL DEFAULT 1,
        reset_at BIGINT NOT NULL
      )
    `,
      `
      CREATE TABLE IF NOT EXISTS ${t}_buckets (
        key TEXT PRIMARY KEY,
        tokens DOUBLE PRECISION NOT NULL,
        updated_at DOUBLE PRECISION NOT NULL,
        expires_at BIGINT NOT NULL,
        allowed BOOLEAN NOT NULL DEFAULT TRUE
      )
    `,
      `CREATE TABLE IF NOT EXISTS ${t}_sliding (key TEXT PRIMARY KEY, win BIGINT NOT NULL, ms BIGINT NOT NULL, curr INTEGER NOT NULL, prev INTEGER NOT NULL, ts BIGINT NOT NULL, expires_at BIGINT NOT NULL, allowed BOOLEAN NOT NULL DEFAULT TRUE)`
    ],
    // Taken only while a table is missing: once they are all there nothing is locked, so
    // stores made in two callers' transactions never wait for each other's transaction.
    // CASE evaluates its condition first. Two keys: the first is this library's ('hlit' in
    // ASCII), so the lock is not one an application takes with the one-key form; the second
    // names the tables. An unquoted identifier is folded to lower case, so the prefix is
    // too. A hash shared with another prefix only makes two creations wait for each other.
    ddlLock: `SELECT CASE WHEN ${['hits', 'bans', 'violations', 'buckets', 'sliding'].map(n => `to_regclass(quote_ident(current_schema()) || '.${t.toLowerCase()}_${n}') IS NULL`).join(' OR ')} THEN pg_advisory_xact_lock(1751935348, hashtext(current_schema() || '.${t.toLowerCase()}'))::text END AS locked`,
    hit: `INSERT INTO ${t}_hits (key, count, reset_at) VALUES ($1, 1, $2) ON CONFLICT (key) DO UPDATE SET count = CASE WHEN ${t}_hits.reset_at <= $3 THEN 1 ELSE ${t}_hits.count + 1 END, reset_at = CASE WHEN ${t}_hits.reset_at <= $3 THEN $2 ELSE ${t}_hits.reset_at END RETURNING count, reset_at`,
    // a positive cost other than 1: the same upsert, adding $4 instead of 1.
    hitCost: `INSERT INTO ${t}_hits (key, count, reset_at) VALUES ($1, $4, $2) ON CONFLICT (key) DO UPDATE SET count = CASE WHEN ${t}_hits.reset_at <= $3 THEN $4 ELSE ${t}_hits.count + $4 END, reset_at = CASE WHEN ${t}_hits.reset_at <= $3 THEN $2 ELSE ${t}_hits.reset_at END RETURNING count, reset_at`,
    // cost < 0 (a refund): only a live window changes, and never below 0.
    refund: `UPDATE ${t}_hits SET count = GREATEST(count + $2, 0) WHERE key = $1 AND reset_at > $3 RETURNING count, reset_at`,
    // peek, and cost 0: read a live window.
    peek: `SELECT count, reset_at FROM ${t}_hits WHERE key = $1 AND reset_at > $2`,
    bucket: { write: bucketText, read: bucketReadText },
    sliding: {
      // cost > 0: roll over, decide and count in one upsert
      write: `WITH c AS (SELECT ${now} AS now) INSERT INTO ${t}_sliding AS s (key, win, ms, curr, prev, ts, expires_at, allowed) SELECT $1::text, c.now / $2::bigint, $2::bigint, CASE WHEN $4::int <= $3::int THEN $4::int ELSE 0 END, 0, c.now, (c.now / $2::bigint + 2) * $2::bigint, $4::int <= $3::int FROM c ON CONFLICT (key) DO UPDATE SET curr = CASE WHEN ${ok} THEN ${curr} + $4::int ELSE ${curr} END, prev = ${prev}, win = ${win}, ms = EXCLUDED.ms, ts = ${at}, expires_at = (${win} + 2) * EXCLUDED.ms, allowed = ${ok} RETURNING win, curr, prev, ts, allowed`,
      // cost 0: read, with the server's clock even for an unknown key
      read: `SELECT c.now, s.win, s.ms, s.curr, s.prev FROM (SELECT ${now} AS now) c LEFT JOIN ${t}_sliding s ON s.key = $1::text`,
      // cost < 0: refund the window the request was counted in ($4, default the current one)
      refund: `WITH c AS (SELECT ${now} AS now) UPDATE ${t}_sliding AS s SET curr = CASE WHEN s.win = COALESCE($4::bigint, c.now / $2::bigint) THEN GREATEST(0, s.curr + $3::int) ELSE s.curr END, prev = CASE WHEN s.win - 1 = COALESCE($4::bigint, c.now / $2::bigint) THEN GREATEST(0, s.prev + $3::int) ELSE s.prev END FROM c WHERE s.key = $1::text AND s.ms = $2::bigint RETURNING s.win, s.curr, s.prev, c.now`
    },
    // Ban check, hit, violation count and ban in one statement. A request that waited for
    // another one must see the ban that one set, and a statement's snapshot is taken before
    // it waits. So when the key already has a hits row, the upsert locks it and only then
    // decides (its WHERE): `l` locks the key's row in the bans table and reads it as it is
    // now, after `lv` has locked the key's violations row, so that rows are always locked
    // in the order hits, violations, bans. A live ban there: nothing is counted. No row there
    // (a locking read cannot return a row the snapshot does not have): nothing is counted,
    // `p` puts one there (expires_at 0: no ban) and the statement says `retry`; the store
    // sends it again. A first hit, which inserts the hits row, waited for nobody and needs
    // none of this. After that each step runs only when the one before it says so: no
    // violation unless over the limit, no ban unless the threshold is reached.
    hitWithBan: `WITH b AS (SELECT expires_at FROM ${t}_bans WHERE key = $1::text AND expires_at > $3::bigint), lv AS (SELECT 1 FROM ${t}_violations WHERE key = $1::text FOR UPDATE), l AS (SELECT expires_at FROM ${t}_bans WHERE key = $1::text AND (SELECT count(*) FROM lv) >= 0 FOR UPDATE), h AS (INSERT INTO ${t}_hits (key, count, reset_at) SELECT $1::text, 1, $2::bigint WHERE NOT EXISTS (SELECT 1 FROM b) ON CONFLICT (key) DO UPDATE SET count = CASE WHEN ${t}_hits.reset_at <= $3::bigint THEN 1 ELSE ${t}_hits.count + 1 END, reset_at = CASE WHEN ${t}_hits.reset_at <= $3::bigint THEN $2::bigint ELSE ${t}_hits.reset_at END WHERE (SELECT expires_at FROM l) <= $3::bigint RETURNING count, reset_at), v AS (INSERT INTO ${t}_violations (key, count, reset_at) SELECT $1::text, 1, $4::bigint FROM h WHERE h.count > $5::int ON CONFLICT (key) DO UPDATE SET count = CASE WHEN ${t}_violations.reset_at <= $3::bigint THEN 1 ELSE ${t}_violations.count + 1 END, reset_at = CASE WHEN ${t}_violations.reset_at <= $3::bigint THEN $4::bigint ELSE ${t}_violations.reset_at END RETURNING count), nb AS (INSERT INTO ${t}_bans (key, expires_at) SELECT $1::text, $4::bigint FROM v WHERE v.count >= $6::int ON CONFLICT (key) DO UPDATE SET expires_at = EXCLUDED.expires_at RETURNING expires_at), p AS (INSERT INTO ${t}_bans (key, expires_at) SELECT $1::text, 0 WHERE CASE WHEN EXISTS (SELECT 1 FROM b) OR EXISTS (SELECT 1 FROM h) THEN false ELSE NOT EXISTS (SELECT 1 FROM l) END ON CONFLICT (key) DO NOTHING) SELECT COALESCE((SELECT expires_at FROM b), CASE WHEN EXISTS (SELECT 1 FROM h) THEN NULL ELSE (SELECT expires_at FROM l WHERE expires_at > $3::bigint) END) AS ban_expires_at, (SELECT count FROM h) AS count, (SELECT reset_at FROM h) AS reset_at, (SELECT count FROM v) AS violations, (SELECT 1 FROM nb) AS newly_banned, CASE WHEN EXISTS (SELECT 1 FROM b) OR EXISTS (SELECT 1 FROM h) THEN NULL WHEN EXISTS (SELECT 1 FROM l) THEN NULL ELSE 1 END AS retry`,
    isBanned: `SELECT 1 FROM ${t}_bans WHERE key = $1 AND expires_at > $2`,
    banExpiresAt: `SELECT expires_at FROM ${t}_bans WHERE key = $1 AND expires_at > $2`,
    ban: `INSERT INTO ${t}_bans (key, expires_at) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET expires_at = $2`,
    violation: `INSERT INTO ${t}_violations (key, count, reset_at) VALUES ($1, 1, $2) ON CONFLICT (key) DO UPDATE SET count = CASE WHEN ${t}_violations.reset_at <= $3 THEN 1 ELSE ${t}_violations.count + 1 END, reset_at = CASE WHEN ${t}_violations.reset_at <= $3 THEN $2 ELSE ${t}_violations.reset_at END RETURNING count`,
    reset: [
      `DELETE FROM ${t}_hits WHERE key = $1`,
      `DELETE FROM ${t}_bans WHERE key = $1`,
      `DELETE FROM ${t}_violations WHERE key = $1`,
      `DELETE FROM ${t}_buckets WHERE key = $1`,
      `DELETE FROM ${t}_sliding WHERE key = $1`
    ],
    cleanup: [
      `DELETE FROM ${t}_hits WHERE reset_at <= $1`,
      `DELETE FROM ${t}_bans WHERE expires_at <= $1`,
      `DELETE FROM ${t}_violations WHERE reset_at <= $1`,
      `DELETE FROM ${t}_buckets WHERE expires_at <= (extract(epoch FROM clock_timestamp()) * 1000)`,
      `DELETE FROM ${t}_sliding WHERE expires_at <= (extract(epoch FROM clock_timestamp()) * 1000)`
    ]
  }
}

/** The counts as of `now` for a state row read at `now` (win and the counts may be from an older window). */
export function slidingState(row: any, windowMs: number, now: number, limit: number, cost: number, allowed?: boolean): SlidingResult {
  const w = Math.floor(now / windowMs)
  const elapsedMs = now - w * windowMs
  let current = 0
  let previous = 0
  if (row != null && row.win != null && (row.ms == null || Number(row.ms) === windowMs)) {
    const win = Number(row.win)
    if (win === w) {
      current = Number(row.curr)
      previous = Number(row.prev)
    } else if (win === w - 1) {
      previous = Number(row.curr)
    }
  }
  if (allowed === undefined) allowed = cost < 0 || Math.floor(previous * (1 - elapsedMs / windowMs) + (current + cost)) <= limit
  return { allowed, current, previous, window: w, elapsedMs }
}

export function decodeHitWithBan(row: any, banExpiresAt: number): HitWithBanResult {
  if (row.ban_expires_at != null) {
    // Already banned: the request is blocked until the ban ends, so that is the reset.
    const expiresAt = Number(row.ban_expires_at)
    return { count: 0, resetAt: expiresAt, banned: true, violations: 0, banExpiresAt: expiresAt }
  }
  const banned = row.newly_banned != null
  return {
    count: Number(row.count),
    resetAt: Number(row.reset_at),
    banned,
    violations: row.violations == null ? 0 : Number(row.violations),
    banExpiresAt: banned ? banExpiresAt : 0
  }
}

/** How many times hitWithBan's statement is sent before the call fails. */
export const HIT_WITH_BAN_ATTEMPTS = 20

/**
 * Sends hitWithBan's statement (`send` resolves with its rows) until it gives an answer:
 * a row with `retry` set counted nothing (the key had no bans row to read) and is sent again.
 */
export async function sendHitWithBan(send: () => Promise<any[]>, banExpiresAt: number): Promise<HitWithBanResult> {
  for (let attempt = 1; ; attempt++) {
    const row = (await send())[0]
    if (row == null || row.retry == null) return decodeHitWithBan(row, banExpiresAt)
    if (attempt >= HIT_WITH_BAN_ATTEMPTS) {
      throw new StoreError(`hitWithBan could not read the ban row of the key in ${HIT_WITH_BAN_ATTEMPTS} attempts`)
    }
  }
}

/** The error and the errors it wraps (`cause`), as ORMs wrap the driver's error. */
export function errorChain(err: unknown): any[] {
  const errors: any[] = []
  let e: any = err
  while (e !== null && typeof e === 'object' && !errors.includes(e) && errors.length < 10) {
    errors.push(e)
    e = e.cause
  }
  return errors
}

/**
 * Whether a `CREATE TABLE IF NOT EXISTS` failed only because another session created the
 * same table at the same time. IF NOT EXISTS looks for the table before it creates it, and
 * two sessions can both find nothing: the one that commits second then fails on a unique
 * index of the system catalog (SQLSTATE 23505 on pg_type_typname_nsp_index or
 * pg_class_relname_nsp_index), or, when the other session commits while this statement is
 * between its checks, with duplicate_table (42P07) or with duplicate_object for the table's
 * row type (42710, `type "..." already exists`). In each case the other session's table is
 * committed by the time the error is raised.
 *
 * The SQLSTATE is `code` in node-postgres and what Prisma reports, `errno` in Bun's client.
 */
export function isConcurrentCreateError(err: unknown): boolean {
  return errorChain(err).some(e => {
    const states = [e.code, e.errno, e.meta?.code].filter(c => c != null).map(String)
    const message = typeof e.message === 'string' ? e.message : ''
    if (states.includes('42P07')) return true
    if (states.includes('42710')) return /^type "/.test(message)
    if (!states.includes('23505')) return false
    return /\bpg_[a-z_]+_index\b/.test(`${typeof e.constraint === 'string' ? e.constraint : ''} ${message}`)
  })
}

/**
 * How many times the table creation is sent before its error is thrown. Each lost race
 * means one more table is there, so a run can lose once per table (five) and no more.
 */
export const CREATE_TABLES_ATTEMPTS = 10

/**
 * Runs `create` (every CREATE TABLE IF NOT EXISTS of a store, each of which does nothing
 * once its table is there) and runs it again when it lost a race with another session that
 * was creating the same tables: by then that session's tables are committed, so the second
 * run finds them and creates what is still missing. The run that succeeds is the check
 * that the tables exist; any other error is thrown as it is.
 *
 * `create` must leave no open transaction behind when it rejects: a statement on its own
 * (autocommit), or a transaction or savepoint that was rolled back.
 */
export async function creatingTables(create: () => Promise<void>): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await create()
    } catch (err) {
      if (attempt >= CREATE_TABLES_ATTEMPTS || !isConcurrentCreateError(err)) throw err
    }
  }
}

/**
 * `creatingTables` with a memory, one per store. A creation that still clashes after every
 * run is not a race: something else has the name (a type called `<prefix>_hits`, say), and
 * sending it again cannot help. That error is kept, and every later call is refused with it
 * at once, with nothing sent: until the clash is removed and the store is made again.
 */
export function tableCreator(): (create: () => Promise<void>) => Promise<void> {
  let clash: { error: unknown } | undefined
  return async create => {
    if (clash !== undefined) throw clash.error
    try {
      await creatingTables(create)
    } catch (err) {
      if (isConcurrentCreateError(err)) clash = { error: err }
      throw err
    }
  }
}
