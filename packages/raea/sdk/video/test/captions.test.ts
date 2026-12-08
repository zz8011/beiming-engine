// <Captions>'s grouping (beiming-raea docs/check.feature: captions built in): what's on screen at each frame.
import { expect, test } from "bun:test"
import { captionAt, groupWords } from "../src/captions"

const w = (text: string, from: number, to: number) => ({ text, from, to })
const said = [w("So", 0, 6), w("it", 7, 10), w("draws", 11, 20), w("names,", 21, 30), w("free", 31, 40), w("fun", 60, 70)]

test("a caption holds up to 3 words, and breaks at punctuation and at a pause", () => {
  expect(groupWords(said).map((g) => g.map((x) => x.text).join(" "))).toEqual(["So it draws", "names,", "free", "fun"])
})

test("a caption shows from its first word until the next starts, or a moment after its last word, and never between", () => {
  const g = groupWords(said)
  expect(captionAt(g, 0)).toBe(0)
  expect(captionAt(g, 20)).toBe(0)
  expect(captionAt(g, 21)).toBe(1)
  // a pause: the caption leaves 8 frames after its last word, so nothing is captioned over silence
  expect(captionAt(g, 47)).toBe(2)
  expect(captionAt(g, 50)).toBe(-1)
  expect(captionAt(g, 61)).toBe(3)
})
