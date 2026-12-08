// The playable pack (docs/playables.feature PA19): a playable goal's export, read from the manifest `beiming-raea playable`
// writes beside its pages (out/playable/NAME.playable.json). Its pages each under the 5 MB cap, its compositions in the
// orientations the goal asks for (both unless it says one), exported since the game last changed, and every network
// it ships to written. The deliverables are the core/brief playable.rs list, mirrored here as cut.ts mirrors cut.rs.
import { existsSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { check, found } from "beiming-raea/check"
import type { PlayableGoal } from "beiming-raea/brief.gen"
import type { Contract } from "../contract.ts"
import type { Job } from "../facts.ts"

export const NETWORKS = ["applovin", "unity", "google", "meta", "moloco", "mintegral", "tiktok", "liftoff"] as const
const ZIPPED = new Set(["google", "mintegral", "tiktok"])
export const OUT = "out/playable"
/** every network's cap (apps/playable pages.rs CAP) */
export const CAP = 5 * 1024 * 1024

/** what `beiming-raea playable` says it wrote (apps/playable lib.rs Manifest) */
export interface PlayableManifest {
  name: string
  game: string
  orientation: "both" | "portrait" | "landscape"
  kinds: string[]
  compositions: { id: string; width: number; height: number; fps: number; frames: number }[]
  pages: { network: string; file: string; bytes: number }[]
  cap: number
}

/** the name its files land as: its own (`beiming-raea playable --name`), else the game's file name */
export const nameOf = (p: PlayableGoal) => p.name ?? path.basename(p.game, path.extname(p.game))
export const networksOf = (p: PlayableGoal): string[] => NETWORKS.filter((n) => !p.networks?.length || p.networks.includes(n))

export function deliverables(p: PlayableGoal): string[] {
  const n = nameOf(p)
  const out = networksOf(p).map((net) => `${OUT}/${n}-${net}.${ZIPPED.has(net) ? "zip" : "html"}`)
  out.push(`${OUT}/${n}-preview.html`, `${OUT}/${n}.playable.json`)
  if (p.video === true) out.push(`out/cuts/${n}_9x16.mp4`)
  return out
}

/** the playable goal of a job's contract, if it's one */
export const playableOf = (c: Contract | null): PlayableGoal | null => (c?.kind === "playable" ? (c.playable ?? null) : null)

export function readManifest(root: string, p: PlayableGoal): PlayableManifest | string {
  const rel = `${OUT}/${nameOf(p)}.playable.json`
  const abs = path.join(root, rel)
  if (!existsSync(abs)) return `${rel} isn't there: export it with beiming-raea playable ${p.game} -o ${OUT}${p.name ? ` --name ${p.name}` : ""}${p.orientation && p.orientation !== "both" ? ` --orientation ${p.orientation}` : ""}`
  try {
    return JSON.parse(readFileSync(abs, "utf8")) as PlayableManifest
  } catch (e) {
    return `${rel} doesn't read: ${e instanceof Error ? e.message : e}`
  }
}

export const playablePack = check<Job>({ id: "playable", text: "each network's page under 5 MB, in the orientations asked for, exported since the game last changed", over: "job", at: ["publish", "done"] }, async (j) => {
  const p = playableOf(j.contract)
  if (!p) return
  const m = readManifest(j.root, p)
  if (typeof m === "string") {
    found({ says: m, about: [p.game] })
    return
  }
  const want = p.orientation ?? "both"
  const shapes = new Set(m.compositions.map((c) => (c.height > c.width ? "portrait" : "landscape")))
  const asked: ("portrait" | "landscape")[] = want === "both" ? ["portrait", "landscape"] : [want]
  const missing = asked.filter((s) => !shapes.has(s))
  for (const s of missing)
    found({ says: `${p.game} registers no ${s} composition (it has ${m.compositions.map((c) => `${c.id} ${c.width}x${c.height}`).join(", ") || "none"})`, about: [p.game], fix: want === "both" ? "register a portrait and a landscape composition of the game, the host plays the one nearest the screen; or say orientation in the brief" : undefined })
  for (const pg of m.pages.filter((x) => x.bytes > CAP)) found({ says: `${pg.file} is ${Math.round(pg.bytes / 1024)} KB, over the ${CAP / 1024} KB cap`, about: [pg.file] })
  const written = new Set(m.pages.map((x) => x.network))
  for (const net of [...networksOf(p), "preview"].filter((n) => !written.has(n))) found({ says: `no ${net} page in the last export`, about: [`${OUT}/${nameOf(p)}-${net}`] })
  // exported since the game last changed: the manifest newer than the game's TSX
  const game = path.join(j.root, p.game)
  const manifest = path.join(j.root, OUT, `${nameOf(p)}.playable.json`)
  if (existsSync(game) && statSync(game).mtimeMs > statSync(manifest).mtimeMs) found({ says: `${p.game} changed after its last export: export it again`, about: [p.game] })
})
