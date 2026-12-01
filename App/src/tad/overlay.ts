/**
 * The ink layer: a fixed, full-viewport canvas above everything in Patchwork that shows the user's and the
 * AI's disappearing ink, the AI's cursor, its speech/thought bubbles, and a small
 * status badge. It takes pointer events only while a session is active — that is
 * how the session "steals" the mouse from whatever UI is running underneath,
 * without that UI knowing.
 *
 * The overlay is retina-scaled for crisp ink; the LM canvas underneath is 1x. All
 * coordinates are LM canvas px; the overlay's transform maps them.
 */
import {
  FADE_MS,
  LINGER_MS,
  USER_INK_COLOR,
  USER_INK_WIDTH,
  dissolveAlpha,
  drawSmoothPath,
  type InkPoint,
  type Stroke,
} from './ink';
import { AI_INK_COLOR } from './pen';
import type { Screen } from './screen';
import type { Contact } from './input';

export interface StrokeOptions {
  color?: string;
  width?: number;
  /** ms a finished stroke stays fully visible before dissolving */
  linger?: number;
}

interface LiveStroke {
  stroke: Stroke;
  color: string;
  width: number;
  linger: number;
  /** performance.now() when the stroke ended; null while being drawn */
  endedAt: number | null;
}

export interface AiCursor {
  x: number;
  y: number;
  down: boolean;
}

export interface Bubble {
  id: string;
  kind: 'speech' | 'thought';
  text: string;
  /** anchor point (canvas px); null = the AI cursor, or a default spot */
  at: { x: number; y: number } | null;
  /** performance.now() when hide() was called; null while shown */
  hiddenAt: number | null;
  /** Chosen once, on first draw, avoiding the bubbles already up; then kept, so a
   *  bubble never jumps when a neighbour disappears. */
  rect?: { x: number; y: number; w: number; h: number; lines: string[] };
}

const BUBBLE_GAP = 8;

/**
 * Inkling's theme decides the colors: the user's ink, the AI's ink, the background, text.
 * (style.css: --tad-user-ink, --tad-ai-ink, --bg-color, --grey5.) Read once per frame.
 */
interface Theme {
  user: string;
  ai: string;
  bg: string;
  text: string;
}
function readTheme(): Theme {
  const css = getComputedStyle(document.documentElement);
  const v = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback;
  return { user: v('--tad-user-ink', USER_INK_COLOR), ai: v('--tad-ai-ink', AI_INK_COLOR), bg: v('--bg-color', '#fff'), text: v('--grey5', '#222') };
}

function overlaps(a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }): boolean {
  return a.x < b.x + b.w + BUBBLE_GAP && a.x + a.w + BUBBLE_GAP > b.x && a.y < b.y + b.h + BUBBLE_GAP && a.y + a.h + BUBBLE_GAP > b.y;
}

const BUBBLE_FADE_MS = 400;
const BUBBLE_MAX_W = 260;
const BUBBLE_FONT = '13px system-ui, sans-serif';
/** The dismiss button: a circle this big at a bubble's top-right corner, shown on hover. */
const BUBBLE_X_R = 9;

export class InkOverlay {
  readonly el: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private strokes: LiveStroke[] = [];
  private bubbles: Bubble[] = [];
  private cursor: AiCursor | null = null;
  /** The agent's hands: pencil and fingers (see input.ts). */
  private contacts: Contact[] = [];
  private cursorHiddenAt: number | null = null;
  /** The bubble under the user's pointer (shows its ×). */
  private hoveredId: string | null = null;
  private swallowUp = false;
  private readonly hoverTarget: Window = window;
  private readonly onResize = () => this.syncSize();
  private readonly onHoverMove = (e: PointerEvent) => this.hoverMove(e);
  private readonly onHoverDown = (e: PointerEvent) => this.hoverDown(e);
  private readonly onHoverUp = (e: PointerEvent) => this.hoverUp(e);
  active = false;
  private rafId: number | null = null;
  private disposed = false;

