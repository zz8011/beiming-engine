import { test } from "bun:test"
import assert from "node:assert/strict"
import type { Clip } from "../src/facts.ts"
import type { Levels } from "../src/media.ts"
import { balance, busOf, editPoints, nearestGap, soundOf, type Heard } from "../src/packs/sound.ts"

test("the sound pack's measures", async () => {
  // the sound pack's measures, on made-up takes
  // 11-29 (Dutch): words cut in two at a clip's edge, a guest's line 15 dB under the host's, effects 18 dB under the voice

  const ok = (m: string) => console.log(`ok ${m}`)

  // a take: words at 1.00-1.40, 1.50-1.90 ("very" "loud") and 2.40-2.80 ("next"); speech at -20 dB, the street at -50
  const words = [
    { text: "very", start: 1.0, end: 1.4 },
    { text: "loud", start: 1.5, end: 1.9 },
    { text: "next", start: 2.4, end: 2.8 },
  ]
  const db: number[] = []
  for (let t = 0; t < 4; t += 0.01) db.push(words.some((w) => t >= w.start - 0.005 && t <= w.end + 0.005) ? -20 : -50)
  const take: Levels = { start: 0, db }
  const fps = 30
  const clip = (at: number, dur: number, extra: Partial<Clip> = {}): Clip => ({ key: "n1", from: 30, to: 30 + Math.round(dur * fps), src: "/w/work/media/raw/take.mov", at, gainDb: 0, bus: "voice", ...extra })

  // cut in the gaps: 0.90 to 2.10 (both edges in silence)
  assert.deepEqual(editPoints(clip(0.9, 1.2), fps, words, take), [])
  ok("a clip cut in the gaps around its words passes")

  // out at 1.70: inside "loud"
  const inWord = editPoints(clip(0.9, 0.8), fps, words, take)
  assert.equal(inWord.length, 1)
  assert.equal(inWord[0].kind, "edit-in-word")
  assert.match(inWord[0].says, /“loud”/)
  assert.match(inWord[0].says, /move it to 1\.4\d s/)
  ok("an out point inside a word is an error, with the gap before it to move to")

  // in at 1.01: a hair past the start of "very" (inside the 20 ms grace), so it's on sound, not inside the word
  const onSound = editPoints(clip(1.01, 1.0), fps, words, take)
  assert.equal(onSound[0]?.kind, "edit-on-sound", JSON.stringify(onSound))
  assert.match(onSound[0].says, /first sound/)
  assert.equal(onSound[0].level, "error")
  ok("an in point on a word's first sound is an error")

  // a loud sound 3 s from any word (a laugh, a door): a cut on it is no word cut, a warning for the ear (12-05, run 12)
  const noisy: number[] = db.map((x, i) => (i >= 340 && i < 360 ? -22 : x))
  const away = editPoints(clip(3.45, 0.4), fps, [{ text: "very", start: 0.1, end: 0.3 }], { start: 0, db: noisy })
  assert.ok(away.length >= 1 && away.every((x) => x.level === "warn"), JSON.stringify(away))
  ok("a cut on a sound far from any word is a warning, not a word cut")

  // "loud" and "next" run together with no pause: a cut on their boundary is tight (a warning), not a cut word
  const run = [{ text: "say", start: 1.0, end: 1.4 }, { text: "so", start: 1.42, end: 1.7 }, { text: "then", start: 1.72, end: 2.0 }]
  const runDb: number[] = []
  for (let t = 0; t < 4; t += 0.01) runDb.push(t >= 0.995 && t <= 2.005 ? -20 : -50)
  const tight = editPoints(clip(0.9, 0.81), fps, run, { start: 0, db: runDb })
  assert.deepEqual(tight.map((x) => [x.level, x.kind]), [["warn", "edit-on-sound"]], JSON.stringify(tight))
  assert.match(tight[0].says, /between “so” and “then”/)
  const cutSo = editPoints(clip(0.9, 0.65), fps, run, { start: 0, db: runDb })
  assert.equal(cutSo[0]?.level, "error")
  assert.match(cutSo[0].says, /no pause within 400 ms; the nearest boundary between words is 1\.71 s/)
  ok("a cut on the boundary of words that run together is a warning; inside one, the nearest boundary is said")

  assert.equal(nearestGap(take, 1.7, -20, words, -1, 1.0), 1.45)
  assert.equal(nearestGap({ start: 0, db: db.map(() => -20) }, 1.7, -20, [], -1, 0), null)
  ok("the nearest gap is found, and a take with none says so")

  // levels: three lines at -14, one guest at -29 (15 dB under: Gigi's hook B); an effect at -32; music at -50
  const line = (from: number, level: number, extra: Partial<Clip> = {}): Heard => ({ clip: { ...clip(1, 2), from, to: from + 60, ...extra }, kind: "voice", level })
  const heard: Heard[] = [
    line(0, -14),
    line(60, -29, { src: "/w/work/media/raw/guest.mov" }),
    line(120, -15),
    line(180, -13),
    { clip: { ...clip(0, 1), from: 90, to: 120, src: "/w/work/media/elevenlabs/sfx_pop.mp3", bus: "sfx", gainDb: -14 }, kind: "sfx", level: -32 },
    { clip: { ...clip(0, 20), from: 0, to: 600, src: "/w/work/media/elevenlabs/music.mp3", bus: "music", gainDb: -20 }, kind: "music", level: -50 },
  ]
  const b = balance(heard, fps)
  const quiet = b.find((x) => x.kind === "level")
  assert.equal(quiet?.level, "error")
  assert.match(quiet!.says, /guest\.mov/)
  assert.match(quiet!.says, /15 dB under/)
  assert.match(quiet!.says, /gainDb to 15\.0/)
  assert.equal(b.filter((x) => x.kind === "level").length, 1, "the lines within 4 dB of each other pass")
  const sfx = b.find((x) => x.kind === "effect-unheard")
  assert.equal(sfx?.level, "error")
  assert.match(sfx!.says, /18 dB under the voice/)
  assert.equal(b.find((x) => x.kind === "music")?.level, "warn")
  ok("a line 15 dB under the others is an error with the gain that evens it; an effect 18 dB under is unheard; buried music is said")

  assert.equal(busOf({ ...clip(0, 1), bus: undefined, src: "/x/media/elevenlabs/sfx_tap.mp3" }), "sfx")
  assert.equal(busOf({ ...clip(0, 1), bus: undefined, src: "/x/media/raw/Interview1.MOV" }), "voice")
  assert.equal(busOf({ ...clip(0, 1), bus: "music", src: "/x/a.mp3" }), "music")
  ok("a clip's kind from its bus, or its file's name when it has none")

})

