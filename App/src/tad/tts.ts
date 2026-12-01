/**
 * ElevenLabs text-to-speech with character timestamps, so word anchors line up the
 * same way they do with the browser's engine. Flash v2.5 (lowest latency, cheapest).
 * The API key comes from keys.ts (setup card / iPad Keychain / the Mac's .env.local);
 * the voice is looked up by name once and its id cached. Any failure — no key, quota exhausted,
 * network — returns null and the caller falls back to the browser's speech engine;
 * a quota/auth failure also switches ElevenLabs off for the rest of the page load so
 * every later sentence doesn't pay for a failed request first.
 */
import { getKey, hasKey, needSetup, setKey } from './keys';

export const ELEVEN_KEY_STORAGE = 'talkAndDraw.elevenLabsApiKey';
export const ELEVEN_ON_STORAGE = 'talkAndDraw.elevenLabs';
export const ELEVEN_VOICE_STORAGE = 'talkAndDraw.elevenLabsVoice';
export const ELEVEN_MODEL_STORAGE = 'talkAndDraw.elevenLabsModel';
/** Flash and Turbo cost the same (cheapest tier); Turbo sounds better for ~200 ms more
 *  latency; Multilingual v2 is the best of these and twice the price per character. */
export const ELEVEN_MODELS = ['eleven_turbo_v2_5', 'eleven_flash_v2_5', 'eleven_multilingual_v2', 'eleven_v3'];
export const ELEVEN_SETTINGS_STORAGE = 'talkAndDraw.elevenLabsSettings';

export interface VoiceSettings {
  stability?: number;
  similarity_boost?: number;
  style?: number;
}

/** The website's slider defaults; sent explicitly so a voice's own stored settings
 *  don't change its character between the site and here. */
export const DEFAULT_VOICE_SETTINGS: Required<VoiceSettings> = { stability: 0.5, similarity_boost: 0.75, style: 0 };

export function getVoiceSettings(): Required<VoiceSettings> {
  try {
    const v = JSON.parse(storage()?.getItem(ELEVEN_SETTINGS_STORAGE) ?? '{}');
    return { ...DEFAULT_VOICE_SETTINGS, ...(v && typeof v === 'object' ? v : {}) };
  } catch {
    return { ...DEFAULT_VOICE_SETTINGS };
  }
}

/** Numbers 0..1; an undefined/NaN field goes back to the default. */
export function setVoiceSettings(v: VoiceSettings): void {
  const clean: VoiceSettings = {};
  for (const k of ['stability', 'similarity_boost', 'style'] as const) {
    const n = v[k];
    if (typeof n === 'number' && Number.isFinite(n)) {
      const c = Math.min(1, Math.max(0, n));
      if (c !== DEFAULT_VOICE_SETTINGS[k]) clean[k] = c;
    }
  }
  if (Object.keys(clean).length) storage()?.setItem(ELEVEN_SETTINGS_STORAGE, JSON.stringify(clean));
  else storage()?.removeItem(ELEVEN_SETTINGS_STORAGE);
}
export const DEFAULT_ELEVEN_MODEL = 'eleven_turbo_v2_5';
/** A premade voice, usable on every plan; "Hope" is a library voice (paid plans only). */
export const DEFAULT_VOICE_NAME = 'Sarah';
/** What the previous sentence was, so the next one continues its prosody. */
let previousText = '';
const API = 'https://api.elevenlabs.io';

export interface WordTime {
  /** char offset of the word in the spoken text */
  charIndex: number;
  /** seconds from the start of the audio */
  t0: number;
  t1: number;
}

export interface TtsResult {
  blob: Blob;
  words: WordTime[];
}

/** Why ElevenLabs is off for this page load (quota, bad key, …), or null. */
let disabledReason: string | null = null;
/** A note about the voice lookup (e.g. the key can't list voices), or null. */
let voiceNote: string | null = null;
/** A premade voice every key can use, for when the chosen one can't be looked up. */
export const FALLBACK_VOICE_ID = '21m00Tcm4TlvDq8ikWAM'; // "Rachel"

