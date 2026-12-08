// The captions pack (11-30, Shane: "running a transcription and ocr pass on the final output as fast as possible would
// be helpful because it also helps catch if audio captions pick up something else that's not supposed to be there or if
// we cut off words"): what an export SHOWS against what it SAYS, both read off the export itself, so it can't be passed
// by what the edit meant to show. Elfster's captions, typed by hand, said "for a bad gift" (said: "when they get a bad
// gift"), "Oh my god" (said: "Oh my"), dropped half a line and two words of the brief's own call to action; every
// check passed them, since none read the picture.
//
//   read: the scene reader (beiming-raea cloud's farm, POST /v1/scene) reads the text in each frame, two a second (PP-OCRv4).
//   heard: the words pass's transcript of the same export.
//   captions: a line of text whose letters mostly match what's said around it (within 2.5 s before to 1 s after) is a
//     caption; hook text, a title, a logo or a sign isn't, and is left alone.
//   shown, not said: a run of three letters or more in the captions that nothing heard near it accounts for is an
//     error (a word added or changed: "god").
//   said, not shown: while captions are up, a heard word the captions leave out is a warning, two or more in a row an
//     error (words dropped: "when they get"). Fillers (um, uh) aren't counted.
// Letters are compared, not words: the reader often drops a caption's spaces ("Createyour GiftExchangehere.").
import { check, found } from "beiming-raea/check"
import type { FileFacts } from "../facts.ts"
import type { Word } from "../media.ts"
import type { TextLine } from "./place.ts"
import { asDigits, digitsIn } from "./numbers.ts"
import { busOf } from "./sound.ts"

/** a line of text the reader found in a frame: [x, y, w, h, text, score], in that frame's pixels */
export type Read = TextLine
export type Finding = { level: "error" | "warn" | "note"; kind: "shown" | "dropped" | "none" | "uncaptioned"; at: number; says: string }

/** a word or a line as it's compared: lower case letters and digits, nothing else */
export const letters = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}]+/gu, "")
/** what's said that a caption may leave out without changing what's said */
const FILLER = new Set(["um", "uh", "uhh", "umm", "mm", "mhm", "hmm", "er", "erm", "ah"])
/** a line is a caption when this share of its letters is matched by what's said around it */
export const CAPTION = 0.6
/** least score a read line counts at */
export const LEAST = 0.6

/** a caption against what's said around it: the caption's letters aligned to the stretch of the heard letters they fit
 *  best (an edit distance with the heard text's start and end free). dist: the edits; bad: for each caption letter,
 *  whether it was changed or added (no heard letter matches it) */
export function fit(cap: string, said: string): { dist: number; bad: boolean[]; from: number; to: number } {
  const n = cap.length
  const m = said.length
  // D[i][j]: edits to make cap[0..i) end at said[j); a free start anywhere in said
  const D = Array.from({ length: n + 1 }, (_, i) => new Uint16Array(m + 1).fill(i))
  for (let i = 1; i <= n; i++)
    for (let j = 1; j <= m; j++) D[i][j] = Math.min(D[i - 1][j - 1] + (cap[i - 1] === said[j - 1] ? 0 : 1), D[i - 1][j] + 1, D[i][j - 1] + 1)
  let j = 0
  for (let k = 1; k <= m; k++) if (D[n][k] < D[n][j]) j = k
  const dist = D[n][j]
  const to = j
  const bad = new Array<boolean>(n).fill(false)
  let i = n
  while (i > 0 && j > 0) {
    const d = D[i][j]
    if (d === D[i - 1][j - 1] + (cap[i - 1] === said[j - 1] ? 0 : 1)) {
      if (cap[i - 1] !== said[j - 1]) bad[i - 1] = true
      i--
      j--
    } else if (d === D[i - 1][j] + 1) bad[--i] = true
    else j--
  }
  while (i > 0) bad[--i] = true
  return { dist, bad, from: j, to }
}

/** the heard words whose time falls in [a, b] */
const heardIn = (heard: Word[], a: number, b: number) => heard.filter((w) => w.end >= a && w.start <= b)

