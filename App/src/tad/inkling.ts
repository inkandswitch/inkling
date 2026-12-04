/// <reference types="vite/client" />
/**
 * What Talk & Draw knows about Inkling (the counterpart of Patchwork's tad.ts):
 *
 * - `describeScene()`: the scene as compact text — every handle, gizmo, token, wire and
 *   stroke group with ids, positions (IMAGE px), values and locks. Screenshots show what
 *   things look like; this says exactly where they are and how they're wired.
 * - `source`: Inkling's own source code (bundled as raw text), READ-ONLY: ls / read / grep.
 *
 * Deliberately, nothing here can change Inkling: the agent acts only through touches
 * (input.ts), exactly like a person at the iPad.
 *
 * Image px vs screen px: everything the model sees and says is image px; `scale` maps
 * screen → image (image = screen * scale). Inkling's own coordinates are screen px.
 */
import { Root } from "../app/Root"
import * as constraints from "../app/Constraints"
import { Constraint, Variable } from "../app/Constraints"
import { GameObject } from "../app/GameObject"
import Handle, { aCanonicalHandle } from "../app/ink/Handle"
import { aStroke } from "../app/ink/Stroke"
import StrokeGroup, { aStrokeGroup } from "../app/ink/StrokeGroup"
import Lead, { aLead } from "../app/ink/Lead"
import Gizmo, { aGizmo } from "../app/meta/Gizmo"
import Vec from "../lib/vec"
import { normalizeAngle } from "../lib/math"
import NumberToken from "../app/meta/NumberToken"
import LinearToken, { aLinearToken } from "../app/meta/LinearToken"
import PropertyPicker, { aPropertyPicker } from "../app/meta/PropertyPicker"
import { aWire } from "../app/meta/Wire"
import Token from "../app/meta/Token"
import MetaToggle, { aMetaToggle } from "../app/gui/MetaToggle"
import { boundingBoxFromStrokes } from "../lib/bounding_box"
import type { Position } from "../lib/types"

let scale = 1
export function setScale(s: number) {
  scale = s
}
export function getScale() {
  return scale
}

const r = (n: number) => Math.round(n)
const r1 = (n: number) => Math.round(n * 10) / 10
/** screen px → image px, as "(x,y)" */
const P = (p: Position) => `(${r(p.x * scale)},${r(p.y * scale)})`

function bboxText(points: Position[]) {
  if (points.length === 0) return "(empty)"
  const b = boundingBoxFromStrokes([points])
  return `bbox ${P({ x: b.minX, y: b.minY })}-${P({ x: b.maxX, y: b.maxY })}`
}

function lockText(v: Variable) {
  return v.isLocked ? "LOCKED" : "free"
}

/** Degrees in (-180, 180] (the solver's angles wind past ±360 as things spin). */
function deg(radians: number) {
  let d = ((radians * 180) / Math.PI) % 360
  if (d > 180) d -= 360
  if (d <= -180) d += 360
  return r1(d)
}

/** "H3" for a handle, with what it's part of. */
function handleRef(h: Handle | undefined) {
  if (!h) return "?"
  return `H${h.canonicalInstance.id}`
}

function connectionText(c: any): string {
  const o = c.obj
  if (o instanceof Gizmo) return `G${o.id}.${c.variableId === "distance" ? "length" : "angle"}`
  if (o instanceof PropertyPicker) return `P${o.id}`
  if (o instanceof NumberToken) return `N${o.id}`
  return "?"
}

/** Who owns a number token: a linear token's slot, or nobody. */
function numberRole(n: NumberToken) {
  const lt = n.parent
  if (lt instanceof LinearToken) {
    const slot = lt.m === n ? "m" : lt.x === n ? "x" : lt.b === n ? "b" : lt.y === n ? "y" : "?"
    return ` (slot ${slot} of L${lt.id})`
  }
  return ""
}

function tokenBox(t: Token) {
  return `at ${P(t.position)} size ${r(t.width * scale)}x${r(t.height * scale)}`
}

/** The scene as text, in image px. */
/**
 * Whether a gizmo is "angry" (drawn red): the solver's length/angle for it disagree with where its
 * handles actually are — the test Inkling itself uses (Gizmo.render).
 */