/**
 * Voices known by name, so no lookup (and no voices_read permission) is needed. The
 * premade ones are usable on every plan; library voices such as "Hope" need a paid
 * plan when used through the API.
 */
export const KNOWN_VOICES: Record<string, string> = {
  hope: 'tnSpp4vdxKPjI9w0GnoV', // library voice
  rachel: '21m00Tcm4TlvDq8ikWAM',
  sarah: 'EXAVITQu4vr4xnSDxMaL',
  laura: 'FGY2WhTYpPnrIDTdsKH5',
  charlie: 'IKne3meq5aSn9XLyUdCD',
  george: 'JBFqnCBsd6RMkjVDRZzb',
  callum: 'N2lVS1w4EtoT3dr4eOWO',
  river: 'SAz9YHcvj6GT2YYXdXww',
  liam: 'TX3LPaxmHKxFdv7VOQHJ',
  alice: 'Xb7hH8MSUJpSbSDYk0k2',
  matilda: 'XrExE9yKIg1WjnnlVkGX',
  will: 'bIHbv24MWmeRgasZH58o',
  jessica: 'cgSgspJ2msm6clMCkdW9',
  eric: 'cjVigY5qzO86Huf0OWal',
  chris: 'iP95p4xoKVk53GoZ742B',
  brian: 'nPczCjzI2devNBz1zQrb',
  daniel: 'onwK4e9ZLuTAKqWW03F9',
  lily: 'pFZP5JQG7iQjIQuC4Bku',
  bill: 'pqHfZKP75CvOlQylNhV4',
};
/** The premade voice used when the chosen one is a library voice the plan can't use. */
export const PREMADE_STANDIN = 'sarah';
/** Set when the chosen voice was refused as a library voice; a premade one is used instead. */
let voiceStandIn: string | null = null;

/** ElevenLabs voice ids are 20 alphanumerics; the Voice field takes either a name or an id. */
export function isVoiceId(s: string): boolean {
  return /^[A-Za-z0-9]{20,}$/.test(s.trim());
}

function storage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export type VoiceMode = 'elevenlabs' | 'browser' | 'mute';

/** The iPad's output volume (0–1) as the wrapper reports it; null in a browser. */
let deviceVolume: number | null = null;
export function setDeviceVolume(level: number): void {
  deviceVolume = level;
}
/** The iPad's volume is all the way down: speech also shows as bubbles. */
export function deviceSilent(): boolean {
  return deviceVolume != null && deviceVolume <= 0.001;
}
export const VOICE_MODES: VoiceMode[] = ['elevenlabs', 'browser', 'mute'];
export const VOICE_MODE_STORAGE = 'talkAndDraw.voiceMode';

/** ElevenLabs (default; browser voice as fallback), the browser voice, or mute —
 *  in which case speech shows as bubbles instead. */
export function getVoiceMode(): VoiceMode {
  const m = storage()?.getItem(VOICE_MODE_STORAGE) as VoiceMode | null;
  if (m && VOICE_MODES.includes(m)) return m;
  // Older setting: ElevenLabs on/off.
  return (storage()?.getItem(ELEVEN_ON_STORAGE) ?? 'on') === 'off' ? 'browser' : 'elevenlabs';
}

export function setVoiceMode(m: VoiceMode): void {
  storage()?.setItem(VOICE_MODE_STORAGE, VOICE_MODES.includes(m) ? m : 'elevenlabs');
  if (m === 'elevenlabs') disabledReason = null;
}

export function elevenEnabled(): boolean {
  return getVoiceMode() === 'elevenlabs';
}

export function setElevenEnabled(on: boolean): void {
  setVoiceMode(on ? 'elevenlabs' : 'browser');
}

/** The ElevenLabs key (see keys.ts); when missing and `ask`, the setup card opens. */
export function getElevenKey(ask: boolean): string | null {
  const key = getKey('elevenlabs');
  if (!key && ask) needSetup();
  return key;
}

export function clearElevenKey(): void {
  setKey('elevenlabs', null);
  disabledReason = null;
}

