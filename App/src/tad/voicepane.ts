/**
 * The setup card's Voice tab: who the agent sounds like.
 *
 * - Speak with: ElevenLabs (natural; uses credits), Built-in (free, on the device), or Silent
 *   (speech shows as bubbles).
 * - ElevenLabs: the account's voices with ▶ samples (ElevenLabs' own sample clips — plain
 *   audio files, so no credits as far as we can tell), the model with its cost, and the
 *   credits left this period. If the key can't list voices, the premade ones are offered and
 *   a sample is synthesized instead (a few credits).
 * - Built-in: the device's English voices, nicest first, with free samples. This voice also
 *   takes over whenever ElevenLabs can't speak (no key, out of credits, network).
 */
import { checkElevenLabs, getKey } from "./keys"
import {
  ELEVEN_MODEL_INFO,
  KNOWN_VOICES,
  costPerMinute,
  elevenDisabledReason,
  getBrowserVoiceName,
  getElevenCredits,
  getElevenModel,
  getVoiceMode,
  getVoiceName,
  listBrowserVoices,
  listElevenVoices,
  setBrowserVoiceName,
  setElevenModel,
  setVoiceMode,
  setVoiceName,
  type ElevenCredits,
  type ElevenVoice,
  type VoiceMode,
} from "./tts"
import { getIosVoiceId, iosSynthesize, listIosVoices, setIosVoiceId, type IosVoice } from "./iosvoice"
import { inWrapper } from "../lib/wrapper"

export const VOICE_PANE_CSS = `
.tad-setup .modes{display:flex;gap:6px;margin:2px 0 10px}
.tad-setup .modes button.on{background:var(--grey1);border-color:var(--grey3);font-weight:600}
.tad-setup .notice{font-size:13px;color:var(--grey3);margin:0 0 8px;min-height:0}
.tad-setup .notice.warn{color:var(--eraser)}
.tad-setup .vsec{border-top:1px solid var(--grey1);padding:10px 0 4px}
.tad-setup .vsec h3{margin:0 0 6px;font:600 14px system-ui,sans-serif;display:flex;gap:8px;align-items:baseline}
.tad-setup .vsec h3 span{font-weight:400;color:var(--grey3);font-size:12.5px}
.tad-setup .credits,.tad-setup .cost,.tad-setup .hint{font-size:12.5px;color:var(--grey3);margin:2px 0 6px}
.tad-setup .modelrow{display:flex;gap:8px;align-items:center;margin:4px 0 8px;font-size:13px}
.tad-setup .modelrow select{font:13px system-ui,sans-serif;padding:5px 8px;border-radius:8px;border:1px solid var(--grey1);
  background:var(--bg-color);color:var(--grey5)}
.tad-setup .vlist{max-height:min(30vh,260px);overflow:auto;border:1px solid var(--grey1);border-radius:10px;touch-action:pan-y}
.tad-setup .vrow{display:flex;gap:10px;align-items:center;padding:7px 10px;border-top:1px solid color-mix(in lch, var(--grey1) 60%, transparent);cursor:pointer}
.tad-setup .vrow:first-child{border-top:none}
.tad-setup .vrow.on{background:color-mix(in lch, var(--tad-ai-ink) 10%, var(--bg-color))}
.tad-setup .vrow .play{padding:5px 9px;border-radius:50%;font-size:12px;line-height:1}
.tad-setup .vrow .who{flex:1;min-width:0}
.tad-setup .vrow .who b{font-weight:600}
.tad-setup .vrow .meta{color:var(--grey3);font-size:12px;margin-left:6px}
.tad-setup .vrow .desc{color:var(--grey3);font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tad-setup .vrow .check{color:var(--tad-ai-ink);font-weight:700;visibility:hidden}
.tad-setup .vrow.on .check{visibility:visible}
`

const SAMPLE_TEXT = "Hi! Let me show you how this mechanism works."

