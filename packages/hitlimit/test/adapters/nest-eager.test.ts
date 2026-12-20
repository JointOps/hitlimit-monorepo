import 'reflect-metadata'
import { describe, it, expect, afterEach } from 'vitest'
import { Test } from '@nestjs/testing'
import { Controller, Get, INestApplication, UseGuards } from '@nestjs/common'
import request from 'supertest'
import { ConfigError } from '@joint-ops/hitlimit-types'
import { HitLimitModule, HitLimitGuard, HitLimitService, HitLimit, type HitLimitModuleOptions } from '../../src/nest.js'
import { memoryStore } from '../../src/stores/memory.js'
import type { HitLimitStore } from '@joint-ops/hitlimit-types'

// Per-route @HitLimit limiters are built when the module starts, not when a route is first
// hit: HitLimitService reaches every route right after a restart, and a route whose options
// cannot work fails start-up.

@Controller()
class LoginController {
  @Get('/login')
  @UseGuards(HitLimitGuard)
  @HitLimit({ limit: 1, window: '1m' })
  login() { return 'ok' }

  @Get('/signup')
  @UseGuards(HitLimitGuard)
  @HitLimit({ limit: 3, window: '1m' })
  signup() { return 'ok' }

  @Get('/open')
  @UseGuards(HitLimitGuard)
  open() { return 'ok' }
}

async function start(options: HitLimitModuleOptions, controllers: any[] = [LoginController]): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({
    imports: [HitLimitModule.register(options)],
    controllers
  }).compile()
  const app = moduleRef.createNestApplication({ logger: false })
  await app.init()
  return app
}

describe('Nest: per-route limiters are built at start-up', () => {
  let apps: INestApplication[] = []
  afterEach(async () => {
    for (const app of apps) await app.close()
    apps = []
  })

  it('HitLimitService.get/reset reach a route after a restart, before the route is hit', async () => {
    const store: HitLimitStore = memoryStore() // stands in for a persistent store (Redis, ...)
    const first = await start({ store, key: () => 'user' })
    apps.push(first)
    expect((await request(first.getHttpServer()).get('/login')).status).toBe(200)
    expect((await request(first.getHttpServer()).get('/login')).status).toBe(429)
    await first.close()
    apps = []

    // "restart": a new app on the same store; nothing has hit /login in this process yet
    const second = await start({ store, key: () => 'user' })
    apps.push(second)
    const service = second.get(HitLimitService)
    const info = await service.get('user', 'LoginController.login')
    expect(info).not.toBeNull()
    expect(info!.remaining).toBe(0)

    await service.reset('user')
    expect(await service.get('user', 'LoginController.login')).toBeNull()
    expect((await request(second.getHttpServer()).get('/login')).status).toBe(200)
  })

  it('reset(key) without a route clears the key on the module counter and on every route counter', async () => {
    const app = await start({ limit: 1, store: memoryStore(), key: () => 'user' })
    apps.push(app)
    const http = app.getHttpServer()
    await request(http).get('/login')
    await request(http).get('/signup')
    await request(http).get('/open')
    const service = app.get(HitLimitService)
    expect((await service.get('user', 'LoginController.login'))!.remaining).toBe(0)
    expect((await service.get('user', 'LoginController.signup'))!.remaining).toBe(2)
    expect((await service.get('user'))!.remaining).toBe(0)

    await service.reset('user')
    expect(await service.get('user', 'LoginController.login')).toBeNull()
    expect(await service.get('user', 'LoginController.signup')).toBeNull()
    expect(await service.get('user')).toBeNull()
  })

  it("reset(key, route) clears only that route; reset(key, '') only the module counter", async () => {
    const app = await start({ limit: 1, store: memoryStore(), key: () => 'user' })
    apps.push(app)
    const http = app.getHttpServer()
    await request(http).get('/login')
    await request(http).get('/signup')
    await request(http).get('/open')
    const service = app.get(HitLimitService)

    await service.reset('user', 'LoginController.login')
    expect(await service.get('user', 'LoginController.login')).toBeNull()
    expect(await service.get('user', 'LoginController.signup')).not.toBeNull()
    expect(await service.get('user')).not.toBeNull()

    await service.reset('user', '')
    expect(await service.get('user')).toBeNull()
    expect(await service.get('user', 'LoginController.signup')).not.toBeNull()
  })

  it('a route-level ConfigError fails start-up instead of every request', async () => {
    @Controller()
    class BadController {
      @Get('/bad')
      @UseGuards(HitLimitGuard)
      @HitLimit({ limit: 2 })
      bad() { return 'ok' }
    }
    // module cost 5 does not fit the route's limit of 2
    await expect(start({ cost: 5, limit: 10, store: memoryStore() }, [BadController])).rejects.toBeInstanceOf(ConfigError)
  })

  it('the guard and the service share one counter per module, whichever guard instance runs', async () => {
    const app = await start({ limit: 1, key: () => 'user' })
    apps.push(app)
    const http = app.getHttpServer()
    expect((await request(http).get('/open')).status).toBe(200)
    const service = app.get(HitLimitService)
    expect((await service.get('user'))!.remaining).toBe(0)
    await service.reset('user')
    expect((await request(http).get('/open')).status).toBe(200)
  })
})
