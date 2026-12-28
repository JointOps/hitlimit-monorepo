import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export type PrismaClients = Record<'postgres' | 'mysql' | 'sqlite', new (options: any) => any>

const here = dirname(fileURLToPath(import.meta.url))

/** Prisma 7 runs on Node 20.19+, 22.12+ and 24+ (the same rule as generate.mjs). */
function supported(nodeVersion: string): boolean {
  const [major, minor] = nodeVersion.split('.').map(Number)
  const floor: Record<number, number> = { 20: 19, 22: 12 }
  return major >= 24 || (major in floor && minor >= floor[major])
}

/**
 * The generated client classes, or why they cannot be used (Node below Prisma's floor,
 * generation failed). Generates them with `node generate.mjs` when they are missing.
 */
export async function loadPrismaClients(nodeVersion: string = process.versions.node): Promise<{ clients: PrismaClients } | { reason: string }> {
  if (!supported(nodeVersion)) {
    return { reason: `Prisma 7 needs Node 20.19+, 22.12+ or 24+, this is ${nodeVersion}` }
  }
  if (['postgres', 'mysql', 'sqlite'].some(d => !existsSync(join(here, 'generated', d, 'client.ts')))) {
    const result = spawnSync('node', [join(here, 'generate.mjs')], { encoding: 'utf8' })
    if (result.status !== 0) {
      // The first line names the schema that failed; `node generate.mjs` prints the rest.
      const why = result.error ? String(result.error) : `${result.stderr ?? ''}`.trim().split('\n')[0]
      return { reason: `the Prisma test clients could not be generated (${why} run test/fixtures/prisma/generate.mjs with Node to see why)` }
    }
    if (!existsSync(join(here, 'generated', 'postgres', 'client.ts'))) {
      return { reason: `the Prisma test clients were not generated: ${`${result.stdout ?? ''}`.trim()}` }
    }
  }
  try {
    const [postgres, mysql, sqlite] = await Promise.all([
      import('./generated/postgres/client.ts' as string),
      import('./generated/mysql/client.ts' as string),
      import('./generated/sqlite/client.ts' as string)
    ])
    return { clients: { postgres: postgres.PrismaClient, mysql: mysql.PrismaClient, sqlite: sqlite.PrismaClient } }
  } catch (err) {
    return { reason: `the generated Prisma clients could not be loaded: ${(err as Error).message}` }
  }
}
