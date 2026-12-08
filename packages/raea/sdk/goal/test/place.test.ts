import { test } from "bun:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { RATE, scene, SCENE_EXT, useSender } from "../src/media.ts"
import { placeReport, textOver } from "../src/packs/place.ts"

test("the place pack's model", async () => {
  // Text placement (server/place.ts) on three frames of street interviews, read by the farm's scene models
  // (deploy/modal/farm_scene.py; the fixture holds only their boxes and grids): node test/place.ts
  // 11-29 (Dutch): a caption laid over the dog the shot is about, a checklist on a woman's lap, beside a sign that is the
  // ad's own hook

  const ok = (m: string) => console.log(`ok ${m}`)
  const sc = JSON.parse(readFileSync(new URL("./fixtures/scenes-interview.json", import.meta.url), "utf8"))
  const t = (text: string, x: number, y: number, w: number, h: number) => ({ text, box: [x, y, w, h], ink: [x + 10, y + 6, w - 20, h - 12], opacity: 1, size: 48 })
  const man = (texts: unknown[]) => ({ width: 1080, height: 1920, fps: 30, frames: [{ frame: 0, text: texts }] })

  // c: a woman sitting with her dog; the caption on the dog, the hook over the crowd behind her
  const c = textOver(man([t("$1,000 for one vet visit?", 116, 236, 848, 112), t("He hurt his little", 290, 1335, 630, 90)]), [sc.c], 1)
  assert.equal(c.length, 1, JSON.stringify(c))
  // a face or a sign is an error (Shane's rule list, 12-05); the dog, a warning that names the clear place
  assert.equal(c[0].level, "warn")
  assert.match(c[0].says, /“He hurt his little” covers a dog/)
  const top = Number(/top (\d+) px/.exec(c[0].says)?.[1])
  assert.ok(top >= 1380, `moved below the dog, not ${top}`)
  ok("a caption over the dog is a warning, moved to the clear ground under it; the hook over passers-by is fine")

  // a: a checklist on a woman's lap, a sign under her, a man standing behind: no clear place for a block that size
  const a = textOver(man([t("✓ 24/7 virtual vet care", 256, 1044, 568, 80), t("✓ Price-matched Rx", 280, 1130, 520, 76), t("✓ Free delivery", 336, 1214, 410, 76)]), [sc.a], 1)
  assert.equal(a.length, 1, "the checklist's three lines are one block")
  assert.match(a[0].says, /and the 2 lines under it\) covers a person in the shot/)
  assert.match(a[0].says, /no place of its size is clear/)
  ok("a checklist on a person is said once for its block, and that no place its size is clear")

  // the clearest places for a caption in a: never on the sign, which is the ad's hook
  const pa = placeReport("a.jpg", [sc.a], [840, 110])
  assert.ok(pa.places.length >= 2)
  assert.ok(!pa.places[0].covers.includes("words in the shot (a sign)"), JSON.stringify(pa.places[0]))
  assert.ok(pa.places[0].top < 400, JSON.stringify(pa.places[0]))
  ok("beiming-raea make place keeps a caption off the sign in the shot")

  // b: a woman filling the frame; a caption over her coat is at most a warning
  const b = textOver(man([t("Did you know you", 272, 1344, 536, 88)]), [sc.b], 1)
  assert.ok(b.every((x) => x.level === "warn"), JSON.stringify(b))
  ok("a caption over a person who fills the frame is at most a warning")

  // a: a caption across the woman's body with clear ground above her: a warning that names the place, never an error
  // (12-01: errors here had an agent cropping interview shots and rendering again for hours)
  for (const y of [300, 400, 500]) {
    const d = textOver(man([t("Did you know you", 480, y, 536, 88)]), [sc.a], 1).filter((x) => /covers a person in the shot (at|from)/.test(x.says))
    assert.ok(d.length === 1 && d[0].level === "warn", JSON.stringify(d))
  }
  assert.match(textOver(man([t("Did you know you", 480, 400, 536, 88)]), [sc.a], 1)[0].says, /covers a person in the shot at 0\.0 s: move it to left \d+ px, top \d+ px/)
  ok("a caption over a body with clearer ground elsewhere is a warning with the place said")

})

test("a video's scene reading is kept beside it and read again only when the video is newer", async () => {
  const d = mkdtempSync(path.join(tmpdir(), "beiming-raea-scene-kept-"))
  const cut = path.join(d, "a_b_c_v1_9x16.mp4")
  writeFileSync(cut, "not a real video")
  const kept = { rate: RATE, side: 540, faces: [null], scenes: [{ w: 540, h: 960, grid: { cols: 1, rows: 1, people: ["0"] }, things: [], faces: [] }] }
  writeFileSync(path.join(d, `a_b_c_v1_9x16.${SCENE_EXT}`), JSON.stringify(kept))
  let asked = 0
  useSender(async () => (asked++, { status: 500, ok: false, text: "" }))
  delete process.env.BEIMING_RAEA_CLOUD_GPU_URL
  // no farm here at all, and the reading still comes back: from beside the file
  const r = await scene(cut)
  assert.equal(r.scenes.length, 1)
  assert.equal(r.rate, RATE)
  assert.equal(asked, 0)
  // a reading at named seconds is never the whole file's
  await assert.rejects(scene(cut, [1, 2]), /no scene reader/)
})
