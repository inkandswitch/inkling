import { aStroke } from "../ink/Stroke"
import StrokeGroup from "../ink/StrokeGroup"
import SVG from "../Svg"
import { rand } from "../../lib/math"
import { Position } from "../../lib/types"
import { EventContext, Gesture } from "../Gesture"
import MetaToggle from "../gui/MetaToggle"

export function strokeAddHandles(ctx: EventContext): Gesture | void {
  if (MetaToggle.active) {
    const stroke = ctx.root.find({
      what: aStroke,
      near: ctx.event.position,
      tooFar: 50
    })

    if (stroke) {
      return new Gesture("Add Handles", {
        endedTap(ctx) {
          stroke.becomeGroup()
        }
      })
    }
  }
}

/**
 * Split a stroke: with ONE finger resting on empty space (a pseudo finger), TAP a stroke with
 * another finger — it splits where you tapped, into two strokes that meet there. Works in ink and
 * meta mode. A loose stroke becomes two loose strokes (handles added to them later snap together
 * at the cut). A stroke with handles becomes two, each keeping its old handle (with whatever is
 * attached to it) plus a new one at the cut, the two new ones merged into a shared joint.
 */
export function strokeSplit(ctx: EventContext): Gesture | void {
  if (ctx.pseudoCount !== 1) {
    return
  }
  const stroke = ctx.root.find({
    what: aStroke,
    near: ctx.event.position,
    tooFar: 30
  })
  if (!stroke) {
    return
  }
  const group = stroke.parent instanceof StrokeGroup ? stroke.parent : null
  if (group && group.strokes.length > 1) {
    return
  }
  return new Gesture("Split Stroke", {
    endedTap(ctx) {
      const done = group ? group.splitAt(ctx.event.position) : stroke.splitAt(ctx.event.position)
      if (done) {
        snip(ctx.event.position)
      }
    }
  })
}

/** A little burst where the stroke was cut (the eraser's sparks). */
function snip(p: Position) {
  for (let i = 0; i < 6; i++) {
    const elm = SVG.add("g", SVG.guiElm, {
      class: "eraser",
      transform: `${SVG.positionToTransform(p)} rotate(${rand(0, 360)}) `
    })
    SVG.add("line", elm, { y2: 6 })
    elm.onanimationend = () => elm.remove()
  }
}
