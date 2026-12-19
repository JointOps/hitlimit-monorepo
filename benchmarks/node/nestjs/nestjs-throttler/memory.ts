import fs from 'node:fs'
import 'reflect-metadata'
import { run } from '../../../lib/runner.js'
import { Test } from '@nestjs/testing'
import { ThrottlerModule, ThrottlerGuard } from '@nestjs/throttler'

const pkg = JSON.parse(fs.readFileSync(new URL('../../../node_modules/@nestjs/throttler/package.json', import.meta.url), 'utf-8'))
const nestPkg = JSON.parse(fs.readFileSync(new URL('../../../node_modules/@nestjs/core/package.json', import.meta.url), 'utf-8'))

const moduleRef = await Test.createTestingModule({
  imports: [ThrottlerModule.forRoot({
    setHeaders: false, // hitlimit runs with headers off too
    throttlers: [{
      ttl: 60000,
      limit: 1_000_000
    }]
  })],
  providers: [ThrottlerGuard]
}).compile()

const guard = moduleRef.get(ThrottlerGuard)
await guard.onModuleInit()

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
        getResponse: () => ({ statusCode: 200, setHeader: () => {}, getHeader: () => undefined, header: () => {} })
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
  imports: [ThrottlerModule.forRoot({
    setHeaders: false,
    throttlers: [{
      ttl: 60000,
      limit: 1
    }]
  })],
  providers: [ThrottlerGuard]
}).compile()
const blockedGuard = blockedModuleRef.get(ThrottlerGuard)
await blockedGuard.onModuleInit()

await run({
  framework: 'nestjs',
  library: 'nestjs-throttler',
  store: 'memory',
  runtime: 'node',
  versions: { '@nestjs/throttler': pkg.version, '@nestjs/core': nestPkg.version },
  fn: (key) => guard.canActivate(getCtx(key)),
  isSync: false, // ThrottlerGuard.canActivate returns Promise
  // The guard throws ThrottlerException when over the limit. Nest's exception
  // filter, which then writes the 429, is not part of this measurement, whereas
  // hitlimit's guard writes its own 429 inside the measured call.
  blocked: { fn: (key) => blockedGuard.canActivate(getCtx(key)).then(() => false, () => true), isSync: false },
  cleanup: async () => {
    await moduleRef.close()
    await blockedModuleRef.close()
  }
})
