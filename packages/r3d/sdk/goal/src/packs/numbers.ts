// Numbers said in words, as a caption writes them: 12-05, Dutch run 9, "it's twenty four seven" was captioned "24-7"
// and the captions check called "247" a word that isn't said. Runs of number words become one word in digits, each
// number its own ("twenty four seven" is 24 and 7), so a caption in digits and one in words both match what's heard.
import type { Word } from "../media.ts"

const UNITS: Record<string, number> = { zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19 }
const TENS: Record<string, number> = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 }
const SCALES: Record<string, number> = { hundred: 100, thousand: 1000, million: 1_000_000 }

const bare = (s: string) => s.toLowerCase().replace(/[^a-z]/g, "")
/** a word that is a number or part of one ("twenty-four" counts as two) */
const parts = (s: string) => s.toLowerCase().split(/[-\s]+/).map((p) => p.replace(/[^a-z]/g, "")).filter(Boolean)
const isNum = (p: string) => p in UNITS || p in TENS || p in SCALES

/** the numbers a run of number words says, each in digits: ["twenty","four","seven"] -> ["24","7"] */
export function numbersOf(ps: string[]): string[] {
  const out: string[] = []
  let total = 0
  let cur = 0
  let last: "unit" | "teen" | "tens" | "scale" | null = null
  const close = () => {
    if (last !== null) out.push(String(total + cur))
    total = 0
    cur = 0
    last = null
  }
  for (const p of ps) {
    if (p in SCALES) {
      const s = SCALES[p]
      if (s === 100) cur = (cur || 1) * 100
      else {
        total += (cur || 1) * s
        cur = 0
      }
      last = "scale"
    } else if (p in TENS) {
      // "twenty" after a unit or tens starts a new number; after a scale it adds ("one hundred twenty")
      if (last === "unit" || last === "teen" || last === "tens" || (cur % 100 !== 0 && last !== "scale")) close()
      cur += TENS[p]
      last = "tens"
    } else {
      const v = UNITS[p]
      // a unit joins a bare tens ("twenty four") or a scale ("hundred one"); otherwise it's its own number
      const joins = (last === "tens" && cur % 10 === 0) || last === "scale"
      if (!joins && last !== null) close()
      cur += v
      last = v >= 10 ? "teen" : "unit"
    }
  }
  close()
  return out
}

/** `heard` with each run of number words ("a hundred and forty nine", "twenty four seven") one word in digits */
/** "$60" as it's said, "60 dollars" (12-05, Dutch run 10: the transcript wrote "sixty dollars" as "$60", a caption wrote
 *  it out, and "dollars" read as a word the host never said) */
const money = (w: Word): Word => {
  const m = w.text.match(/^\$(\d[\d,]*(?:\.\d+)?)([^\d]*)$/)
  return m ? { ...w, text: `${m[1]} dollars${m[2]}` } : w
}

export function asDigits(heard: Word[]): Word[] {
  heard = heard.map(money)
  const out: Word[] = []
  for (let i = 0; i < heard.length; ) {
    const run: Word[] = []
    let j = i
    for (; j < heard.length; j++) {
      const ps = parts(heard[j].text)
      const joiner = run.length > 0 && (bare(heard[j].text) === "and" || bare(heard[j].text) === "a") && j + 1 < heard.length && parts(heard[j + 1].text).every(isNum)
      const lead = run.length === 0 && bare(heard[j].text) === "a" && j + 1 < heard.length && parts(heard[j + 1].text).some((p) => p in SCALES)
      if (ps.length && ps.every(isNum)) run.push(heard[j])
      else if (joiner || lead) run.push({ ...heard[j], text: "" })
      else break
    }
    if (!run.some((w) => parts(w.text).length)) {
      out.push(heard[i])
      i++
      continue
    }
    const ps = run.flatMap((w) => parts(w.text))
    // "a" before a scale is one ("a hundred")
    const text = numbersOf(ps).join(" ")
    const tail = heard[j - 1]?.text.match(/[^A-Za-z0-9]+$/)?.[0] ?? ""
    out.push({ ...run[0], text: `${text}${tail}`, end: run[run.length - 1].end })
    i = j
  }
  return out
}

/** a caption's text with its numbers in words written in digits, as asDigits writes what's heard ("One more" -> "1 more") */
export const digitsIn = (text: string): string =>
  asDigits(text.split(/\s+/).filter(Boolean).map((t, i) => ({ text: t, start: i, end: i + 1 }))).map((w) => w.text).join(" ")
