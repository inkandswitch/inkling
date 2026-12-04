/**
 * The model loop (M4): the session's message goes to Claude with the images, the
 * timeline, and the tools; each `perform` tool call runs through the executor and
 * its results (plus a screenshot) go back, until the model stops.
 *
 * The browser calls the Anthropic API directly (the SDK allows it with
 * `dangerouslyAllowBrowser`). The API key is asked for the first time it is needed
 * and kept in localStorage for this origin — never in the document.
 */
import Anthropic from '@anthropic-ai/sdk';
import { StepFeed, type Executor, type Step } from './executor';
import { devLog } from './devlog';
import { SpeechMemory } from './repeats';
import { partialParse as sdkPartialParse } from '@anthropic-ai/sdk/_vendor/partial-json-parser/parser.mjs';

/** What parses so far of a streamed tool input (undefined while there's nothing yet). */
function partialParse(json: string): unknown {
  if (!json.trim()) return undefined;
  try {
    return sdkPartialParse(json);
  } catch {
    return undefined;
  }
}
import type { TalkAndDrawMessage } from './message';
import { formatHeader } from './message';
import { forgetNote, formatNotes, readNotes, rememberNote, type Note } from './notes';
import { DEFAULT_SYSTEM_PROMPT, TOOLS } from './prompt';
import { deviceSystemPrompt, getKey, hasKey, needSetup, saveDeviceSystemPrompt, setKey } from './keys';
import { describeScene, setScale, source } from './inkling';
import { examplesText } from './examples';
import { captureState, type SceneState } from './changes';
import MetaToggle from '../app/gui/MetaToggle';

export const API_KEY_STORAGE = 'talkAndDraw.anthropicApiKey';
export const MODEL_STORAGE = 'talkAndDraw.model';
export const SYSTEM_PROMPT_STORAGE = 'inklingTalkAndDraw.systemPrompt';
export const DEFAULT_MODEL = 'claude-opus-5-5';
/** What the drawer offers. */
export const MODELS = ['claude-opus-5-5', 'claude-fable-5-2', 'claude-sonnet-5-5'];
/** For the setup card. Prices are Anthropic's list prices per million tokens (input / output), as of 2026-11. */
export const MODEL_INFO: Record<string, { label: string; note: string; price: string }> = {
  'claude-opus-5-5': { label: 'Opus 5.5', note: 'the default — strong and reasonably quick', price: '$4 / $20' },
  'claude-fable-5-2': { label: 'Fable 5.2', note: 'most capable; slower, pricier', price: '$8 / $40' },
  'claude-sonnet-5-5': { label: 'Sonnet 5.5', note: 'quicker and cheaper; less careful', price: '$2 / $10' },
};
export const MAX_TURNS_STORAGE = 'talkAndDraw.maxTurns';
export const EFFORT_STORAGE = 'talkAndDraw.effort';
export type Effort = 'low' | 'medium' | 'high';
export const EFFORTS: Effort[] = ['low', 'medium', 'high'];
/** Medium: building mechanisms needs careful planning (low was snappier but sloppier). */
export const DEFAULT_EFFORT: Effort = 'medium';
export const DEFAULT_MAX_TURNS = 24;
export const QUICK_START_STORAGE = 'talkAndDraw.quickStart';
/** The first turn at low effort, so the agent starts talking sooner (on unless turned off). */
export function getQuickStart(): boolean {
  try {
    return localStorage.getItem(QUICK_START_STORAGE) !== 'off';
  } catch {
    return true;
  }
}
export function setQuickStart(on: boolean): void {
  try {
    localStorage.setItem(QUICK_START_STORAGE, on ? 'on' : 'off');
  } catch {}
}
export const FAST_STORAGE = 'talkAndDraw.fast';
/** Models that offer fast mode (same model, up to ~2.5x faster output, twice the price). */
export const FAST_MODELS: Record<string, string> = { 'claude-opus-5-5': '$8 / $40', 'claude-fable-5-2': '$16 / $80' };
export function fastSupported(model: string): boolean {
  return model in FAST_MODELS;
}
/** Fast mode is on unless turned off: this is interactive. */
export function getFast(): boolean {
  try {
    return localStorage.getItem(FAST_STORAGE) !== 'off';
  } catch {
    return true;
  }
}
export function setFast(on: boolean): void {
  try {
    localStorage.setItem(FAST_STORAGE, on ? 'on' : 'off');
  } catch {}
}

/** What the agent reports as it goes (console + drawer transcript). */
export type AgentEvent =
  | { kind: 'start'; model: string; message: TalkAndDrawMessage; notes: Note[] }
  | { kind: 'request'; turn: number }
  | { kind: 'response'; turn: number; stopReason: string | null; inputTokens: number; outputTokens: number; cachedTokens: number; ms: number; servedBy?: string }
  | { kind: 'text'; text: string }
  | { kind: 'tool_use'; name: string; input: unknown }
  | { kind: 'tool_result'; name: string; text: string; images: string[]; isError?: boolean }
  | { kind: 'error'; text: string }
  | { kind: 'done'; reason: 'end' | 'canceled' | 'refusal' | 'error' | 'max_turns' | 'no_key' };

type Content = Anthropic.Beta.BetaContentBlockParam[];

