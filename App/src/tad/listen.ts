/**
 * Hearing the user during a session, with word times relative to the session's t0.
 * Transcripts come from Whisper (transcribe.ts, word timestamps), as in the Livelymerge /
 * Patchwork versions.
 *
 * - In the iPad wrapper the page can't use the mic (it's served over http), so the wrapper
 *   records 16 kHz audio natively and hands it over when listening stops. Apple's recognizer
 *   runs alongside it for the live preview on the status line, and its transcript is the
 *   fallback when Whisper isn't loaded yet or fails.
 * - In a browser: MediaRecorder for the whole session, then Whisper.
 *
 * Native → JS messages arrive at `window.tadNative({type, ...})` (see index.ts).
 */
import type { TranscriptWord } from "./message"
import { loadWhisper, transcribe, transcribePcm, whisperReady, whisperTooSlow } from "./transcribe"
import { inWrapper, send } from "../lib/wrapper"
import { devLog } from "./devlog"

export interface Heard {
  status: "whisper" | "native" | "failed" | "stubbed"
  text?: string
  words: TranscriptWord[]
  info?: string
}

export interface Listening {
  /** Stops listening and resolves with what was heard. */
  stop(): Promise<Heard>
  /** Drops everything (session aborted). */
  abort(): void
}

export type ListenStatus = (text: string | null) => void
/** The live transcript: the words the recognizer is sure of, and its current guess at the rest. */
export type ListenWords = (final: string, guess: string) => void

// ---- native (wrapper) ------------------------------------------------------------

type NativeMsg =
  | { type: "listenStarted"; prerollSeconds?: number }
  | { type: "listenPartial"; text: string; final?: string; volatile?: string }
  | { type: "listenAudio"; sampleRate: number; pcm: string }
  | { type: "listenFinal"; text: string; words: { word: string; start: number; end: number }[]; onDevice?: boolean; engine?: string }
  | { type: "listenLog"; message: string }
  | { type: "listenError"; message: string }

let nativeListener: ((m: NativeMsg) => void) | null = null

/** Called from index.ts's window.tadNative for listen* messages. */
export function onNativeListenMessage(m: NativeMsg) {
  if (m.type === "listenLog") return devLog("wrapper:", m.message)
  nativeListener?.(m)
}

/** base64 little-endian Int16 → Float32 in [-1, 1). */
export function pcmFromBase64(b64: string): Float32Array {
  const bin = atob(b64)
  const n = bin.length >> 1
  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    let v = bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8)
    if (v >= 0x8000) v -= 0x10000
    out[i] = v / 32768
  }
  return out
}

/** Too quiet to be speech (Whisper "hears" words in silence). */
function silent(samples: Float32Array): boolean {
  let peak = 0
  for (let i = 0; i < samples.length; i++) peak = Math.max(peak, Math.abs(samples[i]))
  return peak < 0.004
}

/** How long Whisper may take after Apple's transcript is ready. */
const WHISPER_GRACE_MS = 1500

const after = <T,>(ms: number, v: T) => new Promise<T>((r) => setTimeout(() => r(v), ms))

function listenNative(rel: () => number, status: ListenStatus, words?: ListenWords): Listening {
  let startedAtRel: number | null = null
  let done = false
  let gotAudio!: (a: Float32Array | null) => void
  const audio = new Promise<Float32Array | null>((r) => (gotAudio = r))
  let gotApple!: (h: Heard) => void
  const apple = new Promise<Heard>((r) => (gotApple = r))
  const t0 = performance.now()
  nativeListener = (m) => {
    if (done) return
    switch (m.type) {
      case "listenStarted":
        // The audio begins with a short pre-roll from before this moment (the always-on mic
        // keeps the last ~0.6 s), so its time 0 is that much earlier.
        startedAtRel = rel() - (m.prerollSeconds ?? 0) * 1000
        devLog("listen: started", `(pre-roll ${(m.prerollSeconds ?? 0).toFixed(2)}s)`)
        break
      case "listenPartial":
        if (words && m.final != null) words(m.final, m.volatile ?? "")
        else status(`“${m.text}”`) // (the status line keeps the newest words in view)
        break
      case "listenAudio":
        devLog("listen: audio", `${((m.pcm.length * 3) / 4 / 32000).toFixed(1)}s`)
        gotAudio(m.pcm ? pcmFromBase64(m.pcm) : new Float32Array(0))
        break
      case "listenFinal": {
        devLog("listen: iOS final", JSON.stringify(m.text).slice(0, 120))
        gotAudio(null) // (never comes after the final)
        const off = (startedAtRel ?? 0) / 1000
        const words = m.words.map((w) => ({ word: w.word, t0: w.start + off, t1: w.end + off }))
        gotApple({
          status: "native",
          text: m.text,
          words,
          info: `iOS ${m.engine ?? "SFSpeechRecognizer"}${m.onDevice ? " (on device)" : ""}, ${Math.round(performance.now() - t0)}ms session`,
        })
        break
      }
      case "listenError":
        devLog("listen: error", m.message)
        gotAudio(null)
        gotApple({ status: "failed", words: [], info: m.message })
        break
    }
  }
  // The raw recording is only for Whisper: don't ship megabytes of audio into the page when
  // Whisper isn't used here (the iPad).
  const wantAudio = !whisperTooSlow()
  send("tad", { op: "listenStart", audio: wantAudio })

  const appleResult = async (why: string): Promise<Heard> => {
    // The recognizer finishes the last words after the audio ends; don't wait forever.
    const h = await Promise.race([apple, after<Heard>(6000, { status: "failed", words: [], info: "no final result from the recognizer" })])
    return { ...h, info: `${h.info ?? ""} (${why})` }
  }

  return {
    async stop() {
      send("tad", { op: "listenStop" })
      try {
        if (!wantAudio) return await appleResult("Whisper isn't used on this device")
        const samples = await Promise.race([audio, after(4000, null)])
        if (!samples) return await appleResult("no audio from the wrapper")
        if (samples.length < 1600 || silent(samples)) {
          return { status: "whisper", text: "", words: [], info: "silence" }
        }
        if (whisperTooSlow()) return await appleResult("Whisper is too slow on this device")
        if (!whisperReady()) {
          if (!whisperTooSlow()) loadWhisper().catch(() => {}) // (for next time)
          return await appleResult("Whisper is still loading")
        }
        const seconds = samples.length / 16000
        // Whisper is better, but not worth a pause: once Apple's transcript is in (it usually
        // is within ~0.1 s), Whisper gets a moment more, then Apple's is used.
        const appleIn = apple.then(() => after(WHISPER_GRACE_MS, null))
        const r = await Promise.race([
          transcribePcm(samples, startedAtRel ?? 0).catch((err) => err as Error),
          appleIn,
          after(8000, null),
        ])
        if (r && !(r instanceof Error)) {
          return {
            status: "whisper",
            text: r.text,
            words: r.words,
            info: `${r.model} on ${r.device}, ${seconds.toFixed(1)}s of audio in ${r.ms.toFixed(0)}ms`,
          }
        }
        return await appleResult(r ? `Whisper failed: ${r.message}` : "Whisper took too long")
      } finally {
        done = true
        nativeListener = null
      }
    },
    abort() {
      done = true
      nativeListener = null
      send("tad", { op: "listenCancel" })
    },
  }
}

