/**
 * The voice bulb: Talk & Draw's on-screen control, drawn in Inkling's own SVG as a sibling
 * of the meta bulb (top left ↔ top right), plus a status line where Inkling shows its
 * status text, and a skip control that appears beside the bulb while the agent works.
 *
 * - finger press: start talking. Release after holding = send (push-to-talk); a quick tap
 *   latches it on, and the next tap sends. (The session decides; see session.ts.)
 * - the "⋯" under it, or a pencil tap on it: open / close the setup card (keys, instructions; it leads to the drawer).
 * - skip (⏵⏵, only while the agent works): fast-forward to the end state.
 *
 * Driven by REAL input only (session.ts routes touches near it here through the Events
 * hook), so the agent's injected touches can never press it.
 */
import { devLog } from "./devlog"
import SVG from "../app/Svg"

export type BulbState = "idle" | "listening" | "working" | "error"

const RADIUS = 14
const HIT_RADIUS = 30
const SKIP_OFFSET = 48 // the skip control's center, left of the bulb's
const MORE_OFFSET = 34 // the settings dots' center, below the bulb's

export interface BulbHandlers {
  /** A finger went down on the bulb. */
  press(): void
  /** That finger lifted after `heldMs`. */
  release(heldMs: number): void
  /** iOS took away the finger holding the bulb (the user is probably still talking). */
  lostHold?(): void
  /** The pencil tapped the bulb. */
  pencilTap(): void
  /** The skip control was tapped. */
  skip(): void
  /** The "⋯" under the bulb was tapped (settings). */
  more(): void
}

export class TalkBulb {
  private readonly g: SVGElement
  private readonly skipG: SVGElement
  /** The status line: one line at the bottom, pinned to its newest words when it's too long. */
  private readonly status: HTMLElement
  private readonly statusLine: HTMLElement
  private readonly statusText: HTMLElement
  private readonly statusGuess: HTMLElement
  private statusTimer: number | null = null
  private press: { id: number; t0: number; target: "bulb" | "skip" | "more"; pencil: boolean } | null = null
  /** Touches iOS cancelled (the wrapper reports those as ended too). */
  private cancelled = new Set<number>()
  private readonly moreG: SVGElement
  private state: BulbState = "idle"
  /** Space taken on the right (the open drawer): the bulb sits just left of it. */
  private rightInset = 0

  constructor(private readonly handlers: BulbHandlers) {
    this.skipG = SVG.add("g", SVG.guiElm, { class: "tad-skip" })
    SVG.add("circle", this.skipG, { class: "hit", r: 13 })
    SVG.add("path", this.skipG, { class: "glyph", d: "M -7 -6 L 0 0 L -7 6 Z M 1 -6 L 8 0 L 1 6 Z" })
    // Settings: three small dots under the bulb (a pencil tap on the bulb does the same).
    this.moreG = SVG.add("g", SVG.guiElm, { class: "tad-more" })
    SVG.add("circle", this.moreG, { class: "hit", r: 12 })
    for (const dx of [-6, 0, 6]) SVG.add("circle", this.moreG, { class: "dot", cx: dx, cy: 0, r: 1.6 })
    this.g = SVG.add("g", SVG.guiElm, { class: "tad-bulb", state: "idle" })
    SVG.add("circle", this.g, { class: "orbit", r: RADIUS + 6 })
    SVG.add("circle", this.g, { class: "ring", r: RADIUS })
    SVG.add("circle", this.g, { class: "mouth", r: RADIUS - 6 })
    this.status = document.createElement("div")
    this.status.className = "tad-status"
    this.statusLine = document.createElement("span")
    this.statusLine.className = "line"
    this.statusText = document.createElement("span")
    this.statusGuess = document.createElement("span")
    this.statusGuess.className = "guess"
    this.statusLine.append(this.statusText, this.statusGuess)
    this.status.appendChild(this.statusLine)
    document.body.appendChild(this.status)
    this.place()
    window.addEventListener("resize", () => this.place())
  }

  setRightInset(px: number) {
    this.rightInset = px
    this.place()
  }

  get center() {
    return { x: window.innerWidth - this.rightInset - 30, y: 30 }
  }

  private get skipCenter() {
    const c = this.center
    return { x: c.x - SKIP_OFFSET, y: c.y }
  }

  private place() {
    const c = this.center
    const s = this.skipCenter
    this.g.setAttribute("style", `translate: ${c.x}px ${c.y}px`)
    this.skipG.setAttribute("style", `translate: ${s.x}px ${s.y}px`)
    this.moreG.setAttribute("style", `translate: ${c.x}px ${c.y + MORE_OFFSET}px`)
  }

