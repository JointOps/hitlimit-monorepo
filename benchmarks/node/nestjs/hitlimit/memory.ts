import fs from 'node:fs'
import 'reflect-metadata'
import { run } from '../../../lib/runner.js'
import { Test } from '@nestjs/testing'
import { HitLimitModule, HitLimitGuard } from '../../../../packages/hitlimit/dist/nest.js'
import { memoryStore } from '../../../../packages/hitlimit/dist/stores/memory.js'

const version = fs.readFileSync(new URL('../../../../VERSION', import.meta.url), 'utf-8').trim()
const store = memoryStore()

const moduleRef = await Test.createTestingModule({
  imports: [HitLimitModule.register({
    limit: 1_000_000,
    window: '1m',
    store,
    headers: { standard: false, legacy: false }
  })]
}).compile()

const guard = moduleRef.get(HitLimitGuard)

const ctxCache = new Map<string, any>()
function getCtx(ip: string) {
  let ctx = ctxCache.get(ip)
  if (!ctx) {
    const mockReq = {
      ip,
      socket: { remoteAddress: ip },
      headers: {},
      path: '/test',
      method: 'GET',
      url: '/test',
      app: { get: () => undefined }
    }
    ctx = {
      switchToHttp: () => ({
        getRequest: () => mockReq,
        getResponse: () => ({ statusCode: 200, setHeader: () => {}, getHeader: () => undefined })
      }),
      getHandler: () => () => {},
      getClass: () => (class {}),
      getType: () => 'http'
    }
    ctxCache.set(ip, ctx)
  }
  return ctx
}

const blockedModuleRef = await Test.createTestingModule({
  imports: [HitLimitModule.register({
    limit: 1,
    window: '1m',
    store: memoryStore(),
    headers: { standard: false, legacy: false, retryAfter: false }
  })]
}).compile()
const blockedGuard = blockedModuleRef.get(HitLimitGuard)

// The guard writes the 429 itself, so the blocked scenario needs status()/json()
const blockedRes: any = {
  statusCode: 200,
  setHeader: () => {},
  getHeader: () => undefined,
  status: function(c: number) { this.statusCode = c; return this },
  json: function() { return this }
}
function getBlockedCtx(ip: string) {
  const ctx = getCtx(ip)
  const req = ctx.switchToHttp().getRequest()
  return { ...ctx, switchToHttp: () => ({ getRequest: () => req, getResponse: () => blockedRes }) }
}
const blockedCtxCache = new Map<string, any>()

await run({
  framework: 'nestjs',
  library: 'hitlimit',
  store: 'memory',
  runtime: 'node',
  versions: { hitlimit: version, '@nestjs/core': JSON.parse(fs.readFileSync(new URL('../../../node_modules/@nestjs/core/package.json', import.meta.url), 'utf-8')).version },
  fn: (key) => guard.canActivate(getCtx(key)),
  isSync: true, // memory store + default key = sync canActivate returns boolean
  blocked: {
    fn: (key) => {
      let ctx = blockedCtxCache.get(key)
      if (!ctx) blockedCtxCache.set(key, ctx = getBlockedCtx(key))
      return blockedGuard.canActivate(ctx) === false
    },
    isSync: true
  },
  cleanup: async () => {
    await moduleRef.close()
    await blockedModuleRef.close()
    store.shutdown?.()
  }
})
