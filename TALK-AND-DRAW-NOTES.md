# Talk & Draw in Inkling: the special sauce

How this one differs from the Livelymerge and Patchwork versions. Items marked **(new)** were added since the first version of this note (Dec 1).

## Speed: an interactive partner, not a one-shot answer

- **Fast mode** on Opus 5.5: the same model with up to ~2.5× faster output, at twice the price ($8/$40 per million tokens).
- **Streaming with eager tool input:** each drawing step runs as soon as the model writes it, so the hands move while it's still writing the rest.
- **Quick first reply:** the first turn uses low effort (per-message effort), so it starts talking after about 0.7 s instead of 10–12 s, and plans while that first sentence plays.
- **Prompt cache warmed** the moment you press the bulb.
- **Native iPad speech:**
  - Listening: Apple's SpeechAnalyzer, with an always-on mic and a 0.6 s pre-roll; the transcript is ready about 0.2 s after you let go.
  - Voice: the iPad's own text-to-speech, rendered with word timings. Free and offline.

## Built for back-and-forth, not getting it right in one shot

- **A feedback loop:** every gesture reports what it changed (a new gizmo, pins, merged handles, strained gizmos), every batch of steps returns a screenshot, and the agent corrects as it goes.
- **It remembers the conversation (new):** the last 12 exchanges (what you said, what it said, how it ended) go with each request. So "ok, do that" after it suggests something works, and so does "now make it longer".
- **Draw loosely, structure later (new):** a new Inkling gesture splits a stroke: rest one finger, tap the stroke. If the stroke has handles, each half keeps its old handle and gets a new one at the cut. The scene description lists each stroke's corners, so the agent knows where to cut. A square drawn in one stroke becomes four sides, then a resizable rectangle.

## Teacher's timing

- It talks while it draws, and never says the same thing twice: near-repeats and paraphrases are caught and dropped.
- **One action per sentence (new):** it says what it's doing as it starts doing it, finishes, then says the next thing. No "I'll do A, B and C" over the first action followed by silence.
- **Fluid demos:** it scrubs numbers in long strokes across the screen, lifting only near the edge, so motion looks continuous.

## What Inkling's closed world made possible

- **Only what you can do:** the agent acts through synthetic pencil and finger input (humanized paths) and nothing else. No eval, no code. That narrow scope is what let us make it an expert.
- **Exact sight:** a structured scene description from Inkling's object model (handles, gizmos, tokens, wires, locks, modes, and now each loose stroke's ends, length and corners), plus which Inkling gesture claimed each touch.
- **An expert playbook:**
  - ink first, then handles on the real joints, then the skeleton, then a driver number scrubbed in long strokes;
  - always both layers, ink and skeleton;
  - worked examples from Inkling's presets and Alex's piston sketch.
- **Always builds the model (new):** a drawing is never "done" until it's dynamic. "Draw a cube, then explain vanishing points" gets a vanishing point you can drag. Two parts:
  - the prompt says to look for the model in every request and never offer it, just build it;
  - a code check catches an answer that adds ink but no gizmos and sends it back once to build the model.
- **Tidy wiring (new):** property pickers and formulas go to the right of what they read from, so wires run left to right and rarely cross.
- **Solver awareness:** angry gizmos are reported back to the agent, and it builds with constructions the solver keeps exact.
