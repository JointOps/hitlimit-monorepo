// @ts-check
/**
 * Colours code blocks that were written as plain text.
 *
 * Most code blocks on this site carry hand-written <span class="kw|str|num|fn|cm"> markup.
 * A block written without it used to render in one colour. At build time this integration
 * finds every <pre><code> block that has no markup inside and adds the same five classes
 * with a small tokenizer (JavaScript/TypeScript/JSON, or shell for command blocks), so a
 * new page never has to be highlighted by hand. Blocks that already have spans are left
 * exactly as written. The colours themselves live in src/layouts/DocsLayout.astro.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' }

function decode(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : m
    }
    return NAMED[e.toLowerCase()] ?? m
  })
}

const escape = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\{/g, '&#123;').replace(/\}/g, '&#125;')

const KEYWORDS = 'import|from|export|const|let|var|function|return|if|else|for|while|do|await|async|new|class|extends|implements|interface|type|throw|try|catch|finally|true|false|null|undefined|typeof|instanceof|in|of|default|switch|case|break|continue|this|void|as|readonly|static|public|private|protected|enum|declare|yield|delete'

const JS = new RegExp(
  '(\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/)' +                                   // 1 comment
  '|(`(?:\\\\.|[^`\\\\])*`|\'(?:\\\\.|[^\'\\\\\\n])*\'|"(?:\\\\.|[^"\\\\\\n])*")' + // 2 string
  '|\\b(\\d[\\d_]*(?:\\.\\d+)?)\\b' +                                          // 3 number
  '|\\b(' + KEYWORDS + ')\\b' +                                                // 4 keyword
  '|(@?[A-Za-z_$][\\w$]*)(?=\\s*\\()',                                         // 5 call
  'g',
)

// A command at the start of a line, comments, quoted strings and flags
const SHELL = /(^[ \t]*#[^\n]*|[ \t]#[^\n]*)|('[^'\n]*'|"[^"\n]*")|(?<=^|\n|&&[ \t]|\|[ \t]|\$[ \t])([ \t]*)([A-Za-z][\w.-]*)|((?<=\s)--?[A-Za-z][\w-]*)/gm

const SHELL_START = /^\s*(?:\$\s+)?(?:npm|pnpm|yarn|bun|bunx|npx|node|docker|curl|git|cd|brew|sudo|redis-cli|valkey-cli|wrk|autocannon|export|mkdir|cp|cat|echo|wrangler|psql|mysql|mongosh)\b/

const span = (cls, text) => `<span class="${cls}">${escape(text)}</span>`

function paint(text, re, classes) {
  let out = ''
  let last = 0
  for (const m of text.matchAll(re)) {
    const at = m.index ?? 0
    out += escape(text.slice(last, at))
    let done = false
    for (const [group, cls] of classes) {
      if (m[group] !== undefined) {
        // text of the match before the painted group (the indentation of a shell command)
        const lead = m[0].slice(0, m[0].length - m[group].length)
        out += escape(lead) + span(cls, m[group])
        done = true
        break
      }
    }
    if (!done) out += escape(m[0])
    last = at + m[0].length
  }
  return out + escape(text.slice(last))
}

/** The block's HTML with spans, or null when it should stay as it is. */
export function highlight(inner) {
  if (inner.includes('<')) return null // already marked up (spans, links)
  const text = decode(inner)
  if (!text.trim()) return null
  const firstLine = text.split('\n').find((l) => l.trim() && !l.trim().startsWith('#')) ?? ''
  if (SHELL_START.test(firstLine)) {
    return paint(text, SHELL, [[1, 'cm'], [2, 'str'], [4, 'fn'], [5, 'num']])
  }
  return paint(text, JS, [[1, 'cm'], [2, 'str'], [3, 'num'], [4, 'kw'], [5, 'fn']])
}

const BLOCK = /(<pre\b[^>]*>\s*<code\b[^>]*>)([\s\S]*?)(<\/code>\s*<\/pre>)/g

export function highlightHtml(html) {
  let count = 0
  const out = html.replace(BLOCK, (all, open, inner, close) => {
    const painted = highlight(inner)
    if (painted === null) return all
    count++
    return open + painted + close
  })
  return { html: out, count }
}

function walk(dir, files = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, files)
    else if (entry.name.endsWith('.html')) files.push(full)
  }
  return files
}

export default function highlightCode() {
  return {
    name: 'hitlimit-highlight-code',
    hooks: {
      'astro:build:done': ({ dir, logger }) => {
        let blocks = 0
        let pages = 0
        for (const file of walk(fileURLToPath(dir))) {
          const { html, count } = highlightHtml(fs.readFileSync(file, 'utf8'))
          if (!count) continue
          fs.writeFileSync(file, html)
          blocks += count
          pages++
        }
        logger.info(`coloured ${blocks} plain code blocks on ${pages} pages`)
      },
    },
  }
}
