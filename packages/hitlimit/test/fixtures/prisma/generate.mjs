// Generates the Prisma clients the prismaStore tests use, one per provider, into
// ./generated/<dialect> (git-ignored). Run with Node: `node generate.mjs`.
//
// Prisma 7 runs on Node 20.19+, 22.12+ and 24+. On any other Node this prints why nothing
// was generated and exits 0 (the tests skip themselves there); a failed generation exits 1.
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const [major, minor] = process.versions.node.split('.').map(Number)
const floor = { 20: 19, 22: 12 }
const supported = major >= 24 || (major in floor && minor >= floor[major])
if (!supported) {
  console.log(`Prisma test clients not generated: Prisma 7 needs Node 20.19+, 22.12+ or 24+, this is ${process.versions.node}`)
  process.exit(0)
}

const cli = join(dirname(createRequire(import.meta.url).resolve('prisma/package.json')), 'build', 'index.js')
for (const dialect of ['postgres', 'mysql', 'sqlite']) {
  const result = spawnSync(process.execPath, [cli, 'generate', '--schema', join(here, dialect, 'schema.prisma')], { cwd: here, encoding: 'utf8' })
  if (result.status !== 0) {
    console.error(`prisma generate failed for ${dialect}:\n${result.stdout ?? ''}${result.stderr ?? ''}${result.error ? String(result.error) : ''}`)
    process.exit(1)
  }
  console.log(`generated the ${dialect} client`)
}
