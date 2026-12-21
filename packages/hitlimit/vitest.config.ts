import { defineConfig } from 'vitest/config'

export default defineConfig({
  // NestJS needs legacy decorators with emitted metadata.
  oxc: {
    target: 'node20',
    decorator: { legacy: true, emitDecoratorMetadata: true }
  },
  test: {
    globals: true,
    environment: 'node',
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html']
    }
  }
})
