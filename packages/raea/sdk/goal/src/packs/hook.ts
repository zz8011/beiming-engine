// The hook and air-gap packs (11-30, Shane), on the export's own words and levels.
//
//   hook: the first seconds have sound and picture working together. Elfster's Voted cut opened on 1.5 s of whiteboard
//     with nothing said (-27 dB): "a whiteboard people will read as the hook ... that's not a hook, a hook really should
//     have audio and video stimulation". The first word later than LEAD_ERROR into the cut, with nothing loud under the
//     opening either, is an error; later than LEAD_WARN, a warning. Sound alone (a hit, a song's first beat) under a
//     wordless opening is a warning, to be decided, not an error.
//   airgaps: the silences between words. "Measuring and cutting air gaps ... especially in a hook ... for social media
//     content or ads, especially if it is at all trying to look organic." In the hook's first HOOK seconds a gap over
//     HOOK_ERROR is an error and over HOOK_WARN a warning; later, one over BODY_WARN is a warning. The fix is beiming-raea's
//     tighten() (@beiming-raea/video airgaps), which cuts only between words and never into one.
import { check, found } from "beiming-raea/check"
import type { FileFacts } from "../facts.ts"
import { airGaps } from "../../../video/src/airgaps.ts"

/** the first word this late (s): an error with a quiet opening, a warning */
export const LEAD_ERROR = 1.0
export const LEAD_WARN = 0.5
/** the opening counts as carrying sound when its loud end is within this of the speech's (dB) */
const OPENING_LOUD = 10
/** the hook's seconds, and the gaps held in them (s) */
export const HOOK = 3
export const HOOK_ERROR = 0.5
export const HOOK_WARN = 0.3
/** a gap this long after the hook (s): a warning */
export const BODY_WARN = 0.8

const pct = (xs: number[], q: number) => {
  if (!xs.length) return -100
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor(q * s.length))]
}

export type HookFinding = { level: "error" | "warn"; at: number; says: string }

/** the opening and the gaps, from the words heard and the levels every 10 ms */
export function hookAndGaps(words: { text: string; start: number; end: number }[], db: number[]): { hook: HookFinding[]; gaps: HookFinding[] } {
  const hook: HookFinding[] = []
  const gaps: HookFinding[] = []
  if (words.length < 3) return { hook, gaps }
  const first = words[0].start
  const speech = pct(words.flatMap((w) => db.slice(Math.floor(w.start * 100), Math.ceil(w.end * 100))), 0.8)
  const opening = pct(db.slice(0, Math.max(1, Math.floor(first * 100))), 0.8)
  const loud = opening > speech - OPENING_LOUD
  if (first > LEAD_WARN + 0.005) {
    const level = first > LEAD_ERROR && !loud ? "error" : "warn"
    hook.push({
      level,
      at: 0,
      says: loud
        ? `the first word comes ${first.toFixed(1)} s in, over sound alone (${opening.toFixed(0)} dB against the speech's ${speech.toFixed(0)}): a hook has words and picture together from the first frame, so open on the first line unless the sound is the hook`
        : `${first.toFixed(1)} s of dead air before the first word ("${words[0].text}"), the opening ${(speech - opening).toFixed(0)} dB under the speech: a hook has sound and picture working together from the first frame. Open on the first line (cut the silent lead-in, or have the line land over the opening shot); a sign or a board people are meant to read is not a hook`,
    })
  }
  for (const g of airGaps(words.map((w) => ({ text: w.text, start: w.start, end: w.end })), HOOK)) {
    if (g.from === 0) continue // the lead-in is the hook pack's
    const inHook = g.from < HOOK
    const over = (x: number) => g.seconds > x + 0.005 // a transcript's times land on 10 ms steps
    const level = inHook ? (over(HOOK_ERROR) ? "error" : over(HOOK_WARN) ? "warn" : null) : over(BODY_WARN) ? "warn" : null
    if (!level) continue
    gaps.push({ level, at: g.from, says: `${g.seconds.toFixed(2)} s of air between "${g.after}" and "${g.before}" at ${g.from.toFixed(1)} s${inHook ? " in the hook" : ""}: tighten it to about ${inHook ? 0.15 : 0.25} s with tighten() (beiming-raea's air-gap cut: between words only, never into one), unless the pause is the beat` })
  }
  return { hook, gaps }
}

export const hookPack = check<FileFacts>(
  { id: "hook", text: "the hook opens on words and picture together, no dead air", over: "file", at: ["render", "publish", "done"], needs: ["words", "levels"] },
  async (f) => {
    if (!f.made || f.kind !== "video") return
    const heard = await f.words()
    for (const x of hookAndGaps(heard, f.levels().db).hook) found({ level: x.level, says: x.says, seconds: x.at })
  },
)

export const airgapsPack = check<FileFacts>(
  { id: "airgaps", text: "no air between words: tight in the hook, no long pause after", over: "file", at: ["render", "publish", "done"], needs: ["words", "levels"] },
  async (f) => {
    if (!f.made || f.kind !== "video") return
    const heard = await f.words()
    for (const x of hookAndGaps(heard, f.levels().db).gaps) found({ level: x.level, says: x.says, seconds: x.at })
  },
)
