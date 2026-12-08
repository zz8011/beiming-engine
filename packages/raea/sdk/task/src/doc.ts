// A project's plan (docs/plan.feature, docs/goal.feature MK40, MK43): its tasks as a typed value, composed in the
// project's TypeScript like everything else and reached from its brief, which beiming-raea runs:
//
//   // plan.ts                                        // brief.ts
//   import { plan } from "beiming-raea/task"                  import { brief } from "beiming-raea/brief"
//                                                     import plan from "./plan.ts"
//   export default plan({
//     keywords: ["TODO MAKING REVIEW | DONE DROPPED"],  export default brief({ title: "Ides", plan, ... })
//     tasks: [
//       { id: "t-rome", keyword: "TODO", title: "Rome storyboard", deadline: "2026-12-01", notes: ["- [ ] the forum"],
//         tasks: [{ id: "t-forum", keyword: "TODO", title: "The forum" }] },
//     ],
//   })
//
// or written inline in the brief, or built from modules of its own. beiming-raea reads the value the brief's run gives
// (beiming-raea make tasks), never the text, and writes an edit back where each task is written (source.ts). Inside, the
// tasks are a flat list in order with their depth (Section), which is what an edit (edit.ts) moves and changes.
import type { Value } from "./literal.ts"
import { formatStamp, parseStamp, type Timestamp } from "./time.ts"

/** A task as plan.ts writes it. */
export interface TaskEntry {
  /** how every edit names it: t- and eight letters and digits */
  id?: string
  /** its keyword (TODO, MAKING, REVIEW, DONE, DROPPED, or one of `keywords`); none on a heading that groups tasks */
  keyword?: string
  /** A, B or C (any capital or digit) */
  priority?: string
  /** its words; a link is [words](target) */
  title: string
  tags?: string[]
  /** YYYY-MM-DD, with HH:MM (or HH:MM-HH:MM), a repeat (+1w) and a warning (-2d) when it has them */
  scheduled?: string
  deadline?: string
  /** when it was done or dropped: YYYY-MM-DD HH:MM */
  closed?: string
  /** anything else known about it, keys in capitals: ITEM, AGENT, FROM, KIND, VERB, LINK, and a plugin's own */
  props?: Record<string, string>
  /** the lines under it: notes as written, and checkboxes, "- [ ] what" and "- [X] what" */
  notes?: string[]
  /** the tasks under it */
  tasks?: TaskEntry[]
}

/** A plan's value: the brief's `plan`. */
export interface PlanFile {
  title?: string
  /** its own keyword sequences, each "OPEN ... | CLOSED ...", beside beiming-raea's */
  keywords?: string[]
  /** tags every task has */
  tags?: string[]
  /** another tracker's statuses by system, each to its keyword (docs/plan.feature PL8): { linear: { Done: "DONE" } } */
  trackers?: Record<string, Record<string, string>>
  /** lines before the first task */
  notes?: string[]
  tasks: TaskEntry[]
}

/** A plan's value, typed: `plan({ tasks: [...] })`, the brief's `plan` (inline, or a module it imports). */
export const plan = (p: PlanFile): PlanFile => p

export interface Planning {
  closed?: Timestamp
  deadline?: Timestamp
  scheduled?: Timestamp
}

/** Its other properties, in order, keys in capitals. */
export type Props = [key: string, value: string][]

/** A task (or a heading) in the flat list an edit works on: its depth, and the tree's other fields. */
export interface Section {
  level: number
  keyword?: string
  priority?: string
  title: string
  tags: string[]
  planning: Planning
  /** ID first when it has one */
  props?: Props
  body: string[]
}

export interface PlanDoc {
  title?: string
  keywords: string[]
  filetags: string[]
  trackers: Record<string, Record<string, string>>
  notes: string[]
  sections: Section[]
}

const str = (v: Value | undefined) => (v === undefined || v === null ? undefined : String(v))
const strs = (v: Value | undefined) => (Array.isArray(v) ? v.map((x) => String(x)) : typeof v === "string" ? [v] : [])
const obj = (v: Value | undefined) => (v && typeof v === "object" && !Array.isArray(v) ? v : {})

/** A new plan: its title and keyword sequence. */
export function newDoc(title: string, keywords?: string): PlanDoc {
  return { title: title.replace(/\s+/g, " ").trim() || undefined, keywords: keywords ? [keywords] : [], filetags: [], trackers: {}, notes: [], sections: [] }
}

/** A plan's value as the flat list edits work on. Throws, naming the task, on a date that doesn't read. No plan is an
 *  empty one. */
