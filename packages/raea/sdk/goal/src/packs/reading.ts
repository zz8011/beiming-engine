// The reading pack (11-30, Shane: "the words on screen relative to duration ... if a wordy CTA or component or scene is
// meant to be fully read or if it just adds glossable content or context, and if it's on screen long enough to be
// read"). From the render's own texts when its manifest is here (exactly what it drew, five times a second, no farm
// call), else the scene reader's (the farm's texts, two frames a second), every block of text that isn't a caption (captions are read while they're heard: the captions pack holds them) is timed against the words it holds.
//
//   time to read: READ_BASE s to find it, then WPS words a second (a feed viewer's skim of short ad text; subtitle
//     standards sit near 3 words a second). A block up for under its time is a warning; under SHORT of it an error,
//     unless it holds GLOSS words or more: a screen, fine print or a dense card can't be read in an ad anyway, so it's
//     texture, and the finding asks which it is meant to be.
//   the measure: every finding says words, seconds and words a second, so a CTA's reading load is a number the
//     editor holds (and the skill's end card rule: few words, held long enough).
import { check, found } from "beiming-raea/check"
import type { FileFacts } from "../facts.ts"
import type { Word } from "../media.ts"
import { captionsOf, fit, type Frame, framesOfManifest, LEAST, letters, type Read, similar } from "./captions.ts"
import { quote } from "../text.ts"

export type Block = { text: string; words: number; from: number; to: number; size?: number }
export type Finding = { level: "error" | "warn"; at: number; says: string; block: Block }

/** seconds to find a block before reading it */
export const READ_BASE = 0.5
/** words read a second */
export const WPS = 3
/** under this share of its time to read, an error */
export const SHORT = 0.6
/** a block of this many words or more is texture unless the editor means it read */
export const GLOSS = 25
/** fewer words than this is a logo, a label or a button, read at a glance */
const FEW = 4

const wordsIn = (t: string) => t.split(/\s+/).filter((w) => letters(w).length > 0).length
/** the time a block of `words` needs on screen */
export const need = (words: number) => READ_BASE + words / WPS

/** a frame with more lines read than this is a screen, a shelf or a page (an app shot whole, a product line-up's
 *  labels): texture by nature, left out */
export const SCREEN = 6
/** lines whose middles are this close (a share of the frame's height) in consecutive frames are one line */
const ROW = 0.03
/** lines that come up within this of each other (s), up together, are one block */
const TOGETHER = 0.6
/** a line that fits what's said around it with at most this share of its letters edited is read with the voice */
const SAID = 0.35
/** a phone's status bar clock: the block is an app's screen, shown, not read */
/** text this small (its lines' median height, a share of the frame's) is an app's screen or fine print, not a
 *  designed line: 1080x1920's 54 px */
const SMALL = 0.028
const CLOCK = /\d{1,2}:\d{2}/

/** the frames' blocks of text. Each line that isn't a caption is followed from frame to frame (same row, same text,
 *  its fullest reading kept: text building on, or a frame mid-fade); lines that come up together and overlap are one
 *  block, read as one. Frames that are screens are left out */
export function blocksOf(frames: Frame[], rate: number, isCaption: (t: number, key: string) => boolean, heard: Word[] = []): Block[] {
  type Line = { text: string; key: string; from: number; to: number; y: number; size: number }
  const lines: Line[] = []
  frames.forEach((fr, i) => {
    const t = i / rate
    const read = fr.lines.filter(([, , , , text, score]) => score >= LEAST && letters(text).length >= 2)
    if (read.length > SCREEN) return
    for (const [, y, , h, text] of read) {
      const key = letters(text)
      if (isCaption(t, key)) continue
      // words shown as they're said (kinetic type, a caption the captions pack didn't take as one) are read with the voice
      const said = heard.filter((w) => w.end >= t - 1.5 && w.start <= t + 2.5).map((w) => letters(w.text)).join("")
      if (key.length >= 4 && fit(key, said).dist / key.length <= SAID) continue
      const mid = (y + h / 2) / Math.max(1, fr.h)
      const last = lines.findLast((l) => l.to >= t - 1.01 / rate && Math.abs(l.y - mid) <= ROW && (similar(l.key, key) || l.key.includes(key) || key.includes(l.key)))
      if (last) {
        last.to = t + 1 / rate
        if (key.length > last.key.length) Object.assign(last, { text, key })
      } else lines.push({ text, key, from: t, to: t + 1 / rate, y: mid, size: h / Math.max(1, fr.h) })
    }
  })
  const blocks: (Block & { parts: Line[] })[] = []
  for (const l of [...lines].sort((a, b) => a.from - b.from || a.y - b.y)) {
    const b = blocks.find((x) => Math.abs(x.from - l.from) <= TOGETHER && l.from < x.to)
    if (b) {
      b.parts.push(l)
      b.to = Math.max(b.to, l.to)
    } else blocks.push({ text: "", words: 0, from: l.from, to: l.to, parts: [l] })
  }
  return blocks.map(({ parts, ...b }) => {
    const text = parts.sort((x, y) => x.y - y.y).map((x) => x.text).join(" ")
    // a block is read for as long as most of it is up: its lines' median time up
    const ups = parts.map((x) => x.to - x.from).sort((x, y) => x - y)
    const sizes = parts.map((x) => x.size).sort((x, y) => x - y)
    return { ...b, text, words: wordsIn(text), to: b.from + ups[Math.floor(ups.length / 2)], size: sizes[Math.floor(sizes.length / 2)] }
  })
}