export function hasElevenKey(): boolean {
  return hasKey('elevenlabs');
}

export function getElevenModel(): string {
  const m = storage()?.getItem(ELEVEN_MODEL_STORAGE);
  return m && ELEVEN_MODELS.includes(m) ? m : DEFAULT_ELEVEN_MODEL;
}

export function setElevenModel(m: string | null): void {
  if (m && ELEVEN_MODELS.includes(m) && m !== DEFAULT_ELEVEN_MODEL) storage()?.setItem(ELEVEN_MODEL_STORAGE, m);
  else storage()?.removeItem(ELEVEN_MODEL_STORAGE);
}

export function getVoiceName(): string {
  return storage()?.getItem(ELEVEN_VOICE_STORAGE) || DEFAULT_VOICE_NAME;
}

export function setVoiceName(name: string | null): void {
  const n = (name ?? '').trim();
  if (n && n !== DEFAULT_VOICE_NAME) storage()?.setItem(ELEVEN_VOICE_STORAGE, n);
  else storage()?.removeItem(ELEVEN_VOICE_STORAGE);
  disabledReason = null;
  voiceNote = null;
  voiceStandIn = null;
}

/** For the drawer: a one-line summary, and a longer note when something is off. */
export function elevenStatusDetail(): { summary: string; detail: string | null; kind: 'ok' | 'note' | 'off' } {
  const model = getElevenModel().replace('eleven_', '').replace(/_/g, ' ');
  const mode = getVoiceMode();
  if (mode === 'mute') return { summary: 'muted — speech shows as bubbles', detail: null, kind: 'off' };
  if (mode === 'browser') return { summary: 'built-in voice', detail: null, kind: 'off' };
  if (!hasElevenKey()) return { summary: 'built-in voice (add an ElevenLabs key for a natural one)', detail: null, kind: 'off' };
  if (disabledReason) return { summary: 'browser voice for now (ElevenLabs failed)', detail: disabledReason, kind: 'note' };
  if (voiceStandIn) return { summary: `ElevenLabs: "${PREMADE_STANDIN}" standing in for "${getVoiceName()}" · ${model}`, detail: voiceNote, kind: 'note' };
  if (voiceNote) return { summary: `ElevenLabs: default voice · ${model}`, detail: voiceNote, kind: 'note' };
  return { summary: `ElevenLabs: "${getVoiceName()}" · ${model}`, detail: null, kind: 'ok' };
}

export function elevenStatus(): string {
  const d = elevenStatusDetail();
  return d.detail ? `${d.summary} — ${d.detail}` : d.summary;
}

/** Turns the voice off for this page load and reports why (once, to the console and `notify`). */
function disable(reason: string, notify?: (text: string) => void): void {
  if (disabledReason) return;
  disabledReason = reason;
  console.warn('Talk & Draw: ElevenLabs off for now —', reason);
  // Said on Inkling's status line, so the user knows why the voice changed.
  const why = /quota|credit|402/i.test(reason)
    ? 'ElevenLabs is out of credits'
    : /401|unauthor|invalid.*key/i.test(reason)
      ? "ElevenLabs didn't accept the key"
      : /429|rate|busy|concurrent/i.test(reason)
        ? 'ElevenLabs is busy'
        : "ElevenLabs isn't answering";
  notify?.(`${why} — the built-in voice will speak for now`);
}

/** Why ElevenLabs is off for this page load (out of credits, rejected…), or null. */
export function elevenDisabledReason(): string | null {
  return disabledReason;
}

// ---- the built-in (browser / iPad) voice ------------------------------------------

export const BROWSER_VOICE_STORAGE = 'talkAndDraw.browserVoice';

/** Novelty voices nobody wants reading explanations. */
const NOVELTY = /eloquence|bahh|bad news|bells|boing|bubbles|cellos|jester|organ|trinoids|whisper|zarvox|superstar|wobble|albert|fred|junior|ralph|kathy|good news/i;

