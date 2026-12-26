#!/usr/bin/env node
// Public API snapshot: records the exported surface of every entry point of each
// published package, and fails CI when an export is removed or its signature changes.
//
//   node scripts/api-snapshot.mjs --check    compare dist/ against api/*.api.json
//   node scripts/api-snapshot.mjs --update   rewrite api/*.api.json from dist/
//
// Needs the packages built first (their `types` files live in dist/).
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const PACKAGES = [
  { dir: 'packages/hitlimit', file: 'api/hitlimit.api.json' },
  { dir: 'packages/hitlimit-bun', file: 'api/hitlimit-bun.api.json' },
  { dir: 'packages/types', file: 'api/hitlimit-types.api.json' },
]

/**
 * Compares two snapshots (`Record<entryPoint, Record<exportName, signatureText>>`).
 * Keys are `entryPoint#exportName`, sorted.
 */
export function diffApi(before, after) {
  const flatten = (snap) => {
    const flat = new Map()
    for (const [entry, exports] of Object.entries(snap)) {
      for (const [name, signature] of Object.entries(exports)) flat.set(`${entry}#${name}`, signature)
    }
    return flat
  }
  const a = flatten(before)
  const b = flatten(after)
  const removed = []
  const changed = []
  const added = []
  for (const [key, signature] of a) {
    if (!b.has(key)) removed.push(key)
    else if (b.get(key) !== signature) changed.push(key)
  }
  for (const key of b.keys()) if (!a.has(key)) added.push(key)
  return { removed: removed.sort(), changed: changed.sort(), added: added.sort() }
}

/** Keys (`entryPoint#exportName`, sorted) whose signature text is empty: the export could not be resolved. */
export function emptySignatures(snapshot) {
  const keys = []
  for (const [entry, exports] of Object.entries(snapshot)) {
    for (const [name, signature] of Object.entries(exports)) if (signature === '') keys.push(`${entry}#${name}`)
  }
  return keys.sort()
}

const sortKeys = (obj) => Object.fromEntries(Object.keys(obj).sort().map((k) => [k, obj[k]]))

function typesFileOf(target) {
  if (typeof target === 'string') return target.endsWith('.d.ts') ? target : undefined
  if (target && typeof target === 'object') {
    if (typeof target.types === 'string') return target.types
    for (const value of Object.values(target)) {
      const found = typesFileOf(value)
      if (found) return found
    }
  }
  return undefined
}

async function snapshotPackage(ts, pkgDir) {
  const abs = path.join(root, pkgDir)
  const pkg = JSON.parse(fs.readFileSync(path.join(abs, 'package.json'), 'utf8'))
  const entries = {}
  for (const [entry, target] of Object.entries(pkg.exports ?? {})) {
    const typesPath = typesFileOf(target)
    if (!typesPath) continue
    entries[entry] = path.resolve(abs, typesPath)
    if (!fs.existsSync(entries[entry])) {
      throw new Error(`${pkgDir}: ${entry} points at ${typesPath}, which does not exist. Build the package first.`)
    }
  }

  const program = ts.createProgram(Object.values(entries), {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    skipLibCheck: true,
    noEmit: true,
    types: [],
  })
  const checker = program.getTypeChecker()
  const printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed })
  // Absolute paths can leak into `import("...")` type text; keep the snapshot machine independent.
  const normalise = (text) => text.split(root + path.sep).join('<root>/').split(root).join('<root>').replace(/\s+/g, ' ').trim()

  const declarationKinds = new Set([
    ts.SyntaxKind.InterfaceDeclaration,
    ts.SyntaxKind.TypeAliasDeclaration,
    ts.SyntaxKind.ClassDeclaration,
    ts.SyntaxKind.EnumDeclaration,
  ])

  const result = {}
  for (const [entry, file] of Object.entries(entries)) {
    const source = program.getSourceFile(file)
    const moduleSymbol = source && checker.getSymbolAtLocation(source)
    const exports = {}
    if (moduleSymbol) {
      for (let symbol of checker.getExportsOfModule(moduleSymbol)) {
        const name = symbol.getName()
        if (symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol)
        const decls = symbol.declarations ?? []
        const declText = decls
          .filter((d) => declarationKinds.has(d.kind))
          .map((d) => printer.printNode(ts.EmitHint.Unspecified, d, d.getSourceFile()))
        const parts = declText.length > 0 ? declText : []
        // Functions, classes' constructors and variables: print the declared type.
        if (decls.some((d) => !declarationKinds.has(d.kind))) {
          const type = checker.getTypeOfSymbolAtLocation(symbol, decls.find((d) => !declarationKinds.has(d.kind)))
          parts.push(checker.typeToString(type, undefined, ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.WriteArrowStyleSignature))
        }
        exports[name] = normalise(parts.join('; '))
      }
    }
    result[entry] = sortKeys(exports)
  }
  return sortKeys(result)
}

async function main() {
  const mode = process.argv[2]
  if (mode !== '--check' && mode !== '--update') {
    console.error('usage: node scripts/api-snapshot.mjs --check | --update')
    process.exit(2)
  }
  const ts = (await import('typescript')).default
  let failed = false
  let apiChanged = false
  for (const { dir, file } of PACKAGES) {
    const current = await snapshotPackage(ts, dir)
    const target = path.join(root, file)
    const unresolved = emptySignatures(current)
    if (unresolved.length > 0) {
      for (const key of unresolved) {
        console.error(`${dir}: ${key} has no signature (an alias that does not resolve; is a type-only dependency missing?)`)
      }
      failed = true
      continue
    }
    if (mode === '--update') {
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, JSON.stringify(current, null, 2) + '\n')
      const count = Object.values(current).reduce((n, e) => n + Object.keys(e).length, 0)
      console.log(`wrote ${file} (${Object.keys(current).length} entry points, ${count} exports)`)
      continue
    }
    if (!fs.existsSync(target)) {
      console.error(`${file} is missing. Run: node scripts/api-snapshot.mjs --update`)
      failed = true
      continue
    }
    const { removed, changed, added } = diffApi(JSON.parse(fs.readFileSync(target, 'utf8')), current)
    for (const key of removed) console.error(`${dir}: removed ${key}`)
    for (const key of changed) console.error(`${dir}: changed ${key}`)
    for (const key of added) console.log(`${dir}: added ${key}`)
    if (removed.length > 0 || changed.length > 0) failed = apiChanged = true
  }
  if (failed) {
    if (apiChanged) console.error('Public API changed. If this is intentional, run: node scripts/api-snapshot.mjs --update')
    process.exit(1)
  }
  if (mode === '--check') console.log('Public API matches the snapshot.')
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main()
}
