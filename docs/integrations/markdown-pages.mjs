// @ts-check
/**
 * Writes a plain-Markdown copy of every docs page next to its HTML at build time.
 *
 *   /docs/adapters/express/  ->  /docs/adapters/express.md
 *   /docs/                   ->  /docs.md
 *
 * The Markdown is converted from the built HTML of the page's <article> (the same
 * content a visitor sees), so there is no second copy of the docs to keep in sync.
 * DocsLayout links each page to its Markdown copy with
 * <link rel="alternate" type="text/markdown"> and a visible "View as Markdown" link.
 *
 * After writing the files it checks that every site link in llms.txt and
 * llms-full.txt resolves to a built file, and warns about any that do not.
 *
 * The converter is deliberately small: it knows the markup this site produces
 * (headings, paragraphs, lists, tables, code blocks, tabs, runtime blocks), not
 * arbitrary HTML.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SITE = 'https://hitlimit.jointops.dev'

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr'])
const RAW = new Set(['script', 'style', 'textarea'])
const SKIP = new Set(['script', 'style', 'svg', 'button', 'noscript', 'template', 'input', 'select', 'textarea', 'form', 'iframe', 'canvas'])
const BLOCK = new Set([
  'p', 'div', 'section', 'article', 'header', 'footer', 'main', 'nav', 'aside', 'figure', 'figcaption',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'pre', 'table', 'blockquote', 'hr', 'details',
  'summary', 'dl', 'dt', 'dd',
])

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rarr: '→', larr: '←', mdash: '—', ndash: '–', hellip: '…', times: '×', middot: '·', copy: '©', le: '≤', ge: '≥', plusmn: '±', micro: 'µ' }

function decode(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : m
    }
    return NAMED[e.toLowerCase()] ?? m
  })
}

function parseAttrs(src) {
  const attrs = {}
  const re = /([^\s"'>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g
  let m
  while ((m = re.exec(src))) attrs[m[1].toLowerCase()] = decode(m[2] ?? m[3] ?? m[4] ?? '')
  return attrs
}

/** Minimal HTML parser: returns a root node with element/text children */
function parse(html) {
  const root = { type: 'el', tag: '#root', attrs: {}, children: [] }
  const stack = [root]
  const re = /<!--[\s\S]*?-->|<!doctype[^>]*>|<\/([a-zA-Z][\w-]*)\s*>|<([a-zA-Z][\w-]*)((?:\s+[^\s"'>\/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>/gi
  let last = 0
  let m
  while ((m = re.exec(html))) {
    if (m.index > last) stack[stack.length - 1].children.push({ type: 'text', text: html.slice(last, m.index) })
    last = re.lastIndex
    if (m[1]) {
      const tag = m[1].toLowerCase()
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tag === tag) { stack.length = i; break }
      }
    } else if (m[2]) {
      const tag = m[2].toLowerCase()
      const node = { type: 'el', tag, attrs: parseAttrs(m[3] || ''), children: [] }
      stack[stack.length - 1].children.push(node)
      if (RAW.has(tag)) {
        const end = html.toLowerCase().indexOf(`</${tag}`, last)
        const stop = end === -1 ? html.length : end
        node.children.push({ type: 'text', text: html.slice(last, stop) })
        const close = html.indexOf('>', stop)
        re.lastIndex = last = close === -1 ? html.length : close + 1
      } else if (!VOID.has(tag) && !m[4]) {
        stack.push(node)
      }
    }
  }
  if (last < html.length) stack[stack.length - 1].children.push({ type: 'text', text: html.slice(last) })
  return root
}

const cls = (n) => ` ${n.attrs?.class ?? ''} `
const hasClass = (n, c) => cls(n).includes(` ${c} `)

function isSkipped(n) {
  if (n.type !== 'el') return false
  if (SKIP.has(n.tag)) return true
  if (n.attrs['aria-hidden'] === 'true') return true
  if ('data-md-skip' in n.attrs) return true
  // Per-runtime filename labels and tab buttons are repeated elsewhere
  if ('data-runtime-filename' in n.attrs) return true
  if (hasClass(n, 'tabs-header') || hasClass(n, 'runtime-tabs-header') || hasClass(n, 'copy')) return true
  return false
}

function textContent(n) {
  if (n.type === 'text') return decode(n.text)
  if (isSkipped(n)) return ''
  if (n.tag === 'br') return '\n'
  return n.children.map(textContent).join('')
}

function containsBlock(n) {
  return n.type === 'el' && n.children.some((c) => c.type === 'el' && !isSkipped(c) && (BLOCK.has(c.tag) || containsBlock(c)))
}

function absolute(href) {
  if (!href) return href
  if (href.startsWith('/') && !href.startsWith('//')) return SITE + href
  return href
}

const RUNTIME_NAMES = { node: 'Node.js', bun: 'Bun' }

/** The runtime a block, list item or table row is limited to, if any */
const runtimeOf = (n) => RUNTIME_NAMES[n.attrs?.['data-runtime-content'] || n.attrs?.['data-runtime-panel']]

/** "(Node.js: a)(Bun: b)" reads better as "(Node.js: a) (Bun: b)" */
const spaceRuntimeVariants = (s) => s.replace(/\)\((Node\.js|Bun): /g, ') ($1: ')

function inline(n) {
  if (n.type === 'text') return decode(n.text)
  if (isSkipped(n)) return ''
  // Words shown for one runtime only: keep both versions, each labelled
  const only = RUNTIME_NAMES[n.attrs['data-runtime-inline']]
  if (only) {
    const t = inline({ ...n, attrs: { ...n.attrs, 'data-runtime-inline': undefined } })
    const core = t.trim()
    if (!core) return ''
    return `${/^\s/.test(t) ? ' ' : ''}(${only}: ${core})${/\s$/.test(t) ? ' ' : ''}`
  }
  const inner = () => n.children.map(inline).join('')
  switch (n.tag) {
    case 'br': return '  \n'
    case 'strong': case 'b': { const t = inner().trim(); return t ? `**${t}**` : '' }
    case 'em': case 'i': { const t = inner().trim(); return t ? `*${t}*` : '' }
    case 'code': {
      const t = textContent(n).replace(/\s+/g, ' ')
      if (!t) return ''
      const fence = t.includes('`') ? '``' : '`'
      return `${fence}${t}${fence}`
    }
    case 'a': {
      const t = inner().replace(/\s+/g, ' ').trim()
      const href = n.attrs.href
      if (!href || href.startsWith('#') || !t) return t
      return `[${t}](${absolute(href)})`
    }
    case 'img': return n.attrs.alt ? `![${n.attrs.alt}](${absolute(n.attrs.src)})` : ''
    case 'sub': case 'sup': case 'small': case 'span': case 'abbr': case 'kbd': case 'mark': case 'time': case 'label':
    default: return inner()
  }
}

function codeText(n) {
  if (n.type === 'text') return decode(n.text)
  if (isSkipped(n)) return ''
  if (n.tag === 'br') return '\n'
  const t = n.children.map(codeText).join('')
  return hasClass(n, 'ec-line') ? t + '\n' : t
}

function fence(code, lang = '', title = '') {
  const body = code.replace(/^\n+/, '').replace(/\s+$/, '')
  const ticks = body.includes('```') ? '````' : '```'
  const info = [lang, title && `title="${title}"`].filter(Boolean).join(' ')
  return `${ticks}${info}\n${body}\n${ticks}`
}

function langOf(pre, title) {
  const d = pre.attrs['data-language']
  if (d) return d
  const code = pre.children.find((c) => c.type === 'el' && c.tag === 'code')
  const m = /language-([\w+-]+)/.exec(cls(pre) + cls(code ?? {}))
  if (m) return m[1]
  const ext = /\.(ts|tsx|js|mjs|cjs|json|sh|bash|sql|yaml|yml|toml|lua)$/.exec(title || '')
  if (ext) return { tsx: 'tsx', mjs: 'js', cjs: 'js', yml: 'yaml' }[ext[1]] ?? ext[1]
  return ''
}

function find(n, pred) {
  if (n.type !== 'el') return undefined
  for (const c of n.children) {
    if (c.type !== 'el') continue
    if (pred(c)) return c
    const r = find(c, pred)
    if (r) return r
  }
  return undefined
}

function findAll(n, pred, out = []) {
  if (n.type !== 'el') return out
  for (const c of n.children) {
    if (c.type !== 'el') continue
    if (pred(c)) out.push(c)
    else findAll(c, pred, out)
  }
  return out
}

/** Render a list of sibling nodes into Markdown blocks */
function blocks(children) {
  const out = []
  let buf = ''
  const flush = () => {
    const t = spaceRuntimeVariants(buf).replace(/[ \t\r\n]+/g, ' ').replace(/ ?  \n ?/g, '  \n').trim()
    if (t) out.push(t)
    buf = ''
  }
  for (const c of children) {
    if (c.type === 'text') { buf += decode(c.text); continue }
    if (isSkipped(c)) continue
    if (BLOCK.has(c.tag) || containsBlock(c)) {
      flush()
      out.push(...block(c))
    } else {
      buf += inline(c)
    }
  }
  flush()
  return out.filter((b) => b.trim())
}

function inlineLine(n) {
  return spaceRuntimeVariants(n.children.map(inline).join('')).replace(/[ \t\r\n]+/g, ' ').trim()
}

function listBlocks(n, ordered) {
  const items = n.children.filter((c) => c.type === 'el' && c.tag === 'li')
  return [items.map((li, i) => {
    const marker = ordered ? `${i + 1}. ` : '- '
    const pad = ' '.repeat(marker.length)
    const parts = blocks(li.children)
    if (!parts.length) return marker.trim()
    if (runtimeOf(li)) parts[0] = `**${runtimeOf(li)}:** ${parts[0]}`
    return parts
      .map((p, j) => p.split('\n').map((line, k) => (j === 0 && k === 0 ? marker : line ? pad : '') + line).join('\n'))
      .join('\n\n')
  }).join('\n')]
}

function tableBlock(n) {
  const rows = findAll(n, (c) => c.tag === 'tr')
  if (!rows.length) return []
  const cell = (c) => inlineLine(c).replace(/\|/g, '\\|') || ' '
  const grid = rows.map((r) => {
    const cells = r.children.filter((c) => c.type === 'el' && (c.tag === 'td' || c.tag === 'th')).map(cell)
    if (runtimeOf(r) && cells.length) cells[0] = `${runtimeOf(r)}: ${cells[0]}`
    return cells
  })
  const width = Math.max(...grid.map((r) => r.length))
  const norm = grid.map((r) => [...r, ...Array(width - r.length).fill(' ')])
  const [head, ...body] = norm
  return [[`| ${head.join(' | ')} |`, `|${' --- |'.repeat(width)}`, ...body.map((r) => `| ${r.join(' | ')} |`)].join('\n')]
}

function tabsBlock(n) {
  const raw = (x) => (x.type === 'text' ? decode(x.text) : x.tag === 'svg' ? '' : x.children.map(raw).join(''))
  const labels = findAll(n, (c) => c.tag === 'button').map((b) => raw(b).replace(/\s+/g, ' ').trim())
  const panels = findAll(n, (c) => 'data-tab-panel' in c.attrs)
  const out = []
  panels.forEach((p, i) => {
    const inner = blocks(p.children)
    if (!inner.length) return
    if (labels[i]) out.push(`**${labels[i]}**`)
    out.push(...inner)
  })
  return out
}

function codeBlock(n) {
  // <div class="code-block"><div class="code-header"><span>file.ts</span></div><pre>…</pre></div>
  const pre = find(n, (c) => c.tag === 'pre')
  if (!pre) return blocks(n.children)
  const header = find(n, (c) => hasClass(c, 'code-header') || c.tag === 'figcaption')
  const title = header ? textContent(header).replace(/\s+/g, ' ').trim() : ''
  return [fence(codeText(pre), langOf(pre, title), title)]
}

function block(n) {
  const tag = n.tag
  if (/^h[1-6]$/.test(tag)) {
    const t = inlineLine(n)
    return t ? [`${'#'.repeat(Number(tag[1]))} ${t}`] : []
  }
  const runtime = runtimeOf(n)
  if (runtime) {
    // Render the element itself (it may be a table, a code block or a paragraph), under its label
    const inner = block({ ...n, attrs: { ...n.attrs, 'data-runtime-content': undefined, 'data-runtime-panel': undefined } })
    if (!inner.length) return []
    return [`**${runtime}:**`, ...inner]
  }
  if (hasClass(n, 'tabs-container')) return tabsBlock(n)
  if (hasClass(n, 'code-block') || hasClass(n, 'expressive-code')) return codeBlock(n)
  switch (tag) {
    case 'p': { const t = blocks(n.children); return t.length ? t : [] }
    case 'pre': return [fence(codeText(n), langOf(n, ''))]
    case 'ul': return listBlocks(n, false)
    case 'ol': return listBlocks(n, true)
    case 'table': return tableBlock(n)
    case 'hr': return ['---']
    case 'blockquote': return [blocks(n.children).join('\n\n').split('\n').map((l) => `> ${l}`.trimEnd()).join('\n')]
    case 'summary': case 'dt': { const t = inlineLine(n); return t ? [`**${t}**`] : [] }
    case 'a': {
      const href = n.attrs.href
      const inner = blocks(n.children)
      if (!href || href.startsWith('#')) return inner
      const heading = find(n, (c) => /^h[1-6]$/.test(c.tag))
      const label = heading ? textContent(heading).replace(/\s+/g, ' ').trim() : 'Link'
      return [...inner, `[${label}](${absolute(href)})`]
    }
    default: return blocks(n.children)
  }
}

export function htmlToMarkdown(html) {
  return blocks(parse(html).children).join('\n\n').replace(/\n{3,}/g, '\n\n').trim() + '\n'
}

function extract(html, re) {
  const m = re.exec(html)
  return m ? decode(m[1]).trim() : ''
}

/** "docs/adapters/express/" -> "docs/adapters/express.md", "docs/" -> "docs.md" */
export function markdownFileFor(pathname) {
  const clean = pathname.replace(/^\/+|\/+$/g, '')
  return `${clean}.md`
}

function pageToMarkdown(html) {
  const start = html.indexOf('<article')
  if (start === -1) return null
  const end = html.lastIndexOf('</article>')
  const article = html.slice(html.indexOf('>', start) + 1, end === -1 ? undefined : end)
  const title = extract(html, /<title>([\s\S]*?)<\/title>/i)
  const description = extract(html, /<meta name="description" content="([^"]*)"/i)
  const canonical = extract(html, /<link rel="canonical" href="([^"]*)"/i)
  const body = htmlToMarkdown(article)
  const head = [
    '---',
    `title: ${JSON.stringify(title)}`,
    description && `description: ${JSON.stringify(description)}`,
    canonical && `url: ${canonical}`,
    '---',
    '',
  ].filter((l) => l !== '').join('\n')
  return `${head}\n\n${body}`
}

