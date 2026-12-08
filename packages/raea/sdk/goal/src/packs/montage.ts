// The montage pack (docs/goal.feature MK48-MK51): each delivered cut read as an editor reads it, cut by cut (Shane,
// 11-29, on Kuleshov, Eisenstein's methods of montage and Murch's Rule of Six). Murch weighs a cut's reasons: emotion
// 51%, story 23%, rhythm 10%, eye trace 7%, the screen's plane 5%, its 3D space 4%, and gives them up from the bottom:
// never story for rhythm, rhythm for eye trace. Emotion and story are the beats' `says` rules, judged by a fresh critic
// on the cut in sequence (contract.ts saysOf); this pack measures the rest, from the file's own frames:
//   pace     each beat's shots average within a third of its `asl`, and move as its `tempo` says (build: shorter as it
//            goes; release: longer; hold: even). Eisenstein's metric montage: tempo set by shot length. An error, as
//            the plan is a decision
//   eye      the focal point on either side of a cut (the largest face the scene reader finds, else where the frame's
//            contrast gathers) within 0.4 of the frame's diagonal: the eye shouldn't hunt for what to look at
//   plane    the picture's sideways motion on both sides of a cut not reversed (screen direction)
//   tone     no jump in brightness (0.25) or warmth (0.08) across a cut a beat doesn't start at (tonal montage)
// eye, plane and tone are warnings at each cut, in Murch's order; one becomes an error when it breaks at more than half
// of a file's cuts (a habit, not a choice). A cut on a word is the sound pack's (edit-on-sound), not this one's.
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { check, found } from "beiming-raea/check"
import type { CutBeat as Beat } from "beiming-raea/brief.gen"
import type { FileFacts } from "../facts.ts"
import { type Faces, Unmet } from "../media.ts"
import { cutOf } from "./cut.ts"

/** Murch's weights (In the Blink of an Eye), named in each finding so the order of giving up is plain */
export const MURCH = { emotion: 51, story: 23, rhythm: 10, eye: 7, plane: 5, space: 4 } as const
/** the width frames are read at (the height by the picture's shape) */
export const READ_W = 48
export const EYE_JUMP = 0.4
export const LUMA_JUMP = 0.25
export const WARMTH_JUMP = 0.08
/** sideways motion, in widths a second, below which a side counts as still */
export const MOVING = 0.15
/** a share of a beat's asl the shots may average off by */
export const ASL_SLACK = 1 / 3
/** a habit: one measure broken at more than this share of a file's cuts */
export const HABIT = 0.5

/** a frame read small: its grey (0..1) and its mean luma and warmth */
export type Frame = { grey: Float32Array; luma: number; warmth: number }
export type Read = { fps: number; w: number; h: number; frames: Frame[] }
export type Finding = { level: "error" | "warn"; kind: "pace" | "tempo" | "eye" | "plane" | "tone"; at: number | null; until?: number; says: string }

/** a video's frames, READ_W wide, from one ffmpeg pass */
export function read(file: string, fps: number, width: number, height: number): Read {
  const w = READ_W
  const h = Math.max(2, Math.round((READ_W * height) / width / 2) * 2)
  // into a file, not down a pipe: 13 MB of frames through the pipe took 9.7 s of a 35 s cut's read on a cloud box, and
  // 4.6 s into a file (12-01)
  const dir = mkdtempSync(path.join(tmpdir(), "beiming-raea-montage-read-"))
  let buf: Buffer
  try {
    const raw = path.join(dir, "frames.raw")
    const r = spawnSync("ffmpeg", ["-v", "error", "-an", "-i", file, "-vf", `scale=${w}:${h},format=rgb24`, "-f", "rawvideo", raw], { encoding: "utf8" })
    if (r.status !== 0) throw new Error(`ffmpeg couldn't read ${file}: ${String(r.stderr).trim().slice(-200)}`)
    buf = readFileSync(raw)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  const size = w * h * 3
  const frames: Frame[] = []
  for (let o = 0; o + size <= buf.length; o += size) {
    const grey = new Float32Array(w * h)
    let ls = 0
    let warm = 0
    for (let i = 0; i < w * h; i++) {
      const R = buf[o + i * 3] / 255
      const G = buf[o + i * 3 + 1] / 255
      const B = buf[o + i * 3 + 2] / 255
      const y = 0.2126 * R + 0.7152 * G + 0.0722 * B
      grey[i] = y
      ls += y
      const sum = R + G + B
      if (sum > 0.05) warm += (R - B) / sum
    }
    frames.push({ grey, luma: ls / (w * h), warmth: warm / (w * h) })
  }
  return { fps, w, h, frames }
}

const diff = (a: Frame, b: Frame) => {
  let s = 0
  for (let i = 0; i < a.grey.length; i++) s += Math.abs(a.grey[i] - b.grey[i])
  return s / a.grey.length
}
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b)
  return s.length ? s[Math.floor(s.length / 2)] : 0
}

