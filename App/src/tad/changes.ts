/**
 * What a gesture CHANGED, in words — so the agent knows whether its tap pinned the handle,
 * its pencil drag made a gizmo (and exactly where the handles landed), its wire connected,
 * or nothing happened at all. Recorded when a contact goes down, compared when it lifts.
 *
 * Positions are image px (see inkling.ts setScale).
 */
import { Root } from "../app/Root"
import { Constraint, Pin } from "../app/Constraints"
import { aCanonicalHandle } from "../app/ink/Handle"
import { aStroke } from "../app/ink/Stroke"
import { aStrokeGroup } from "../app/ink/StrokeGroup"
import { aLead } from "../app/ink/Lead"
import { aGizmo } from "../app/meta/Gizmo"
import NumberToken from "../app/meta/NumberToken"
import LinearToken, { aLinearToken } from "../app/meta/LinearToken"
import PropertyPicker, { aPropertyPicker } from "../app/meta/PropertyPicker"
import Token from "../app/meta/Token"
import { aWire } from "../app/meta/Wire"
import MetaToggle from "../app/gui/MetaToggle"
import type { GameObject } from "../app/GameObject"
import { getScale, gizmoStrain } from "./inkling"

interface HandleState {
  x: number
  y: number
  pinned: boolean
  merged: number[]
}
interface GizmoState {
  a: number
  b: number
  length: number
  lengthLocked: boolean
  angleLocked: boolean
}

export interface SceneState {
  meta: boolean
  handles: Map<number, HandleState>
  gizmos: Map<number, GizmoState>
  numbers: Map<number, { value: number; locked: boolean }>
  /** Top-level tokens (pickers, numbers, formulas) and where they are, to report moves. */
  tokenPos: Map<string, { x: number; y: number }>
  pickers: Set<number>
  /** Gizmos drawn red: the solver can't satisfy them (over-constrained). */
  strained: Set<number>
  linears: Set<number>
  wires: number
  strokes: number
  groups: number
  leads: number
}

export function captureState(): SceneState {
  const root = Root.current
  const pins = new Set<number>()
  for (const c of Constraint.all) if (c instanceof Pin) pins.add(c.handle.canonicalInstance.id)
  const handles = new Map<number, HandleState>()
  for (const h of root.findAll({ what: aCanonicalHandle })) {
    handles.set(h.id, { x: h.x, y: h.y, pinned: pins.has(h.id), merged: [...h.absorbedHandles].map((a) => a.id) })
  }
  const gizmos = new Map<number, GizmoState>()
  for (const g of root.findAll({ what: aGizmo })) {
    const hs = g.handles
    if (!hs) continue
    gizmos.set(g.id, {
      a: hs.a.canonicalInstance.id,
      b: hs.b.canonicalInstance.id,
      length: g.distance.value,
      lengthLocked: g.distance.isLocked,
      angleLocked: g.angleInRadians.isLocked,
    })
  }
  const numbers = new Map<number, { value: number; locked: boolean }>()
  for (const n of root.findAll({ what: (g: GameObject) => (g instanceof NumberToken ? g : null) })) {
    numbers.set(n.id, { value: n.variable.value, locked: n.variable.isLocked })
  }
  const tokenPos = new Map<string, { x: number; y: number }>()
  for (const t of root.findAll({ what: (g: GameObject) => (g instanceof Token && !(g.parent instanceof LinearToken) ? g : null) })) {
    const tag = t instanceof PropertyPicker ? "P" : t instanceof LinearToken ? "L" : "N"
    tokenPos.set(`${tag}${t.id}`, { x: t.position.x, y: t.position.y })
  }
  return {
    meta: MetaToggle.active,
    tokenPos,
    handles,
    gizmos,
    numbers,
    pickers: new Set(root.findAll({ what: aPropertyPicker }).map((p) => p.id)),
    strained: new Set(root.findAll({ what: aGizmo }).filter((g) => gizmoStrain(g)?.strained).map((g) => g.id)),
    linears: new Set(root.findAll({ what: aLinearToken }).map((l) => l.id)),
    wires: root.findAll({ what: aWire }).length,
    strokes: root.findAll({ what: aStroke }).length,
    groups: root.findAll({ what: aStrokeGroup }).length,
    leads: root.findAll({ what: aLead }).length,
  }
}

const P = (h: { x: number; y: number }) => `(${Math.round(h.x * getScale())},${Math.round(h.y * getScale())})`

