import { expect, test } from "bun:test"
import { captionsOf, compare, fit, letters, uncaptioned } from "../src/packs/captions.ts"
import { voice } from "../src/packs/voice.ts"

// what the reader saw, two frames a second: phrase captions in one row (y 120 of 960), as Elfster's cut 1 had them
const w = (text: string, start: number, end: number) => ({ text, start, end })
const said = "Everyone has a fake I love it face when they get a bad gift. How bad is yours? Thanks. Oh my, like how did you know? Now I know for sure, okay, this is what they wanted, and everyone's happy."
  .split(" ").map((t, i) => w(t, 0.2 + i * 0.3, 0.45 + i * 0.3))
const at = (t: number) => said.find((x) => x.start <= t && x.end >= t)
const shownLines: [number, number, string][] = [
  [0.1, 1.4, "Everyone has a fake"], [1.4, 2.6, "'I love it' face"], [2.6, 3.8, "for a bad gift."], [3.8, 5.0, "How bad is yours?"],
  [5.0, 5.9, "Oh, thanks!"], [5.9, 7.1, "Oh my god,"], [7.1, 8.6, "like, how did you know?"], [8.6, 9.6, "Now I know for sure"],
  [9.6, 11.4, "what they wanted,"], [11.4, 12.6, "and everyone's happy."],
]
const frames = Array.from({ length: 27 }, (_, i) => {
  const t = i / 2
  const l = shownLines.find(([a, b]) => t >= a && t < b)
  return { h: 960, lines: l ? [[60, 110, 420, 26, l[2], 0.95] as [number, number, number, number, string, number]] : [] }
})

test("a caption is fitted to the stretch of speech it says", () => {
  expect(fit("forabadgift", letters("when they get a bad gift")).dist).toBe(3)
  // a badge in capitals that echoes the line ("BODY BUTTER · UP TO 96") is held to the stricter fit (0.3), and misses it
  expect(fit("bodybutterupto96", letters("body butter delivers up to 96 hours")).dist / 16).toBeGreaterThan(0.3)
})

test("captions that change or drop words are found; the same words pass", () => {
  void at
  const shown = captionsOf(frames, 2, said)
  expect(shown.length).toBeGreaterThanOrEqual(8)
  const f = compare(shown, said)
  // "for" stands in for "get", "god" was never said
  expect(f.some((x) => x.kind === "shown" && x.says.includes("god"))).toBe(true)
  // "when they" (before "get"), and "okay, this is" between captioned words, are dropped
  expect(f.some((x) => x.kind === "dropped" && x.level === "error" && x.says.includes("okay, this is"))).toBe(true)
  // captions that say exactly what's said find nothing
  const exact = said.reduce<[number, number, string][]>((a, x, i) => (i % 4 === 0 ? [...a, [x.start, said[Math.min(i + 3, said.length - 1)].end, said.slice(i, i + 4).map((y) => y.text).join(" ")]] : a), [])
  const fr2 = Array.from({ length: 27 }, (_, i) => {
    const t = i / 2
    const l = exact.find(([a, b]) => t >= a && t < b)
    return { h: 960, lines: l ? [[60, 110, 420, 26, l[2], 0.95] as [number, number, number, number, string, number]] : [] }
  })
  expect(compare(captionsOf(fr2, 2, said), said).filter((x) => x.level === "error")).toEqual([])
})

test("hook text alone isn't a caption track", () => {
  const hook = Array.from({ length: 27 }, (_, i) => ({ h: 960, lines: i < 6 ? [[60, 110, 420, 26, "Everyone has a fake 'I love it' face", 0.95] as [number, number, number, number, string, number]] : [] }))
  expect(captionsOf(hook, 2, said)).toEqual([])
})

