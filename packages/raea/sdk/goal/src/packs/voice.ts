// The voice pack (11-30, Shane: "we should be checking audio if its too quiet for dialogue or what is supposed to be
// primary"): whether the dialogue is on top in the export as it was mixed, measured on the export itself. The sound pack
// levels each line from its source take and the edit's gains, before the mix: ducking, the limiter and the loudness pass
// all come after it, and a line that's even in the edit can sink in the mix.
//
//   on top: the speech (the words pass's words, every 10 ms inside them) against what's under it in the gaps between
//     words while people are talking (music, effects, the street): under 6 dB above it is an error (the bed is as loud
//     as the voice), under 10 dB a warning.
//   even: each line (words with less than 0.7 s between them) against the export's typical line: 6 dB or more quieter
//     is an error (a line too quiet to follow that a transcriber still hears), 4 dB a warning.
import { check, found } from "beiming-raea/check"
import type { FileFacts } from "../facts.ts"
import type { Word } from "../media.ts"
import { quote } from "../text.ts"

export type Finding = { level: "error" | "warn"; kind: "buried" | "quiet"; at: number; says: string }

/** the speech's level over what's under it (dB): under ON_TOP_ERROR an error, under ON_TOP_WARN a warning */
export const ON_TOP_ERROR = 6
export const ON_TOP_WARN = 10
/** a line this far under the typical line (dB) */
export const QUIET_ERROR = 6
export const QUIET_WARN = 4
/** words this close together are one line (s) */
const LINE_GAP = 0.7
/** a gap between words counts as the bed from this far after a word to this far before the next (s): the word's tail
 *  and breath are left out */
const CLEAR = 0.12
/** a gap shorter than this is too short to read the bed in (s) */
const GAP_MIN = 0.2
/** the bed is judged only on this many gaps between words, this many 10 ms frames of them in all */
const BED_GAPS = 3
const BED_FRAMES = 100
/** the level a span is read at: its loud end (this percentile of its 10 ms frames), so pauses inside words don't count */
const Q = 0.8

const pct = (xs: number[], q: number) => {
  if (!xs.length) return -100
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor(q * s.length))]
}
const frames = (db: number[], a: number, b: number) => db.slice(Math.max(0, Math.floor(a * 100)), Math.min(db.length, Math.ceil(b * 100)))

/** the lines: words with under LINE_GAP between them */
export function linesOf(heard: Word[]): Word[][] {
  const out: Word[][] = []
  for (const w of heard) {
    const last = out[out.length - 1]
    if (last && w.start - last[last.length - 1].end < LINE_GAP) last.push(w)
    else out.push([w])
  }
  return out
}

/** the speech against the bed under it, and each line against the typical line */
export function voice(db: number[], heard: Word[]): Finding[] {
  if (heard.length < 4) return []
  const out: Finding[] = []
  const speech: number[] = []
  for (const w of heard) speech.push(...frames(db, w.start, w.end))
  const bed: number[] = []
  let gaps = 0
  const lines = linesOf(heard)
  // the gaps inside lines and between lines close together: what's under the talking, not the end card's music
  for (let k = 1; k < heard.length; k++) {
    const a = heard[k - 1].end + CLEAR
    const b = heard[k].start - CLEAR
    if (b - a >= GAP_MIN && b - a < 2.5) { bed.push(...frames(db, a, b)); gaps++ }
  }
  const S = pct(speech, Q)
  // enough of the bed to judge: a tightly cut take has few gaps, and one of them is often still a hum or a breath
  // (11-30: Body Shop's host hook read 1.5 dB off a single 0.34 s gap between two "Mmm"s)
  if (gaps >= BED_GAPS && bed.length >= BED_FRAMES) {
    const B = pct(bed, Q)
    const over = S - B
    if (over < ON_TOP_WARN) out.push({ level: over < ON_TOP_ERROR ? "error" : "warn", kind: "buried", at: heard[0].start, says: `the dialogue is only ${over.toFixed(1)} dB above what's under it between words (music, effects, the street): it should be ${ON_TOP_WARN} dB or more on top. Duck the music further under the voice, or lift the voice` })
  }
  const lv = lines.map((l) => ({ l, db: pct(frames(db, l[0].start, l[l.length - 1].end), Q) }))
  const typical = pct(lv.map((x) => x.db), 0.5)
  for (const { l, db: d } of lv) {
    const under = typical - d
    if (under < QUIET_WARN || l.length < 2) continue
    const text = l.map((w) => w.text).join(" ")
    out.push({ level: under >= QUIET_ERROR ? "error" : "warn", kind: "quiet", at: l[0].start, says: `"${quote(text, 57)}" at ${l[0].start.toFixed(1)} s is ${under.toFixed(1)} dB quieter than the other lines: lift it about ${under.toFixed(0)} dB so it's heard like the rest` })
  }
  return out.sort((a, b) => a.at - b.at)
}

export default check<FileFacts>(
  { id: "voice", text: "the dialogue on top of the mix in the export, every line as loud as the others", over: "file", at: ["render", "publish", "done"], needs: ["words", "levels"] },
  async (f) => {
    if (!f.made || (f.kind !== "video" && f.kind !== "audio")) return
    const heard = await f.words()
    if (!heard.length) return
    for (const x of voice(f.levels().db, heard)) found({ level: x.level, says: x.says, seconds: x.at })
  },
)
