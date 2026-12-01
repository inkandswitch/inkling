/**
 * Runs the AI's script: an ordered list of steps — touches (pencil and fingers, raw
 * down / move / up, injected into Inkling's input queue), disappearing-ink pen strokes,
 * speech with word-anchored sub-steps, bubbles, screenshot. Nothing else: the agent can
 * only do what a person at the iPad can do. The host paces
 * everything over real time (so Inkling's per-frame gesture code sees a drag as many
 * frames, and ink appears as a gesture) and returns one result per step plus a final
 * screenshot.
 *
 * All coordinates in a script are IMAGE pixels (what the model saw); `scale` maps them to
 * screen px. Hand-written scripts from the console use scale 1.
 */
import { AI_INK_COLOR, AI_INK_WIDTH, animatePath, naturalDurationMs, shapeToPaths, type PenShape, type PenStyle, type Pt } from './pen';
import { SyntheticTouches, isContactName, sleep, type ContactName } from './input';
import type { Stroke } from './ink';
import type { InkOverlay } from './overlay';
import { lastQueuedSpeech, parseAnchors, speak, stopAllSpeech, type SpeakOptions, type TtsClip } from './say';
import { deviceSilent, getBrowserVoiceName, getVoiceMode, synthesize } from './tts';
import { iosSynthesize } from './iosvoice';
import type { SpeechMemory } from './repeats';
import { devLog } from './devlog';
import { inWrapper } from '../lib/wrapper';
import { compositeSnapshot, imageScale, type Snapshot } from './snapshot';
import type { Screen } from './screen';
import { describeAt, setScale } from './inkling';
import { captureState, describeChanges, type SceneState } from './changes';
import { Variable } from '../app/Constraints';
import { Root } from '../app/Root';

export type Step =
  | { type: 'touch_down'; contact: ContactName; x?: number; y?: number }
  | { type: 'touch_move'; contact: ContactName; x: number; y: number; duration?: number }
  | { type: 'touch_path'; contact: ContactName; points: Pt[]; duration?: number }
  | { type: 'touch_up'; contact: ContactName }
  | { type: 'wait'; ms: number }
  | ({ type: 'pen'; duration?: number; style?: PenStyle; linger?: number } & PenShape)
  | { type: 'say'; text: string; anchors?: Record<string, Step[]>; bubble?: boolean; rate?: number; wait?: boolean }
  | { type: 'speech_bubble'; text: string; at?: Pt; id?: string; hold?: boolean; duration?: number }
  | { type: 'thought_bubble'; text: string; at?: Pt; id?: string; hold?: boolean; duration?: number }
  | { type: 'dismiss'; id: string }
  | { type: 'screenshot' };

export interface StepResult {
  index: number;
  type: Step['type'];
  ok: boolean;
  value?: unknown;
  error?: string;
  ms: number;
}

/**
 * Steps that arrive while the performance is already running: the agent streams the
 * model's answer and pushes each step as soon as it is complete, so the hands start on
 * the first stroke while the model is still writing the rest.
 */
export class StepFeed implements AsyncIterable<Step> {
  private items: Step[] = [];
  private closed = false;
  private wake: (() => void) | null = null;
  /** Called for each step as it's pushed (the executor prefetches its speech). */
  onStep: ((s: Step) => void) | null = null;

  push(step: Step): void {
    this.items.push(step);
    if (this.items.length === 1) this.firstWaiters.splice(0).forEach((w) => w(step));
    this.onStep?.(step);
    this.wake?.();
  }

  close(): void {
    this.closed = true;
    this.firstWaiters.splice(0).forEach((w) => w(this.items[0] ?? null));
    this.wake?.();
  }

  get count(): number {
    return this.items.length;
  }

  /** The first step, once it's here (null if the feed closes empty or `timeoutMs` passes). */
  first(timeoutMs: number): Promise<Step | null> {
    if (this.items.length) return Promise.resolve(this.items[0]);
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(this.items[0] ?? null), timeoutMs);
      this.firstWaiters.push((s) => {
        clearTimeout(timer);
        resolve(s);
      });
    });
  }
  private firstWaiters: ((s: Step | null) => void)[] = [];

  async *[Symbol.asyncIterator](): AsyncIterator<Step> {
    let i = 0;
    for (;;) {
      if (i < this.items.length) {
        yield this.items[i++];
        continue;
      }
      if (this.closed) return;
      await new Promise<void>((r) => (this.wake = r));
      this.wake = null;
    }
  }
}

