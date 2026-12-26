// Runtime-mode check for the built docs. Usage: node check-runtime.cjs <dist-directory> [urlFilterRegex]
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { resolveDist, startServer, sitemapPaths, launchOptions } = require('./serve-dist.cjs');

const DIST = resolveDist(process.argv[2]);
const FILTER = process.argv[3] ? new RegExp(process.argv[3]) : null;
let BASE;
const KEY = 'hitlimit-runtime';

// classification straight from the config file
const navSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'config', 'navigation.ts'), 'utf8');
const tbl = navSrc.slice(navSrc.indexOf('export const pageRuntimes'), navSrc.indexOf('const nodeToBunPages'));
const pageRuntimes = {};
for (const m of tbl.matchAll(/'(\/docs[^']*)':\s*'(node|bun|shared)'/g)) pageRuntimes[m[1]] = m[2];
const norm = (p) => p.replace(/[#?].*$/, '').replace(/\/+$/, '') || '/';

const urls = sitemapPaths(DIST);

const HARD = {
  node: [/hitlimit-bun/i, /bun add/i, /Bun\.serve/, /Elysia/i, /bun:sqlite/i, /bunx?\s+(run|install|test)\b/i],
  bun: [/(?<!p)npm install/i, /(?<!p)npm i\b/i, /express/i, /fastify/i, /nestjs/i, /\bkoa\b/i, /better-sqlite3/i, /@joint-ops\/hitlimit(?!-bun|-types)/],
};
const SOFT = { node: [/\bBun\b/i], bun: [/Node\.js/i, /\bnpm\b/i, /\bpnpm\b/i, /\byarn\b/i, /\bnode\b/] };

function collect() {
  // runs in the page
  const out = { texts: [], links: [] };
  const skip = (el) => el.closest('script,style,noscript,template,[data-runtime-switch],[data-runtime-notice]');
  const vis = (el) => el.checkVisibility({ checkVisibilityCSS: true });
  const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let n;
  while ((n = w.nextNode())) {
    const el = n.parentElement;
    if (!el || !n.nodeValue.trim() || skip(el) || !vis(el)) continue;
    const zone = el.closest('.sidebar-wrapper') ? 'sidebar' : el.closest('.docs-pagination') ? 'pagination' : el.closest('article') ? 'article' : el.closest('#search-modal') ? 'search' : el.closest('header') ? 'topnav' : 'other';
    // join the text of the nearest block so markers split across highlight spans are found
    const block = el.closest('pre,p,li,td,th,h1,h2,h3,h4,summary,a,button,span.link-text,div') || el;
    out.texts.push({ zone, text: n.nodeValue, block: block.__seen ? null : (block.__seen = true, block.tagName === 'DIV' && block.children.length > 3 ? n.nodeValue : [...(function* walk(b) { const tw = document.createTreeWalker(b, NodeFilter.SHOW_TEXT); let x; while ((x = tw.nextNode())) { if (x.parentElement && vis(x.parentElement) && !skip(x.parentElement)) yield x.nodeValue; } })(block)].join('')) });
  }
  for (const a of document.querySelectorAll('a[href]')) {
    if (skip(a) || !vis(a)) continue;
    const zone = a.closest('.sidebar-wrapper') ? 'sidebar' : a.closest('.docs-pagination') ? 'pagination' : a.closest('article') ? 'article' : a.closest('#search-modal') ? 'search' : a.closest('header') ? 'topnav' : 'other';
    out.links.push({ zone, href: a.getAttribute('href'), text: a.textContent.trim().replace(/\s+/g, ' ').slice(0, 60) });
  }
  return out;
}

(async () => {
  const { server, base } = await startServer(DIST);
  let browser;
  try {
  BASE = base;
  browser = await chromium.launch(launchOptions());
  const report = { known: new Map(), hard: new Map(), soft: new Map(), links: new Map(), overflow: [], mode: [], functional: [] };
  const add = (map, key, where) => { if (!map.has(key)) map.set(key, new Set()); map.get(key).add(where); };
  let loads = 0;

  for (const width of [1440, 390]) {
    for (const mode of ['node', 'bun']) {
      const ctx = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1 });
      const page = await ctx.newPage();
      await page.goto(BASE + '/favicon.svg');
      for (const url of urls) {
        if (FILTER && !FILTER.test(url)) continue;
        const isDocs = url.startsWith('/docs');
        await page.evaluate(([k, v]) => localStorage.setItem(k, v), [KEY, mode]);
        const resp = await page.goto(BASE + url, { waitUntil: 'load' });
        loads++;
        if (!resp || resp.status() >= 400) { report.mode.push(`${url} [${mode} ${width}]: HTTP ${resp ? resp.status() : 'no response'} (listed in the sitemap but not served)`); continue; }
        const where = `${width}`;
        const st = await page.evaluate((k) => ({ rt: document.documentElement.dataset.runtime, pr: document.documentElement.dataset.pageRuntime, ls: localStorage.getItem(k), sw: document.documentElement.scrollWidth, iw: window.innerWidth, notice: !!document.querySelector('[data-runtime-notice]')?.checkVisibility() }), KEY);
        if (st.sw > st.iw + 1) report.overflow.push(`${url} [${mode} ${width}] scrollWidth ${st.sw} > ${st.iw}`);
        if (!isDocs) continue;
        const cls = pageRuntimes[norm(url)];
        if (!cls) { report.mode.push(`${url}: not classified`); continue; }
        if (st.pr !== cls) report.mode.push(`${url}: data-page-runtime=${st.pr}, config says ${cls}`);
        const expected = cls === 'shared' ? mode : cls;
        if (st.rt !== expected) report.mode.push(`${url} [stored ${mode} ${width}]: mode is ${st.rt}, expected ${expected}`);
        if (st.ls !== expected) report.mode.push(`${url} [stored ${mode} ${width}]: localStorage is ${st.ls}, expected ${expected}`);
        if ((cls !== 'shared' && cls !== mode) !== st.notice) report.mode.push(`${url} [stored ${mode} ${width}]: notice visible=${st.notice}`);
        // below desktop width the sidebar lives in the drawer: open it so it is part of the visible UI
        if (width < 1024) await page.evaluate(() => document.getElementById('mobile-sidebar-overlay')?.classList.remove('hidden'));
        // indicator must be visible
        const ind = await page.evaluate((rt) => [...document.querySelectorAll(`[data-runtime-switch="${rt}"]`)].some((b) => b.checkVisibility() && b.getBoundingClientRect().width > 0), expected);
        if (!ind) report.mode.push(`${url} [${mode} ${width}]: no visible runtime indicator`);
        const data = await page.evaluate(collect);
        const active = expected;
        for (const t of data.texts) {
          const hay = t.block ?? '';
          for (const [kind, set] of [['hard', HARD[active]], ['soft', SOFT[active]]]) {
            for (const re of set) {
              const m = re.exec(hay);
              if (!m) continue;
              const i = Math.max(0, m.index - 50);
              const snip = hay.slice(i, m.index + m[0].length + 50).replace(/\s+/g, ' ').trim();
              add(report[kind], `${url} [${active}] ${t.zone} ${re} :: ${snip}`, where);
            }
          }
        }
        for (const l of data.links) {
          if (/\.md$|^\/llms/.test(l.href)) continue; // Markdown copy of the page, for tools
          if (l.zone === 'topnav' && /npmjs\.com/.test(l.href)) { add(report.known, `topnav npm icon link ${l.href} [${active}]`, where); continue; }
          if (!l.href.startsWith('/docs')) {
            const ext = active === 'node' ? /hitlimit-bun|bun\.sh|elysia/i : /package\/@joint-ops\/hitlimit(?!-bun|-types)|expressjs|fastify|nestjs|koajs/i;
            if (ext.test(l.href)) add(report.links, `${url} [${active}] ${l.zone} external ${l.href} "${l.text}"`, where);
            continue;
          }
          const target = pageRuntimes[norm(l.href)];
          if (!target) { add(report.links, `${url} [${active}] ${l.zone} link to unclassified ${l.href}`, where); continue; }
          if (target !== 'shared' && target !== active) add(report.links, `${url} [${active}] ${l.zone} link to ${target}-only ${l.href} "${l.text}"`, where);
        }
      }
      await ctx.close();
    }
  }

  // ── functional checks ──
  const F = (ok, msg) => report.functional.push(`${ok ? 'PASS' : 'FAIL'} ${msg}`);
  for (const width of [1440, 390]) {
    const ctx = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1 });
    const page = await ctx.newPage();
    // A hard-coded page that no longer exists must be reported by name, not as a later mode mismatch.
    const go = async (p) => {
      const r = await page.goto(BASE + p);
      F(!!r && r.status() < 400, `${width}: ${p} loads (HTTP ${r ? r.status() : 'no response'})`);
    };
    const rt = () => page.evaluate((k) => [document.documentElement.dataset.runtime, localStorage.getItem(k)], KEY);
    const clickSwitch = async (to) => {
      // use whichever switcher is visible at this width
      const btns = page.locator(`[data-runtime-switch="${to}"]`);
      const n = await btns.count();
      for (let i = 0; i < n; i++) if (await btns.nth(i).isVisible()) { await btns.nth(i).click(); return true; }
      return false;
    };
    // fresh visitor: no stored mode
    await go('/docs/installation/');
    let [m, ls] = await rt();
    F(m === 'node' && ls === null, `${width}: fresh visit to shared page is node mode and stores nothing (mode=${m}, stored=${ls})`);
    F(await clickSwitch('bun'), `${width}: a switcher button is visible and clickable`);
    [m, ls] = await rt();
    F(m === 'bun' && ls === 'bun' && new URL(page.url()).pathname === '/docs/installation/', `${width}: switch on shared page -> bun in place (mode=${m}, stored=${ls}, url=${page.url()})`);
    const pressed = await page.evaluate(() => [...document.querySelectorAll('[data-runtime-switch]')].map((b) => b.dataset.runtimeSwitch + '=' + b.getAttribute('aria-pressed')).join(','));
    F(!/bun=false|node=true/.test(pressed), `${width}: aria-pressed follows mode (${pressed})`);
    await go('/docs/stores/redis/');
    [m, ls] = await rt();
    F(m === 'bun' && ls === 'bun', `${width}: mode persists across navigation to another shared page (mode=${m})`);
    await page.reload();
    [m, ls] = await rt();
    F(m === 'bun', `${width}: mode persists across reload (mode=${m})`);
    // runtime-specific page: switch goes to counterpart / start
    for (const [from, to, target] of [
      ['/docs/bun/quick-start/', 'node', '/docs/quick-start'],
      ['/docs/quick-start/', 'bun', '/docs/bun/quick-start'],
      ['/docs/adapters/express/', 'bun', '/docs'],
      ['/docs/bun/elysia/', 'node', '/docs'],
      ['/docs/adapters/node/', 'bun', '/docs/bun/bun-serve'],
      ['/docs/api/stores/', 'bun', '/docs/bun/api/stores'],
      ['/docs/stores/cloudflare/', 'bun', '/docs'],
    ]) {
      await go(from);
      await clickSwitch(to);
      await page.waitForURL((u) => norm(u.pathname) === target, { timeout: 5000 }).catch(() => {});
      [m, ls] = await rt();
      F(norm(new URL(page.url()).pathname) === target && m === to && ls === to, `${width}: switch to ${to} on ${from} -> ${norm(new URL(page.url()).pathname)} (expected ${target}), mode=${m}`);
    }
    // search respects the mode
    for (const mode of ['node', 'bun']) {
      await page.evaluate(([k, v]) => localStorage.setItem(k, v), [KEY, mode]);
      await go('/docs/configuration/options/');
      await page.keyboard.press('Control+k');
      await page.waitForSelector('#search-modal.active', { timeout: 3000 }).catch(() => {});
      const open = await page.evaluate(() => document.getElementById('search-modal')?.classList.contains('active'));
      F(open, `${width} ${mode}: search modal opens`);
      const data0 = await page.evaluate(collect);
      const bad0 = data0.links.filter((l) => l.zone === 'search' && l.href.startsWith('/docs') && !['shared', mode].includes(pageRuntimes[norm(l.href)]));
      F(bad0.length === 0 && data0.links.some((l) => l.zone === 'search'), `${width} ${mode}: search quick links are in-mode (${data0.links.filter((l) => l.zone === 'search').map((l) => l.href).join(' ')})`);
      let total = 0;
      for (const q of ['bun', 'elysia', 'express', 'quick', 'stores', 'sqlite', 'example', 'api', 'hono', 'node', 'a', 'e', 'o']) {
        await page.fill('#search-input', q);
        await page.waitForTimeout(200);
        const res = await page.evaluate(() => [...document.querySelectorAll('#search-results.active .search-result-item')].map((a) => ({ href: a.getAttribute('href'), text: a.textContent.replace(/\s+/g, ' ').trim() })));
        total += res.length;
        const bad = res.filter((r) => !['shared', mode].includes(pageRuntimes[norm(r.href)]));
        const badText = res.filter((r) => (mode === 'node' ? /\bbun\b|elysia/i : /node\.js|express|fastify|nestjs/i).test(r.text));
        F(bad.length === 0 && badText.length === 0, `${width} ${mode}: search "${q}" -> ${res.length} results, ${bad.length} out-of-mode links${bad.length ? ' ' + bad.map((b) => b.href).join(' ') : ''}, ${badText.length} out-of-mode titles${badText.length ? ' ' + badText.map((b) => b.text).join(' | ') : ''}`);
      }
      F(total > 20, `${width} ${mode}: searches returned results (${total})`);
      await page.keyboard.press('Escape');
    }
    // top bar indicator on mobile is inside the viewport while scrolled
    if (width < 1024) {
      await go('/docs/guides/production/');
      await page.evaluate(() => window.scrollTo(0, 3000));
      await page.waitForTimeout(200);
      const box = await page.evaluate(() => { const b = document.querySelector('.runtime-topbar'); const r = b.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, vis: b.checkVisibility() }; });
      F(box.vis && box.top >= 0 && box.bottom <= 900, `${width}: runtime bar stays in view when scrolled (top=${box.top})`);
    }
    await ctx.close();
  }

  const dump = (title, map) => {
    console.log(`\n== ${title}: ${map.size} ==`);
    for (const [k, v] of [...map].sort()) console.log(`  ${k}  {${[...v].join(',')}}`);
  };
  console.log(`pages in sitemap: ${urls.length}, page loads: ${loads}`);
  dump('Known exceptions (not counted)', report.known);
  dump('HARD marker hits', report.hard);
  dump('Out-of-mode links', report.links);
  console.log(`\n== Mode problems: ${report.mode.length} ==`); report.mode.forEach((x) => console.log('  ' + x));
  console.log(`\n== Overflow: ${report.overflow.length} ==`); report.overflow.forEach((x) => console.log('  ' + x));
  console.log(`\n== Functional: ${report.functional.filter((x) => x.startsWith('FAIL')).length} failed of ${report.functional.length} ==`);
  report.functional.forEach((x) => { if (process.env.VERBOSE || x.startsWith('FAIL')) console.log('  ' + x); });
  if (process.env.SOFT) dump('SOFT (review) hits', report.soft);
  else console.log(`\nSOFT (review) hits: ${report.soft.size} (set SOFT=1 to list)`);
  // soft hits and known exceptions are informational; everything else is a finding
  const findings = report.hard.size + report.links.size + report.mode.length + report.overflow.length + report.functional.filter((x) => x.startsWith('FAIL')).length;
  if (findings) { console.error(`\n${findings} finding(s)`); process.exitCode = 1; }
  } finally { if (browser) await browser.close(); server.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
