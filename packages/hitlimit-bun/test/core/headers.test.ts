import { describe, it, expect } from 'bun:test'
import { buildHeaders, checkStandardHeaders, draftHeaders, headerBuilder } from '../../src/core/headers'
import { ConfigError } from '@joint-ops/hitlimit-types'
import type { HitLimitInfo, StandardHeadersMode } from '@joint-ops/hitlimit-types'

const baseInfo: HitLimitInfo = {
  limit: 100,
  remaining: 50,
  resetIn: 30,
  resetAt: Date.now() + 30000,
  key: 'test-key'
}

describe('buildHeaders', () => {
  it('builds standard headers when enabled', () => {
    const headers = buildHeaders(
      baseInfo,
      { standard: true, legacy: false, retryAfter: false },
      true
    )

    expect(headers['RateLimit-Limit']).toBe('100')
    expect(headers['RateLimit-Remaining']).toBe('50')
    expect(headers['RateLimit-Reset']).toBeDefined()
    expect(headers['X-RateLimit-Limit']).toBeUndefined()
  })

  it('builds legacy headers when enabled', () => {
    const headers = buildHeaders(
      baseInfo,
      { standard: false, legacy: true, retryAfter: false },
      true
    )

    expect(headers['X-RateLimit-Limit']).toBe('100')
    expect(headers['X-RateLimit-Remaining']).toBe('50')
    expect(headers['X-RateLimit-Reset']).toBeDefined()
    expect(headers['RateLimit-Limit']).toBeUndefined()
  })

  it('builds both standard and legacy headers', () => {
    const headers = buildHeaders(
      baseInfo,
      { standard: true, legacy: true, retryAfter: false },
      true
    )

    expect(headers['RateLimit-Limit']).toBe('100')
    expect(headers['X-RateLimit-Limit']).toBe('100')
  })

  it('adds Retry-After only when not allowed', () => {
    const headersAllowed = buildHeaders(
      baseInfo,
      { standard: true, legacy: true, retryAfter: true },
      true
    )
    expect(headersAllowed['Retry-After']).toBeUndefined()

    const headersBlocked = buildHeaders(
      baseInfo,
      { standard: true, legacy: true, retryAfter: true },
      false
    )
    expect(headersBlocked['Retry-After']).toBe('30')
  })

  it('does not add Retry-After when disabled', () => {
    const headers = buildHeaders(
      baseInfo,
      { standard: true, legacy: true, retryAfter: false },
      false
    )
    expect(headers['Retry-After']).toBeUndefined()
  })

  it('returns empty object when all headers disabled', () => {
    const headers = buildHeaders(
      baseInfo,
      { standard: false, legacy: false, retryAfter: false },
      true
    )
    expect(Object.keys(headers)).toHaveLength(0)
  })

  it('uses seconds for reset timestamp', () => {
    const now = Date.now()
    const info: HitLimitInfo = { ...baseInfo, resetAt: now + 60000 }
    const headers = buildHeaders(
      info,
      { standard: true, legacy: false, retryAfter: false },
      true
    )

    const resetTimestamp = parseInt(headers['RateLimit-Reset'])
    expect(resetTimestamp).toBe(Math.ceil((now + 60000) / 1000))
  })

  it('handles zero remaining', () => {
    const info: HitLimitInfo = { ...baseInfo, remaining: 0 }
    const headers = buildHeaders(
      info,
      { standard: true, legacy: false, retryAfter: false },
      false
    )

    expect(headers['RateLimit-Remaining']).toBe('0')
  })

  it('handles high limit values', () => {
    const info: HitLimitInfo = { ...baseInfo, limit: 1000000, remaining: 999999 }
    const headers = buildHeaders(
      info,
      { standard: true, legacy: false, retryAfter: false },
      true
    )

    expect(headers['RateLimit-Limit']).toBe('1000000')
    expect(headers['RateLimit-Remaining']).toBe('999999')
  })
})

