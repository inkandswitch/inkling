/**
 * Making the agent's hands move like a person's: no ruler-straight lines, no constant
 * speeds, no teleporting.
 *
 * - humanizePath: a stroke a person would draw through the given points — resampled,
 *   with a slight bow and a low-frequency wobble that taper to zero at both ends, so
 *   endpoints stay exactly where the model asked (that's what matters to Inkling:
 *   handles merge within ~20 px).
 * - timePath: when each point is reached — speeding up from rest, slowing into the end,
 *   and slowing down through tight curves.
 * - arcPath: how a lifted hand travels between places (a gentle arc, eased).
 *
 * All in screen px; pure functions (randomness is injectable for tests).
 */
import type { Pt } from "./pen"

export type Rnd = () => number

function length(path: readonly Pt[]): number {
  let L = 0
  for (let i = 1; i < path.length; i++) L += Math.hypot(path[i].x - path[i - 1].x, path[i].y - path[i - 1].y)
  return L
}

/** Points every `step` px along the polyline (always including both ends). */
export function resampleEvery(path: readonly Pt[], step: number): Pt[] {
  if (path.length < 2) return path.map((p) => ({ ...p }))
  const out: Pt[] = [{ ...path[0] }]
  let carry = 0
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1]
    const b = path[i]
    const seg = Math.hypot(b.x - a.x, b.y - a.y)
    let d = step - carry
    while (d <= seg) {
      const t = d / seg
      out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t })
      d += step
    }
    carry = seg - (d - step)
  }
  const last = path[path.length - 1]
  const end = out[out.length - 1]
  if (Math.hypot(end.x - last.x, end.y - last.y) > 0.01) out.push({ ...last })
  return out
}

/**
 * A smooth curve through the points (centripetal Catmull-Rom): the model gives a few
 * points along a curve, and a hand draws the curve, not a polygon. Keeps every point.
 */
export function smoothThrough(points: readonly Pt[], step = 4): Pt[] {
  if (points.length < 3) return points.map((p) => ({ ...p }))
  const P = [points[0], ...points, points[points.length - 1]]
  const out: Pt[] = [{ ...points[0] }]
  const tj = (a: Pt, b: Pt) => Math.sqrt(Math.max(1e-6, Math.hypot(b.x - a.x, b.y - a.y)))
  for (let i = 1; i < P.length - 2; i++) {
    const [p0, p1, p2, p3] = [P[i - 1], P[i], P[i + 1], P[i + 2]]
    const t1 = tj(p0, p1)
    const t2 = t1 + tj(p1, p2)
    const t3 = t2 + tj(p2, p3)
    const n = Math.max(1, Math.ceil(Math.hypot(p2.x - p1.x, p2.y - p1.y) / step))
    for (let k = 1; k <= n; k++) {
      const t = t1 + ((t2 - t1) * k) / n
      const lerp = (a: Pt, b: Pt, ta: number, tb: number) => {
        const w = tb === ta ? 0 : (t - ta) / (tb - ta)
        return { x: a.x + (b.x - a.x) * w, y: a.y + (b.y - a.y) * w }
      }
      const A1 = lerp(p0, p1, 0, t1)
      const A2 = lerp(p1, p2, t1, t2)
      const A3 = lerp(p2, p3, t2, t3)
      const B1 = lerp(A1, A2, 0, t2)
      const B2 = lerp(A2, A3, t1, t3)
      out.push(lerp(B1, B2, t1, t2))
    }
  }
  return out
}

/** smoothThrough, but sharp corners (turns over ~50°) stay corners, as when a person draws a house. */
export function smoothKeepingCorners(points: readonly Pt[]): Pt[] {
  if (points.length < 3) return points.map((p) => ({ ...p }))
  const out: Pt[] = []
  let run: Pt[] = [points[0]]
  for (let i = 1; i < points.length; i++) {
    run.push(points[i])
    if (i < points.length - 1) {
      const a = points[i - 1], b = points[i], c = points[i + 1]
      const a1 = Math.atan2(b.y - a.y, b.x - a.x)
      const a2 = Math.atan2(c.y - b.y, c.x - b.x)
      const turn = Math.abs(Math.atan2(Math.sin(a2 - a1), Math.cos(a2 - a1)))
      if (turn > (50 * Math.PI) / 180) {
        out.push(...(out.length ? smoothThrough(run).slice(1) : smoothThrough(run)))
        run = [points[i]]
      }
    }
  }
  out.push(...(out.length ? smoothThrough(run).slice(1) : smoothThrough(run)))
  return out
}

export interface HumanizeOptions {
  /** Peak wobble in px (default 1.4). */
  wobble?: number
  /** Peak bow of the whole stroke as a fraction of its length (default 0.025, capped at 7 px). */
  bow?: number
  rnd?: Rnd
}

/**
 * A hand-drawn version of `points`: same endpoints, slightly bowed and wobbly in between.
 * Short strokes (taps that barely move) are left alone.
 */