/**
 * Whether a progress note is fit to say out loud. The model's notes between tool calls are
 * spoken, but now and then one is a working note ("place the center at (589, 1021), pseudo-finger
 * …"): those stay in the transcript and are never spoken.
 */
export function speakableNote(text: string): boolean {
  return !(
    /\(\s*-?\d+(\.\d+)?\s*,\s*-?\d+(\.\d+)?\s*\)/.test(text) || // coordinates
    /\b[HGNPL]\d+\b/.test(text) || // scene ids
    /\b\d+\s*px\b|pseudo|touch_|finger\d|\bperform\b|\bsteps?\b|\btool\b|\bscene\b|screenshot|json/i.test(text)
  );
}

/** The system prompt with a cache breakpoint at its end, so the warm-up and every turn share it. */
function systemBlocks(text: string): Anthropic.Beta.BetaTextBlockParam[] {
  return [{ type: 'text', text, cache_control: { type: 'ephemeral' } }];
}

/** The API's stand-in text for a progress update cut off by max_tokens; never spoken. */
const INTERRUPTED_SENTINEL = 'This part of the response was interrupted before it finished.';
/** What gets spoken when the model stops: at most this many characters, whole sentences. */
export const CLOSING_SPEECH_MAX = 160;

/** The first sentence(s) of `text`, up to `max` chars — the part that is spoken aloud. */
export function capSpeech(text: string, max = CLOSING_SPEECH_MAX): string {
  const t = text.replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const sentences = t.match(/[^.!?]+[.!?]+(\s|$)|[^.!?]+$/g) ?? [t];
  let out = '';
  for (const sentence of sentences) {
    if (out && (out + sentence).trim().length > max) break;
    out += sentence;
    if (out.trim().length > max) break;
  }
  out = out.trim();
  return out.length > max ? out.slice(0, max - 1).trimEnd() + '…' : out;
}

/** Steps that change something (as opposed to pointing, talking, or looking). */
const ACTING_STEPS = new Set(['touch_down', 'touch_up']);

/**
 * Whether a tool call ACTED — pressed, typed, scrolled or changed a document — rather
 * than only explained (speech, pen, bubbles, cursor moves, reads). Only a run that
 * acted ends with "Done!"; an answer to a question doesn't.
 */
export function toolActs(name: string, input: unknown): boolean {
  const i = (input ?? {}) as Record<string, unknown>;
  if (name !== 'perform') return false;
  const walk = (steps: unknown): boolean =>
    Array.isArray(steps) &&
    steps.some((st: any) => {
      if (!st || typeof st !== 'object') return false;
      if (ACTING_STEPS.has(st.type)) return true;
      if (st.type === 'say' && st.anchors) return Object.values(st.anchors).some(walk);
      return false;
    });
  return walk(i.steps);
}

/**
 * What is spoken when the model stops. After a run that DID something, the user
 * watched it happen, so a recap is noise: just "Done!" — unless the model ends on a
 * question for the user, which must be heard. A pure answer (no actions) is spoken,
 * capped to its first sentence(s). The full text always stays in the transcript.
 */
