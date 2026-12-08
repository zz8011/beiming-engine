// The frames pack (docs/goal.feature MK37; the box's frames check of 11-25): what an export's pictures get wrong that a
// viewer sees at once, measured (Shane: "it cuts out faces all the time and also does split frame shots when they make
// no sense", "it makes text too small on some things, we should have a text/glyph readability check").
//
//   text: each text the render's manifest shows, its font size in pixels of a 1080-wide frame: under 40 px is an error
//     (no one reads it on a phone), under 48 px a warning.
//   faces: frames two a second through the scene reader (beiming-raea cloud's farm). A face of a person in the shot (5% of the
//     frame's height or more) touching an edge or a split screen's seam: a second or more is an error, shorter a
//     warning. A split screen with a face in one half only is a warning.
//   A face at the edge that's meant (someone walking out of shot) is said, with its reason, in OUT.despite.txt beside
//   the video: its findings are then warnings.
import { existsSync, readFileSync } from "node:fs"
import { check, found } from "beiming-raea/check"
import type { FileFacts } from "../facts.ts"
import { RATE, stem, type Faces } from "../media.ts"
import { quote } from "../text.ts"

/** a face this share of the frame's height or more is someone in the shot, not a passer-by far behind */
export const FACE_MIN = 0.05
/** least font sizes, in pixels of a frame 1080 wide (its shorter side): the Direct Response skill's table */
export const TEXT_ERROR = 40
export const TEXT_WARN = 48

export type Finding = { level: "error" | "warn"; kind: "face-cut" | "split" | "text-small" | "text-over"; at: number | null; until?: number; says: string }
type Split = { axis: "h" | "v"; at: number }

/** a frame's split-screen seams: lone lines in its middle 60% (a bar's two edges close together are a caption's box, a
 *  badge or a letterbox, not a seam) */
export function splitsOf(fr: NonNullable<Faces>): Split[] {
  const out: Split[] = []
  for (const axis of ["h", "v"] as const) {
    const dim = axis === "h" ? fr.h : fr.w
    const at = [...new Set((fr.seams ?? []).filter((x) => x[0] === axis).map((x) => x[1]))].sort((a, b) => a - b)
    const lines = at.filter((y, i) => i === 0 || y - at[i - 1] > 4)
    for (const y of lines) {
      const bar = lines.some((o) => o !== y && Math.abs(o - y) < dim * 0.15)
      if (!bar && y > dim * 0.2 && y < dim * 0.8) out.push({ axis, at: y })
    }
  }
  return out
}

const near = (a: Split, b: Split) => a.axis === b.axis && Math.abs(a.at - b.at) <= 6
const big = (fr: NonNullable<Faces>) => fr.faces.filter((f) => f[3] >= fr.h * FACE_MIN)

/** what cuts a face in a frame: an edge of the frame, or a split screen's seam */
function cutBy(fr: NonNullable<Faces>, splits: Split[]): string | null {
  for (const [x, y, fw, fh] of big(fr)) {
    if (x <= 1) return "the left edge"
    if (x + fw >= fr.w - 1) return "the right edge"
    if (y <= 1) return "the top edge"
    if (y + fh >= fr.h - 1) return "the bottom edge"
    for (const sp of splits) {
      const [a, b] = sp.axis === "h" ? [y, y + fh] : [x, x + fw]
      if ((a < sp.at - 2 && b > sp.at + 2) || Math.abs(b - sp.at) <= 3 || Math.abs(a - sp.at) <= 3) return "the split screen's seam"
    }
  }
  return null
}

/** runs of the same thing in consecutive frames, as [from, to) in frames */
function runs<T>(xs: (T | null)[], same: (a: T, b: T) => boolean = (a, b) => a === b): [number, number, T][] {
  const out: [number, number, T][] = []
  for (let i = 0; i < xs.length; ) {
    const x = xs[i]
    if (x === null) {
      i++
      continue
    }
    let j = i + 1
    while (j < xs.length && xs[j] !== null && same(x, xs[j] as T)) j++
    out.push([i, j, x])
    i = j
  }
  return out
}

/** faces cut by the frame's edges or a split screen's seam (a second or more an error, shorter a warning), and split
 *  screens that hold one person (a split is for two things at once) */
