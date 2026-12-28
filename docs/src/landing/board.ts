/**
 * The 3D board: 100 wells, one per request the limit allows. Loaded after the page is
 * readable. It only draws what it is told (drop / refuse / release) and stops rendering
 * when nothing moves, when it is off screen and when the tab is hidden.
 */
import {
  AdditiveBlending, CanvasTexture, CircleGeometry, Color, DirectionalLight, ExtrudeGeometry,
  Float32BufferAttribute, Group, HemisphereLight, InstancedMesh, MathUtils, Matrix4, Mesh,
  MeshBasicMaterial, MeshPhysicalMaterial, MeshStandardMaterial, Path, PCFShadowMap,
  PerspectiveCamera, PlaneGeometry, RingGeometry, Scene, Shape, SphereGeometry, Vector3,
  WebGLRenderer,
} from 'three'
import { GLYPH } from './glyph'

const SIDE = 10
const GAP = 1
const R = 0.36
const HOLE = 0.4
const TOP = 0
const DEPTH = 0.62
const REST = TOP - 0.1
const G = -30
const SPARE = 60

type Ball = { state: 'idle' | 'air' | 'rest' | 'bounce' | 'fall'; x: number; y: number; z: number; vx: number; vy: number; vz: number; well: number; delay: number; hops: number }

export interface Board {
  drop(well: number, delay: number): void
  refuse(delay: number): void
  release(well: number, delay: number): void
}

