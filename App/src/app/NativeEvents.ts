import { Position } from "../lib/types"
import Vec from "../lib/vec"
import Config from "./Config"
import MetaToggle from "./gui/MetaToggle"
import PenToggle from "./gui/PenToggle"

// TODO: Do we want to add some way to fake pencil input with a finger?
// That might be a useful thing to add HERE, so that other parts of the system
// will be forced to assume multi-pencil support exists, which might drive novel ideas.

// TODO: Check if we have stale events lingering for a long time, which could be caused by
// the Swift wrapper not sending us (say) finger ended events. If so, we might need to
// cull fingers (or pencils?) if we go for a certain amount of time without receiving a new
// event with a corresponding TouchId.

// How far does the input need to move before we count it as a drag?
const fingerMinDragDist = 10
const pencilMinDragDist = 15

export type Event = PencilEvent | FingerEvent
export type InputState = PencilState | FingerState

export type EventType = Event["type"]
export type EventState = "began" | "moved" | "ended"
export type TouchId = number

// This is hacked in from PlayBook as part of the prep for LIVE — redundant with other stuff here, sorry past-Ivan
export type NativeEventType = "pencil" | "finger"
// The PlayBook-derived wrapper also sends pencil hover ("hover", then "risen" when the pencil
// leaves hover range) and predicted events. Inkling ignores those.
export type NativeEventPhase = "began" | "moved" | "ended" | "hover" | "risen"
export type NativeEvent = {
  id: TouchId
  type: NativeEventType
  phase: NativeEventPhase
  predicted?: boolean
  position: Position
  pressure: number
  altitude: number
  azimuth: number
  rollAngle?: number
  z?: number
  radius: number
  timestamp: number // seconds since boot
}

/**
 * Something above Inkling (Talk & Draw) can claim input: the hook sees every real event
 * (wrapper or mouse) before Inkling does, and returns true to keep it from Inkling.
 * Synthetic events (Events.inject) bypass the hook and always go to Inkling.
 */
export type InputHook = (event: Event) => boolean

interface SharedEventProperties {
  state: EventState
  id: TouchId
  position: Position
  timestamp: number
  radius: number
}

export interface PencilEvent extends SharedEventProperties {
  type: "pencil"
  pressure: number
  altitude: number
  azimuth: number
}

export interface FingerEvent extends SharedEventProperties {
  type: "finger"
}

interface SharedStateProperties {
  down: boolean // Is the touch currently down?
  drag: boolean // Has the touch moved at least a tiny bit since being put down?
  dragDist: number // How far has the touch moved?
  // TODO — do we want to store the original & current *event* instead of cherry-picking their properties?
  position: Position // Where is the touch now?
  originalPosition: Position // Where was the touch initially put down?
}

export interface PencilState extends SharedStateProperties {
  event: PencilEvent // What's the current (or most recent) event that has contributed to the state?
}
export interface FingerState extends SharedStateProperties {
  id: TouchId // What's the ID of this finger?
  event: FingerEvent // What's the current (or most recent) event that has contributed to the state?
}

type ApplyEvent = (event: Event, state: InputState) => void

export default class Events {
  static current: Events | null = null
  static hook: InputHook | null = null

  events: Event[] = []
  pencilState: PencilState | null = null
  fingerStates: FingerState[] = []
  forcePseudo: number = 0

  constructor(private applyEvent: ApplyEvent) {
    Events.current = this
    this.setupFallbackEvents()
    this.setupNativeEventHandler()
  }

  /** A real event (from the wrapper or the mouse): offered to the hook first. */
  private enqueue(event: Event) {
    // If the hook throws, Inkling still gets the event: a lost "ended" would leave a finger
    // stuck down (a phantom pseudo finger that breaks every later gesture).
    try {
      if (Events.hook?.(event)) return
    } catch (err) {
      console.error("Input hook failed; passing the event to Inkling", err)
      window.dispatchEvent(new CustomEvent("inkling-hook-error", { detail: err }))
    }
    this.events.push(event)
  }

  /** A synthetic event (e.g. from the Talk & Draw agent): straight to Inkling. */
  inject(event: Event) {
    this.events.push(event)
  }

  update() {
    for (const event of this.events) {
      let state: InputState

      // Tempted to make this a dynamic dispatch
      // prettier-ignore
      if (event.type === 'finger') {
        switch(event.state) {
          case 'began': state = this.fingerBegan(event); break;
          case 'moved': state = this.fingerMoved(event); break;
          case 'ended': state = this.fingerEnded(event); break;
        }
      } else {
        switch(event.state) {
          case 'began': state = this.pencilBegan(event); break;
          case 'moved': state = this.pencilMoved(event); break;
          case 'ended': state = this.pencilEnded(event); break;
        }
      }

      this.applyEvent(event, state)

      // Remove states that are no longer down
      // prettier-ignore
      if (this.pencilState?.down === false) { this.pencilState = null }
      this.fingerStates = this.fingerStates.filter((state) => state.down)
    }

    this.events = []
  }

  // A pointer that went down on DOM UI drawn over Inkling (e.g. the Talk & Draw badge)
  // belongs to that UI until it lifts.
  private pointerOnUi = false