test("a voice clip, or a take named only by a farm cache's hash, that isn't here fails: its edit points went unchecked", async () => {
  const oid = "4defd638ad139af6bbbf5d33345677855654b568447a5c98b06dc5b876482035"
  const f = {
    manifest: { fps: 30, sounds: { clips: [{ src: `/__modal/volumes/vo-1/blobs/${oid}`, from: 0, to: 30, at: 2 }, { src: "media/raw/a1_hl1.mov", from: 30, to: 60, at: 5 }, { src: "media/music/bed.mp3", from: 0, to: 60, at: 0 }] } },
    take: () => null,
  } as never
  const { findings } = await soundOf(f)
  // in time order: the music bed (0 s) only warns; the hashed take (0 s) and the missing voice take (1 s) fail
  assert.deepEqual(findings.map((x) => [x.level, x.at]), [["error", 0], ["warn", 0], ["error", 1]])
  assert.match(findings[0].says, /^a take named only by its hash isn't on this machine/)
})

test("a word timed longer than a word runs is no word to cut in two (12-04, Elfster run 5: \"secret\" over 23.7 s)", () => {
  const words = [{ text: "secret", start: 1.0, end: 24.7 }]
  const db: number[] = []
  for (let t = 0; t < 30; t += 0.01) db.push(-50)
  const take: Levels = { start: 0, db }
  const clip: Clip = { key: "n1", from: 150, to: 300, src: "/w/work/media/raw/take.mov", at: 5, gainDb: 0, bus: "voice" }
  // a cut 4 s into the stretch, on quiet: nothing to say about a word
  assert.equal(editPoints(clip, 30, words, take).filter((f) => f.kind === "edit-in-word").length, 0)
})
