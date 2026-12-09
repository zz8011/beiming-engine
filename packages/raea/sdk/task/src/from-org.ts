// A plan.org made a plan.ts, once (docs/goal.feature MK40): the migration from beiming-raea's Org plans, for the beiming-raea app's
// projects and beiming-raea cloud's agents' stored plans. Not a reader to keep using: nothing writes Org any more, and this goes
// once no plan.org is left to move. Headlines, keywords, priorities, tags, SCHEDULED/DEADLINE/CLOSED, the PROPERTIES
// drawer and every other line under a task come across; #+TITLE, #+TODO, #+FILETAGS and #+LINK_STATES become the
// plan's own fields; [[target][words]] links become [words](target); progress cookies ([1/3]) go, as beiming-raea counts them.
import { fileOf, newDoc, type PlanDoc, type PlanFile, type Planning, type Props } from "./doc.ts"
import { plans, sequence, type PlanRegistry } from "./extend.ts"
import type { Timestamp } from "./time.ts"

const HEAD = /^(\*+)[ \t]+(.*)$/
const TAGS = /(?:^|[ \t]+)(:[\p{L}\p{N}_@#%:]+:)$/u
const STAMP_TEXT = String.raw`[<[][^>\]]*[>\]](?:--[<[][^>\]]*[>\]])?`
const PLAN_LINE = new RegExp(String.raw`^[ \t]*(?:(?:SCHEDULED|DEADLINE|CLOSED):[ \t]*${STAMP_TEXT}[ \t]*)+$`)
const PLAN_PART = new RegExp(String.raw`(SCHEDULED|DEADLINE|CLOSED):[ \t]*(${STAMP_TEXT})`, "g")
const DRAWER_START = /^[ \t]*:PROPERTIES:[ \t]*$/i
const DRAWER_END = /^[ \t]*:END:[ \t]*$/i
const PROP = /^[ \t]*:([^\s:]+):(?:[ \t]+(.*?))?[ \t]*$/
const ORG_STAMP = /^([<[])(\d{4}-\d{2}-\d{2})(?:[ \t]+[^\s\d>\]+-][^\s>\]]*)?(?:[ \t]+(\d{1,2}:\d{2})(?:-(\d{1,2}:\d{2}))?)?((?:[ \t]+(?:\.\+|\+\+|\+|--|-)\d+[hdwmy](?:\/\d+[hdwmy])?)*)[ \t]*([>\]])$/
const COOKIE = /[ \t]*\[(\d*)\/(\d*)\]|[ \t]*\[(\d*)%\]/
const ORG_LINK = /\[\[([^[\]]+)\](?:\[([^[\]]*)\])?\]/g

/** An Org timestamp, <2026-11-14 Sat 10:00 +1w> or [2026-11-14 Sat 16:40]. */
export function orgStamp(s: string): Timestamp | undefined {
  const m = ORG_STAMP.exec(s.trim())
  if (!m || (m[1] === "<") !== (m[6] === ">")) return undefined
  const t: Timestamp = { active: m[1] === "<", date: m[2] }
  if (m[3]) t.time = m[3].padStart(5, "0")
  if (m[4]) t.end = m[4].padStart(5, "0")
  for (const part of m[5].trim().split(/[ \t]+/).filter(Boolean)) {
    if (part.startsWith("-")) t.warn = part
    else t.repeat = part
  }
  return t
}

/** Org's links as plan.ts writes them. */
export const orgLinks = (text: string) => text.replace(ORG_LINK, (_, target: string, desc?: string) => `[${desc ?? ""}](${target.replace(/\s/g, "%20")})`)

const bare = (l: string) => (l.endsWith("\r") ? l.slice(0, -1) : l)
const sequences = (line: string) => {
  const words = line.trim().split(/[ \t]+/).filter(Boolean).map((w) => w.replace(/\(.*\)$/, ""))
  const bar = words.indexOf("|")
  return bar >= 0 ? { open: words.slice(0, bar), done: words.slice(bar + 1).filter((w) => w !== "|") } : { open: words.slice(0, -1), done: words.slice(-1) }
}