export function gizmoStrain(g: Gizmo): { strained: boolean; lengthOff: number; angleOffDeg: number } | null {
  const hs = g.handles
  if (!hs) return null
  const a = hs.a.position
  const b = hs.b.position
  const realLength = Vec.dist(a, b)
  const lengthOff = Math.abs(g.distance.value - realLength)
  // (Wrap-aware, like Gizmo.render: 359.99° and 0.01° are 0.02° apart, not 360°.)
  const rawAngleOff = Math.abs(normalizeAngle(g.angleInRadians.value) - normalizeAngle(Vec.angle(Vec.sub(b, a))))
  const angleOff = Math.min(rawAngleOff, 2 * Math.PI - rawAngleOff)
  return { strained: lengthOff / 50 + angleOff * 10 > 1, lengthOff, angleOffDeg: (angleOff * 180) / Math.PI }
}

function strainText(g: Gizmo): string {
  const s = gizmoStrain(g)
  if (!s?.strained) return ""
  const bits = [s.lengthOff > 2 && `length off by ${Math.round(s.lengthOff * getScale())}px`, s.angleOffDeg > 1 && `angle off by ${Math.round(s.angleOffDeg)}°`].filter(Boolean)
  return ` — ⚠ STRAINED (red${bits.length ? ": " + bits.join(", ") : ""})`
}

/** Stable ids for strokes (Inkling's strokes have none), so "S3" means the same stroke each time. */
const strokeIds = new WeakMap<object, number>()
let nextStrokeId = 1
export function strokeId(s: object): number {
  let id = strokeIds.get(s)
  if (id === undefined) strokeIds.set(s, (id = nextStrokeId++))
  return id
}

/** A loose stroke for the agent: its ends, whether it closes on itself, and its corners. */
function strokeText(s: { points: Position[] }): string {
  const id = strokeId(s)
  const pts = s.points
  if (pts.length < 2) return `S${id}: (empty)`
  const a = pts[0]
  const b = pts[pts.length - 1]
  let length = 0
  for (let i = 1; i < pts.length; i++) length += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y)
  const closed = Math.hypot(a.x - b.x, a.y - b.y) < Math.max(25, length * 0.06)
  const corners = strokeCorners(pts)
  return `S${id}: from ${P(a)} to ${P(b)}${closed ? " (closed: ends meet)" : ""}, ~${Math.round(length * getScale())}px long${corners.length ? `, corners at ${corners.map(P).join(" ")}` : ", no corners"}`
}

/** Where a stroke turns sharply (more than ~55°): its corners, where it would split naturally. */
export function strokeCorners(points: Position[]): Position[] {
  // Resample to even spacing, so the turn is measured over the same distance everywhere.
  const step = 6
  const even: Position[] = [points[0]]
  let carry = 0
  for (let i = 1; i < points.length; i++) {
    const p = points[i - 1]
    const q = points[i]
    const d = Math.hypot(q.x - p.x, q.y - p.y)
    let t = step - carry
    while (t <= d) {
      even.push({ x: p.x + ((q.x - p.x) * t) / d, y: p.y + ((q.y - p.y) * t) / d })
      t += step
    }
    carry = (carry + d) % step
  }
  const k = 3 // compare directions ~18px before and after
  const turns: { i: number; turn: number }[] = []
  for (let i = k; i < even.length - k; i++) {
    const a1 = Math.atan2(even[i].y - even[i - k].y, even[i].x - even[i - k].x)
    const a2 = Math.atan2(even[i + k].y - even[i].y, even[i + k].x - even[i].x)
    let turn = Math.abs(a2 - a1)
    if (turn > Math.PI) turn = 2 * Math.PI - turn
    if (turn > (55 * Math.PI) / 180) turns.push({ i, turn })
  }
  // One corner per sharp bend: the sharpest point of each run.
  const corners: Position[] = []
  let run: { i: number; turn: number }[] = []
  const flush = () => {
    if (run.length) corners.push(even[run.reduce((m, r) => (r.turn > m.turn ? r : m)).i])
    run = []
  }
  for (const t of turns) {
    if (run.length && t.i - run[run.length - 1].i > k) flush()
    run.push(t)
  }
  flush()
  return corners
}