export interface PerformResult {
  steps: StepResult[];
  canceled: boolean;
  screenshot: Snapshot;
}

export interface PerformOptions {
  /** image px → screen px divisor; defaults to the executor's current scale */
  scale?: number;
  penStyle?: PenStyle;
  speak?: SpeakOptions;
}

const CURSOR_HIDE_MS = 1500;
/** settle(): give up waiting for the scene to stop moving after this long. */
const SETTLE_MAX_MS = 400;
const SETTLE_POLL_MS = 30;

const nextFrame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));

/** A cheap fingerprint of the scene: what exists, and every variable's value. */
function fingerprint(): string {
  let s = `${Root.current?.children.size ?? 0}:`;
  for (const v of Variable.all) s += Math.round(v.value * 2) + ',';
  return s;
}

/**
 * Waits for Inkling to catch up with the touches we injected: they are consumed on the
 * next frame, and the constraint solver may take a few frames to settle (a mechanism
 * swinging into place). Without this the screenshot shows the state BEFORE the last
 * touch and the model concludes "nothing happened". Capped, so a running animation
 * can't stall us. Then the SVG is rasterized for the screenshot.
 */
export async function settle(screen: Screen, maxMs = SETTLE_MAX_MS): Promise<void> {
  await nextFrame();
  await nextFrame();
  const start = performance.now();
  let prev = fingerprint();
  while (performance.now() - start < maxMs) {
    await sleep(SETTLE_POLL_MS);
    const cur = fingerprint();
    if (cur === prev) break;
    prev = cur;
  }
  await screen.refresh();
}

/** For a down contact: what has changed since it went down (e.g. a scrub so far), or undefined. */
function progressNote(baseline: SceneState | undefined): string | undefined {
  if (!baseline) return undefined;
  // Mid-gesture, Inkling holds a scrubbed number (and what it drives) locked; that's not news.
  const changes = describeChanges(baseline, captureState())
    .split('; ')
    .filter((c) => c && !/locks are now|is now LOCKED|is now free/.test(c))
    .join('; ');
  return changes ? `so far: ${changes}` : undefined;
}

function contactOf(step: { contact?: unknown }): ContactName {
  if (!isContactName(step.contact)) throw new Error(`contact must be one of pencil, finger1..finger5 (got ${JSON.stringify(step.contact)})`);
  return step.contact;
}

export class Executor {
  /** image → canvas: canvas = image / scale. Set per session from its ImageScale. */
  scale = 1;
  /** Skip ahead: speech is cut (anchored steps still fire), pen strokes and waits
   *  complete at once, mouse moves take a couple of frames. Cleared when the
   *  performance ends unless `holdFastForward` is set (the agent holds it for a run). */
  fastForward = false;
  holdFastForward = false;
  /** The agent's pointing ink is hand-drawn by default: nothing a person draws is ruler-perfect. */
  penStyle: PenStyle = 'hand-drawn';
  /** Something the user should know (e.g. the voice fell back); wired to the transcript. */
  onNotice: ((text: string) => void) | null = null;
  speakOptions: SpeakOptions = {};
  /** Clips synthesized ahead for the running performance's say steps, by their text. */
  private prefetched = new Map<string, Promise<TtsClip | null>>();

  /** Speech options for right now: the voice mode is read per sentence. */
  private voiceOptions(extra: Partial<SpeakOptions> = {}): SpeakOptions {
    const mode = getVoiceMode();
    return {
      ...this.speakOptions,
      // The built-in voice the user picked (or the nicest one on the device): also what
      // speaks whenever ElevenLabs can't (no key, out of credits, network).
      voiceName: getBrowserVoiceName(),
      ...extra,
      mute: mode === 'mute',
      // ElevenLabs, or the built-in voice: on the iPad that's iOS's own (NativeVoice.swift), which
      // also speaks whenever ElevenLabs can't; in a browser, speechSynthesis (tts undefined).
      tts:
        mode === 'elevenlabs'
          ? (text, previous) => this.prefetched.get(text) ?? this.elevenOrIpad(text, previous)
          : mode === 'browser' && inWrapper()
            ? (text) => this.prefetched.get(text) ?? iosSynthesize(text)
            : undefined,
    };
  }