export class VoicePane {
  readonly el: HTMLElement
  private readonly modeButtons: Record<VoiceMode, HTMLButtonElement>
  private readonly notice: HTMLElement
  private readonly elevenSec: HTMLElement
  private readonly credits: HTMLElement
  private readonly modelSelect: HTMLSelectElement
  private readonly cost: HTMLElement
  private readonly elevenList: HTMLElement
  private readonly builtinSec: HTMLElement
  private readonly builtinList: HTMLElement
  private elevenVoices: ElevenVoice[] | null = null
  private elevenError: string | null = null
  private account: ElevenCredits | null = null
  private loadedFor: string | null = null
  private audio: HTMLAudioElement | null = null
  private iosVoices: IosVoice[] | null = null

  constructor() {
    const el = (this.el = document.createElement("div"))
    el.className = "pane"
    const intro = document.createElement("p")
    intro.className = "why"
    intro.textContent = "Who the agent sounds like. Tap ▶ to hear a voice, tap a row to choose it."
    const modes = document.createElement("div")
    modes.className = "modes"
    const mode = (m: VoiceMode, label: string) => {
      const b = document.createElement("button")
      b.textContent = label
      b.addEventListener("click", () => {
        setVoiceMode(m)
        this.render()
      })
      modes.appendChild(b)
      return b
    }
    this.modeButtons = {
      elevenlabs: mode("elevenlabs", "ElevenLabs"),
      browser: mode("browser", "Built-in (free)"),
      mute: mode("mute", "Silent (bubbles)"),
    }
    this.notice = document.createElement("div")
    this.notice.className = "notice"

    // ElevenLabs
    const es = (this.elevenSec = document.createElement("div"))
    es.className = "vsec"
    es.innerHTML = `<h3>ElevenLabs voices <span>natural; uses your ElevenLabs credits</span></h3>`
    this.credits = document.createElement("div")
    this.credits.className = "credits"
    const modelRow = document.createElement("div")
    modelRow.className = "modelrow"
    const ml = document.createElement("span")
    ml.textContent = "Model"
    this.modelSelect = document.createElement("select")
    for (const [id, info] of Object.entries(ELEVEN_MODEL_INFO)) {
      const o = document.createElement("option")
      o.value = id
      o.textContent = `${info.label} — ${info.note} · ${info.creditsPerChar} credit${info.creditsPerChar === 1 ? "" : "s"}/character`
      this.modelSelect.appendChild(o)
    }
    this.modelSelect.addEventListener("change", () => {
      setElevenModel(this.modelSelect.value)
      this.render()
    })
    modelRow.append(ml, this.modelSelect)
    this.cost = document.createElement("div")
    this.cost.className = "cost"
    this.elevenList = document.createElement("div")
    this.elevenList.className = "vlist"
    es.append(this.credits, modelRow, this.cost, this.elevenList)

    // Built-in
    const bs = (this.builtinSec = document.createElement("div"))
    bs.className = "vsec"
    bs.innerHTML = `<h3>Built-in voices <span>free, on this device — also speaks whenever ElevenLabs can't</span></h3>`
    if (inWrapper()) bs.querySelector("h3 span")!.textContent = "free, on this iPad, offline — also speaks whenever ElevenLabs can't"
    this.builtinList = document.createElement("div")
    this.builtinList.className = "vlist"
    const hint = document.createElement("div")
    hint.className = "hint"
    hint.textContent =
      "For nicer free voices on the iPad: Settings › Accessibility › Spoken Content › Voices › English, and download an “Enhanced” or “Premium” voice."
    bs.append(this.builtinList, hint)

    el.append(intro, modes, this.notice, es, bs)
    if (typeof speechSynthesis !== "undefined") {
      speechSynthesis.addEventListener("voiceschanged", () => {
        if (!this.el.hidden) this.renderBuiltin()
      })
    }
  }

