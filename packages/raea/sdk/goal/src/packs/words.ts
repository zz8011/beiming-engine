// The words pack (docs/goal.feature MK37; the box's words check of 11-25): whether an export says what its cut meant
// it to, word by word. beiming-raea hears the export (beiming-raea words; the farm's Whisper on a box) and holds it to the lines its cut
// should say, OUT.lines.txt beside it: a word missing or cut short is an error; a word heard differently, speech fading
// under a crossfade, or a word running into the first or last frame is a warning (Shane, 11-25: "cuts where it applies
// crossfades on audio that make it so you can't hear it, and cuts where it will cut early over someone speaking").
// With no lines beside it, only the fades and the edges are held.
import { existsSync, readFileSync } from "node:fs"
import { check, found } from "beiming-raea/check"
import type { FileFacts } from "../facts.ts"
import { stem, type Word } from "../media.ts"

export type Finding = { level: "error" | "warn" | "note"; kind: "missing" | "clipped" | "changed" | "faded" | "edge" | "extra"; at: number | null; says: string }

/** a word as it's compared: lower case, letters and digits only ("$1,000." and "1000" are the same word) */
export const norm = (w: string) => w.toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}]+/gu, "")

/** the lines' words and the heard words aligned (longest common subsequence), as pairs: [expected index | -1, heard index | -1] */
export function align(want: string[], heard: string[]): [number, number][] {
  const n = want.length
  const m = heard.length
  const L = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1))
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = want[i] === heard[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1])
  const out: [number, number][] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (want[i] === heard[j]) out.push([i++, j++])
    // a word for a word costs the alignment nothing: kept side by side, so a word heard cut short reads as one
    else if (L[i + 1][j + 1] === L[i][j]) out.push([i++, -1], [-1, j++])
    else if (L[i + 1][j] >= L[i][j + 1]) out.push([i++, -1])
    else out.push([-1, j++])
  }
  while (i < n) out.push([i++, -1])
  while (j < m) out.push([-1, j++])
  return out
}

/** one heard word is the other cut short: "test" for "tests", "abl" for "able" (three letters at least) */
const cutShort = (want: string, got: string) => got.length >= 2 && got.length < want.length && (want.startsWith(got) || want.endsWith(got))

/** the expected lines against what was heard */
export function compare(lines: string, heard: Word[]): Finding[] {
  const wantRaw = lines.split(/\s+/).filter((w) => norm(w))
  const want = wantRaw.map(norm)
  const got = heard.map((w) => norm(w.text))
  const pairs = align(want, got)
  const out: Finding[] = []
  // a missing word next to an extra one is one word heard differently (or cut short): pair them up
  for (let k = 0; k < pairs.length; k++) {
    const [i, j] = pairs[k]
    if (i >= 0 && j >= 0) continue
    const next = pairs[k + 1]
    if (i >= 0 && next && next[0] < 0 && next[1] >= 0) {
      const h = heard[next[1]]
      out.push(cutShort(want[i], got[next[1]]) ? { level: "error", kind: "clipped", at: h.start, says: `"${wantRaw[i]}" is cut short: heard "${h.text}" at ${h.start.toFixed(2)} s. Move the cut into the gap after the word` } : { level: "warn", kind: "changed", at: h.start, says: `"${wantRaw[i]}" heard as "${h.text}" at ${h.start.toFixed(2)} s: listen there; if the word is clipped or muddied, fix the cut` })
      k++
      continue
    }
    if (i < 0 && next && next[0] >= 0 && next[1] < 0) {
      const h = heard[j]
      out.push(cutShort(want[next[0]], got[j]) ? { level: "error", kind: "clipped", at: h.start, says: `"${wantRaw[next[0]]}" is cut short: heard "${h.text}" at ${h.start.toFixed(2)} s. Move the cut into the gap after the word` } : { level: "warn", kind: "changed", at: h.start, says: `"${wantRaw[next[0]]}" heard as "${h.text}" at ${h.start.toFixed(2)} s: listen there; if the word is clipped or muddied, fix the cut` })
      k++
      continue
    }
    if (i >= 0) {
      // where it should have been: after the last word heard before it
      const before = pairs.slice(0, k).reverse().find((p) => p[1] >= 0)
      const at = before ? heard[before[1]].end : 0
      out.push({ level: "error", kind: "missing", at, says: `"${wantRaw[i]}" isn't heard (expected near ${at.toFixed(2)} s): a cut, a fade or the mix took it` })
    } else out.push({ level: "note", kind: "extra", at: heard[j].start, says: `"${heard[j].text}" at ${heard[j].start.toFixed(2)} s isn't in the lines` })
  }
  return out
}

