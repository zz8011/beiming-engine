// The cut packs (MK25-MK27, ported from Rust's cut gate tests): the quotes, the count and open items, and each
// delivered cut's shape, words and CTA, on beiming-raea's 3 s 320x180 test clip.
import { beforeAll, expect, test } from "bun:test"
import { goalCheck, type Report } from "../src/run.ts"
import { norm } from "../src/text.ts"
import { deliver, project, put, touch } from "./project.ts"

// no beiming-raea here (its words, its probe): what a test needs is beside each file, and the system's ffprobe reads the clip
beforeAll(() => {
  process.env.BEIMING_RAEA_REAL = "/usr/bin/false"
  delete process.env.BEIMING_RAEA_CLOUD_GPU_URL
})

const BRIEF = 'Deliverables: 10 total videos (4 solos / 1 mashup per angle).\nUse the phrase "free, fun, and easy."\nDon\'t let it read as White Elephant.\nEnd on the CTA: "Make your Wishlist and organize your Gift Exchange on Elfster. It\'s free."\nCTV specs from the client [TO CONFIRM]\n'
const contract = (cut: Record<string, unknown> = {}) => ({
  kind: "cut",
  packs: { words: false, sound: false, frames: false, place: false, captions: false, floor: false, render: false, naming: false, sizes: false, quotes: true },
  cut: {
    brief: "media/brief.txt",
    count: { value: 2, from: "10 total videos" },
    seconds: [2, 4],
    formats: ["16:9"],
    cuts: [{ id: "a1_s1", angle: "1", hook: "Direct Problem", text: "captions" }, { id: "a1_s2" }],
    say: [{ text: "free, fun, and easy", from: 'Use the phrase "free, fun, and easy."' }],
    never: [{ text: "white elephant", from: "Don't let it read as White Elephant." }],
    cta: { text: "Make your Wishlist and organize your Gift Exchange on Elfster. It's free.", from: "End on the CTA" },
    ...cut,
  },
})
const GOOD = "So it draws the names for you it's free fun and easy to set up and everyone makes a wishlist so nobody draws their own name ever again Make your Wishlist and organize your Gift Exchange on Elfster It's free"
const S1 = "out/cuts/a1_s1_16x9.mp4"
const S2 = "out/cuts/a1_s2_16x9.mp4"

const of = (r: Report, check: string, file?: string) => r.findings.filter((x) => x.check === check && (file === undefined || x.file === file))
const run = (d: string) => goalCheck({ cwd: d, at: "done" })

test("words are normed as the brief compares them", () => {
  expect(norm("24/7 Virtual Vet Care. It’s free!")).toBe("24 7 virtual vet care its free")
})

test("every rule quotes the brief", async () => {
  const d = project(contract())
  expect(of(await run(d), "quotes")[0].says).toContain("no brief text")
  put(d, "media/brief.txt", BRIEF)
  expect(of(await run(d), "quotes")).toEqual([])
  // a rule the brief doesn't say, or says in other words, is held
  const d2 = project(contract({ open: [{ question: "Which code?", from: "the offer is PETS99" }] }))
  put(d2, "media/brief.txt", BRIEF)
  expect(of(await run(d2), "quotes")[0].says).toContain("Which code?")
})

test("the count and open items hold the job", async () => {
  const count = { value: 10, from: "10 total videos" }
  const d = project(contract({ count }))
  put(d, "media/brief.txt", BRIEF)
  expect(of(await run(d), "count")).toHaveLength(1)
  const asked = { question: "Only 2 interviews came: cut 2?", from: "10 total videos", about: "count" }
  const d2 = project(contract({ count, open: [asked] }))
  put(d2, "media/brief.txt", BRIEF)
  const r = await run(d2)
  expect(of(r, "count")).toHaveLength(1)
  expect(of(r, "open")[0].says).toStartWith("unanswered")
  const d3 = project(contract({ count, open: [{ ...asked, answer: "yes, the 2 we have", by: "Shane" }] }))
  put(d3, "media/brief.txt", BRIEF)
  const r3 = await run(d3)
  expect(of(r3, "open")).toEqual([])
  // answered, the count holds nothing, but it's said for beiming-raea cloud to show a person (the brief is gospel)
  expect(of(r3, "count").map((x) => [x.level, x.says])).toEqual([["note", "2 of the brief's 10 cuts, as answered: yes, the 2 we have (Shane)"]])
  expect(r3.passed || r3.findings.every((x) => x.level !== "error" || !["count", "open"].includes(x.check))).toBe(true)
})

