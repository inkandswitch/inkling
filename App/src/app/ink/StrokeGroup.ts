import { distanceToPath, farthestPair } from "../../lib/helpers"
import Vec from "../../lib/vec"
import TransformationMatrix from "../../lib/TransformationMatrix"
import { Position } from "../../lib/types"
import { deserialize, SerializedGameObject } from "../Deserialize"
import { GameObject } from "../GameObject"
import Handle from "./Handle"
import Stroke, { aStroke } from "./Stroke"

export type SerializedStrokeGroup = {
  type: "StrokeGroup"
  children: SerializedGameObject[]
}

export default class StrokeGroup extends GameObject {
  private pointData: Position[][]

  // These strong references are OK b/c a and b will always be my children
  readonly a: Handle
  readonly b: Handle

  /** `absorbHandles`: whether a and b snap onto nearby handles (off when re-using existing ones). */
  constructor(strokes: Set<Stroke>, a?: Handle, b?: Handle, absorbHandles = true) {
    super()

    for (const stroke of strokes) {
      this.adopt(stroke)
    }

    // Generate Handles
    if (a == null || b == null) {
      const points = this.strokes.flatMap((stroke) => stroke.points)
      ;[a, b] = farthestPair(points).map((pos) => Handle.create(pos))
    }
    if (absorbHandles) {
      a.getAbsorbedByNearestHandle()
      b.getAbsorbedByNearestHandle()
    }
    this.a = this.adopt(a)
    this.b = this.adopt(b)
    this.pointData = this.generatePointData()
  }

  static deserialize(v: SerializedStrokeGroup): StrokeGroup {
    const strokes = new Set<Stroke>()
    const handles: Handle[] = []
    for (const c of v.children) {
      if (c.type === "Handle") {
        handles.push(deserialize(c) as Handle)
      } else if (c.type === "Stroke") {
        strokes.add(deserialize(c) as Stroke)
      }
    }
    const [a, b] = handles
    return new StrokeGroup(strokes, a, b)
  }

  serialize(): SerializedStrokeGroup {
    return {
      type: "StrokeGroup",
      children: Array.from(this.children).map((c) => c.serialize())
    }
  }

  generatePointData() {
    const transform = TransformationMatrix.fromLine(this.a.position, this.b.position).inverse()
    this.pointData = this.strokes.map((stroke) => stroke.points.map((p) => transform.transformPoint(p)))
    return this.pointData
  }

  get strokes(): Stroke[] {
    return this.findAll({ what: aStroke, recursive: false })
  }

  private updatePaths() {
    const transform = TransformationMatrix.fromLine(this.a.position, this.b.position)

    for (const [i, stroke] of this.strokes.entries()) {
      const newPoints = this.pointData[i].map((p) => transform.transformPoint(p))
      stroke.updatePath(newPoints)
    }
  }

  distanceToPoint(pos: Position) {
    let minDistance: number | null = null
    for (const stroke of this.strokes) {
      const dist = stroke.distanceToPoint(pos)
      if (dist === null) {
        continue
      } else if (minDistance === null) {
        minDistance = dist
      } else {
        minDistance = Math.min(minDistance, dist)
      }
    }
    return minDistance
  }

  render(dt: number, t: number) {
    // TODO: Ivan to speed this up if necessary
    this.updatePaths()

    for (const child of this.children) {
      child.render(dt, t)
    }
  }

  /**
   * Splits this group's (single) stroke at the point nearest `p` into two groups. Each half keeps
   * the old handle on its side — the same Handle, so its pins, gizmos and merges carry over — and
   * gets a new handle at the cut; the two cut handles are merged, so the halves stay joined there.
   * Returns null, changing nothing, when there's more than one stroke or the cut is too close to
   * an end or to a handle.
   */
  splitAt(p: Position): [StrokeGroup, StrokeGroup] | null {
    const parent = this.parent
    const strokes = this.strokes
    if (!parent || strokes.length !== 1) return null
    const pieces = strokes[0].cutAt(p)
    if (!pieces) return null
    const { a, b } = this
    // Which old handle belongs to which half: the one relatively nearer to it.
    const lean = (h: Handle) => (distanceToPath(h.position, pieces.first) ?? 0) - (distanceToPath(h.position, pieces.second) ?? 0)
    const [firstOld, secondOld] = lean(a) <= lean(b) ? [a, b] : [b, a]
    const minGap = 10
    if (Vec.dist(firstOld.position, pieces.cut) < minGap || Vec.dist(secondOld.position, pieces.cut) < minGap) return null

    const cut1 = Handle.create(pieces.cut)
    const cut2 = Handle.create(pieces.cut)
    strokes[0].remove()
    // Dissolve this group but not its handles (they move to the new groups).
    super.remove()
    const g1 = parent.adopt(new StrokeGroup(new Set([new Stroke(pieces.first)]), firstOld, cut1, false))
    const g2 = parent.adopt(new StrokeGroup(new Set([new Stroke(pieces.second)]), cut2, secondOld, false))
    cut1.absorb(cut2)
    return [g1, g2]
  }

  breakApart() {
    const strokes = []
    let stroke
    while ((stroke = this.strokes.pop())) {
      strokes.push(stroke)
      this.parent?.adopt(stroke)
    }
    this.remove()
    return strokes
  }

  remove() {
    this.a.remove()
    this.b.remove()
    for (const s of this.strokes) {
      s.remove()
    }
    super.remove()
  }
}

export const aStrokeGroup = (gameObj: GameObject) => (gameObj instanceof StrokeGroup ? gameObj : null)
