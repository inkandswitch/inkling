/**
 * Notes: what agents have learned about how Inkling works (gestures that do or don't
 * do what you'd guess, tricks for building things), kept in this browser's
 * localStorage and read at the start of every run — so knowledge accumulates instead of
 * being re-derived. Separate objects, upserted by topic.
 */
export interface Note {
  topic: string
  text: string
  author?: string
  when?: string
}

const LOCAL_KEY = "inklingTalkAndDraw.notes"

/**
 * Starting notes every device gets once (merged into its notes; see readNotes). None for now:
 * each device's agent writes its own as it learns.
 */
export const SEED_NOTES: Note[] = []

function storage(): Storage | null {
  try {
    return window.localStorage
  } catch {
    return null
  }
}

/** Bump when SEED_NOTES gains notes every device should get once. */
const SEEDS_VERSION = "2026-12-01c"
const SEEDED_KEY = "inklingTalkAndDraw.notesSeeded"

export function readNotes(): Note[] {
  try {
    const s = storage()
    const saved = s?.getItem(LOCAL_KEY)
    let list: Note[] = saved == null ? [] : JSON.parse(saved)
    if (!Array.isArray(list)) list = []
    list = list.filter((n) => n && typeof n.topic === "string")
    // Merge the starting notes in once per device (keeping any note with the same topic), so a
    // device whose agent already saved notes still gets them, and a forgotten one stays forgotten.
    if (s && s.getItem(SEEDED_KEY) !== SEEDS_VERSION) {
      const have = new Set(list.map((n) => n.topic))
      list = [...SEED_NOTES.filter((n) => !have.has(n.topic)).map((n) => ({ ...n })), ...list]
      s.setItem(LOCAL_KEY, JSON.stringify(list))
      s.setItem(SEEDED_KEY, SEEDS_VERSION)
    }
    return list
  } catch {
    return []
  }
}

export function rememberNote(topic: string, text: string, author?: string): number {
  const n: Note = { topic, text, author: author ?? "", when: new Date().toISOString() }
  const list = readNotes().filter((x) => x.topic !== topic)
  list.push(n)
  storage()?.setItem(LOCAL_KEY, JSON.stringify(list))
  return list.length
}

export function forgetNote(topic: string): boolean {
  const list = readNotes()
  const rest = list.filter((x) => x.topic !== topic)
  storage()?.setItem(LOCAL_KEY, JSON.stringify(rest))
  return rest.length !== list.length
}

/** The notes as the model reads them in its first turn. */
export function formatNotes(notes: readonly Note[]): string {
  if (notes.length === 0) {
    return "Notes about Inkling from earlier runs: none yet. Record what you learn (see the remember tool)."
  }
  const lines = notes.map((n) => `- ${n.topic}: ${n.text}${n.when ? ` (${n.when.slice(0, 10)})` : ""}`)
  return `Notes about Inkling, written by earlier agent runs. Trust them, but fix any that turn out wrong:\n${lines.join("\n")}`
}