export function humanizePath(points: readonly Pt[], opts: HumanizeOptions = {}): Pt[] {
  const rnd = opts.rnd ?? Math.random
  const L = length(points)
  if (points.length < 2 || L < 12) return points.map((p) => ({ ...p }))
  const path = resampleEvery(smoothKeepingCorners(points), 3)
  const PL = length(path) || 1 // the smoothed curve is longer than the model's polygon
  const amp = opts.wobble ?? 1.4
  const bow = Math.min(7, L * (opts.bow ?? 0.025)) * (rnd() < 0.5 ? -1 : 1)
  // Two slow sines (a hand drifting) + a whisper of tremor.
  const f1 = Math.max(0.6, L / 220) * (0.8 + rnd() * 0.4)
  const f2 = Math.max(1.3, L / 90) * (0.8 + rnd() * 0.4)
  const p1 = rnd() * Math.PI * 2
  const p2 = rnd() * Math.PI * 2
  const out: Pt[] = []
  let s = 0
  for (let i = 0; i < path.length; i++) {
    if (i > 0) s += Math.hypot(path[i].x - path[i - 1].x, path[i].y - path[i - 1].y)
    const u = Math.min(1, s / PL) // 0..1 along the stroke
    // Direction of travel here, and its normal.
    const a = path[Math.max(0, i - 1)]
    const b = path[Math.min(path.length - 1, i + 1)]
    const dl = Math.hypot(b.x - a.x, b.y - a.y) || 1
    const nx = -(b.y - a.y) / dl
    const ny = (b.x - a.x) / dl
    const taper = Math.pow(Math.max(0, Math.sin(Math.PI * u)), 0.8) // 0 at both ends
    const wob = amp * (0.65 * Math.sin(2 * Math.PI * f1 * u + p1) + 0.35 * Math.sin(2 * Math.PI * f2 * u + p2))
    const tremor = (rnd() - 0.5) * 0.4
    const off = (bow * 4 * u * (1 - u) + wob * taper + tremor * taper)
    out.push({ x: path[i].x + nx * off, y: path[i].y + ny * off })
  }
  out[0] = { ...points[0] }
  out[out.length - 1] = { ...points[points.length - 1] }
  // Never hand Inkling a NaN: fall back to the exact path.
  if (out.some((p) => !Number.isFinite(p.x) || !Number.isFinite(p.y))) return resampleEvery(points, 3)
  return out
}

/**
 * Times (ms from the start) at which a hand reaches each point of `path`, totalling
 * `totalMs`: a smooth start and stop, and slower through sharp turns, like a person.
 */
export function timePath(path: readonly Pt[], totalMs: number): number[] {
  const n = path.length
  if (n < 2) return path.map(() => 0)
  const L = length(path)
  const costs: number[] = [0]
  let s = 0
  for (let i = 1; i < n; i++) {
    const seg = Math.hypot(path[i].x - path[i - 1].x, path[i].y - path[i - 1].y)
    s += seg
    const u = L > 0 ? s / L : 1
    // Speed envelope: ramps over the first and last ~15%.
    const ramp = Math.min(1, Math.min(u, 1 - u) / 0.15)
    const env = 0.35 + 0.65 * Math.sin((Math.PI / 2) * Math.max(0, ramp))
    // Turning angle at this point slows the hand down.
    // (Measured over a few points either side: paths are finely resampled.)
    let turn = 0
    const k = 4
    if (i >= 1 && i < n - 1) {
      const p0 = path[Math.max(0, i - k)]
      const p2 = path[Math.min(n - 1, i + k)]
      const a1 = Math.atan2(path[i].y - p0.y, path[i].x - p0.x)
      const a2 = Math.atan2(p2.y - path[i].y, p2.x - path[i].x)
      turn = Math.abs(Math.atan2(Math.sin(a2 - a1), Math.cos(a2 - a1)))
    }
    const speed = env / (1 + turn * 2.5)
    costs.push(costs[i - 1] + seg / Math.max(0.05, speed))
  }
  const total = costs[n - 1] || 1
  return costs.map((c) => (c / total) * totalMs)
}

/** A lifted hand travelling from a to b: a gentle arc (bulging 6–12% of the distance). */
export function arcPath(a: Pt, b: Pt, rnd: Rnd = Math.random): Pt[] {
  const d = Math.hypot(b.x - a.x, b.y - a.y)
  if (d < 4) return [{ ...a }, { ...b }]
  const nx = -(b.y - a.y) / d
  const ny = (b.x - a.x) / d
  const bulge = d * (0.06 + rnd() * 0.06) * (rnd() < 0.5 ? -1 : 1)
  const c = { x: (a.x + b.x) / 2 + nx * bulge, y: (a.y + b.y) / 2 + ny * bulge }
  const steps = Math.max(2, Math.ceil(d / 6))
  const out: Pt[] = []
  for (let i = 0; i <= steps; i++) {
    const t = i / steps
    const mt = 1 - t
    out.push({ x: mt * mt * a.x + 2 * mt * t * c.x + t * t * b.x, y: mt * mt * a.y + 2 * mt * t * c.y + t * t * b.y })
  }
  return out
}

/** A natural duration for a path in ms at `pxPerSec` (with a floor). */
export function naturalMs(path: readonly Pt[], pxPerSec: number, minMs = 140): number {
  return Math.max(minMs, (length(path) / pxPerSec) * 1000)
}

export { length as pathLength }
