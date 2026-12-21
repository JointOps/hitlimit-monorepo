import { describe, it, expect } from 'bun:test'
import { ConfigError } from '@joint-ops/hitlimit-types'
import fixture from './statements.fixture.json'
import { postgresStatements } from '../../../src/stores/sql/postgres.js'
import { postgresStore } from '../../../src/stores/postgres.js'

function allStatements(prefix: string): string[] {
  const s = postgresStatements(prefix)
  return [
    ...s.ddl, s.hit, s.hitCost, s.refund, s.peek, s.bucket.write, s.bucket.read,
    s.sliding.write, s.sliding.read, s.sliding.refund, s.hitWithBan, s.isBanned,
    s.banExpiresAt, s.ban, s.violation, ...s.reset, ...s.cleanup
  ]
}

const row = { count: 1, reset_at: 1, tokens: 1, allowed: true, win: 1, ms: 1000, curr: 0, prev: 0, ts: 1, now: 1, expires_at: 1, ban_expires_at: null, newly_banned: null, violations: null }

async function drive(s: any) {
  await s.createTables('hl')
  await s.hit('k', 1000, 5); await s.hit('k', 1000, 5, 3); await s.hit('k', 1000, 5, -1); await s.hit('k', 1000, 5, 0)
  await s.peek('k'); await s.hitBucket('k', 10, 0.01, 1); await s.hitBucket('k', 10, 0.01, 0)
  await s.hitSliding('k', 1000, 5, 1); await s.hitSliding('k', 1000, 5, 0); await s.hitSliding('k', 1000, 5, -1)
  await s.banExpiresAt('k'); await s.hitWithBan('k', 1000, 5, 2, 1000); await s.isBanned('k'); await s.ban('k', 1000)
  await s.recordViolation('k', 1000); await s.reset('k'); await s.cleanup()
  await s.shutdown()
}

describe('postgres statements', () => {
  it('postgres statement text is what 2.0.0 sent (shared module carries the Node text)', () => {
    const all = allStatements('hl')
    for (const text of fixture.postgres) expect(all).toContain(text)
  })

  it('the Bun store sends exactly the text it sent before, in both driver modes', async () => {
    const viaClient = new Set<string>()
    const viaPool = new Set<string>()
    const client = { unsafe: async (t: string) => { viaClient.add(t); return [row] } }
    const pool = { query: async (a: any) => { viaPool.add(typeof a === 'string' ? a : a.text); return { rows: [row], rowCount: 1 } } }
    await drive(postgresStore({ client: client as any, tablePrefix: 'hl', skipTableCreation: true, cleanupInterval: 1e9 }))
    await drive(postgresStore({ pool, tablePrefix: 'hl', skipTableCreation: true, cleanupInterval: 1e9 }))
    expect([...viaClient].sort()).toEqual([...fixture.postgresBun].sort())
    expect([...viaPool].sort()).toEqual([...fixture.postgresBun].sort())
  })

  it('only the four table DDLs differ between the Node and Bun text', () => {
    const differ = fixture.postgres.filter(t => !fixture.postgresBun.includes(t))
    expect(differ.length).toBe(4)
    for (const t of differ) expect(t).toContain('CREATE TABLE IF NOT EXISTS')
  })

  it('rejects a prefix that is not a plain identifier', () => {
    for (const bad of ['', 'a b', 'a;drop', '1a', 'a-b', 'a"b']) expect(() => postgresStatements(bad)).toThrow(ConfigError)
  })
})