test("a delivered cut is held to its words and shape", async () => {
  const d = project(contract())
  put(d, "media/brief.txt", BRIEF)
  deliver(d, S1, GOOD)
  deliver(d, S2, GOOD)
  const r = await run(d)
  expect(r.findings).toEqual([])
  expect(r.passed).toBe(true)
  expect(r.files).toEqual([S1, S2])
  // a banned phrase heard, the CTA cut, a phrase missing
  deliver(d, S2, "we did a white elephant swap last year and it was chaos so we tried something new")
  const r2 = await run(d)
  expect(of(r2, "never", S2)[0].says).toContain('"white elephant" heard at 2.3 s')
  expect(of(r2, "say", S2)).toHaveLength(1)
  expect(of(r2, "cta", S2)).toHaveLength(1)
  expect(r2.passed).toBe(false)
  // words from before the file's last change say nothing about it now: heard again, which waits here (no transcriber)
  touch(`${d}/${S1}`, 60)
  const r3 = await run(d)
  expect(r3.waits.some((w) => w.check === "say" && w.file === S1)).toBe(true)
})

test("the wrong shape is named", async () => {
  const d = project(contract({ cuts: [{ id: "a1_s1", formats: ["9:16"], seconds: [20, 30] }] }))
  put(d, "media/brief.txt", BRIEF)
  deliver(d, "out/cuts/a1_s1_9x16.mp4", GOOD)
  const says = of(await run(d), "shape")[0].says
  expect(says).toContain("320x180 isn't 9:16")
  expect(says).toContain("3.0 s isn't 20-30 s")
  put(d, "out/cuts/a1_s1_9x16.mp4", "not a video")
  expect(of(await run(d), "shape")).toHaveLength(1)
})

test("heard the way people say it", async () => {
  // Gemini's Elfster A1 solo (11-25): the transcript splits "Wishlist" and the speaker fills the phrase out
  const d = project(contract({ cuts: [{ id: "a1_s1" }] }))
  put(d, "media/brief.txt", BRIEF)
  const line = "so it draws the names for you and everyone gets a gift they want It's free it's fun and it's easy so set it up tonight with your whole family Make your wish list and organize your gift exchange on Elfster It's free"
  deliver(d, S1, line)
  const r = await run(d)
  expect([...of(r, "say"), ...of(r, "cta")]).toEqual([])
  // the brief's order is the phrase: "fun, free and easy" isn't it
  deliver(d, S1, line.replace("It's free it's fun", "It's fun it's free"))
  expect(of(await run(d), "say")).toHaveLength(1)
})

test("a rotated CTA lands on any of its lines", async () => {
  // Dutch's hosts rotate "See a vet today at Dutch.com." and "Download the Dutch app and book a call for your dog or cat."
  const cta = { text: "Make your Wishlist and organize your Gift Exchange on Elfster. It's free.", from: "End on the CTA", also: ["See a vet today at Dutch.com."] }
  const d = project(contract({ cta, cuts: [{ id: "a1_s1" }] }))
  put(d, "media/brief.txt", `${BRIEF}"See a vet today at Dutch.com."\n`)
  deliver(d, S1, "it draws the names it's free fun and easy so See a vet today at Dutch com")
  const r = await run(d)
  expect([...of(r, "cta"), ...of(r, "quotes")]).toEqual([])
  // a rotated line the brief doesn't have is held like any other rule
  const d2 = project(contract({ cta: { ...cta, also: [...cta.also, "Book now at Dutch.com"] }, cuts: [{ id: "a1_s1" }] }))
  put(d2, "media/brief.txt", `${BRIEF}"See a vet today at Dutch.com."\n`)
  expect(of(await run(d2), "quotes")).toHaveLength(1)
})

