// A task kept in step with another tracker (Asana, Linear, Jira, ...: beiming-raea cloud's board triggers, a client's own
// system), with no code per client: the plan says it all (docs/plan.feature PL8).
//   props: { LINK: "linear:ENG-12 asana:1209876543" }      on a task: one SYSTEM:ID per system, the tracker's own key, never a URL
//   trackers: { linear: { "In Progress": "MAKING", Done: "DONE" } }      on the plan: each system's statuses to keywords
// A status comes in as its keyword (trimmed, any case); a keyword goes out as the FIRST status the line lists for it.
import type { Plan, Task } from "./model.ts"

export interface Tracker {
  system: string
  id: string
}

export interface TrackerStates {
  /** a status (lower case, trimmed) to its keyword */
  toKeyword: Map<string, string>
  /** a keyword to the first status listed for it, as written */
  toStatus: Map<string, string>
}

const SYSTEM = /^[a-z0-9][a-z0-9-]*$/

/** One :LINK: entry, or why it isn't one. */
function entry(s: string): Tracker | string {
  const at = s.indexOf(":")
  const system = at > 0 ? s.slice(0, at) : ""
  const id = at > 0 ? s.slice(at + 1) : ""
  if (!SYSTEM.test(system) || !id) return `"${s}" isn't SYSTEM:ID (linear:ENG-12)`
  if (/^\/\/|^https?:/i.test(id) || /^https?$/.test(system)) return `"${s}" is a URL; LINK takes the tracker's own key, the URL goes in the task's text`
  return { system, id }
}

/** The trackers a task is kept in step with, in the order its LINK names them (what isn't SYSTEM:ID is left out). */
export function trackersOf(task: Task): Tracker[] {
  return (task.props.LINK ?? "").split(/\s+/).filter(Boolean).map(entry).filter((e): e is Tracker => typeof e !== "string")
}

/** Each system's status map, from the plan's `trackers`. */
export function trackerStates(plan: Plan): Map<string, TrackerStates> {
  const out = new Map<string, TrackerStates>()
  for (const [sys, map] of Object.entries(plan.doc.trackers)) {
    const system = sys.toLowerCase()
    const s = out.get(system) ?? { toKeyword: new Map(), toStatus: new Map() }
    for (const [status, keyword] of Object.entries(map)) {
      if (!status.trim() || !keyword.trim()) continue
      s.toKeyword.set(status.trim().toLowerCase(), keyword.trim())
      if (!s.toStatus.has(keyword.trim())) s.toStatus.set(keyword.trim(), status.trim())
    }
    out.set(system, s)
  }
  return out
}

/** The keyword a system's status means here, or undefined when the plan doesn't map it. */
export const keywordFor = (plan: Plan, system: string, status: string): string | undefined =>
  trackerStates(plan).get(system.toLowerCase())?.toKeyword.get(status.trim().toLowerCase())

/** The status to write back to a system for a keyword: the first one its line lists, or undefined. */
export const statusFor = (plan: Plan, system: string, keyword: string): string | undefined => trackerStates(plan).get(system.toLowerCase())?.toStatus.get(keyword)

/** What's wrong with the plan's links, for checkPlan: an entry that isn't SYSTEM:ID, a system named twice on one task,
 *  one SYSTEM:ID on two tasks, and a `trackers` keyword the plan doesn't know. Each says its fix. */
export function trackerProblems(plan: Plan): { task?: Task; message: string }[] {
  const out: { task?: Task; message: string }[] = []
  const owner = new Map<string, Task>()
  for (const t of plan.entries) {
    const systems = new Set<string>()
    for (const raw of (t.props.LINK ?? "").split(/\s+/).filter(Boolean)) {
      const e = entry(raw)
      if (typeof e === "string") {
        out.push({ task: t, message: `LINK: ${e}` })
        continue
      }
      if (systems.has(e.system)) out.push({ task: t, message: `LINK names ${e.system} twice; a task is one item in each system` })
      systems.add(e.system)
      const key = `${e.system}:${e.id}`
      const was = owner.get(key)
      if (was) out.push({ task: t, message: `LINK ${key} is also ${was.text}'s; one tracker item is one task, so keep it on one of them` })
      else owner.set(key, t)
    }
  }
  for (const [sys, map] of Object.entries(plan.doc.trackers)) {
    if (!SYSTEM.test(sys.toLowerCase())) out.push({ message: `trackers: a system is its name (linear), not "${sys}"` })
    for (const [status, keyword] of Object.entries(map)) {
      if (!status.trim() || !keyword.trim()) out.push({ message: `trackers.${sys}: "${status}" needs a status and a keyword` })
      else if (!plan.words.has(keyword.trim())) out.push({ message: `trackers.${sys}: ${keyword} isn't one of this plan's keywords (${[...plan.words.keys()].join(" ")}); add it to keywords or map the status to one that is` })
    }
  }
  return out
}
