// The render pack: what the render itself found as it drew (its manifest's `findings`: a missing font, clipping, a part
// out of place or under its planned detail, light that jumps, a frame drawn empty), held to the deliverable it made.
// Read, never measured again: the render's end checks saw every frame as it was drawn, which nothing after it can do
// as cheaply (12-04, Shane: "fix how every agent checks its work": one check, after the render, everything else
// reusing it). One line a kind of finding: its first, and how many more like it.
import { check, found } from "beiming-raea/check"
import type { FileFacts } from "../facts.ts"
import { bookkeeping } from "./naming.ts"

type Said = { check?: string; level?: string; says?: string; fix?: string | null; frames?: [number, number] | null }

/** what the floor pack measures again on the video itself (the app's UI zones): read there, not twice */
const MEASURED_AGAIN = new Set(["safe-area"])

/** the manifest's findings, one a kind: the first of each (by check and level), with how many more there were */
export function renderFindings(manifest: unknown): Said[] {
  const all = ((manifest as { findings?: Said[] } | null)?.findings ?? []).filter((x) => x && (x.level === "error" || x.level === "warn"))
  const firsts = new Map<string, Said & { more: number }>()
  for (const x of all) {
    const k = x.check ?? "render"
    if (MEASURED_AGAIN.has(k)) continue
    const key = `${k} ${x.level}`
    const had = firsts.get(key)
    if (had) had.more++
    else firsts.set(key, { ...x, more: 0 })
  }
  return [...firsts.values()].map((x) => ({ ...x, says: `${x.check ?? "render"}: ${x.says ?? ""}${x.more ? ` (and ${x.more} more like it)` : ""}` }))
}

export default check<FileFacts>({ id: "render", text: "nothing the render's own end checks found", over: "file", at: ["render", "publish", "done"] }, async (f) => {
  if (!f.made || bookkeeping(f.path) || !f.manifest) return
  for (const x of renderFindings(f.manifest))
    found({ level: x.level as "error" | "warn", says: x.says ?? "", fix: x.fix ?? undefined, frames: x.frames ?? undefined })
})