  /**
   * Synthesizes every `say` in a script as the performance starts, in script order,
   * so no step waits on the network: by the time a say is reached its clip is
   * (usually) here and it starts the moment the voice is free.
   */
  /** ElevenLabs; on the iPad, its own voice when ElevenLabs can't (network, credits, no key). */
  private async elevenOrIpad(text: string, previous?: string): Promise<TtsClip | null> {
    const clip = await synthesize(text, (t) => this.onNotice?.(t), previous);
    return clip ?? (inWrapper() ? iosSynthesize(text) : null);
  }

  private prefetchSpeech(script: readonly Step[]): void {
    const mode = getVoiceMode();
    if (mode !== 'elevenlabs' && !(mode === 'browser' && inWrapper())) return;
    const texts: string[] = [];
    const walk = (steps: readonly Step[]) => {
      for (const st of steps) {
        if (st.type !== 'say') continue;
        texts.push(parseAnchors(st.text).text);
        for (const sub of Object.values(st.anchors ?? {})) walk(sub);
      }
    };
    walk(script);
    let previous = lastQueuedSpeech();
    for (const text of texts) {
      if (!text.trim()) continue;
      if (!this.prefetched.has(text)) {
        this.prefetched.set(text, (mode === 'elevenlabs' ? this.elevenOrIpad(text, previous) : iosSynthesize(text)).catch(() => null));
      }
      previous = text;
    }
  }

  /** With a voice on, speech is heard, not read: bubbles for it only when muted. */
  private speechBubbles(): boolean {
    // Muted, or the iPad's volume is all the way down (the audio still plays, silently, so the
    // bubbles keep the voice's timing).
    return getVoiceMode() === 'mute' || deviceSilent();
  }
  readonly input: SyntheticTouches;
  private canceled = false;
  private running = 0;
  /** What the agent has said in this answer (set by the agent; see repeats.ts). */
  speechMemory: SpeechMemory | null = null;
  /** The streamed perform's feed, while it runs (cancel closes it). */
  private feed: StepFeed | null = null;
  private bubbleSeq = 0;
  /** The scene when the current gesture began (first contact down), for its change report. */
  private gestureBaseline: SceneState | null = null;
  /** The scene when each contact went down, for per-stroke reports (e.g. each scrub while a pseudo finger rests). */
  private contactBaseline = new Map<string, SceneState>();
  private strokeSeq = -1;
  private cursorTimer: number | null = null;

  constructor(
    private readonly screen: Screen,
    private readonly overlay: InkOverlay,
  ) {
    this.input = new SyntheticTouches((contacts) => overlay.setAiContacts(contacts));
  }

  private progress(c: ContactName): string | undefined {
    return this.input.get(c).down ? progressNote(this.contactBaseline.get(c)) : undefined;
  }

  isRunning(): boolean {
    return this.running > 0;
  }

  /** Stops the current performance: speech, animations, and any held mouse button. */
  cancel(): void {
    stopAllSpeech();
    // A streamed perform waits on its feed for more steps: end it, or it waits forever.
    this.feed?.close();
    if (!this.running) return;
    this.canceled = true;
    this.input.releaseAll();
  }

  /**
   * Lifts every synthetic finger and the pencil. A contact left down looks like a resting
   * pseudo finger to Inkling (disappearing ink stops working, taps turn into pseudo gestures):
   * called before every new question, so one can never outlive the performance that made it.
   */
  liftAll(): void {
    this.input.releaseAll();
  }