/** speech that fades under a crossfade: inside the heard words, a run of 120 ms or more at least 14 dB under the speech's
 *  own median, that comes back up within the same word or the next (a fade out and in across a cut). And a word running
 *  into the first or last 40 ms of the piece, which is speech cut by the piece's own edge */
export function fades(db: number[], heard: Word[], seconds: number): Finding[] {
  const inside: number[] = []
  for (const w of heard) for (let f = Math.floor(w.start * 100); f < Math.min(db.length, Math.ceil(w.end * 100)); f++) inside.push(db[f])
  if (inside.length < 20) return []
  const median = [...inside].sort((a, b) => a - b)[Math.floor(inside.length / 2)]
  const out: Finding[] = []
  const quiet = (f: number) => db[f] < median - 14
  let lastAt = -9
  for (let n = 0; n < heard.length; n++) {
    const w = heard[n]
    const a = Math.floor(w.start * 100)
    const b = Math.min(db.length, Math.ceil(w.end * 100))
    // a dip that comes back up inside the word: a fade out and in across a join. One that runs on to the word's end is
    // the word trailing off (Whisper's spans take in the quiet after a word), not a fade
    let run = 0
    let deepest = 0
    for (let f = a; f < b; f++) {
      if (quiet(f)) {
        run++
        deepest = Math.max(deepest, median - db[f])
        continue
      }
      if (run >= 12 && db[f] > median - 8 && f / 100 - lastAt > 1) {
        lastAt = f / 100
        out.push({ level: "warn", kind: "faded", at: (f - run) / 100, says: `"${w.text}" at ${w.start.toFixed(2)} s dips ${deepest.toFixed(0)} dB under the speech for ${run * 10} ms and comes back: a crossfade or fade over speech? Dialogue joins are hard cuts in the gap between words, with fades of 20 ms at most` })
      }
      run = 0
      deepest = 0
    }
  }
  const first = heard[0]
  const last = heard[heard.length - 1]
  // Whisper puts a first word at 0 whether or not it's cut: only a sound already at speech level on the first (or last)
  // 30 ms is speech the edge cut into
  const loud = (fs: number[]) => fs.length > 0 && fs.every((f) => db[f] !== undefined && db[f] > median - 8)
  const n0 = db.length
  if (first && first.start < 0.04 && loud([0, 1, 2])) out.push({ level: "warn", kind: "edge", at: 0, says: `the first word "${first.text}" starts on the first frame: is its start cut off?` })
  if (last && seconds - last.end < 0.04 && loud([n0 - 3, n0 - 2, n0 - 1])) out.push({ level: "warn", kind: "edge", at: last.end, says: `the last word "${last.text}" runs to the last frame: is its end cut off?` })
  return out
}

/** the lines a file's cut should say: OUT.lines.txt beside it */
export const linesOf = (abs: string) => [`${stem(abs)}.lines.txt`, `${abs}.lines.txt`].find(existsSync) ?? null

export default check<FileFacts>(
  { id: "words", text: "every word a cut's lines say is heard whole in its export, none faded under a crossfade", over: "file", at: ["render", "publish", "done"], needs: ["words", "levels"] },
  async (f) => {
    if (!f.made || (f.kind !== "video" && f.kind !== "audio")) return
    const heard = await f.words()
    if (!heard.length) return
    const lines = linesOf(f.abs)
    const l = f.levels()
    const out = [...(lines ? compare(readFileSync(lines, "utf8"), heard) : []), ...fades(l.db, heard, f.seconds ?? heard[heard.length - 1].end)]
    for (const x of out.sort((a, b) => (a.at ?? 0) - (b.at ?? 0))) found({ level: x.level, says: x.says, seconds: x.at ?? undefined })
  },
)