export function describeScene(): string {
  const root = Root.current
  const out: string[] = []
  out.push(
    `Mode: ${MetaToggle.active ? "META (constructing: gizmos, handles, tokens and wires are visible)" : "INK (drawing/playing: the meta layer is hidden)"}.` +
      ` Viewport ${r(window.innerWidth * scale)}x${r(window.innerHeight * scale)} image px.`,
  )
  const toggles = root.findAll({ what: aMetaToggle, recursive: false })
  for (const t of toggles) out.push(`The bulb (meta toggle) is at ${P(t.position)}; a finger TAP on it toggles meta mode.`)

  // Handles: only canonical ones are "real" points; absorbed ones are merged into them.
  const handles = root.findAll({ what: aCanonicalHandle })
  if (handles.length) {
    out.push(`\nHandles (${handles.length}; merged handles listed under the one they merged into):`)
    for (const h of handles) {
      const bits = [`H${h.id} ${P(h.position)}`]
      if (h.hasPin) bits.push("PINNED")
      if (h.absorbedHandles.size) bits.push(`merged: ${[...h.absorbedHandles].map((a) => `H${a.id}`).join(",")}`)
      const owners: string[] = []
      for (const x of [h, ...h.absorbedHandles]) {
        if (x.parent instanceof StrokeGroup) owners.push("end of a stroke group")
        if (x.parent instanceof Lead) owners.push("a lead (pen tip that traces ink)")
      }
      if (owners.length) bits.push(`(${[...new Set(owners)].join(", ")})`)
      out.push("  " + bits.join(" "))
    }
  }

  const gizmos = root.findAll({ what: aGizmo })
  const strainedNow = gizmos.filter((g) => gizmoStrain(g)?.strained)
  if (strainedNow.length) {
    out.push(
      `\n⚠ ${strainedNow.length} STRAINED gizmo(s), drawn RED: ${strainedNow.map((g) => "G" + g.id).join(", ")}. The solver can't satisfy all the constraints at once (something is over-constrained: conflicting locks, pins or wires), so it is relaxing them. Fix it: find the lock/pin/wire that fights the others and remove it (see "Keep the solver happy").`,
    )
  }
  if (gizmos.length) {
    out.push(`\nGizmos (a rod between two handles; length and angle can each be locked; angle in degrees, 0 = pointing right, positive = clockwise on screen):`)
    for (const g of gizmos) {
      const hs = g.handles
      if (!hs) continue
      out.push(
        `  G${g.id}: ${handleRef(hs.a)}→${handleRef(hs.b)} length ${r1(g.distance.value * scale)} ${lockText(g.distance)}, angle ${deg(g.angleInRadians.value)}° ${lockText(g.angleInRadians)}, center ${P(g.center)}${strainText(g)}`,
      )
    }
  }

  const groups = root.findAll({ what: aStrokeGroup })
  if (groups.length) {
    out.push(`\nStroke groups (ink attached to two handles; it moves/stretches with them):`)
    for (const sg of groups) {
      out.push(`  ${sg.strokes.length} stroke(s) between ${handleRef(sg.a)} and ${handleRef(sg.b)}, ${bboxText(sg.strokes.flatMap((s) => s.points))}`)
    }
  }

  const strokes = root.findAll({ what: aStroke, recursive: false })
  if (strokes.length) {
    out.push(
      `\nLoose ink strokes: ${strokes.length}, ${bboxText(strokes.flatMap((s) => s.points))} (a finger tap on a stroke in meta mode gives it handles; one resting finger + a tap SPLITS it there):`,
    )
    for (const s of strokes.slice(0, 24)) out.push("  " + strokeText(s))
    if (strokes.length > 24) out.push(`  … and ${strokes.length - 24} more`)
  }

  const leads = root.findAll({ what: aLead })
  if (leads.length) out.push(`\nLeads (pen tips that leave a trail of ink as their handle moves): ${leads.map((l) => `on ${handleRef(l.handle)} ${P(l.handle.position)}`).join(", ")}`)

  const linears = root.findAll({ what: aLinearToken })
  const pickers = root.findAll({ what: aPropertyPicker })
  const numbers = root.findAll({ what: (g: GameObject) => (g instanceof NumberToken ? g : null) })
  if (linears.length || pickers.length || numbers.length) {
    out.push(`\nTokens (boxes; positions are top-left corners):`)
    for (const p of pickers) {
      out.push(`  P${p.id}: "${p.propertyName === "distance" ? "length" : "angle"}" property picker, value ${r1(p.variable.value * (p.propertyName === "distance" ? scale : 1))} ${lockText(p.variable)}, ${tokenBox(p)}`)
    }
    for (const n of numbers) {
      out.push(`  N${n.id}: number ${n.variable.value.toFixed(2)} ${lockText(n.variable)}${numberRole(n)}, ${tokenBox(n)}`)
    }
    for (const l of linears) {
      out.push(`  L${l.id}: linear formula  y = m × x + b  with m=N${l.m.id} x=N${l.x.id} b=N${l.b.id} y=N${l.y.id}, ${tokenBox(l)}`)
    }
  }

  const wires = root.findAll({ what: aWire })
  if (wires.length) {
    out.push(`\nWires (each makes its two ends equal):`)
    for (const w of wires) {
      const s = w.serialize()
      const a = (w as any).a
      const b = (w as any).b
      out.push(`  ${a ? connectionText(a) : "?"} — ${b ? connectionText(b) : s.toPosition ? `dangling at ${P(s.toPosition)}` : "?"}`)
    }
  }

  const pins = [...Constraint.all].filter((c) => c instanceof constraints.Pin).length
  out.push(`\n${Constraint.all.size} constraints in all (${pins} pins), ${Variable.all.size} variables.`)
  if (root.children.size <= toggles.length + 1) out.push("The canvas is otherwise empty.")
  return out.join("\n")
}