/** English voices on this device, the nicest first (Premium, then Enhanced, then a few good ones). */
export function listBrowserVoices(): SpeechSynthesisVoice[] {
  if (typeof speechSynthesis === 'undefined') return [];
  const score = (v: SpeechSynthesisVoice) =>
    (/premium/i.test(v.name + v.voiceURI) ? 0 : /enhanced/i.test(v.name + v.voiceURI) ? 1 : /^(samantha|ava|allison|serena|daniel|karen|moira|tessa)/i.test(v.name) ? 2 : 3) +
    (v.lang.startsWith('en-US') ? 0 : 0.5);
  return speechSynthesis
    .getVoices()
    .filter((v) => /^en/i.test(v.lang) && !NOVELTY.test(v.name))
    .sort((a, b) => score(a) - score(b) || a.name.localeCompare(b.name));
}

/** The chosen built-in voice's name, or the nicest available one. */
export function getBrowserVoiceName(): string | undefined {
  const chosen = storage()?.getItem(BROWSER_VOICE_STORAGE);
  const voices = listBrowserVoices();
  if (chosen && voices.some((v) => v.name === chosen)) return chosen;
  return voices[0]?.name;
}

export function setBrowserVoiceName(name: string | null): void {
  if (name) storage()?.setItem(BROWSER_VOICE_STORAGE, name);
  else storage()?.removeItem(BROWSER_VOICE_STORAGE);
}

// ---- ElevenLabs account: voices, credits, costs --------------------------------------

export interface ElevenVoice {
  id: string;
  name: string;
  category?: string;
  description?: string;
  labels: Record<string, string>;
  previewUrl?: string;
}

/** The voices in the account (premade + the user's). Throws with a readable message if the key can't list them. */
export async function listElevenVoices(key: string): Promise<ElevenVoice[]> {
  const res = await fetch(`${API}/v2/voices?page_size=100&sort=name&sort_direction=asc`, { headers: { 'xi-api-key': key } });
  if (!res.ok) {
    const detail = await errorDetail(res);
    throw new Error(res.status === 401 && /permission/i.test(detail) ? 'this key can\'t list voices (it needs the "Voices: read" permission)' : `HTTP ${res.status} ${detail}`.trim());
  }
  const data = (await res.json()) as { voices?: any[] };
  return (data.voices ?? []).map((v) => ({
    id: String(v.voice_id),
    name: String(v.name ?? v.voice_id),
    category: v.category ?? undefined,
    description: v.description ?? v.labels?.description ?? undefined,
    labels: v.labels ?? {},
    previewUrl: v.preview_url ?? undefined,
  }));
}

export interface ElevenCredits {
  used: number;
  limit: number;
  resetsAt: Date | null;
  tier: string;
}

/** Credits used / included this period. Null if the key can't read account info. */
export async function getElevenCredits(key: string): Promise<ElevenCredits | null> {
  try {
    const res = await fetch(`${API}/v1/user/subscription`, { headers: { 'xi-api-key': key } });
    if (!res.ok) return null;
    const s = await res.json();
    return {
      used: Number(s.character_count ?? 0),
      limit: Number(s.character_limit ?? 0),
      resetsAt: s.next_character_count_reset_unix ? new Date(s.next_character_count_reset_unix * 1000) : null,
      tier: String(s.tier ?? ''),
    };
  } catch {
    return null;
  }
}

/**
 * What each model costs through the API, in credits per character, per ElevenLabs' pricing
 * FAQ (checked 2026-11-30): Turbo and Flash cost 0.5; v3 and Multilingual v2 cost 1.
 */
export const ELEVEN_MODEL_INFO: Record<string, { label: string; creditsPerChar: number; note: string }> = {
  eleven_turbo_v2_5: { label: 'Turbo v2.5', creditsPerChar: 0.5, note: 'fast and natural (default)' },
  eleven_flash_v2_5: { label: 'Flash v2.5', creditsPerChar: 0.5, note: 'fastest' },
  eleven_multilingual_v2: { label: 'Multilingual v2', creditsPerChar: 1, note: 'richest, slower' },
  eleven_v3: { label: 'v3', creditsPerChar: 1, note: 'most expressive; no word timing' },
};