test("the voice pack: dialogue on top of the mix, every line even", () => {
  const words = Array.from({ length: 25 }, (_, i) => w("word", 0.2 + i * 0.8, 0.5 + i * 0.8))
  // speech at -20 dB, the bed between words at -40: 20 dB on top, nothing found
  const level = (bed: number, quietFrom = 99) => Array.from({ length: 2100 }, (_, f) => {
    const t = f / 100
    const inWord = words.some((x) => t >= x.start && t < x.end)
    return inWord ? (t >= quietFrom ? -29 : -20) : bed
  })
  expect(voice(level(-40), words)).toEqual([])
  // the bed at -24 between words: 4 dB on top, buried
  expect(voice(level(-24), words).some((x) => x.kind === "buried" && x.level === "error")).toBe(true)
  // a line 9 dB quieter than the rest (words 15 on are one line with no gap > 0.7 s: all of them here, so split a line)
  const two = [...words.slice(0, 20), ...words.slice(20).map((x) => ({ ...x, start: x.start + 1, end: x.end + 1 }))]
  const lv = Array.from({ length: 2300 }, (_, f) => {
    const t = f / 100
    const x = two.find((y) => t >= y.start && t < y.end)
    return x ? (two.indexOf(x) >= 20 ? -29 : -20) : -45
  })
  const third = [...two, ...words.slice(0, 10).map((x) => ({ ...x, start: x.start + 23, end: x.end + 23 }))]
  const lv3 = [...lv, ...Array.from({ length: 600 }, (_, f) => (third.slice(40).some((y) => (2300 + f) / 100 >= y.start && (2300 + f) / 100 < y.end) ? -20 : -45))]
  expect(voice(lv3, third).some((x) => x.kind === "quiet" && x.level === "error")).toBe(true)
})

test("captions are a must: a cut that talks with only a text hook up fails, a bare stretch fails, captioned talking passes", () => {
  // Elfster's 2 AM cut: a text hook over the open, no captions after it
  const hook = Array.from({ length: 27 }, (_, i) => ({ h: 960, lines: i < 6 ? [[60, 110, 420, 26, "POV: it's 2 AM and you're still guessing gifts", 0.95] as [number, number, number, number, string, number]] : [] }))
  const none = uncaptioned(captionsOf(hook, 2, said), said)
  expect(none.map((x) => [x.kind, x.level])).toEqual([["uncaptioned", "error"]])
  expect(none[0].says).toMatch(/^no captions over the talking/)
  // a track with gaps: captioned to 7 s, then 5 s bare (an error); a 2 s gap earlier is about a second once the caption
  // around it counts its own words' edges, under the warning
  const track = shownLines.filter(([a]) => a < 7.1 && (a < 3.8 || a >= 5.9)).map(([from, to, text]) => ({ text, key: letters(text), from, to, y: 0.12 }))
  const bare = uncaptioned(track, said)
  expect(bare.map((x) => [x.level, Math.floor(x.at)])).toEqual([["error", 7]])
  // every line captioned (and a hook beside them is fine): nothing
  expect(uncaptioned(captionsOf(frames, 2, said), said)).toEqual([])
  // a hook alone over the opening, captions after it (the brief's "never both" as one frame): nothing
  const hookThenCaps = frames.map((f, i) => (i / 2 < 2.6 ? { h: 960, lines: [[60, 300, 420, 26, "POV: the gift you pretend to love", 0.95] as [number, number, number, number, string, number]] } : f))
  const hookUp = (t: number) => t < 2.6
  expect(uncaptioned(captionsOf(hookThenCaps, 2, said), said, hookUp)).toEqual([])
  // text up all through doesn't stand in for captions after the opening
  expect(uncaptioned(track, said, () => true).map((x) => x.level)).toEqual(["error"])
  // a cut with hardly any talking needs none
  expect(uncaptioned([], said.slice(0, 4))).toEqual([])
})

test("a caption the takes' own words say passes, though a second hearing of the export wrote it otherwise (12-05, run 11)", () => {
  const shown = captionsOf(frames, 2, said)
  // the export heard again has no "god" after "my,"; the take's own words, placed where the edit plays them, do
  const placed = said.map((x) => (x.text === "my," ? { ...x, text: "my, god" } : x))
  expect(compare(shown, said).some((x) => x.kind === "shown" && x.says.includes("god"))).toBe(true)
  expect(compare(shown, said, placed).some((x) => x.kind === "shown" && x.says.includes("god"))).toBe(false)
  // a word in neither is still found
  expect(compare(shown, said, said).some((x) => x.kind === "shown" && x.says.includes("god"))).toBe(true)
})

test("words said but uncaptioned that the take's own words have captioned are a second hearing's, not a fault (12-05, run 11)", () => {
  const shown = captionsOf(frames, 2, said)
  // the export heard again inserts words where the take's own words, which the captions follow, have none
  const again = said.flatMap((x) => (x.text === "know?" ? [x, { ...x, text: "sleep with Paul", start: x.end + 0.01, end: x.end + 0.2 }] : [x]))
  expect(compare(shown, said, said).filter((x) => x.kind === "dropped" && x.says.includes("okay, this is")).length).toBe(1)
  // "okay, this is" is in the take's words too: still a fault
  expect(compare(shown, again, said).some((x) => x.kind === "dropped" && x.says.includes("okay, this is"))).toBe(true)
})