/** The differences between two states, as short sentences ("" = nothing changed). */
export function describeChanges(before: SceneState, after: SceneState): string {
  const out: string[] = []
  if (before.meta !== after.meta) out.push(`mode is now ${after.meta ? "META" : "INK"}`)

  // Handles: new, gone, pins, merges.
  for (const [id, h] of after.handles) {
    const was = before.handles.get(id)
    if (!was) {
      // A handle that existed but was merged into another, and is now on its own again.
      const wasMerged = [...before.handles.values()].some((x) => x.merged.includes(id))
      out.push(`${wasMerged ? "H" + id + " broke off, now" : "new handle H" + id} at ${P(h)}${h.pinned ? " (pinned)" : ""}`)
      continue
    }
    if (was.pinned !== h.pinned) out.push(`H${id} is now ${h.pinned ? "PINNED" : "unpinned"}`)
    const newlyMerged = h.merged.filter((m) => !was.merged.includes(m))
    if (newlyMerged.length) out.push(`${newlyMerged.map((m) => "H" + m).join(", ")} merged into H${id} at ${P(h)}`)
  }
  for (const [id] of before.handles) {
    if (!after.handles.has(id)) {
      const into = [...after.handles.entries()].find(([, h]) => h.merged.includes(id))
      if (!into) out.push(`handle H${id} is gone`)
      else if (!out.some((s) => s.includes(`H${id} merged`) || s.includes(`H${id},`))) out.push(`H${id} merged into H${into[0]} at ${P(into[1])}`)
    }
  }

  // Gizmos: new, gone, locks.
  for (const [id, g] of after.gizmos) {
    const was = before.gizmos.get(id)
    const a = after.handles.get(g.a)
    const b = after.handles.get(g.b)
    if (!was) {
      out.push(`new gizmo G${id}: H${g.a} ${a ? P(a) : "?"} → H${g.b} ${b ? P(b) : "?"}, length ${Math.round(g.length * getScale())}`)
      continue
    }
    if (was.lengthLocked !== g.lengthLocked || was.angleLocked !== g.angleLocked) {
      const locks = [g.lengthLocked && "length", g.angleLocked && "angle"].filter(Boolean).join(" + ")
      out.push(`G${id} locks are now: ${locks || "none (free)"}`)
    }
    if (was.a !== g.a || was.b !== g.b) out.push(`G${id} now joins H${g.a} → H${g.b}`)
  }
  for (const [id] of before.gizmos) if (!after.gizmos.has(id)) out.push(`gizmo G${id} is gone`)
  const nowStrained = [...after.strained].filter((id) => !before.strained.has(id))
  const relieved = [...before.strained].filter((id) => !after.strained.has(id) && after.gizmos.has(id))
  if (nowStrained.length) out.push(`⚠ ${nowStrained.map((id) => "G" + id).join(", ")} now STRAINED (red: over-constrained — undo or loosen what you just added)`)
  if (relieved.length) out.push(`${relieved.map((id) => "G" + id).join(", ")} no longer strained`)

  // Tokens and wires.
  for (const [id, n] of after.numbers) {
    const was = before.numbers.get(id)
    if (!was) out.push(`new number token N${id} = ${n.value.toFixed(2)}`)
    else {
      if (was.locked !== n.locked) out.push(`N${id} is now ${n.locked ? "LOCKED" : "free"}`)
      if (Math.abs(was.value - n.value) > 0.004) out.push(`N${id}: ${was.value.toFixed(2)} → ${n.value.toFixed(2)}`)
    }
  }
  for (const id of before.numbers.keys()) if (!after.numbers.has(id)) out.push(`number token N${id} is gone`)
  for (const id of after.pickers) if (!before.pickers.has(id)) out.push(`new property picker P${id}`)
  for (const id of before.pickers) if (!after.pickers.has(id)) out.push(`property picker P${id} is gone`)
  for (const id of after.linears) if (!before.linears.has(id)) out.push(`new linear formula L${id}`)
  for (const id of before.linears) if (!after.linears.has(id)) out.push(`linear formula L${id} is gone`)
  const count = (n: number, one: string, many = one + "s") => `${Math.abs(n)} ${Math.abs(n) === 1 ? one : many}`
  if (after.wires !== before.wires) out.push(`${count(after.wires - before.wires, "wire")} ${after.wires > before.wires ? "added" : "removed"}`)
  if (after.strokes !== before.strokes) out.push(`${count(after.strokes - before.strokes, "ink stroke")} ${after.strokes > before.strokes ? "added" : "removed"}`)
  if (after.groups !== before.groups) out.push(`${count(after.groups - before.groups, "stroke group")} ${after.groups > before.groups ? "added" : "removed"}`)
  if (after.leads !== before.leads) out.push(`${count(after.leads - before.leads, "lead")} ${after.leads > before.leads ? "added" : "removed"}`)

  // Tokens dragged somewhere else.
  const movedTokens: string[] = []
  for (const [id, pos] of after.tokenPos) {
    const was = before.tokenPos.get(id)
    if (was && Math.hypot(pos.x - was.x, pos.y - was.y) > 4) movedTokens.push(`${id} → ${P(pos)}`)
  }
  if (movedTokens.length) out.push(`moved token ${movedTokens.join(", ")}`)

  // Moves are only worth reporting when nothing structural happened (e.g. a drag).
  if (out.length === 0) {
    const moved: string[] = []
    for (const [id, h] of after.handles) {
      const was = before.handles.get(id)
      if (was && Math.hypot(h.x - was.x, h.y - was.y) > 4) moved.push(`H${id} ${P(was)}→${P(h)}`)
    }
    if (moved.length) out.push(`moved: ${moved.slice(0, 6).join(", ")}${moved.length > 6 ? ` and ${moved.length - 6} more` : ""}`)
  }
  return out.join("; ")
}
