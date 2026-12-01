/**
 * A Talk & Draw session in Inkling: start talking (voice bulb, pencil squeeze, ctrl-space)
 * → listen, while the user draws disappearing ink and/or uses Inkling → send (release
 * the bulb after holding it, or tap it again) → transcript → the agent.
 *
 * Input goes through the Events hook (the same in the iPad wrapper and a browser):
 * - touches on the voice bulb / skip control are Talk & Draw's;
 * - a PENCIL drawn while exactly ONE finger rests in empty space (a "1-pseudo draw", in
 *   Inkling's gesture language) is DISAPPEARING INK — any time, in a session or not;
 * - everything else goes to Inkling as usual, so the user can show what they mean by
 *   doing it (drag a handle, pseudo gestures…). During a session those gestures are
 *   recorded for the agent's timeline, each with a snapshot of its result.
 * The agent's own touches are injected past the hook, so they always reach Inkling.
 */
import { isEndHotkey, isStartHotkey } from './hotkey';
import type { InkPoint, Stroke } from './ink';
import { dumpToConsole, summarizeStroke, type TalkAndDrawMessage } from './message';
import { formatTimeline } from './message';
import { Agent, FAST_MODELS, getFast, setFast, EFFORTS, MODELS, MODEL_INFO, clearApiKey, getEffort, getMaxTurns, getModel, getSystemPrompt, hasApiKey, setEffort, setMaxTurns, setModel, setSystemPrompt, type Effort } from './agent';
import { forgetNote, readNotes, type Note } from './notes';
import { Executor, type PerformOptions, type PerformResult, type Step } from './executor';
import { InkOverlay } from './overlay';
import { compositeSnapshot, imageScale, type ImageScale, type Snapshot } from './snapshot';
import { listen, type Heard, type Listening } from './listen';
import { devLog } from './devlog';
import { loadWhisper, whisperReady, whisperTooSlow } from './transcribe';
import { ELEVEN_MODELS, VOICE_MODES, clearElevenKey, elevenEnabled, elevenStatus, elevenStatusDetail, getVoiceMode, hasElevenKey, setVoiceMode, getElevenModel, getVoiceName, getVoiceSettings, setElevenEnabled, setElevenModel, setVoiceName, setVoiceSettings } from './tts';
import { AssistUI } from './ui';
import { TalkBulb } from './bulb';
import { SetupCard } from './setup';
import { DEFAULT_SYSTEM_PROMPT } from './prompt';
import { onKeysChanged, onSetupNeeded } from './keys';
import type { Screen } from './screen';
import { describeScene, setScale } from './inkling';
import { send } from '../lib/wrapper';
import Events, { type Event } from '../app/NativeEvents';
import { describeTouch, realPseudoCount } from '../app/Input';
import type { UserAction } from './message';

interface Session {
  t0: number;
  startedAt: Date;
  image: ImageScale;
  /** Disappearing-ink strokes drawn during the session. */
  strokes: Stroke[];
  nextId: number;
  /** The user's own Inkling gestures during the session. */
  actions: UserAction[];
  /** Tapped on (stays on until the next tap) rather than held. */
  latched: boolean;
  /** iOS took the finger that was holding the bulb: send as soon as the user pauses. */
  sendOnPause?: boolean;
  /** When the live transcript last changed (performance.now()). */
  lastWordsAt?: number;
  /** Whether any words have been heard yet. */
  heardWords?: boolean;
  snapshots: Snapshot[];
  /** Snapshots are async (the SVG is rasterized); they run one after another. */
  snapshotChain: Promise<void>;
  listening: Listening;
  scene: string;
  ending: boolean;
}

const STATUS_LISTENING = 'listening…';