/** List price per 1,000 credits by plan (monthly billing, elevenlabs.io/pricing, 2026-11-30). */
const DOLLARS_PER_1K_CREDITS: Record<string, number> = {
  starter: 6 / 30,
  creator: 22 / 121,
  pro: 99 / 600,
  scale: 299 / 1800,
  business: 990 / 6000,
};

/** Roughly how many characters a minute of the agent's speech is (~150 words). */
export const CHARS_PER_SPOKEN_MINUTE = 900;

/** e.g. "≈ 450 credits (~$0.09 on the Starter plan) per minute of speech". */
export function costPerMinute(model: string, tier?: string): string {
  const info = ELEVEN_MODEL_INFO[model];
  if (!info) return '';
  const credits = Math.round(CHARS_PER_SPOKEN_MINUTE * info.creditsPerChar);
  const plan = tier ? Object.keys(DOLLARS_PER_1K_CREDITS).find((p) => tier.toLowerCase().includes(p)) : undefined;
  const dollars = plan ? ` (~$${((credits / 1000) * DOLLARS_PER_1K_CREDITS[plan]).toFixed(2)} on the ${plan[0].toUpperCase() + plan.slice(1)} plan)` : '';
  return `≈ ${credits.toLocaleString()} credits${dollars} per minute of speech`;
}

export async function resolveVoiceId(key: string, name: string): Promise<string | null> {
  if (voiceStandIn) return voiceStandIn;
  if (isVoiceId(name)) return name.trim();
  const known = KNOWN_VOICES[name.trim().toLowerCase()];
  if (known) return known;
  const cacheKey = `${ELEVEN_VOICE_STORAGE}Id:${name.toLowerCase()}`;
  const cached = storage()?.getItem(cacheKey);
  if (cached) return cached;
  const res = await fetch(`${API}/v1/voices`, { headers: { 'xi-api-key': key } });
  if (!res.ok) {
    const detail = await errorDetail(res);
    if (res.status === 401 && /permission/i.test(detail)) {
      // A restricted key: it can speak but not list voices. Keep talking with a
      // premade voice, and say how to get the wanted one.
      if (!voiceNote) {
        voiceNote = `key can't list voices (needs the "Voices: read" permission), so "${name}" can't be looked up; using the default voice. Paste the voice's ID into the Voice field to use it.`;
        console.warn('Talk & Draw: ElevenLabs —', voiceNote);
      }
      return FALLBACK_VOICE_ID;
    }
    throw new Error(`voices: HTTP ${res.status} ${detail}`);
  }
  const data = (await res.json()) as { voices?: { voice_id: string; name: string }[] };
  const voices = data.voices ?? [];
  const hit =
    voices.find((v) => v.name.toLowerCase() === name.toLowerCase()) ??
    voices.find((v) => v.name.toLowerCase().startsWith(name.toLowerCase()));
  if (!hit) {
    console.warn(`Talk & Draw: no ElevenLabs voice named "${name}" in your voices (${voices.map((v) => v.name).join(', ')}); add it to My Voices or pick another in the drawer.`);
    if (voices.length === 0) return null;
    return voices[0].voice_id;
  }
  storage()?.setItem(cacheKey, hit.voice_id);
  return hit.voice_id;
}

async function errorDetail(res: Response): Promise<string> {
  try {
    const j = await res.json();
    const d = j?.detail;
    if (typeof d === 'string') return d;
    if (d && typeof d === 'object') return `${d.status ?? ''} ${d.message ?? ''}`.trim();
    return JSON.stringify(j).slice(0, 200);
  } catch {
    return '';
  }
}