export function cutFaces(frames: Faces[], rate = RATE): Finding[] {
  const raw = frames.map((fr) => (fr ? splitsOf(fr) : []))
  // a seam held for a second or more: a split screen; a line for a frame is a cut or a flash
  const held = raw.map((ss, i) => ss.filter((s) => (raw[i - 1] ?? []).some((o) => near(s, o)) || (raw[i + 1] ?? []).some((o) => near(s, o))))
  const out: Finding[] = []
  const hits = frames.map((fr, i) => (fr ? cutBy(fr, held[i]) : null))
  for (const [i, j, by] of runs(hits)) {
    const from = i / rate
    const to = j / rate
    out.push({ level: to - from >= 1 ? "error" : "warn", kind: "face-cut", at: from, until: to, says: `a face is cut by ${by} from ${from.toFixed(1)} s to ${to.toFixed(1)} s: reframe on the person (both eyes, mouth and chin inside the picture)${by.includes("seam") ? ", or cut between two singles" : " or cut away"}` })
  }
  const split = held.map((ss) => ss[0] ?? null)
  for (const [i, j, sp] of runs(split, near)) {
    if (j - i < 2) continue
    // whose face is on each side of the seam, frame by frame
    let one = 0
    let any = 0
    for (let k = i; k < j; k++) {
      const fr = frames[k]
      if (!fr) continue
      const sides = new Set(big(fr).map(([x, y, fw, fh]) => ((sp.axis === "h" ? y + fh / 2 : x + fw / 2) < sp.at ? 0 : 1)))
      if (sides.size) any++
      if (sides.size === 1) one++
    }
    const from = i / rate
    const to = j / rate
    const where = sp.axis === "h" ? "top and bottom" : "side by side"
    if (any && one * 2 > any) out.push({ level: "warn", kind: "split", at: from, until: to, says: `a split screen (${where}) from ${from.toFixed(1)} s to ${to.toFixed(1)} s shows a face in only one half: split only for two things at once (two people reacting, a face and the product), else cut between singles` })
  }
  return out
}

/** texts under the size floor, from a render manifest: each text once, at its first frame */
export function smallText(manifest: any): Finding[] {
  const w = Number(manifest?.width) || 1080
  const h = Number(manifest?.height) || 1920
  const fps = Number(manifest?.fps) || 30
  const scale = 1080 / Math.min(w, h)
  const seen = new Map<string, { at: number; px: number }>()
  for (const fr of (manifest?.frames ?? []) as any[]) {
    for (const t of (fr?.text ?? []) as any[]) {
      const text = String(t?.text ?? "").trim()
      if (!text || (t?.opacity ?? 1) <= 0.05) continue
      const px = Number(t?.size) * scale
      if (!Number.isFinite(px) || px <= 0) continue
      const was = seen.get(text)
      if (!was || px > was.px) seen.set(text, { at: was?.at ?? Number(fr?.frame ?? 0) / fps, px })
    }
  }
  const out: Finding[] = []
  for (const [text, { at, px }] of seen) {
    const q = `"${quote(text, 40)}"`
    if (px < TEXT_ERROR) out.push({ level: "error", kind: "text-small", at, says: `${q} is ${px.toFixed(0)} px (in a 1080-wide frame): under ${TEXT_ERROR} px no one reads it on a phone. Make it bigger, or cut words so it fits bigger` })
    else if (px < TEXT_WARN) out.push({ level: "warn", kind: "text-small", at, says: `${q} is ${px.toFixed(0)} px: small for anything but a badge or small print (captions 52 px, hooks 64 px)` })
  }
  return out.sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
}

/** why a face at the edge is meant, from OUT.despite.txt beside the video */
export const despite = (abs: string) => {
  const p = `${stem(abs)}.despite.txt`
  return existsSync(p) ? readFileSync(p, "utf8").trim().slice(0, 200) : ""
}

export default check<FileFacts>(
  { id: "frames", text: "no face cut by the frame or a split screen's seam, no text too small to read", over: "file", at: ["render", "publish", "done"], needs: ["scene"] },
  async (f) => {
    if (!f.made || f.kind !== "video") return
    const say = (x: Finding) => found({ level: x.level, says: x.says, seconds: x.at === null ? undefined : x.until === undefined ? x.at : [x.at, x.until] })
    if (f.manifest) for (const x of smallText(f.manifest)) say(x)
    // the text's sizes are said even where the faces wait for a scene reader
    const why = despite(f.abs)
    for (const x of cutFaces((await f.scene()).faces, RATE)) say(why && x.kind === "face-cut" ? { ...x, level: "warn", says: `${x.says} (despite: ${why})` } : x)
  },
)