export interface AssistHandle {
  dispose(): void;
  start(): void;
  end(): Promise<void>;
  /** start() (latched on) or end(), whichever applies. */
  toggle(): void;
  /** Push-to-talk: press starts; release after a hold sends; a quick tap latches on. */
  talkPress(): void;
  talkRelease(heldMs: number): void;
  /** The wrapper says iOS cancelled this touch (its "ended" follows). */
  touchCancelled(id: number): void;
  isActive(): boolean;
  /** Run an AI script. Coordinates are image px at `opts.scale` (default: the last
   *  session's scale, or 1 — i.e. screen px — before any session). */
  perform(script: Step[], opts?: PerformOptions): Promise<PerformResult>;
  cancel(): void;
  readonly executor: Executor;
  readonly agent: Agent;
  /** When false, a session only logs its message. */
  agentEnabled: boolean;
  /** Re-send the last session's message to the model. */
  ask(): Promise<void>;
  /** Send a typed request (no drawing), as if spoken — handy from the console. */
  say(text: string): Promise<void>;
  clearApiKey(): void;
  setModel(model: string | null): void;
  getModel(): string;
  setSystemPrompt(prompt: string | null): void;
  getSystemPrompt(): string;
  drawer(open?: boolean): void;
  notes(): Note[];
  readonly ui: AssistUI;
  /** The last session's message (what the model got first). */
  readonly lastMessage: TalkAndDrawMessage | null;
}

