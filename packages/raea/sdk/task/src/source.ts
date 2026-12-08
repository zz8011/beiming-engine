// Where a project's tasks are written, and an edit put back there (docs/plan.feature PL2, docs/goal.feature MK43). A
// project's plan is the value its brief gives when beiming-raea runs it: inline in brief.ts, a plan.ts the brief imports, or
// built from modules of its own. An edit (edit.ts) gives the plan's new value; writeBack puts it into the files the
// brief reached, rewriting only the literal that writes what changed: the whole plan where `plan({...})` (or
// `plan: {...}`) is plain values, else each changed task where it's written. A task made by code (a .map, a spread, a
// variable) is never rewritten: the edit is refused, naming the file and line to change by hand. Comments inside a
// literal beiming-raea rewrites aren't kept; a note belongs in a task's `notes`.
import type { PlanFile, TaskEntry } from "./doc.ts"
import { printValue, readValue, type Value } from "./literal.ts"

/** A file the brief reached, by its path as the caller names it, and its text. */
export interface Source {
  file: string
  text: string
}

interface Span {
  file: string
  start: number
  stop: number
  value: Value
}

/** Where a value is made by code: "brief.ts:12". */
type Code = { code: string }

const lineAt = (text: string, at: number) => text.slice(0, at).split("\n").length
const indentAt = (text: string, at: number) => /^[ \t]*/.exec(text.slice(text.lastIndexOf("\n", at - 1) + 1))![0]
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const isObj = (v: Value | undefined): v is { [k: string]: Value } => !!v && typeof v === "object" && !Array.isArray(v)

function literalAt(text: string, at: number): { value: Value; stop: number } | undefined {
  try {
    const r = readValue(text, at)
    return { value: r.value, stop: r.stop }
  } catch {
    return undefined
  }
}

/** A task's key: its id, or for a heading with none, its words. */
const keyOf = (e: { id?: unknown; title?: unknown }) => (typeof e.id === "string" && e.id ? `id:${e.id}` : `title:${String(e.title ?? "")}`)
const labelOf = (key: string) => (key.startsWith("id:") ? key.slice(3) : `"${key.slice(6)}"`)

interface Node {
  entry: TaskEntry
  parent: string
  own: string
  kids: string[]
}
const ROOT = "root"

function flatten(file: PlanFile | undefined): Map<string, Node> {
  const out = new Map<string, Node>()
  const walk = (list: TaskEntry[] | undefined, parent: string) => {
    for (const e of list ?? []) {
      const { tasks, ...own } = e
      out.set(keyOf(e), { entry: e, parent, own: JSON.stringify(own), kids: (tasks ?? []).map(keyOf) })
      walk(tasks, keyOf(e))
    }
  }
  walk(file?.tasks, ROOT)
  return out
}

const keysOf = (v: Value | PlanFile | undefined) => [...flatten(v as PlanFile).keys()].sort().join("\n")

/** Where the plan's own value is written: the literal of `plan({...})` or `plan: {...}` whose tasks are the plan's.
 *  Code when the only ones there are made by code; undefined when the plan is written nowhere. */
