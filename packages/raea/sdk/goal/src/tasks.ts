// `beiming-raea goal tasks` (docs/goal.feature MK43, docs/plan.feature PL2): the brief's plan as tasks, and edits written back
// where each task is written. The one path every reader takes: the beiming-raea app's feed host, an agent's plan tools and
// beiming-raea cloud's box all run this, so nothing reads a plan another way.
//
//   beiming-raea goal tasks [DIR] [--json]                  the plan the brief's run gives: open tasks by id, or all as JSON
//   beiming-raea goal tasks [DIR] --apply EDITS.json|-      edits by task id (sdk/task PlanEdit[]), applied to that value and
//                                                   written into the files the brief reaches; a project with no plan
//                                                   gets plan.ts, imported by brief.ts. A task made by code is refused,
//                                                   naming its file and line; nothing is written then.
//   beiming-raea goal tasks [DIR] --put FILE|-              {plan, base}: the whole plan written back where it's written, only
//                                                   while the brief's plan is still `base` (the beiming-raea app's Undo); else
//                                                   nothing, and {put: false} with the plan as it is
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { applyEdits, type PlanEdit, type PlanFile, planDigest, readPlan, registerPlan, writeBack } from "beiming-raea/task"
import { loadProject, reached } from "./project.ts"

const SOURCE = /\.(m?[jt]sx?)$/

/** the folder with brief.ts, from `from` upwards */
function rootOf(from: string): string | null {
  for (let d = path.resolve(from); ; d = path.dirname(d)) {
    if (existsSync(path.join(d, "brief.ts"))) return d
    if (path.dirname(d) === d) return null
  }
}

/** the plan the brief gives, and the files it reached (each a place a task may be written) */
export async function tasksOf(root: string): Promise<{ plan: PlanFile | undefined; problem?: string; sources: { file: string; text: string }[] }> {
  const p = await loadProject(root)
  if (p.problem) return { plan: undefined, problem: p.problem, sources: [] }
  const sources = [...reached(p)].filter((f) => SOURCE.test(f)).map((f) => ({ file: path.relative(root, f), text: readFileSync(f, "utf8") }))
  return { plan: (p.value?.plan as PlanFile | undefined) ?? undefined, sources }
}

/** the edits applied and written back; the files written, relative to the root */
export async function applyTasks(root: string, edits: PlanEdit[], o: { now?: Date; who?: string } = {}): Promise<{ written: string[]; refs: string[] }> {
  const t = await tasksOf(root)
  if (t.problem) throw new Error(`brief.ts doesn't run, so nothing was written: ${t.problem}`)
  const r = applyEdits(t.plan, edits, { now: o.now })
  return { written: writeTo(root, t, r.file), refs: r.refs }
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

/** `plan` written back whole, only while the brief's plan is `base` (null: it has none); else nothing */
export async function putTasks(root: string, plan: PlanFile, base: PlanFile | null): Promise<{ put: boolean; written: string[]; plan: PlanFile | null }> {
  const t = await tasksOf(root)
  if (t.problem) throw new Error(`brief.ts doesn't run, so nothing was written: ${t.problem}`)
  if (!same(t.plan, base)) return { put: false, written: [], plan: t.plan ?? null }
  return { put: true, written: writeTo(root, t, plan), plan }
}

/** `after` written where the brief's plan is written (or a new plan.ts, registered in brief.ts); the files written */
function writeTo(root: string, t: Awaited<ReturnType<typeof tasksOf>>, after: PlanFile): string[] {
  const back = writeBack(t.sources, t.plan, after)
  const written: string[] = []
  for (const c of back.changed) {
    writeFileSync(path.join(root, c.file), c.text)
    written.push(c.file)
  }
  if (back.created) {
    const brief = path.join(root, "brief.ts")
    const registered = registerPlan(readFileSync(brief, "utf8"))
    writeFileSync(path.join(root, back.created.file), back.created.text)
    writeFileSync(brief, registered)
    written.push(back.created.file, "brief.ts")
  }
  return written
}

export async function tasksMain(a: string[]): Promise<number> {
  const i = a.indexOf("--apply")
  const put = a.indexOf("--put")
  const from = a.find((x, k) => !x.startsWith("-") && a[k - 1] !== "--apply" && a[k - 1] !== "--put") ?? process.cwd()
  const root = rootOf(from)
  if (!root) {
    console.error("beiming-raea goal tasks: no brief.ts here or above")
    return 2
  }
  if (put >= 0) {
    const src = a[put + 1]
    let body: { plan?: PlanFile; base?: PlanFile | null }
    try {
      body = JSON.parse(!src || src === "-" ? readFileSync(0, "utf8") : readFileSync(src, "utf8"))
    } catch (e) {
      console.error(`beiming-raea goal tasks: --put takes {plan, base} as JSON: ${(e as Error).message}`)
      return 2
    }
    if (!body.plan || typeof body.plan !== "object") {
      console.error("beiming-raea goal tasks: --put takes {plan, base}: the plan to write, and the plan it replaces (null for none)")
      return 2
    }
    try {
      console.log(JSON.stringify(await putTasks(root, body.plan, body.base ?? null)))
      return 0
    } catch (e) {
      console.error(`beiming-raea goal tasks: ${(e as Error).message}`)
      return 1
    }
  }
  if (i >= 0) {
    const src = a[i + 1]
    if (!src) {
      console.error("beiming-raea goal tasks: --apply takes a JSON file of edits, or - for stdin")
      return 2
    }
    let edits: PlanEdit[]
    try {
      edits = JSON.parse(src === "-" ? readFileSync(0, "utf8") : readFileSync(src, "utf8")) as PlanEdit[]
    } catch (e) {
      console.error(`beiming-raea goal tasks: the edits aren't JSON: ${(e as Error).message}`)
      return 2
    }
    try {
      const r = await applyTasks(root, Array.isArray(edits) ? edits : [edits])
      console.log(a.includes("--json") ? JSON.stringify(r) : r.written.length ? `written: ${r.written.join(", ")}` : "nothing changed")
      return 0
    } catch (e) {
      console.error(`beiming-raea goal tasks: ${(e as Error).message}`)
      return 1
    }
  }
  const t = await tasksOf(root)
  if (t.problem) {
    console.error(`beiming-raea goal tasks: brief.ts doesn't run: ${t.problem}`)
    return 2
  }
  const plan = readPlan(t.plan)
  console.log(a.includes("--json") ? JSON.stringify({ plan: t.plan ?? null, problem: plan.problem ?? null }) : planDigest(plan))
  return plan.problem ? 1 : 0
}
