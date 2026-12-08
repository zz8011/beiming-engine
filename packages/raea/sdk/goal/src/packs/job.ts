// The deliverables pack: every file the contract names (its own list, else its kind's: a cut's cuts, a goal's `file`
// rules, a kit's GLBs, LODs, thumbnails, lineup and kit.json, a shot's still or move, a scene's three stills).
import { existsSync, readdirSync, statSync } from "node:fs"
import path from "node:path"
import { check, found } from "beiming-raea/check"
import type { Contract } from "../contract.ts"
import type { Job } from "../facts.ts"
import { deliverables as cutFiles } from "./cut.ts"
import { deliverables as playableFiles } from "./playable.ts"

/** what must exist when the goal is done, relative to the brief's folder: its own list, else its kind's; and each of
 *  its `file` rules */
export function deliverablesOf(m: Contract | null): string[] {
  if (!m) return []
  const files = (m.rules ?? []).flatMap((r) => (r.file ? [r.file] : []))
  return [...new Set([...(m.deliverables?.length ? m.deliverables : byKind(m)), ...files])]
}

function byKind(m: Contract): string[] {
  switch (m.kind) {
    case "scene":
      return ["out/stills/"]
    case "kit":
      return [...(m.objects ?? []).flatMap((o) => [`out/kit/${o.id}/${o.id}.glb`, `out/kit/${o.id}/${o.id}_lod1.glb`, `out/kit/thumbs/${o.id}.png`]), "out/kit/lineup.png", "out/kit/kit.json", "review/refs.png"]
    case "shot":
      return (m.shots ?? []).map((s) => `out/shots/${s.name}.png|out/shots/${s.name}.mp4`)
    case "cut":
      return m.cut ? cutFiles(m.cut) : []
    case "playable":
      return m.playable ? playableFiles(m.playable) : []
    case "rules":
      return []
  }
}

const PICTURE = /\.(png|jpe?g|exr)$/i
/** one deliverable: a file, `a|b` (either), or `dir/` (three or more pictures in it); the files that answer it, or why not */
export function answered(root: string, want: string): string[] | string {
  if (want.endsWith("/")) {
    const d = path.join(root, want)
    const pics = existsSync(d) ? readdirSync(d).filter((n) => PICTURE.test(n)).map((n) => path.join(want, n)) : []
    return pics.length >= 3 ? pics : `${want} holds ${pics.length} picture${pics.length === 1 ? "" : "s"}; three or more`
  }
  const got = want.split("|").filter((w) => existsSync(path.join(root, w)) && statSync(path.join(root, w)).isFile())
  return got.length ? got : want.replace(/\|/g, " or ")
}

export const deliverablesPack = check<Job>({ id: "deliverables", text: "every deliverable exists", over: "job", at: ["done"] }, async (j) => {
  for (const want of j.deliverables) {
    const a = answered(j.root, want)
    if (typeof a === "string") found({ says: `missing: ${a}`, about: [want] })
  }
})
