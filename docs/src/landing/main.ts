/**
 * Landing page behaviour. This file is the only script the page needs to be usable; the
 * limiter (demo.ts) and three.js (board.ts) are separate files fetched afterwards.
 */
import type { Board } from './board'
import type { Algorithm, Limiter } from './demo'
import { GLYPH } from './glyph'

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const calm = matchMedia('(prefers-reduced-motion: reduce)').matches
const lite = calm || (navigator as { connection?: { saveData?: boolean } }).connection?.saveData === true
const root = document.documentElement

/* ── runtime switch and install command ── */
const commands = { node: 'npm i @joint-ops/hitlimit', bun: 'bun add @joint-ops/hitlimit-bun' }
const runtime = (): 'node' | 'bun' => (root.dataset.runtime === 'bun' ? 'bun' : 'node')
const switches = document.querySelectorAll<HTMLButtonElement>('[data-runtime-switch]')
function showRuntime() {
  switches.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.runtimeSwitch === runtime())))
}
switches.forEach((b) => b.addEventListener('click', () => {
  root.dataset.runtime = b.dataset.runtimeSwitch
  try { localStorage.setItem('hitlimit-runtime', runtime()) } catch { /* private mode */ }
  showRuntime()
}))
showRuntime()

const copy = $<HTMLButtonElement>('copy')
copy.addEventListener('click', async () => {
  let text = 'Copied'
  try { await navigator.clipboard.writeText(commands[runtime()]) } catch { text = 'Select it to copy' }
  copy.textContent = text
  setTimeout(() => { copy.textContent = 'Copy' }, 1800)
})

/* ── the board ── */
const LIMIT = 100
const flat = [...document.querySelectorAll<HTMLElement>('#flat i')]
// The wells that spell 2.1 fill first, each group in a scattered order (37 and 100 share
// no factor, so every well comes up once)
const scattered = Array.from({ length: LIMIT }, (_, i) => (i * 37 + 11) % LIMIT)
const order = [...scattered.filter((w) => GLYPH[w]), ...scattered.filter((w) => !GLYPH[w])]
let filled = 0
let board: Board | undefined
let algorithm: Algorithm = 'fixed-window'
let limiter: Limiter | undefined
let allowed = 0
let refused = 0
let timer: ReturnType<typeof setInterval> | undefined
let queue: Promise<unknown> = Promise.resolve()

const loadLimiter = async () => (limiter = (await import('./demo')).limiterFor(algorithm))

function setFilled(next: number, pace = 0) {
  let n = 0
  while (filled < next) { const w = order[filled++]; flat[w].classList.add('on'); board?.drop(w, pace * n++) }
  while (filled > next) { const w = order[--filled]; flat[w].classList.remove('on'); board?.release(w, n++ * 0.004) }
}

function say(resetIn: number, remaining: number) {
  $('allowed').textContent = String(allowed)
  $('refused').textContent = String(refused)
  $('left').textContent = String(remaining)
  $('next').textContent = remaining === LIMIT
    ? 'The board is empty.'
    : algorithm === 'fixed-window'
      ? `The board clears in ${resetIn} s.`
      : algorithm === 'sliding-window' ? 'Slots free up as requests get older.' : 'Slots free up steadily, 10 a second.'
}

function answer(text: string, isRefusal: boolean) {
  $('answer').textContent = text
  $('answer').dataset.refused = String(isRefusal)
}

async function refresh() {
  if (!limiter) return
  const info = await limiter.get('visitor')
  const remaining = info?.remaining ?? LIMIT
  setFilled(LIMIT - remaining)
  say(info?.resetIn ?? 0, remaining)
  if (remaining === LIMIT && timer) { clearInterval(timer); timer = undefined; allowed = refused = 0; answer('Ready for 100 more', false) }
}

function send(count: number) {
  queue = queue.then(async () => {
    const l = limiter ?? await loadLimiter()
    const pace = count > 1 ? 0.012 : 0
    let turnedAway = 0
    let last = LIMIT
    let resetIn = 0
    for (let i = 0; i < count; i++) {
      const result = await l.consume('visitor')
      if (result.allowed) allowed++
      else { refused++; turnedAway++; board?.refuse(pace * (i + 6 * turnedAway)) }
      last = result.info?.remaining ?? last
      resetIn = result.info?.resetIn ?? resetIn
    }
    setFilled(LIMIT - last, pace)
    say(resetIn, last)
    answer(turnedAway > 0 ? '429 Too Many Requests' : '200 OK', turnedAway > 0)
    timer ??= setInterval(() => { queue = queue.then(refresh) }, 200)
  }).catch(() => { $('next').textContent = 'The demo could not load. The install command above still works.' })
}

document.querySelectorAll<HTMLButtonElement>('[data-send]').forEach((b) => b.addEventListener('click', () => send(Number(b.dataset.send))))
document.querySelectorAll<HTMLInputElement>('input[name=algorithm]').forEach((r) => r.addEventListener('change', () => {
  algorithm = r.value as Algorithm
  queue = queue.then(async () => {
    allowed = refused = 0
    answer('Ready for 100 more', false)
    await loadLimiter()
    await limiter!.reset('visitor')
    timer ??= setInterval(() => { queue = queue.then(refresh) }, 200)
    await refresh()
  })
}))

/* ── three.js, once everything a reader needs is on screen ── */
async function start() {
  const [{ createBoard }] = await Promise.all([import('./board'), loadLimiter()])
  const canvas = $<HTMLCanvasElement>('board')
  board = createBoard(canvas, () => canvas.parentElement!.classList.add('ready'))
  // Requests sent before the board arrived
  for (let i = 0; i < filled; i++) board.drop(order[i], i * 0.012)
  if (filled === 0) send(101)
}
if (!lite) {
  const begin = () => (window.requestIdleCallback ?? ((f: () => void) => setTimeout(f, 200)))(() => { start().catch(() => { /* no WebGL: the flat board stays */ }) })
  if (document.readyState === 'complete') begin()
  else addEventListener('load', begin, { once: true })
}
