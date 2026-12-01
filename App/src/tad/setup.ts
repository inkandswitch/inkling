/**
 * The setup card: Talk & Draw's settings, opened with a pencil tap on the voice bulb (and by
 * itself the first time the bulb is pressed without an Anthropic key, or when a key is
 * rejected). Three tabs:
 * - Keys: the Anthropic and ElevenLabs API keys.
 * - Voice: ElevenLabs / built-in / silent, the voice itself (with samples), model and cost.
 * - Instructions: the system prompt — what the agent is told about Inkling and how to act —
 *   editable, saved as you type, with a way back to the default.
 *
 * Paste a key (the Paste button, or long-press the field) and it's checked right away —
 * Anthropic with a tiny API call, ElevenLabs by saying a line in the chosen voice — and
 * saved only if it works. Styled with Inkling's theme variables, like the rest of Talk & Draw.
 */
import { checkAnthropic, checkElevenLabs, getKey, keySource, maskKey, setKey, type KeyName } from "./keys"
import { KNOWN_VOICES, PREMADE_STANDIN, getElevenModel, getVoiceMode, getVoiceName, isVoiceId, setVoiceMode } from "./tts"
import { inWrapper, readNativeClipboard } from "../lib/wrapper"
import { VOICE_PANE_CSS, VoicePane } from "./voicepane"

const CSS = `
.tad-setup-backdrop{position:fixed;inset:0;z-index:2147483605;display:flex;align-items:center;justify-content:center;
  background:color-mix(in lch, var(--bg-color) 55%, transparent);-webkit-backdrop-filter:blur(3px);backdrop-filter:blur(3px)}
.tad-setup-backdrop[hidden]{display:none}
.tad-setup{width:min(540px,92vw);background:var(--bg-color);color:var(--grey5);border:1px solid var(--grey1);border-radius:16px;
  padding:22px 24px 18px;font:15px system-ui,sans-serif;box-shadow:0 10px 40px color-mix(in lch, var(--grey5) 12%, transparent)}
.tad-setup, .tad-setup *{-webkit-user-select:text;user-select:text;touch-action:manipulation;cursor:auto;hyphens:manual}
.tad-setup h2{margin:0 0 4px;font:17px monospace;letter-spacing:.02em}
.tad-setup .why{color:var(--grey4);margin:0 0 14px;min-height:1.2em}
.tad-setup .key{padding:12px 0;border-top:1px solid var(--grey1)}
.tad-setup .head{display:flex;align-items:baseline;gap:8px;margin-bottom:8px}
.tad-setup .head b{font-weight:600}
.tad-setup .head .role{color:var(--grey3);font-size:13px;flex:1}
.tad-setup .head .src{color:var(--grey3);font-size:12px}
.tad-setup .row{display:flex;gap:8px}
.tad-setup input{flex:1;min-width:0;font:15px ui-monospace,Menlo,monospace;padding:9px 11px;border-radius:10px;
  border:1px solid var(--grey1);background:color-mix(in lch, var(--grey1) 18%, var(--bg-color));color:var(--grey5);outline:none}
.tad-setup input:focus{border-color:var(--grey3)}
.tad-setup button{font:14px system-ui,sans-serif;padding:9px 14px;border-radius:10px;border:1px solid var(--grey1);
  background:var(--bg-color);color:var(--grey5);white-space:nowrap}
.tad-setup button:active{background:var(--grey1)}
.tad-setup button.primary{border-color:var(--grey4);font-weight:600}
.tad-setup button.link{border:none;padding:4px 0;color:var(--grey3);font-size:13px;background:none}
.tad-setup .status{font-size:13px;margin-top:7px;min-height:1.2em;color:var(--grey3)}
.tad-setup .status.ok{color:var(--green, var(--grey5))}
.tad-setup .status.bad{color:var(--eraser)}
.tad-setup .foot{display:flex;align-items:flex-end;gap:12px;border-top:1px solid var(--grey1);padding-top:14px}
.tad-setup .help{flex:1;color:var(--grey3);font-size:12.5px;line-height:1.45}
.tad-setup.wide{width:min(820px,94vw)}
.tad-setup{max-height:94vh;overflow:auto;box-sizing:border-box}
.tad-setup .pane textarea{height:min(34vh,340px)}
.tad-setup .tabs{display:flex;gap:4px;margin:0 0 12px}
.tad-setup .tabs button{border:none;background:none;padding:6px 12px;border-radius:8px;color:var(--grey3)}
.tad-setup .tabs button.on{background:var(--grey1);color:var(--grey5);font-weight:600}
.tad-setup .pane[hidden]{display:none}
.tad-setup textarea{width:100%;height:min(56vh,560px);resize:vertical;box-sizing:border-box;font:12.5px/1.5 ui-monospace,Menlo,monospace;
  padding:10px 12px;border-radius:10px;border:1px solid var(--grey1);background:color-mix(in lch, var(--grey1) 18%, var(--bg-color));
  color:var(--grey5);outline:none;touch-action:auto}
.tad-setup .promptbar{display:flex;align-items:center;gap:10px;margin-top:8px;font-size:13px;color:var(--grey3)}
.tad-setup .promptbar span{flex:1}
`

