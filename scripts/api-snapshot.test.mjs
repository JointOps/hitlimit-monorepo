import test from 'node:test'
import assert from 'node:assert/strict'
import { diffApi } from './api-snapshot.mjs'

const before = { '.': { hitlimit: '(options?: HitLimitOptions) => Middleware', memoryStore: '() => HitLimitStore' } }

test('an added export is reported as added only', () => {
  const after = { '.': { ...before['.'], ipv6Subnet: '(ip: string) => string' }, './stores/drizzle': { drizzleStore: '(o: DrizzleStoreOptions) => HitLimitStore' } }
  assert.deepEqual(diffApi(before, after), { removed: [], changed: [], added: ['.#ipv6Subnet', './stores/drizzle#drizzleStore'] })
})

test('a removed export and a removed entry point are reported', () => {
  assert.deepEqual(diffApi(before, { '.': { hitlimit: before['.'].hitlimit } }).removed, ['.#memoryStore'])
  assert.deepEqual(diffApi(before, {}).removed, ['.#hitlimit', '.#memoryStore'])
})

test('a changed signature is reported', () => {
  const after = { '.': { ...before['.'], memoryStore: '(options: MemoryStoreOptions) => HitLimitStore' } }
  assert.deepEqual(diffApi(before, after).changed, ['.#memoryStore'])
})
