// Where text can go in a shot, and text laid where it hides what the shot is about (11-29, Shane on Dutch: "text being
// weirdly placed over footage where it blocks a person or place, dont we have methods of correctly guessing where text
// needs to go based on the scene? ... the rule of thirds, and placement of things over the scene").
//
// A frame's scene (the farm's POST /v1/scene: a person mask as a grid, faces, and the things a shot is about, a dog, a
// phone, a cup) becomes a cost for each grid cell: a face most, then a thing, then a person in the shot (the body
// itself, and the box around them a little), then the edges a phone's own buttons and captions cover; open ground is
// free. A text's cost is the mean of the cells it covers. A text is badly placed when it covers a face or a thing, or
// a person, and a place of the same size costs much less; that place is what's said.
// Over a face or a thing it's an error; over a person's body alone, a warning.
//
//   beiming-raea make place FILE [--at S[,S...]] [--box WxH] [-o REPORT.json]
//       FILE (a take or an export, a picture or a video) read at those seconds (a video: one a second, at most 12):
//       the clearest places for a box WxH (in a 1080-wide frame; a caption, 840x110, by default), best first, as its
//       top-left in pixels and in shares of the frame, and what each covers.
import path from "node:path"
import { check, found } from "beiming-raea/check"
import type { FileFacts } from "../facts.ts"
import { RATE } from "../media.ts"
import { quote } from "../text.ts"

/** a frame's scene, as the farm reads it (deploy/modal/farm_scene.py), in the pixels of the frame it was sent */
/** the scene reader's reading of a frame's text: [x, y, w, h, text, score] a line (the captions pack) */
export type TextLine = [number, number, number, number, string, number]
export type Scene = { w: number; h: number; grid: { cols: number; rows: number; people: string[] }; things: Thing[]; faces: Thing[]; texts?: TextLine[] } | null
/** [x, y, w, h, label, score] */
export type Thing = [number, number, number, number, string, number]
/** a box in shares of the frame: x, y, w, h */
export type Box = [number, number, number, number]

/** what each covered cell costs */
const COST = { face: 10, thing: 6, body: 4, subject: 2, crowd: 0.5, edge: 5 }
/** a person whose box is this share of the frame's height or more is in the shot; smaller ones are passers-by */
const SUBJECT_MIN = 0.25
/** a face this share of the frame's height or more is someone in the shot (frames.ts FACE_MIN); smaller, a passer-by */
const FACE_IN_SHOT = 0.05
/** a thing this share of the frame's area or more is what the shot shows (a dog at someone's feet, a phone held up) */
const THING_MIN = 0.006
/** a text is badly placed when it costs this much or more, and a clear place costs this much less */
export const BAD = 1.6
export const BETTER = 1.2

/** the edges a phone's own interface covers on a tall frame (Reels and TikTok: the header, the buttons on the right,
 *  the caption and the bar at the bottom), in shares; a wide or square frame keeps a 5% margin all round */
export function safe(w: number, h: number): { top: number; bottom: number; left: number; right: number } {
  return h / w > 1.5 ? { top: 0.07, bottom: 0.2, left: 0.04, right: 0.12 } : { top: 0.05, bottom: 0.05, left: 0.05, right: 0.05 }
}

export type Cost = { cols: number; rows: number; cost: Float32Array; why: Uint8Array }
/** why a cell costs what it does: 0 open, 1 crowd, 2 a person's box, 3 a body, 4 a thing, 5 a face, 6 the edge */
export const WHY = ["open ground", "passers-by", "a person in the shot", "a person in the shot", "", "a face", "the phone's own interface", "other text on screen"]

/** a box (shares) overlapping another by this share of the smaller one is the same place */
const overlaps = (a: Box, b: Box, share: number) => {
  const ix = Math.max(0, Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]))
  const iy = Math.max(0, Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]))
  return ix * iy > share * Math.min(a[2] * a[3], b[2] * b[3])
}
const shareOf = (s: NonNullable<Scene>, t: Thing): Box => [t[0] / s.w, t[1] / s.h, t[2] / s.w, t[3] / s.h]

