const RAMP = "·.:;-~=+*o#%@"
const DUST = "·.:'"
const MONO = 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Monaco, Consolas, monospace'
const MAX_GRAINS = 320
const DUNE_HEIGHT = 132

export type ComposerDunePhase = "idle" | "listening" | "processing"
export type ComposerDuneLook = "glyphs" | "dots"

export interface ComposerDuneOptions {
  field: HTMLElement
  look?: ComposerDuneLook
  placeholder?: string
  processingLabel?: string
}

export interface ComposerDuneController {
  setPhase: (phase: ComposerDunePhase) => void
  setText: (text: string) => void
  setLevel: (level: number) => void
  clear: (animate?: boolean) => void
  destroy: () => void
}

type WordItem = {
  id: number
  text: string
  el: HTMLSpanElement
  fly: boolean
  order: number
}

type Grain = {
  sx: number
  sy: number
  cx: number
  cy: number
  tx: number
  ty: number
  t0: number
  dur: number
  jx: number
  jy: number
  w: number
}

type WordAnim = {
  id: number
  el: HTMLElement
  born: number
  grains: Grain[]
}

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v)

const smooth = (a: number, b: number, v: number): number => {
  const t = clamp01((v - a) / (b - a))
  return t * t * (3 - 2 * t)
}

