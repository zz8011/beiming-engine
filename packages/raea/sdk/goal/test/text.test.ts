import { test, expect } from "bun:test"
import { quote, wellFormed } from "../src/text.ts"
import { collapse } from "../src/run.ts"

test("a quote never splits an emoji, and a half character is replaced (12-05, Dutch run 9)", () => {
  const s = "Asking NYC dogs what they really think 🐶🐶 about it"
  const q = quote(s, 40)
  expect(q).toBe("Asking NYC dogs what they really think 🐶...")
  expect(wellFormed(q)).toBe(q)
  const half = s.slice(0, 40) // the first half of 🐶
  expect(wellFormed(half).endsWith("�")).toBe(true)
  expect(new TextDecoder().decode(new TextEncoder().encode(wellFormed(half)))).toBe(wellFormed(half))
  expect(quote("short", 40)).toBe("short")
  expect(collapse([{ goal: null, check: "place", file: "a.mp4", level: "error", says: half, seconds: [1, 2], fix: null, by: "beiming-raea" }] as never)).toHaveLength(1)
})