/** blocks up for less time than their words take to read */
export function reading(blocks: Block[]): Finding[] {
  const out: Finding[] = []
  for (const b of blocks) {
    if (b.words < FEW) continue
    const up = b.to - b.from
    const n = need(b.words)
    if (up >= n) continue
    const said = quote(b.text, 67)
    const load = `${b.words} words up ${up.toFixed(1)} s (${(b.words / up).toFixed(1)} words a second; reading takes about ${n.toFixed(1)} s at ${WPS} a second)`
    if (b.words >= GLOSS || CLOCK.test(b.text) || (b.size !== undefined && b.size < SMALL)) out.push({ level: "warn", at: b.from, block: b, says: `"${said}" at ${b.from.toFixed(1)} s: ${load}. That's texture, not reading (a screen, a page, fine print): fine if it's shown for context, but if a viewer is meant to read it, cut it to the words that matter and hold them ${need(Math.min(b.words, 8)).toFixed(1)} s or more` })
    else out.push({ level: up < n * SHORT ? "error" : "warn", at: b.from, block: b, says: `"${said}" at ${b.from.toFixed(1)} s: ${load}. Hold it ${(n - up).toFixed(1)} s longer, or say it in fewer words` })
  }
  return out
}

/** a render manifest's texts as `framesOfManifest` steps them, each a line as tall as one of its lines: a text set on
 *  three lines has one ink box over all three, and its size (fine print or a headline) is a line's, not the box's */
export function readingFrames(manifest: unknown): { frames: Frame[]; rate: number } | null {
  const own = framesOfManifest(manifest)
  const m = manifest as { fps?: number; frames?: { text?: { text?: string; ink?: number[]; box?: number[]; opacity?: number; lines?: number }[] }[] } | null
  if (!own || !m?.frames) return null
  const step = Math.max(1, Math.round((Number(m.fps) || 30) / own.rate))
  const frames = own.frames.map((fr, k) => {
    const texts = (m.frames![k * step]?.text ?? []).filter((t) => { const b = t.ink ?? t.box; return !!b && b.length >= 4 && !!String(t.text ?? "").trim() && (t.opacity ?? 1) > 0.2 }) // framesOfManifest's own test, so each line is its text
    return { h: fr.h, lines: fr.lines.map((l, i) => [l[0], l[1], l[2], l[3] / Math.max(1, Number(texts[i]?.lines) || 1), l[4], l[5]] as Read) }
  })
  return { frames, rate: own.rate }
}

export default check<FileFacts>(
  { id: "reading", text: "every block of text on screen that isn't a caption is up long enough to read (half a second, then 3 words a second), or is plainly texture", over: "file", at: ["render", "publish", "done"], needs: ["words", "scene"] },
  async (f) => {
    if (!f.made || f.kind !== "video") return
    // the render's own texts when its manifest is here (no farm call, and never the footage's own text), else the export
    // read frame by frame; captions are found in the same frames the captions pack reads
    const own = f.manifest ? readingFrames(f.manifest) : null
    const sc = own ? null : await f.scene()
    const frames: Frame[] = own ? own.frames : sc!.scenes.map((s) => ({ h: s?.h ?? 1, lines: (s?.texts ?? []) as Read[] }))
    if (!frames.some((x) => x.lines.length)) return
    const rate = own ? own.rate : sc!.rate || 2
    const heard = await f.words()
    const caps = captionsOf(own ? framesOfManifest(f.manifest)!.frames : frames, rate, heard)
    const isCaption = (t: number, key: string) => caps.some((c) => t >= c.from - 0.01 && t < c.to && (similar(c.key, key) || c.key.includes(key)))
    for (const x of reading(blocksOf(frames, rate, isCaption, heard))) found({ level: x.level, says: x.says, seconds: x.at })
  },
)
