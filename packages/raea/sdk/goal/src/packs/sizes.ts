// The sizes pack (beiming-raea cloud's one-size-first method of #112, now a rule): one size first. Every concept, variant and version
// is made in one size until a person approves the work in it; then each other size is recut from the approved version
// (11-28, Shane: "always does all concepts first in one size or aspect ratio ... and then once approved we can then do
// any other resizes ... generally lean toward 9:16 first"). The approval is the brief's `open` item about "sizes",
// answered by the person (`by`).
// And every size by the end (11-30, Shane: "it will show completed but what about doing all the resizes"): Dutch
// finished on its 9:16 masters alone, the brief's 4:5, 1:1 and 16:9 never made. At done, every ad's newest version is
// there in every format its brief names (brief.ts cut `formats`), unless a person's answer to the open item about "sizes"
// says fewer.
import { check, found } from "beiming-raea/check"
import type { Job } from "../facts.ts"
import { adOf, bookkeeping, sizeOf } from "./naming.ts"

/** The size a made file is in, as a name says one (9x16): its name's, else a video's own shape (1080x1920 is 9x16).
 *  A picture with no size in its name is a still of the work, a sheet or a strip, not a size of an ad. Told by pixels
 *  alone, an ad named _9x16 beside its own 1080x1920 renders and one 540x960 still read as three sizes, and an agent
 *  with one size made couldn't stop for its sign-off (12-01). */
export function shapeOf(f: { path: string; kind?: string; width?: number | null; height?: number | null }): string | null {
  const named = sizeOf(f.path)
  if (named) return named
  if (f.kind !== "video" || !f.width || !f.height) return null
  const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a)
  const g = gcd(f.width, f.height)
  return `${f.width / g}x${f.height / g}`
}

export default check<Job>({ id: "sizes", text: "one size first: no other size before the first is approved", over: "job", at: ["render", "publish", "done"] }, async (j) => {
  const made = j.files.filter((f) => f.made && !bookkeeping(f.path) && (f.kind === "video" || f.kind === "image"))
  const sizes = new Map<string, string[]>()
  for (const f of made) {
    const s = shapeOf(f)
    if (s) sizes.set(s, [...(sizes.get(s) ?? []), f.path])
  }
  if (sizes.size < 2) return
  const open = j.contract?.kind === "cut" ? (j.contract.cut?.open ?? []) : []
  const approved = open.find((o) => o.about === "sizes" && o.answer?.trim() && o.by?.trim())
  if (approved) return
  const [first, ...rest] = [...sizes.entries()].sort((a, b) => b[1].length - a[1].length)
  found({
    says: `made in ${sizes.size} sizes before a person approved the first: ${first[0]} (${first[1].length} files), then ${rest.map(([s, fs]) => `${s} (${fs.length})`).join(", ")}`,
    fix: `finish and show every ad in ${first[0]} first; recut the other sizes from the approved version once a person answers the brief's open item about "sizes" (with \`by\`)`,
  })
})

/** a format as a name's size: "9:16" is 9x16 */
const asSize = (f: string) => f.replace(":", "x").toLowerCase()
/** a version's number in a name (v3), else 0 */
const versionOf = (name: string) => Number(/_v(\d+)(?=_|\.|$)/i.exec(name)?.[1] ?? 0)

export const allSizes = check<Job>({ id: "sizes-all", text: "every size the brief asks for, by the end", over: "job", at: ["done"] }, async (j) => {
  if (j.contract?.kind !== "cut") return
  const c = j.contract.cut
  const want = [...new Set([...(c?.formats ?? []), ...(c?.cuts ?? []).flatMap((p) => p.formats ?? [])].map(asSize))]
  if (want.length < 2) return
  const sizesItem = (c?.open ?? []).find((o) => o.about === "sizes" && o.answer?.trim() && o.by?.trim())
  // a person said which sizes (or that one is enough): only the sizes their answer names
  const wanted = sizesItem ? want.filter((s) => new RegExp(s.replace("x", "[:x]"), "i").test(sizesItem.answer ?? "")) : want
  if (wanted.length < 2) return
  const made = j.files.filter((f) => f.made && !bookkeeping(f.path) && (f.kind === "video" || f.kind === "image") && sizeOf(f.path))
  // each ad at its newest version, and the sizes that version is in
  const ads = new Map<string, { v: number; sizes: Set<string> }>()
  for (const f of made) {
    const ad = adOf(f.path), v = versionOf(f.path), s = sizeOf(f.path)!
    const cur = ads.get(ad)
    if (!cur || v > cur.v) ads.set(ad, { v, sizes: new Set([s]) })
    else if (v === cur.v) cur.sizes.add(s)
  }
  for (const [ad, { v, sizes }] of ads) {
    const missing = wanted.filter((s) => !sizes.has(s))
    if (!missing.length) continue
    found({
      says: `${ad} v${v} is in ${[...sizes].join(", ")} but the brief asks for ${wanted.join(", ")}: ${missing.join(", ")} not made`,
      fix: `recut ${ad} v${v} in ${missing.join(", ")} from the approved version (same version, a new size: ${ad}_v${v}_${missing[0]}), check each, and deliver them before you finish; a person's answer to the brief's open item about "sizes" is the only way to deliver fewer`,
    })
  }
})
