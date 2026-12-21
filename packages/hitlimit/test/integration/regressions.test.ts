import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import express from 'express'
import request from 'supertest'
import { hitlimit } from '../../src/index'
import { sqliteStore } from '../../src/stores/sqlite'

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? sourceFiles(path) : path.endsWith('.ts') ? [path] : []
  })
}

describe('published ESM output', () => {
  // The package is "type": "module" and built with plain tsc, so a relative
  // import without ".js" compiles fine but fails at runtime in Node.
  it('uses .js extensions on every relative import', () => {
    const offenders: string[] = []
    for (const file of sourceFiles(join(__dirname, '../../src'))) {
      for (const match of readFileSync(file, 'utf8').matchAll(/from\s+'(\.{1,2}\/[^']*)'/g)) {
        if (!match[1].endsWith('.js')) offenders.push(`${file}: ${match[1]}`)
      }
    }
    expect(offenders).toEqual([])
  })
})

describe('RateLimit-Reset header', () => {
  it('is the same Unix timestamp on the fast path and the full path', async () => {
    const fast = express().use(hitlimit({ limit: 10 })).get('/', (_req, res) => { res.send('ok') })
    const full = express().use(hitlimit({ limit: 10, skip: () => false })).get('/', (_req, res) => { res.send('ok') })

    const nowSec = Date.now() / 1000
    for (const app of [fast, full]) {
      const res = await request(app).get('/')
      const reset = Number(res.headers['ratelimit-reset'])
      expect(reset).toBeGreaterThan(nowSec)
      expect(reset).toBe(Number(res.headers['x-ratelimit-reset']))
    }
  })
})

describe('sqliteStore', () => {
  it('does not keep the process alive with its cleanup timer', () => {
    const store = sqliteStore()
    expect((store as any).cleanupTimer.hasRef()).toBe(false)
    store.shutdown!()
  })
})
