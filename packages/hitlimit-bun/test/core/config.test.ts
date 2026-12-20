import { describe, it, expect } from 'bun:test'
import { resolveConfig } from '../../src/core/config'
import { memoryStore } from '../../src/stores/memory'
import type { HitLimitStore } from '@joint-ops/hitlimit-types'

const mockStore: HitLimitStore = {
  hit: () => ({ count: 1, resetAt: Date.now() + 60000 }),
  reset: () => {}
}

const defaultKey = () => 'test-key'

describe('resolveConfig', () => {
  it('uses default values when no options provided', () => {
    const config = resolveConfig({}, mockStore, defaultKey)

    expect(config.limit).toBe(100)
    expect(config.windowMs).toBe(60000)
    expect(config.key).toBe(defaultKey)
    expect(config.store).toBe(mockStore)
    expect(config.headers.standard).toBe(true)
    expect(config.headers.legacy).toBe(true)
    expect(config.headers.retryAfter).toBe(true)
  })

  it('uses provided limit and window', () => {
    const config = resolveConfig({ limit: 50, window: '15m' }, mockStore, defaultKey)

    expect(config.limit).toBe(50)
    expect(config.windowMs).toBe(900000)
  })

  it('uses custom key function', () => {
    const customKey = () => 'custom-key'
    const config = resolveConfig({ key: customKey }, mockStore, defaultKey)

    expect(config.key).toBe(customKey)
  })

  it('keeps the tiers configuration, with tier windows in ms', () => {
    const tiers = {
      free: { limit: 100, window: '1h' },
      pro: { limit: 5000 }
    }
    const config = resolveConfig({ tiers }, mockStore, defaultKey)

    expect(config.tiers).toEqual({ free: { limit: 100, window: 3_600_000 }, pro: { limit: 5000 } })
  })

  it('uses custom response', () => {
    const response = { error: 'RATE_LIMITED' }
    const config = resolveConfig({ response }, mockStore, defaultKey)

    expect(config.response).toBe(response)
  })

  it('configures headers individually', () => {
    const config = resolveConfig(
      { headers: { standard: false, legacy: true, retryAfter: false } },
      mockStore,
      defaultKey
    )

    expect(config.headers.standard).toBe(false)
    expect(config.headers.legacy).toBe(true)
    expect(config.headers.retryAfter).toBe(false)
  })

  it('uses custom onStoreError handler', () => {
    const onStoreError = () => 'deny' as const
    const config = resolveConfig({ onStoreError }, mockStore, defaultKey)

    expect(config.onStoreError).toBe(onStoreError)
  })

  it('default onStoreError returns allow', () => {
    const config = resolveConfig({}, mockStore, defaultKey)
    const result = config.onStoreError(new Error('test'), {} as Request)

    expect(result).toBe('allow')
  })

  it('preserves skip function', () => {
    const skip = () => true
    const config = resolveConfig({ skip }, mockStore, defaultKey)

    expect(config.skip).toBe(skip)
  })

  it('handles numeric window values', () => {
    const config = resolveConfig({ window: 5000 }, mockStore, defaultKey)
    expect(config.windowMs).toBe(5000)
  })

  it('handles all window formats', () => {
    expect(resolveConfig({ window: '30s' }, mockStore, defaultKey).windowMs).toBe(30000)
    expect(resolveConfig({ window: '5m' }, mockStore, defaultKey).windowMs).toBe(300000)
    expect(resolveConfig({ window: '2h' }, mockStore, defaultKey).windowMs).toBe(7200000)
    expect(resolveConfig({ window: '1d' }, mockStore, defaultKey).windowMs).toBe(86400000)
  })

  it('uses default response message', () => {
    const config = resolveConfig({}, mockStore, defaultKey)
    expect(config.response).toEqual({
      hitlimit: true,
      message: 'Whoa there! Rate limit exceeded.'
    })
  })

  it('resolves ban config', () => {
    const config = resolveConfig({ ban: { threshold: 5, duration: '1h' } }, memoryStore(), defaultKey)

    expect(config.ban).toEqual({ threshold: 5, durationMs: 3600000 })
  })

  it('ban is null when not configured', () => {
    const config = resolveConfig({}, mockStore, defaultKey)

    expect(config.ban).toBeNull()
  })

  it('preserves group string', () => {
    const config = resolveConfig({ group: 'api' }, mockStore, defaultKey)

    expect(config.group).toBe('api')
  })

  it('preserves group function', () => {
    const groupFn = () => 'dynamic'
    const config = resolveConfig({ group: groupFn }, mockStore, defaultKey)

    expect(config.group).toBe(groupFn)
  })

  it('group is null when not configured', () => {
    const config = resolveConfig({}, mockStore, defaultKey)

    expect(config.group).toBeNull()
  })
})
