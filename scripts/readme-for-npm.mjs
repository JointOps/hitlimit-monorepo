#!/usr/bin/env node
// Rewrites a package README for npm, just before `npm publish`.
//
// In the repository the package READMEs load the logo and charts by relative path
// (../../assets/...), so GitHub shows the files of the branch being viewed. npm cannot
// resolve those, so the published copy points at the release tag instead: the images
// on a version's npm page stay the ones that version shipped with.
//
// Usage: node scripts/readme-for-npm.mjs <package dir> <version>
// Exits non-zero when nothing was rewritten or a relative asset path is left.
import fs from 'node:fs'
import path from 'node:path'

const [dir, version] = process.argv.slice(2)
if (!dir || !/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(version ?? '')) {
  console.error('Usage: node scripts/readme-for-npm.mjs <package dir> <version, e.g. 2.0.0>')
  process.exit(1)
}

const file = path.join(dir, 'README.md')
const base = `https://raw.githubusercontent.com/JointOps/hitlimit-monorepo/v${version}/assets/`
const before = fs.readFileSync(file, 'utf-8')
const count = before.split('../../assets/').length - 1
const after = before.replaceAll('../../assets/', base)

if (count === 0) {
  console.error(`${file}: no ../../assets/ path found. Was it already rewritten?`)
  process.exit(1)
}
if (/(src|srcset)="\.{1,2}\//.test(after)) {
  console.error(`${file}: a relative image path is left after rewriting; npm would show it broken.`)
  process.exit(1)
}
fs.writeFileSync(file, after, 'utf-8')
console.log(`${file}: ${count} image path(s) now point at the v${version} tag`)
