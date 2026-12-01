/**
 * The two API keys Talk & Draw needs: Anthropic (required: the agent) and ElevenLabs
 * (optional: a natural voice; without it, the built-in voice speaks).
 *
 * Where a key comes from, first match wins:
 * 1. typed into the setup card in this browser (localStorage, per origin);
 * 2. the iPad's Keychain — the wrapper injects saved keys as `window.__tadDevice` before the
 *    page loads, so keys entered once work for every server (dev Mac, release, branches);
 * 3. this Mac's `App/.env.local` (ANTHROPIC_API_KEY / ELEVENLABS_API_KEY), served by the
 *    Vite dev server at /__tad/keys to localhost only — zero setup in a desktop browser.
 *
 * Saving in the wrapper also writes the Keychain, so the next server you load has them too.
 */
import Anthropic from "@anthropic-ai/sdk"
import { inWrapper, send } from "../lib/wrapper"

export type KeyName = "anthropic" | "elevenlabs"
export type KeySource = "browser" | "device" | "mac"

// Same storage names as the Livelymerge / Patchwork versions.
const STORAGE: Record<KeyName, string> = {
  anthropic: "talkAndDraw.anthropicApiKey",
  elevenlabs: "talkAndDraw.elevenLabsApiKey",
}

/** What the wrapper injected from the iPad (Keychain keys, edited prompt): see DeviceSettings.swift. */
const device = ((window as any).__tadDevice ?? {}) as Partial<Record<KeyName | "systemPrompt", string>>
const fromDevice: Partial<Record<KeyName, string>> = { anthropic: device.anthropic, elevenlabs: device.elevenlabs }
const fromMac: Partial<Record<KeyName, string>> = {}

function storage(): Storage | null {
  try {
    return window.localStorage
  } catch {
    return null
  }
}

export function getKey(name: KeyName): string | null {
  return storage()?.getItem(STORAGE[name]) || fromDevice[name] || fromMac[name] || null
}

export function keySource(name: KeyName): KeySource | null {
  if (storage()?.getItem(STORAGE[name])) return inWrapper() ? "device" : "browser"
  if (fromDevice[name]) return "device"
  if (fromMac[name]) return "mac"
  return null
}

export function hasKey(name: KeyName): boolean {
  return !!getKey(name)
}

/** Saves (or with null, forgets) a key — here, and in the iPad's Keychain when in the wrapper. */
export function setKey(name: KeyName, value: string | null): void {
  const v = value?.trim() || null
  if (v) storage()?.setItem(STORAGE[name], v)
  else storage()?.removeItem(STORAGE[name])
  if (inWrapper()) {
    if (v) fromDevice[name] = v
    else delete fromDevice[name]
    send("tad", { op: "saveKeys", anthropic: fromDevice.anthropic ?? null, elevenlabs: fromDevice.elevenlabs ?? null })
  }
  for (const fn of listeners) fn()
}

let setupRequested: (reason?: string) => void = () => {}
/** The setup card registers here; anything that finds a key missing calls needSetup(). */
export function onSetupNeeded(fn: (reason?: string) => void) {
  setupRequested = fn
}
export function needSetup(reason?: string) {
  setupRequested(reason)
}

const listeners = new Set<() => void>()
export function onKeysChanged(fn: () => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

/** An edited system prompt saved on the iPad (the wrapper injects it), if any. */
export function deviceSystemPrompt(): string | null {
  return device.systemPrompt || null
}

/** Saves an edited system prompt on the iPad too (null = back to the default). */
export function saveDeviceSystemPrompt(text: string | null): void {
  device.systemPrompt = text ?? undefined
  if (inWrapper()) send("tad", { op: "saveSystemPrompt", text })
}

/** Picks up keys from this Mac's .env.local when the page is served to localhost by Vite. */
export async function loadMacKeys(): Promise<void> {
  if (!["localhost", "127.0.0.1", "[::1]"].includes(location.hostname)) return
  try {
    const res = await fetch("/__tad/keys", { cache: "no-store" })
    if (!res.ok) return
    const k = (await res.json()) as Partial<Record<KeyName, string>>
    if (k.anthropic) fromMac.anthropic = k.anthropic
    if (k.elevenlabs) fromMac.elevenlabs = k.elevenlabs
    for (const fn of listeners) fn()
  } catch {
    /* not served by our dev server: fine */
  }
}

/** "sk-ant-api03-…3f9a": enough to recognize a key without showing it. */
export function maskKey(key: string): string {
  const k = key.trim()
  if (k.length <= 12) return "•".repeat(k.length)
  return `${k.slice(0, Math.min(10, k.indexOf("-", 7) > 0 ? k.indexOf("-", 7) + 1 : 6))}…${k.slice(-4)}`
}

export interface Check {
  ok: boolean
  message: string
}

/** Checks an Anthropic key with the cheapest real call there is (list one model). */
export async function checkAnthropic(key: string): Promise<Check> {
  try {
    const client = new Anthropic({ apiKey: key.trim(), dangerouslyAllowBrowser: true, maxRetries: 0 })
    await client.models.list({ limit: 1 })
    return { ok: true, message: "works" }
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) return { ok: false, message: "Anthropic didn't accept this key" }
    if (err instanceof Anthropic.PermissionDeniedError) return { ok: false, message: "this key isn't allowed to use the API" }
    if (err instanceof Anthropic.APIError) return { ok: false, message: `Anthropic said: ${err.status ?? ""} ${err.message}`.trim() }
    return { ok: false, message: "couldn't reach Anthropic — check the network" }
  }
}

/**
 * Checks an ElevenLabs key by saying a few words with it (restricted keys often can't read
 * account info, but can always speak). Resolves with the audio, so the card can play it.
 */
export async function checkElevenLabs(key: string, voiceId: string, modelId: string): Promise<Check & { audio?: Blob }> {
  try {
    const res = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voiceId}?output_format=mp3_44100_64`, {
      method: "POST",
      headers: { "xi-api-key": key.trim(), "content-type": "application/json" },
      body: JSON.stringify({ text: "Hi! This is how I'll sound.", model_id: modelId }),
    })
    if (res.ok) return { ok: true, message: "works", audio: await res.blob() }
    let detail = ""
    try {
      const j = await res.json()
      detail = j?.detail?.message ?? j?.detail?.status ?? ""
    } catch {
      /* ignore */
    }
    if (res.status === 401) return { ok: false, message: "ElevenLabs didn't accept this key" }
    if (res.status === 402 || /quota|credit/i.test(detail)) return { ok: false, message: "this ElevenLabs account is out of credits" }
    return { ok: false, message: `ElevenLabs said: ${res.status} ${detail}`.trim() }
  } catch {
    return { ok: false, message: "couldn't reach ElevenLabs — check the network" }
  }
}