/** the frames that start a new shot: a picture change well above its neighbours' (hard cuts; a dissolve isn't one) */
export function cutsOf(r: Read): number[] {
  const d = r.frames.map((f, i) => (i ? diff(r.frames[i - 1], f) : 0))
  const out: number[] = []
  for (let i = 1; i < d.length; i++) {
    const near = d.slice(Math.max(1, i - 6), i).concat(d.slice(i + 1, i + 7))
    if (d[i] > 0.1 && d[i] > 3 * median(near) + 0.02 && (!out.length || i - out[out.length - 1] >= 4)) out.push(i)
  }
  return out
}

/** where a frame's contrast gathers (0..1 from the top left): each pixel's difference from its neighbourhood, squared */
export function focal(f: Frame, w: number, h: number): [number, number] {
  let sx = 0
  let sy = 0
  let sw = 0
  const R = 3
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let m = 0
      let n = 0
      for (let yy = Math.max(0, y - R); yy <= Math.min(h - 1, y + R); yy++)
        for (let xx = Math.max(0, x - R); xx <= Math.min(w - 1, x + R); xx++) {
          m += f.grey[yy * w + xx]
          n++
        }
      const c = (f.grey[y * w + x] - m / n) ** 2
      sx += c * (x + 0.5)
      sy += c * (y + 0.5)
      sw += c
    }
  return sw > 1e-6 ? [sx / sw / w, sy / sw / h] : [0.5, 0.5]
}

/** the largest face's centre in the scene reader's frame nearest `t` (RATE a second), when it's in the same shot */
export function faceAt(faces: Faces[], rate: number, t: number, from: number, to: number): [number, number] | null {
  if (!rate) return null
  const i = Math.round(t * rate)
  const ts = i / rate
  if (ts < from || ts >= to) return null
  const fr = faces[i]
  if (!fr?.faces.length) return null
  const [x, y, w, h] = [...fr.faces].sort((a, b) => b[2] * b[3] - a[2] * a[3])[0]
  return [(x + w / 2) / fr.w, (y + h / 2) / fr.h]
}

/** sideways motion between two frames, in widths a second: the shift that best lines up their column profiles */
export function sideways(a: Frame, b: Frame, w: number, h: number, seconds: number): number {
  const col = (f: Frame) => Array.from({ length: w }, (_, x) => {
    let s = 0
    for (let y = 0; y < h; y++) s += f.grey[y * w + x]
    return s / h
  })
  const pa = col(a)
  const pb = col(b)
  const max = Math.floor(w / 6)
  let best = 0
  let bestErr = Infinity
  for (let s = -max; s <= max; s++) {
    let e = 0
    let n = 0
    for (let x = Math.max(0, -s); x < Math.min(w, w - s); x++) {
      e += Math.abs(pa[x] - pb[x + s])
      n++
    }
    // a small pull to no shift, so a flat or still picture reads as still
    const err = e / n + Math.abs(s) * 1e-4
    if (err < bestErr) {
      bestErr = err
      best = s
    }
  }
  return best / w / seconds
}

/** Kendall's tau of shot lengths against their order: below 0 they shorten, above they lengthen */
export function tau(xs: number[]): number {
  let c = 0
  let n = 0
  for (let i = 0; i < xs.length; i++)
    for (let j = i + 1; j < xs.length; j++) {
      c += Math.sign(xs[j] - xs[i])
      n++
    }
  return n ? c / n : 0
}