export function closingSpeech(closing: string, acted: boolean): string {
  const t = closing.replace(/\s+/g, ' ').trim();
  // A bare "Done!" after only explaining says nothing: stay quiet.
  if (!acted) return /^(all )?done[.!]*$/i.test(t) ? '' : capSpeech(t);
  const sentences = t.match(/[^.!?]+[.!?]+(\s|$)|[^.!?]+$/g) ?? [t];
  const question = sentences.map((x) => x.trim()).filter((x) => x.endsWith('?')).pop();
  if (question) return capSpeech(question);
  // After building a model, a short invitation to play with it is the point, not a recap.
  const invitation = sentences
    .map((x) => x.trim())
    .find((x) => /^(now )?(try|go ahead|have a go|give it a|play|grab|drag|scrub|it's (all )?yours|your turn|to play)\b/i.test(x) || /\byourself\b|\byour turn\b/i.test(x));
  return invitation ? capSpeech(invitation) : 'Done!';
}

function storage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** The Anthropic key (see keys.ts); when missing and `ask`, the setup card opens. */
export function getApiKey(ask = true): string | null {
  const key = getKey('anthropic');
  if (!key && ask) needSetup('Talk & Draw needs an Anthropic API key to think.');
  return key;
}

export function clearApiKey(): void {
  setKey('anthropic', null);
}

export function getModel(): string {
  return storage()?.getItem(MODEL_STORAGE) || DEFAULT_MODEL;
}

export function setModel(model: string | null): void {
  if (model) storage()?.setItem(MODEL_STORAGE, model);
  else storage()?.removeItem(MODEL_STORAGE);
}

/** The system prompt: an edited one (this browser, or saved on the iPad), else the default in prompt.ts. */
export function getSystemPrompt(): string {
  return storage()?.getItem(SYSTEM_PROMPT_STORAGE) || deviceSystemPrompt() || DEFAULT_SYSTEM_PROMPT;
}

export function isSystemPromptEdited(): boolean {
  return getSystemPrompt() !== DEFAULT_SYSTEM_PROMPT;
}

/** null (or the default text) restores the default. Saved on the iPad too, in the wrapper. */
export function setSystemPrompt(prompt: string | null): void {
  const edited = prompt && prompt.trim() && prompt !== DEFAULT_SYSTEM_PROMPT ? prompt : null;
  if (edited) storage()?.setItem(SYSTEM_PROMPT_STORAGE, edited);
  else storage()?.removeItem(SYSTEM_PROMPT_STORAGE);
  saveDeviceSystemPrompt(edited);
}

export function getMaxTurns(): number {
  const n = Number(storage()?.getItem(MAX_TURNS_STORAGE));
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : DEFAULT_MAX_TURNS;
}

export function setMaxTurns(n: number | null): void {
  if (n && Number.isFinite(n) && n >= 1 && n !== DEFAULT_MAX_TURNS) storage()?.setItem(MAX_TURNS_STORAGE, String(Math.floor(n)));
  else storage()?.removeItem(MAX_TURNS_STORAGE);
}

export function getEffort(): Effort {
  const e = storage()?.getItem(EFFORT_STORAGE) as Effort | null;
  return e && EFFORTS.includes(e) ? e : DEFAULT_EFFORT;
}

export function setEffort(e: Effort | null): void {
  if (e && EFFORTS.includes(e) && e !== DEFAULT_EFFORT) storage()?.setItem(EFFORT_STORAGE, e);
  else storage()?.removeItem(EFFORT_STORAGE);
}

export function hasApiKey(): boolean {
  return hasKey('anthropic');
}

function imageBlock(dataUrl: string): Anthropic.Beta.BetaImageBlockParam {
  const comma = dataUrl.indexOf(',');
  const media = /^data:([^;]+);base64,/.exec(dataUrl)?.[1] ?? 'image/png';
  return {
    type: 'image',
    source: { type: 'base64', media_type: media as 'image/png', data: dataUrl.slice(comma + 1) },
  };
}

/** The session as the model's first user turn: header, transcript, timeline, images. */
/** Sent (once) when the agent finishes an answer in which it drew but built no model. */
export const MODEL_CHECK =
  '(Automatic check before you finish — not from the user: you drew ink in this answer but built no model: no gizmos. ' +
  'If what you drew has any relationship the user could play with — a mechanism, perspective and its vanishing points, ' +
  'geometry, a proportion — build that model now, onto the drawing, and demonstrate it, as the system prompt asks; ' +
  "the user won't ask for it. Don't mention this check. If there truly is nothing to make dynamic, reply with just \"Done!\".)";

/** Whether this answer added ink but no gizmos (a picture without a model). */
function drewWithoutModel(before: SceneState, after: SceneState): boolean {
  const newInk = after.strokes + after.groups > before.strokes + before.groups;
  const newGizmos = [...after.gizmos.keys()].some((id) => !before.gizmos.has(id));
  return newInk && !newGizmos;
}

/** One earlier exchange, kept so follow-ups ("ok, do that") have context. */
export interface Exchange {
  /** What the user said (or that they only drew). */
  user: string;
  /** What the agent said aloud, in order. */
  heard: string;
  /** The agent's full final words (its offers and questions live here; only part was spoken). */
  final: string;
  /** How the answer ended, when it didn't finish normally. */
  ended?: string;
}

/** Keeps the end of a long text (the most recent part matters most). */
function tail(text: string, max: number): string {
  return text.length <= max ? text : '…' + text.slice(text.length - max);
}

/** The conversation so far, for the model: the earlier exchanges, oldest first. */
export function formatHistory(history: readonly Exchange[]): string {
  if (!history.length) return '';
  const lines = history.map((x, i) => {
    const parts = [`${i + 1}. The user: ${x.user}`];
    if (x.heard) parts.push(`   You said: "${tail(x.heard, 1500)}"`);
    if (x.final && !x.heard.includes(x.final.slice(0, 60))) parts.push(`   Your final words: "${tail(x.final, 1000)}"`);
    if (x.ended) parts.push(`   (${x.ended})`);
    return parts.join('\n');
  });
  return `Our conversation so far (oldest first). The user's new message below CONTINUES it: "yes", "do that", "it", "that one" refer to what was said here — act on them rather than asking what they mean.\n${lines.join('\n')}`;
}

export function buildUserContent(m: TalkAndDrawMessage, notes: readonly Note[] = [], history: readonly Exchange[] = []): Content {
  const content: Content = [];
  const past = formatHistory(history);
  if (past) content.push({ type: 'text', text: past });
  const transcript =
    m.transcriptStatus === 'whisper' || m.transcriptStatus === 'native'
      ? `Transcript: "${m.transcriptText ?? ''}"`
      : `Transcript: unavailable (${m.transcriptStatus}${m.transcriptInfo ? `: ${m.transcriptInfo}` : ''}). Go by the drawing alone, and ask if it is not enough.`;
  content.push({
    type: 'text',
    text: `${formatHeader(m)}\nThe user drew ${m.strokes.length} stroke(s) in purple over ${(m.durationMs / 1000).toFixed(1)}s.\n${transcript}\n\n${m.timeline}`,
  });
  content.push({ type: 'text', text: formatNotes(notes) });
  if (m.scene) content.push({ type: 'text', text: `The scene at the start (image px):\n${m.scene}` });
  for (const img of m.images) {
    content.push({ type: 'text', text: `Image "${img.label}" (${(img.t / 1000).toFixed(2)}s):` });
    content.push(imageBlock(img.dataUrl));
  }
  return content;
}

export interface AgentOptions {
  effort?: Effort;
}

export class Agent {
  private canceled = false;
  private running = false;
  private stream: { abort(): void } | null = null;
  /** What has been said during this answer, so nothing is said twice (repeats.ts). */
  private said = new SpeechMemory();
  /** The recent exchanges, oldest first (kept for this page session; see formatHistory). */
  private history: Exchange[] = [];
  static readonly HISTORY_LENGTH = 12;

  /** Forgets the conversation (a fresh start). */
  clearHistory(): void {
    this.history = [];
  }
  /** When the model was last asked anything (the prompt cache lives ~5 minutes). */
  private lastRequestAt = -Infinity;

  /**
   * Warms the prompt cache (tools + system prompt) while the user is still talking, so the
   * first turn doesn't pay to read them: a max_tokens 0 request with the same settings as the
   * real ones (thinking, effort and speed are part of the cached prefix). Skipped when the
   * cache is still warm from a recent request.
   */
  prewarm(): void {
    if (this.running || performance.now() - this.lastRequestAt < 4 * 60_000) return;
    const apiKey = getApiKey();
    if (!apiKey) return;
    this.lastRequestAt = performance.now();
    const model = getModel();
    const haiku = model.startsWith('claude-haiku');
    const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true });
    const t = performance.now();
    client.beta.messages
      .create({
        model,
        max_tokens: 0,
        system: systemBlocks(getSystemPrompt()),
        tools: TOOLS,
        messages: [{ role: 'user', content: '(warming up)' }],
        output_config: { effort: getEffort() },
        ...(getFast() && fastSupported(model) ? { speed: 'fast' as const } : {}),
        ...(haiku ? {} : { thinking: { type: 'adaptive' as const, display: 'updates' as const }, betas: ['thinking-display-updates-2026-08-18'] }),
      })
      .then(
        (r) => console.log(`Talk & Draw: prompt cache warmed in ${Math.round(performance.now() - t)}ms (wrote ${r.usage.cache_creation_input_tokens ?? 0}, read ${r.usage.cache_read_input_tokens ?? 0} tokens)`),
        (err) => console.warn('Talk & Draw: cache warm-up failed (harmless)', err?.message ?? err),
      );
  }
  private listeners: ((e: AgentEvent) => void)[] = [];

  constructor(
    private readonly executor: Executor,
    private readonly setStatus: (text: string | null) => void,
  ) {}

  addListener(fn: (e: AgentEvent) => void): () => void {
    this.listeners.push(fn);
    return () => {
      this.listeners = this.listeners.filter((f) => f !== fn);
    };
  }

  private emit(e: AgentEvent): void {
    for (const fn of this.listeners) {
      try {
        fn(e);
      } catch (err) {
        console.error('Talk & Draw: listener failed', err);
      }
    }
  }

  isRunning(): boolean {
    return this.running;
  }

  cancel(): void {
    if (!this.running) return;
    this.canceled = true;
    this.stream?.abort();
    this.executor.cancel();
  }

  async run(m: TalkAndDrawMessage, opts: AgentOptions = {}): Promise<void> {
    if (this.running) this.cancel();
    while (this.running) await new Promise((r) => setTimeout(r, 20));
    const status = this.setStatus;
    const apiKey = getApiKey();
    if (!apiKey) {
      console.warn('Talk & Draw: no API key; the message was logged but not sent.');
      this.emit({ kind: 'error', text: 'add an Anthropic key, then ask again' });
      this.emit({ kind: 'done', reason: 'no_key' });
      return;
    }
    this.running = true;
    this.canceled = false;
    this.executor.fastForward = false;
    this.executor.holdFastForward = true;
    const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true });
    const model = getModel();
    const system = getSystemPrompt();
    let notes: Note[] = [];
    try {
      notes = readNotes();
    } catch (err) {
      console.warn('Talk & Draw: could not read shared notes', err);
    }
    const maxTurns = getMaxTurns();
    let useFast = getFast();
    const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: 'user', content: buildUserContent(m, notes, this.history) }];
    let finalWords = '';
    // For the "did you build the model?" check when the agent finishes (see MODEL_CHECK).
    const startState = captureState();
    let checkedForModel = false;
    // A QUICK FIRST REPLY: the first turn runs at low effort, so the agent starts talking (and
    // drawing) within a few seconds instead of planning everything first; from the second turn on,
    // the chosen effort. Per-message effort: an effort-only system message right after a user turn
    // with new input sets the effort of the reply to it, without disturbing the prompt cache
    // (top-level effort stays the chosen one). Not on Haiku (no per-message effort).
    this.said = new SpeechMemory();
    this.executor.speechMemory = this.said;
    const effort = opts.effort ?? getEffort();
    const quickStart = getQuickStart() && !model.startsWith('claude-haiku') && effort !== 'low';
    if (quickStart) messages.push({ role: 'system', content: [], output_config: { effort: 'low' } } as unknown as Anthropic.Beta.BetaMessageParam);
    const scale = m.image.scale;
    setScale(scale);
    let reason: Extract<AgentEvent, { kind: 'done' }>['reason'] = 'end';
    /** Whether this run did anything (performed, changed something): then it ends with "Done!". */
    let acted = false;
    console.group('%cTalk & Draw agent', 'color:#ff6a00;font-weight:bold');
    console.log(`model ${model}, ${m.images.length} images, scale ${scale.toFixed(3)}, ${notes.length} shared notes, max ${maxTurns} turns`);
    this.emit({ kind: 'start', model, message: m, notes });
    try {
      for (let turn = 0; turn < maxTurns && !this.canceled; turn++) {
        status('Talk & Draw — thinking…');
        this.emit({ kind: 'request', turn });
        let response: Anthropic.Beta.BetaMessage;
        const tCall = performance.now();
        // Streamed, so the hands start on the first complete step while the model is still
        // writing the rest, and progress notes are spoken as soon as they're written. Tools
        // run one after another, in order, each as soon as its input is complete.
        let chain: Promise<unknown> = Promise.resolve();
        const toolRuns: Promise<Anthropic.Beta.BetaToolResultBlockParam>[] = [];
        const feeds: StepFeed[] = [];
        const closingTexts: string[] = [];
        // Text written alongside tool calls is narration, spoken IN ORDER with everything else: held
        // only until the turn shows it has tool calls (otherwise it's the closing words).
        let toolSeen = false;
        let pendingText: string[] = [];
        const sayText = (t: string) => {
          const fresh = speakableNote(t) ? this.said.fresh(t) : '';
          if (fresh) void this.executor.narrate(fresh).catch(() => {});
          else devLog(speakableNote(t) ? 'not spoken (repeats something said):' : 'not spoken (a working note):', t.slice(0, 160));
        };
        const flushText = () => {
          for (const t of pendingText) sayText(t);
          pendingText = [];
        };
        const fast = useFast && fastSupported(model);
        try {
          const haiku = model.startsWith('claude-haiku');
          const betas: string[] = [];
          // Haiku has no server-side refusal fallback; the others get the default chain.
          const fallback = haiku ? {} : { fallbacks: 'default' as const };
          if (!haiku) betas.push('server-side-fallback-2026-07-01');
          // The notes the model writes between tool calls ("let me open its halo") come
          // back as progress-update thinking blocks, EMPTY unless we ask for them. They
          // are what the user hears while the model works.
          const thinking = haiku ? {} : { thinking: { type: 'adaptive' as const, display: 'updates' as const } };
          if (!haiku) betas.push('thinking-display-updates-2026-08-18');
          if (quickStart) betas.push('mid-conversation-output-config-2026-07-01');
          const stream = client.beta.messages.stream({
            model,
            max_tokens: 32000,
            // Cache the conversation prefix (system, tools, every earlier turn with its
            // images): each turn then re-reads it at a tenth of the cost, faster.
            cache_control: { type: 'ephemeral' },
            system: systemBlocks(system),
            tools: TOOLS,
            messages,
            output_config: { effort },
            // Fast mode: the same model, up to ~2.5x faster output, at twice the price.
            ...(fast ? { speed: 'fast' as const } : {}),
            ...thinking,
            ...fallback,
            ...(betas.length ? { betas } : {}),
          });
          this.stream = stream;
          this.lastRequestAt = performance.now();
          interface BlockState {
            type: string;
            text: string;
            id?: string;
            name?: string;
            json: string;
            feed?: StepFeed;
            pushed: number;
            setNarration?: (n: string) => void;
          }
          const blocks = new Map<number, BlockState>();
          const pushSteps = (b: BlockState, steps: unknown, final: boolean) => {
            if (!b.feed || !Array.isArray(steps)) return;
            // Every step but the last is complete (the next one has begun); the last one is
            // complete once the block is.
            const complete = final ? steps.length : steps.length - 1;
            for (; b.pushed < complete; b.pushed++) {
              const st = steps[b.pushed];
              if (st && typeof st === 'object' && typeof (st as Step).type === 'string') b.feed.push(st as Step);
            }
          };
          for await (const ev of stream) {
            if (this.canceled) {
              stream.abort();
              break;
            }
            if (ev.type === 'content_block_start') {
              const cb = ev.content_block;
              const b: BlockState = { type: cb.type, text: '', json: '', pushed: 0 };
              if (cb.type === 'tool_use') {
                toolSeen = true;
                flushText();
                b.id = cb.id;
                b.name = cb.name;
                if (cb.name === 'perform') {
                  const feed = new StepFeed();
                  feeds.push(feed);
                  b.feed = feed;
                  const narration = new Promise<string>((r) => (b.setNarration = r));
                  const id = cb.id;
                  const run = chain.then(() => this.performTool(id, narration, feed, scale, status));
                  chain = run.catch(() => {});
                  toolRuns.push(run);
                }
              }
              blocks.set(ev.index, b);
            } else if (ev.type === 'content_block_delta') {
              const b = blocks.get(ev.index);
              if (!b) continue;
              if (ev.delta.type === 'thinking_delta') b.text += ev.delta.thinking;
              else if (ev.delta.type === 'text_delta') b.text += ev.delta.text;
              else if (ev.delta.type === 'input_json_delta') {
                b.json += ev.delta.partial_json;
                if (b.feed) {
                  const snap = partialParse(b.json) as { narration?: unknown; steps?: unknown } | undefined;
                  // The narration is complete once the steps have begun.
                  if (snap && snap.steps !== undefined) b.setNarration?.(typeof snap.narration === 'string' ? snap.narration : '');
                  pushSteps(b, snap?.steps, false);
                }
              }
            } else if (ev.type === 'content_block_stop') {
              const b = blocks.get(ev.index);
              if (!b) continue;
              if (b.type === 'thinking') {
                // Under display: "updates" a non-empty thinking block is a progress update:
                // say it now (it keeps playing while the model goes on).
                const t = b.text.trim();
                if (t && t !== INTERRUPTED_SENTINEL) {
                  console.log('%cprogress:', 'color:#ff6a00', t);
                  this.emit({ kind: 'text', text: t });
                  const fresh = speakableNote(t) ? this.said.fresh(t) : '';
                  if (fresh) void this.executor.narrate(fresh).catch(() => {});
                  else devLog(speakableNote(t) ? 'not spoken (repeats something said):' : 'not spoken (a working note):', t.slice(0, 160));
                }
              } else if (b.type === 'text') {
                const t = b.text.trim();
                if (t) {
                  console.log('%csays:', 'color:#ff6a00', t);
                  this.emit({ kind: 'text', text: t });
                  closingTexts.push(t);
                  if (toolSeen) sayText(t);
                  else pendingText.push(t);
                }
              } else if (b.type === 'tool_use' && b.id && b.name) {
                let input: Record<string, unknown> = {};
                let truncated = false;
                try {
                  input = b.json.trim() ? JSON.parse(b.json) : {};
                } catch {
                  // Cut off (max_tokens) or malformed: use what parses, minus the last step.
                  truncated = true;
                  input = (partialParse(b.json) as Record<string, unknown>) ?? {};
                  if (Array.isArray(input.steps)) input.steps = input.steps.slice(0, -1);
                }
                console.log(`%ctool ${b.name}:`, 'color:#ff6a00', input);
                this.emit({ kind: 'tool_use', name: b.name, input });
                if (b.feed) {
                  b.setNarration?.(typeof input.narration === 'string' ? input.narration : '');
                  pushSteps(b, input.steps, true);
                  if (truncated) console.warn('Talk & Draw: a perform was cut off; its last step was dropped');
                  b.feed.close();
                } else {
                  const tu = { type: 'tool_use', id: b.id, name: b.name, input } as Anthropic.Beta.BetaToolUseBlock;
                  const run = chain.then(() => this.runTool(tu, scale, status));
                  chain = run.catch(() => {});
                  toolRuns.push(run);
                }
              }
            }
          }
          if (this.canceled) {
            reason = 'canceled';
            return;
          }
          response = await stream.finalMessage();
        } catch (err) {
          for (const f of feeds) f.close();
          if (this.canceled) {
            reason = 'canceled';
            return;
          }
          if (fast && err instanceof Anthropic.RateLimitError && toolRuns.length === 0) {
            // Fast mode has its own rate limit: carry on at standard speed.
            console.warn('Talk & Draw: fast mode is rate limited; continuing at standard speed', err.message);
            useFast = false;
            turn--;
            continue;
          }
          let text: string;
          if (err instanceof Anthropic.AuthenticationError) {
            text = 'Anthropic rejected the API key';
            needSetup('Anthropic rejected the saved key — paste a new one.');
          } else if (err instanceof Anthropic.RateLimitError) {
            text = `Rate limited; try again shortly. ${err.message}`;
          } else if (err instanceof Anthropic.APIError) {
            text = `API error ${err.status}: ${err.message}`;
          } else {
            text = `Request failed: ${err instanceof Error ? err.message : String(err)}`;
          }
          console.error('Talk & Draw:', text, err);
          this.emit({ kind: 'error', text });
          this.executor.cancel();
          status('Talk & Draw — error (see console)');
          reason = 'error';
          await new Promise((r) => setTimeout(r, 2500));
          return;
        } finally {
          this.stream = null;
          // However the turn ended (cancel, error, refusal, cut off), no perform may keep waiting
          // for steps that will never come. (Closing an already closed feed is harmless.)
          for (const f of feeds) f.close();
        }
        const servedBy = response.model !== model ? response.model : undefined;
        const ms = performance.now() - tCall;
        const cachedTokens = response.usage.cache_read_input_tokens ?? 0;
        console.log(
          `turn ${turn + 1}: stop=${response.stop_reason}, in=${response.usage.input_tokens} (+${cachedTokens} cached) out=${response.usage.output_tokens}, ${(ms / 1000).toFixed(1)}s${fast ? ' (fast)' : ''}` +
            (servedBy ? ` (served by ${servedBy})` : ''),
        );
        this.emit({
          kind: 'response',
          turn,
          stopReason: response.stop_reason,
          inputTokens: response.usage.input_tokens,
          outputTokens: response.usage.output_tokens,
          cachedTokens,
          ms,
          servedBy,
        });
        if (response.stop_reason === 'refusal') {
          this.executor.cancel();
          await Promise.allSettled(toolRuns);
          console.warn('Talk & Draw: the model declined this request.', response.stop_details);
          this.emit({ kind: 'error', text: `The model declined this request (${response.stop_details?.category ?? 'no category'}).` });
          await this.sayText("Sorry, I can't help with that one.");
          reason = 'refusal';
          return;
        }
        messages.push({ role: 'assistant', content: response.content });
        const toolUses = response.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use');
        if (toolUses.length === 0 && !checkedForModel && drewWithoutModel(startState, captureState())) {
          // It's about to stop after drawing, with no model. Once per answer: remind it (the prompt
          // alone didn't stop it treating "draw X, then explain Y" as a drawing request).
          checkedForModel = true;
          devLog('model check: drew ink but built no model — asking the agent to build one');
          messages.push({ role: 'user', content: [{ type: 'text', text: MODEL_CHECK }] });
          continue;
        }
        if (toolUses.length === 0) {
          // The model is done: speak the gist of its closing words (whole sentences,
          // hard-capped), not the essay — the full text stays in the transcript and the
          // console. (Progress notes were already spoken as they came.)
          // (Minus whatever it already said along the way.)
          finalWords = closingTexts.join(' ').trim();
          const closing = this.said.fresh(finalWords);
          if (closing) {
            const spoken = closingSpeech(closing, acted);
            if (spoken.length < closing.length) console.log('%cclosing (spoken part):', 'color:#ff6a00', spoken);
            await this.sayText(spoken);
          }
          return;
        }
        flushText(); // (anything still held: it was narration after all)
        if (toolUses.some((tu) => toolActs(tu.name, tu.input))) acted = true;
        const results = await Promise.all(toolRuns);
        if (this.canceled) {
          reason = 'canceled';
          return;
        }
        if (quickStart && turn === 0) {
          // Back to the chosen effort from here. A change after a turn of only tool results would
          // wait for the user's next question, so this turn carries a line of text too.
          messages.push({ role: 'user', content: [...results, { type: 'text', text: '(Results of your first actions are above. Take the time to plan the rest carefully.)' }] });
          messages.push({ role: 'system', content: [], output_config: { effort } } as unknown as Anthropic.Beta.BetaMessageParam);
        } else {
          messages.push({ role: 'user', content: results });
        }
      }
      if (this.canceled) reason = 'canceled';
      else {
        reason = 'max_turns';
        console.warn(`Talk & Draw: stopped after ${maxTurns} turns (raise it in the drawer).`);
        this.emit({ kind: 'error', text: `Stopped after ${maxTurns} turns (raise the limit in the drawer).` });
      }
    } finally {
      // Remember this exchange, so a follow-up ("ok, do that") has context.
      {
        const words = (m.transcriptText ?? '').trim();
        const user = words
          ? `"${tail(words, 800)}"${m.strokes.length ? ` (and drew ${m.strokes.length} stroke(s))` : ''}`
          : m.strokes.length
            ? `(said nothing; drew ${m.strokes.length} stroke(s) in disappearing ink)`
            : '(said nothing)';
        const ended = reason === 'canceled' ? 'the user interrupted you here' : reason === 'error' ? 'this answer stopped on an error' : reason === 'max_turns' ? 'you ran out of turns here' : undefined;
        this.history.push({ user, heard: this.said.all().join(' '), final: finalWords, ended });
        if (this.history.length > Agent.HISTORY_LENGTH) this.history.splice(0, this.history.length - Agent.HISTORY_LENGTH);
      }
      this.running = false;
      this.executor.holdFastForward = false;
      this.executor.fastForward = false;
      status(null);
      console.groupEnd();
      this.emit({ kind: 'done', reason });
    }
  }

  /** Spoken after anything still queued (never cutting a narration short). */
  private async sayText(text: string): Promise<void> {
    await this.executor.narrate(text);
  }

  /** Runs a perform: its narration, then its steps (a list, or a feed still being streamed). */
  private async performTool(
    id: string,
    narrationText: string | Promise<string>,
    steps: Step[] | StepFeed,
    scale: number,
    status: (t: string | null) => void,
  ): Promise<Anthropic.Beta.BetaToolResultBlockParam> {
    try {
      status('Talk & Draw — performing…');
      // A narration field is spoken as the steps start (it takes the voice over
      // from any turn-level progress update still playing).
      const wanted = (await narrationText).trim();
      // One intro per perform: when its first step is a spoken line, that line introduces it (at
      // the right moment, with its gestures), so the narration field would only say it twice.
      const firstStep = steps instanceof StepFeed ? await steps.first(2500) : steps[0] ?? null;
      const opensWithSay = firstStep?.type === 'say';
      const narration = wanted && !opensWithSay ? this.said.fresh(wanted) : '';
      if (wanted && !narration) this.emit({ kind: 'text', text: `(not spoken — ${opensWithSay ? 'its first step says it' : 'it repeats what was just said'}) ${wanted}` });
      if (narration) {
        this.emit({ kind: 'text', text: narration });
        // The steps start WITH the sentence, not before it: wait until the voice
        // reaches it (whatever is queued ahead plays first; synthesis overlaps that).
        // Resolves either way if the sentence is skipped, canceled or fails.
        await new Promise<void>((start) => {
          this.executor.narrate(narration, { onStart: start }).then(start, start);
        });
      }
      const r = await this.executor.perform(steps, { scale });
      const summary = r.steps.map((s) => ({
        index: s.index,
        type: s.type,
        ok: s.ok,
        ...(s.error ? { error: s.error } : {}),
        ...(s.value != null && s.type !== 'screenshot' ? { value: s.value } : {}),
      }));
      setScale(scale);
      const text = `${r.canceled ? 'CANCELED by the user. ' : ''}Mode now: ${MetaToggle.active ? 'META' : 'INK'}.\nStep results:\n${JSON.stringify(summary, null, 1)}\n\nThe scene now:\n${describeScene()}\n\nScreenshot after the last step:`;
      const content: Anthropic.Beta.BetaToolResultBlockParam['content'] = [{ type: 'text', text }, imageBlock(r.screenshot.dataUrl)];
      for (const s of r.steps) {
        if (s.type === 'screenshot' && typeof s.value === 'string') {
          content.push({ type: 'text', text: `Screenshot from step ${s.index}:` }, imageBlock(s.value));
        }
      }
      this.emit({
        kind: 'tool_result',
        name: 'perform',
        text: text.replace(/\nScreenshot after the last step:$/, ''),
        images: [r.screenshot.dataUrl, ...r.steps.filter((s) => s.type === 'screenshot' && typeof s.value === 'string').map((s) => s.value as string)],
      });
      return { type: 'tool_result', tool_use_id: id, content };
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      this.emit({ kind: 'tool_result', name: 'perform', text, images: [], isError: true });
      return { type: 'tool_result', tool_use_id: id, content: text, is_error: true };
    }
  }

  private async runTool(
    tu: Anthropic.Beta.BetaToolUseBlock,
    scale: number,
    status: (t: string | null) => void,
  ): Promise<Anthropic.Beta.BetaToolResultBlockParam> {
    const input = (tu.input ?? {}) as Record<string, unknown>;
    try {
      switch (tu.name) {
        case 'perform': {
          const steps = Array.isArray(input.steps) ? (input.steps as Step[]) : [];
          const narration = typeof input.narration === 'string' ? input.narration : '';
          return await this.performTool(tu.id, narration, steps, scale, status);
        }
        case 'screenshot': {
          const shot = await this.executor.captureScreenshot(scale, 'screenshot');
          this.emit({ kind: 'tool_result', name: 'screenshot', text: '', images: [shot.dataUrl] });
          return { type: 'tool_result', tool_use_id: tu.id, content: [imageBlock(shot.dataUrl)] };
        }
        case 'remember': {
          const topic = String(input.topic ?? '').trim();
          const text = String(input.text ?? '').trim();
          if (!topic || !text) throw new Error('remember needs a topic and a text');
          // Notes are shared knowledge for every later run: no placeholders or scratch notes.
          if (text.length < 20 || /placeholder|^(x|test|todo|tbd)$/i.test(topic) || /^(x|test|todo|tbd)$/i.test(text)) {
            throw new Error('a note must be a real, reusable fact about Inkling (a sentence or two); nothing was saved');
          }
          const author = undefined;
          const count = rememberNote(topic, text, author);
          console.log('%cremember:', 'color:#ff6a00', topic, '—', text);
          this.emit({ kind: 'tool_result', name: 'remember', text: `${topic}: ${text}`, images: [] });
          return { type: 'tool_result', tool_use_id: tu.id, content: `saved (${count} notes now)` };
        }
        case 'forget': {
          const topic = String(input.topic ?? '').trim();
          const removed = forgetNote(topic);
          this.emit({ kind: 'tool_result', name: 'forget', text: removed ? `removed "${topic}"` : `no note "${topic}"`, images: [] });
          return { type: 'tool_result', tool_use_id: tu.id, content: removed ? 'removed' : 'no such note' };
        }
        case 'scene': {
          setScale(scale);
          const out = describeScene();
          this.emit({ kind: 'tool_result', name: 'scene', text: out, images: [] });
          return { type: 'tool_result', tool_use_id: tu.id, content: out };
        }
        case 'examples': {
          const out = examplesText(input.name ? String(input.name) : undefined);
          this.emit({ kind: 'tool_result', name: 'examples', text: out.slice(0, 2000), images: [] });
          return { type: 'tool_result', tool_use_id: tu.id, content: out };
        }
        case 'source': {
          status('Talk & Draw — reading code…');
          const op = String(input.op ?? 'ls');
          let out: string;
          if (op === 'read') {
            const start = Number(input.start ?? 1) || 1;
            const end = Number(input.end ?? start + 299) || start + 299;
            out = await source.lines(String(input.path ?? ''), start, end);
          } else if (op === 'grep') {
            out = (await source.grep(String(input.pattern ?? ''), 80)).join('\n') || '(no matches)';
          } else {
            out = source.ls(input.path ? String(input.path) : '').join('\n');
          }
          out = out.slice(0, 30000);
          this.emit({ kind: 'tool_result', name: 'source', text: out.slice(0, 2000), images: [] });
          return { type: 'tool_result', tool_use_id: tu.id, content: out };
        }
        default:
          this.emit({ kind: 'tool_result', name: tu.name, text: `unknown tool ${tu.name}`, images: [], isError: true });
          return { type: 'tool_result', tool_use_id: tu.id, content: `unknown tool ${tu.name}`, is_error: true };
      }
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      this.emit({ kind: 'tool_result', name: tu.name, text, images: [], isError: true });
      return { type: 'tool_result', tool_use_id: tu.id, content: text, is_error: true };
    }
  }
}
