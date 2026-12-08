// The hook and air-gap packs, and @beiming-raea/video's tighten() they point to (11-30, Shane): no dead air before the first
// word, tight gaps in the hook, and a cut that only ever lands between words.
import { expect, test } from "bun:test"
import { hookAndGaps } from "../src/packs/hook.ts"
import { airGaps, tighten } from "../../video/src/airgaps.ts"

const W = (spec: [string, number, number][]) => spec.map(([text, start, end]) => ({ text, start, end }))
/** levels every 10 ms: `on` dB inside the words, `off` between them */
const levels = (words: { start: number; end: number }[], secs: number, on = -18, off = -50) =>
  Array.from({ length: Math.ceil(secs * 100) }, (_, i) => (words.some((w) => i / 100 >= w.start && i / 100 < w.end) ? on : off))

test("Voted's opening: 1.5 s of a silent whiteboard before the first word is dead air", () => {
  const words = W([["Do", 1.54, 1.6], ["you", 1.6, 1.76], ["use", 1.76, 2.0], ["Elfster?", 2.0, 2.46]])
  const { hook } = hookAndGaps(words, levels(words, 4))
  expect(hook).toHaveLength(1)
  expect(hook[0].level).toBe("error")
  expect(hook[0].says).toMatch(/1\.5 s of dead air/)
})

test("a cut that talks from its first frame has no hook finding; sound under a late first word is only a warning", () => {
  const now = W([["Every", 0.08, 0.3], ["friend", 0.3, 0.6], ["group", 0.6, 0.9]])
  expect(hookAndGaps(now, levels(now, 2)).hook).toEqual([])
  const late = W([["So", 1.2, 1.4], ["good", 1.4, 1.7], ["really", 1.7, 2.0]])
  const db = levels(late, 3).map((d, i) => (i < 120 ? -20 : d)) // a song's first beat under the opening
  expect(hookAndGaps(late, db).hook[0].level).toBe("warn")
})

test("gaps: tight in the hook, only long ones after it", () => {
  const words = W([["I", 0.0, 0.2], ["use", 0.8, 1.0], ["it", 1.35, 1.5], ["every", 5.0, 5.3], ["Christmas", 6.5, 7.0], ["really", 7.3, 7.6]])
  const { gaps } = hookAndGaps(words, levels(words, 8))
  expect(gaps.map((g) => [g.level, +g.at.toFixed(1)])).toEqual([["error", 0.2], ["warn", 1.0], ["error", 1.5], ["warn", 5.3]])
})

test("tighten() cuts only between words, leaves a pad on each, and the lead-in down to a pad", () => {
  const words = W([["Do", 1.54, 1.6], ["you", 1.6, 1.76], ["use", 1.76, 2.0], ["Elfster?", 2.0, 2.46], ["I", 3.4, 3.5], ["do", 3.5, 3.7]])
  const { keep, cuts } = tighten(words)
  expect(cuts[0]).toEqual({ from: 0, to: 1.46 })
  // every word lies whole inside what's kept
  for (const w of words) expect(keep.some((k) => k.from <= w.start - 0.079 && k.to >= w.end + 0.079 - 1e-9 || (k.from <= w.start && k.to >= w.end))).toBe(true)
  // the 0.94 s gap after "Elfster?" (past the 3 s hook? no: it starts at 2.46) is left at the hook's 0.16 s
  const left = airGaps(words).find((g) => g.after === "Elfster?")!
  const taken = cuts.filter((c) => c.from >= left.from && c.to <= left.to).reduce((n, c) => n + c.to - c.from, 0)
  expect(+(left.seconds - taken).toFixed(2)).toBe(0.16)
})

test("tighten() with levels never cuts where it's still loud: a word the transcript ended early stays whole", () => {
  // "gifts" is heard to 2.3 s but the transcript ends it at 2.0
  const words = W([["buy", 1.0, 1.4], ["gifts", 1.5, 2.0], ["now", 3.0, 3.3]])
  const db = levels(W([["buy", 1.0, 1.4], ["gifts", 1.5, 2.3], ["now", 3.0, 3.3]]), 4)
  const { cuts } = tighten(words, { levels: db, lead: false })
  const c = cuts.find((x) => x.from > 2)!
  expect(c.from).toBeGreaterThanOrEqual(2.3)
  expect(c.to).toBeLessThanOrEqual(3.0)
})
