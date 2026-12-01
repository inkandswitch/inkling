/**
 * Talk & Draw for Inkling: talk to an AI while drawing with disappearing ink; it answers by
 * talking, drawing, and using Inkling's own gestures (building, fixing and demonstrating
 * mechanisms). Ported from the Livelymerge and Patchwork versions.
 *
 * Talking: hold the voice bulb (top right) while you talk, or tap it on and tap again to
 * send; the Pencil Pro squeeze works the same way; ctrl-space / Esc on a keyboard.
 * Disappearing ink: draw with the pencil while one finger rests in empty space.
 * Skip ahead: the ⏵⏵ control beside the bulb while the agent works. Settings (keys,
 * instructions): pencil-tap the bulb.
 *
 * Console: `talkAndDraw.say("explain how this works")` sends a typed request;
 * `talkAndDraw.perform([...])` runs a script by hand; `talkAndDraw.drawer()`.
 */
import { Screen } from "./screen"
import { startAssist, type AssistHandle } from "./session"
import { onNativeListenMessage, preloadListening } from "./listen"
import { devLog } from "./devlog"
import { getIosVoiceId, listIosVoices, onNativeVoiceMessage } from "./iosvoice"
import { setDeviceVolume, setVoiceMode } from "./tts"
import { inWrapper, onNativeClipboard, send } from "../lib/wrapper"
import { loadMacKeys } from "./keys"

export function startTalkAndDraw(): AssistHandle {
  const svg = document.querySelector("svg") as SVGSVGElement
  const screen = new Screen(svg)
  const handle = startAssist(screen, document.body)

  // Native → JS messages from the wrapper (speech recognition, mostly).
  // The wrapper says when iOS cancelled a touch (it then reports it as ended).
  ;(window as any).tadTouchCancelled = (ids: number[], why: string, info?: { down: number; at: number[][] }) => {
    devLog("touch", why, ids, info ? `(${info.down} down; at ${info.at.map((p) => p.join(",")).join(" ")})` : "")
    for (const id of ids) handle.touchCancelled(id)
  }

  ;(window as any).tadNative = (m: { type: string }) => {
    if (m.type.startsWith("listen")) onNativeListenMessage(m as any)
    else if (m.type === "clipboard") onNativeClipboard(m as any)
    else if (m.type === "voices" || m.type === "synth") onNativeVoiceMessage(m as any)
    else if (m.type === "volume") setDeviceVolume((m as any).level)
    else console.log("Talk & Draw: native message", m)
  }

  // The pencil starts and ends sessions, so the user never has to reach for a button.
  // Squeeze works like the voice bulb: squeeze-and-hold to talk, or a quick squeeze to latch
  // on (and another to send). A double-tap toggles.
  let squeezeT0 = 0
  ;(window as any).pencilSqueeze = (e: { phase: string }) => {
    devLog("pencil squeeze", e.phase)
    if (e.phase === "began") {
      squeezeT0 = performance.now()
      handle.talkPress()
    } else {
      handle.talkRelease(performance.now() - squeezeT0)
    }
  }
  ;(window as any).pencilTap = () => handle.toggle()

  if (inWrapper()) document.documentElement.classList.add("in-wrapper")

  // When the on-screen keyboard goes away after editing a key or the prompt, put the page back
  // where it was (iOS scrolls it up to show the field, and doesn't scroll back by itself).
  document.addEventListener("focusout", () => setTimeout(() => window.scrollTo(0, 0), 60))

  // Keys from this Mac's .env.local, when served to localhost by Vite (see vite.config.js).
  void loadMacKeys()

  // Preload the mic (and Whisper in a browser) now: the first question is a bad time.
  // Errors go to the dev log too (on the iPad there's no console to look at).
  const report = (what: string, err: unknown) =>
    devLog(what, err instanceof Error ? `${err.message} ${(err.stack ?? "").split("\n").slice(0, 4).join(" | ")}` : String(err))
  window.addEventListener("error", (e) => report("page error:", e.error ?? e.message))
  window.addEventListener("unhandledrejection", (e) => report("unhandled rejection:", e.reason))
  window.addEventListener("inkling-hook-error", (e) => report("input hook error:", (e as CustomEvent).detail))
  preloadListening()
  if (inWrapper()) send("tad", { op: "volume" }) // (speech shows as bubbles at volume 0)
  // Trial (Alex, 2026-12-01): the iPad's own voice instead of ElevenLabs, once per device —
  // switch back in Setup › Voice. Logs which voices the iPad has.
  if (inWrapper()) {
    try {
      if (localStorage.getItem("talkAndDraw.ipadVoiceTrial") !== "1") {
        localStorage.setItem("talkAndDraw.ipadVoiceTrial", "1")
        setVoiceMode("browser")
        devLog("voice: switched to the iPad's own voice for the trial")
      }
    } catch {}
    void listIosVoices().then((v) =>
      devLog("iPad voices:", v.slice(0, 12).map((x) => `${x.name} (${x.quality}, ${x.lang})`).join(", "), `— using ${getIosVoiceId() ?? v[0]?.name ?? "none"}`),
    )
  }
  void screen.refresh()
  return handle
}