  /** Called when the tab is shown: (re)loads the account's voices and credits if needed. */
  show() {
    const key = getKey("elevenlabs")
    if (key && this.loadedFor !== key) {
      this.loadedFor = key
      this.elevenVoices = null
      this.elevenError = null
      this.account = null
      void listElevenVoices(key)
        .then((v) => (this.elevenVoices = v))
        .catch((err) => (this.elevenError = err instanceof Error ? err.message : String(err)))
        .finally(() => this.render())
      void getElevenCredits(key).then((c) => {
        this.account = c
        this.render()
      })
    }
    this.render()
  }

  hide() {
    this.stopSample()
  }

  private render() {
    const mode = getVoiceMode()
    for (const [m, b] of Object.entries(this.modeButtons)) b.classList.toggle("on", m === mode)
    const key = getKey("elevenlabs")
    const off = elevenDisabledReason()
    this.notice.textContent =
      mode === "elevenlabs" && !key
        ? "Add an ElevenLabs key (Keys tab) to use these voices — until then the built-in voice speaks."
        : mode === "elevenlabs" && off
          ? `ElevenLabs is off for now (${off.replace(/^HTTP \d+\s*/, "") || "it stopped answering"}), so the built-in voice is speaking. Choosing an ElevenLabs voice tries again.`
          : mode === "mute"
            ? "The agent won't speak; what it says shows in bubbles."
            : ""
    this.notice.classList.toggle("warn", mode === "elevenlabs" && (!key || !!off))
    this.elevenSec.hidden = mode !== "elevenlabs" || !key
    this.builtinSec.hidden = mode === "mute"
    if (!this.elevenSec.hidden) this.renderEleven()
    if (!this.builtinSec.hidden) this.renderBuiltin()
  }

  private renderEleven() {
    const a = this.account
    this.credits.textContent = a
      ? `${Math.max(0, a.limit - a.used).toLocaleString()} of ${a.limit.toLocaleString()} credits left${a.resetsAt ? ` · resets ${a.resetsAt.toLocaleDateString(undefined, { month: "short", day: "numeric" })}` : ""}${a.tier ? ` · ${a.tier} plan` : ""}`
      : "credits: (this key can't read account info)"
    this.modelSelect.value = getElevenModel()
    this.cost.textContent = costPerMinute(getElevenModel(), a?.tier)
    const chosen = getVoiceName().trim().toLowerCase()
    const list = this.elevenList
    list.replaceChildren()
    const voices: ElevenVoice[] =
      this.elevenVoices ??
      // No list access (or still loading): the premade voices we know by id.
      Object.entries(KNOWN_VOICES)
        .filter(([name]) => name !== "hope")
        .map(([name, id]) => ({ id, name: name[0].toUpperCase() + name.slice(1), labels: {}, category: "premade" }))
    if (!this.elevenVoices && this.elevenError) {
      const note = document.createElement("div")
      note.className = "hint"
      note.style.padding = "6px 10px"
      note.textContent = `Premade voices (${this.elevenError}); their samples are synthesized and use a few credits.`
      list.appendChild(note)
    }
    for (const v of voices) {
      const on = v.id.toLowerCase() === chosen || v.name.toLowerCase() === chosen
      const meta = [v.labels.gender, v.labels.age, v.labels.accent, v.category && v.category !== "premade" ? v.category : ""].filter(Boolean).join(" · ")
      list.appendChild(
        this.row(v.name, meta, v.description ?? v.labels.description ?? v.labels.use_case ?? "", on, () => this.playEleven(v), () => {
          // Known premade voices are stored by name (readable in the drawer); others by id.
          setVoiceName(KNOWN_VOICES[v.name.toLowerCase()] === v.id ? v.name : v.id)
          setVoiceMode("elevenlabs") // also clears "off for now", so it tries again
          this.render()
        }),
      )
    }
  }

