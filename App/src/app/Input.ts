import Config from "./Config"
import { EventContext, Gesture } from "./Gesture"
import { emptySpaceCreateGizmoOrLinear, emptySpaceDrawInk, emptySpaceEatLead, metaDrawInk } from "./gestures/EmptySpace"
import { erase } from "./gestures/Erase"
import { gizmoCycleConstraints } from "./gestures/Gizmo"
import { handleBreakOff, handleCreateGizmo, handleGoAnywhere, handleMoveOrTogglePin } from "./gestures/Handle"
import { metaToggleFingerActions, metaToggleIgnorePencil } from "./gestures/MetaToggle"
import { penToggleFingerActions } from "./gestures/PenToggle"
import { pluggableCreateWire } from "./gestures/Pluggable"
import { edgeSwipe } from "./gestures/Preset"
import { strokeAddHandles, strokeSplit } from "./gestures/Stroke"
import { strokeGroupRemoveHandles } from "./gestures/StrokeGroup"
import { numberTokenScrub, tokenMoveOrToggleConstraint } from "./gestures/Token"
import { Event, TouchId } from "./NativeEvents"
import SVG from "./Svg"

const gestureCreators = {
  finger: [
    penToggleFingerActions,
    metaToggleFingerActions,
    //
    handleGoAnywhere,
    numberTokenScrub,
    handleBreakOff,
    //
    tokenMoveOrToggleConstraint,
    handleMoveOrTogglePin,
    strokeSplit, // (before the gizmo and stroke taps: one resting finger + a tap on a stroke splits it)
    gizmoCycleConstraints,
    //
    edgeSwipe,
    //
    strokeGroupRemoveHandles,
    strokeAddHandles
  ],
  pencil: [
    penToggleFingerActions,
    metaToggleIgnorePencil,
    erase,
    //
    emptySpaceEatLead,
    pluggableCreateWire,
    handleCreateGizmo,
    //
    // metaDrawInk,
    emptySpaceCreateGizmoOrLinear,
    emptySpaceDrawInk
  ]
}

const pseudoTouches: Record<TouchId, Event> = {}
const gesturesByTouchId: Record<TouchId, Gesture> = {}

// This function is called by NativeEvent (via App) once for every event sent from Swift.
export function applyEvent(ctx: EventContext) {
  // Terminology:
  // Event — a single finger or pencil event sent to us from Swift, either "began", "moved", or "ended".
  // Touch — a series of finger or pencil events (from "began" to "ended) with a consistent TouchId.
  // Gesture — a class instance that "claims" one or more touches and then receives all their events.
  // Gesture Creator — a function that looks at a "began" event to decide whether to create a new Gesture for it.
  // Pseudo — a finger touch that's not claimed by any gesture
  // Pseudo Gesture — a gesture that's only created when some pseudo touches exist.

  // Key Assumption #1: The pencil will always match a gesture.
  // Key Assumption #2: A finger will always match a gesture or become a pseudo.

  // STEP ZERO — Update existing pseudo touches, or prepare pseudo-related state.
  if (pseudoTouches[ctx.event.id]) {
    if (ctx.event.state === "ended") {
      delete pseudoTouches[ctx.event.id]
    } else {
      pseudoTouches[ctx.event.id] = ctx.event
    }
    return
  }
  ctx.pseudoTouches = pseudoTouches
  ctx.pseudoCount = Object.keys(pseudoTouches).length + ctx.events.forcePseudo
  ctx.pseudo = ctx.pseudoCount > 0

  // STEP ONE — Try to match this event to a gesture that previously claimed this touch.
  const gestureForTouch = gesturesByTouchId[ctx.event.id]
  if (gestureForTouch) {
    runGesture(gestureForTouch, ctx)
    if (ctx.event.state === "ended") {
      delete gesturesByTouchId[ctx.event.id]
    }
    return
  }

  // Key Assumption #3: every touch is claimed by a gesture or pseudo right from the "began".
  // So if we didn't match an existing gesture/pseudo above, and the event isn't a "began", we're done.
  if (ctx.event.state !== "began") {
    return
  }

  // STEP TWO — see if any existing gestures want to claim this new touch.
  // (There's no sense of priority here; gestures are checked in creation order. Might need to revise this.)
  for (const id in gesturesByTouchId) {
    const gesture = gesturesByTouchId[id]
    if (gesture.claimsTouch(ctx)) {
      gesturesByTouchId[ctx.event.id] = gesture
      runGesture(gesture, ctx)
      return
    }
  }

  // STEP THREE — try to create a new gesture for this touch.
  for (const gestureCreator of gestureCreators[ctx.event.type]) {
    const gesture = gestureCreator(ctx)
    if (gesture) {
      gesturesByTouchId[ctx.event.id] = gesture
      runGesture(gesture, ctx)
      return
    }
  }

  // STEP FOUR — track this touch as a candidate for a pseudo-mode.
  if (ctx.event.type === "finger") {
    pseudoTouches[ctx.event.id] = ctx.event
    return
  }

  // If we made it here and the touch hasn't been handled… so be it.
}

/** How many pseudo fingers are down right now (incl. keyboard-forced ones). (For Talk & Draw's 1-pseudo disappearing ink.) */
export function currentPseudoCount(events: { forcePseudo: number } | null): number {
  return Object.keys(pseudoTouches).length + (events?.forcePseudo ?? 0)
}

/** Pseudo fingers the user (not a program) has down: synthetic touches (Talk & Draw's agent) have ids ≤ -9000. */
export function realPseudoCount(events: { forcePseudo: number } | null): number {
  return Object.keys(pseudoTouches).filter((id) => Number(id) > -9000).length + (events?.forcePseudo ?? 0)
}

/** What became of a touch: the label of the gesture that claimed it, "pseudo", or null. (For Talk & Draw's step reports.) */
export function describeTouch(id: TouchId): string | null {
  if (gesturesByTouchId[id]) return gesturesByTouchId[id].label
  if (pseudoTouches[id]) return "pseudo"
  return null
}

function runGesture(gesture: Gesture, ctx: EventContext) {
  const result = gesture.applyEvent(ctx)

  if (result instanceof Gesture) {
    // Replace the old gesture with the new gesture
    for (const id in gesturesByTouchId) {
      if (gesturesByTouchId[id] === gesture) {
        gesturesByTouchId[id] = result
      }
    }
    // Run the new gesture immediately
    runGesture(result, ctx)
  }
}

export function render() {
  for (const id in gesturesByTouchId) {
    gesturesByTouchId[id].render()
  }

  if (Config.presentationMode) {
    for (const id in gesturesByTouchId) {
      gesturesByTouchId[id].debugRender()
    }

    for (const id in pseudoTouches) {
      const event = pseudoTouches[id]
      SVG.now("circle", {
        class: "pseudo-touch",
        cx: event.position.x,
        cy: event.position.y,
        r: 16
      })
    }
  }
}