// ---- browser (MediaRecorder + Whisper) ------------------------------------------------

function listenWeb(rel: () => number, status: ListenStatus): Listening {
  let stream: MediaStream | null = null
  let recorder: MediaRecorder | null = null
  const chunks: Blob[] = []
  let startedAtRel: number | null = null
  let error: string | null = null
  let stopped: Promise<Blob | null> | null = null
  let aborted = false

  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
    error = "no microphone API here (needs https or localhost)"
  } else {
    navigator.mediaDevices
      .getUserMedia({ audio: true })
      .then((s) => {
        if (aborted) {
          s.getTracks().forEach((t) => t.stop())
          return
        }
        stream = s
        const mimeType = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"].find((m) => MediaRecorder.isTypeSupported(m))
        const rec = new MediaRecorder(s, mimeType ? { mimeType } : undefined)
        recorder = rec
        rec.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) chunks.push(ev.data)
        }
        rec.onstart = () => (startedAtRel = rel())
        stopped = new Promise<Blob | null>((resolve) => {
          rec.onstop = () => resolve(chunks.length ? new Blob(chunks, { type: rec.mimeType }) : null)
          rec.onerror = () => resolve(null)
        })
        rec.start()
      })
      .catch((err) => {
        error = err?.message ? String(err.message) : String(err)
        status(`no mic: ${error}`)
      })
  }
  // Warm Whisper up while the user talks.
  loadWhisper((p) => status(p)).catch(() => {})

  return {
    async stop() {
      let blob: Blob | null = null
      const rec = recorder as MediaRecorder | null
      if (rec && rec.state !== "inactive") {
        rec.stop()
        blob = stopped ? await stopped : null
      }
      ;(stream as MediaStream | null)?.getTracks().forEach((t) => t.stop())
      if (!blob) return { status: error ? "failed" : "stubbed", words: [], info: error ?? "no audio recorded" }
      try {
        const r = await transcribe(blob, startedAtRel ?? 0, (p) => status(p))
        return { status: "whisper", text: r.text, words: r.words, info: `${r.model} on ${r.device}, ${r.ms.toFixed(0)}ms` }
      } catch (err) {
        return { status: "failed", words: [], info: err instanceof Error ? err.message : String(err) }
      }
    },
    abort() {
      aborted = true
      const rec = recorder as MediaRecorder | null
      if (rec && rec.state !== "inactive") rec.stop()
      ;(stream as MediaStream | null)?.getTracks().forEach((t) => t.stop())
    },
  }
}

/** Starts listening; `rel()` is ms since the session's t0. */
export function listen(rel: () => number, status: ListenStatus, words?: ListenWords): Listening {
  return inWrapper() ? listenNative(rel, status, words) : listenWeb(rel, status)
}

/** Preload what listening needs, so the first question isn't slow (Alex's rule). */
export function preloadListening(): void {
  if (inWrapper()) send("tad", { op: "listenPrepare" }) // asks for mic + speech permission up front
  // (Not where it proved far too slow: the iPad wrapper's wasm took ~55 s per question.)
  if (!whisperTooSlow()) loadWhisper().catch(() => {})
}