describe('standard header modes', () => {
  const now = Date.now()
  // resetAt 30 s from now: the delta is 30 for as long as the test takes under a second
  const info: HitLimitInfo = { limit: 100, remaining: 42, resetIn: 30, resetAt: now + 30_000, key: 'k' }
  const only = (standard: StandardHeadersMode) => ({ standard, legacy: false, retryAfter: false })

  it('true keeps the 1.x headers with a Unix-timestamp reset', () => {
    expect(buildHeaders(info, only(true), true, 60_000)).toEqual({
      'RateLimit-Limit': '100',
      'RateLimit-Remaining': '42',
      'RateLimit-Reset': String(Math.ceil((now + 30_000) / 1000))
    })
  })

  it("'draft-6' sends the same three headers with reset in seconds from now", () => {
    expect(buildHeaders(info, only('draft-6'), true, 60_000)).toEqual({
      'RateLimit-Limit': '100',
      'RateLimit-Remaining': '42',
      'RateLimit-Reset': '30'
    })
  })

  it("'draft-7' sends RateLimit and RateLimit-Policy", () => {
    expect(buildHeaders(info, only('draft-7'), true, 60_000)).toEqual({
      'RateLimit': 'limit=100, remaining=42, reset=30',
      'RateLimit-Policy': '100;w=60'
    })
  })

  it("'draft-8' sends a named policy", () => {
    expect(buildHeaders(info, only('draft-8'), true, 60_000)).toEqual({
      'RateLimit': '"default";r=42;t=30',
      'RateLimit-Policy': '"default";q=100;w=60'
    })
  })

  it("'draft-8' names the policy after the given name (a tier) and escapes it", () => {
    expect(buildHeaders(info, only('draft-8'), true, 3_600_000, 'pro')).toEqual({
      'RateLimit': '"pro";r=42;t=30',
      'RateLimit-Policy': '"pro";q=100;w=3600'
    })
    const odd = buildHeaders(info, only('draft-8'), true, 60_000, 'a"b\\cé')
    expect(odd['RateLimit-Policy']).toBe('"a\\"b\\\\c_";q=100;w=60')
  })

  it('false sends no standard headers', () => {
    expect(buildHeaders(info, only(false), true, 60_000)).toEqual({})
  })

  it('a past reset is 0, never negative', () => {
    const past = { ...info, resetAt: now - 5000 }
    expect(buildHeaders(past, only('draft-6'), true)['RateLimit-Reset']).toBe('0')
    expect(buildHeaders(past, only('draft-7'), true)['RateLimit']).toBe('limit=100, remaining=42, reset=0')
  })

  it('a window under a second is reported as 1 second', () => {
    expect(buildHeaders(info, only('draft-7'), true, 500)['RateLimit-Policy']).toBe('100;w=1')
  })

  it('draft modes keep legacy, Retry-After and ban headers', () => {
    const banned: HitLimitInfo = { ...info, remaining: 0, banned: true, banExpiresAt: now + 30_000 }
    const headers = buildHeaders(banned, { standard: 'draft-8', legacy: true, retryAfter: true }, false, 60_000)
    expect(headers).toEqual({
      'RateLimit': '"default";r=0;t=30',
      'RateLimit-Policy': '"default";q=100;w=60',
      'X-RateLimit-Limit': '100',
      'X-RateLimit-Remaining': '0',
      'X-RateLimit-Reset': String(Math.ceil((now + 30_000) / 1000)),
      'Retry-After': '30',
      'X-RateLimit-Ban': 'true',
      'X-RateLimit-Ban-Expires': String(Math.ceil((now + 30_000) / 1000))
    })
  })

  it('draftHeaders is null for true and false', () => {
    expect(draftHeaders(true, 10, 1000)).toBeNull()
    expect(draftHeaders(false, 10, 1000)).toBeNull()
  })

  it('headerBuilder gives the same result as buildHeaders', () => {
    for (const standard of [true, false, 'draft-6', 'draft-7', 'draft-8'] as const) {
      const config = { standard, legacy: true, retryAfter: true }
      expect(headerBuilder(config, 100, 60_000)(info, false)).toEqual(buildHeaders(info, config, false, 60_000))
    }
  })

  it.each([['draft-9'], ['draft7'], ['ietf'], [1], [null]])('rejects headers.standard %s with a ConfigError', (value) => {
    expect(() => checkStandardHeaders(value)).toThrow(ConfigError)
    expect(() => checkStandardHeaders(value)).toThrow(/headers.standard must be true, false, 'draft-6', 'draft-7' or 'draft-8'/)
  })
})