export function createBoard(canvas: HTMLCanvasElement, onReady: () => void): Board {
  const renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'low-power' })
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2))
  renderer.shadowMap.enabled = true
  renderer.shadowMap.type = PCFShadowMap

  const scene = new Scene()
  const camera = new PerspectiveCamera(28, 1, 1, 80)
  const table = new Group()
  scene.add(table)

  scene.add(new HemisphereLight(0xcfd8ff, 0x0a0a12, 0.9))
  const sun = new DirectionalLight(0xeaf4ff, 1.9)
  sun.position.set(-7, 14, 5)
  sun.castShadow = true
  sun.shadow.mapSize.set(1024, 1024)
  Object.assign(sun.shadow.camera, { left: -9, right: 9, top: 9, bottom: -9, near: 1, far: 32 })
  sun.shadow.normalBias = 0.03
  sun.shadow.radius = 4
  scene.add(sun)
  const cyan = new DirectionalLight(0x00e5ff, 1.6)
  cyan.position.set(-10, 3, -6)
  const purple = new DirectionalLight(0xa855f7, 2.4)
  purple.position.set(10, 3, -2)
  scene.add(cyan, purple)

  // The board: one extruded plate with 100 real holes
  const half = (SIDE * GAP) / 2 + 0.55
  const corner = 0.9
  const plate = new Shape()
  plate.moveTo(-half + corner, -half)
  plate.lineTo(half - corner, -half).quadraticCurveTo(half, -half, half, -half + corner)
  plate.lineTo(half, half - corner).quadraticCurveTo(half, half, half - corner, half)
  plate.lineTo(-half + corner, half).quadraticCurveTo(-half, half, -half, half - corner)
  plate.lineTo(-half, -half + corner).quadraticCurveTo(-half, -half, -half + corner, -half)
  const wells: Vector3[] = []
  for (let i = 0; i < SIDE * SIDE; i++) {
    const x = ((i % SIDE) - (SIDE - 1) / 2) * GAP
    const z = (Math.floor(i / SIDE) - (SIDE - 1) / 2) * GAP
    wells.push(new Vector3(x, REST, z))
    plate.holes.push(new Path().absarc(x, -z, HOLE, 0, Math.PI * 2, true))
  }
  const geometry = new ExtrudeGeometry(plate, { depth: DEPTH, bevelEnabled: true, bevelSize: 0.05, bevelThickness: 0.05, bevelSegments: 2, curveSegments: 14 })
  geometry.rotateX(-Math.PI / 2).translate(0, TOP - DEPTH - 0.05, 0)
  const board = new Mesh(geometry, new MeshStandardMaterial({ color: 0x11141d, roughness: 0.42, metalness: 0.35 }))
  board.castShadow = board.receiveShadow = true
  table.add(board)
  // What you see through an empty well
  const dark = new InstancedMesh(new CircleGeometry(HOLE + 0.03, 20).rotateX(-Math.PI / 2), new MeshStandardMaterial({ color: 0x020305, roughness: 1 }), wells.length)
  const m = new Matrix4()
  wells.forEach((w, i) => dark.setMatrixAt(i, m.makeTranslation(w.x, TOP - DEPTH, w.z)))
  table.add(dark)

  // The docs' accent gradient, cyan to purple, from the top left to the bottom right corner
  const from = new Color(0x00e5ff)
  const to = new Color(0xa855f7)
  const accent = (x: number, z: number) => from.clone().lerp(to, MathUtils.clamp((x + z) / (4 * half) + 0.5, 0, 1))

  // A lit band around the edge of the plate
  const band = new ExtrudeGeometry(plate, { depth: 0.07, bevelEnabled: true, bevelSize: 0.09, bevelThickness: 0.01, bevelSegments: 1, curveSegments: 14 })
  band.rotateX(-Math.PI / 2).translate(0, TOP - 0.36, 0)
  const at = band.attributes.position
  const tint: number[] = []
  for (let i = 0; i < at.count; i++) tint.push(...accent(at.getX(i), at.getZ(i)).toArray())
  band.setAttribute('color', new Float32BufferAttribute(tint, 3))
  table.add(new Mesh(band, new MeshBasicMaterial({ vertexColors: true })))

  // A thin ring around each well, bright where the release number is drawn
  const rings = new InstancedMesh(new RingGeometry(HOLE + 0.01, HOLE + 0.05, 28).rotateX(-Math.PI / 2), new MeshBasicMaterial(), wells.length)
  const grey = new Color(0x232838)
  wells.forEach((w, i) => { rings.setMatrixAt(i, m.makeTranslation(w.x, TOP + 0.012, w.z)); rings.setColorAt(i, GLYPH[i] ? accent(w.x, w.z) : grey) })
  table.add(rings)

  // The light a ball throws on the plate; red for a moment where one is refused
  const soft = document.createElement('canvas')
  soft.width = soft.height = 64
  const pen = soft.getContext('2d')!
  const fade = pen.createRadialGradient(32, 32, 4, 32, 32, 32)
  fade.addColorStop(0, 'rgba(255,255,255,.75)')
  fade.addColorStop(0.45, 'rgba(255,255,255,.2)')
  fade.addColorStop(1, 'rgba(255,255,255,0)')
  pen.fillStyle = fade
  pen.fillRect(0, 0, 64, 64)
  const glow = new InstancedMesh(new PlaneGeometry(2.5, 2.5).rotateX(-Math.PI / 2), new MeshBasicMaterial({ map: new CanvasTexture(soft), blending: AdditiveBlending, transparent: true, depthWrite: false }), wells.length)
  const black = new Color(0)
  const alarm = new Color(0xff2d4b)
  const mix = new Color()
  const lit = wells.map((w, i) => (GLYPH[i] ? accent(w.x, w.z) : black))
  const level = new Float32Array(wells.length)
  const flash = new Float32Array(wells.length)
  wells.forEach((w, i) => { glow.setMatrixAt(i, m.makeTranslation(w.x, TOP + 0.02, w.z)); glow.setColorAt(i, black) })
  table.add(glow)

  const TOTAL = wells.length + SPARE
  const material = new MeshPhysicalMaterial({ roughness: 0.3, clearcoat: 1, clearcoatRoughness: 0.15 })
  // Each ball glows in its own colour (three.js has one emissive colour per material)
  material.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace('#include <emissivemap_fragment>', 'totalEmissiveRadiance += vColor.rgb * 0.6;')
  }
  const balls = new InstancedMesh(new SphereGeometry(R, 28, 20), material, TOTAL)
  balls.castShadow = balls.receiveShadow = true
  balls.frustumCulled = false
  const slate = new Color(0x2b3146)
  const red = new Color(0xff2d4b)
  const hidden = new Matrix4().makeScale(0, 0, 0)
  for (let i = 0; i < TOTAL; i++) {
    balls.setColorAt(i, i >= wells.length ? red : GLYPH[i] ? accent(wells[i].x, wells[i].z) : slate)
    balls.setMatrixAt(i, hidden)
  }
  table.add(balls)
  const state: Ball[] = Array.from({ length: TOTAL }, () => ({ state: 'idle', x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, well: 0, delay: 0, hops: 0 }))

  // Launch from above so that the ball lands exactly on a point
  const aim = (b: Ball, x: number, z: number, landing: number) => {
    b.x = 1.5 + Math.random() * 2
    b.z = -3 - Math.random() * 2
    b.y = 9 + Math.random() * 2
    b.vy = -3
    const drop = landing - b.y
    const t = (-b.vy - Math.sqrt(b.vy * b.vy + 2 * G * drop)) / G
    b.vx = (x - b.x) / t
    b.vz = (z - b.z) / t
    b.state = 'air'
    b.hops = 0
  }

  let spare = 0
  let tiltX = 0
  let tiltZ = 0
  let goalX = 0
  let goalZ = 0
  let raf = 0
  let last = 0
  let visible = true

  const step = (dt: number): boolean => {
    let moving = false
    for (let i = 0; i < TOTAL; i++) {
      const b = state[i]
      if (b.state === 'idle' || (b.state === 'rest' && b.delay < 0)) continue
      moving = true
      if (b.delay > 0) { b.delay -= dt; continue }
      if (b.state === 'rest') { b.state = 'fall'; b.vy = 0 }
      b.vy += G * dt
      b.x += b.vx * dt
      b.y += b.vy * dt
      b.z += b.vz * dt
      const w = wells[b.well]
      if (b.state === 'air' && i < wells.length && b.y <= REST) {
        b.x = w.x; b.z = w.z; b.y = REST; b.vx = b.vz = 0
        if (b.hops++ < 2) b.vy = Math.abs(b.vy) * 0.24
        else { b.state = 'rest'; b.vy = 0; b.delay = -1 }
      } else if (b.state === 'air' && i >= wells.length && b.y <= REST + R * 1.7) {
        // Off a full well and over the side
        flash[b.well] = 1
        const a = Math.random() * 1.9 - 0.5
        b.state = 'bounce'; b.vy = 11 + Math.random() * 2
        b.vx = Math.cos(a) * 5.5; b.vz = Math.sin(a) * 5.5
      } else if (b.state === 'bounce' && b.vy < 0 && Math.abs(b.x) < half && Math.abs(b.z) < half && b.y < TOP + R * 1.6) {
        b.vy = Math.abs(b.vy) * 0.6
      }
      if (b.y < -12) { b.state = 'idle'; balls.setMatrixAt(i, hidden) } else balls.setMatrixAt(i, m.makeTranslation(b.x, b.y, b.z))
    }
    balls.instanceMatrix.needsUpdate = true
    for (let i = 0; i < wells.length; i++) {
      const b = state[i]
      const goal = b.y <= REST + 0.5 && b.y > TOP - DEPTH && b.state !== 'idle' ? 1 : 0
      if (level[i] === goal && flash[i] === 0) continue
      moving = true
      level[i] += Math.sign(goal - level[i]) * Math.min(Math.abs(goal - level[i]), dt * 5)
      flash[i] = Math.max(0, flash[i] - dt * 1.4)
      glow.setColorAt(i, mix.copy(lit[i]).multiplyScalar(level[i] * 0.8).lerp(alarm, flash[i]))
      glow.instanceColor!.needsUpdate = true
    }
    const dx = goalX - tiltX
    const dz = goalZ - tiltZ
    if (Math.abs(dx) + Math.abs(dz) > 0.0005) { moving = true; tiltX += dx * Math.min(1, dt * 5); tiltZ += dz * Math.min(1, dt * 5) }
    table.rotation.set(tiltX, Math.PI / 11, tiltZ)
    return moving
  }

  const frame = (now: number) => {
    const dt = Math.min(0.034, (now - last) / 1000 || 0.016)
    last = now
    const moving = step(dt)
    renderer.render(scene, camera)
    raf = moving && visible && !document.hidden ? requestAnimationFrame(frame) : 0
  }
  const wake = () => { if (!raf && visible && !document.hidden) { last = performance.now(); raf = requestAnimationFrame(frame) } }

  const resize = () => {
    const { clientWidth: w, clientHeight: h } = canvas
    if (!w || !h) return
    renderer.setSize(w, h, false)
    camera.aspect = w / h
    // Keep the whole board in view whatever the shape of the canvas
    const distance = Math.max(32, 36 / camera.aspect)
    camera.position.set(0, distance * 0.76, distance * 0.65)
    camera.lookAt(0, 0.1, 0.75)
    camera.updateProjectionMatrix()
    wake()
  }
  new ResizeObserver(resize).observe(canvas)
  new IntersectionObserver(([e]) => { visible = e.isIntersecting; wake() }).observe(canvas)
  document.addEventListener('visibilitychange', wake)
  if (matchMedia('(hover: hover) and (prefers-reduced-motion: no-preference)').matches) {
    addEventListener('pointermove', (e) => {
      goalX = MathUtils.lerp(-0.07, 0.07, e.clientY / innerHeight)
      goalZ = MathUtils.lerp(0.07, -0.07, e.clientX / innerWidth)
      wake()
    }, { passive: true })
  }

  resize()
  step(0)
  renderer.render(scene, camera)
  onReady()

  return {
    drop(well, delay) {
      const b = state[well]
      b.well = well
      aim(b, wells[well].x, wells[well].z, REST)
      b.delay = delay
      wake()
    },
    refuse(delay) {
      const b = state[wells.length + (spare++ % SPARE)]
      b.well = 33 + Math.floor(Math.random() * 34)
      const w = wells[b.well]
      aim(b, w.x, w.z, REST + R * 1.7)
      b.delay = delay
      wake()
    },
    release(well, delay) {
      const b = state[well]
      if (b.state === 'idle') return
      b.state = 'rest'
      b.x = wells[well].x; b.y = REST; b.z = wells[well].z
      b.vx = b.vz = 0
      b.delay = delay
      wake()
    },
  }
}
