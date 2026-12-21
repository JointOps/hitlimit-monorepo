import 'reflect-metadata'
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { Test, TestingModule } from '@nestjs/testing'
import { Controller, Get, INestApplication, UseGuards } from '@nestjs/common'
import request from 'supertest'
import { HitLimitModule, HitLimitGuard, HitLimit } from '../../src/nest.js'
import { memoryStore } from '../../src/stores/memory.js'

@Controller()
class TestController {
  @Get('/')
  index() {
    return { message: 'OK' }
  }

  @Get('/limited')
  @HitLimit({ limit: 2, window: '1m' })
  @UseGuards(HitLimitGuard)
  limited() {
    return { message: 'OK' }
  }

  @Get('/custom-key')
  @HitLimit({
    limit: 2,
    window: '1m',
    key: (req) => req.headers['x-user-id'] as string || 'anonymous'
  })
  @UseGuards(HitLimitGuard)
  customKey() {
    return { message: 'OK' }
  }
}

describe('NestJS Adapter', () => {
  let app: INestApplication
  let module: TestingModule

  beforeEach(async () => {
    module = await Test.createTestingModule({
      imports: [
        HitLimitModule.register({
          limit: 100,
          window: '1m',
          store: memoryStore()
        })
      ],
      controllers: [TestController]
    }).compile()

    app = module.createNestApplication()
    await app.init()
  })

  afterEach(async () => {
    await app.close()
  })

  it('allows requests to unguarded routes', async () => {
    const res = await request(app.getHttpServer()).get('/')
    expect(res.status).toBe(200)
    expect(res.body.message).toBe('OK')
  })

  it('applies route-level limits with decorator', async () => {
    await request(app.getHttpServer()).get('/limited')
    await request(app.getHttpServer()).get('/limited')
    const res = await request(app.getHttpServer()).get('/limited')

    expect(res.status).toBe(429)
    expect(res.body.hitlimit).toBe(true)
  })

  it('includes rate limit headers', async () => {
    const res = await request(app.getHttpServer()).get('/limited')

    expect(res.headers['ratelimit-limit']).toBe('2')
    expect(res.headers['ratelimit-remaining']).toBe('1')
  })

  it('supports custom key in decorator', async () => {
    await request(app.getHttpServer())
      .get('/custom-key')
      .set('X-User-Id', 'user1')

    await request(app.getHttpServer())
      .get('/custom-key')
      .set('X-User-Id', 'user1')

    const res1 = await request(app.getHttpServer())
      .get('/custom-key')
      .set('X-User-Id', 'user1')
    expect(res1.status).toBe(429)

    const res2 = await request(app.getHttpServer())
      .get('/custom-key')
      .set('X-User-Id', 'user2')
    expect(res2.status).toBe(200)
  })
})

describe('NestJS Module registerAsync', () => {
  let app: INestApplication

  afterEach(async () => {
    if (app) await app.close()
  })

  it('supports async registration', async () => {
    @Controller()
    class AsyncTestController {
      @Get('/')
      @UseGuards(HitLimitGuard)
      index() {
        return { message: 'OK' }
      }
    }

    const module = await Test.createTestingModule({
      imports: [
        HitLimitModule.registerAsync({
          useFactory: () => ({
            limit: 5,
            window: '1m',
            store: memoryStore()
          })
        })
      ],
      controllers: [AsyncTestController]
    }).compile()

    app = module.createNestApplication()
    await app.init()

    const res = await request(app.getHttpServer()).get('/')
    expect(res.status).toBe(200)
    expect(res.headers['ratelimit-limit']).toBe('5')
  })
})

describe('NestJS per-route counters', () => {
  let app: INestApplication

  afterEach(async () => {
    if (app) await app.close()
  })

  async function boot(controllers: any[], moduleOptions: Record<string, unknown> = {}) {
    const module = await Test.createTestingModule({
      imports: [HitLimitModule.register({ limit: 100, window: '1m', store: memoryStore(), ...moduleOptions })],
      controllers
    }).compile()
    app = module.createNestApplication()
    await app.init()
    return app.getHttpServer()
  }

  it('gives each decorated handler its own counter', async () => {
    @Controller()
    class AuthController {
      @Get('/login')
      @HitLimit({ limit: 1, window: '1m' })
      @UseGuards(HitLimitGuard)
      login() { return { ok: true } }

      @Get('/list')
      @HitLimit({ limit: 100, window: '1m' })
      @UseGuards(HitLimitGuard)
      list() { return { ok: true } }
    }

    const server = await boot([AuthController])
    expect((await request(server).get('/login')).status).toBe(200)
    expect((await request(server).get('/list')).status).toBe(200)
    expect((await request(server).get('/login')).status).toBe(429)
    const list = await request(server).get('/list')
    expect(list.status).toBe(200)
    expect(list.headers['ratelimit-remaining']).toBe('98')
  })

  it('keeps one counter per handler on the full path (ban)', async () => {
    @Controller()
    class GroupController {
      @Get('/a')
      @HitLimit({ limit: 1, window: '1m', ban: { threshold: 5, duration: '1m' } })
      @UseGuards(HitLimitGuard)
      a() { return { ok: true } }

      @Get('/b')
      @HitLimit({ limit: 1, window: '1m', ban: { threshold: 5, duration: '1m' } })
      @UseGuards(HitLimitGuard)
      b() { return { ok: true } }
    }

    const server = await boot([GroupController])
    expect((await request(server).get('/a')).status).toBe(200)
    expect((await request(server).get('/b')).status).toBe(200)
    expect((await request(server).get('/a')).status).toBe(429)
  })

  it('handlers without @HitLimit share the module-level counter', async () => {
    @Controller()
    class PlainController {
      @Get('/one')
      @UseGuards(HitLimitGuard)
      one() { return { ok: true } }

      @Get('/two')
      @UseGuards(HitLimitGuard)
      two() { return { ok: true } }
    }

    const server = await boot([PlainController], { limit: 2 })
    expect((await request(server).get('/one')).status).toBe(200)
    expect((await request(server).get('/two')).status).toBe(200)
    expect((await request(server).get('/one')).status).toBe(429)
  })

  it('@HitLimit({ shared: true }) opts back into the module-level counter', async () => {
    @Controller()
    class SharedController {
      @Get('/plain')
      @UseGuards(HitLimitGuard)
      plain() { return { ok: true } }

      @Get('/shared')
      @HitLimit({ limit: 2, window: '1m', shared: true })
      @UseGuards(HitLimitGuard)
      shared() { return { ok: true } }
    }

    const server = await boot([SharedController], { limit: 2 })
    expect((await request(server).get('/plain')).status).toBe(200)
    expect((await request(server).get('/shared')).status).toBe(200)
    expect((await request(server).get('/shared')).status).toBe(429)
  })

  it('keys a handler inherited by two controllers separately', async () => {
    class Base {
      @Get('/x')
      @HitLimit({ limit: 1, window: '1m' })
      @UseGuards(HitLimitGuard)
      x() { return { ok: true } }
    }
    @Controller('c1') class C1 extends Base {}
    @Controller('c2') class C2 extends Base {}

    const server = await boot([C1, C2])
    expect((await request(server).get('/c1/x')).status).toBe(200)
    expect((await request(server).get('/c2/x')).status).toBe(200)
    expect((await request(server).get('/c1/x')).status).toBe(429)
  })
})
