import type { BucketResult, HitLimitStore, HitWithBanResult, SlidingResult, StoreResult } from '@joint-ops/hitlimit-types'

export interface MongoStoreOptions {
  /** MongoDB Db instance (from MongoClient.db()) */
  db: any
  /** Collection name prefix. Default: 'hitlimit' */
  collectionPrefix?: string
  /** Skip TTL index creation (if you manage indexes yourself). Default: false */
  skipIndexCreation?: boolean
}

/** The counts as of `now` for a state document read at `now` (it may be from an older window). */
function slidingState(doc: any, windowMs: number, now: number, limit: number, cost: number, allowed?: boolean): SlidingResult {
  const w = Math.floor(now / windowMs)
  const elapsedMs = now - w * windowMs
  let current = 0
  let previous = 0
  if (doc != null && doc.win != null && Number(doc.ms) === windowMs) {
    const win = Number(doc.win)
    if (win === w) {
      current = Number(doc.curr)
      previous = Number(doc.prev)
    } else if (win === w - 1) {
      previous = Number(doc.curr)
    }
  }
  if (allowed === undefined) allowed = cost < 0 || Math.floor(previous * (1 - elapsedMs / windowMs) + (current + cost)) <= limit
  return { allowed, current, previous, window: w, elapsedMs }
}

class MongoStore implements HitLimitStore {
  readonly supportsCost = true
  private db: any
  private prefix: string
  private indexesReady: Promise<void> | null = null
  private ready: boolean

  constructor(options: MongoStoreOptions) {
    this.db = options.db
    this.prefix = options.collectionPrefix ?? 'hitlimit'

    if (options.skipIndexCreation) {
      this.ready = true
    } else {
      this.ready = false
      void this.indexes()
    }
  }

  private col(name: string) {
    return this.db.collection(`${this.prefix}_${name}`)
  }

  // The schema is set up in the background from the constructor. A failed attempt (say the
  // database is unreachable at start-up) is never an unhandled rejection: it rejects the
  // calls waiting for it, so onStoreError or a fallback store handles them, and the next
  // call tries again. One attempt at a time.
  private indexes(): Promise<void> {
    if (this.indexesReady === null) {
      const attempt = this.createIndexes().then(() => { this.ready = true }, (err: unknown) => {
        this.indexesReady = null
        throw err
      })
      attempt.catch(() => {})
      this.indexesReady = attempt
    }
    return this.indexesReady
  }

  private async createIndexes(): Promise<void> {
    // TTL indexes — MongoDB auto-deletes documents when expireAt passes
    await this.col('hits').createIndex({ expireAt: 1 }, { expireAfterSeconds: 0 })
    await this.col('bans').createIndex({ expireAt: 1 }, { expireAfterSeconds: 0 })
    await this.col('violations').createIndex({ expireAt: 1 }, { expireAfterSeconds: 0 })
    await this.col('buckets').createIndex({ expireAt: 1 }, { expireAfterSeconds: 0 })
    await this.col('sliding').createIndex({ expireAt: 1 }, { expireAfterSeconds: 0 })

    // Unique key indexes — for upsert operations
    await this.col('hits').createIndex({ key: 1 }, { unique: true })
    await this.col('bans').createIndex({ key: 1 }, { unique: true })
    await this.col('violations').createIndex({ key: 1 }, { unique: true })
    await this.col('buckets').createIndex({ key: 1 }, { unique: true })
    await this.col('sliding').createIndex({ key: 1 }, { unique: true })
  }

  /**
   * Atomic increment using $inc + $setOnInsert (fast path).
   * If the document's window has expired but MongoDB TTL hasn't cleaned it yet,
   * we get an E11000 duplicate key error on upsert — in that case we replace
   * the expired document and retry.
   */
  private async atomicIncrement(
    collection: any,
    key: string,
    windowMs: number,
    cost = 1
  ): Promise<{ count: number; resetAt: number }> {
    const now = Date.now()
    const resetAt = now + windowMs
    const expireAt = new Date(resetAt)

    try {
      const result = await collection.findOneAndUpdate(
        { key, resetAt: { $gt: now } },
        {
          $inc: { count: cost },
          $setOnInsert: { key, resetAt, expireAt }
        },
        { upsert: true, returnDocument: 'after' }
      )
      return { count: result.count, resetAt: result.resetAt }
    } catch (err: any) {
      if (err?.code === 11000) {
        // Expired doc exists but TTL hasn't cleaned it — replace it
        const replaced = await collection.findOneAndUpdate(
          { key, resetAt: { $lte: now } },
          { $set: { count: cost, resetAt, expireAt } },
          { returnDocument: 'after' }
        )
        if (replaced) {
          return { count: replaced.count, resetAt: replaced.resetAt }
        }
        // Another thread beat us to the replace — retry the fast path
        return this.atomicIncrement(collection, key, windowMs, cost)
      }
      throw err
    }
  }

