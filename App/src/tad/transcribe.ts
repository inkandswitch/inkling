/**
 * On-device transcription: Whisper via Transformers.js, run after the session ends
 * on the whole recording, with word-level timestamps.
 *
 * Verified 2026-11-03 in node: word timestamps need the `_timestamped` exports
 * (models exported with cross-attentions); the plain ones throw. whisper-base.en
 * timestamped is noticeably more accurate on timing than tiny, and transcribes
 * ~5 s of speech in under a second once loaded. The first load downloads the model
 * (~80 MB quantized); whisper.worker.ts keeps it in IndexedDB after that. It runs in
 * that worker so loading and transcribing never freeze Inkling.
 *
 * The library is loaded from the CDN at runtime rather than bundled: bundling it
 * made vite emit a 26 MB ONNX wasm into dist (which pushwork would push into the
 * document), and its onnxruntime-node postinstall broke `pnpm install`. The model
 * files come from huggingface.co either way, and ONNX's wasm defaults to the same
 * CDN, so this adds no new network dependency.
 */
import type { TranscriptWord } from './message';
import { devLog } from './devlog';

import { WHISPER_MODEL } from './whisperModel';
export { WHISPER_MODEL };

export type ProgressFn = (status: string) => void;

export interface TranscribeResult {
  words: TranscriptWord[];
  text: string;
  model: string;
  device: string;
  /** ms spent in the model (not counting load) */
  ms: number;
}

// Whisper runs in a worker (whisper.worker.ts), so it never freezes Inkling.
let worker: Worker | null = null;
let loadPromise: Promise<string> | null = null;
let device = '';
let loaded = false;
let warmMs: number | null = null;

/**
 * Whisper is too slow to be worth waiting for on this device (its warm-up run, which
 * costs about what any short question does, took over 2 s — e.g. the iPad wrapper's
 * single-threaded wasm). Then the native transcript is used right away.
 */
export function whisperTooSlow(): boolean {
  if (warmMs != null) return warmMs > 2000;
  try {
    return localStorage.getItem(TOO_SLOW_KEY) === '1';
  } catch {
    return false;
  }
}
/** Remembered per device, so a device where Whisper is hopeless doesn't load it again. */
const TOO_SLOW_KEY = 'talkAndDraw.whisperTooSlow';
const progressListeners = new Set<ProgressFn>();
const pending = new Map<number, { resolve: (r: { out: any; ms: number }) => void; reject: (e: Error) => void }>();
let nextId = 1;

function getWorker(): Worker {
  if (worker) return worker;
  worker = new Worker(new URL('./whisper.worker.ts', import.meta.url), { type: 'module' });
  worker.onmessage = (ev: MessageEvent) => {
    const m = ev.data;
    if (m.type === 'progress') progressListeners.forEach((f) => f(m.status));
    else if (m.type === 'result' || m.type === 'error') {
      const p = pending.get(m.id);
      pending.delete(m.id);
      devLog('whisper', m.type, m.type === 'result' ? `${Math.round(m.ms)}ms: ${JSON.stringify(String(m.out?.text ?? '')).slice(0, 80)}` : m.message);
      if (m.type === 'result') p?.resolve({ out: m.out, ms: m.ms });
      else p?.reject(new Error(m.message));
    }
  };
  return worker;
}

/** Whether Whisper has finished loading (so transcribing won't wait for a download). */
export function whisperReady(): boolean {
  return loaded;
}

/** Loads (once) the Whisper pipeline in its worker. Resolves with the device (webgpu / wasm). */
export function loadWhisper(onProgress?: ProgressFn): Promise<string> {
  if (onProgress && !loaded) progressListeners.add(onProgress);
  if (loadPromise) return loadPromise;
  const w = getWorker();
  loadPromise = new Promise<string>((resolve, reject) => {
    const onMsg = (ev: MessageEvent) => {
      if (ev.data.type === 'ready') {
        w.removeEventListener('message', onMsg);
        device = ev.data.device;
        warmMs = typeof ev.data.warmMs === 'number' ? ev.data.warmMs : null;
        try {
          if (warmMs != null) localStorage.setItem(TOO_SLOW_KEY, warmMs > 2000 ? '1' : '0');
        } catch {}
        loaded = true;
        devLog('whisper ready on', device, `after ${(performance.now() / 1000).toFixed(1)}s;`, 'warm-up runs (ms):', ev.data.warmMs, ev.data.threads, 'thread');
        progressListeners.clear();
        resolve(device);
      } else if (ev.data.type === 'loadFailed') {
        w.removeEventListener('message', onMsg);
        loadPromise = null; // let a later attempt retry
        devLog('whisper failed to load:', ev.data.message);
        reject(new Error(ev.data.message));
      }
    };
    w.addEventListener('message', onMsg);
    w.postMessage({ type: 'load' });
  });
  return loadPromise;
}

/** Decodes a recorded blob (webm/opus, mp4, …) to 16 kHz mono, as Whisper expects. */
export async function decodeTo16kMono(blob: Blob): Promise<Float32Array> {
  const bytes = await blob.arrayBuffer();
  // decodeAudioData resamples to the context's rate; an offline context needs no gesture.
  const ctx = new OfflineAudioContext(1, 1, 16000);
  const audio = await ctx.decodeAudioData(bytes);
  const n = audio.length;
  const out = new Float32Array(n);
  const channels = audio.numberOfChannels;
  for (let c = 0; c < channels; c++) {
    const data = audio.getChannelData(c);
    for (let i = 0; i < n; i++) out[i] += data[i] / channels;
  }
  return out;
}

/**
 * Transcribes the recording. `offsetMs` is how long after the session's t0 the
 * recorder started; it is added so word times line up with stroke times.
 */
export async function transcribe(
  blob: Blob,
  offsetMs: number,
  onProgress?: ProgressFn,
): Promise<TranscribeResult> {
  const samples = await decodeTo16kMono(blob);
  return transcribePcm(samples, offsetMs, onProgress);
}

/** Transcribes 16 kHz mono samples (e.g. recorded natively by the iPad wrapper). */
export async function transcribePcm(
  samples: Float32Array,
  offsetMs: number,
  onProgress?: ProgressFn,
): Promise<TranscribeResult> {
  await loadWhisper(onProgress);
  onProgress?.('transcribing…');
  const id = nextId++;
  const { out, ms } = await new Promise<{ out: any; ms: number }>((resolve, reject) => {
    pending.set(id, { resolve, reject });
    getWorker().postMessage({ type: 'transcribe', id, samples });
  });
  const off = offsetMs / 1000;
  const words: TranscriptWord[] = [];
  // Whisper marks silence and noise as "[BLANK_AUDIO]", "(music)", … — those aren't words.
  const noise = /^[\[(].*[\])]$/;
  for (const c of out?.chunks ?? []) {
    const word = String(c.text ?? '').trim();
    if (!word || noise.test(word)) continue;
    const [a, b] = Array.isArray(c.timestamp) ? c.timestamp : [0, null];
    const t0 = (typeof a === 'number' ? a : 0) + off;
    const t1 = (typeof b === 'number' ? b : t0 - off) + off;
    words.push({ word, t0, t1 });
  }
  const text = String(out?.text ?? '').replace(/[\[(][^\])]*[\])]/g, ' ').replace(/\s+/g, ' ').trim();
  return { words, text, model: WHISPER_MODEL, device, ms };
}
