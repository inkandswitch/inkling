/**
 * The iPad's own text-to-speech (AVSpeechSynthesizer, via the wrapper — see NativeVoice.swift):
 * free and offline, and with an Enhanced or Premium voice quite natural. A sentence comes back
 * as a WAV clip with word start times, the same shape as an ElevenLabs clip, so it goes through
 * the same queue, prefetching and word anchors (say.ts playClip).
 */
import { inWrapper, send } from "../lib/wrapper"
import { devLog } from "./devlog"
import type { TtsClip } from "./say"

export interface IosVoice {
  id: string
  name: string
  quality: "premium" | "enhanced" | "default"
  lang: string
}

const IOS_VOICE_STORAGE = "talkAndDraw.iosVoice"
const QUALITY_RANK = { premium: 0, enhanced: 1, default: 2 } as const

let nextId = 1
const pending = new Map<number, (m: any) => void>()

/** Called from index.ts's window.tadNative for "voices" and "synth" messages. */
export function onNativeVoiceMessage(m: { id: number }) {
  const done = pending.get(m.id)
  pending.delete(m.id)
  done?.(m)
}

function ask<T>(op: string, body: Record<string, unknown>, timeoutMs: number): Promise<T | null> {
  if (!inWrapper()) return Promise.resolve(null)
  const id = nextId++
  return new Promise<T | null>((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      resolve(null)
    }, timeoutMs)
    pending.set(id, (m) => {
      clearTimeout(timer)
      resolve(m as T)
    })
    send("tad", { op, id, ...body })
  })
}

let voicesP: Promise<IosVoice[]> | null = null

/** The iPad's English voices, best first (Premium, Enhanced, then the rest; US English first). */
export function listIosVoices(): Promise<IosVoice[]> {
  voicesP ??= ask<{ voices: IosVoice[] }>("listVoices", {}, 4000).then((m) => {
    const list = m?.voices ?? []
    if (!list.length) voicesP = null // (try again later)
    return list.sort(
      (a, b) =>
        QUALITY_RANK[a.quality] - QUALITY_RANK[b.quality] ||
        Number(b.lang === "en-US") - Number(a.lang === "en-US") ||
        a.name.localeCompare(b.name),
    )
  })
  return voicesP
}

export function getIosVoiceId(): string | null {
  try {
    return localStorage.getItem(IOS_VOICE_STORAGE)
  } catch {
    return null
  }
}

export function setIosVoiceId(id: string | null): void {
  try {
    if (id) localStorage.setItem(IOS_VOICE_STORAGE, id)
    else localStorage.removeItem(IOS_VOICE_STORAGE)
  } catch {}
}

/** The chosen voice, or the best one on the device. */
async function voiceToUse(): Promise<string | null> {
  const chosen = getIosVoiceId()
  const voices = await listIosVoices()
  if (chosen && voices.some((v) => v.id === chosen)) return chosen
  return voices[0]?.id ?? null
}

/** Renders `text` with the iPad's voice. null when not in the wrapper or it fails. */
export async function iosSynthesize(text: string, opts: { rate?: number; voice?: string } = {}): Promise<TtsClip | null> {
  if (!inWrapper() || !text.trim()) return null
  const voice = opts.voice ?? (await voiceToUse())
  const t = performance.now()
  const m = await ask<{ wav?: string; words?: { charIndex: number; t0: number; t1: number }[]; error?: string }>(
    "synthesize",
    { text, voice, rate: opts.rate ?? 1 },
    10000,
  )
  if (!m?.wav) {
    devLog("iPad voice failed:", m?.error ?? "no answer")
    return null
  }
  const bytes = Uint8Array.from(atob(m.wav), (c) => c.charCodeAt(0))
  if (nextId < 6) devLog("iPad voice:", `${Math.round(performance.now() - t)}ms for ${text.length} chars, ${m.words?.length ?? 0} word times`)
  return { blob: new Blob([bytes], { type: "audio/wav" }), words: m.words ?? [] }
}