export function docOf(file: PlanFile | undefined | null): PlanDoc {
  const v = obj((file ?? {}) as unknown as Value)
  if (file && (typeof file !== "object" || Array.isArray(file))) throw new Error("plan: plan({ tasks: [...] }), an object")
  const doc: PlanDoc = {
    ...(str(v.title) && { title: str(v.title) }),
    keywords: strs(v.keywords),
    filetags: strs(v.tags),
    trackers: Object.fromEntries(Object.entries(obj(v.trackers)).map(([k, m]) => [k, Object.fromEntries(Object.entries(obj(m)).map(([s, w]) => [s, String(w)]))])),
    notes: strs(v.notes),
    sections: [],
  }
  const walk = (list: Value | undefined, level: number) => {
    for (const raw of Array.isArray(list) ? list : []) {
      const t = obj(raw)
      const props: Props = []
      if (str(t.id)) props.push(["ID", str(t.id)!])
      for (const [k, val] of Object.entries(obj(t.props))) if (k.toUpperCase() !== "ID") props.push([k.toUpperCase(), String(val)])
      const planning: Planning = {}
      for (const k of ["scheduled", "deadline", "closed"] as const) {
        const s = str(t[k])
        const stamp = s ? parseStamp(s) : undefined
        if (s && !stamp) throw new Error(`plan: ${k} "${s}" of "${str(t.title)}" isn't YYYY-MM-DD (with HH:MM)`)
        if (stamp) planning[k] = { ...stamp, active: k !== "closed" }
      }
      doc.sections.push({
        level,
        ...(str(t.keyword) && { keyword: str(t.keyword) }),
        ...(str(t.priority) && { priority: str(t.priority) }),
        title: str(t.title) ?? "",
        tags: strs(t.tags),
        planning,
        ...(props.length && { props }),
        body: strs(t.notes),
      })
      walk(t.tasks, level + 1)
    }
  }
  walk(v.tasks, 1)
  return doc
}

/** The plan's value: the flat list as a tree again. */
export function fileOf(doc: PlanDoc): PlanFile {
  const top: TaskEntry[] = []
  const stack: { level: number; list: TaskEntry[] }[] = [{ level: 0, list: top }]
  for (const s of doc.sections) {
    while (stack.length > 1 && stack.at(-1)!.level >= s.level) stack.pop()
    const id = s.props?.find(([k]) => k === "ID")?.[1]
    const props = (s.props ?? []).filter(([k]) => k !== "ID")
    const e: TaskEntry = {
      ...(id && { id }),
      ...(s.keyword && { keyword: s.keyword }),
      ...(s.priority && { priority: s.priority }),
      title: s.title,
      ...(s.tags.length && { tags: s.tags }),
      ...(s.planning.scheduled && { scheduled: formatStamp(s.planning.scheduled) }),
      ...(s.planning.deadline && { deadline: formatStamp(s.planning.deadline) }),
      ...(s.planning.closed && { closed: formatStamp(s.planning.closed) }),
      ...(props.length && { props: Object.fromEntries(props) }),
      ...(s.body.length && { notes: s.body }),
    }
    stack.at(-1)!.list.push(e)
    const kids: TaskEntry[] = []
    e.tasks = kids
    stack.push({ level: s.level, list: kids })
  }
  const prune = (list: TaskEntry[]) => {
    for (const e of list) {
      if (e.tasks?.length) prune(e.tasks)
      else delete e.tasks
    }
  }
  prune(top)
  return {
    ...(doc.title && { title: doc.title }),
    ...(doc.keywords.length && { keywords: doc.keywords }),
    ...(doc.filetags.length && { tags: doc.filetags }),
    ...(Object.keys(doc.trackers).length && { trackers: doc.trackers }),
    ...(doc.notes.length && { notes: doc.notes }),
    tasks: top,
  }
}

/** The keyword sequences a plan declares, each as its words before and after the bar. */
export function fileSequences(keywords: readonly string[]): { open: string[]; done: string[] }[] {
  return keywords.flatMap((k) => {
    const words = k.trim().split(/\s+/).filter(Boolean)
    const bar = words.indexOf("|")
    if (bar >= 0) return [{ open: words.slice(0, bar), done: words.slice(bar + 1).filter((w) => w !== "|") }]
    return words.length ? [{ open: words.slice(0, -1), done: words.slice(-1) }] : []
  })
}

export interface Check {
  /** its line in the task's notes */
  line: number
  done: boolean
  /** [-]: some of its own sub-items are done */
  partial: boolean
  text: string
  indent: number
}

const CHECK = /^([ \t]*)(?:[-+*]|\d+[.)])[ \t]+\[([ xX-])\](?:[ \t]+(.*))?$/

/** The checkboxes in a task's notes: "- [ ] what", "- [X] what", "1. [-] what". */
export function checksOf(body: readonly string[]): Check[] {
  return body.flatMap((l, line) => {
    const m = CHECK.exec(l)
    return m ? [{ line, done: m[2] === "X" || m[2] === "x", partial: m[2] === "-", text: (m[3] ?? "").trim(), indent: m[1].replace(/\t/g, "        ").length }] : []
  })
}

/** The line with its checkbox ticked or cleared. */
export const setCheck = (line: string, done: boolean) => line.replace(/\[[ xX-]\]/, done ? "[X]" : "[ ]")

export interface Link {
  /** what it points at: item:i-abc, id:t-1, https://... */
  target: string
  desc?: string
  /** its type before the colon (item, id, comment, agent, file, https), or "fuzzy" for a bare name */
  type: string
  /** what follows the type */
  path: string
}

const LINK = /\[([^\]\n]*)\]\(([^()\s]+)\)/g

/** The links in text: [words](target). */
export function linksIn(text: string): Link[] {
  return [...text.matchAll(LINK)].map((m) => {
    const t = /^([a-z][\w+-]*):(.*)$/i.exec(m[2])
    return { target: m[2], ...(m[1] && { desc: m[1] }), type: t ? t[1].toLowerCase() : "fuzzy", path: t ? t[2] : m[2] }
  })
}

/** A link as plan.ts writes one. */
export const linkTo = (target: string, desc?: string) => `[${(desc ?? "").replace(/[[\]]/g, "")}](${target})`

/** Text with each link as its words (or its path), as a reader sees it. */
export const linkText = (text: string) => text.replace(LINK, (_, desc: string, target: string) => desc || target.replace(/^[a-z][\w+-]*:/i, ""))
