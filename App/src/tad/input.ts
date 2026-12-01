/**
 * The agent's hands in Inkling: synthetic pencil and finger touches, injected straight
 * into Inkling's input queue (Events.inject) — the same path real touches from the iPad
 * wrapper take, so every gesture Inkling has (pencil strokes, finger drags, taps, and
 * multi-finger "pseudo" modes) works for the agent exactly as for a person. No semantic
 * actions: down / move / up per contact, paced over real time so Inkling's per-frame
 * gesture code sees a drag as many frames.
 *
 * Contacts: "pencil" and "finger1".."finger5". Any number can be down at once (e.g. two
 * fingers held while the pencil draws = a 2-pseudo draw = erase).
 *
 * Coordinates are screen px (= Inkling's coordinates); the executor converts from image px.
 */
import Events, { type Event } from "../app/NativeEvents"
import { describeTouch } from "../app/Input"
import MetaToggle from "../app/gui/MetaToggle"
import { arcPath, humanizePath, naturalMs, timePath } from "./human"
import type { Pt } from "./pen"

export type ContactName = "pencil" | "finger1" | "finger2" | "finger3" | "finger4" | "finger5"
export const CONTACTS: ContactName[] = ["pencil", "finger1", "finger2", "finger3", "finger4", "finger5"]

export interface Contact {
  name: ContactName
  x: number
  y: number
  down: boolean
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
const nextFrame = () => new Promise<void>((r) => requestAnimationFrame(() => r()))

/** Touch ids for synthetic contacts: far from the wrapper's (pencil 0, fingers = hashes) and the mouse's (-1). */
function touchId(name: ContactName): number {
  return name === "pencil" ? -9000 : -9000 - Number(name.slice(6))
}

export function isContactName(s: unknown): s is ContactName {
  return typeof s === "string" && (CONTACTS as string[]).includes(s)
}

export class SyntheticTouches {
  private contacts = new Map<ContactName, Contact>()
  private notes: string[] = []

  constructor(private readonly onChange: (contacts: Contact[]) => void) {}

  get list(): Contact[] {
    return [...this.contacts.values()]
  }

  get(name: ContactName): Contact {
    let c = this.contacts.get(name)
    if (!c) {
      // A contact that hasn't been placed yet starts where the last one was (or mid-screen).
      const last = this.list[this.list.length - 1]
      c = { name, x: last?.x ?? window.innerWidth / 2, y: last?.y ?? window.innerHeight / 2, down: false }
      this.contacts.set(name, c)
    }
    return c
  }

  /** Puts a lifted contact somewhere at once (no glide). */
  place(name: ContactName, x: number, y: number): void {
    const c = this.get(name)
    if (c.down) return
    c.x = x
    c.y = y
    this.changed()
  }

  /** What happened since the last call (gesture names, warnings), for the step result. */
  takeNotes(): string | undefined {
    const n = [...new Set(this.notes)].join("; ")
    this.notes = []
    return n || undefined
  }

  private emit(c: Contact, state: Event["state"]) {
    const events = Events.current
    if (!events) throw new Error("Inkling's input queue isn't running")
    const base = {
      id: touchId(c.name),
      state,
      position: { x: c.x, y: c.y },
      timestamp: performance.now(),
      radius: c.name === "pencil" ? 1 : 10,
    }
    const e: Event =
      c.name === "pencil"
        ? { ...base, type: "pencil", pressure: 1, altitude: 1, azimuth: 0 }
        : { ...base, type: "finger" }
    events.inject(e)
  }

  private changed() {
    this.onChange(this.list)
  }

  /** Puts a contact down at its current position (move it first), or at (x, y). */
  async down(name: ContactName, x?: number, y?: number): Promise<void> {
    const c = this.get(name)
    if (x != null && y != null) {
      c.x = x
      c.y = y
    }
    if (c.down) {
      this.notes.push(`${name} was already down`)
      return
    }
    c.down = true
    this.emit(c, "began")
    this.changed()
    // Let Inkling process the touch, then report which gesture (if any) claimed it.
    await nextFrame()
    await nextFrame()
    const g = describeTouch(touchId(name))
    this.notes.push(`${name} down at (${Math.round(c.x)}, ${Math.round(c.y)}) → ${g ? (g === "pseudo" ? "pseudo finger (no gesture claimed it)" : `gesture "${g}"`) : "nothing claimed it"}`)
  }