  constructor(
    private readonly screen: Screen,
    parent: HTMLElement,
  ) {
    const el = document.createElement('canvas');
    el.className = 'pw-tad-overlay';
    el.dataset.pwTad = '';
    el.tabIndex = -1;
    Object.assign(el.style, {
      position: 'fixed',
      inset: '0',
      width: '100vw',
      height: '100vh',
      display: 'block',
      zIndex: '2147483600',
      pointerEvents: 'none',
      touchAction: 'none',
      cursor: 'crosshair',
      outline: 'none',
    } as Partial<CSSStyleDeclaration>);
    parent.appendChild(el);
    this.el = el;
    this.ctx = el.getContext('2d')!;
    this.syncSize();
    window.addEventListener('resize', this.onResize);
    // Hover and the × click come from capture-phase listeners on the window: the
    // overlay itself ignores the pointer when idle (so the UI underneath keeps
    // working), and only a click on a bubble's × is taken away from the UI.
    this.hoverTarget.addEventListener('pointermove', this.onHoverMove, { capture: true });
    this.hoverTarget.addEventListener('pointerdown', this.onHoverDown, { capture: true });
    this.hoverTarget.addEventListener('pointerup', this.onHoverUp, { capture: true });
  }

  private pointIn(e: PointerEvent): { x: number; y: number } {
    return { x: e.clientX, y: e.clientY };
  }

  /** Topmost shown bubble containing the point (with a margin for the ×), if any. */
  private bubbleAt(p: { x: number; y: number }): Bubble | null {
    for (let i = this.bubbles.length - 1; i >= 0; i--) {
      const b = this.bubbles[i];
      const r = b.rect;
      if (!r || b.hiddenAt != null) continue;
      if (p.x >= r.x - BUBBLE_X_R && p.x <= r.x + r.w + BUBBLE_X_R && p.y >= r.y - BUBBLE_X_R && p.y <= r.y + r.h) return b;
    }
    return null;
  }

  private onX(b: Bubble, p: { x: number; y: number }): boolean {
    const r = b.rect!;
    return Math.hypot(p.x - (r.x + r.w), p.y - r.y) <= BUBBLE_X_R + 3;
  }

  private hoverMove(e: PointerEvent): void {
    if (e.pointerId === 7777) return; // the AI's own pointer never hovers bubbles
    const b = this.bubbleAt(this.pointIn(e));
    const id = b ? b.id : null;
    if (id !== this.hoveredId) {
      this.hoveredId = id;
      this.requestFrame();
    }
  }

  private hoverDown(e: PointerEvent): void {
    if (e.pointerId === 7777) return;
    const p = this.pointIn(e);
    const b = this.bubbleAt(p);
    if (!b || !this.onX(b, p)) return;
    // Dismiss at once, and keep this click (and its release) from the UI underneath.
    this.bubbles = this.bubbles.filter((x) => x !== b);
    this.hoveredId = null;
    this.swallowUp = true;
    e.preventDefault();
    e.stopImmediatePropagation();
    this.requestFrame();
  }