/** a scene as a cost per grid cell, and what each cell holds. `ours`: the render's own texts on this frame (the words
 *  the farm read there are ours, not the shot's); `others`: the ones a place must also stay off */
export function costs(s: NonNullable<Scene>, ours: Box[] = [], others: Box[] = []): Cost {
  const { cols, rows, people } = s.grid
  const cost = new Float32Array(cols * rows)
  const why = new Uint8Array(cols * rows)
  const set = (c: number, r: number, v: number, k: number) => {
    if (c < 0 || r < 0 || c >= cols || r >= rows) return
    const i = r * cols + c
    if (v > cost[i]) {
      cost[i] = v
      why[i] = k
    }
  }
  const cells = (t: Thing, pad = 0, inset = 0) => {
    const [x, y, w, h] = t
    const c0 = Math.floor(((x + w * inset) / s.w) * cols) - pad
    const c1 = Math.ceil(((x + w * (1 - inset)) / s.w) * cols) - 1 + pad
    const r0 = Math.floor((y / s.h) * rows) - pad
    const r1 = Math.ceil(((y + h) / s.h) * rows) - 1 + pad
    const out: [number, number][] = []
    for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) out.push([c, r])
    return out
  }
  const persons = s.things.filter((t) => t[4] === "person")
  for (const p of persons) {
    const inShot = p[3] >= s.h * SUBJECT_MIN
    // a person's box is loose around the body (the air between arms and legs): its middle costs more than its sides
    for (const [c, r] of cells(p)) set(c, r, inShot ? COST.subject : COST.crowd, inShot ? 2 : 1)
    if (inShot) for (const [c, r] of cells(p, 0, 0.15)) set(c, r, COST.subject + 1, 2)
  }
  // the body itself, where the mask sees it (a light coat it can miss; a card laid over it hides it, hence the box)
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) if (Number(people[r]?.[c] ?? 0) >= 4) set(c, r, COST.body, 3)
  for (const t of s.things) {
    if (t[4] === "person") continue
    if (t[4] === "text" ? ours.some((o) => overlaps(o, shareOf(s, t), 0.4)) : (t[2] * t[3]) / (s.w * s.h) < THING_MIN) continue
    for (const [c, r] of cells(t)) set(c, r, COST.thing, 4)
  }
  for (const o of others) for (const [c, r] of cells([o[0] * s.w, o[1] * s.h, o[2] * s.w, o[3] * s.h, "overlay", 1])) set(c, r, COST.thing, 7)
  // a face and a cell around it: hair, chin, the mic at the mouth
  for (const f of s.faces) {
    if (f[3] >= s.h * FACE_IN_SHOT) for (const [c, r] of cells(f, 1)) set(c, r, COST.face, 5)
    else for (const [c, r] of cells(f)) set(c, r, COST.crowd + 1, 1)
  }
  const sf = safe(s.w, s.h)
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++) {
      const x = (c + 0.5) / cols
      const y = (r + 0.5) / rows
      if (y < sf.top || y > 1 - sf.bottom || x < sf.left || x > 1 - sf.right) set(c, r, COST.edge, 6)
    }
  return { cols, rows, cost, why }
}