/** a caption's showings: one line of text, from its first frame to its last (the same line in frames side by side), and
 *  how far down the frame its middle is (a share of the frame's height) */
export type Shown = { text: string; key: string; from: number; to: number; y: number }
/** a frame's lines, and the frame's height */
export type Frame = { h: number; lines: Read[] }
/** lines whose middles are this close (a share of the frame's height) are the same line in the next frame */
const ROW = 0.03
/** a showing longer than this (s) is a title, a badge or a card, not a caption */
const HELD = 4.5
/** a caption fits what's said while it's up with at most this share of its letters edited; a line in capitals (a
 *  badge's style: "BODY BUTTER · UP TO 96 HOURS" over "Body Butter delivers up to 96 hours") with at most CAPS_FIT */
const FIT = 0.45
const CAPS_FIT = 0.3
/** captions are a track: up for at least this share of what's said, else the cut has none (hook text alone) */
const TRACK = 0.4
const CARDS = 8
/** more lines than this in a frame is a screen or a card */
const BUSY = 3
/** words a transcriber often leaves out of what it hears (so a caption that has them may be right) */
const SOFT = new Set(["yeah", "yes", "okay", "like", "wow", "hey", "right", "sorry", "well"])
/** words this close are one line (s) */
const LINE = 0.7

/** the frames' captions. First every line, the same line in consecutive frames joined into one showing (a line the
 *  reader garbled a little in one frame still joins its neighbours); then the showings that are captions: short, and
 *  fitting what's said while they're up with few edits. A badge, an app's screen, a sign or an end card stays up or
 *  says something else. With captions up for under TRACK of the speech, the cut has none to hold */
export function captionsOf(frames: Frame[], rate: number, heard: Word[]): Shown[] {
  heard = asDigits(heard)
  const all: (Shown & { caps: boolean })[] = []
  frames.forEach((fr, i) => {
    const t = i / rate
    // a frame full of text is a screen or a card (an app, an end card, a product's label), not a caption over the picture
    if (fr.lines.filter(([, , , , text, score]) => score >= LEAST && letters(text).length >= 4).length > BUSY) return
    for (const [, y, , h, text, score] of fr.lines) {
      const key = letters(digitsIn(text))
      if (score < LEAST || key.length < 4) continue
      const mid = (y + h / 2) / Math.max(1, fr.h)
      const last = all.findLast((s) => s.to >= t - 1.01 / rate && Math.abs(s.y - mid) <= ROW && similar(s.key, key))
      if (last) {
        last.to = t + 1 / rate
        // the longest reading of the line is kept (a frame mid-fade reads part of it)
        if (key.length > last.key.length) Object.assign(last, { text, key })
      } else all.push({ text, key, from: t, to: t + 1 / rate, y: mid, caps: false })
    }
  })
  const caps = (t: string) => /[A-Z]/.test(t) && !/[a-z]/.test(t)
  const fitted = all.filter((s) => {
    if (s.to - s.from > HELD) return false
    const said = heardIn(heard, s.from - 0.8, s.to + 0.4).map((w) => letters(w.text)).join("")
    return fit(s.key, said).dist / s.key.length <= (caps(s.text) ? CAPS_FIT : FIT)
  }).map(({ caps: _, ...s }) => s)
  // kept to caption rows: where three captions or more sit (a label beside a product, a sign, sits on its own)
  const rowed = fitted.filter((s) => fitted.filter((o) => Math.abs(o.y - s.y) <= ROW).length >= 3)
  const talk = heard.filter((w) => !FILLER.has(letters(w.text)))
  const out = rowed
  const up = talk.filter((w) => out.some((s) => w.end >= s.from - 0.3 && w.start <= s.to + 0.3)).length
  // and a sequence: captions come one after another (CARDS showings at least, each starting apart), where hook text
  // that echoes the host is one card of a few lines at once
  const starts = [...new Set(out.map((s) => Math.round(s.from * 2)))].sort((a, b) => a - b)
  const cards = starts.filter((x, i) => i === 0 || x - starts[i - 1] >= 1).length
  if (!talk.length || up / talk.length < TRACK || cards < CARDS) return []
  return out.sort((a, b) => a.from - b.from)
}

