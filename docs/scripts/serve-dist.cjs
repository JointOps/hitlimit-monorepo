// Shared by the docs checks: serve a built docs directory on a free port, the way
// the real host does (a directory URL answers with its index.html), and read the
// page paths from the sitemap in that directory.
const http = require('http')
const fs = require('fs')
const path = require('path')

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.xml': 'application/xml',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8', '.png': 'image/png',
  '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json', '.woff2': 'font/woff2', '.woff': 'font/woff',
}

function resolveDist(arg) {
  if (!arg) { console.error('usage: node <script> <dist-directory>'); process.exit(2) }
  const dist = path.resolve(arg)
  if (!fs.existsSync(path.join(dist, 'index.html'))) { console.error(`${dist} is not a built docs directory (no index.html). Run pnpm docs:build first.`); process.exit(2) }
  return dist
}

function startServer(dist) {
  const send = (res, code, file) => {
    res.writeHead(code, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' })
    const rs = fs.createReadStream(file)
    rs.on('error', () => res.destroy())
    rs.pipe(res)
  }
  const isFile = (f) => { try { return fs.statSync(f).isFile() } catch { return false } }
  const server = http.createServer((req, res) => {
    let p
    try { p = decodeURIComponent(new URL(req.url, 'http://x').pathname) } catch { res.writeHead(400).end(); return }
    const file = path.join(dist, p)
    if (file !== dist && !file.startsWith(dist + path.sep)) { res.writeHead(403).end(); return }
    for (const c of [file, path.join(file, 'index.html'), file + '.html']) {
      if (isFile(c)) return send(res, 200, c)
    }
    const nf = path.join(dist, '404.html')
    if (isFile(nf)) return send(res, 404, nf)
    res.writeHead(404).end()
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` })))
}

function sitemapPaths(dist) {
  const urls = []
  for (const f of fs.readdirSync(dist).filter((f) => /^sitemap-\d+\.xml$/.test(f))) {
    for (const m of fs.readFileSync(path.join(dist, f), 'utf8').matchAll(/<loc>([^<]+)<\/loc>/g)) urls.push(new URL(m[1]).pathname)
  }
  if (!urls.length) { console.error(`No sitemap-N.xml with page URLs found in ${dist}; the docs build is incomplete.`); process.exit(1) }
  return urls
}

// Chromium comes from the Playwright install; PLAYWRIGHT_CHROMIUM_PATH overrides it when set.
function launchOptions() {
  return process.env.PLAYWRIGHT_CHROMIUM_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH } : {}
}

module.exports = { resolveDist, startServer, sitemapPaths, launchOptions }