  /** On the iPad: iOS's own voices (NativeVoice.swift), best first. */
  private renderIos() {
    const list = this.builtinList
    list.replaceChildren()
    if (!this.iosVoices) {
      void listIosVoices().then((v) => {
        this.iosVoices = v
        if (!this.el.hidden) this.renderIos()
      })
      return
    }
    if (this.iosVoices.length === 0) {
      const note = document.createElement("div")
      note.className = "hint"
      note.style.padding = "6px 10px"
      note.textContent = "No English voices found on this iPad."
      list.appendChild(note)
      return
    }
    const chosen = getIosVoiceId() ?? this.iosVoices[0].id
    for (const v of this.iosVoices) {
      const meta = [v.lang, v.quality === "default" ? "" : v.quality, "free"].filter(Boolean).join(" · ")
      list.appendChild(
        this.row(v.name, meta, "", v.id === chosen, () => this.playIos(v), () => {
          setIosVoiceId(v.id)
          this.render()
        }),
      )
    }
  }

  private async playIos(v: IosVoice) {
    this.stopSample()
    const clip = await iosSynthesize(SAMPLE_TEXT, { voice: v.id })
    if (!clip) return
    const url = URL.createObjectURL(clip.blob)
    this.audio = new Audio(url)
    this.audio.onended = () => URL.revokeObjectURL(url)
    void this.audio.play().catch(() => {})
  }

  private renderBuiltin() {
    if (inWrapper()) return this.renderIos()
    const list = this.builtinList
    list.replaceChildren()
    const chosen = getBrowserVoiceName()
    const voices = listBrowserVoices()
    if (voices.length === 0) {
      const note = document.createElement("div")
      note.className = "hint"
      note.style.padding = "6px 10px"
      note.textContent = "No English voices found on this device."
      list.appendChild(note)
      return
    }
    for (const v of voices) {
      const quality = /premium/i.test(v.name + v.voiceURI) ? "premium" : /enhanced/i.test(v.name + v.voiceURI) ? "enhanced" : ""
      list.appendChild(
        this.row(v.name.replace(/\s*\((premium|enhanced)\)/i, ""), [v.lang, quality, "free"].filter(Boolean).join(" · "), "", v.name === chosen, () => this.playBuiltin(v), () => {
          setBrowserVoiceName(v.name)
          this.render()
        }),
      )
    }
  }

  private row(name: string, meta: string, desc: string, on: boolean, play: () => void, choose: () => void): HTMLElement {
    const r = document.createElement("div")
    r.className = `vrow${on ? " on" : ""}`
    const p = document.createElement("button")
    p.className = "play"
    p.textContent = "▶"
    p.addEventListener("click", (e) => {
      e.stopPropagation()
      play()
    })
    const who = document.createElement("div")
    who.className = "who"
    who.innerHTML = `<b></b><span class="meta"></span><div class="desc"></div>`
    who.querySelector("b")!.textContent = name
    who.querySelector(".meta")!.textContent = meta
    who.querySelector(".desc")!.textContent = desc
    const check = document.createElement("span")
    check.className = "check"
    check.textContent = "✓"
    r.append(p, who, check)
    r.addEventListener("click", choose)
    return r
  }

  private stopSample() {
    this.audio?.pause()
    this.audio = null
    if (typeof speechSynthesis !== "undefined") speechSynthesis.cancel()
  }

  private async playEleven(v: ElevenVoice) {
    this.stopSample()
    if (v.previewUrl) {
      this.audio = new Audio(v.previewUrl)
      void this.audio.play().catch(() => {})
      return
    }
    const key = getKey("elevenlabs")
    if (!key) return
    const r = await checkElevenLabs(key, v.id, getElevenModel())
    if (!r.ok || !r.audio) {
      this.notice.textContent = `Couldn't play ${v.name}: ${r.message}`
      return
    }
    const url = URL.createObjectURL(r.audio)
    this.audio = new Audio(url)
    this.audio.onended = () => URL.revokeObjectURL(url)
    void this.audio.play().catch(() => {})
  }

  private playBuiltin(v: SpeechSynthesisVoice) {
    this.stopSample()
    const u = new SpeechSynthesisUtterance(SAMPLE_TEXT)
    u.voice = v
    u.lang = v.lang
    speechSynthesis.speak(u)
  }
}