  async hit(key: string, windowMs: number, _limit: number, cost?: number): Promise<StoreResult> {
    if (!this.ready) await this.indexes()
    if (cost === undefined || cost === 1) return this.atomicIncrement(this.col('hits'), key, windowMs)
    if (cost > 0) return this.atomicIncrement(this.col('hits'), key, windowMs, cost)

    // 0 reads and a refund subtracts (never below 0); neither touches an unknown or
    // expired window, so an empty one is reported instead.
    const now = Date.now()
    const doc = cost === 0
      ? await this.col('hits').findOne({ key, resetAt: { $gt: now } }, { projection: { _id: 0, count: 1, resetAt: 1 } })
      : await this.col('hits').findOneAndUpdate(
        { key, resetAt: { $gt: now } },
        [{ $set: { count: { $max: [0, { $add: ['$count', cost] }] } } }],
        { returnDocument: 'after', projection: { _id: 0, count: 1, resetAt: 1 } }
      )
    if (!doc) return { count: 0, resetAt: now + windowMs }
    return { count: doc.count, resetAt: doc.resetAt }
  }

  async peek(key: string): Promise<StoreResult | null> {
    if (!this.ready) await this.indexes()
    const doc = await this.col('hits').findOne(
      { key, resetAt: { $gt: Date.now() } },
      { projection: { _id: 0, count: 1, resetAt: 1 } }
    )
    return doc ? { count: doc.count, resetAt: doc.resetAt } : null
  }

  /**
   * Token bucket in one atomic pipeline update on the server's clock ($$NOW). A bucket
   * document is { key, tokens, updatedAt (ms), expireAt, allowed }; `allowed` is kept only
   * so the returned document carries the decision. A missing document is a full bucket,
   * and the TTL index removes one once it would be full again (expireAt).
   */
  async hitBucket(key: string, capacity: number, refillPerMs: number, cost: number): Promise<BucketResult> {
    if (!this.ready) await this.indexes()
    const now = { $toDouble: '$$NOW' }
    const refilled = { $min: [capacity, { $add: ['$tokens', { $multiply: [{ $max: [0, { $subtract: [now, '$updatedAt'] }] }, refillPerMs] }] }] }

    if (cost === 0) {
      // A read: the same refill, nothing written and nothing created.
      const [doc] = await this.col('buckets').aggregate([
        { $match: { key } },
        { $project: { _id: 0, tokens: refilled } }
      ]).toArray()
      return { allowed: true, tokens: doc ? Number(doc.tokens) : capacity, retryAfterMs: 0 }
    }

    const update = [
      { $set: { _avail: { $cond: [{ $eq: [{ $type: '$tokens' }, 'missing'] }, capacity, refilled] } } },
      { $set: { allowed: { $gte: ['$_avail', cost] } } },
      {
        $set: {
          tokens: { $cond: ['$allowed', { $min: [capacity, { $subtract: ['$_avail', cost] }] }, '$_avail'] },
          updatedAt: { $max: [now, '$updatedAt'] }
        }
      },
      { $set: { expireAt: { $add: ['$$NOW', { $ceil: { $divide: [{ $subtract: [capacity, '$tokens'] }, refillPerMs] } }] } } },
      { $unset: '_avail' }
    ]
    let doc: any
    try {
      doc = await this.col('buckets').findOneAndUpdate({ key }, update, { upsert: true, returnDocument: 'after', projection: { _id: 0, tokens: 1, allowed: 1 } })
    } catch (err: any) {
      // Two first requests for a new key raced to insert it: the other one won, so update it.
      if (err?.code !== 11000) throw err
      doc = await this.col('buckets').findOneAndUpdate({ key }, update, { upsert: true, returnDocument: 'after', projection: { _id: 0, tokens: 1, allowed: 1 } })
    }
    const tokens = Number(doc.tokens)
    if (doc.allowed) return { allowed: true, tokens, retryAfterMs: 0 }
    // Denied: nothing was taken (a cost above capacity never fits; it waits a full refill).
    const retryAfterMs = cost > capacity
      ? Math.ceil(capacity / refillPerMs)
      : Math.max(1, Math.ceil((cost - tokens) / refillPerMs))
    return { allowed: false, tokens, retryAfterMs }
  }