export function startAssist(screen: Screen, root: HTMLElement): AssistHandle {
  const overlay = new InkOverlay(screen, root);
  const executor = new Executor(screen, overlay);
  let session: Session | null = null;
  let lastMessage: TalkAndDrawMessage | null = null;
  const ui = new AssistUI(root, {
    models: MODELS,
    getModel,
    setModel,
    getSystemPrompt,
    setSystemPrompt,
    hasApiKey,
    askApiKey: () => setup.open(),
    clearApiKey,
    resend: () => void handle.ask().catch((e) => console.warn('Talk & Draw:', e.message)),
    cancel: () => handle.cancel(),
    fastForward: () => {
      executor.fastForward = true;
    },
    getMaxTurns,
    setMaxTurns,
    efforts: EFFORTS,
    getEffort,
    setEffort: (e) => setEffort(e as Effort | null),
    getNotes: readNotes,
    forgetNote: (topic) => void forgetNote(topic),
    voice: {
      enabled: elevenEnabled,
      setEnabled: setElevenEnabled,
      modes: VOICE_MODES,
      hasKey: hasElevenKey,
      ensureKey: () => setup.open('Paste an ElevenLabs key for a natural voice.'),
      getMode: getVoiceMode,
      setMode: (m) => setVoiceMode(m as 'elevenlabs' | 'browser' | 'mute'),
      status: elevenStatus,
      statusDetail: elevenStatusDetail,
      getVoiceName,
      setVoiceName,
      models: ELEVEN_MODELS,
      getModel: getElevenModel,
      setModel: setElevenModel,
      getSettings: getVoiceSettings,
      setSettings: setVoiceSettings,
      askKey: () => setup.open(),
      clearKey: clearElevenKey,
    },
  });
  // Inkling-native chrome: the voice bulb (+ skip control) and the status line. The HTML
  // badge stays hidden; a pencil tap on the bulb opens the setup card (keys, instructions),
  // which leads to the drawer (transcript, model, voice tuning).
  ui.setIdleHidden(true);
  const bulb = new TalkBulb({
    press: () => talkPress(),
    release: (ms) => talkRelease(ms),
    lostHold: () => {
      // iOS cancelled the touch holding the bulb (a system gesture took it) while the user was
      // talking: they never meant to latch. Keep listening and send when they pause.
      const s = session;
      if (!s || s.ending) return;
      s.sendOnPause = true;
      s.lastWordsAt = performance.now();
      devLog('bulb hold lost to iOS: sending at the next pause');
      const tick = window.setInterval(() => {
        if (session !== s || s.ending) return window.clearInterval(tick);
        const quietMs = performance.now() - (s.lastWordsAt ?? 0);
        // A pause after some words (1.5 s), or nothing at all for a while (6 s).
        if ((s.heardWords && quietMs > 1500) || quietMs > 6000) {
          window.clearInterval(tick);
          devLog('sending after a pause (the hold was lost)');
          void end();
        }
      }, 200);
    },
    pencilTap: () => (setup.isOpen() ? setup.close() : setup.open()),
    more: () => (setup.isOpen() ? setup.close() : setup.open()),
    skip: () => {
      executor.fastForward = true;
    },
  });
  // Whisper loads in the background as soon as Inkling opens (index.ts). The very first time it
  // downloads (~80 MB, kept on the device after that): show how far along it is, so nobody
  // wonders why their first question is slow.
  let showedModelProgress = false;
  if (!whisperTooSlow()) loadWhisper((p) => {
    if (session) return; // (the status line is busy)
    showedModelProgress = true;
    bulb.setStatus(p, { hideAfterMs: 4000 });
  }).then(
    () => {
      if (showedModelProgress && !session && whisperReady()) bulb.setStatus('speech model ready', { hideAfterMs: 2500 });
    },
    () => {},
  );
  ui.onDrawer((open, width) => {
    bulb.setRightInset(open ? width : 0);
    updateTextInput();
  });
  // The keys live in a setup card (keys.ts / setup.ts), never in prompt() dialogs.
  // Text selection and the Paste menu are off in the wrapper (pencil strokes would trigger them);
  // they're turned on while the setup card or the drawer is open, so keys and prompts can be edited.
  const updateTextInput = () => send('tad', { op: 'textInput', on: setup.isOpen() || ui.isDrawerOpen() });
  const setup = new SetupCard(root, {
    layout: () => {
      ui.reportRects();
      updateTextInput();
    },
    models: MODELS,
    modelInfo: MODEL_INFO,
    getModel,
    setModel: (m) => setModel(m),
    efforts: EFFORTS,
    getEffort,
    setEffort: (e) => setEffort(e as Effort),
    fastModels: FAST_MODELS,
    getFast,
    setFast,
    getPrompt: getSystemPrompt,
    setPrompt: setSystemPrompt,
    defaultPrompt: DEFAULT_SYSTEM_PROMPT,
    openDrawer: () => ui.toggleDrawer(true),
  });
  onSetupNeeded((reason) => setup.open(reason));
  onKeysChanged(() => ui.refresh());
  ui.onStatus((state, text) => {
    bulb.setState(state === 'idle' ? 'idle' : state === 'listening' ? 'listening' : state === 'error' ? 'error' : 'working');
    if (state === 'listening') return; // the session shows what it hears
    const t = text?.replace(/^Talk & Draw\s*[—-]\s*/, '') ?? null;
    bulb.setStatus(state === 'idle' ? null : t);
  });
  executor.onNotice = (text) => {
    ui.logEvent({ kind: 'error', text });
    bulb.setStatus(text, { hideAfterMs: 7000 }); // e.g. "ElevenLabs is out of credits — …"
  };
  const agent = new Agent(executor, (t) => ui.setStatus(t, t ? 'working' : 'idle'));
  agent.addListener((e) => {
    ui.logEvent(e);
    if (e.kind === 'error') bulb.setStatus(e.text, { hideAfterMs: 6000 });
  });

  const now = () => performance.now();
  const rel = () => (session ? now() - session.t0 : 0);

  /** Queues a snapshot of the current screen (+ the session's ink) under `label`. */
  function snapshot(label: string): Promise<void> {
    const s = session;
    if (!s) return Promise.resolve();
    const t = rel();
    s.snapshotChain = s.snapshotChain.then(async () => {
      await screen.refresh();
      s.snapshots.push(compositeSnapshot(screen, s.strokes.filter((x) => x.t1 != null), s.image, label, t));
    });
    return s.snapshotChain;
  }

  // ---- input (the Events hook) ------------------------------------------------

  /** Disappearing-ink strokes being drawn, by touch id. */
  const inkTouches = new Map<number, Stroke>();
  /** Ids for ink drawn outside a session (never shown to the model). */
  let looseInkId = -1;
  /** The user's Inkling touches in progress during a session. */
  const userTouches = new Map<number, { type: 'pencil' | 'finger'; t0: number; from: { x: number; y: number }; to: { x: number; y: number } }>();

  function onInput(e: Event): boolean {
    // The voice bulb takes touches that start on it (real ones only: the agent's touches
    // never come through this hook).
    if (bulb.owns(e.id) || (e.state === 'began' && bulb.hits(e.position))) {
      bulb.touch(e.id, e.type, e.state, e.position);
      return true;
    }
    // A new pencil touch while an old ink stroke for it is open: that stroke's end was lost.
    if (e.state === 'began' && inkTouches.has(e.id)) endInk(e.id);
    // Disappearing ink: a pencil with exactly one pseudo finger down.
    const ink = inkTouches.get(e.id);
    if (ink) {
      ink.points.push({ x: e.position.x, y: e.position.y, t: rel() });
      if (e.state === 'ended') endInk(e.id);
      else overlay.strokeChanged();
      return true;
    }
    if (e.state === 'began' && e.type === 'pencil' && realPseudoCount(Events.current) === 1) {
      beginInk(e);
      return true;
    }
    // Everything else is Inkling's; during a session we note what the user did.
    if (session && !session.ending) observe(e);
    return false;
  }

  function beginInk(e: Event): void {
    const s = session && !session.ending ? session : null;
    const p: InkPoint = { x: e.position.x, y: e.position.y, t: rel() };
    const stroke: Stroke = { id: s ? s.nextId++ : looseInkId--, points: [p], t0: p.t, t1: null };
    if (s) s.strokes.push(stroke);
    inkTouches.set(e.id, stroke);
    overlay.beginStroke(stroke);
  }

  function endInk(touchId: number): void {
    const stroke = inkTouches.get(touchId);
    if (!stroke) return;
    inkTouches.delete(touchId);
    stroke.t1 = rel();
    overlay.endStroke(stroke);
    if (session?.strokes.includes(stroke)) void snapshot(`after stroke ${stroke.id}`);
  }

  /** Records the user's own Inkling gestures during a session, for the timeline. */
  function observe(e: Event): void {
    const s = session!;
    if (e.state === 'began') {
      userTouches.set(e.id, { type: e.type, t0: rel(), from: { ...e.position }, to: { ...e.position } });
      return;
    }
    const t = userTouches.get(e.id);
    if (!t) return;
    t.to = { ...e.position };
    if (e.state !== 'ended') return;
    userTouches.delete(e.id);
    // Still registered: Inkling processes this 'ended' on its next frame.
    const gesture = describeTouch(e.id);
    const id = s.actions.length + 1;
    s.actions.push({ id, type: t.type, t0: t.t0 / 1000, t1: rel() / 1000, from: t.from, to: t.to, gesture });
    // Let Inkling apply the gesture (and the solver settle a little) before the snapshot.
    window.setTimeout(() => void snapshot(`after action ${id}`), 120);
  }

  // ---- keyboard (desktop) ---------------------------------------------------------

  function onKeyDown(e: KeyboardEvent): void {
    if (!e.isTrusted) return;
    // Esc while the agent is working (and no session is open) stops it.
    if (!session && isEndHotkey(e) && (agent.isRunning() || executor.isRunning())) {
      e.preventDefault();
      e.stopImmediatePropagation();
      handle.cancel();
      return;
    }
    if (!session) {
      if (isStartHotkey(e)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        start();
      }
      return;
    }
    // During a session Inkling keeps its keys (space = pencil, 1–4 = pseudo fingers, Tab =
    // meta), so the user can use it — and hold 1 + space to draw disappearing ink.
    if (isEndHotkey(e) || isStartHotkey(e)) {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!session.ending) void end();
    }
  }

  function swallowWhileActive(_e: KeyboardEvent): void {}

  // ---- lifecycle ----------------------------------------------------------------

  function start(): void {
    if (session) return;
    if (!hasApiKey()) {
      setup.open('Paste your Anthropic API key to start talking with the agent.');
      return;
    }
    agent.cancel();
    executor.cancel();
    executor.liftAll();
    const t0 = now();
    const s: Session = {
      t0,
      startedAt: new Date(),
      image: imageScale(screen.width, screen.height),
      strokes: [],
      nextId: 1,
      actions: [],
      latched: true,
      snapshots: [],
      snapshotChain: Promise.resolve(),
      listening: null as unknown as Listening,
      scene: '',
      ending: false,
    };
    session = s;
    executor.scale = s.image.scale;
    setScale(s.image.scale);
    s.scene = describeScene();
    ui.setStatus(STATUS_LISTENING, 'listening');
    bulb.setStatus(STATUS_LISTENING);
    void snapshot('start');
    s.listening = listen(
      () => now() - t0,
      (text) => {
        // Partial transcripts (iPad) show as the user's words; other news as plain status.
        if (session === s && !s.ending && text) bulb.setStatus(text, { user: /^“/.test(text) });
      },
      (final, guess) => {
        // The live transcript: what the recognizer is sure of, then (lighter) its running guess.
        if (session === s && !s.ending) {
          bulb.setTranscript(final, guess);
          s.lastWordsAt = performance.now();
          if ((final + guess).trim()) s.heardWords = true;
        }
      },
    );
  }

  async function end(): Promise<void> {
    const s = session;
    if (!s || s.ending) return;
    s.ending = true;
    try {
      await finishSession(s);
    } catch (err) {
      console.error('Talk & Draw: ending the session failed', err);
      devLog('ending the session failed:', err instanceof Error ? `${err.message} ${err.stack ?? ''}`.slice(0, 400) : String(err));
      bulb.setStatus('something went wrong — try again', { hideAfterMs: 4000 });
    } finally {
      if (session === s) session = null;
      ui.setStatus(null);
    }
  }

  async function finishSession(s: Session): Promise<void> {
    for (const [id, stroke] of [...inkTouches]) if (s.strokes.includes(stroke)) endInk(id);
    userTouches.clear();
    const finalSnap = snapshot('final');
    ui.setStatus('Talk & Draw — finishing…');
    devLog('session end: stop listening');
    // Never let ending a session hang (it would leave the bulb dead): give listening a deadline.
    const heard = await Promise.race([
      s.listening.stop(),
      new Promise<Heard>((r) => setTimeout(() => r({ status: 'failed', words: [], info: 'listening did not finish in time' }), 15000)),
    ]);
    devLog('heard', heard.status, heard.info ?? '', JSON.stringify(heard.text ?? '').slice(0, 200));
    await finalSnap;
    const durationMs = now() - s.t0;
    session = null;
    ui.setStatus(null);

    const strokes = s.strokes.map(summarizeStroke);
    // A pseudo finger only matters alongside the gesture it modified (e.g. erasing); the one
    // resting while the user draws disappearing ink is noise.
    const overlaps = (a: UserAction, b: { t0: number; t1: number }) => a.t0 <= b.t1 && b.t0 <= a.t1;
    s.actions = s.actions.filter((a) => a.gesture !== 'pseudo' || s.actions.some((b) => b.gesture !== 'pseudo' && overlaps(a, b)));
    const m: TalkAndDrawMessage = {
      version: 1,
      startedAt: s.startedAt.toISOString(),
      durationMs,
      canvas: { width: screen.width, height: screen.height },
      image: s.image,
      transcript: heard.words,
      transcriptStatus: heard.status,
      transcriptText: heard.text,
      transcriptInfo: heard.info,
      audio: { status: heard.status === 'failed' || heard.status === 'stubbed' ? 'unavailable' : 'recorded', error: heard.status === 'failed' ? heard.info : undefined },
      strokes,
      images: s.snapshots,
      scene: s.scene,
      actions: s.actions,
      timeline: formatTimeline(heard.words, strokes, s.snapshots, durationMs / 1000, s.actions, s.image.scale),
    };
    dumpToConsole(m);
    lastMessage = m;
    if (!heard.text?.trim() && strokes.length === 0 && s.actions.length === 0) {
      const text = `heard nothing${heard.info ? ` (${heard.info})` : ''}`;
      ui.logEvent({ kind: 'error', text });
      bulb.setStatus(text, { hideAfterMs: 4000 });
      return;
    }
    if (heard.text) bulb.setStatus(`“${heard.text}”`, { user: true });
    if (handle.agentEnabled) await agent.run(m);
  }

  function toggle(): void {
    if (session) void end();
    else start();
  }

  /** Did the current press start the session (vs. end a latched one)? */
  let pressStarted = false;
  /** A press shorter than this is a tap (latch on); longer is push-to-talk. */
  const TAP_MS = 350;

  function talkPress(): void {
    if (!session && !hasApiKey()) {
      // Nothing to talk to yet: set up first, rather than lose the user's question.
      pressStarted = false;
      setup.open('Paste your Anthropic API key, and then hold the voice bulb to ask anything.', () => {
        if (hasApiKey()) bulb.setStatus('ready — hold the voice bulb and ask', { hideAfterMs: 5000 });
      });
      return;
    }
    // Warm the model's prompt cache while the user talks (cheap; skipped when already warm).
    if (!session) agent.prewarm();
    if (session && !session.ending) {
      // Latched on: this press sends.
      pressStarted = false;
      void end();
      return;
    }
    start(); // (also interrupts the agent if it's working)
    pressStarted = true;
  }

  function talkRelease(heldMs: number): void {
    devLog('talk release', `${Math.round(heldMs)}ms`, heldMs < TAP_MS ? '(tap: latch on)' : '(hold: send)');
    if (!pressStarted) return;
    pressStarted = false;
    const s = session;
    if (!s || s.ending) return;
    if (heldMs < TAP_MS) s.latched = true;
    else void end();
  }

  function abort(): void {
    const s = session;
    if (!s) return;
    s.ending = true;
    session = null;
    s.listening?.abort();
    overlay.clear();
    ui.setStatus(null);
  }

  /** A typed request: the current screen, no strokes, the text as the transcript. */
  async function sayTyped(text: string): Promise<void> {
    if (session) abort();
    agent.cancel();
    executor.cancel();
    const image = imageScale(screen.width, screen.height);
    executor.scale = image.scale;
    setScale(image.scale);
    await screen.refresh();
    const shot = compositeSnapshot(screen, [], image, 'final', 0);
    const words = text.split(/\s+/).filter(Boolean).map((word, i) => ({ word, t0: i * 0.3, t1: i * 0.3 + 0.25 }));
    const durationMs = words.length * 300 + 300;
    const m: TalkAndDrawMessage = {
      version: 1,
      startedAt: new Date().toISOString(),
      durationMs,
      canvas: { width: screen.width, height: screen.height },
      image,
      transcript: words,
      transcriptStatus: 'native',
      transcriptText: text,
      transcriptInfo: 'typed',
      audio: { status: 'none' },
      strokes: [],
      images: [shot],
      scene: describeScene(),
      timeline: formatTimeline(words, [], [shot], durationMs / 1000),
    };
    lastMessage = m;
    await agent.run(m);
  }

  Events.hook = onInput;
  window.addEventListener('keydown', onKeyDown, { capture: true });
  window.addEventListener('keyup', swallowWhileActive, { capture: true });
  window.addEventListener('keypress', swallowWhileActive, { capture: true });

  const handle: AssistHandle = {
    touchCancelled: (id) => bulb.touchCancelled(id),
    start,
    end,
    toggle,
    talkPress,
    talkRelease,
    isActive: () => session != null,
    perform: (script, opts) => executor.perform(script, opts),
    cancel: () => {
      agent.cancel();
      executor.cancel();
    },
    executor,
    agent,
    agentEnabled: true,
    ask: () => (lastMessage ? agent.run(lastMessage) : Promise.reject(new Error('no session yet'))),
    say: sayTyped,
    clearApiKey,
    setModel,
    getModel,
    setSystemPrompt,
    getSystemPrompt,
    drawer: (open) => ui.toggleDrawer(open),
    notes: readNotes,
    ui,
    get lastMessage() {
      return lastMessage;
    },
    dispose() {
      ui.dispose();
      bulb.dispose();
      setup.dispose();
      abort();
      agent.cancel();
      executor.cancel();
      if (Events.hook === onInput) Events.hook = null;
      window.removeEventListener('keydown', onKeyDown, { capture: true });
      window.removeEventListener('keyup', swallowWhileActive, { capture: true });
      window.removeEventListener('keypress', swallowWhileActive, { capture: true });
      overlay.dispose();
      if ((window as any).talkAndDraw === handle) delete (window as any).talkAndDraw;
    },
  };
  (window as any).talkAndDraw = handle;
  return handle;
}
