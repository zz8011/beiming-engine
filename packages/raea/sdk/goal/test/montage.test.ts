// MK48-MK51: the montage pack on small videos made here with ffmpeg, cut by cut: the cuts found, eye trace, screen
// direction and tone across each, a habit made an error, and each beat's pace and tempo against its plan.
import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { CutBeat as Beat } from "beiming-raea/brief.gen"
import { acrossCuts, cutsOf, pace, read, tau } from "../src/packs/montage.ts"

const W = 96
const H = 170
const dir = mkdtempSync(path.join(tmpdir(), "beiming-raea-montage-"))
const ff = (args: string[]) => {
  const r = spawnSync("ffmpeg", ["-v", "error", "-y", ...args])
  if (r.status !== 0) throw new Error(String(r.stderr))
}
/** a shot: a box of `box` colour on `bg`, its x moving by `x` (an ffmpeg expression in t), for `d` seconds */
function shot(name: string, bg: string, x: string, y: number, d = 1, box = "white"): string {
  const out = path.join(dir, `${name}.mp4`)
  ff(["-f", "lavfi", "-i", `color=c=${bg}:s=${W}x${H}:r=30:d=${d}`, "-f", "lavfi", "-i", `color=c=${box}:s=20x40:r=30:d=${d}`, "-filter_complex", `[0][1]overlay=x='${x}':y=${y}:shortest=1,format=yuv420p`, "-c:v", "libx264", "-preset", "ultrafast", "-qp", "0", out])
  return out
}
function cut(name: string, shots: string[]): string {
  const out = path.join(dir, `${name}.mp4`)
  ff([...shots.flatMap((s) => ["-i", s]), "-filter_complex", `${shots.map((_, i) => `[${i}:v]`).join("")}concat=n=${shots.length}:v=1,format=yuv420p`, "-c:v", "libx264", "-preset", "ultrafast", "-qp", "0", out])
  return out
}
const kinds = (fs: { kind: string }[]) => fs.map((x) => x.kind)

test("a cut from a box at the top left to one at the bottom right moves the eye; the same place keeps it", () => {
  const jump = read(cut("jump", [shot("tl", "black", "6", 10), shot("br", "0x101010", "70", 120)]), 30, W, H)
  const cs = cutsOf(jump)
  expect(cs).toEqual([30])
  expect(kinds(acrossCuts(jump, cs))).toContain("eye")
  const kept = read(cut("kept", [shot("tl2", "black", "6", 10), shot("tl3", "0x101010", "8", 14, 1, "yellow")]), 30, W, H)
  expect(kinds(acrossCuts(kept, cutsOf(kept)))).not.toContain("eye")
})

test("motion to the right, then to the left, reverses screen direction; right then right keeps it", () => {
  const flip = read(cut("flip", [shot("r1", "black", "5+t*60", 60), shot("l1", "0x202020", "70-t*60", 60)]), 30, W, H)
  expect(kinds(acrossCuts(flip, cutsOf(flip)))).toContain("plane")
  const same = read(cut("same", [shot("r2", "black", "5+t*60", 60), shot("r3", "0x202020", "5+t*60", 60)]), 30, W, H)
  expect(kinds(acrossCuts(same, cutsOf(same)))).not.toContain("plane")
})

test("a jump from dark to bright inside a beat is a tonal break; where a beat starts, it's meant", () => {
  const r = read(cut("tone", [shot("dark", "0x101010", "30", 60), shot("bright", "0xd0d0d0", "30", 60, 1, "black")]), 30, W, H)
  const cs = cutsOf(r)
  expect(kinds(acrossCuts(r, cs))).toContain("tone")
  expect(kinds(acrossCuts(r, cs, { beatsAt: [0, 1] }))).not.toContain("tone")
})

test("one measure broken at more than half the cuts is an error: a habit, not a choice", () => {
  const r = read(cut("habit", [shot("h1", "black", "6", 10), shot("h2", "0x303030", "70", 120), shot("h3", "black", "6", 10), shot("h4", "0x303030", "70", 120)]), 30, W, H)
  const fs = acrossCuts(r, cutsOf(r))
  expect(fs.filter((x) => x.kind === "eye" && x.level === "error").length).toBe(1)
})

test("a beat's shots average within a third of its asl; build shortens and release lengthens", () => {
  const beats: Beat[] = [
    { at: 0, feel: "a chore left undone", asl: 2 },
    { at: 6, feel: "rising panic", tempo: "build" },
    { at: 10, feel: "relief", tempo: "release" },
  ]
  // shots: 0-2-4-6 (asl 2), then 6-8-9.2-9.8-10 (shortening), then 10-10.4-11.2-12.8 (lengthening)
  const cuts = [2, 4, 6, 8, 9.2, 9.8, 10, 10.4, 11.2].map((s) => Math.round(s * 30))
  expect(pace(beats, cuts, 30, 12.8)).toEqual([])
  const slow = pace([{ at: 0, feel: "a chore left undone", asl: 1 }], [], 30, 6)
  expect(slow[0]).toMatchObject({ kind: "pace", level: "error" })
  expect(slow[0].says).toContain("too slow")
  const flat = pace([{ at: 0, feel: "rising panic", tempo: "build" }], [30, 60, 90], 30, 4)
  expect(flat[0]).toMatchObject({ kind: "tempo" })
  expect(tau([3, 2, 1])).toBe(-1)
})
