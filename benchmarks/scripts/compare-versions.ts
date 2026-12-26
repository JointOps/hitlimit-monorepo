/**
 * Sums up a scripts/compare-versions.sh run as a Markdown table (also written to the job
 * summary on GitHub Actions).
 *
 * A difference counts only when it is above 5% and the two versions' turns do not overlap:
 * every turn of one was faster than every turn of the other. Anything else is a tie.
 *
 * Usage: npx tsx scripts/compare-versions.ts results/compare/<store> <old version> <new version>
 */
import fs from 'node:fs'
import path from 'node:path'

const [dir, oldVersion, newVersion] = process.argv.slice(2)
const samples = new Map<string, { old: number[]; new: number[] }>()

for (const turn of fs.readdirSync(dir).sort()) {
  const side = turn.startsWith('old-') ? 'old' : turn.startsWith('new-') ? 'new' : null
  if (side === null) continue
  for (const file of fs.readdirSync(path.join(dir, turn)).sort()) {
    const { scenarios } = JSON.parse(fs.readFileSync(path.join(dir, turn, file), 'utf-8'))
    for (const [scenario, r] of Object.entries<any>(scenarios)) {
      const measures: Array<[string, number]> = [['one at a time', r.opsPerSec]]
      for (const [level, c] of Object.entries<any>(r.concurrent ?? {})) measures.push([`${level} in flight`, c.opsPerSec])
      for (const [mode, ops] of measures) {
        const key = `${file.replace('.json', '')} | ${scenario} | ${mode}`
        if (!samples.has(key)) samples.set(key, { old: [], new: [] })
        samples.get(key)![side].push(ops)
      }
    }
  }
}

const median = (v: number[]) => {
  const s = [...v].sort((a, b) => a - b)
  const mid = s.length >> 1
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

const counts = { faster: 0, slower: 0, tie: 0 }
const rows = [...samples].map(([key, s]) => {
  if (s.old.length !== s.new.length) throw new Error(`${key}: ${s.old.length} old and ${s.new.length} new results`)
  const change = (median(s.new) / median(s.old) - 1) * 100
  const apart = Math.min(...s.new) > Math.max(...s.old) || Math.max(...s.new) < Math.min(...s.old)
  const verdict = !apart || Math.abs(change) <= 5 ? 'tie' : change > 0 ? 'faster' : 'slower'
  counts[verdict]++
  return { key, change, verdict, line: `| ${key} | ${Math.round(median(s.old)).toLocaleString('en-US')} | ${Math.round(median(s.new)).toLocaleString('en-US')} | ${change > 0 ? '+' : ''}${change.toFixed(1)}% | ${verdict} |` }
}).sort((a, b) => a.change - b.change)

if (rows.length === 0) throw new Error(`no results in ${dir}`)
const text = [
  `## ${path.basename(dir)}: ${newVersion} against ${oldVersion}, same machine`, '',
  `${counts.faster} faster, ${counts.slower} slower, ${counts.tie} ties. Requests per second, median of the turns.`, '',
  `| Benchmark | Scenario | Mode | ${oldVersion} | ${newVersion} | Change | |`, '|---|---|---|---:|---:|---:|---|',
  ...rows.map(r => r.line), ''
].join('\n')
console.log(text)
fs.writeFileSync(path.join(dir, 'summary.md'), text)
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text)