test("an end card's lines are read together: a CTA drawn as two lines is shown (12-04, Elfster run 4)", async () => {
  const d = project(contract({ cuts: [{ id: "a1_s1" }] }))
  put(d, "media/brief.txt", BRIEF)
  // nothing of the CTA is said; the end card draws it as two lines at the clip's end
  deliver(d, S1, "so it draws the names for you and everyone gets a gift they want")
  const card = (lines: string[]) => JSON.stringify({ fps: 30, frames: [{ frame: 0, text: lines.map((text) => ({ text, opacity: 1 })) }] })
  put(d, S1.replace(/\.mp4$/, ".render.json"), card(["Elfster", "Make your Wishlist and organize your Gift Exchange on Elfster.", "It's free."]))
  expect(of(await run(d), "cta")).toEqual([])
  // its first line alone isn't the CTA
  put(d, S1.replace(/\.mp4$/, ".render.json"), card(["Make your Wishlist and organize your Gift Exchange on Elfster."]))
  expect(of(await run(d), "cta")).toHaveLength(1)
})

test("a CTA said in part and shown in part lands, numbers said in words included (12-05, Dutch run 10)", async () => {
  const cta = { text: "Go to Dutch.com and use code PETS60 for $60 off your first year.", from: "Go to Dutch.com and use code PETS60 for $60 off your first year." }
  const d = project(contract({ cta, cuts: [{ id: "a1_s1" }] }))
  put(d, "media/brief.txt", `${BRIEF}"Go to Dutch.com and use code PETS60 for $60 off your first year."\n`)
  // the host's words (Dutch.com misheard), cut before "year"; the end card shows the offer
  deliver(d, S1, "go visit Dodge com and use code pets sixty for sixty dollars off your first")
  const card = (lines: string[]) => JSON.stringify({ fps: 30, frames: [{ frame: 0, text: lines.map((text) => ({ text, opacity: 1 })) }] })
  put(d, S1.replace(/\.mp4$/, ".render.json"), card(["Code PETS60: $60 off your first year"]))
  expect(of(await run(d), "cta")).toEqual([])
  // with no end card it's 79%, and still held
  put(d, S1.replace(/\.mp4$/, ".render.json"), card(["Dutch"]))
  expect(of(await run(d), "cta")).toHaveLength(1)
})

test("a CTA no cut ends on is found in the takes that say it, so the fix is one beiming-raea cut away (12-05)", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const { takesSaying } = await import("../src/packs/cut.ts")
  const root = mkdtempSync(join(tmpdir(), "cta-"))
  mkdirSync(join(root, "footage"))
  const words = (s: string, from: number) => s.split(" ").map((text, i) => ({ text, start_ms: (from + i * 0.3) * 1000, end_ms: (from + i * 0.3 + 0.25) * 1000 }))
  writeFileSync(join(root, "footage", "host.words.json"), JSON.stringify(words("Alright, so download the Acme app and book a call today. Use code SAVE60 for $60 off your first year.", 0)))
  writeFileSync(join(root, "footage", "ugc4.words.json"), JSON.stringify(words("Saves a lot of time. Go to acme.com today and use code SAVE60 for sixty dollars off for your first year.", 20)))
  const got = takesSaying(root, ["Go to acme.com and use code SAVE60 for $60 off your first year."])
  expect(got.map((t) => t.take)).toEqual(["ugc4"])
  expect(got[0].at).toBeCloseTo(21.5, 1)
  expect(takesSaying(root, ["Visit the moon today."])).toEqual([])
})