export const similar = (a: string, b: string) => {
  const [s, l] = a.length <= b.length ? [a, b] : [b, a]
  return fit(s, l).dist / Math.max(1, s.length) <= 0.25 && s.length / l.length >= 0.6
}

/** letters [i, j) of a line's key are a whole word of the line as read (its spaces kept) */
function wholeWord(text: string, key: string, i: number, j: number): boolean {
  let k = 0
  for (const w of text.split(/\s+/)) {
    const lw = letters(w)
    if (k === i && k + lw.length === j) return true
    k += lw.length
  }
  return false
}

/** the captions held to what's heard: letters shown that weren't said, and words said that no caption up then shows */
export function compare(shown: Shown[], heard: Word[], placed: Word[] = []): Finding[] {
  heard = asDigits(heard)
  placed = asDigits(placed)
  if (!shown.length) return []
  const out: Finding[] = []
  // shown, not said: a run of three letters or more in a caption that the stretch of speech it fits doesn't have, in
  // the export as heard again or in its takes' own words where the edit placed them (what captions are built from):
  // 12-05, run 11, a second hearing of the same speech wrote "That's" and "take" otherwise, and right captions read as
  // retyped
  for (const s of shown) {
    const f0 = fit(s.key, heardIn(heard, s.from - 0.8, s.to + 0.4).map((w) => letters(w.text)).join(""))
    const near = heardIn(placed, s.from - 0.8, s.to + 0.4)
    const f1 = near.length ? fit(s.key, near.map((w) => letters(w.text)).join("")) : null
    const f = f1 ? { ...f0, bad: f0.bad.map((b, i) => b && !!f1.bad[i]) } : f0
    for (let i = 0; i < f.bad.length; ) {
      if (!f.bad[i]) { i++; continue }
      let j = i
      while (j < f.bad.length && f.bad[j]) j++
      if (j - i >= 3) out.push({ level: (j - i >= 5 || wholeWord(s.text, s.key, i, j)) && !SOFT.has(s.key.slice(i, j)) ? "error" : "warn", kind: "shown", at: s.from, says: `the caption "${s.text}" at ${s.from.toFixed(1)} s shows "${s.key.slice(i, j)}", which isn't said there: a caption is the speaker's exact words, built from the words file, never retyped` })
      i = j
    }
  }
  // said, not shown: a heard word while a caption is up whose letters none of the captions up around it holds
  const dropped: { w: Word; k: number }[] = []
  heard.forEach((w, k) => {
    const key = letters(w.text)
    if (!key || FILLER.has(key)) return
    const up = shown.filter((s) => w.end >= s.from - 0.6 && w.start <= s.to + 0.3)
    if (!up.length) return
    const near = shown.filter((s) => w.end >= s.from - 2 && w.start <= s.to + 1.5).map((s) => s.key).join("")
    const allowed = key.length >= 5 ? 1 : 0
    if (fit(key, near).dist > allowed) dropped.push({ w, k })
  })
  // read two frames a second, a caption up for under a second can be missed between frames: words dropped are held as
  // errors only where the captions are phrases (up a second or more, typically), and only three or more in a row
  const lasts = shown.map((x) => x.to - x.from).sort((x, y) => x - y)
  const phrases = lasts[Math.floor(lasts.length / 2)] >= 1
  // a run inside captioned speech (the words either side of it are shown, within a line of it) is words a caption
  // left out: an error. A run at a line's edge is a line left uncaptioned, which an editor may mean (the CTA under its
  // badges): a warning
  const lost = new Set(dropped.map((d) => d.k))
  const shownAt = (k: number) => k >= 0 && k < heard.length && !lost.has(k) && shown.some((s) => heard[k].end >= s.from - 0.6 && heard[k].start <= s.to + 0.3)
  for (let i = 0; i < dropped.length; ) {
    let j = i + 1
    while (j < dropped.length && dropped[j].k === dropped[j - 1].k + 1) j++
    const run = dropped.slice(i, j).map((d) => d.w)
    const a = dropped[i].k - 1
    const b = dropped[j - 1].k + 1
    const inside = phrases && run.length >= 3 && shownAt(a) && shownAt(b) && run[0].start - heard[a].end < LINE && heard[b].start - run[run.length - 1].end < LINE
    // the take's own words over the same stretch, captioned: the export heard again wrote them otherwise (12-05, run 11:
    // the take's "he heard his label paw", captioned, was heard again as "he sleep with Paul")
    const theirs = heardIn(placed, run[0].start - 0.2, run[run.length - 1].end + 0.2).filter((w) => letters(w.text) && !FILLER.has(letters(w.text)))
    const covered = theirs.length > 0 && theirs.every((w) => {
      const near = shown.filter((s) => w.end >= s.from - 2 && w.start <= s.to + 1.5).map((s) => s.key).join("")
      return fit(letters(w.text), near).dist <= (letters(w.text).length >= 5 ? 1 : 0)
    })
    if (covered) {
      i = j
      continue
    }
    const words = run.map((w) => w.text).join(" ")
    out.push(inside
      ? { level: "error", kind: "dropped", at: run[0].start, says: `"${words}" is said at ${run[0].start.toFixed(1)} s, between words the captions show, but no caption shows ${run.length > 1 ? "them" : "it"}: build the captions from the words file so they say every word` }
      : { level: "warn", kind: "dropped", at: run[0].start, says: `"${words}" at ${run[0].start.toFixed(1)} s has no caption while the captions around it run: caption it from the words file, unless it's meant to go uncaptioned` })
    i = j
  }
  return out.sort((a, b) => a.at - b.at)
}