/** labels of the things that make cells cost, for saying what a text covers */
function thingsUnder(s: NonNullable<Scene>, b: Box, ours: Box[] = []): string[] {
  const out = new Set<string>()
  for (const t of [...s.faces, ...s.things]) {
    if (t[4] === "text" && ours.some((o) => overlaps(o, shareOf(s, t), 0.4))) continue
    if (t[4] === "person" && t[3] < s.h * SUBJECT_MIN) continue
    if (t[4] === "face" && t[3] < s.h * FACE_IN_SHOT) continue
    if (t[4] !== "person" && t[4] !== "face" && (t[2] * t[3]) / (s.w * s.h) < THING_MIN) continue
    const [x, y, w, h] = [t[0] / s.w, t[1] / s.h, t[2] / s.w, t[3] / s.h]
    const ix = Math.max(0, Math.min(b[0] + b[2], x + w) - Math.max(b[0], x))
    const iy = Math.max(0, Math.min(b[1] + b[3], y + h) - Math.max(b[1], y))
    if (ix * iy > 0.12 * Math.min(w * h, b[2] * b[3])) out.add(t[4] === "person" ? "a person in the shot" : t[4] === "face" ? "a face" : t[4] === "text" ? "words in the shot (a sign)" : `a ${t[4].replace(/_/g, " ")}`)
  }
  return [...out]
}

/** the mean cost of the cells a box covers (each cell weighted by how much of it the box covers) */
export function boxCost(k: Cost, b: Box): number {
  let sum = 0
  let area = 0
  const c0 = Math.max(0, Math.floor(b[0] * k.cols))
  const c1 = Math.min(k.cols - 1, Math.ceil((b[0] + b[2]) * k.cols) - 1)
  const r0 = Math.max(0, Math.floor(b[1] * k.rows))
  const r1 = Math.min(k.rows - 1, Math.ceil((b[1] + b[3]) * k.rows) - 1)
  for (let r = r0; r <= r1; r++)
    for (let c = c0; c <= c1; c++) {
      const ox = Math.min(b[0] + b[2], (c + 1) / k.cols) - Math.max(b[0], c / k.cols)
      const oy = Math.min(b[1] + b[3], (r + 1) / k.rows) - Math.max(b[1], r / k.rows)
      const a = Math.max(0, ox) * Math.max(0, oy)
      sum += a * k.cost[r * k.cols + c]
      area += a
    }
  return area ? sum / area : 0
}

/** where a box of this size costs least, over several frames together (a text's whole time on screen): candidates
 *  every 2% down and, for a box narrower than the frame's safe width, across too; a box on a third line (the rule of
 *  thirds) wins a tie */
export function places(ks: Cost[], w: number, h: number, size: [number, number], n = 3): { box: Box; cost: number }[] {
  const sf = safe(w, h)
  const out: { box: Box; cost: number }[] = []
  const xs: number[] = []
  const span = 1 - sf.left - sf.right - size[0]
  if (span <= 0.02) xs.push(Math.max(0, (1 - size[0]) / 2))
  else for (let x = sf.left; x <= sf.left + span + 1e-9; x += span / 4) xs.push(x)
  for (let y = sf.top; y + size[1] <= 1 - sf.bottom + 1e-9; y += 0.02)
    for (const x of xs) {
      const b: Box = [x, y, size[0], size[1]]
      const c = ks.reduce((s, k) => s + boxCost(k, b), 0) / ks.length
      const mid = y + size[1] / 2
      const third = Math.min(Math.abs(mid - 1 / 3), Math.abs(mid - 2 / 3))
      // a wide box (a caption, a card) reads best centred; a narrow one may sit to a side
      const centre = size[0] > 0.4 ? Math.abs(x + size[0] / 2 - (sf.left + (1 - sf.right)) / 2) * 1.5 : 0
      out.push({ box: b, cost: c + third * 0.3 + centre })
    }
  out.sort((a, b) => a.cost - b.cost)
  // the best few, apart from each other
  const picked: { box: Box; cost: number }[] = []
  for (const o of out) {
    if (picked.some((p) => Math.abs(p.box[1] - o.box[1]) < size[1] && Math.abs(p.box[0] - o.box[0]) < size[0])) continue
    picked.push(o)
    if (picked.length >= n) break
  }
  return picked
}

export type Finding = { level: "error" | "warn"; kind: "text-over"; at: number | null; until?: number; says: string }

const px = (v: number, dim: number) => Math.round(v * dim)

/** each text the render's manifest shows, against the scenes of the frames it's on (sampled `rate` a second): one
 *  finding a text, when it covers a face, a thing or a person and a clearer place of its size exists */
