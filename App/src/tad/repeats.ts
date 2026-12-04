/**
 * "Don't say it twice." What the agent has said during one answer, so a sentence that says
 * nearly the same thing as an earlier one — usually in other words: a step ends "Then I pull out
 * its angle so we can swing it.", the next note begins "And a number for that angle, to drive the
 * swing." — is left out of the speech. It still shows in the transcript.
 */

/** Filler that says nothing about WHAT is being said. */
const STOP = new Set(
  "a an the and or but so then now next first also just this that these those it its it's here here's there there's i i'll i'm let let's me my we we'll our you your to of for in on at by with from up down out into onto over as is are be was will can could would should do does did have has get gets got going go make makes put puts one some all very little bit really okay ok great sure right well what how why which who when where".split(
    " ",
  ),
)

/** A word's rough stem, so "swing"/"swings"/"swinging" and "pin"/"pinned" match. */
function stem(w: string): string {
  return w
    .replace(/'s$/, "")
    .replace(/(ing|ed|es|s)$/, "")
    .replace(/(.)\1$/, "$1")
}

function contentWords(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9' ]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length > 1 && !STOP.has(w))
      .map(stem)
      .filter((w) => w.length > 1),
  )
}

/** How much of the shorter sentence's content the other one already said (0–1). */
export function overlap(a: string, b: string): number {
  const A = contentWords(a)
  const B = contentWords(b)
  // A one-word phrase ("the crank") says too little to count as a repeat.
  if (A.size < 2 || B.size < 2) return 0
  let common = 0
  for (const w of A) if (B.has(w)) common++
  return common / Math.min(A.size, B.size)
}

/** Whether two sentences say nearly the same thing. */
export function nearlySame(a: string, b: string): boolean {
  return overlap(a, b) >= 0.6
}

const sentences = (text: string) => text.match(/[^.!?]+[.!?]*/g)?.map((s) => s.trim()).filter(Boolean) ?? []

export class SpeechMemory {
  private said: string[] = []

  /**
   * Whether `text` repeats something already said: nearly the same as anything earlier, or —
   * right after something — half the same (the usual "announce, then announce again"), as long
   * as it has a few words of content (short phrases like "the crank" overlap by accident).
   */
  repeats(text: string): boolean {
    if (this.said.some((s) => nearlySame(s, text))) return true
    if (contentWords(text).size < 3) return false
    return this.said.slice(-2).some((s) => contentWords(s).size >= 3 && overlap(s, text) >= 0.5)
  }

  /** Everything said so far in this answer, in order. */
  all(): string[] {
    return [...this.said]
  }

  /** Remembers `text` as said. */
  add(text: string): void {
    if (text.trim()) this.said.push(text)
  }

  /** `text` minus the sentences that repeat what was already said (and remembers the rest). */
  fresh(text: string): string {
    const kept: string[] = []
    for (const s of sentences(text)) {
      if (this.repeats(s)) continue
      kept.push(s)
      this.add(s)
    }
    return kept.join(" ")
  }
}