/** speech this long (s) and this many words with no caption up is an error, the shorter a warning */
const BARE = { error: { s: 3, words: 6 }, warn: { s: 1.5, words: 3 } }
/** the opening a text hook may hold without captions under it (s) */
const HOOK_S = 5

/** captions are a must wherever someone talks (12-03, Shane: "captions are mandatory"; Elfster's cuts with a text hook
 *  had none, read from its brief's "captions OR a text hook"): a cut with talking and no captions at all is an error,
 *  and so is a stretch of talking with none up. A text hook may be on screen beside them; it doesn't stand in for them.
 *  A brief that wants no captions says so, and the render says it with --despite captions WHY */
export function uncaptioned(shown: Shown[], heard: Word[], textUp: (t: number) => boolean = () => false): Finding[] {
  heard = asDigits(heard)
  // a brief's "captions OR a text hook, never both" means not both in one frame (12-03, Shane): the hook may hold the
  // opening alone, so words in the first HOOK_S with other text up are covered by it; anywhere later it's no caption
  const said = heard.filter((w) => {
    const k = letters(w.text)
    return k && !FILLER.has(k) && !(w.start < HOOK_S && textUp(w.start))
  })
  if (said.length < BARE.error.words) return []
  const fix = "caption every line from the words file (whole phrases in the brand's caption style); a text hook goes with the captions, never instead of them. If the brief asks for no captions, render with --despite captions WHY"
  if (!shown.length) return [{ level: "error", kind: "uncaptioned", at: said[0].start, says: `no captions over the talking: ${said.length} words, ${(said[said.length - 1].end - said[0].start).toFixed(1)} s, and no caption track (captions one after another under ${Math.round(TRACK * 100)}% of what's said, or fewer than ${CARDS} of them). ${fix}` }]
  const up = (w: Word) => shown.some((s) => w.end >= s.from - 0.6 && w.start <= s.to + 0.3)
  const out: Finding[] = []
  for (let i = 0; i < said.length; ) {
    if (up(said[i])) { i++; continue }
    let j = i
    // a bare stretch: words with no caption up, none more than a second after the last
    while (j + 1 < said.length && !up(said[j + 1]) && said[j + 1].start - said[j].end < 1) j++
    const run = said.slice(i, j + 1)
    const long = run[run.length - 1].end - run[0].start
    const level = long >= BARE.error.s && run.length >= BARE.error.words ? "error" : long >= BARE.warn.s && run.length >= BARE.warn.words ? "warn" : null
    if (level) out.push({ level, kind: "uncaptioned", at: run[0].start, says: `${long.toFixed(1)} s of talking from ${run[0].start.toFixed(1)} s has no caption ("${run.slice(0, 8).map((w) => w.text).join(" ")}${run.length > 8 ? " ..." : ""}"): ${fix}` })
    i = j + 1
  }
  return out
}