function checkLlmsLinks(distDir, logger) {
  for (const file of ['llms.txt', 'llms-full.txt']) {
    const p = path.join(distDir, file)
    if (!fs.existsSync(p)) continue
    const text = fs.readFileSync(p, 'utf8')
    const urls = new Set(text.match(/https:\/\/hitlimit\.jointops\.dev\/[^\s)>\]"'`]*/g) ?? [])
    for (const raw of urls) {
      const url = raw.replace(/[.,;:]+$/, '')
      const rel = decodeURIComponent(url.slice(SITE.length).split('#')[0].split('?')[0])
      const target = path.join(distDir, rel)
      const ok =
        (fs.existsSync(target) && fs.statSync(target).isFile()) ||
        fs.existsSync(path.join(target, 'index.html'))
      if (!ok) logger.warn(`${file}: link does not resolve to a built file: ${url}`)
    }
  }
}

/** @returns {import('astro').AstroIntegration} */
export default function markdownPages() {
  return {
    name: 'hitlimit-markdown-pages',
    hooks: {
      'astro:build:done': ({ dir, pages, logger }) => {
        const distDir = fileURLToPath(dir)
        let written = 0
        for (const { pathname } of pages) {
          if (!/^docs(\/|$)/.test(pathname)) continue
          const htmlFile = path.join(distDir, pathname, 'index.html')
          if (!fs.existsSync(htmlFile)) continue
          const md = pageToMarkdown(fs.readFileSync(htmlFile, 'utf8'))
          if (!md) continue
          fs.writeFileSync(path.join(distDir, markdownFileFor(pathname)), md)
          written++
        }
        logger.info(`wrote ${written} Markdown pages`)
        checkLlmsLinks(distDir, logger)
      },
    },
  }
}