  private hoverUp(e: PointerEvent): void {
    if (!this.swallowUp) return;
    this.swallowUp = false;
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  private syncSize(): void {
    const dpr = window.devicePixelRatio || 1;
    const { width, height } = this.screen.getBoundingClientRect();
    const w = Math.max(1, Math.floor(width * dpr));
    const h = Math.max(1, Math.floor(height * dpr));
    if (this.el.width !== w || this.el.height !== h) {
      this.el.width = w;
      this.el.height = h;
      this.requestFrame();
    }
  }

  /** While active the overlay owns the pointer. */
  setActive(active: boolean): void {
    this.active = active;
    this.el.style.pointerEvents = active ? 'auto' : 'none';
    this.requestFrame();
  }

  // ---- ink -----------------------------------------------------------------

  beginStroke(stroke: Stroke, opts: StrokeOptions = {}): void {
    this.strokes.push({
      stroke,
      color: opts.color ?? USER_INK_COLOR,
      width: opts.width ?? USER_INK_WIDTH,
      linger: opts.linger ?? LINGER_MS,
      endedAt: null,
    });
    this.requestFrame();
  }

  /** Points are appended to the Stroke object by the caller; this just redraws. */
  strokeChanged(): void {
    this.requestFrame();
  }

  endStroke(stroke: Stroke): void {
    const live = this.strokes.find((s) => s.stroke === stroke);
    if (live) live.endedAt = performance.now();
    this.requestFrame();
  }

  /** Every stroke still visible, with its color — for the agent's screenshot tool. */
  visibleStrokes(): { points: InkPoint[]; color: string }[] {
    const now = performance.now();
    return this.strokes
      .filter((s) => s.endedAt == null || dissolveAlpha(now - s.endedAt, s.linger) > 0)
      .map((s) => ({ points: s.stroke.points, color: s.color }));
  }

  /** Instantly drop every stroke, bubble and the cursor (session aborted / disposed). */
  clear(): void {
    this.strokes = [];
    this.bubbles = [];
    this.cursor = null;
    this.contacts = [];
    this.requestFrame();
  }

  // ---- AI cursor and bubbles ------------------------------------------------

  setAiCursor(c: AiCursor | null): void {
    if (c) {
      this.cursor = c;
      this.cursorHiddenAt = null;
    } else if (this.cursor && this.cursorHiddenAt == null) {
      this.cursorHiddenAt = performance.now();
    }
    this.requestFrame();
  }

  setAiContacts(contacts: Contact[]): void {
    this.contacts = contacts.map((c) => ({ ...c }));
    this.requestFrame();
  }

  showBubble(b: Omit<Bubble, 'hiddenAt' | 'rect'>): void {
    this.bubbles = this.bubbles.filter((x) => x.id !== b.id);
    this.bubbles.push({ ...b, hiddenAt: null });
    this.requestFrame();
  }

  /**
   * A coarse map of where the UI has content: the canvas sampled at CELL px per
   * cell, each cell 1 when it differs from the dominant background colour, else 0.
   * Built per placement (a bubble is placed once), so it is cheap enough.
   */
  private activityMap(): { cols: number; rows: number; cell: number; at: (cx: number, cy: number) => number } | null {
    const CELL = 8;
    if (!this.screen.isLive()) return null;
    const cols = Math.max(1, Math.floor(this.screen.width / CELL));
    const rows = Math.max(1, Math.floor(this.screen.height / CELL));
    const probe = document.createElement('canvas');
    probe.width = cols;
    probe.height = rows;
    const ctx = probe.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    let data: Uint8ClampedArray;
    try {
      this.screen.draw(ctx, cols, rows);
      data = ctx.getImageData(0, 0, cols, rows).data;
    } catch {
      return null;
    }
    // Dominant colour (quantized) = background.
    const counts = new Map<number, number>();
    for (let i = 0; i < data.length; i += 4) {
      const k = ((data[i] >> 4) << 8) | ((data[i + 1] >> 4) << 4) | (data[i + 2] >> 4);
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    let bg = 0;
    let best = -1;
    for (const [k, n] of counts) if (n > best) (best = n), (bg = k);
    const br = ((bg >> 8) & 15) << 4;
    const bgc = ((bg >> 4) & 15) << 4;
    const bb = (bg & 15) << 4;
    const active = new Uint8Array(cols * rows);
    for (let i = 0, c = 0; i < data.length; i += 4, c++) {
      const d = Math.abs(data[i] - br) + Math.abs(data[i + 1] - bgc) + Math.abs(data[i + 2] - bb);
      active[c] = d > 60 ? 1 : 0;
    }
    return { cols, rows, cell: CELL, at: (cx, cy) => (cx < 0 || cy < 0 || cx >= cols || cy >= rows ? 0 : active[cy * cols + cx]) };
  }

  /**
   * Where a new bubble of size w×h goes: the spot that covers the least UI content
   * (per the activity map), keeps clear of bubbles already up, and — when anchored —
   * stays near the anchor without covering it. Candidates: positions around the anchor
   * at a few distances and directions; or, unanchored, a grid over the whole canvas
   * with a mild preference for the top.
   */
  private placeBubble(w: number, h: number, a: { x: number; y: number } | null, taken: { x: number; y: number; w: number; h: number }[]): { x: number; y: number } {
    const { width: cw, height: ch } = this.screen.getBoundingClientRect();
    const clamp = (p: { x: number; y: number }) => ({
      x: Math.min(Math.max(8, p.x), Math.max(8, cw - w - 8)),
      y: Math.min(Math.max(8, p.y), Math.max(8, ch - h - 8)),
    });
    const map = this.activityMap();
    const activity = (p: { x: number; y: number }) => {
      if (!map) return 0;
      const x0 = Math.floor(p.x / map.cell);
      const y0 = Math.floor(p.y / map.cell);
      const x1 = Math.ceil((p.x + w) / map.cell);
      const y1 = Math.ceil((p.y + h) / map.cell);
      let n = 0;
      let on = 0;
      for (let cy = y0; cy < y1; cy++) for (let cx = x0; cx < x1; cx++) (n++, (on += map.at(cx, cy)));
      return n ? on / n : 0;
    };
    const candidates: { x: number; y: number }[] = [];
    if (a) {
      // Around the anchor: 8 directions × 3 distances, the bubble placed so its
      // nearest edge is `dist` away from the anchor along that direction.
      for (const dist of [36, 80, 140]) {
        for (let k = 0; k < 8; k++) {
          const ang = (k / 8) * Math.PI * 2;
          const dx = Math.cos(ang);
          const dy = Math.sin(ang);
          const cx = a.x + dx * (dist + w / 2);
          const cy = a.y + dy * (dist + h / 2);
          candidates.push({ x: cx - w / 2, y: cy - h / 2 });
        }
      }
    } else {
      const stepX = Math.max(40, w / 2);
      const stepY = Math.max(30, h / 2);
      for (let y = 16; y + h <= ch - 8; y += stepY) for (let x = 8; x + w <= cw - 8; x += stepX) candidates.push({ x, y });
      if (candidates.length === 0) candidates.push({ x: (cw - w) / 2, y: 16 });
    }
    let bestP = clamp(candidates[0]);
    let bestScore = Infinity;
    for (const c of candidates) {
      const p = clamp(c);
      let score = activity(p) * 3;
      for (const t of taken) if (overlaps({ x: p.x, y: p.y, w, h }, t)) score += 4;
      if (a) {
        const coversAnchor = a.x >= p.x - 6 && a.x <= p.x + w + 6 && a.y >= p.y - 6 && a.y <= p.y + h + 6;
        if (coversAnchor) score += 4;
        const d = Math.hypot(p.x + w / 2 - a.x, p.y + h / 2 - a.y);
        score += d / 500;
      } else {
        score += (p.y / Math.max(1, ch)) * 0.6;
      }
      if (score < bestScore) {
        bestScore = score;
        bestP = p;
      }
    }
    return bestP;
  }

  hideBubble(id: string): void {
    const b = this.bubbles.find((x) => x.id === id);
    if (b && b.hiddenAt == null) b.hiddenAt = performance.now();
    this.requestFrame();
  }

  // ---- drawing ---------------------------------------------------------------

  private requestFrame(): void {
    if (this.disposed || this.rafId != null) return;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = null;
      this.draw();
    });
  }

