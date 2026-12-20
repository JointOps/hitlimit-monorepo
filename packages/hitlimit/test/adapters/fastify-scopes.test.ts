// Several limiters in one Fastify app: each registration's get/reset must be reachable.
import { describe, it, expect, afterEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import { ConfigError } from '@joint-ops/hitlimit-types'
import { hitlimit } from '../../src/fastify.js'

describe('Fastify: reaching each limiter', () => {
  let app: FastifyInstance
  afterEach(async () => { await app?.close() })

  it('a limiter registered in a child scope decorates that scope with its own hitlimit', async () => {
    app = Fastify()
    await app.register(hitlimit, { limit: 100, key: () => 'u' })
    let child!: FastifyInstance
    await app.register(async (scope) => {
      await scope.register(hitlimit, { limit: 2, window: '10m', key: () => 'u' })
      scope.get('/login', async () => 'ok')
      child = scope
    })
    await app.ready()

    expect(child.hitlimit).not.toBe(app.hitlimit)
    await app.inject('/login')
    await app.inject('/login')
    expect((await app.inject('/login')).statusCode).toBe(429)
    expect((await child.hitlimit.get('u'))!.remaining).toBe(0)

    await child.hitlimit.reset('u')
    expect((await app.inject('/login')).statusCode).toBe(200)
  })

  it('app.hitlimit stays the root limiter', async () => {
    app = Fastify()
    await app.register(hitlimit, { limit: 1, key: () => 'u' })
    app.get('/', async () => 'ok')
    await app.register(async (scope) => {
      await scope.register(hitlimit, { limit: 5, key: () => 'u' })
    })
    await app.ready()
    await app.inject('/')
    expect((await app.hitlimit.get('u'))!.limit).toBe(1)
  })

  it('name: exposes every limiter as fastify.hitlimits[name], from the root scope too', async () => {
    app = Fastify()
    await app.register(hitlimit, { name: 'global', limit: 100, key: () => 'u' })
    await app.register(async (scope) => {
      await scope.register(hitlimit, { name: 'login', limit: 1, key: () => 'u' })
      scope.get('/login', async () => 'ok')
    })
    await app.ready()

    expect(app.hitlimits.global).toBe(app.hitlimit)
    await app.inject('/login')
    expect((await app.inject('/login')).statusCode).toBe(429)
    expect((await app.hitlimits.login.get('u'))!.remaining).toBe(0)
    await app.hitlimits.login.reset('u')
    expect((await app.inject('/login')).statusCode).toBe(200)
  })

  it('two limiters in the same scope: the second is reachable by name', async () => {
    app = Fastify()
    await app.register(hitlimit, { limit: 100, key: () => 'u' })
    await app.register(hitlimit, { name: 'strict', limit: 1, key: () => 's' })
    app.get('/', async () => 'ok')
    await app.ready()
    await app.inject('/')
    expect((await app.hitlimit.get('u'))!.limit).toBe(100)
    expect((await app.hitlimits.strict.get('s'))!.limit).toBe(1)
  })

  it('a duplicate name is a ConfigError', async () => {
    app = Fastify()
    await app.register(hitlimit, { name: 'a', limit: 1 })
    await expect(app.register(hitlimit, { name: 'a', limit: 2 })).rejects.toBeInstanceOf(ConfigError)
  })

  it('names are per app', async () => {
    app = Fastify()
    const other = Fastify()
    await app.register(hitlimit, { name: 'a', limit: 1 })
    await other.register(hitlimit, { name: 'a', limit: 2 })
    await app.ready()
    await other.ready()
    expect(app.hitlimits.a).not.toBe(other.hitlimits.a)
    await other.close()
  })
})
