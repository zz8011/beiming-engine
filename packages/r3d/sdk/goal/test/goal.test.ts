// The rule packs (MK29, ported from Rust's goal gate tests): run rules pass or say why, says rules need a fresh critic;
// any goal carries rules.
import { expect, test } from "bun:test"
import { goalCheck } from "../src/run.ts"
import { project, put } from "./project.ts"

const goal = (rules: unknown[]) => ({ kind: "rules", aim: "tests pass", rules })

test("a command passes or says why", async () => {
  const d = project(goal([{ id: "ok", run: "true" }, { id: "bad", run: "echo broke; exit 3" }]))
  const r = await goalCheck({ cwd: d })
  const run = r.findings.filter((x) => x.check === "run")
  expect(run).toHaveLength(1)
  expect(run[0].says).toContain("exits 3")
  expect(run[0].says).toContain("broke")
})

test("a command past its timeout fails", async () => {
  const d = project(goal([{ id: "slow", run: "sleep 5", timeout: 1 }]))
  const r = await goalCheck({ cwd: d })
  expect(r.findings.find((x) => x.check === "run")?.says).toContain("still running after 1 s")
})

test("file rules are deliverables", async () => {
  const d = project(goal([{ id: "export", file: "out/final.txt" }]))
  expect((await goalCheck({ cwd: d })).findings.map((x) => [x.check, x.says])).toEqual([["deliverables", "missing: out/final.txt"]])
  put(d, "out/final.txt", "done")
  expect((await goalCheck({ cwd: d })).passed).toBe(true)
})

test("a check runs only at its moments", async () => {
  const d = project(goal([{ id: "bad", run: "exit 1" }]))
  // run rules hold at done, not at an edit
  expect((await goalCheck({ cwd: d, at: "edit" })).checks).not.toContain("run")
  expect((await goalCheck({ cwd: d, at: "done" })).checks).toContain("run")
})

test("a `says` rule is said to be unchecked: nothing judges the work (docs/check.feature CK4)", async () => {
  const d = project(goal([{ id: "friendly", says: "the reply is friendly" }]))
  const r = await goalCheck({ cwd: d })
  expect(r.plan.some((p) => p.includes("rules.friendly") && p.includes("isn't checked"))).toBe(true)
  expect(r.checks).not.toContain("says")
})