interface KeyRow {
  name: KeyName
  input: HTMLInputElement
  status: HTMLElement
  src: HTMLElement
  remove: HTMLButtonElement
  hear?: HTMLButtonElement
  checking: number // bumped per check, so stale results are dropped
}

const SOURCE_TEXT = { browser: "saved in this browser", device: "saved on this iPad", mac: "from this Mac's .env.local" }

export interface SetupHooks {
  /** Called whenever the card opens/closes/resizes (to update the wrapper's touch passthrough). */
  layout(): void
  models: string[]
  modelInfo: Record<string, { label: string; note: string; price: string }>
  getModel(): string
  setModel(model: string): void
  efforts: string[]
  getEffort(): string
  setEffort(effort: string): void
  /** Models with fast mode → their fast price. */
  fastModels: Record<string, string>
  getFast(): boolean
  setFast(on: boolean): void
  getPrompt(): string
  /** null = back to the default */
  setPrompt(text: string | null): void
  defaultPrompt: string
  /** Opens the drawer (transcript, model, effort, voice tuning). */
  openDrawer(): void
}

export type SetupTab = "keys" | "voice" | "instructions"

export class SetupCard {
  private readonly backdrop: HTMLDivElement
  private readonly card: HTMLDivElement
  private readonly why: HTMLElement
  private readonly rows: Record<KeyName, KeyRow>
  private readonly tabButtons: Record<SetupTab, HTMLButtonElement>
  private readonly panes: Record<SetupTab, HTMLElement>
  private readonly voicePane = new VoicePane()
  private readonly promptArea: HTMLTextAreaElement
  private readonly modelList: HTMLElement
  private readonly effortButtons: HTMLElement
  private readonly speedButtons: HTMLElement
  private readonly speedNote: HTMLElement
  private readonly promptNote: HTMLElement
  private readonly help: HTMLElement
  private promptTimer: number | null = null
  private onClose: (() => void) | null = null