  async up(name: ContactName): Promise<void> {
    const c = this.get(name)
    if (!c.down) {
      this.notes.push(`${name} wasn't down`)
      return
    }
    const g = describeTouch(touchId(name))
    const metaBefore = MetaToggle.active
    c.down = false
    this.emit(c, "ended")
    this.changed()
    await nextFrame()
    await nextFrame()
    if (g && g !== "pseudo") this.notes.push(`${name} up (was "${g}")`)
    if (MetaToggle.active !== metaBefore) this.notes.push(`MODE IS NOW ${MetaToggle.active ? "META" : "INK"}`)
  }

  /**
   * Moves a contact to (x, y) like a hand would: while down, a slightly wobbly, bowed
   * drag; while lifted, a gentle arc. `duration` in ms (default: a natural pace).
   */
  async move(
    name: ContactName,
    x: number,
    y: number,
    duration: number | undefined,
    canceled: () => boolean,
    fast: () => boolean,
  ): Promise<void> {
    return this.path(name, [{ x, y }], duration, canceled, fast)
  }

  /**
   * Moves a contact through `points` (from where it is now). Down: one continuous,
   * hand-drawn stroke/drag through them. Lifted: arcs from point to point.
   */
  async path(
    name: ContactName,
    points: Pt[],
    duration: number | undefined,
    canceled: () => boolean,
    fast: () => boolean,
  ): Promise<void> {
    const c = this.get(name)
    const from = { x: c.x, y: c.y }
    let path: Pt[]
    let ms: number
    if (c.down) {
      // Ink in ink mode gets a bit more character than a construction drag in meta mode.
      const wobble = name === "pencil" && !MetaToggle.active ? 1.5 : 0.9
      path = humanizePath([from, ...points], { wobble })
      ms = duration ?? Math.min(8000, naturalMs(path, 450))
    } else {
      path = [from]
      let prev = from
      for (const p of points) {
        path.push(...arcPath(prev, p).slice(1))
        prev = p
      }
      ms = duration ?? Math.min(3000, naturalMs(path, 1100, 120))
    }
    await this.trace(c, path, timePath(path, ms), canceled, fast)
    if (c.down) {
      const g = describeTouch(touchId(name))
      if (g) this.notes.push(`${name} dragging → "${g}"`)
    }
  }

  /**
   * Plays a timed path: each frame, every point whose time has come is emitted (like the
   * coalesced touches a real pencil delivers), so Inkling's ink follows the curve.
   */
  private async trace(c: Contact, path: Pt[], times: number[], canceled: () => boolean, fast: () => boolean): Promise<void> {
    const t0 = performance.now()
    let i = 1
    while (i < path.length) {
      if (canceled()) return
      const elapsed = fast() ? Infinity : performance.now() - t0
      while (i < path.length && times[i] <= elapsed) {
        c.x = path[i].x
        c.y = path[i].y
        if (c.down) this.emit(c, "moved")
        i++
      }
      this.changed()
      if (i < path.length) await nextFrame()
    }
    const last = path[path.length - 1]
    c.x = last.x
    c.y = last.y
    this.changed()
  }

  /** Lifts every contact that is down (cancel / end of a performance). */
  releaseAll(): void {
    for (const c of this.contacts.values()) {
      if (c.down) {
        c.down = false
        this.emit(c, "ended")
      }
    }
    this.changed()
  }

  /** Forgets lifted contacts (so their cursors disappear). */
  forgetLifted(): void {
    for (const [k, c] of this.contacts) if (!c.down) this.contacts.delete(k)
    this.changed()
  }
}