/** Words of `text` with their timing, from the API's per-character alignment. */
export function wordsFromAlignment(
  text: string,
  alignment: { characters: string[]; character_start_times_seconds: number[]; character_end_times_seconds: number[] } | null | undefined,
): WordTime[] {
  if (!alignment || !Array.isArray(alignment.characters)) return [];
  const chars = alignment.characters;
  const starts = alignment.character_start_times_seconds;
  const ends = alignment.character_end_times_seconds;
  // The alignment's character string normally equals the text; when it doesn't,
  // walk both and match characters in order, skipping what the API dropped.
  const out: WordTime[] = [];
  const re = /\S+/g;
  let m: RegExpExecArray | null;
  let a = 0; // cursor into the alignment
  while ((m = re.exec(text))) {
    const first = m.index;
    const last = m.index + m[0].length - 1;
    let t0: number | null = null;
    let t1: number | null = null;
    for (let i = first; i <= last; i++) {
      while (a < chars.length && chars[a] !== text[i]) a++;
      if (a >= chars.length) break;
      if (t0 == null) t0 = starts[a];
      t1 = ends[a];
      a++;
    }
    if (t0 != null && t1 != null) out.push({ charIndex: first, t0, t1 });
  }
  return out;
}

/**
 * Synthesizes `text`. null means "use the browser voice": disabled, no key, or a
 * failure (which also disables it for this page load when it is quota/auth).
 */
/** `previous`: the sentence spoken before this one (for prosody); defaults to the last one synthesized. */
export async function synthesize(text: string, notify?: (text: string) => void, previous?: string): Promise<TtsResult | null> {
  if (!elevenEnabled() || disabledReason) return null;
  const key = getElevenKey(false);
  if (!key) return null;
  try {
    const voiceId = await resolveVoiceId(key, getVoiceName());
    if (!voiceId) {
      disable('no usable voice in your account', notify);
      return null;
    }
    const body = {
      text,
      model_id: getElevenModel(),
      // The sentence before this one, so prosody carries over instead of resetting.
      ...((previous ?? previousText) ? { previous_text: (previous ?? previousText).slice(-300) } : {}),
      voice_settings: { ...getVoiceSettings(), use_speaker_boost: true },
    };
    const post = (path: string) =>
      fetch(`${API}/v1/text-to-speech/${voiceId}${path}?output_format=mp3_44100_128`, {
        method: 'POST',
        headers: { 'xi-api-key': key, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    let res = await post('/with-timestamps');
    let withTimestamps = true;
    if (!res.ok && (res.status === 400 || res.status === 422)) {
      // Some models have no timestamps endpoint: plain synthesis, word times estimated.
      const detail = await errorDetail(res.clone());
      if (/timestamp|alignment|model/i.test(detail)) {
        res = await post('');
        withTimestamps = false;
      }
    }
    if (!res.ok) {
      const detail = await errorDetail(res);
      if (/library voice/i.test(detail) && !voiceStandIn) {
        // The plan can't use this (library) voice through the API: speak with a
        // premade one instead, say so once, and retry this sentence right away.
        voiceStandIn = KNOWN_VOICES[PREMADE_STANDIN];
        voiceNote = `"${getVoiceName()}" is a library voice (paid plans only via the API); using "${PREMADE_STANDIN}" instead. Premade voices work on every plan — see the Voice field's tooltip.`;
        console.warn('Talk & Draw: ElevenLabs —', voiceNote);
        notify?.(`ElevenLabs: ${voiceNote}`);
        return synthesize(text, notify, previous);
      }
      // Quota, bad key, or rate limit: stop trying for this page load.
      if (res.status === 401 || res.status === 402 || res.status === 429 || /quota|credit|limit/i.test(detail)) {
        disable(`HTTP ${res.status} ${detail}`.trim(), notify);
      } else {
        console.warn('Talk & Draw: ElevenLabs request failed', res.status, detail);
      }
      return null;
    }
    previousText = text;
    if (!withTimestamps) return { blob: await res.blob(), words: [] };
    const data = (await res.json()) as { audio_base64?: string; alignment?: any };
    if (!data.audio_base64) return null;
    const bytes = Uint8Array.from(atob(data.audio_base64), (c) => c.charCodeAt(0));
    return { blob: new Blob([bytes], { type: 'audio/mpeg' }), words: wordsFromAlignment(text, data.alignment) };
  } catch (err) {
    console.warn('Talk & Draw: ElevenLabs unavailable', err);
    disable(err instanceof Error ? err.message : String(err), notify);
    return null;
  }
}
