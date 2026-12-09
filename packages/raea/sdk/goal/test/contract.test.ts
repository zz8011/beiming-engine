// A goal (MK31, goal.feature): presets turn their kind's packs on, rules turn theirs on for any kind, `packs` switches
// any by name, a project's own checks run beside beiming-raea's at their moments, and several goals are each held alone.
import { expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import path from "node:path"
import { cut, packsOf, rules } from "../src/contract.ts"
import { goalCheck } from "../src/run.ts"
import { project } from "./project.ts"

test("a cut holds only the rules that catch real faults (docs/check.feature CK2)", () => {
  const on = packsOf(cut({ cut: { brief: "b.txt" } }))
  for (const p of ["words", "sound", "frames", "place", "captions", "floor", "render", "say", "never", "cta", "shape", "naming", "sizes", "count", "open"] as const) expect(on).toContain(p)
  for (const p of ["voice", "reading", "hook", "airgaps", "montage", "quotes"] as const) expect(on).not.toContain(p)
  expect(packsOf(cut({ cut: { brief: "b.txt" }, packs: { montage: true, place: false } }))).toContain("montage")
  expect(packsOf(cut({ cut: { brief: "b.txt" }, packs: { place: false } }))).not.toContain("place")
  expect(packsOf(rules({ aim: "x" }))).toEqual(["deliverables", "render"])
  expect(packsOf(rules({ aim: "x", rules: [{ id: "t", run: "true" }, { id: "w", says: "it reads" }] }))).toEqual(["deliverables", "render", "run"])
  expect(packsOf(cut({ cut: { brief: "b.txt" }, rules: [{ id: "t", run: "true" }] }))).toContain("run")
  // no contract: the floor every made video is held to
  expect(packsOf(null)).toEqual(["frames", "place", "captions", "floor", "render"])
})

test("a project's own check runs at its moments", async () => {
  const d = project({})
  const check = path.resolve(import.meta.dir, "../../beiming-raea/src/check.ts")
  writeFileSync(
    path.join(d, "brief.ts"),
    `import { check, found } from ${JSON.stringify(check)}
const clear = check({ id: "clear-of-buttons", text: "nothing in the bottom fifth", over: "job", at: ["publish", "done"] }, () => found({ says: "the logo sits on the buttons" }))
export default { title: "t", goal: { kind: "rules", aim: "x", rules: [], checks: [clear] } }
`,
  )
  const done = await goalCheck({ cwd: d, at: "done" })
  expect(done.findings.map((x) => [x.check, x.says])).toEqual([["clear-of-buttons", "the logo sits on the buttons"]])
  expect(done.passed).toBe(false)
  expect((await goalCheck({ cwd: d, at: "edit" })).checks).not.toContain("clear-of-buttons")
})

test("an unknown pack is said before anything runs", async () => {
  const d = project({ kind: "rules", aim: "x", rules: [], packs: { suprise: true } })
  expect((await goalCheck({ cwd: d })).plan[0]).toContain("packs.suprise")
})

test("several goals are a workflow: each held alone, the report says each verdict and the whole's", async () => {
  const d = project([
    { kind: "rules", name: "build", step: "make", aim: "it builds", rules: [{ id: "ok", run: "true" }] },
    { kind: "rules", name: "deliver", after: ["build"], aim: "it's handed over", rules: [{ id: "file", file: "out/final.txt" }] },
  ])
  const r = await goalCheck({ cwd: d })
  expect(r.goals.map((g) => [g.name, g.passed, g.step, g.after])).toEqual([
    ["build", true, "make", []],
    ["deliver", false, null, ["build"]],
  ])
  expect(r.findings.map((x) => [x.goal, x.check, x.says])).toEqual([["deliver", "deliverables", "missing: out/final.txt"]])
  expect(r.passed).toBe(false)
  expect((await goalCheck({ cwd: d, goal: "build" })).passed).toBe(true)
  await expect(goalCheck({ cwd: d, goal: "nope" })).rejects.toThrow(/no goal is named nope: build, deliver/)
})