  async perform(script: Step[] | StepFeed, opts: PerformOptions = {}): Promise<PerformResult> {
    const scale = opts.scale ?? this.scale;
    setScale(scale);
    const style = opts.penStyle ?? this.penStyle;
    const speakOpts = { ...this.speakOptions, ...(opts.speak ?? {}) };
    if (this.running) this.cancel();
    while (this.running) await sleep(20);
    this.canceled = false;
    this.running++;
    if (this.cursorTimer != null) clearTimeout(this.cursorTimer);
    const results: StepResult[] = [];
    if (script instanceof StepFeed) {
      this.feed = script;
      script.onStep = (st) => this.prefetchSpeech([st]);
    } else this.prefetchSpeech(script);
    try {
      await this.runSteps(script, { scale, style, speakOpts, hintMs: 0 }, results);
    } finally {
      if (this.feed === script) this.feed = null;
      this.prefetched.clear();
      this.running--;
      if (!this.holdFastForward) this.fastForward = false;
      this.input.releaseAll();
      this.cursorTimer = window.setTimeout(() => this.input.forgetLifted(), CURSOR_HIDE_MS);
    }
    return { steps: results, canceled: this.canceled, screenshot: await this.captureScreenshot(scale, 'after perform') };
  }

  /**
   * Speaks `text` (with a bubble) WITHOUT taking the perform lock, so it can run
   * alongside a performance — the model's "let me open the halo" plays
   * while its hands work. Queued behind whatever is already speaking, never a
   * takeover. `onStart` fires when this sentence is actually heard (the agent starts
   * a perform's steps on it, so the first gesture and its sentence begin together).
   * Honors cancel and fast-forward.
   */
  async narrate(text: string, opts: { onStart?: () => void } = {}): Promise<void> {
    devLog('🗣 note/narration:', text);
    const parsed = parseAnchors(text);
    if (!parsed.text.trim()) return;
    const id = `narr${++this.bubbleSeq}`;
    let shown = false;
    try {
      // The bubble (muted only) appears when this sentence actually starts.
      await speak(
        parsed,
        {
          onStart: () => {
            opts.onStart?.();
            if (this.speechBubbles()) {
              shown = true;
              this.overlay.showBubble({ id, kind: 'speech', text: parsed.text, at: null });
            }
          },
        },
        this.voiceOptions({ takeover: false }),
        () => this.canceled,
        () => this.fastForward,
      );
    } finally {
      if (shown) window.setTimeout(() => this.overlay.hideBubble(id), 2000);
    }
  }

  /** A screenshot for the model: waits for the UI to settle first (see settle). */
  async captureScreenshot(scale: number, label: string): Promise<Snapshot> {
    await settle(this.screen);
    return this.takeScreenshot(scale, label);
  }

  /** The canvas plus whatever ink is visible, at the given image scale — right now. */
  takeScreenshot(scale: number, label: string): Snapshot {
    const img = imageScale(this.screen.width, this.screen.height);
    img.scale = scale;
    img.width = Math.max(1, Math.round(this.screen.width * scale));
    img.height = Math.max(1, Math.round(this.screen.height * scale));
    // The SVG raster has no overlay ink: draw what's visible on top.
    return compositeSnapshot(this.screen, [], img, label, performance.now(), this.overlay.visibleStrokes());
  }

  private async runSteps(
    steps: readonly Step[] | AsyncIterable<Step>,
    ctx: { scale: number; style: PenStyle; speakOpts: SpeakOptions; hintMs: number },
    results: StepResult[],
  ): Promise<void> {
    for await (const step of steps) {
      if (this.canceled) return;
      const index = results.length;
      const r: StepResult = { index, type: step.type, ok: true, ms: 0 };
      results.push(r);
      const t = performance.now();
      try {
        r.value = await this.runStep(step, ctx, results);
      } catch (err) {
        r.ok = false;
        r.error = err instanceof Error ? err.message : String(err);
      }
      r.ms = performance.now() - t;
    }
  }

