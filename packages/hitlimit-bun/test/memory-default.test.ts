import { memoryStore } from '../src/stores/memory'
import { describe, it, expect, afterEach } from 'bun:test'
import { hitlimit, createHitLimit } from '../src/index'
import { sqliteStore } from '../src/stores/sqlite'
import * as fs from 'fs'

describe('Memory Default (v1.1.0)', () => {
  afterEach(() => {
    if (fs.existsSync('./test-hitlimit.db')) {
      fs.unlinkSync('./test-hitlimit.db')
    }
  })

  it('should use memory store by default', async () => {
    const handler = (req: Request) => new Response('ok')
    const limited = hitlimit({}, handler)

    const server = Bun.serve({ port: 0, fetch: limited })
    const url = `http://localhost:${server.port}`

    await fetch(url)
    expect(fs.existsSync('./hitlimit.db')).toBe(false)

    server.stop()
  })

  it('should still support explicit sqliteStore', async () => {
    const handler = (req: Request) => new Response('ok')
    const store = sqliteStore({ path: './test-hitlimit.db' })

    const limited = hitlimit({ store }, handler)

    const server = Bun.serve({ port: 0, fetch: limited })
    const url = `http://localhost:${server.port}`

    await fetch(url)
    expect(fs.existsSync('./test-hitlimit.db')).toBe(true)

    server.stop()
  })

  it('should warn about deprecated sqlitePath option', async () => {
    const handler = (req: Request) => new Response('ok')
    const warnings: string[] = []

    const originalWarn = console.warn
    console.warn = (msg: string) => warnings.push(msg)

    const limited = hitlimit({ sqlitePath: './ignored.db' }, handler)

    expect(warnings.length).toBe(1)
    expect(warnings[0]).toContain('DEPRECATION WARNING')
    expect(warnings[0]).toContain('sqlitePath')

    expect(fs.existsSync('./ignored.db')).toBe(false)

    console.warn = originalWarn
  })

  // The link in the warning must be a page that exists: docs/src/pages/docs/guides/migrating-to-2.astro
  it('points every sqlitePath warning at the 2.0 migration guide', async () => {
    const { hitlimit: elysiaPlugin } = await import('../src/elysia')
    const warnings: string[] = []
    const originalWarn = console.warn
    console.warn = (msg: string) => warnings.push(msg)
    try {
      hitlimit({ sqlitePath: './ignored.db' }, () => new Response('ok'))
      createHitLimit({ sqlitePath: './ignored.db' })
      elysiaPlugin({ sqlitePath: './ignored.db' })
    } finally {
      console.warn = originalWarn
    }
    expect(warnings.length).toBe(3)
    for (const warning of warnings) {
      expect(warning).toContain('sqlitePath is deprecated and will be ignored')
      expect(warning).toContain('Use store: sqliteStore({ path }) instead.')
      expect(warning).toEndWith('See migration guide: https://hitlimit.jointops.dev/docs/guides/migrating-to-2#sqlite-path')
      expect(warning).not.toContain('/docs/migration/')
    }
    expect(fs.existsSync('./ignored.db')).toBe(false)
    const guide = fs.readFileSync(new URL('../../../docs/src/pages/docs/guides/migrating-to-2.astro', import.meta.url), 'utf8')
    expect(guide).toContain('id="sqlite-path"')
    expect(guide).toContain('sqlitePath')
  })

  it('should NOT warn if store is explicitly provided', async () => {
    const handler = (req: Request) => new Response('ok')
    const warnings: string[] = []

    const originalWarn = console.warn
    console.warn = (msg: string) => warnings.push(msg)

    const store = sqliteStore({ path: ':memory:' })
    const limited = hitlimit({ sqlitePath: './ignored.db', store }, handler)

    expect(warnings.length).toBe(0)

    console.warn = originalWarn
  })

  it('createHitLimit should also use memory by default', async () => {
    const limiter = createHitLimit({})

    const handler = (req: Request) => new Response('ok')
    const server = Bun.serve({ port: 0, fetch: handler })
    const url = `http://localhost:${server.port}`

    const req = new Request(url)
    const result = await limiter.check(req, server)

    expect(fs.existsSync('./hitlimit.db')).toBe(false)

    server.stop()
  })

  it('should be significantly faster with memory (sanity check)', () => {
    // Time the stores directly. Timing whole HTTP requests (as this test used
    // to) measures the loopback round trip, which swamps the store and made
    // the result depend on which server happened to be measured first.
    const N = 20_000
    const time = (store: { hit: (k: string, w: number, l: number) => unknown }) => {
      for (let i = 0; i < 2_000; i++) store.hit(`warm${i % 100}`, 60_000, 1_000_000)
      const start = performance.now()
      for (let i = 0; i < N; i++) store.hit(`k${i % 100}`, 60_000, 1_000_000)
      return performance.now() - start
    }

    const mem = memoryStore()
    const sql = sqliteStore({ path: ':memory:' })
    try {
      const memTime = time(mem)
      const sqlTime = time(sql)
      expect(memTime).toBeLessThan(sqlTime)
    } finally {
      mem.shutdown?.()
      sql.shutdown?.()
    }
  })
})