  private theme: Theme = readTheme();

  /** Stroke colors are stored as the logical USER/AI constants and painted in the theme's. */
  private paint(color: string): string {
    return color === USER_INK_COLOR ? this.theme.user : color === AI_INK_COLOR ? this.theme.ai : color;
  }

  private draw(): void {
    this.theme = readTheme();
    const now = performance.now();
    const dpr = window.devicePixelRatio || 1;
    const ctx = this.ctx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.el.width, this.el.height);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    let animating = false;
    const keep: LiveStroke[] = [];
    for (const s of this.strokes) {
      let alpha = 1;
      if (s.endedAt != null) {
        const since = now - s.endedAt;
        alpha = dissolveAlpha(since, s.linger);
        if (since < s.linger + FADE_MS) animating = true;
        if (alpha <= 0) continue;
      } else {
        animating = true;
      }
      drawSmoothPath(ctx, s.stroke.points, this.paint(s.color), s.width, alpha);
      keep.push(s);
    }
    this.strokes = keep;

    const keepB: Bubble[] = [];
    for (const b of this.bubbles) {
      let alpha = 1;
      if (b.hiddenAt != null) {
        alpha = 1 - (now - b.hiddenAt) / BUBBLE_FADE_MS;
        if (alpha <= 0) continue;
        animating = true;
      }
      this.drawBubble(ctx, b, alpha);
      keepB.push(b);
    }
    this.bubbles = keepB;

