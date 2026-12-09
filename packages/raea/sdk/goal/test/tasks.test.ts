// MK43: the brief's plan read from its run and edits written back where each task is written (src/tasks.ts), and every
// beiming-raea file reached from brief.ts or said (src/project.ts, the `registered` check).
import { expect, test } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { applyTasks, putTasks, tasksOf } from "../src/tasks.ts"

import { project, put } from "./project.ts"

test("tasks come from the brief's run, and an edit lands in the module that writes the task", async () => {
  const d = project({ kind: "rules", aim: "x", rules: [] })
  writeFileSync(path.join(d, "brief.ts"), `import plan from "./plan.ts"\nexport default { title: "t", plan }\n`)
  put(d, "plan.ts", `// kept by hand\nexport default plan({ tasks: [{ id: "t-cut", keyword: "TODO", title: "First cut" }] })\nfunction plan<T>(p: T) { return p }\n`)
  const t = await tasksOf(d)
  expect(t.plan?.tasks?.[0]?.title).toBe("First cut")
  const r = await applyTasks(d, [{ op: "state", ref: "t-cut", state: "done" }], { now: new Date(2026, 10, 29, 9, 30) })
  expect(r.written).toEqual(["plan.ts"])
  const after = readFileSync(path.join(d, "plan.ts"), "utf8")
  expect(after).toStartWith("// kept by hand\nexport default plan({\n")
  expect(after).toContain('keyword: "DONE"')
  expect(readFileSync(path.join(d, "brief.ts"), "utf8")).toBe(`import plan from "./plan.ts"\nexport default { title: "t", plan }\n`)
})

test("a project with no plan gets plan.ts, and the brief imports it", async () => {
  const d = project(null)
  writeFileSync(path.join(d, "brief.ts"), `export default brief({\n  title: "t",\n})\nfunction brief<T>(b: T) { return b }\n`)
  const r = await applyTasks(d, [{ op: "add", title: "First cut" }])
  expect(r.written).toEqual(["plan.ts", "brief.ts"])
  expect(readFileSync(path.join(d, "brief.ts"), "utf8")).toStartWith('import plan from "./plan.ts"\nexport default brief({\n  plan,\n')
})

test("--put writes the whole plan back only while the brief's is still the base it replaces (the app's Undo)", async () => {
  const d = project(null)
  const was = { tasks: [{ id: "t-a", keyword: "TODO", title: "A" }] }
  writeFileSync(path.join(d, "brief.ts"), `export default { title: "t", plan: ${JSON.stringify(was)} }\n`)
  const back = { tasks: [{ id: "t-a", keyword: "DONE", title: "A" }] }
  const stale = await putTasks(d, back, { tasks: [] })
  expect(stale.put).toBe(false)
  expect(stale.plan).toEqual(was)
  const r = await putTasks(d, back, was)
  expect(r).toMatchObject({ put: true, written: ["brief.ts"] })
  expect(readFileSync(path.join(d, "brief.ts"), "utf8")).toContain('keyword: "DONE"')
})