  private async runStep(
    step: Step,
    ctx: { scale: number; style: PenStyle; speakOpts: SpeakOptions; hintMs: number },
    results: StepResult[],
  ): Promise<unknown> {
    const s = ctx.scale;
    const cv = (v: number) => v / s;
    const cp = (p: Pt): Pt => ({ x: p.x / s, y: p.y / s });
    const isCanceled = () => this.canceled;
    const isFast = () => this.fastForward;
    switch (step.type) {
      case 'touch_down': {
        const c = contactOf(step);
        if (step.x != null && step.y != null) {
          const target = { x: cv(step.x), y: cv(step.y) };
          if (c !== 'pencil' && describeAt(target).startsWith('empty space')) {
            // A finger resting on empty space (a pseudo finger) just appears there, the way a
            // person's resting finger does — no cursor travelling across the screen to it.
            this.input.place(c, target.x, target.y);
          } else {
            // Glide there first (lifted), so the user sees where the hand goes.
            await this.input.move(c, target.x, target.y, undefined, isCanceled, isFast);
          }
        }
        const at = this.input.get(c);
        const what = describeAt(at);
        const now = captureState();
        if (!this.input.list.some((x) => x.down)) this.gestureBaseline = now;
        this.contactBaseline.set(c, now);
        await this.input.down(c);
        return [`on ${what}`, this.input.takeNotes()].filter(Boolean).join('; ');
      }
      case 'touch_move': {
        const c = contactOf(step);
        await this.input.move(c, cv(step.x), cv(step.y), step.duration, isCanceled, isFast);
        return [this.input.takeNotes(), this.progress(c)].filter(Boolean).join('; ') || undefined;
      }
      case 'touch_path': {
        // A pencil stroke or finger drag through the points when the contact is down (hand-
        // drawn: bowed, wobbly, speeding up and slowing down); just a hand moving when it's up.
        const pts = (step.points ?? []).map(cp);
        if (pts.length === 0) return undefined;
        const c = contactOf(step);
        const wasUp = !this.input.get(c).down;
        await this.input.path(c, pts, step.duration, isCanceled, isFast);
        const lifted = wasUp ? `${c} was NOT touching the screen, so this only moved the hand — nothing was drawn or dragged (touch_down first)` : undefined;
        return [lifted, this.input.takeNotes(), this.progress(c)].filter(Boolean).join('; ') || undefined;
      }
      case 'touch_up': {
        const c = contactOf(step);
        const what = describeAt(this.input.get(c));
        await this.input.up(c);
        const notes = [this.input.takeNotes(), `lifted over ${what}`];
        const own = this.contactBaseline.get(c);
        this.contactBaseline.delete(c);
        await sleep(60); // let the solver settle a little
        if (this.gestureBaseline && !this.input.list.some((x) => x.down)) {
          // The gesture is over (no contact down any more): what did it change, all told?
          const changes = describeChanges(this.gestureBaseline, captureState());
          this.gestureBaseline = null;
          notes.push(changes ? `CHANGED: ${changes}` : 'CHANGED: nothing — the scene is exactly as before this gesture');
        } else if (own) {
          // Other contacts are still down (e.g. a resting pseudo finger): what did THIS touch do?
          const changes = describeChanges(own, captureState());
          notes.push(changes ? `this touch CHANGED: ${changes}` : 'this touch changed nothing');
        }
        return notes.filter(Boolean).join('; ');
      }
      case 'wait': {
        // In chunks, so fast-forward and cancel cut a long wait short.
        const until = performance.now() + step.ms;
        while (performance.now() < until && !this.canceled && !this.fastForward) {
          await sleep(Math.min(50, until - performance.now()));
        }
        return undefined;
      }
      case 'pen':
        return this.pen(step, ctx);
      case 'say':
        return this.say(step, ctx, results);
      case 'speech_bubble':
      case 'thought_bubble': {
        const id = step.id ?? `b${++this.bubbleSeq}`;
        this.overlay.showBubble({
          id,
          kind: step.type === 'speech_bubble' ? 'speech' : 'thought',
          text: step.text,
          at: step.at ? cp(step.at) : null,
        });
        if (!step.hold) {
          const ms = step.duration ?? Math.max(1500, step.text.length * 60) + 2000;
          window.setTimeout(() => this.overlay.hideBubble(id), ms);
        }
        return id;
      }
      case 'dismiss':
        this.overlay.hideBubble(step.id);
        return undefined;
      case 'screenshot':
        return (await this.captureScreenshot(s, 'screenshot')).dataUrl;
    }
  }

