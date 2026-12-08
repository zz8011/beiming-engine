// The floor packs: beiming-raea's own measures of a picture, from its Rust (apps/check), held at their moments.
//   floor   a made video against the floor (`beiming-raea check VIDEO`, with its render manifest): clipped text, contrast, safe
//           areas, freezes, flashing, cues, loudness, blotching, a placeholder brand kit
//   stills  a composition as it's saved (`beiming-raea check EDIT.tsx --quick`): three stills rendered with their manifest, and
//           the text rules and the person's text taste on them; what it can't see waits for the export's floor
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { check, found } from "beiming-raea/check"
import type { FileFacts } from "../facts.ts"
import { BEIMING_RAEA, stem } from "../media.ts"
import { bookkeeping } from "./naming.ts"

export type Measured = { level: "error" | "warn" | "note"; says: string; fix?: string | null; frames?: [number, number] | null }

/** beiming-raea's measure of a file, its findings as it wrote them (-o) */
function measure(args: string[], cwd: string): Measured[] {
  const dir = mkdtempSync(path.join(os.tmpdir(), "beiming-raea-floor-"))
  try {
    const out = path.join(dir, "check.json")
    const run = (verb: string) => spawnSync(BEIMING_RAEA, [verb, ...args, "-o", out], { cwd, encoding: "utf8", env: { ...process.env, BEIMING_RAEA_RECORD: "off" }, maxBuffer: 1 << 24 })
    // `beiming-raea floor` since 12-04; a beiming-raea from before it measures as `beiming-raea check VIDEO`
    let r = run("floor")
    if (!existsSync(out)) r = run("check")
    if (!existsSync(out)) throw new Error(`beiming-raea floor ${args[0]} wrote no report: ${String(r.stderr || r.stdout).trim().slice(-200)}`)
    return (JSON.parse(readFileSync(out, "utf8")).findings ?? []) as Measured[]
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** a video's floor report, kept beside it */
export const FLOOR_EXT = "floor.json"
let version: string | undefined
const beiming_raeaVersion = () => (version ??= String(spawnSync(BEIMING_RAEA, ["--version"], { encoding: "utf8" }).stdout ?? "").trim())
const when = (f: string) => (existsSync(f) ? statSync(f).mtimeMs : 0)

/** A made video's floor findings: kept beside it (FILE.floor.json) and measured again only when the video or its
 *  manifest is newer, beiming-raea is another version, or the kept report holds an error. The measure took 26 s a cut and ran
 *  again on the same file at publish and at done (12-01). An error is always measured again, since what it names (a
 *  placeholder brand kit) can be put right without the video changing, and a kept error would hold a finished run. */
export function floorOf(abs: string, manifest: string | undefined, cwd: string, by: (args: string[], cwd: string) => Measured[] = measure): Measured[] {
  const kept = `${stem(abs)}.${FLOOR_EXT}`
  try {
    const k = JSON.parse(readFileSync(kept, "utf8")) as { beiming_raea: string; findings: Measured[] }
    const fresh = when(kept) >= when(abs) && (!manifest || when(kept) >= when(manifest))
    if (fresh && k.beiming_raea === beiming_raeaVersion() && !k.findings.some((x) => x.level === "error")) return k.findings
  } catch {}
  const findings = by([abs, ...(manifest ? ["--manifest", manifest] : [])], cwd)
  try {
    writeFileSync(kept, `${JSON.stringify({ beiming_raea: beiming_raeaVersion(), findings })}\n`)
  } catch {}
  return findings
}

const say = (x: Measured) => found({ level: x.level, says: x.says, fix: x.fix ?? undefined, frames: x.frames ?? undefined })

/** what the floor reports that isn't a fault in the delivery (12-04, round 26: 48 of Elfster's 85 floor lines were
 *  "3 words need 1.0 s to read" on captions, which follow speech at its own pace, and 4 a brand kit's provenance): a
 *  text's reading time is a brief's to ask for (the reading pack), where its kit came from is the brand step's */
export const NOT_A_FAULT = [/ words? need [0-9.]+ s to read/, /wasn't read from the brand/, /blocky patches in dark areas.*: the picture's own/]
/** blocky darks the floor couldn't trace to the encode (12-04, Body Shop: an ERROR on a 17 Mbps cut whose frame shows no
 *  blocks at full size; the footage's own compression, a phone's): an error only when it measured that the encode added
 *  them, a warning otherwise */
const UNTOLD = /blocky patches in dark areas.*(or the footage holds them|couldn't be told)/
/** the app's right-hand buttons start this far down (sdk/video/src/zones.ts RAIL, apps/check/text RAIL) */
const RAIL = 0.45
const RIGHT = /in the app's UI zone at the right \(keep [0-9]+ px clear\): its (?:box|letters) -?[0-9]+,(-?[0-9]+) [0-9]+x([0-9]+) in [0-9]+x([0-9]+)/
/** a beiming-raea from before the rail (12-05) held the right zone the whole height: text in it above the buttons isn't a fault
 *  (Body Shop's centred end card at 35% down was an error). Where more texts like it were found it's a warning, since
 *  one of those may reach the buttons */
function aboveRail(x: Measured): Measured | null {
  const m = RIGHT.exec(x.says)
  if (!m || +m[1] + +m[2] > RAIL * +m[3]) return x
  return / more like it/.test(x.says) ? { ...x, level: x.level === "error" ? "warn" : x.level } : null
}
export const faultsOf = (xs: Measured[]) =>
  xs
    .filter((x) => !NOT_A_FAULT.some((r) => r.test(x.says)))
    .map((x) => (x.level === "error" && UNTOLD.test(x.says) ? { ...x, level: "warn" as const } : x))
    .map(aboveRail)
    .filter((x): x is Measured => !!x)

export const floorPack = check<FileFacts>({ id: "floor", text: "no clipped text, low contrast, freeze, flash or loudness out of range", over: "file", at: ["render", "publish", "done"] }, async (f) => {
  if (!f.made || f.kind !== "video" || bookkeeping(f.path)) return
  const m = [`${stem(f.abs)}.render.json`, `${stem(f.abs)}.manifest.json`].find(existsSync)
  for (const x of faultsOf(floorOf(f.abs, m, f.root))) say(x)
})

export const stillsPack = check<FileFacts>({ id: "stills", text: "a composition's stills: no clipped or cramped text, nothing out of the safe areas", over: "file", at: ["edit"], needs: "render" }, async (f) => {
  if (!f.path.endsWith(".tsx")) return
  if (!readFileSync(f.abs, "utf8").includes("registerRoot")) return
  for (const x of measure([f.abs, "--quick"], f.root)) say(x)
})