/** What's under a point (screen px), nearest first — for step reports. */
export function describeAt(p: Position): string {
  const root = Root.current
  const h = root.find({ what: aCanonicalHandle, near: p, tooFar: 40 })
  if (h) return `handle H${h.id}`
  const g = root.find({ what: aGizmo, that: (g) => g.centerDistanceToPoint(p) < 50 })
  if (g) return `center of gizmo G${g.id}`
  const t = root.find({ what: (x: GameObject) => (x instanceof Token ? x : null), near: p })
  if (t) return `token ${t instanceof PropertyPicker ? "P" : t instanceof LinearToken ? "L" : "N"}${t.id}`
  const sg = root.find({ what: aStrokeGroup, near: p, tooFar: 20 })
  if (sg) return "a stroke group"
  const s = root.find({ what: aStroke, near: p, tooFar: 20 })
  if (s) return "an ink stroke"
  return "empty space"
}

// ---- source ----------------------------------------------------------------------

// Inkling's own code, as raw text (lazy: fetched only when the agent reads it).
const files = import.meta.glob(["/src/**/*.ts", "/style.css", "/index.html"], {
  query: "?raw",
  import: "default",
}) as Record<string, () => Promise<string>>

const MAX_LINE = 400

export const source = {
  ls(prefix = ""): string[] {
    return Object.keys(files)
      .filter((p) => p.startsWith(prefix.startsWith("/") ? prefix : "/" + prefix) || p.includes(prefix))
      .sort()
  },
  async text(path: string): Promise<string> {
    const key = files[path] ? path : Object.keys(files).find((k) => k.endsWith("/" + path.replace(/^\/+/, "")) || k === "/" + path)
    if (!key) throw new Error(`no such file: ${path} (use ls)`)
    return files[key]()
  },
  async lines(path: string, start = 1, end = start + 299): Promise<string> {
    const lines = (await this.text(path)).split("\n")
    const s = Math.max(1, start)
    const e = Math.min(lines.length, end)
    const body = lines
      .slice(s - 1, e)
      .map((l, i) => `${String(s + i).padStart(5)}  ${l.length > MAX_LINE ? l.slice(0, MAX_LINE) + ` … [${l.length - MAX_LINE} more chars]` : l}`)
      .join("\n")
    return `${path} lines ${s}-${e} of ${lines.length}\n${body}`
  },
  async grep(pattern: string, max = 80): Promise<string[]> {
    const re = new RegExp(pattern, "i")
    const hits: string[] = []
    for (const path of Object.keys(files).sort()) {
      const lines = (await files[path]()).split("\n")
      for (let i = 0; i < lines.length && hits.length < max; i++) {
        if (re.test(lines[i])) hits.push(`${path}:${i + 1}: ${lines[i].trim().slice(0, 200)}`)
      }
    }
    return hits
  },
}