  /**
   * Sliding window in one atomic pipeline update on the server's clock ($$NOW). A state
   * document is { key, win, ms, curr, prev, ts, expireAt, allowed }: the current window's
   * index, length and count, the previous window's count and when it was written; `allowed`
   * is kept only so the returned document carries the decision. The TTL index removes it
   * once both windows are over.
   */
  async hitSliding(key: string, windowMs: number, limit: number, cost: number, window?: number): Promise<SlidingResult> {
    if (!this.ready) await this.indexes()
    const projection = { _id: 0, win: 1, ms: 1, curr: 1, prev: 1, ts: 1, allowed: 1 }

    if (cost === 0) {
      // A read: nothing written and nothing created. The server's clock comes back as `ts`;
      // an unknown key has nothing to place in time, so this process's clock does.
      const [doc] = await this.col('sliding').aggregate([
        { $match: { key } },
        { $project: { _id: 0, win: 1, ms: 1, curr: 1, prev: 1, ts: { $toLong: '$$NOW' } } }
      ]).toArray()
      return slidingState(doc, windowMs, doc === undefined ? Date.now() : Number(doc.ts), limit, 0)
    }

    if (cost < 0) {
      // A refund goes to the window the request was counted in, if it is still one of the two
      const now = { $toLong: '$$NOW' }
      const target = window ?? { $floor: { $divide: [now, windowMs] } }
      const doc = await this.col('sliding').findOneAndUpdate(
        { key, ms: windowMs },
        [
          {
            $set: {
              ts: { $max: [now, '$ts'] },
              curr: { $cond: [{ $eq: ['$win', target] }, { $max: [0, { $add: ['$curr', cost] }] }, '$curr'] },
              prev: { $cond: [{ $eq: [{ $subtract: ['$win', 1] }, target] }, { $max: [0, { $add: ['$prev', cost] }] }, '$prev'] }
            }
          }
        ],
        { returnDocument: 'after', projection }
      )
      return slidingState(doc, windowMs, doc == null ? Date.now() : Number(doc.ts), limit, cost, true)
    }

    const now = { $toLong: '$$NOW' }
    const w = { $floor: { $divide: ['$ts', windowMs] } }
    const update = [
      // $$NOW is taken when the command starts, so a request can be applied after another
      // one, whose clock was later, has rolled the document over. The stored time never
      // moves backwards: the window is never moved back (which would wipe the newer
      // window's counts), and a late request is counted in the window already stored.
      { $set: { ts: { $cond: [{ $eq: ['$ms', windowMs] }, { $max: [now, '$ts'] }, now] } } },
      { $set: { _w: w } },
      {
        $set: {
          _same: { $and: [{ $eq: ['$ms', windowMs] }, { $eq: ['$win', '$_w'] }] },
          _next: { $and: [{ $eq: ['$ms', windowMs] }, { $eq: ['$win', { $subtract: ['$_w', 1] }] }] }
        }
      },
      {
        $set: {
          _c: { $cond: ['$_same', '$curr', 0] },
          _p: { $cond: ['$_same', '$prev', { $cond: ['$_next', '$curr', 0] }] }
        }
      },
      {
        $set: {
          allowed: {
            $lte: [
              { $floor: { $add: [{ $multiply: [{ $toDouble: '$_p' }, { $subtract: [1, { $divide: [{ $toDouble: { $subtract: ['$ts', { $multiply: ['$_w', windowMs] }] } }, windowMs] }] }] }, { $toDouble: { $add: ['$_c', cost] } }] } },
              limit
            ]
          }
        }
      },
      {
        $set: {
          curr: { $cond: ['$allowed', { $add: ['$_c', cost] }, '$_c'] },
          prev: '$_p',
          win: '$_w',
          ms: windowMs,
          expireAt: { $toDate: { $multiply: [{ $add: ['$_w', 2] }, windowMs] } }
        }
      },
      { $unset: ['_w', '_same', '_next', '_c', '_p'] }
    ]
    let doc: any
    try {
      doc = await this.col('sliding').findOneAndUpdate({ key }, update, { upsert: true, returnDocument: 'after', projection })
    } catch (err: any) {
      // Two first requests for a new key raced to insert it: the other one won, so update it.
      if (err?.code !== 11000) throw err
      doc = await this.col('sliding').findOneAndUpdate({ key }, update, { upsert: true, returnDocument: 'after', projection })
    }
    return slidingState(doc, windowMs, Number(doc.ts), limit, cost, !!doc.allowed)
  }