export function textOver(manifest: any, scenes: Scene[], rate: number): Finding[] {
  const W = Number(manifest?.width) || 1080
  const H = Number(manifest?.height) || 1920
  const fps = Number(manifest?.fps) || 30
  // each text: its box (the ink with a margin, or the laid-out box when that's no bigger than twice the ink: a card's
  // own box), and the sampled frames it's on
  type On = { text: string; box: Box; from: number; to: number; frames: number[] }
  // every text's box on each sampled frame
  const onFrame = new Map<number, Box[]>()
  const texts = new Map<string, On>()
  for (const fr of (manifest?.frames ?? []) as any[]) {
    const t0 = Number(fr?.frame ?? 0) / fps
    const i = Math.round(t0 * rate)
    if (Math.abs(i / rate - t0) > 0.5 / fps) continue
    for (const t of (fr?.text ?? []) as any[]) {
      const text = String(t?.text ?? "").trim()
      if (!text || (t?.opacity ?? 1) <= 0.3) continue
      const ink = (t?.ink ?? t?.box) as number[] | undefined
      const lay = t?.box as number[] | undefined
      if (!ink || ink.length < 4) continue
      const useBox = lay && lay[2] * lay[3] <= 2 * ink[2] * ink[3]
      const b = useBox ? lay! : [ink[0] - 12, ink[1] - 8, ink[2] + 24, ink[3] + 16]
      const box: Box = [b[0] / W, b[1] / H, b[2] / W, b[3] / H]
      const key = `${text}@${box.map((v) => v.toFixed(2)).join(",")}`
      onFrame.set(i, [...(onFrame.get(i) ?? []), box])
      const on = texts.get(key) ?? { text, box, from: t0, to: t0, frames: [] }
      on.to = t0
      if (!on.frames.includes(i)) on.frames.push(i)
      texts.set(key, on)
    }
  }
  // lines stacked into one block (a checklist, a two-line caption, a card's title and its line) move together: texts on
  // the same frames whose boxes touch or nearly touch, one under the other
  const all = [...texts.values()].sort((p, q) => p.box[1] - q.box[1])
  const blocks: (On & { lines: number })[] = []
  for (const t of all) {
    const near = blocks.find((b) => {
      const shared = t.frames.filter((f) => b.frames.includes(f)).length
      const gap = t.box[1] - (b.box[1] + b.box[3])
      const ox = Math.min(b.box[0] + b.box[2], t.box[0] + t.box[2]) - Math.max(b.box[0], t.box[0])
      return shared * 2 >= Math.min(t.frames.length, b.frames.length) && gap < 0.02 && gap > -t.box[3] && ox > 0
    })
    if (!near) {
      blocks.push({ ...t, frames: [...t.frames], lines: 1 })
      continue
    }
    const x0 = Math.min(near.box[0], t.box[0])
    const y0 = Math.min(near.box[1], t.box[1])
    const x1 = Math.max(near.box[0] + near.box[2], t.box[0] + t.box[2])
    const y1 = Math.max(near.box[1] + near.box[3], t.box[1] + t.box[3])
    near.box = [x0, y0, x1 - x0, y1 - y0]
    near.from = Math.min(near.from, t.from)
    near.to = Math.max(near.to, t.to)
    near.lines++
  }
  const out: Finding[] = []
  for (const on of blocks) {
    // the scene's cost on each of the block's frames: our own texts there aren't the shot's words, and the other texts
    // on screen are places it can't go
    const costAt = (i: number) => {
      const s = scenes[i]
      if (!s) return null
      const ours = onFrame.get(i) ?? []
      return costs(s, ours, ours.filter((b) => !overlaps(b, on.box, 0.5)))
    }
    const ks = on.frames.map(costAt).filter((k): k is Cost => !!k)
    if (!ks.length) continue
    const here = ks.reduce((s, k) => s + boxCost(k, on.box), 0) / ks.length
    if (here < BAD) continue
    const best = places(ks, W, H, [on.box[2], on.box[3]], 1)[0]
    const under = [...new Set(on.frames.flatMap((i) => (scenes[i] ? thingsUnder(scenes[i]!, on.box, onFrame.get(i) ?? []) : [])))]
    const what = under.length ? under.join(", ") : "what the shot shows"
    const q = `“${quote(on.text, 40)}”${on.lines > 1 ? ` (and the ${on.lines - 1} line${on.lines > 2 ? "s" : ""} under it)` : ""}`
    const when = on.to - on.from < 0.5 ? `at ${on.from.toFixed(1)} s` : `from ${on.from.toFixed(1)} s to ${on.to.toFixed(1)} s`
    if (best && best.cost <= here - BETTER) {
      // an error only for what a shot can't lose: a face, or the thing it shows (the product, the dog, a phone held
      // up). A caption over someone's coat with clearer ground elsewhere is a warning with the place said (12-01: two
      // people fill a 9:16 interview frame, each caption's clearest place is a different one, and an agent spent
      // hours cropping shots and rendering again to clear errors a steady caption position can't)
      // 12-05, Shane's rule list for a cut: text over a face, a sign or the app's buttons. Over anything else the
      // detector names (a dog, a suitcase, a coat) it's a warning with the place said: run 12 held "covers a suitcase"
      // as an error
      const hard = under.some((u) => u === "a face" || u.startsWith("words in the shot"))
      out.push({ level: hard ? "error" : "warn", kind: "text-over", at: on.from, until: on.to, says: `${q} covers ${what} ${when}: move it to left ${px(best.box[0], W)} px, top ${px(best.box[1], H)} px (${Math.round(best.box[1] * 100)}% down), which is clear there. beiming-raea make place shows the clear places in a shot` })
    } else if (under.includes("a face")) {
      out.push({ level: "error", kind: "text-over", at: on.from, until: on.to, says: `${q} covers a face ${when} and no place of its size is clear: make it smaller, put it on a shot with room, or cut to one` })
    } else if (here >= BAD + 1.5) {
      out.push({ level: "warn", kind: "text-over", at: on.from, until: on.to, says: `${q} covers ${what} ${when}, and no place of its size is clear in this shot: make it smaller, show it on a shot with room (a wider one, a cutaway), or as a card of its own` })
    }
  }
  return out.sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
}