export function planSpan(sources: readonly Source[], plan: PlanFile | undefined): Span | Code | undefined {
  const want = keysOf(plan)
  let code: string | undefined
  const found: Span[] = []
  for (const s of sources) {
    for (const m of s.text.matchAll(/\bplan\s*(?:\(|:)\s*\{/g)) {
      const at = m.index! + m[0].length - 1
      const lit = literalAt(s.text, at)
      if (!lit) {
        code ??= `${s.file}:${lineAt(s.text, at)}`
        continue
      }
      if (isObj(lit.value) && keysOf(lit.value) === want) found.push({ file: s.file, start: at, stop: lit.stop, value: lit.value })
    }
  }
  if (found.length === 1) return found[0]
  if (found.length > 1) throw new Error(`the plan is written ${found.length} times (${found.map((f) => f.file).join(", ")}): keep one, and import it where it's used`)
  return code ? { code } : undefined
}

/** Where a task is written: the innermost plain literal holding its id (or, for a heading with none, its words). */
export function entrySpan(sources: readonly Source[], key: string): Span | Code | undefined {
  const byId = key.startsWith("id:")
  const want = key.slice(byId ? 3 : 6)
  const re = byId ? new RegExp(`["']?\\bid["']?\\s*:\\s*(["'\`])${esc(want)}\\1`, "g") : new RegExp(`["']?\\btitle["']?\\s*:\\s*(["'\`])${esc(want)}\\1`, "g")
  let code: string | undefined
  for (const s of sources) {
    for (const m of s.text.matchAll(re)) {
      let tries = 0
      for (let at = s.text.lastIndexOf("{", m.index!); at >= 0 && tries < 400; at = s.text.lastIndexOf("{", at - 1), tries++) {
        const lit = literalAt(s.text, at)
        if (!lit || lit.stop <= m.index! || !isObj(lit.value)) continue
        const v = lit.value
        if (byId ? v.id === want : v.title === want && !v.id) return { file: s.file, start: at, stop: lit.stop, value: v }
      }
      code ??= `${s.file}:${lineAt(s.text, m.index!)}`
    }
  }
  return code ? { code } : undefined
}

/** A plan.ts that writes this plan, for a project that had none. */
export const planModule = (file: PlanFile) => `import { plan } from "beiming-raea/task"\n\nexport default plan(${printValue(file as unknown as Value)})\n`

/** brief.ts with plan.ts imported and given to the brief as its `plan`. Throws when the brief already names a plan. */
export function registerPlan(brief: string, file = "./plan.ts"): string {
  const call = /\bbrief\s*\(\s*\{/.exec(brief)
  if (!call) throw new Error("brief.ts has no brief({...}): beiming-raea gives a plan to the brief, so write that first")
  if (/[{,]\s*plan\s*[:,}]/.test(brief.slice(call.index))) throw new Error("brief.ts already names a plan, written by code beiming-raea can't add to: add the task there by hand")
  const at = call.index + call[0].length
  const nl = brief[at] === "\n"
  let out = `${brief.slice(0, at)}${nl ? "\n  plan," : " plan,"}${brief.slice(at)}`
  const imports = [...out.matchAll(/^import\b[^\n]*\n/gm)]
  const where = imports.length ? imports.at(-1)!.index! + imports.at(-1)![0].length : 0
  out = `${out.slice(0, where)}import plan from "${file}"\n${out.slice(where)}`
  return out
}

/** The plan's new value written where it's written: the files changed (each whole), and a plan.ts to make when the
 *  project had no plan (`created`; registerPlan gives the brief it). Throws, naming the file and line, on a change to
 *  something made by code; nothing is written then. */
export function writeBack(sources: readonly Source[], before: PlanFile | undefined, after: PlanFile): { changed: Source[]; created?: Source } {
  const root = planSpan(sources, before)
  const put: { span: Span; value: Value }[] = []
  if (root && !("code" in root)) put.push({ span: root, value: after as unknown as Value })
  else if (!root && !(before?.tasks?.length ?? 0)) return { changed: [], created: { file: "plan.ts", text: planModule(after) } }
  else {
    // the plan is composed by code: only what's written as plain values can change, task by task
    const b = flatten(before)
    const a = flatten(after)
    const marks = new Set<string>()
    // a task written without an id is given one: it's the same task, found where it's written by its words
    const found = new Map<string, string>()
    for (const [k, n] of a) {
      const old = !b.has(k) && k.startsWith("id:") && b.get(`title:${n.entry.title}`) ? `title:${n.entry.title}` : k
      if (old !== k) found.set(k, old)
    }
    const was = (k: string) => found.get(k) ?? k
    for (const [k, n] of a) {
      const w = b.get(was(k))
      if (!w) marks.add(n.parent)
      else if (w.parent !== was(n.parent)) marks.add(n.parent).add(w.parent)
      else if (w.own !== n.own || w.kids.join("\n") !== n.kids.map(was).join("\n")) marks.add(k)
    }
    const matched = new Set(found.values())
    for (const [k, n] of b) if (!a.has(k) && !matched.has(k)) marks.add(n.parent)
    const rootKids = (f: PlanFile | undefined) => (f?.tasks ?? []).map((e) => was(keyOf(e))).join("\n")
    const { tasks: _bt, ...bOwn } = before ?? { tasks: [] }
    const { tasks: _at, ...aOwn } = after
    if (rootKids(before) !== rootKids(after) || JSON.stringify(bOwn) !== JSON.stringify(aOwn)) marks.add(ROOT)
    const up = (k: string, m: Map<string, Node>): string[] => {
      const out: string[] = []
      for (let p = m.get(k)?.parent; p && p !== ROOT; p = m.get(p)?.parent) out.push(p)
      return out
    }
    for (const k of marks) {
      if (k === ROOT) throw new Error(`the plan's own list is made by code${root ? ` at ${root.code}` : ""}: add, move or remove its top tasks there by hand, or write the plan as plain values`)
      if ([...up(k, a), ...up(k, b)].some((p) => marks.has(p))) continue
      const span = entrySpan(sources, found.get(k) ?? k)
      if (!span) throw new Error(`${labelOf(k)} isn't written in any file the brief reaches: it's made by code; change it where it's made`)
      if ("code" in span) throw new Error(`${labelOf(k)} is made by code at ${span.code}: change it there by hand, or write it as plain values`)
      put.push({ span, value: a.get(k)!.entry as unknown as Value })
    }
  }
  const texts = new Map(sources.map((s) => [s.file, s.text]))
  for (const { span, value } of put.sort((x, y) => y.span.start - x.span.start)) {
    const t = texts.get(span.file)!
    texts.set(span.file, `${t.slice(0, span.start)}${printValue(value, indentAt(t, span.start))}${t.slice(span.stop)}`)
  }
  return { changed: sources.filter((s) => texts.get(s.file) !== s.text).map((s) => ({ file: s.file, text: texts.get(s.file)! })) }
}