  constructor(
    parent: HTMLElement,
    private readonly hooks: SetupHooks,
  ) {
    if (!document.getElementById("tad-setup-style")) {
      const style = document.createElement("style")
      style.id = "tad-setup-style"
      style.textContent = CSS + VOICE_PANE_CSS
      document.head.appendChild(style)
    }
    const b = (this.backdrop = document.createElement("div"))
    b.className = "tad-setup-backdrop"
    b.dataset.uiOverInkling = ""
    b.hidden = true
    b.addEventListener("click", (e) => {
      if (e.target === b) this.close()
    })
    const card = (this.card = document.createElement("div"))
    card.className = "tad-setup"
    card.innerHTML = `<h2>Talk &amp; Draw</h2><p class="why"></p>`
    this.why = card.querySelector(".why")!

    const tabs = document.createElement("div")
    tabs.className = "tabs"
    const tab = (id: SetupTab, label: string) => {
      const b = document.createElement("button")
      b.textContent = label
      b.addEventListener("click", () => this.show(id))
      tabs.appendChild(b)
      return b
    }
    this.tabButtons = { keys: tab("keys", "Keys"), voice: tab("voice", "Voice"), instructions: tab("instructions", "Agent") }
    card.appendChild(tabs)

    const keysPane = document.createElement("div")
    keysPane.className = "pane"
    card.appendChild(keysPane)
    this.rows = {
      anthropic: this.keyRow(keysPane, "anthropic", "Anthropic", "required · the agent's brain", "sk-ant-…"),
      elevenlabs: this.keyRow(keysPane, "elevenlabs", "ElevenLabs", "optional · a natural voice (otherwise the built-in one)", "sk_…"),
    }

    // Instructions: the whole system prompt, saved as you type.
    const promptPane = document.createElement("div")
    promptPane.className = "pane"
    // The model and how hard it thinks.
    const modelHead = document.createElement("div")
    modelHead.className = "head"
    modelHead.innerHTML = `<b>Model</b><span class="role">prices per million tokens, in / out</span>`
    this.modelList = document.createElement("div")
    this.modelList.className = "vlist"
    this.modelList.style.maxHeight = "none"
    const effortRow = document.createElement("div")
    effortRow.className = "modelrow"
    const effortLabel = document.createElement("span")
    effortLabel.textContent = "Effort"
    this.effortButtons = document.createElement("div")
    this.effortButtons.className = "modes"
    this.effortButtons.style.margin = "0"
    const effortNote = document.createElement("span")
    effortNote.style.color = "var(--grey3)"
    effortNote.textContent = "higher = more careful plans, longer pauses"
    effortRow.append(effortLabel, this.effortButtons, effortNote)
    const speedRow = document.createElement("div")
    speedRow.className = "modelrow"
    const speedLabel = document.createElement("span")
    speedLabel.textContent = "Speed"
    this.speedButtons = document.createElement("div")
    this.speedButtons.className = "modes"
    this.speedButtons.style.margin = "0"
    this.speedNote = document.createElement("span")
    this.speedNote.style.color = "var(--grey3)"
    speedRow.append(speedLabel, this.speedButtons, this.speedNote)
    const intro = document.createElement("p")
    intro.className = "why"
    intro.style.marginTop = "12px"
    intro.textContent = "Instructions — what the agent is told: what Inkling is, the two modes, every gesture it can use, and how to talk, point and demonstrate. Changes apply from the next question."
    this.promptArea = document.createElement("textarea")
    this.promptArea.spellcheck = false
    // The prompt is hard-wrapped text: show its lines as they are (scroll sideways if needed).
    this.promptArea.wrap = "off"
    this.promptArea.addEventListener("input", () => {
      if (this.promptTimer != null) clearTimeout(this.promptTimer)
      this.promptTimer = window.setTimeout(() => {
        this.hooks.setPrompt(this.promptArea.value)
        this.refreshPrompt("saved")
      }, 500)
    })
    const bar = document.createElement("div")
    bar.className = "promptbar"
    this.promptNote = document.createElement("span")
    const restore = document.createElement("button")
    restore.textContent = "Restore default"
    restore.addEventListener("click", () => {
      if (this.promptTimer != null) clearTimeout(this.promptTimer)
      this.hooks.setPrompt(null)
      this.promptArea.value = this.hooks.getPrompt()
      this.refreshPrompt("restored the default")
    })
    bar.append(this.promptNote, restore)
    promptPane.append(modelHead, this.modelList, effortRow, speedRow, intro, this.promptArea, bar)
    card.appendChild(promptPane)
    card.insertBefore(this.voicePane.el, promptPane)
    this.panes = { keys: keysPane, voice: this.voicePane.el, instructions: promptPane }
    const foot = document.createElement("div")
    foot.className = "foot"
    const help = (this.help = document.createElement("div"))
    help.className = "help"
    help.innerHTML = inWrapper()
      ? `Keys are kept in this iPad's Keychain, so every Inkling server you load can use them.<br>Get them at <b>console.anthropic.com</b> → API Keys and <b>elevenlabs.io</b> → Profile → API Keys. Copy one on your Mac and paste here.`
      : `Keys are kept in this browser. Get them at <b>console.anthropic.com</b> → API Keys and <b>elevenlabs.io</b> → Profile → API Keys.<br>On your Mac you can also put ANTHROPIC_API_KEY / ELEVENLABS_API_KEY in App/.env.local.`
    const more = document.createElement("button")
    more.textContent = "Transcript & more…"
    more.addEventListener("click", () => {
      this.close()
      this.hooks.openDrawer()
    })
    const done = document.createElement("button")
    done.className = "primary"
    done.textContent = "Done"
    done.addEventListener("click", () => this.close())
    foot.append(help, more, done)
    card.appendChild(foot)
    b.appendChild(card)
    parent.appendChild(b)
  }