/** `beiming-raea make place`'s answer for a set of scenes and a box size (in a 1080-wide frame's pixels) */
export function placeReport(file: string, scenes: Scene[], size: [number, number]) {
  const ss = scenes.filter((s): s is NonNullable<Scene> => !!s)
  if (!ss.length) return { file, places: [] }
  const w = ss[0].w
  const h = ss[0].h
  const scale = 1080 / Math.min(w, h)
  const W = w * scale
  const H = h * scale
  const share: [number, number] = [size[0] / W, size[1] / H]
  const ks = ss.map((s) => costs(s))
  const ps = places(ks, w, h, share, 3)
  return {
    file: path.basename(file),
    frame: [Math.round(W), Math.round(H)],
    box: size,
    places: ps.map((p) => ({ left: px(p.box[0], W), top: px(p.box[1], H), at: `${Math.round(p.box[1] * 100)}% down`, cost: Math.round(p.cost * 100) / 100, covers: [...new Set(ss.flatMap((s) => thingsUnder(s, p.box)))] })),
  }
}

export default check<FileFacts>(
  { id: "place", text: "no text over a face, hands or what the shot is about where a clear place of its size exists", over: "file", at: ["render", "publish", "done"], needs: ["scene"] },
  async (f) => {
    if (!f.made || f.kind !== "video" || !f.manifest?.frames?.length) return
    const { scenes } = await f.scene()
    for (const x of textOver(f.manifest, scenes, RATE)) found({ level: x.level, says: x.says, seconds: x.at === null ? undefined : x.until === undefined ? x.at : [x.at, x.until] })
  },
)