/** A plan.org as the plan it is. */
export function docFromOrg(text: string, reg: PlanRegistry = plans): PlanDoc {
  const lines = text.split("\n").map(bare)
  if (lines.at(-1) === "") lines.pop()
  const first = lines.findIndex((l) => HEAD.test(l))
  const head = first < 0 ? lines : lines.slice(0, first)
  const doc = newDoc("")
  const words = new Set(reg.words.keys())
  for (const l of head) {
    const kv = /^#\+([A-Z_]+):[ \t]*(.*?)[ \t]*$/i.exec(l)
    const key = kv?.[1].toUpperCase()
    if (key === "TITLE") doc.title = kv![2] || undefined
    else if (key === "TODO" || key === "SEQ_TODO" || key === "TYP_TODO") {
      const s = sequences(kv![2])
      doc.keywords.push(`${s.open.join(" ")} | ${s.done.join(" ")}`)
      for (const w of sequence("file", s.open, s.done, {}, reg.words).words) words.add(w.word)
    } else if (key === "FILETAGS") doc.filetags = kv![2].split(/[:\s]+/).filter(Boolean)
    else if (key === "LINK_STATES") {
      const m = /^(\S+)[ \t]*(.*)$/.exec(kv![2])
      if (!m) continue
      const map: Record<string, string> = {}
      for (const pair of m[2].split(";")) {
        const eq = pair.lastIndexOf("=")
        if (eq > 0 && pair.slice(eq + 1).trim()) map[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim()
      }
      doc.trackers[m[1].toLowerCase()] = map
    } else doc.notes.push(orgLinks(l))
  }
  while (doc.notes.length && !doc.notes.at(-1)!.trim()) doc.notes.pop()
  while (doc.notes.length && !doc.notes[0].trim()) doc.notes.shift()
  if (first < 0) return doc
  const starts = lines.flatMap((l, i) => (i >= first && HEAD.test(l) ? [i] : []))
  starts.forEach((start, n) => {
    const end = starts[n + 1] ?? lines.length
    const m = HEAD.exec(lines[start])!
    let rest = m[2].trimEnd()
    let keyword: string | undefined
    const kw = /^(\S+)(?:[ \t]+|$)/.exec(rest)
    if (kw && words.has(kw[1])) {
      keyword = kw[1]
      rest = rest.slice(kw[0].length)
    }
    let priority: string | undefined
    const pr = /^\[#([A-Z0-9])\](?:[ \t]+|$)/.exec(rest)
    if (pr) {
      priority = pr[1]
      rest = rest.slice(pr[0].length)
    }
    let tags: string[] = []
    const tg = TAGS.exec(rest)
    if (tg) {
      tags = tg[1].split(":").filter(Boolean)
      rest = rest.slice(0, tg.index)
    }
    let at = start + 1
    const planning: Planning = {}
    const extra: string[] = []
    if (at < end && PLAN_LINE.test(lines[at])) {
      for (const p of lines[at].matchAll(PLAN_PART)) {
        const k = p[1].toLowerCase() as keyof Planning
        const t = orgStamp(p[2])
        if (t && !planning[k]) planning[k] = { ...t, active: k !== "closed" }
        else extra.push(p[0].trim())
      }
      at++
    }
    let props: Props | undefined
    if (at < end && DRAWER_START.test(lines[at])) {
      const close = lines.findIndex((l, i) => i > at && i < end && DRAWER_END.test(l))
      const got = close > 0 ? lines.slice(at + 1, close).map((l) => PROP.exec(l)) : []
      if (close > 0 && got.every(Boolean)) {
        props = got.map((p) => [p![1].toUpperCase(), p![2] ?? ""] as [string, string])
        at = close + 1
      }
    }
    // ID first, as plan.ts writes it
    if (props) props = [...props.filter(([k]) => k === "ID"), ...props.filter(([k]) => k !== "ID")]
    const body = [...extra, ...lines.slice(at, end).map(orgLinks)]
    while (body.length && !body.at(-1)!.trim()) body.pop()
    doc.sections.push({
      level: m[1].length,
      ...(keyword && { keyword }),
      ...(priority && { priority }),
      title: orgLinks(rest.replace(COOKIE, "")).trim(),
      tags,
      planning,
      ...(props?.length && { props }),
      body,
    })
  })
  return doc
}

/** A plan.org's text as the plan's value (source.ts planModule writes it as a plan.ts). */
export const planFromOrg = (text: string, reg: PlanRegistry = plans): PlanFile => fileOf(docFromOrg(text, reg))