  private mouseEvent(e: MouseEvent, state: EventState) {
    if (state === "began") {
      const target = e.target as Element | null
      this.pointerOnUi = !!target?.closest?.("[data-ui-over-inkling]")
    }
    if (this.pointerOnUi) {
      if (state === "ended") this.pointerOnUi = false
      return
    }
    this.enqueue({
      position: { x: e.clientX, y: e.clientY },
      id: -1,
      state,
      type: PenToggle.active ? "pencil" : "finger",
      timestamp: performance.now(),
      radius: 1,
      altitude: 0,
      azimuth: 0,
      pressure: 1
    })
  }

  keymap: Record<string, boolean> = {}

  private keyboardEvent(e: KeyboardEvent, state: EventState) {
    const k = keyName(e)

    if (state === "began" && this.keymap[k]) {
      return
    } else if (state === "began") {
      this.keymap[k] = true
    } else {
      delete this.keymap[k]
    }

    this.forcePseudo = [this.keymap["1"], this.keymap["2"], this.keymap["3"], this.keymap["4"]].lastIndexOf(true) + 1

    if (state === "began") {
      if (k === "space") {
        PenToggle.toggle(true)
      } else if (k === "Tab") {
        MetaToggle.toggle()
      }
    } else if (state === "ended") {
      if (k === "space") {
        PenToggle.toggle(false)
      }
    }
  }

  private setupFallbackEvents() {
    Config.fallback = true
    window.onpointerdown = (e: MouseEvent) => this.mouseEvent(e, "began")
    window.onpointermove = (e: MouseEvent) => this.mouseEvent(e, "moved")
    window.onpointerup = (e: MouseEvent) => this.mouseEvent(e, "ended")
    window.onkeydown = (e: KeyboardEvent) => this.keyboardEvent(e, "began")
    window.onkeyup = (e: KeyboardEvent) => this.keyboardEvent(e, "ended")
  }

  private disableFallbackEvents() {
    Config.fallback = false
    window.onpointerdown = null
    window.onpointermove = null
    window.onpointerup = null
    window.onkeydown = null
    window.onkeyup = null
  }

  // prettier-ignore
  private setupNativeEventHandler() {
    (window as any).wrapperEvents = (nativeEvents: NativeEvent[]) => {
      if (Config.fallback) this.disableFallbackEvents();
      // The new wrapper sends one batch per touch (coalesced events), so batches for
      // different touches interleave; keep them in time order. It also sends pencil hover
      // and predicted events, which Inkling doesn't use.
      const real = nativeEvents
        .filter((e) => !e.predicted && (e.phase === "began" || e.phase === "moved" || e.phase === "ended"))
        .sort((a, b) => a.timestamp - b.timestamp);
      for (const nativeEvent of real) {
        const { id, type, timestamp, position, radius, pressure, altitude, azimuth } = nativeEvent;
        const state = nativeEvent.phase as EventState;
        const sharedProperties = { id, state, type, timestamp: timestamp * 1000, position, radius };
        const event: Event = type === 'finger'
          ? { ...sharedProperties, type }
          : { ...sharedProperties, type, pressure, altitude, azimuth };
        this.enqueue(event);
      }
    };
  }

  // TODO: I suspect the below functions could be made generic, to act on both pencils and fingers,
  // with no loss of clarity. I also suspect they could be made drastically smaller.

  fingerBegan(event: FingerEvent, down = true) {
    const state: FingerState = {
      id: event.id,
      down,
      drag: false,
      dragDist: 0,
      position: event.position,
      originalPosition: event.position,
      event
    }
    this.fingerStates.push(state)
    return state
  }

  pencilBegan(event: PencilEvent, down = true) {
    this.pencilState = {
      down,
      drag: false,
      dragDist: 0,
      position: event.position,
      originalPosition: event.position,
      event
    }
    return this.pencilState
  }

  fingerMoved(event: FingerEvent) {
    let state = this.fingerStates.find((state) => state.id === event.id)
    if (!state) {
      state = this.fingerBegan(event, false)
    }
    state.dragDist = Vec.dist(event.position, state.originalPosition!)
    state.drag ||= state.dragDist > fingerMinDragDist
    state.position = event.position
    state.event = event
    return state
  }

  pencilMoved(event: PencilEvent) {
    let state = this.pencilState
    if (!state) {
      state = this.pencilBegan(event, false)
    }
    state.dragDist = Vec.dist(event.position, state.originalPosition!)
    state.drag ||= state.dragDist > pencilMinDragDist
    state.position = event.position
    state.event = event
    return state
  }

  fingerEnded(event: FingerEvent) {
    let state = this.fingerStates.find((state) => state.id === event.id)
    if (!state) {
      state = this.fingerBegan(event, false)
    }
    state.down = false
    state.event = event
    return state
  }

  pencilEnded(event: PencilEvent) {
    let state = this.pencilState
    if (!state) {
      state = this.pencilBegan(event, false)
    }
    state.down = false
    state.event = event
    return state
  }
}

function keyName(e: KeyboardEvent) {
  return e.key.replace(" ", "space")
}