  private async pen(
    step: Extract<Step, { type: 'pen' }>,
    ctx: { scale: number; style: PenStyle; hintMs: number },
  ): Promise<void> {
    const s = ctx.scale;
    const cp = (p: Pt): Pt => ({ x: p.x / s, y: p.y / s });
    let shape: PenShape;
    switch (step.shape) {
      case 'polyline':
        shape = { shape: 'polyline', points: step.points.map(cp) };
        break;
      case 'circle':
        shape = { shape: 'circle', center: cp(step.center), r: step.r / s };
        break;
      case 'arrow':
        shape = { shape: 'arrow', from: cp(step.from), to: cp(step.to) };
        break;
      case 'box':
        shape = { shape: 'box', x0: step.x0 / s, y0: step.y0 / s, x1: step.x1 / s, y1: step.y1 / s };
        break;
      case 'underline':
        shape = { shape: 'underline', from: cp(step.from), to: cp(step.to) };
        break;
    }
    const paths = shapeToPaths(shape, step.style ?? ctx.style);
    // No duration: the natural pace, stretched to the spoken span when anchored.
    const total = step.duration ?? Math.max(naturalDurationMs(paths), ctx.hintMs);
    const per = total / paths.length;
    for (const path of paths) {
      if (this.canceled) return;
      const stroke: Stroke = { id: this.strokeSeq--, points: [], t0: performance.now(), t1: null };
      this.overlay.beginStroke(stroke, { color: AI_INK_COLOR, width: AI_INK_WIDTH, linger: step.linger });
      await animatePath(
        path,
        per,
        (pts) => {
          for (const p of pts) stroke.points.push({ x: p.x, y: p.y, t: performance.now() });
          this.overlay.strokeChanged();
        },
        () => this.canceled,
        () => this.fastForward,
      );
      stroke.t1 = performance.now();
      this.overlay.endStroke(stroke);
    }
  }

  private async say(
    step: Extract<Step, { type: 'say' }>,
    ctx: { scale: number; style: PenStyle; speakOpts: SpeakOptions; hintMs: number },
    results: StepResult[],
  ): Promise<unknown> {
    const parsed = parseAnchors(step.text);
    // Don't say it twice: a plain sentence that repeats what was already said is skipped (one
    // with word-anchored actions always plays — its actions need its timing).
    const hasAnchors = parsed.spans.some((sp) => step.anchors?.[sp.id]?.length);
    if (this.speechMemory && !hasAnchors) {
      if (this.speechMemory.repeats(parsed.text)) return `(not spoken: it repeats what was already said) ${parsed.text}`;
    }
    this.speechMemory?.add(parsed.text);
    devLog('🗣 say step:', parsed.text);
    const bubbleId = `say${++this.bubbleSeq}`;
    let shown = false;
    // One mouse, one pen: anchored groups run one after another in speech order, so a
    // drag still under way when the next span arrives is finished before that span's
    // steps start (they slip later rather than fighting over the pointer).
    let chain: Promise<void> = Promise.resolve();
    const cps = ctx.speakOpts.estimatedCharsPerSec ?? 15;
    let heard!: () => void;
    const started = new Promise<void>((r) => (heard = r));
    const spoken = speak(
      parsed,
      {
        onStart: () => {
          heard();
          if (this.speechBubbles()) {
            shown = true;
            this.overlay.showBubble({ id: bubbleId, kind: 'speech', text: parsed.text, at: null });
          }
        },
        onSpanStart: (span, expectedMs) => {
          const steps = step.anchors?.[span.id];
          if (!steps) return;
          const hintMs = expectedMs ?? ((span.end - span.start) / cps) * 1000;
          chain = chain.then(() => this.runSteps(steps, { ...ctx, hintMs }, results));
        },
      },
      // Queued, not a takeover: it follows the narration instead of cutting it off.
      // Its anchors line up regardless, since they fire from its own word times.
      this.voiceOptions({ ...ctx.speakOpts, rate: step.rate ?? ctx.speakOpts.rate }),
      () => this.canceled,
      () => this.fastForward,
    ).finally(() => heard()); // (resolves `started` even if the sentence never plays)
    const hideBubble = () => {
      if (shown) window.setTimeout(() => this.overlay.hideBubble(bubbleId), 2000);
    };
    const anchored = parsed.spans.some((sp) => step.anchors?.[sp.id]?.length);
    if (anchored || step.wait) {
      // Its own actions happen during it (anchored to its words); the steps after it wait for
      // them — one pencil, one set of fingers — or, with wait, for the sentence to end.
      await spoken;
      await chain;
      hideBubble();
      return parsed.text;
    }
    // Talk WHILE doing: the next steps start as soon as this sentence starts being heard, and
    // run while it plays (the next say queues behind it, so speech stays in order).
    await started;
    void spoken.then(hideBubble);
    return parsed.text;
  }
}