  /** Which control (if any) is at this point. The skip control only exists while working. */
  private targetAt(p: { x: number; y: number }): "bulb" | "skip" | "more" | null {
    const c = this.center
    if (Math.hypot(p.x - c.x, p.y - (c.y + MORE_OFFSET)) <= 14) return "more"
    if (Math.hypot(p.x - c.x, p.y - c.y) <= HIT_RADIUS) return "bulb"
    const s = this.skipCenter
    if (this.state === "working" && Math.hypot(p.x - s.x, p.y - s.y) <= 20) return "skip"
    return null
  }

  hits(p: { x: number; y: number }): boolean {
    return this.targetAt(p) != null
  }

  /** Real input on the bulb or the skip control (began / moved / ended for one touch). */
  touch(id: number, type: "pencil" | "finger", state: "began" | "moved" | "ended", p: { x: number; y: number }) {
    if (state === "began") {
      const target = this.targetAt(p)
      if (this.press || !target) return
      this.press = { id, t0: performance.now(), target, pencil: type === "pencil" }
      devLog("bulb down", target, type)
      if (target === "bulb") {
        this.g.classList.add("pressed")
        if (type === "finger") this.handlers.press()
      } else if (target === "skip") {
        this.skipG.classList.add("pressed")
      }
    } else if (state === "ended" && this.press?.id === id) {
      const { t0, target, pencil } = this.press
      this.press = null
      const wasCancelled = this.cancelled.delete(id)
      devLog("bulb up", target, `${Math.round(performance.now() - t0)}ms`, wasCancelled ? "(CANCELLED by iOS)" : "")
      this.g.classList.remove("pressed")
      this.skipG.classList.remove("pressed")
      if (target === "skip") {
        this.skipG.classList.add("on")
        this.handlers.skip()
      } else if (target === "more") {
        this.handlers.more()
      } else if (pencil) {
        this.handlers.pencilTap()
      } else if (wasCancelled) {
        // iOS took the touch away (the finger is probably still down): keep listening rather
        // than send half a question. A tap on the bulb sends.
        this.handlers.release(0)
        this.handlers.lostHold?.()
      } else {
        this.handlers.release(performance.now() - t0)
      }
    }
  }

  /** The wrapper says iOS cancelled this touch; its "ended" follows. */
  touchCancelled(id: number) {
    if (this.press?.id === id) this.cancelled.add(id)
  }

  /** Is this touch id the one pressing the bulb / skip control? */
  owns(id: number) {
    return this.press?.id === id
  }

  setState(state: BulbState) {
    this.state = state
    this.g.setAttribute("state", state)
    this.skipG.setAttribute("state", state)
    if (state !== "working") this.skipG.classList.remove("on")
  }

  /** Text on Inkling's status line; `user` colors it as the user's words. Null hides it. */
  setStatus(text: string | null, opts: { user?: boolean; hideAfterMs?: number } = {}) {
    if (this.statusTimer != null) clearTimeout(this.statusTimer)
    this.statusTimer = null
    this.statusText.textContent = text ?? ""
    this.statusGuess.textContent = ""
    this.status.classList.toggle("user", !!opts.user)
    this.fitStatus()
    this.status.style.opacity = text ? "1" : "0"
    if (text && opts.hideAfterMs) {
      this.statusTimer = window.setTimeout(() => (this.status.style.opacity = "0"), opts.hideAfterMs)
    }
  }

  /**
   * The live transcript while the user talks: the words the recognizer is sure of, then its
   * running guess at the rest (lighter, since it may still change).
   */
  setTranscript(final: string, guess: string) {
    if (this.statusTimer != null) clearTimeout(this.statusTimer)
    this.statusTimer = null
    const sure = final.trim()
    const maybe = guess.trim()
    this.statusText.textContent = `“${sure}${sure && maybe ? " " : ""}`
    this.statusGuess.textContent = `${maybe}”`
    this.status.classList.add("user")
    this.status.style.opacity = sure || maybe ? "1" : "0"
    this.fitStatus()
  }

  /** Too long for the line: glide it left so the newest words stay in view (the oldest fade out). */
  private fitStatus() {
    const over = this.statusLine.scrollWidth - this.status.clientWidth
    this.status.classList.toggle("overflowing", over > 1)
    this.statusLine.style.transform = over > 1 ? `translateX(${-over}px)` : ""
  }

  dispose() {
    this.g.remove()
    this.skipG.remove()
    this.moreG.remove()
    this.status.remove()
  }
}