  async banExpiresAt(key: string): Promise<number | null> {
    if (!this.ready) await this.indexes()
    const ban = await this.col('bans').findOne({ key, expiresAt: { $gt: Date.now() } }, { projection: { _id: 0, expiresAt: 1 } })
    return ban === null ? null : Number(ban.expiresAt)
  }

  async hitWithBan(key: string, windowMs: number, limit: number, banThreshold: number, banDurationMs: number): Promise<HitWithBanResult> {
    if (!this.ready) await this.indexes()
    const now = Date.now()
    const banExpiresAt = now + banDurationMs

    // Check ban first
    const ban = await this.col('bans').findOne({ key, expiresAt: { $gt: now } })
    if (ban) {
      // Already banned: the request is blocked until the ban ends, so that is the reset.
      return { count: 0, resetAt: ban.expiresAt, banned: true, violations: 0, banExpiresAt: ban.expiresAt }
    }

    // Atomic hit
    const hitResult = await this.atomicIncrement(this.col('hits'), key, windowMs)
    const hitCount = hitResult.count
    const hitResetAt = hitResult.resetAt

    // Track violations if over limit
    if (hitCount > limit) {
      const violationResult = await this.atomicIncrement(this.col('violations'), key, banDurationMs)
      const violations = violationResult.count
      const shouldBan = violations >= banThreshold

      if (shouldBan) {
        await this.col('bans').updateOne(
          { key },
          { $set: { expiresAt: banExpiresAt, expireAt: new Date(banExpiresAt) } },
          { upsert: true }
        )
      }

      return {
        count: hitCount,
        resetAt: hitResetAt,
        banned: shouldBan,
        violations,
        banExpiresAt: shouldBan ? banExpiresAt : 0
      }
    }

    return {
      count: hitCount,
      resetAt: hitResetAt,
      banned: false,
      violations: 0,
      banExpiresAt: 0
    }
  }

  async isBanned(key: string): Promise<boolean> {
    if (!this.ready) await this.indexes()
    const ban = await this.col('bans').findOne({ key, expiresAt: { $gt: Date.now() } })
    return ban !== null
  }

  async ban(key: string, durationMs: number): Promise<void> {
    if (!this.ready) await this.indexes()
    const expiresAt = Date.now() + durationMs
    await this.col('bans').updateOne(
      { key },
      { $set: { expiresAt, expireAt: new Date(expiresAt) } },
      { upsert: true }
    )
  }

  async recordViolation(key: string, windowMs: number): Promise<number> {
    if (!this.ready) await this.indexes()
    const result = await this.atomicIncrement(this.col('violations'), key, windowMs)
    return result.count
  }

  async reset(key: string): Promise<void> {
    if (!this.ready) await this.indexes()
    await Promise.all([
      this.col('hits').deleteOne({ key }),
      this.col('bans').deleteOne({ key }),
      this.col('violations').deleteOne({ key }),
      this.col('buckets').deleteOne({ key }),
      this.col('sliding').deleteOne({ key })
    ])
  }

  shutdown(): void {
    // No cleanup timer — MongoDB TTL indexes handle document expiration automatically
  }
}

export function mongoStore(options: MongoStoreOptions): HitLimitStore {
  return new MongoStore(options)
}