    for (const c of this.contacts) this.drawContact(ctx, c);

    if (animating) this.requestFrame();
  }

  /**
   * The agent's hands, in Inkling's idiom (its own touch circles): a fingertip is a soft
   * disc, darker while touching; the pencil is a small dot with a ring while touching.
   */
  private drawContact(ctx: CanvasRenderingContext2D, c: Contact): void {
    ctx.save();
    ctx.translate(c.x, c.y);
    ctx.fillStyle = this.theme.ai;
    ctx.strokeStyle = this.theme.ai;
    if (c.name === 'pencil') {
      ctx.globalAlpha = c.down ? 0.9 : 0.5;
      ctx.beginPath();
      ctx.arc(0, 0, c.down ? 3.5 : 3, 0, Math.PI * 2);
      ctx.fill();
      if (c.down) {
        ctx.globalAlpha = 0.35;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(0, 0, 9, 0, Math.PI * 2);
        ctx.stroke();
      }
    } else {
      ctx.globalAlpha = c.down ? 0.35 : 0.14;
      ctx.beginPath();
      ctx.arc(0, 0, 16, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  /** Where a bubble's tail points: its own `at`, else the AI cursor, else nowhere. */
  private bubbleAnchor(b: Bubble): { x: number; y: number } | null {
    if (b.at) return b.at;
    if (this.cursor && this.cursorHiddenAt == null) return { x: this.cursor.x, y: this.cursor.y };
    const c = this.contacts[0];
    if (c) return { x: c.x, y: c.y };
    return null;
  }

  private drawBubble(ctx: CanvasRenderingContext2D, b: Bubble, alpha: number): void {
    const { width: cw, height: ch } = this.screen.getBoundingClientRect();
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.font = BUBBLE_FONT;
    ctx.textBaseline = 'top';
    const pad = 10;
    const lineH = 17;
    const a = this.bubbleAnchor(b);
    if (!b.rect) {
      const lines = wrapText(ctx, b.text, BUBBLE_MAX_W - pad * 2);
      const w = Math.min(BUBBLE_MAX_W, Math.max(...lines.map((l) => ctx.measureText(l).width)) + pad * 2);
      const h = lines.length * lineH + pad * 2;
      const taken = this.bubbles.filter((o) => o !== b && o.rect).map((o) => o.rect!);
      const p = this.placeBubble(w, h, a, taken);
      b.rect = { x: p.x, y: p.y, w, h, lines };
    }
    const { x, y, w, h, lines } = b.rect;
    void cw;
    void ch;

    // The tail starts on the edge facing the anchor and is short (≤ 22 px): a bubble
    // far from its anchor gets a stub pointing the right way, never a long spike.
    const tail = a ? bubbleTail(x, y, w, h, a) : null;
    const body = () => {
      ctx.beginPath();
      ctx.roundRect(x, y, w, h, 10);
    };
    ctx.fillStyle = this.theme.bg;
    ctx.strokeStyle = this.theme.ai;
    ctx.lineWidth = 1.5;
    ctx.lineJoin = 'round';
    if (tail && b.kind === 'speech') {
      ctx.beginPath();
      ctx.moveTo(tail.b1.x, tail.b1.y);
      ctx.lineTo(tail.tip.x, tail.tip.y);
      ctx.lineTo(tail.b2.x, tail.b2.y);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }
    body();
    ctx.fill();
    ctx.stroke();
    if (tail && b.kind === 'speech') {
      // Hide the body's border where the tail joins it.
      ctx.beginPath();
      ctx.moveTo(tail.b1.x, tail.b1.y);
      ctx.lineTo(tail.tip.x, tail.tip.y);
      ctx.lineTo(tail.b2.x, tail.b2.y);
      ctx.closePath();
      ctx.fill();
    }
    if (tail && b.kind === 'thought') {
      for (const [d, r] of [
        [8, 4.5],
        [18, 3],
        [27, 2],
      ] as const) {
        ctx.beginPath();
        ctx.arc(tail.base.x + tail.dir.x * d, tail.base.y + tail.dir.y * d, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
    }
    ctx.fillStyle = this.theme.text;
    lines.forEach((l, i) => ctx.fillText(l, x + pad, y + pad + i * lineH));
    if (b.id === this.hoveredId) {
      // The dismiss button, at the top-right corner.
      const cx = x + w;
      const cy = y;
      ctx.beginPath();
      ctx.arc(cx, cy, BUBBLE_X_R, 0, Math.PI * 2);
      ctx.fillStyle = this.theme.bg;
      ctx.fill();
      ctx.strokeStyle = this.theme.ai;
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.lineWidth = 1.8;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(cx - 3.5, cy - 3.5);
      ctx.lineTo(cx + 3.5, cy + 3.5);
      ctx.moveTo(cx + 3.5, cy - 3.5);
      ctx.lineTo(cx - 3.5, cy + 3.5);
      ctx.stroke();
    }
    ctx.restore();
  }

  dispose(): void {
    this.disposed = true;
    if (this.rafId != null) cancelAnimationFrame(this.rafId);
    this.rafId = null;
    window.removeEventListener('resize', this.onResize);
    this.hoverTarget.removeEventListener('pointermove', this.onHoverMove, { capture: true });
    this.hoverTarget.removeEventListener('pointerdown', this.onHoverDown, { capture: true });
    this.hoverTarget.removeEventListener('pointerup', this.onHoverUp, { capture: true });
    this.el.remove();
  }
}

/** Tail geometry for a bubble at (x, y, w, h) pointing at `a`; null when `a` is inside. */
export function bubbleTail(
  x: number,
  y: number,
  w: number,
  h: number,
  a: { x: number; y: number },
): { base: { x: number; y: number }; b1: { x: number; y: number }; b2: { x: number; y: number }; tip: { x: number; y: number }; dir: { x: number; y: number } } | null {
  const inside = a.x >= x && a.x <= x + w && a.y >= y && a.y <= y + h;
  if (inside) return null;
  const clampX = Math.min(Math.max(a.x, x + 16), x + w - 16);
  const clampY = Math.min(Math.max(a.y, y + 16), y + h - 16);
  let base: { x: number; y: number };
  let along: { x: number; y: number }; // unit vector along the edge
  if (a.y > y + h) {
    base = { x: clampX, y: y + h };
    along = { x: 1, y: 0 };
  } else if (a.y < y) {
    base = { x: clampX, y };
    along = { x: 1, y: 0 };
  } else if (a.x < x) {
    base = { x, y: clampY };
    along = { x: 0, y: 1 };
  } else {
    base = { x: x + w, y: clampY };
    along = { x: 0, y: 1 };
  }
  const dx = a.x - base.x;
  const dy = a.y - base.y;
  const dist = Math.hypot(dx, dy) || 1;
  const dir = { x: dx / dist, y: dy / dist };
  const len = Math.min(22, dist - 4);
  const half = 6;
  return {
    base,
    dir,
    b1: { x: base.x - along.x * half, y: base.y - along.y * half },
    b2: { x: base.x + along.x * half, y: base.y + along.y * half },
    tip: { x: base.x + dir.x * Math.max(len, 6), y: base.y + dir.y * Math.max(len, 6) },
  };
}

export function wrapText(ctx: CanvasRenderingContext2D, text: string, maxW: number): string[] {
  const lines: string[] = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (const word of para.split(/\s+/)) {
      if (!word) continue;
      const trial = line ? line + ' ' + word : word;
      if (ctx.measureText(trial).width > maxW && line) {
        lines.push(line);
        line = word;
      } else line = trial;
    }
    lines.push(line);
  }
  return lines.length ? lines : [''];
}