/** a render manifest's texts as frames read at `RATE` a second: each text its ink box, read with full confidence */
const RATE = 5
export function framesOfManifest(manifest: unknown): { frames: Frame[]; rate: number } | null {
  const m = manifest as { height?: number; fps?: number; frames?: { frame: number; text?: { text?: string; ink?: number[]; box?: number[]; opacity?: number }[] }[] } | null
  if (!m?.frames?.length) return null
  const fps = Number(m.fps) || 30
  const h = Number(m.height) || 1920
  const step = Math.max(1, Math.round(fps / RATE))
  const frames: Frame[] = []
  for (let i = 0; i < m.frames.length; i += step) {
    const fr = m.frames[i]
    const lines = (fr?.text ?? []).flatMap((t) => {
      const b = t.ink ?? t.box
      const text = String(t.text ?? "").trim()
      return b && b.length >= 4 && text && (t.opacity ?? 1) > 0.2 ? [[b[0], b[1], b[2], b[3], text, 1] as Read] : []
    })
    frames.push({ h, lines })
  }
  return { frames, rate: fps / step }
}

/** the takes' own words where the edit placed them, on the cut's clock: each voice clip of the manifest's sound, its
 *  take's words over the stretch it plays. A take that isn't here adds none */
export async function placedWords(f: FileFacts): Promise<Word[]> {
  const m = f.manifest
  const fps = m?.sounds?.fps ?? m?.fps ?? 30
  const out: Word[] = []
  for (const c of m?.sounds?.clips ?? []) {
    if (busOf(c) !== "voice") continue
    const file = f.take(c.src)
    if (!file) continue
    const words = await f.takeWords(file).catch(() => [] as Word[])
    const a = c.at
    const b = c.at + (c.to - c.from) / fps
    const shift = c.from / fps - c.at
    for (const w of words) if (w.end > a && w.start < b) out.push({ ...w, start: Math.max(a, w.start) + shift, end: Math.min(b, w.end) + shift })
  }
  return out.sort((x, y) => x.start - y.start)
}

export default check<FileFacts>(
  { id: "captions", text: "everything said is captioned, and every caption says exactly what's heard there, no word added, changed or left out", over: "file", at: ["render", "publish", "done"], needs: ["words", "scene"] },
  async (f) => {
    if (!f.made || f.kind !== "video") return
    // numbers in words and in digits read alike on both sides (numbers.ts)
    const heard = asDigits(await f.words())
    if (!heard.length) return
    // the render's own texts when its manifest is here: exactly what it drew, where, every frame, and never the footage's
    // own text (12-04, round 26: Elfster's phone recordings read as "HO Nam Grou Too Ur", and its captions, drawn at the
    // top, weren't recognised as captions at all); else the export read frame by frame
    const own = f.manifest ? framesOfManifest(f.manifest) : null
    const sc = own ? null : await f.scene()
    const frames: Frame[] = own ? own.frames : sc!.scenes.map((s) => ({ h: s?.h ?? 1, lines: (s?.texts ?? []) as Read[] }))
    if (!own && !frames.some((f) => f.lines.length) && sc!.scenes.some((s) => s && s.texts === undefined)) return void found({ level: "note", says: "the scene reader here doesn't read text yet, so the captions weren't held to what's heard" })
    const rate = own ? own.rate : sc!.rate || 2
    const shown = captionsOf(frames, rate, heard)
    const textUp = (t: number) => (frames[Math.round(t * rate)]?.lines ?? []).some(([, , , , text, score]) => score >= LEAST && letters(text).length >= 4)
    for (const x of [...uncaptioned(shown, heard, textUp), ...compare(shown, heard, own ? await placedWords(f) : [])].sort((a, b) => a.at - b.at)) found({ level: x.level, says: x.says, seconds: x.at })
  },
)
