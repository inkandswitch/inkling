import SVG from "../Svg"
import { Position } from "../../lib/types"
import { GameObject } from "../GameObject"
import { distanceToPath } from "../../lib/helpers"
import StrokeGroup from "./StrokeGroup"

export type SerializedStroke = {
  type: "Stroke"
  points: Position[]
}

export default class Stroke extends GameObject {
  protected element = SVG.add("polyline", SVG.inkElm, { class: "stroke" })

  constructor(public points: Position[] = []) {
    super()
  }

  static deserialize(v: SerializedStroke): Stroke {
    return new Stroke(v.points)
  }

  serialize(): SerializedStroke {
    return { type: "Stroke", points: this.points }
  }

  updatePath(newPoints: Array<Position>) {
    this.points = newPoints
  }

  render() {
    SVG.update(this.element, { points: SVG.points(this.points) })
  }

  becomeGroup() {
    if (!(this.parent instanceof StrokeGroup)) {
      // Heisenbug warning: putting "new StrokeGroup(...)" in a local variable
      // breaks this! WAT
      return this.parent?.adopt(new StrokeGroup(new Set([this])))
    }
    return undefined
  }

  /**
   * Splits this (loose) stroke at the point on its path nearest `p`, into two strokes that meet
   * there, and returns them (this stroke is removed). Returns null, changing nothing, when the cut
   * would leave a piece shorter than `minLength`.
   */
  splitAt(p: Position, minLength = 8): [Stroke, Stroke] | null {
    const pieces = this.cutAt(p, minLength)
    if (!pieces || !this.parent) return null
    const parent = this.parent
    const s1 = parent.adopt(new Stroke(pieces.first))
    const s2 = parent.adopt(new Stroke(pieces.second))
    this.remove()
    return [s1, s2]
  }

  /**
   * Where a cut nearest `p` would fall, and the two point lists it would make (each ends/starts at
   * the cut). Null when a piece would be shorter than `minLength`.
   */
  cutAt(p: Position, minLength = 8): { cut: Position; first: Position[]; second: Position[] } | null {
    const pts = this.points
    if (pts.length < 2) return null
    // The nearest point on the path: segment i, at parameter t along it.
    let best = { i: 0, t: 0, d: Infinity }
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i]
      const b = pts[i + 1]
      const abx = b.x - a.x
      const aby = b.y - a.y
      const len2 = abx * abx + aby * aby
      const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * abx + (p.y - a.y) * aby) / len2))
      const d = Math.hypot(a.x + t * abx - p.x, a.y + t * aby - p.y)
      if (d < best.d) best = { i, t, d }
    }
    const a = pts[best.i]
    const b = pts[best.i + 1]
    const cut = { x: a.x + best.t * (b.x - a.x), y: a.y + best.t * (b.y - a.y) }
    const first = [...pts.slice(0, best.i + 1), cut]
    const second = [cut, ...pts.slice(best.i + 1)]
    const length = (ps: Position[]) => ps.slice(1).reduce((sum, q, k) => sum + Math.hypot(q.x - ps[k].x, q.y - ps[k].y), 0)
    if (length(first) < minLength || length(second) < minLength) return null
    return { cut, first, second }
  }

  distanceToPoint(point: Position) {
    return distanceToPath(point, this.points)
  }

  remove() {
    this.element.remove()
    super.remove()
  }
}

export const aStroke = (gameObj: GameObject) => (gameObj instanceof Stroke ? gameObj : null)