const normalizeWord = (w: string): string =>
  w
    .replace(/^[«"'(\[{\u2014-]+|[.,!?;:…»"')\]}\u2014-]+$/g, "")
    .toLowerCase()

// Seeded 3D value noise for organic mound shimmer.
const NOISE = (() => {
  const t = new Float32Array(512)
  let s = 1234567
  for (let i = 0; i < 512; i++) {
    s = (s * 1664525 + 1013904223) >>> 0
    t[i] = s / 4294967296
  }
  return t
})()

const nh = (i: number, j: number, k: number): number =>
  NOISE[(i * 73 + j * 151 + k * 211) & 511]

function noise3(x: number, y: number, z: number): number {
  const xi = Math.floor(x)
  const yi = Math.floor(y)
  const zi = Math.floor(z)
  let fx = x - xi
  let fy = y - yi
  let fz = z - zi
  fx = fx * fx * (3 - 2 * fx)
  fy = fy * fy * (3 - 2 * fy)
  fz = fz * fz * (3 - 2 * fz)
  const a = nh(xi, yi, zi) + (nh(xi + 1, yi, zi) - nh(xi, yi, zi)) * fx
  const b = nh(xi, yi + 1, zi) + (nh(xi + 1, yi + 1, zi) - nh(xi, yi + 1, zi)) * fx
  const c = nh(xi, yi, zi + 1) + (nh(xi + 1, yi, zi + 1) - nh(xi, yi, zi + 1)) * fx
  const d = nh(xi, yi + 1, zi + 1) + (nh(xi + 1, yi + 1, zi + 1) - nh(xi, yi + 1, zi + 1)) * fx
  const e = a + (b - a) * fy
  const f = c + (d - c) * fy
  return e + (f - e) * fz
}

export function createComposerDune(options: ComposerDuneOptions): ComposerDuneController {
  const {
    field,
    look = "glyphs",
    placeholder = "Говорите…",
    processingLabel = "обработка",
  } = options

  const root = document.createElement("div")
  root.className = "composer-dune"
  root.setAttribute("aria-hidden", "true")

  const glowCanvas = document.createElement("canvas")
  glowCanvas.className = "composer-dune-glow"

  const placeholderEl = document.createElement("div")
  placeholderEl.className = "composer-dune-placeholder"
  placeholderEl.textContent = placeholder
  placeholderEl.dataset.on = "1"

  const textEl = document.createElement("p")
  textEl.className = "composer-dune-text zipply-scroll"

  const mainCanvas = document.createElement("canvas")
  mainCanvas.className = "composer-dune-canvas"

  const statusEl = document.createElement("div")
  statusEl.className = "composer-dune-status"

  const statusDot = document.createElement("span")
  statusDot.className = "composer-dune-status-dot"

  const statusText = document.createElement("span")
  statusText.className = "composer-dune-status-label"
  statusText.textContent = "0:00"

  statusEl.append(statusDot, statusText)
  root.append(glowCanvas, placeholderEl, textEl, mainCanvas, statusEl)
  field.prepend(root)

  const main = mainCanvas.getContext("2d")
  const glow = glowCanvas.getContext("2d")
  const samp = document.createElement("canvas")
  const sample = samp.getContext("2d", { willReadFrequently: true })
  // Keep the transcript and controls usable if Chromium can't allocate a canvas.
  if (!main || !glow || !sample) {
    const clear = (): void => {
      textEl.textContent = ""
      placeholderEl.dataset.on = "1"
    }
    return {
      setPhase(next) {
        if (next === "idle") {
          delete field.dataset.voiceDune
          clear()
          return
        }
        field.dataset.voiceDune = next
        const listening = next === "listening"
        statusText.textContent = listening ? "Запись" : processingLabel
        placeholderEl.dataset.on = listening && !textEl.textContent ? "1" : "0"
      },
      setText(text) {
        textEl.textContent = text
        placeholderEl.dataset.on = text || field.dataset.voiceDune !== "listening" ? "0" : "1"
      },
      setLevel() {},
      clear,
      destroy() {
        delete field.dataset.voiceDune
        root.remove()
      },
    }
  }
  const ctx = main
  const gctx = glow
  const sctx = sample
  const mq = typeof window !== "undefined" && window.matchMedia
    ? window.matchMedia("(prefers-reduced-motion: reduce)")
    : null

  let phase: ComposerDunePhase = "idle"
  let currentText = ""
  let items: WordItem[] = []
  let nextId = 1
  let liveLevel = 0

  const E = {
    T: 0,
    last: 0,
    raf: 0,
    dead: false,
    reduced: Boolean(mq?.matches),
    rise: 0,
    floorW: 0,
    L: 0,
    Lv: 0,
    spout: 0,
    lean: 0,
    px: -1,
    hover: 0,
    hoverT: -10,
    grains: 0,
    anims: [] as WordAnim[],
    seen: new Set<number>(),
    wipe: null as null | { t0: number; els: HTMLElement[] },
    listenAt: 0,
    secs: 0,
    dpr: 0,
    W: 0,
    H: 0,
    s: 1,
    baseAtlas: null as HTMLCanvasElement | null,
    accentAtlas: null as HTMLCanvasElement | null,
    atlasKey: "",
    acw: 0,
    ach: 0,
    accentStr: "#2998ff",
    accentRgb: [41, 152, 255] as [number, number, number],
    baseRgb: [224, 224, 230] as [number, number, number],
    rgbKey: "",
    gw: 0,
    gh: 0,
    gimg: null as ImageData | null,
    glowDirty: false,
  }

  let seed = 99
  const rnd = (): number => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed / 4294967296
  }
  const gauss = (): number => (rnd() + rnd() + rnd() - 1.5) / 1.5

  function refreshColors(): void {
    const rawAccent = getComputedStyle(field).getPropertyValue("--accent-ink").trim() || "#2998ff"
    if (E.rgbKey === rawAccent) return
    E.accentStr = rawAccent
    samp.width = 2
    samp.height = 2
    sctx.setTransform(1, 0, 0, 1, 0, 0)
    sctx.fillStyle = "#2998ff"
    sctx.fillStyle = rawAccent
    sctx.fillRect(0, 0, 2, 2)
    const d = sctx.getImageData(0, 0, 1, 1).data
    E.accentRgb = [d[0], d[1], d[2]]
    E.rgbKey = rawAccent
    E.atlasKey = ""
  }

  function buildAtlasTarget(
    target: HTMLCanvasElement | null,
    chars: string,
    cw: number,
    ch: number,
    color: string
  ): { canvas: HTMLCanvasElement; pw: number; ph: number } {
    const a = target || document.createElement("canvas")
    const pw = Math.ceil(cw * E.dpr) + 2
    const ph = Math.ceil(ch * E.dpr) + 2
    a.width = pw * chars.length
    a.height = ph
    const c = a.getContext("2d")
    if (!c) return { canvas: a, pw, ph }
    c.clearRect(0, 0, a.width, a.height)
    c.fillStyle = color
    c.textAlign = "center"
    c.textBaseline = "middle"
    c.font = `500 ${(ch * E.dpr * 0.92).toFixed(2)}px ${MONO}`
    for (let i = 0; i < chars.length; i++) {
      c.fillText(chars[i], i * pw + pw / 2, ph / 2 + ph * 0.03)
    }
    return { canvas: a, pw, ph }
  }

  function ensureAtlases(chars: string, cw: number, ch: number): void {
    refreshColors()
    const key = `${chars}|${cw.toFixed(3)}|${ch.toFixed(3)}|${E.accentStr}|${E.dpr}`
    if (E.atlasKey === key && E.baseAtlas && E.accentAtlas) return
    const base = buildAtlasTarget(E.baseAtlas, chars, cw, ch, "#dcdce2")
    const acc = buildAtlasTarget(E.accentAtlas, chars, cw, ch, E.accentStr)
    E.baseAtlas = base.canvas
    E.accentAtlas = acc.canvas
    E.acw = base.pw
    E.ach = base.ph
    E.atlasKey = key
  }

  function measure(): void {
    const w = Math.max(240, Math.round(root.clientWidth || field.clientWidth))
    const h = Math.max(DUNE_HEIGHT, Math.round(root.clientHeight || DUNE_HEIGHT))
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5)
    const pw = Math.round(w * dpr)
    const ph = Math.round(h * dpr)
    if (E.W === w && E.H === h && E.dpr === dpr && mainCanvas.width === pw && mainCanvas.height === ph) return
    E.W = w
    E.H = h
    E.s = 1
    E.dpr = dpr
    mainCanvas.width = pw
    mainCanvas.height = ph
    E.gw = 0
    kick()
  }

  function moundParams(): { Hm: number; Wm: number; cx: number } {
    const W = E.W
    const H = E.H
    const level = clamp01(E.L)
    const Hm = H * E.rise * (0.14 + 0.44 * level)
    const Wm = Math.min(W * 0.21, 108) + W * 0.028 * level
    const cx = W / 2 + E.lean * W * 0.55
    return { Hm, Wm, cx }
  }

  function heightAt(x: number, m: { Hm: number; Wm: number; cx: number }): number {
    const u = (x - m.cx) / m.Wm
    const au = u < 0 ? -u : u
    const sp = Math.min(1, E.spout)
    const tm = E.reduced ? 0 : E.T
    const tri = au < 1 ? Math.min(1, 1.08 * Math.pow(1 - au, 1.15 + 0.25 * sp)) : 0
    const wob = 1 + 0.24 * (noise3((x * 0.022) / E.s, tm * 1.25, 3.7) - 0.5)
    const lumpAt = 0.44 * Math.sin(tm * 0.83 + 1.3)
    const lump =
      0.18 *
      Math.exp(-((u - lumpAt) * (u - lumpAt)) / 0.07) *
      (0.5 + 0.5 * Math.sin(tm * 1.9))
    const spt = 0.34 * sp * Math.exp(-(u * u) / 0.035)
    let h = m.Hm * (tri * wob + lump * (au < 1 ? 1 : 0) + spt)
    if (E.hover > 0.01 && E.px >= 0) {
      const d = (x - E.px) / (E.W * 0.05)
      h += m.Hm * 0.2 * E.hover * Math.exp(-d * d) * (au < 1.05 ? 1 : 0)
    }
    return h
  }

  function drawMound(): void {
    const s = E.s
    const W = E.W
    const H = E.H
    const dots = look === "dots"
    const cw = (dots ? 5 : 6.2) * s
    const ch = (dots ? 5 : 9.0) * s
    const cols = Math.floor(W / cw / 2) * 2 + 1
    const rowsMax = Math.ceil((H * 0.72) / ch)
    if (!Number.isFinite(rowsMax) || !Number.isFinite(cols) || rowsMax < 1 || cols < 1) return
    const x0 = W / 2 - ((cols - 1) / 2) * cw
    const yb = H - 7 * s

    if (E.gw !== cols || E.gh !== rowsMax) {
      E.gw = cols
      E.gh = rowsMax
      glowCanvas.width = cols
      glowCanvas.height = rowsMax
      glowCanvas.style.left = `${x0 - cw / 2}px`
      glowCanvas.style.width = `${cols * cw}px`
      glowCanvas.style.height = `${rowsMax * ch}px`
      glowCanvas.style.top = `${yb + ch / 2 - rowsMax * ch}px`
      E.gimg = gctx.createImageData(cols, rowsMax)
    }

    const img = E.gimg!
    const gd = img.data
    if (E.rise < 0.004) {
      if (E.glowDirty) {
        gd.fill(0)
        gctx.putImageData(img, 0, 0)
        E.glowDirty = false
      }
      return
    }

    gd.fill(0)
    refreshColors()
    const m = moundParams()
    const active = phase === "listening" || phase === "processing"
    const fade = active ? smooth(0, 0.8, E.rise) : smooth(0, 0.3, E.rise)
    const floorHalf = m.Wm * 1.16 * E.floorW
    const tz = E.reduced ? 0 : E.T * 1.5
    const N = Math.max(2, RAMP.length)
    if (!dots) ensureAtlases(RAMP + DUST, cw, ch)
    const baseAtlas = E.baseAtlas!
    const accentAtlas = E.accentAtlas!
    const dpr = E.dpr
    const acw = E.acw
    const ach = E.ach
    const energy = clamp01(E.L)
    const bRgb = E.baseRgb
    const aRgb = E.accentRgb

    const big: number[] = []
    const mid: number[] = []
    const tiny: number[] = []

    for (let i = 0; i < cols; i++) {
      const x = x0 + i * cw
      const hr = (heightAt(x, m) + (noise3(i * 0.9, tz * 1.4, 9.1) - 0.5) * ch * 0.65) / ch
      const fu = floorHalf > 1 ? Math.abs(x - m.cx) / floorHalf : 9
      const top = Math.min(rowsMax - 1, Math.ceil(hr) + 3)

      for (let j = 0; j <= top; j++) {
        let v = -1
        if (hr > j - 0.12 && (j > 0 || hr > 0.5)) {
          v = clamp01((hr - j + 0.45) / 1.6)
        }
        if (j === 0 && fu < 1) {
          const fd = (dots ? 0.07 : 0.72) * (1 - Math.pow(fu, 3.2))
          if (fd > v) v = fd
        }
        const n = clamp01((noise3(i * 1.73, j * 1.37 + 20, tz) - 0.5) * 1.7 + 0.5)
        const y = yb - j * ch
        if (v < 0) {
          const over = j - hr
          if (j === 0 || over > 2.4 || hr < 0.55) continue
          if (dots) {
            if (n > 0.5 + over * 0.17) tiny.push(x, y, 0.28 * fade)
          } else if (nh(i, j, Math.floor(tz * 2.2)) > 0.974) {
            const di = N + ((i * 7 + j * 3) % DUST.length)
            ctx.globalAlpha = 0.26 * fade
            ctx.drawImage(
              baseAtlas,
              di * acw,
              0,
              acw,
              ach,
              x - acw / dpr / 2,
              y - ach / dpr / 2,
              acw / dpr,
              ach / dpr
            )
          }
          continue
        }

        let ga: number
        const accentMix = clamp01(smooth(0.45, 0.95, v) * (0.28 + 0.55 * energy))
        if (dots) {
          const share = 0.46 * Math.sqrt(v)
          if (n > 1 - share) {
            big.push(x, y)
            ga = 0.8
          } else if (n > 0.88 - share) {
            mid.push(x, y)
            ga = 0.3
          } else {
            tiny.push(x, y, (0.42 + 0.3 * v) * fade)
            ga = 0.05
          }
        } else {
          const idx = Math.min(N - 1, Math.floor((v * 0.78 + n * 0.22) * N))
          const baseAlpha = (0.2 + 0.72 * Math.pow(v, 1.3)) * fade
          const dx = x - acw / dpr / 2
          const dy = y - ach / dpr / 2
          const dw = acw / dpr
          const dh = ach / dpr
          ctx.globalAlpha = baseAlpha * (1 - accentMix * 0.45)
          ctx.drawImage(baseAtlas, idx * acw, 0, acw, ach, dx, dy, dw, dh)
          if (accentMix > 0.04) {
            ctx.globalAlpha = baseAlpha * accentMix
            ctx.drawImage(accentAtlas, idx * acw, 0, acw, ach, dx, dy, dw, dh)
          }
          ga = v * v * (0.5 + 0.45 * n)
        }

        const row = rowsMax - 1 - j
        if (row >= 0) {
          const o = (row * cols + i) * 4
          const glowBlend = clamp01(0.28 + 0.45 * accentMix)
          gd[o] = Math.round(bRgb[0] + (aRgb[0] - bRgb[0]) * glowBlend)
          gd[o + 1] = Math.round(bRgb[1] + (aRgb[1] - bRgb[1]) * glowBlend)
          gd[o + 2] = Math.round(bRgb[2] + (aRgb[2] - bRgb[2]) * glowBlend)
          gd[o + 3] = Math.round(255 * ga * fade)
        }
      }
    }

    if (dots) {
      ctx.fillStyle = "#dcdce2"
      const TAU = Math.PI * 2
      ctx.globalAlpha = fade
      ctx.beginPath()
      for (let k = 0; k < big.length; k += 2) {
        ctx.moveTo(big[k] + cw * 0.38, big[k + 1])
        ctx.arc(big[k], big[k + 1], cw * 0.38, 0, TAU)
      }
      ctx.fill()
      ctx.globalAlpha = 0.82 * fade
      ctx.beginPath()
      for (let k = 0; k < mid.length; k += 2) {
        ctx.moveTo(mid[k] + cw * 0.25, mid[k + 1])
        ctx.arc(mid[k], mid[k + 1], cw * 0.25, 0, TAU)
      }
      ctx.fill()
      const tr = cw * 0.12
      for (let k = 0; k < tiny.length; k += 3) {
        ctx.globalAlpha = tiny[k + 2]
        ctx.fillRect(tiny[k] - tr, tiny[k + 1] - tr, tr * 2, tr * 2)
      }
    }

    ctx.globalAlpha = 1
    gctx.putImageData(img, 0, 0)
    E.glowDirty = true
  }

  function launch(it: WordItem): void {
    const s = E.s
    const br = root.getBoundingClientRect()
    const r = it.el.getBoundingClientRect()
    if (!r.width || !br.width) {
      it.el.style.opacity = ""
      return
    }
    const left = r.left - br.left
    const top = r.top - br.top
    const cs = getComputedStyle(it.el)
    const fpx = parseFloat(cs.fontSize) || 15.5 * s
    const g = 2.15 * s
    const sw = Math.ceil(r.width / g) + 2
    const sh = Math.ceil(r.height / g) + 2
    samp.width = sw
    samp.height = sh
    sctx.setTransform(1 / g, 0, 0, 1 / g, 1, 1)
    sctx.font = `${cs.fontWeight} ${fpx}px ${cs.fontFamily}`
    const mt = sctx.measureText(it.text)
    const asc = mt.fontBoundingBoxAscent || fpx * 0.95
    const desc = mt.fontBoundingBoxDescent || fpx * 0.24
    sctx.textBaseline = "alphabetic"
    sctx.fillStyle = "#000000"
    sctx.fillText(it.text, 0, (r.height - (asc + desc)) / 2 + asc)
    const data = sctx.getImageData(0, 0, sw, sh).data

    let pts: number[] = []
    for (let py = 0; py < sh; py++) {
      for (let px = 0; px < sw; px++) {
        if (data[(py * sw + px) * 4 + 3] > 78) {
          pts.push(left + (px - 0.5) * g, top + (py - 0.5) * g)
        }
      }
    }

    const perWordCap = Math.min(44, Math.max(10, Math.round(r.width * 0.6)))
    const room = Math.max(8, Math.min(perWordCap, MAX_GRAINS - E.grains))
    if (pts.length / 2 > room) {
      const keep: number[] = []
      const n = pts.length / 2
      for (let k = 0; k < room; k++) {
        const q = Math.floor(((k + rnd()) / room) * n)
        keep.push(pts[q * 2], pts[q * 2 + 1])
      }
      pts = keep
    }

    const born = E.T + it.order * 0.08
    const m = moundParams()
    const grains: Grain[] = []
    const wcx = left + r.width / 2

    for (let k = 0; k < pts.length; k += 2) {
      const tx = pts[k]
      const ty = pts[k + 1]
      const sx = m.cx + gauss() * m.Wm * 0.35
      const hh = Math.max(4 * s, heightAt(sx, m))
      const sy = E.H - 7 * s - hh * (0.45 + 0.55 * rnd())
      const lead = (tx - left) / Math.max(1, r.width)
      const dist = Math.hypot(tx - sx, ty - sy)
      grains.push({
        sx,
        sy,
        tx,
        ty,
        cx: sx + (tx - sx) * (0.22 + 0.24 * rnd()) + gauss() * 6 * s,
        cy: ty + (sy - ty) * (0.04 + 0.14 * rnd()) + gauss() * 5 * s,
        t0: born + lead * 0.1 + rnd() * 0.22,
        dur: 0.2 + (dist / E.W) * 0.14 + rnd() * 0.08,
        jx: gauss() * 3.8 * s,
        jy: gauss() * 1.9 * s,
        w: 0.8 + rnd() * 0.3,
      })
    }

    E.grains += grains.length
    E.anims.push({ id: it.id, el: it.el, born, grains })
    E.spout = Math.min(1.25, E.spout + 0.48)
    E.lean += (clamp01((wcx - E.W / 2) / E.W + 0.5) - 0.5) * 0.025
  }

  function grainPos(g: Grain, t: number, out: number[]): number {
    const u = (t - g.t0) / g.dur
    if (u >= 1) {
      const k = 1 - Math.exp(-(t - g.t0 - g.dur) * 13)
      out[0] = g.tx + g.jx * (1 - k)
      out[1] = g.ty + g.jy * (1 - k)
      return 2
    }
    if (u <= 0) {
      out[0] = g.sx
      out[1] = g.sy
      return 0
    }
    const e = 1 - Math.pow(1 - Math.pow(u, 1.4), 2.3)
    const a = (1 - e) * (1 - e)
    const b = 2 * (1 - e) * e
    const c = e * e
    out[0] = a * g.sx + b * g.cx + c * (g.tx + g.jx)
    out[1] = a * g.sy + b * g.cy + c * (g.ty + g.jy)
    return 1
  }

  const pa = [0, 0]
  const pb = [0, 0]

  function drawGrains(): void {
    const s = E.s
    const T = E.T
    refreshColors()
    const aRgb = E.accentRgb
    ctx.lineWidth = Math.max(0.75, 0.9 * s)
    ctx.lineCap = "round"

    for (let wi = E.anims.length - 1; wi >= 0; wi--) {
      const w = E.anims[wi]
      const a = T - w.born
      const op = smooth(0.7, 0.92, a)
      const blur = 2.4 * s * (1 - smooth(0.82, 1.08, a))
      w.el.style.opacity = op.toFixed(3)
      w.el.style.filter = blur > 0.05 ? `blur(${blur.toFixed(2)}px)` : ""
      const dotFade = 1 - smooth(0.72, 0.94, a)

      if (a > 1.1) {
        w.el.style.opacity = ""
        w.el.style.filter = ""
        E.grains -= w.grains.length
        E.anims.splice(wi, 1)
        continue
      }

      for (let k = 0; k < w.grains.length; k++) {
        const g = w.grains[k]
        const st = grainPos(g, T, pa)
        if (st === 0) continue
        if (st === 1) {
          const u = clamp01((T - g.t0) / g.dur)
          const mix = 1 - smooth(0.15, 0.8, u)
          const r = Math.round(239 + (aRgb[0] - 239) * mix)
          const gr = Math.round(239 + (aRgb[1] - 239) * mix)
          const b = Math.round(239 + (aRgb[2] - 239) * mix)
          const grainColor = `rgb(${r} ${gr} ${b})`
          ctx.fillStyle = grainColor
          ctx.strokeStyle = grainColor

          grainPos(g, T - 0.012, pb)
          const dx = pa[0] - pb[0]
          const dy = pa[1] - pb[1]
          const sp = Math.hypot(dx, dy)
          if (sp > 1.5 * s) {
            ctx.globalAlpha = Math.min(0.26, 0.07 + sp / (28 * s))
            ctx.beginPath()
            ctx.moveTo(pb[0], pb[1])
            ctx.lineTo(pa[0], pa[1])
            ctx.stroke()
          }
          const z = 1.85 * s * g.w
          ctx.globalAlpha = 0.08
          ctx.beginPath()
          ctx.arc(pa[0], pa[1], z * 1.4, 0, Math.PI * 2)
          ctx.fill()
          ctx.globalAlpha = 0.92
          ctx.fillRect(pa[0] - z / 2, pa[1] - z / 2, z, z)
        } else {
          ctx.fillStyle = "#efefef"
          const z = 1.15 * s
          ctx.globalAlpha = 0.12 * dotFade
          ctx.beginPath()
          ctx.arc(pa[0], pa[1], z * 1.5, 0, Math.PI * 2)
          ctx.fill()
          ctx.globalAlpha = 0.9 * dotFade
          ctx.fillRect(pa[0] - z / 2, pa[1] - z / 2, z, z)
        }
      }
    }
    ctx.globalAlpha = 1
  }

  function frame(ts: number): void {
    E.raf = 0
    if (E.dead) return

    const dt = E.last ? Math.min(0.05, Math.max(0.001, (ts - E.last) / 1000)) : 1 / 60
    E.last = ts
    E.T += dt
    const T = E.T

    let target = 0
    if (phase === "listening") {
      target = liveLevel > 0 ? clamp01(liveLevel) : 0.14 + 0.06 * Math.sin(T * 2.3)
    } else if (phase === "processing") {
      target = 0.07 + 0.04 * Math.sin(T * 3.1)
    }

    const want = phase === "listening" || phase === "processing" ? 1 : 0
    if (E.reduced) {
      E.rise = want
      E.floorW = want
      E.L += (target - E.L) * Math.min(1, dt * 3)
      E.spout = 0
    } else {
      E.rise += (want - E.rise) * (1 - Math.exp(-dt * (want ? 5.5 : 4.5)))
      if (want) E.floorW += (1 - E.floorW) * (1 - Math.exp(-dt * 6))
      E.Lv += (240 * (target - E.L) - 20 * E.Lv) * dt
      E.L += E.Lv * dt
      E.spout *= Math.exp(-dt * 3.4)
      E.lean *= Math.exp(-dt * 2.5)
    }

    if (!want && E.rise < 0.004) {
      E.rise = 0
      E.floorW = 0
    }
    E.hover += ((T - E.hoverT < 0.25 ? 1 : 0) - E.hover) * (1 - Math.exp(-dt * 9))

    if (phase === "listening") {
      const sc = Math.floor(T - E.listenAt)
      if (sc !== E.secs) {
        E.secs = sc
        const mm = Math.floor(sc / 60)
        const ss = sc % 60
        statusText.textContent = `${mm}:${ss < 10 ? "0" : ""}${ss}`
      }
      statusDot.style.transform = `scale(${(E.reduced ? 1 : 1 + 0.35 * clamp01(E.L)).toFixed(3)})`
    } else if (phase === "processing") {
      statusDot.style.transform = `scale(${(E.reduced ? 1 : 1.12 + 0.2 * Math.sin(T * 4.6)).toFixed(3)})`
    } else {
      statusDot.style.transform = ""
    }

    if (E.wipe) {
      const w = E.wipe
      const n = w.els.length
      const a = T - w.t0
      for (let i = 0; i < n; i++) {
        const k = smooth(0, 1, (a - 0.3 * (i / Math.max(1, n - 1))) / 0.22)
        w.els[i].style.opacity = (1 - k).toFixed(3)
        w.els[i].style.filter = k > 0.01 ? `blur(${(3 * E.s * k).toFixed(2)}px)` : ""
      }
      if (a > 0.56) {
        E.wipe = null
        clearDomWords()
      }
    }

    ctx.setTransform(E.dpr, 0, 0, E.dpr, 0, 0)
    ctx.clearRect(0, 0, E.W, E.H)
    drawMound()
    if (E.anims.length) drawGrains()

    const busy =
      phase === "listening" ||
      phase === "processing" ||
      E.rise > 0 ||
      E.anims.length > 0 ||
      Boolean(E.wipe) ||
      E.hover > 0.01

    if (busy && !document.hidden) {
      E.raf = requestAnimationFrame(frame)
    } else {
      E.last = 0
    }
  }

  function kick(): void {
    if (!E.raf && !E.dead && !document.hidden) {
      E.raf = requestAnimationFrame(frame)
    }
  }

  function clearDomWords(): void {
    for (const w of E.anims) {
      w.el.style.opacity = ""
      w.el.style.filter = ""
    }
    E.anims.length = 0
    E.grains = 0
    textEl.replaceChildren()
    items = []
    currentText = ""
    placeholderEl.dataset.on = phase === "listening" ? "1" : "0"
  }

  function purgeAnimFor(id: number): void {
    for (let i = E.anims.length - 1; i >= 0; i--) {
      if (E.anims[i].id === id) {
        E.anims[i].el.style.opacity = ""
        E.anims[i].el.style.filter = ""
        E.grains -= E.anims[i].grains.length
        E.anims.splice(i, 1)
      }
    }
  }

  function isAnimating(id: number): boolean {
    return E.anims.some(a => a.id === id)
  }

  function morphWordEl(el: HTMLElement, fromOpacity = 0.45): void {
    if (E.reduced || typeof el.animate !== "function") return
    el.animate(
      [
        { opacity: fromOpacity, filter: "blur(1.8px)" },
        { opacity: 1, filter: "blur(0px)" },
      ],
      { duration: 180, easing: "cubic-bezier(0.22, 1, 0.36, 1)" }
    )
  }

  function alignMiddle(
    oldSlice: WordItem[],
    newSlice: string[]
  ): { oldToNew: Map<number, number>; newToOld: Map<number, number> } {
    const m = oldSlice.length
    const n = newSlice.length
    const oldToNew = new Map<number, number>()
    const newToOld = new Map<number, number>()
    if (m === 0 || n === 0 || m * n > 4096) return { oldToNew, newToOld }

    const dp = new Uint16Array((m + 1) * (n + 1))
    const stride = n + 1
    for (let i = m - 1; i >= 0; i--) {
      const oi = normalizeWord(oldSlice[i].text)
      for (let j = n - 1; j >= 0; j--) {
        if (oi === normalizeWord(newSlice[j])) {
          dp[i * stride + j] = 1 + dp[(i + 1) * stride + (j + 1)]
        } else {
          const a = dp[(i + 1) * stride + j]
          const b = dp[i * stride + (j + 1)]
          dp[i * stride + j] = a >= b ? a : b
        }
      }
    }

    let i = 0
    let j = 0
    while (i < m && j < n) {
      if (normalizeWord(oldSlice[i].text) === normalizeWord(newSlice[j])) {
        oldToNew.set(i, j)
        newToOld.set(j, i)
        i++
        j++
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
        i++
      } else {
        j++
      }
    }
    return { oldToNew, newToOld }
  }

  function renderWords(nextText: string, animateNew: boolean): void {
    if (nextText === currentText) return
    currentText = nextText

    const toks = nextText.split(/\s+/).filter(Boolean)
    if (toks.length === 0) {
      clearDomWords()
      return
    }

    const oldLen = items.length
    const newLen = toks.length

    // 1. Match common prefix (tolerant of casing/punctuation refinements)
    let p = 0
    while (p < oldLen && p < newLen) {
      if (items[p].text === toks[p] || normalizeWord(items[p].text) === normalizeWord(toks[p])) {
        p++
      } else {
        break
      }
    }

    // 2. Match common suffix so edits earlier in the sentence never touch later words
    let s = 0
    while (
      s < oldLen - p &&
      s < newLen - p &&
      (items[oldLen - 1 - s].text === toks[newLen - 1 - s] ||
        normalizeWord(items[oldLen - 1 - s].text) === normalizeWord(toks[newLen - 1 - s]))
    ) {
      s++
    }

    const prefixItems = items.slice(0, p)
    const middleOld = items.slice(p, oldLen - s)
    const suffixItems = s > 0 ? items.slice(oldLen - s) : []

    // Update kept prefix & suffix text in-place silently
    for (let i = 0; i < prefixItems.length; i++) {
      if (prefixItems[i].text !== toks[i]) {
        prefixItems[i].text = toks[i]
        prefixItems[i].el.textContent = toks[i]
      }
    }
    for (let i = 0; i < suffixItems.length; i++) {
      const ti = newLen - s + i
      if (suffixItems[i].text !== toks[ti]) {
        suffixItems[i].text = toks[ti]
        suffixItems[i].el.textContent = toks[ti]
      }
    }

    const midToks = toks.slice(p, newLen - s)
    const newlyAdded: WordItem[] = []

    // Fast path: pure tail append (no old words modified or removed) — append directly without touching existing DOM nodes
    if (middleOld.length === 0 && s === 0) {
      const nextItems = [...prefixItems]
      for (let i = 0; i < midToks.length; i++) {
        const tokIndex = p + i
        if (nextItems.length > 0) textEl.append(" ")
        const span = document.createElement("span")
        span.className = "composer-dune-word"
        span.textContent = midToks[i]
        const shouldFly = animateNew && !E.reduced && newLen - tokIndex <= 6
        if (shouldFly) span.style.opacity = "0"
        textEl.append(span)

        const item: WordItem = {
          id: nextId++,
          text: midToks[i],
          el: span,
          fly: shouldFly,
          order: newlyAdded.length,
        }
        nextItems.push(item)
        if (shouldFly) newlyAdded.push(item)
      }
      items = nextItems
    } else {
      // Align middle tokens via LCS so unchanged middle words remain steady and edits morph gently in place
      const { oldToNew, newToOld } = alignMiddle(middleOld, midToks)

      // Pair remaining unmatched old/new tokens within gaps between anchors for smooth in-place replacement
      const matchedPairs = new Map<number, number>() // newIdx -> oldIdx
      let lastMatchedNew = -1
      for (const [ni, oi] of newToOld.entries()) {
        matchedPairs.set(ni, oi)
        if (ni > lastMatchedNew) lastMatchedNew = ni
      }

      const usedOld = new Set(oldToNew.keys())
      let oiCursor = 0
      for (let ni = 0; ni < midToks.length; ni++) {
        if (matchedPairs.has(ni)) {
          oiCursor = matchedPairs.get(ni)! + 1
          continue
        }
        // Only pair with an unused old slot before the next matched old anchor
        let nextAnchorOld = middleOld.length
        for (let k = ni + 1; k < midToks.length; k++) {
          if (newToOld.has(k)) {
            nextAnchorOld = newToOld.get(k)!
            break
          }
        }
        while (oiCursor < nextAnchorOld && usedOld.has(oiCursor)) oiCursor++
        if (oiCursor < nextAnchorOld) {
          matchedPairs.set(ni, oiCursor)
          usedOld.add(oiCursor)
          oiCursor++
        }
      }

      // Purge animations for any dropped old middle items
      for (let i = 0; i < middleOld.length; i++) {
        if (!usedOld.has(i)) purgeAnimFor(middleOld[i].id)
      }

      // Remove DOM nodes after the preserved prefix
      const keepBoundary = p > 0 ? prefixItems[p - 1].el : null
      if (keepBoundary) {
        while (keepBoundary.nextSibling) keepBoundary.nextSibling.remove()
      } else {
        textEl.replaceChildren()
      }

      const nextItems = [...prefixItems]
      const appendItem = (item: WordItem): void => {
        if (nextItems.length > 0) textEl.append(" ")
        textEl.append(item.el)
        nextItems.push(item)
      }

      // Only words appended past all existing/matched words when there is no suffix fly out from the mound
      const lastOldBound = Math.max(
        lastMatchedNew,
        matchedPairs.size > 0 ? Math.max(...matchedPairs.keys()) : -1
      )

      const toMorph: { el: HTMLElement; fromOpacity: number }[] = []

      for (let ni = 0; ni < midToks.length; ni++) {
        const tokIndex = p + ni
        const nextTok = midToks[ni]
        const reusedIdx = matchedPairs.get(ni)
        if (reusedIdx !== undefined) {
          const item = middleOld[reusedIdx]
          if (item.text !== nextTok) {
            const sameNorm = normalizeWord(item.text) === normalizeWord(nextTok)
            item.text = nextTok
            item.el.textContent = nextTok
            if (!sameNorm && !isAnimating(item.id)) {
              toMorph.push({ el: item.el, fromOpacity: 0.45 })
            }
          }
          appendItem(item)
          continue
        }

        const span = document.createElement("span")
        span.className = "composer-dune-word"
        span.textContent = nextTok
        const isTailAddition = s === 0 && ni > lastOldBound && tokIndex >= oldLen
        const shouldFly = animateNew && !E.reduced && isTailAddition && newLen - tokIndex <= 6
        if (shouldFly) {
          span.style.opacity = "0"
        } else if (animateNew) {
          toMorph.push({ el: span, fromOpacity: 0 })
        }

        const item: WordItem = {
          id: nextId++,
          text: nextTok,
          el: span,
          fly: shouldFly,
          order: newlyAdded.length,
        }
        appendItem(item)
        if (shouldFly) newlyAdded.push(item)
      }

      for (const item of suffixItems) {
        appendItem(item)
      }
      items = nextItems

      for (const m of toMorph) {
        morphWordEl(m.el, m.fromOpacity)
      }
    }

    placeholderEl.dataset.on = "0"
    textEl.scrollTop = textEl.scrollHeight

    if (newlyAdded.length > 0) {
      measure()
      for (const it of newlyAdded) {
        if (!E.seen.has(it.id)) {
          E.seen.add(it.id)
          launch(it)
        }
      }
    }

    if (E.seen.size > 4000) {
      E.seen = new Set(items.map(it => it.id))
    }
    kick()
  }

  const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null
  ro?.observe(root)

  const onVis = (): void => {
    if (!document.hidden) {
      E.last = 0
      kick()
    }
  }
  document.addEventListener("visibilitychange", onVis)

  const onMq = (): void => {
    E.reduced = Boolean(mq?.matches)
    if (E.reduced) {
      for (const w of E.anims) {
        w.el.style.opacity = ""
        w.el.style.filter = ""
      }
      E.anims.length = 0
      E.grains = 0
    }
    kick()
  }
  mq?.addEventListener?.("change", onMq)

  const onMove = (ev: PointerEvent): void => {
    if (phase === "idle" && E.rise <= 0.01) return
    const r = root.getBoundingClientRect()
    E.px = ev.clientX - r.left
    if (ev.clientY - r.top > r.height * 0.35) {
      E.hoverT = E.T
    }
    kick()
  }
  field.addEventListener("pointermove", onMove)

  return {
    setPhase(nextPhase: ComposerDunePhase): void {
      if (nextPhase === phase) return
      phase = nextPhase

      if (nextPhase === "idle") {
        delete field.dataset.voiceDune
        liveLevel = 0
        if (!E.wipe) clearDomWords()
      } else {
        field.dataset.voiceDune = nextPhase
        if (nextPhase === "listening") {
          E.listenAt = E.T
          E.secs = 0
          statusText.textContent = "0:00"
          if (E.rise < 0.01) E.floorW = 0
          E.spout = Math.max(E.spout, 0.35)
          placeholderEl.dataset.on = items.length === 0 ? "1" : "0"
        } else {
          statusText.textContent = processingLabel
          placeholderEl.dataset.on = "0"
        }
      }
      measure()
      kick()
    },

    setText(text: string): void {
      renderWords(text, phase !== "idle")
    },

    setLevel(level: number): void {
      liveLevel = clamp01(level)
    },

    clear(animate = true): void {
      if (!animate || E.reduced || items.length === 0) {
        clearDomWords()
        return
      }
      for (const w of E.anims) {
        w.el.style.opacity = ""
        w.el.style.filter = ""
      }
      E.anims.length = 0
      E.grains = 0
      E.wipe = {
        t0: E.T,
        els: items.map(it => it.el),
      }
      kick()
    },

    destroy(): void {
      E.dead = true
      cancelAnimationFrame(E.raf)
      ro?.disconnect()
      document.removeEventListener("visibilitychange", onVis)
      mq?.removeEventListener?.("change", onMq)
      field.removeEventListener("pointermove", onMove)
      delete field.dataset.voiceDune
      root.remove()
    },
  }
}
