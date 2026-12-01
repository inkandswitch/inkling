/**
 * Worked examples for the agent: how Inkling's own presets (built by the Inkling team) are
 * constructed, each with the idea that makes it work. Read-only knowledge — the `examples`
 * tool returns this text; it never loads anything into the user's canvas.
 *
 * The structures were captured from the presets in src/app/Root.ts (2026-11-30) with
 * describeScene(); positions are the preset's own, in screen px, not the current screen.
 * (The user can open a preset by swiping in from the left/right screen edge.)
 */

export interface Example {
  name: string
  /** What it shows, in a line. */
  summary: string
  /** How it works: the idioms, in words. */
  idea: string
  /** Its structure, as describeScene() reports it. */
  structure: string
}

export const EXAMPLES: Example[] = [
  {
    name: "Piston engine (Alex's sketch)",
    summary: "The drawing standard to aim for: a single-cylinder engine, a well-considered sketch in six strokes, with its skeleton.",
    idea: `- LAYOUT on one vertical axis: cylinder centered over the crankshaft; piston centered in the cylinder
  with a little clearance on each side.
- INK (6 strokes, ~800×1150 px canvas): two long, gently curved cylinder WALLS (~200px apart, ~400px
  tall, static); a PISTON block (~130×190px) near the top of the cylinder; a CONNECTING ROD as one line
  from the piston's wrist pin down ~400px to the crank pin; a CRANK ARM ~200px from the crank pin to
  the crankshaft; a small TRIANGLE under the crankshaft as its mount (static).
- HANDLES on the real joints: the piston's two handles MOVED (two resting fingers + drag) from its
  corners to the centers of its top edge (crown) and bottom edge (wrist pin), so its gizmo is
  vertical; rod: wrist pin → crank pin; crank: crank pin → crankshaft center.
- SKELETON: crank gizmo with the crankshaft end PINNED and length locked; rod gizmo length locked;
  piston gizmo length + angle locked; a TRACK = gizmo from a pinned point above the cylinder down to
  the crown, angle locked (vertical), so the piston can only slide straight. Drive: the crank's
  angle → picker → number; scrub it.`,
    structure: "(an example to imitate, not a preset: build it with ink + taps + gizmos as described)",
  },
  {
    name: "Quick return",
    summary: "A quick-return mechanism (shaper): a crank drives a slotted lever that swings a ram back and forth.",
    idea: `- CRANK: G11 from a PINNED pivot (H2), length LOCKED. Its angle is wired to an "angle" picker (P107), and
  that picker to a free number token (N122). SCRUBBING N122 turns the crank — that's how you drive it
  (dragging the crank's handle with a finger overpowers the constraints; scrubbing doesn't).
- SLOT (a pin sliding along a lever): the lever is TWO gizmos from the lever's pinned pivot H1121 —
  G1130 (pivot → slider) and G927 (slider → lever tip) — that share the slider handle. Their ANGLES are
  wired equal (P1427 — P1461), so they stay collinear: one straight lever. Their LENGTHS feed a linear
  formula 1 × x + b = 475 with 475 LOCKED, so their total length is constant: a rigid lever whose
  middle point (the slider) can move along it. The crank's end is merged into that slider point, so
  the crank pin slides in the slot as it turns.
- RAM: G37447 with its angle LOCKED at -90° (always vertical) carries the lever's tip up to a
  horizontal bar (G72810 + G77159, lengths and angles LOCKED: a rigid T), so the T slides
  side to side.
Scrub N122 and the T moves slowly one way and quickly back.`,
    structure: `Handles (pinned / merged only):
  H2 (770,500) PINNED
  H1121 (769,814) PINNED
Gizmos:
  G11: H2→H5 length 112.6 LOCKED, angle -137° free, center (729,462)
  G927: H917→H921 length 75.8 free, angle -101.8° free, center (680,386)
  G1130: H1121→H1124 length 399.2 free, angle -101.8° free, center (729,619)
  G37447: H37437→H37441 length 126.9 free, angle -90° LOCKED, center (672,286)
  G72810: H72800→H72804 length 177.1 LOCKED, angle -0.2° LOCKED, center (761,222)
  G77159: H77149→H77153 length 159.4 LOCKED, angle -179.9° LOCKED, center (592,222)
Tokens:
  P107: "angle" picker, value 223 free; N122: number 223.00 free
  P1427, P1461: "angle" pickers, -101.8; P3558, P3737: "length" pickers, 75.8 and 399.2
  L3469: linear formula y = m × x + b with m=N3473 (1, LOCKED), x=N3475 (75.85), b=N3477 (399.15), y=N3471 (475, LOCKED)
Wires:
  G11.angle — P107 — N122
  G927.angle — P1427 — P1461 — G1130.angle
  G927.length — P3558 — N3475 (x);  G1130.length — P3737 — N3477 (b)`,
  },
  {
    name: "Go Everywhere",
    summary: "An ellipse drawn the way a gardener does it: a loop of string around two stakes.",
    idea: `- Two gizmos from two PINNED points (the foci, H2 and H68) meet at a shared, merged handle.
- Their LENGTHS feed a linear formula 1 × x + b = 590 with 590 LOCKED: the two distances always add up
  to 590, so the shared point can only move along an ellipse.
- A 4-pseudo-finger tap on that point makes it "go everywhere", tracing the curve with dots.`,
    structure: `Handles: H2 (472,609) PINNED; H68 (879,487) PINNED
Gizmos:
  G11: H2→H5 length 272.7 free, angle -64.9° free
  G74: H5→H68 length 317.3 free, angle 23.4° free   (H5 is the shared, merged point)
Tokens: P215, P234: "length" pickers; L313: y = m × x + b with m=1 LOCKED, x=N319 (272.74), b=N321 (317.26), y=N315 (590, LOCKED)
Wires: G11.length — P215 — N319 (x);  G74.length — P234 — N321 (b)`,
  },
  {
    name: "House",
    summary: "A box/house drawn in oblique 3D that stays a consistent box when you drag its corners.",
    idea: `- Every edge is a gizmo; corners are merged handles.
- Edges that must stay PARALLEL AND EQUAL are wired gizmo-to-gizmo (a pencil drag from one gizmo's
  center to another's wires both length and angle). Twelve such wires tie the front face to the back face
  and the matching edges together, so dragging any corner keeps it a proper box. No pins.`,
    structure: `11 gizmos (all free) joined at 8 merged corner handles.
Wires (each pair: length — length and angle — angle):
  G56113 = G55647 = G57415;  G56885 = G57138 = G58939;  G55077 = G59420;  G54953 = G56340`,
  },
  {
    name: "Spiral",
    summary: "An Archimedean spiral traced by a lead (pen tip).",
    idea: `- One gizmo G11; ONE number N108 is wired to BOTH its length picker (P95) and its angle picker (P98),
  so length = angle (in degrees): as the gizmo turns, it grows.
- A LEAD (pen tip) leaves a trail of ink wherever its handle goes. In the preset the lead (H141) sits
  apart; drag it onto the gizmo's moving end (it merges), then scrub N108 to draw the spiral.`,
    structure: `Gizmo G11: H2→H5, length 238.6 free, angle free
Tokens: P95 "length" picker; P98 "angle" picker; N108 number 238.58 free
Wires: G11.length — P95 — N108;  G11.angle — P98 — N108
Lead on H141 (on its own, at (1057,421))`,
  },
  {
    name: "Alex's Demo #4",
    summary: "Two chains / ropes: drag one end and the rest follows.",
    idea: `- Chains of gizmos with LOCKED lengths and free angles, joined end to end by merged handles, no pins.
  Each link is a rigid bar that can bend at the joints, so the chain behaves like a rope or an arm.
- Pin one end to make a hanging rope or a jointed arm anchored at the shoulder.`,
    structure: `Chain 1: G11 → G69 → G161 → G259 (lengths 110, 144, 154, 167, all LOCKED), joints H5, H63, H155 merged
Chain 2: G1461 → G1549 → G1698 → G1829 → G2013 (lengths 126, 112, 157, 108, 147, all LOCKED)`,
  },
  {
    name: "Outer Wilds 2",
    summary: "A little solar system: a slider drives planets around a pinned sun through formulas.",
    idea: `- Arms G8163 and G8447 share a PINNED pivot (the sun, H7350), lengths LOCKED; ink is attached to them.
- A slider: G25191, angle LOCKED (it can only change length) and one end PINNED. Its length feeds
  formula L58910 (y = 0.31 × length), whose y is wired to the x of L10391 (y = 12 × x): G8447's angle is x
  and G9102's angle is y — so moving the slider turns one arm, and the other turns 12 times as fast.
- Parts that must keep their orientation have their ANGLE LOCKED (G4724, G5745).`,
    structure: `Pins: H7350 (the sun pivot, shared by G8163 and G8447), H25185 (the slider's fixed end)
Gizmos: G8163, G8447 (lengths LOCKED, angles free); G9102 (length LOCKED); G4724, G5745 (length+angle LOCKED);
  G25191 (length free, angle LOCKED: the slider)
Formulas: L58910: y = 0.31 × x, x = G25191.length;  L10391: y = 12 × x, x = G8447.angle, y = G9102.angle
Wires: G25191.length — P59006 — N58916 (x of L58910);  N58912 (y of L58910) — N10397 (x of L10391);
  G8447.angle — P9629 — N10397;  G9102.angle — P10255 — N10393 (y of L10391)`,
  },
  {
    name: "Crank That Clock",
    summary: "Clock hands geared 12:1 with a formula (NOTE: this preset is currently broken).",
    idea: `- Two hands G29 and G329 share a PINNED pivot (H11), lengths LOCKED, with ink attached to each.
- Gear ratio: a linear formula y = 12 × x + 0 with x = the short hand's angle and y = the long hand's angle.
- CAUTION (tested 2026-11-30): in this version of Inkling, two ANGLES linked by a formula can't be
  driven by scrubbing — the numbers don't move and nothing turns. (Inkling's TODO list says this demo
  broke.) Don't build angle-to-angle formulas expecting to scrub them; a slider's LENGTH driving an
  angle (as in Outer Wilds 2) or a number wired straight to one angle (as in Quick return) works.`,
    structure: `Pin: H11 (571,503), shared by both hands
Gizmos: G29: length 284.8 LOCKED (long hand);  G329: length 128.1 LOCKED (short hand)
Formula L846: y = m × x + b, m=12 LOCKED, b=0 LOCKED, x=N852, y=N848
Wires: G329.angle — P770 — N852 (x);  G29.angle — P696 — N848 (y)`,
  },
]

/** The examples tool's text: a list, or one example in full. */
export function examplesText(name?: string): string {
  if (!name) {
    return (
      "Inkling's built-in examples (built by the Inkling team). Ask for one by name to see how it works:\n" +
      EXAMPLES.map((e) => `- ${e.name}: ${e.summary}`).join("\n")
    )
  }
  const q = name.toLowerCase()
  const e = EXAMPLES.find((x) => x.name.toLowerCase() === q) ?? EXAMPLES.find((x) => x.name.toLowerCase().includes(q) || q.includes(x.name.toLowerCase()))
  if (!e) return `No example called "${name}". Available: ${EXAMPLES.map((x) => x.name).join(", ")}.`
  return `${e.name} — ${e.summary}\n\nHOW IT WORKS:\n${e.idea}\n\nSTRUCTURE (the preset's own ids and positions):\n${e.structure}`
}
