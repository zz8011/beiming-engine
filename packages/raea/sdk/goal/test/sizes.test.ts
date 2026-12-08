// The sizes pack's end (11-30, Shane: "it will show completed but what about doing all the resizes"): at done, every ad's
// newest version in every format the brief names, unless a person's answer about "sizes" says fewer.
import { beforeAll, expect, test } from "bun:test"
import { goalCheck } from "../src/run.ts"
import { CLIP, project, put } from "./project.ts"
import { readFileSync } from "node:fs"
import { shapeOf } from "../src/packs/sizes.ts"

beforeAll(() => {
  process.env.BEIMING_RAEA_REAL = "/usr/bin/false"
  delete process.env.BEIMING_RAEA_CLOUD_GPU_URL
})
const off = { words: false, sound: false, frames: false, place: false, floor: false, stills: false, seen: false, naming: false, captions: false, voice: false, reading: false, montage: false, quotes: false, count: false, open: false, say: false, never: false, cta: false, shape: false }
const contract = (open: unknown[] = []) => ({ kind: "cut", packs: off, cut: { brief: "media/brief.txt", formats: ["9:16", "4:5", "1:1"], cuts: [{ id: "a1" }], open } })
const clip = readFileSync(CLIP)
const all = async (open: unknown[] = [], files: string[]) => {
  const d = project(contract(open))
  put(d, "media/brief.txt", "Deliver 9:16, 4:5 and 1:1.\n")
  for (const f of files) put(d, f, clip)
  const r = await goalCheck({ cwd: d, at: "done" })
  return r.findings.filter((x) => /sizes/.test(x.check))
}

test("done on the first size alone: every other size the brief names is missing", async () => {
  const f = await all([], ["out/cuts/dutch_vetbill_hooka_v2_9x16.mp4", "out/cuts/dutch_vetbill_hooka_v1_9x16.mp4"])
  expect(f.some((x) => /v2 is in 9x16 .* 4x5, 1x1 not made/.test(x.says))).toBe(true)
})

test("every size of the newest version passes; a person's answer can say fewer", async () => {
  const sizes = ["9x16", "4x5", "1x1"].map((s) => `out/cuts/dutch_vetbill_hooka_v2_${s}.mp4`)
  const answered = [{ question: "Which sizes?", from: "Deliver 9:16, 4:5 and 1:1.", about: "sizes", answer: "9:16 only for now", by: "shane" }]
  expect((await all(answered, sizes)).filter((x) => x.check === "sizes-all")).toEqual([])
  expect((await all(answered, ["out/cuts/dutch_vetbill_hooka_v2_9x16.mp4"])).filter((x) => x.check === "sizes-all")).toEqual([])
})

test("one size is one size however it's told: a name's 9x16, a 1080x1920 video, never a still", () => {
  expect(shapeOf({ path: "out/cuts/dutch_vetbill_hooka_v1_9x16.mp4", kind: "video", width: 1080, height: 1920 })).toBe("9x16")
  expect(shapeOf({ path: "out/cuts/hooka.mp4", kind: "video", width: 1080, height: 1920 })).toBe("9x16")
  expect(shapeOf({ path: "out/cuts/hooka_small.mp4", kind: "video", width: 540, height: 960 })).toBe("9x16")
  expect(shapeOf({ path: "out/cuts/hooka.mp4", kind: "video", width: 1080, height: 1350 })).toBe("4x5")
  expect(shapeOf({ path: "out/stills/a1_38.jpg", kind: "image", width: 540, height: 960 })).toBe(null)
  expect(shapeOf({ path: "out/stills/strip.png", kind: "image", width: 1080, height: 480 })).toBe(null)
  expect(shapeOf({ path: "out/stills/dutch_vetbill_end_v1_1x1.png", kind: "image", width: 1080, height: 1080 })).toBe("1x1")
})