const s2 = (x: number) => `${x.toFixed(1)} s`

/** a beat's pace against its plan: the shots inside [from, to) from the cut frames */
export function pace(beats: Beat[], cuts: number[], fps: number, end: number): Finding[] {
  const out: Finding[] = []
  const starts = [0, ...cuts.map((c) => c / fps)]
  beats.forEach((b, i) => {
    const from = b.at
    const to = Math.min(end, beats[i + 1]?.at ?? end)
    if (to - from <= 0) return
    const inside = starts.filter((s) => s > from + 1e-6 && s < to - 1e-6)
    const asl = (to - from) / (inside.length + 1)
    if (b.asl && Math.abs(asl / b.asl - 1) > ASL_SLACK)
      out.push({ level: "error", kind: "pace", at: from, until: to, says: `beat ${i + 1} (${b.feel}): its shots average ${s2(asl)}, its asl is ${s2(b.asl)} (${asl > b.asl ? "too slow: cut it into more shots" : "too fast: hold its shots longer"}; rhythm, Murch ${MURCH.rhythm}%)` })
    if (b.tempo && b.tempo !== "hold") {
      const edges = [from, ...inside, to]
      const lens = edges.slice(1).map((e, k) => e - edges[k])
      if (lens.length < 3) out.push({ level: "error", kind: "tempo", at: from, until: to, says: `beat ${i + 1} (${b.feel}) should ${b.tempo === "build" ? "build" : "release"}, but it has ${lens.length} shot${lens.length === 1 ? "" : "s"}: a tempo needs three or more` })
      else {
        const t = tau(lens)
        if (b.tempo === "build" ? t > -0.2 : t < 0.2) out.push({ level: "error", kind: "tempo", at: from, until: to, says: `beat ${i + 1} (${b.feel}) should ${b.tempo === "build" ? "build: shots shorter as it goes" : "release: shots longer as it goes"}, but its shot lengths go ${lens.map((l) => l.toFixed(1)).join(", ")} s (rhythm, Murch ${MURCH.rhythm}%)` })
      }
    }
  })
  return out
}

/** what each cut keeps or breaks: eye trace, screen direction and tone, in Murch's order */
export function acrossCuts(r: Read, cuts: number[], o: { faces?: Faces[]; rate?: number; beatsAt?: number[] } = {}): Finding[] {
  const out: Finding[] = []
  const bounds = [0, ...cuts, r.frames.length]
  const tally = { eye: 0, plane: 0, tone: 0 }
  cuts.forEach((c, k) => {
    const t = c / r.fps
    const from = bounds[k]
    const to = bounds[k + 2]
    const A = r.frames[c - 1]
    const B = r.frames[c]
    const at = (f: Frame, frame: number, lo: number, hi: number) => (o.faces && faceAt(o.faces, o.rate ?? 0, frame / r.fps, lo / r.fps, hi / r.fps)) ?? focal(f, r.w, r.h)
    const fa = at(A, c - 1, from, c)
    const fb = at(B, c, c, to)
    const aspect = r.h / r.w
    const jump = Math.hypot(fa[0] - fb[0], (fa[1] - fb[1]) * aspect) / Math.hypot(1, aspect)
    if (jump > EYE_JUMP) {
      tally.eye++
      out.push({ level: "warn", kind: "eye", at: t, says: `the cut at ${s2(t)} moves the eye ${Math.round(jump * 100)}% of the frame (${where(fa)} to ${where(fb)}): put what matters after the cut near where the eye was (eye trace, Murch ${MURCH.eye}%)` })
    }
    const span = Math.min(3, c - from - 1, to - c - 1)
    if (span >= 2) {
      const va = sideways(r.frames[c - 1 - span], A, r.w, r.h, span / r.fps)
      const vb = sideways(B, r.frames[c + span], r.w, r.h, span / r.fps)
      if (Math.abs(va) > MOVING && Math.abs(vb) > MOVING && Math.sign(va) !== Math.sign(vb)) {
        tally.plane++
        out.push({ level: "warn", kind: "plane", at: t, says: `the cut at ${s2(t)} reverses screen direction (moving ${va > 0 ? "right" : "left"}, then ${vb > 0 ? "right" : "left"}): flip or reframe one side, or cut on a neutral move (the screen's plane, Murch ${MURCH.plane}%)` })
      }
    }
    const meant = (o.beatsAt ?? []).some((b) => Math.abs(b - t) < 0.25)
    const dl = B.luma - A.luma
    const dw = B.warmth - A.warmth
    if (!meant && (Math.abs(dl) > LUMA_JUMP || Math.abs(dw) > WARMTH_JUMP)) {
      tally.tone++
      const what = Math.abs(dl) > LUMA_JUMP ? `${dl > 0 ? "brighter" : "darker"} by ${Math.round(Math.abs(dl) * 100)}%` : `${dw > 0 ? "warmer" : "cooler"} by ${dw.toFixed(2)}`
      out.push({ level: "warn", kind: "tone", at: t, says: `the cut at ${s2(t)} jumps ${what} inside a beat: match the two shots' light, or start a beat there (tonal montage)` })
    }
  })
  if (cuts.length >= 2)
    for (const kind of ["eye", "plane", "tone"] as const)
      if (tally[kind] / cuts.length > HABIT)
        out.push({ level: "error", kind, at: null, says: `${tally[kind]} of ${cuts.length} cuts break ${kind === "eye" ? "eye trace" : kind === "plane" ? "screen direction" : "tone"}: a habit of the cut, not a choice` })
  return out
}

