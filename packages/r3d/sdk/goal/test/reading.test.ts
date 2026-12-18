import { expect, test } from "bun:test"
import { blocksOf, need, reading } from "../src/packs/reading.ts"

type L = [number, number, number, number, string, number]
const line = (y: number, text: string, h = 48): L => [60, y, 420, h, text, 0.95]
const frames = (n: number, at: (t: number) => L[]) => Array.from({ length: n }, (_, i) => ({ h: 960, lines: at(i / 2) }))
const none = () => false

test("time to read: half a second, then 3 words a second", () => {
  expect(need(6)).toBeCloseTo(2.5)
})

test("a wordy card up for a second is an error; held long enough, it passes", () => {
  const card = [line(300, "How does your group do"), line(360, "Secret Santa this year?"), line(420, "Names in a hat or chaos")]
  const quick = blocksOf(frames(10, (t) => (t < 1 ? card : [])), 2, none)
  expect(quick.length).toBe(1)
  expect(quick[0].words).toBe(15)
  expect(reading(quick)[0].level).toBe("error")
  expect(reading(blocksOf(frames(16, (t) => (t < 6 ? card : [])), 2, none))).toEqual([])
})

test("a phone's screen and small print are texture: a warning that asks, never an error", () => {
  const screen = [line(40, "12:59", 18), line(300, "Awesome, your exchange is created! Invite everyone", 18)]
  const f = reading(blocksOf(frames(6, (t) => (t < 0.5 ? screen : [])), 2, none))
  expect(f.length).toBe(1)
  expect(f[0].level).toBe("warn")
  expect(f[0].says).toContain("texture")
})

test("a frame full of lines (a shelf of labels) is left out, and words said as they show are read with the voice", () => {
  const shelf = Array.from({ length: 9 }, (_, i) => line(100 + i * 80, `Body Butter Mango ${i}`))
  expect(blocksOf(frames(4, () => shelf), 2, none)).toEqual([])
  const heard = "so good I want to eat it".split(" ").map((t, i) => ({ text: t, start: 0.2 + i * 0.3, end: 0.45 + i * 0.3 }))
  expect(blocksOf(frames(4, (t) => (t < 0.5 ? [line(300, "SO GOOD I WANT TO EAT IT")] : [])), 2, none, heard)).toEqual([])
})

test("a render's manifest is read as the texts it drew: a three-line card's size is a line's, and its time is exact", async () => {
  const { readingFrames } = await import("../src/packs/reading.ts")
  const card = { text: "How does your group do Secret Santa this year? Names in a hat or chaos", ink: [60, 300, 900, 288], opacity: 1, lines: 3 }
  const frames = Array.from({ length: 60 }, (_, i) => ({ frame: i, text: [{ ...card, opacity: i < 30 ? 1 : 0.1 }] }))
  const own = readingFrames({ fps: 30, height: 1920, frames })!
  expect(own.rate).toBe(5)
  expect(own.frames[0].lines[0][3]).toBe(96)
  // up exactly a second (frames 0-29), gone once it fades below 0.2: 15 words in a second is an error
  const blocks = blocksOf(own.frames, own.rate, none)
  expect(blocks.length).toBe(1)
  expect(blocks[0].to - blocks[0].from).toBeCloseTo(1, 5)
  expect(reading(blocks)[0].level).toBe("error")
  // fine print a line 24 px tall is texture: a warning that asks
  const fine = { text: "Terms apply. See site for details on the offer and its dates", ink: [60, 1800, 600, 24], opacity: 1, lines: 1 }
  const small = readingFrames({ fps: 30, height: 1920, frames: Array.from({ length: 60 }, (_, i) => ({ frame: i, text: i < 15 ? [fine] : [] })) })!
  const f = reading(blocksOf(small.frames, small.rate, none))
  expect(f.length).toBe(1)
  expect(f[0].level).toBe("warn")
  expect(f[0].says).toContain("texture")
})
