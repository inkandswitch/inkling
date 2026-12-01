/**
 * Whisper in a worker, so loading the model and transcribing never freeze Inkling.
 *
 * The model and the onnx runtime are kept in IndexedDB: the iPad wrapper's page is plain
 * http, where the browser's Cache API doesn't exist, so without this every launch would
 * download ~80 MB again.
 *
 * Messages in:  { type: "load" } | { type: "transcribe", id, samples: Float32Array }
 * Messages out: { type: "progress", status } | { type: "ready", device } | { type: "loadFailed", message }
 *               | { type: "result", id, out, ms } | { type: "error", id, message }
 */
import { TRANSFORMERS_URL, WHISPER_MODEL } from "./whisperModel"

type Asr = (audio: Float32Array, opts: Record<string, unknown>) => Promise<any>

// ---- IndexedDB-backed cache (the subset of the Cache API transformers.js uses) ------------

const DB_NAME = "talkAndDraw.whisper"
const STORE = "files"

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1)
    req.onupgradeneeded = () => req.result.createObjectStore(STORE)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

let dbPromise: Promise<IDBDatabase> | null = null
const db = () => (dbPromise ??= openDb())

const keyOf = (r: RequestInfo | URL) => (typeof r === "string" ? r : r instanceof URL ? r.href : r.url)

const idbCache = {
  async match(request: RequestInfo | URL): Promise<Response | undefined> {
    try {
      const d = await db()
      const hit = await new Promise<{ body: ArrayBuffer; type: string } | undefined>((resolve, reject) => {
        const req = d.transaction(STORE, "readonly").objectStore(STORE).get(keyOf(request))
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
      })
      if (!hit) return undefined
      return new Response(hit.body, {
        headers: { "content-type": hit.type, "content-length": String(hit.body.byteLength) },
      })
    } catch {
      return undefined
    }
  },
  async put(request: RequestInfo | URL, response: Response): Promise<void> {
    try {
      const body = await response.clone().arrayBuffer()
      const type = response.headers.get("content-type") ?? ""
      const d = await db()
      await new Promise<void>((resolve, reject) => {
        const tx = d.transaction(STORE, "readwrite")
        tx.objectStore(STORE).put({ body, type }, keyOf(request))
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error)
      })
    } catch (err) {
      console.warn("Talk & Draw: couldn't cache", keyOf(request), err)
    }
  },
}

// ---- the model -------------------------------------------------------------------------

function describeProgress(p: any): string | null {
  if (!p || typeof p !== "object") return null
  if (p.status === "progress" && typeof p.progress === "number") {
    const file = typeof p.file === "string" ? p.file.split("/").pop() : "model"
    return `loading speech model: ${file} ${Math.round(p.progress)}%`
  }
  return null
}

let loading: Promise<{ asr: Asr; device: string }> | null = null

function load(): Promise<{ asr: Asr; device: string }> {
  if (loading) return loading
  loading = (async () => {
    const { pipeline, env } = (await import(/* @vite-ignore */ TRANSFORMERS_URL)) as any
    if (typeof caches === "undefined") {
      env.useBrowserCache = false
      env.useCustomCache = true
      env.customCache = idbCache
      env.useWasmCache = true
    }
    let lastSent = 0
    const progress_callback = (p: any) => {
      const s = describeProgress(p)
      const now = performance.now()
      if (s && now - lastSent > 200) {
        lastSent = now
        post({ type: "progress", status: s })
      }
    }
    const preferred = (navigator as any).gpu ? "webgpu" : "wasm"
    const make = (device: string) =>
      pipeline("automatic-speech-recognition", WHISPER_MODEL, { device, progress_callback } as any) as Promise<Asr>
    try {
      return { asr: await make(preferred), device: preferred }
    } catch (err) {
      if (preferred !== "webgpu") throw err
      console.warn("Talk & Draw: Whisper on WebGPU failed, falling back to wasm", err)
      return { asr: await make("wasm"), device: "wasm" }
    }
  })()
  loading.catch(() => (loading = null)) // let a later attempt retry
  return loading
}

const post = (m: unknown, transfer: Transferable[] = []) => (self as any).postMessage(m, transfer)

// One transcription at a time.
let queue: Promise<unknown> = Promise.resolve()

self.onmessage = (ev: MessageEvent) => {
  const m = ev.data
  if (m?.type === "load") {
    load().then(
      async ({ asr, device }) => {
        // Warm up (the first run is much slower than later ones), and time it: Whisper always
        // encodes a 30 s window, so this is about what any short question will cost.
        // (A few tokens only: on silence Whisper can babble hundreds of made-up ones.)
        const t = performance.now()
        try {
          await asr(new Float32Array(16000 * 2), { return_timestamps: "word", chunk_length_s: 30, max_new_tokens: 4 })
        } catch {}
        post({ type: "ready", device, warmMs: Math.round(performance.now() - t), threads: (self as any).crossOriginIsolated ? "multi" : "single" })
      },
      (err) => post({ type: "loadFailed", message: err instanceof Error ? err.message : String(err) }),
    )
  } else if (m?.type === "transcribe") {
    queue = queue.then(async () => {
      try {
        const { asr } = await load()
        const t = performance.now()
        const out = await asr(m.samples, { return_timestamps: "word", chunk_length_s: 30 })
        post({ type: "result", id: m.id, out: { text: out?.text, chunks: out?.chunks }, ms: performance.now() - t })
      } catch (err) {
        post({ type: "error", id: m.id, message: err instanceof Error ? err.message : String(err) })
      }
    })
  }
}