/** a video's montage findings, kept beside it */
export const MONTAGE_EXT = "montage.json"

/** A video's findings from `measure`, kept beside it (FILE.montage.json) and measured again only when the video is
 *  newer or what they were measured against (`given`: its beats, its scene reading) is another. Reading a 35 s cut's
 *  frames took 7 s each time the goal was checked, on files that hadn't changed (12-01). */
export function keptOr(abs: string, given: string, measure: () => Finding[]): Finding[] {
  const kept = `${abs.replace(/\.[^./]+$/, "")}.${MONTAGE_EXT}`
  try {
    const k = JSON.parse(readFileSync(kept, "utf8")) as { given: string; findings: Finding[] }
    if (statSync(kept).mtimeMs >= statSync(abs).mtimeMs && k.given === given) return k.findings
  } catch {}
  const findings = measure()
  try {
    writeFileSync(kept, `${JSON.stringify({ given, findings })}\n`)
  } catch {}
  return findings
}

const where = ([x, y]: [number, number]) => `${y < 0.34 ? "top" : y > 0.66 ? "bottom" : "middle"} ${x < 0.34 ? "left" : x > 0.66 ? "right" : "centre"}`

export default check<FileFacts>(
  { id: "montage", text: "each cut's pace kept to its beats, and eye trace, screen direction and tone kept across its cuts", over: "file", at: ["render", "publish", "done"] },
  async (f) => {
    if (!f.made || f.kind !== "video" || !f.width || !f.height) return
    const c = f.contract?.kind === "cut" ? f.contract.cut : undefined
    const plan = c ? cutOf(c, f.path) : null
    const beats = plan?.plan.beats ?? []
    let faces: Faces[] | undefined
    let rate = 0
    try {
      const sc = await f.scene()
      faces = sc.faces
      rate = sc.rate
    } catch (e) {
      // no scene reader here: the frame's contrast stands in for faces
      if (!(e instanceof Unmet)) throw e
    }
    const say = (x: Finding) => found({ level: x.level, says: x.says, seconds: x.at === null ? undefined : x.until === undefined ? x.at : [x.at, x.until] })
    for (const x of keptOr(f.abs, JSON.stringify({ beats, faces: faces?.length ?? null, rate }), () => {
      const r = read(f.abs, f.fps, f.width!, f.height!)
      if (r.frames.length < 2) return []
      const cuts = cutsOf(r)
      return [...pace(beats, cuts, r.fps, r.frames.length / r.fps), ...acrossCuts(r, cuts, { faces, rate, beatsAt: beats.map((b) => b.at) })]
    }))
      say(x)
  },
)
