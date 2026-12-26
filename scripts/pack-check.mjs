#!/usr/bin/env node
// Packaging check: packs the three published packages, installs only the tarballs into an
// empty project (no dev dependencies, no peers) and imports every `exports` entry in a child
// process of the chosen runtime.
//
//   node scripts/pack-check.mjs [--runtime node|bun]
//
// Per entry it prints `ok`, `needs <peer>` (the import failed because that optional peer is not
// installed) or `FAIL <message>`. Exit code 1 when any entry fails. The temp project lives under
// the OS temp dir and is removed afterwards. The Bun package is only checked with --runtime bun.
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const args = process.argv.slice(2)
const flag = args.indexOf('--runtime')
const runtime = flag === -1 ? 'node' : args[flag + 1]
if (runtime !== 'node' && runtime !== 'bun') {
  console.error('usage: node scripts/pack-check.mjs [--runtime node|bun]')
  process.exit(2)
}

const run = (cmd, cmdArgs, cwd) =>
  execFileSync(cmd, cmdArgs, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], shell: process.platform === 'win32' })

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))

// Child process body: import one specifier, report the outcome on one line of JSON.
const CHILD = `
const spec = process.argv[process.argv.length - 1]
try {
  await import(spec)
  console.log(JSON.stringify({ ok: true }))
} catch (error) {
  console.log(JSON.stringify({ ok: false, code: error && error.code, message: String((error && error.message) || error).split('\\n')[0] }))
}
`

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// A failure counts as "needs <peer>" only when it is a not-found error whose quoted specifier is the
// peer itself or a subpath of it (Node: "Cannot find package 'x' imported from ...", Bun: "Cannot find
// package 'x' from ..."). A missing file of our own (".../dist/hono.js") is never a missing peer, even
// when its name contains the peer's name.
const isMissingPeer = ({ code, message }, peer) => {
  if (code !== undefined && code !== 'ERR_MODULE_NOT_FOUND' && code !== 'MODULE_NOT_FOUND') return false
  return new RegExp(`Cannot find (?:module|package) '${escapeRegExp(peer)}(?:/[^']*)?'`).test(message)
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hitlimit-pack-check-'))
let failed = false
try {
  const tarballs = path.join(tmp, 'tarballs')
  const project = path.join(tmp, 'project')
  fs.mkdirSync(tarballs)
  fs.mkdirSync(project)

  const pack = (dir, tool) => {
    const before = new Set(fs.readdirSync(tarballs))
    if (tool === 'bun') run('bun', ['pm', 'pack', '--destination', tarballs], path.join(root, dir))
    else run('pnpm', ['pack', '--pack-destination', tarballs], path.join(root, dir))
    const created = fs.readdirSync(tarballs).filter((f) => !before.has(f))
    if (created.length !== 1) throw new Error(`expected one tarball from ${dir}, got ${created.join(', ') || 'none'}`)
    return path.join(tarballs, created[0])
  }

  const typesTgz = pack('packages/types', 'pnpm')
  const nodeTgz = pack('packages/hitlimit', 'pnpm')
  const bunTgz = pack('packages/hitlimit-bun', 'bun')

  // The Bun package references the types package by `file:../types`; the override points every
  // reference at the packed tarball (a direct dependency) so nothing comes from the registry.
  fs.writeFileSync(
    path.join(project, 'package.json'),
    JSON.stringify({
      name: 'pack-check-project',
      private: true,
      type: 'module',
      dependencies: {
        '@joint-ops/hitlimit-types': `file:${typesTgz}`,
        '@joint-ops/hitlimit': `file:${nodeTgz}`,
        '@joint-ops/hitlimit-bun': `file:${bunTgz}`,
      },
      overrides: { '@joint-ops/hitlimit-types': '$@joint-ops/hitlimit-types' },
    }),
  )
  run('npm', ['install', '--no-audit', '--no-fund', '--legacy-peer-deps', '--no-package-lock'], project)
  fs.writeFileSync(path.join(project, 'check.mjs'), CHILD)

  const packages = [{ dir: 'packages/hitlimit' }, { dir: 'packages/hitlimit-bun', bunOnly: true }, { dir: 'packages/types' }]
  for (const { dir, bunOnly } of packages) {
    const manifest = readJson(path.join(root, dir, 'package.json'))
    if (bunOnly && runtime !== 'bun') {
      console.log(`# ${manifest.name}: skipped (only checked with --runtime bun)`)
      continue
    }
    const peers = Object.keys(manifest.peerDependencies ?? {})
    for (const entry of Object.keys(manifest.exports)) {
      const specifier = entry === '.' ? manifest.name : `${manifest.name}/${entry.slice(2)}`
      const result = spawnSync(runtime, ['check.mjs', specifier], { cwd: project, encoding: 'utf8' })
      let outcome
      try {
        outcome = JSON.parse(result.stdout.trim().split('\n').pop())
      } catch {
        outcome = { ok: false, message: (result.stderr || result.stdout || `exit ${result.status}`).trim().split('\n')[0] }
      }
      let line
      if (outcome.ok) line = 'ok'
      else {
        const peer = peers.find((name) => isMissingPeer(outcome, name))
        if (peer) line = `needs ${peer}`
        else {
          line = `FAIL ${outcome.message}`
          failed = true
        }
      }
      console.log(`${specifier}: ${line}`)
    }
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}
process.exit(failed ? 1 : 0)
