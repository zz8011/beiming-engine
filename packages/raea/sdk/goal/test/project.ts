// A project on disk for the runner's tests: brief.ts as plain data (no beiming-raea import, so any runner loads it), files
// put where they're named and dated where a test needs them.
import { mkdirSync, mkdtempSync, openSync, closeSync, readFileSync, utimesSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"

export const CLIP = path.resolve(import.meta.dir, "../../../engine/rune/media/tests/fixtures/clip.mp4")

export function project(goal: unknown): string {
  const d = mkdtempSync(path.join(os.tmpdir(), "beiming-raea-goal-test-"))
  writeFileSync(path.join(d, "brief.ts"), `export default ${JSON.stringify({ title: "test", goal }, null, 1)}\n`)
  return d
}

export function put(d: string, rel: string, bytes: string | Uint8Array): string {
  const p = path.join(d, rel)
  mkdirSync(path.dirname(p), { recursive: true })
  writeFileSync(p, bytes)
  return p
}

/** `p` as changed `secs` from now */
export function touch(p: string, secs: number) {
  const t = Date.now() / 1000 + secs
  closeSync(openSync(p, "r"))
  utimesSync(p, t, t)
}

/** words said evenly from 0.5 s, one every 0.6 s, as `beiming-raea words` writes them */
export const words = (line: string) => JSON.stringify(line.split(/\s+/).filter(Boolean).map((t, i) => ({ text: t, start: 0.5 + i * 0.6, end: 0.8 + i * 0.6 })))

/** a delivered cut: the test clip, dated a minute ago, with its words written after it */
export function deliver(d: string, file: string, said: string) {
  const f = put(d, file, readFileSync(CLIP))
  touch(f, -60)
  put(d, file.replace(/\.mp4$/, ".words.json"), words(said))
}