  private keyRow(card: HTMLElement, name: KeyName, title: string, role: string, placeholder: string): KeyRow {
    const wrap = document.createElement("div")
    wrap.className = "key"
    wrap.innerHTML = `<div class="head"><b>${title}</b><span class="role">${role}</span><span class="src"></span></div>`
    const rowEl = document.createElement("div")
    rowEl.className = "row"
    const input = document.createElement("input")
    input.type = "password"
    input.autocomplete = "off"
    input.spellcheck = false
    input.setAttribute("autocapitalize", "off")
    input.setAttribute("autocorrect", "off")
    input.dataset.placeholder = placeholder
    const paste = document.createElement("button")
    paste.textContent = "Paste"
    rowEl.append(input, paste)
    let hear: HTMLButtonElement | undefined
    if (name === "elevenlabs") {
      hear = document.createElement("button")
      hear.textContent = "▶ Hear it"
      rowEl.append(hear)
    }
    const status = document.createElement("div")
    status.className = "status"
    const remove = document.createElement("button")
    remove.className = "link"
    remove.textContent = "Remove this key"
    wrap.append(rowEl, status, remove)
    card.appendChild(wrap)
    const row: KeyRow = { name, input, status, src: wrap.querySelector(".src")!, remove, hear, checking: 0 }

    input.addEventListener("paste", () => setTimeout(() => this.check(row), 0))
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") this.check(row)
    })
    input.addEventListener("change", () => this.check(row))
    paste.addEventListener("click", async () => {
      try {
        const text = inWrapper() ? await readNativeClipboard() : await navigator.clipboard.readText()
        if (text.trim()) {
          input.value = text.trim()
          this.check(row)
          return
        }
        this.setStatus(row, inWrapper() ? "nothing to paste (or iOS didn't allow it) — copy the key, or long-press the field and choose Paste" : "the clipboard is empty", "bad")
      } catch {
        // No clipboard access (e.g. the user declined iOS's Paste prompt): paste by hand.
        input.focus()
        this.setStatus(row, "long-press the field and choose Paste", "")
      }
    })
    remove.addEventListener("click", () => {
      setKey(name, null)
      input.value = ""
      this.refresh()
      this.setStatus(row, "removed", "")
    })
    hear?.addEventListener("click", () => {
      const key = input.value.trim() || getKey("elevenlabs")
      if (key) void this.check(row, key)
      else this.setStatus(row, "paste a key first", "bad")
    })
    return row
  }

  private setStatus(row: KeyRow, text: string, kind: "ok" | "bad" | "") {
    row.status.textContent = text
    row.status.className = `status ${kind}`
  }

  /** Checks the pasted key (or `key`) and saves it if it works. */
  private async check(row: KeyRow, key = row.input.value.trim()) {
    if (!key) return
    const n = ++row.checking
    this.setStatus(row, row.name === "elevenlabs" ? "checking… (listen)" : "checking…", "")
    let result: { ok: boolean; message: string; audio?: Blob }
    if (row.name === "anthropic") {
      result = await checkAnthropic(key)
    } else {
      const name = getVoiceName()
      const voiceId = isVoiceId(name) ? name : (KNOWN_VOICES[name.toLowerCase()] ?? KNOWN_VOICES[PREMADE_STANDIN])
      result = await checkElevenLabs(key, voiceId, getElevenModel())
    }
    if (n !== row.checking) return
    if (!result.ok) {
      this.setStatus(row, `✗ ${result.message}`, "bad")
      return
    }
    if (key !== getKey(row.name)) setKey(row.name, key)
    if (row.name === "elevenlabs" && getVoiceMode() !== "elevenlabs") setVoiceMode("elevenlabs")
    row.input.value = ""
    this.refresh()
    this.setStatus(row, row.name === "elevenlabs" ? "✓ works — that's the voice" : "✓ works", "ok")
    if (result.audio) {
      const url = URL.createObjectURL(result.audio)
      const audio = new Audio(url)
      audio.onended = () => URL.revokeObjectURL(url)
      void audio.play().catch(() => {})
    }
  }

  /** Shows what's saved (masked) and where it came from. */
  private refresh() {
    for (const row of Object.values(this.rows)) {
      const key = getKey(row.name)
      const src = keySource(row.name)
      row.input.placeholder = key ? `${maskKey(key)}  (paste to replace)` : (row.input.dataset.placeholder ?? "")
      row.src.textContent = src ? SOURCE_TEXT[src] : ""
      // Keys from the Mac's .env.local are managed there, not here.
      row.remove.hidden = !key || src === "mac"
      if (row.hear) row.hear.hidden = !key
    }
  }

  /** The model list (one row each, ✓ on the chosen one) and the effort buttons. */
  private renderAgent() {
    const current = this.hooks.getModel()
    this.modelList.replaceChildren()
    for (const id of this.hooks.models) {
      const info = this.hooks.modelInfo[id] ?? { label: id, note: "", price: "" }
      const r = document.createElement("div")
      r.className = `vrow${id === current ? " on" : ""}`
      r.innerHTML = `<div class="who"><b></b><span class="meta"></span><div class="desc"></div></div><span class="check">✓</span>`
      r.querySelector("b")!.textContent = info.label
      r.querySelector(".meta")!.textContent = info.price
      r.querySelector(".desc")!.textContent = info.note
      r.addEventListener("click", () => {
        this.hooks.setModel(id)
        this.renderAgent()
      })
      this.modelList.appendChild(r)
    }
    const effort = this.hooks.getEffort()
    this.effortButtons.replaceChildren()
    for (const e of this.hooks.efforts) {
      const b = document.createElement("button")
      b.textContent = e
      b.classList.toggle("on", e === effort)
      b.addEventListener("click", () => {
        this.hooks.setEffort(e)
        this.renderAgent()
      })
      this.effortButtons.appendChild(b)
    }
    const fastPrice = this.hooks.fastModels[current]
    const fast = this.hooks.getFast()
    this.speedButtons.replaceChildren()
    for (const [label, on] of [["fast", true], ["standard", false]] as const) {
      const b = document.createElement("button")
      b.textContent = label
      b.disabled = !fastPrice
      b.classList.toggle("on", !!fastPrice && fast === on)
      b.addEventListener("click", () => {
        this.hooks.setFast(on)
        this.renderAgent()
      })
      this.speedButtons.appendChild(b)
    }
    const label = this.hooks.modelInfo[current]?.label ?? current
    this.speedNote.textContent = !fastPrice
      ? `${label} has no fast mode`
      : fast
        ? `up to ~2.5× quicker replies, at ${fastPrice} (twice the price)`
        : `fast mode: up to ~2.5× quicker, at ${fastPrice}`
  }

  private refreshPrompt(news?: string) {
    const edited = this.hooks.getPrompt() !== this.hooks.defaultPrompt
    const where = inWrapper() ? "saved on this iPad" : "saved in this browser"
    this.promptNote.textContent = `${edited ? `edited · ${where}` : "the default"}${news ? ` — ${news}` : ""}`
  }

  /** Switches tabs. */
  show(tab: SetupTab) {
    for (const t of Object.keys(this.panes) as SetupTab[]) {
      this.panes[t].hidden = t !== tab
      this.tabButtons[t].classList.toggle("on", t === tab)
    }
    this.card.classList.toggle("wide", tab !== "keys")
    if (tab === "voice") this.voicePane.show()
    else this.voicePane.hide()
    this.help.style.visibility = tab === "keys" ? "visible" : "hidden"
    if (tab === "instructions") {
      this.promptArea.value = this.hooks.getPrompt()
      this.refreshPrompt()
      this.renderAgent()
    }
    this.hooks.layout()
  }

  isOpen() {
    return !this.backdrop.hidden
  }

  /** Opens the card; `reason` is shown at the top (e.g. why it opened by itself). */
  open(reason?: string, onClose?: () => void, tab: SetupTab = "keys") {
    this.why.textContent = reason ?? ""
    this.why.hidden = !reason
    this.onClose = onClose ?? null
    this.show(tab)
    for (const row of Object.values(this.rows)) {
      row.input.value = ""
      this.setStatus(row, getKey(row.name) ? "✓ saved" : "", getKey(row.name) ? "ok" : "")
    }
    this.refresh()
    this.backdrop.hidden = false
    this.hooks.layout()
    if (!getKey("anthropic") && !inWrapper()) this.rows.anthropic.input.focus()
  }

  close() {
    if (this.backdrop.hidden) return
    if (this.promptTimer != null) {
      // Save a pending edit now.
      clearTimeout(this.promptTimer)
      this.promptTimer = null
      this.hooks.setPrompt(this.promptArea.value)
    }
    this.voicePane.hide()
    this.backdrop.hidden = true
    this.hooks.layout()
    const fn = this.onClose
    this.onClose = null
    fn?.()
  }

  dispose() {
    this.backdrop.remove()
  }
}
