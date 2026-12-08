// PL8: a task kept in step with another tracker by its LINK and the plan's trackers, with checkPlan saying what's
// wrong (docs/goal.feature MK40: plan.ts).
import { describe, expect, test } from "vitest"
import { checkPlan, keywordFor, statusFor, trackersOf, trackerStates } from "../src/index.ts"
import { newPlan, readPlan } from "./text"

const LINKED = `import { plan } from "beiming-raea/task"

export default plan({
  title: "Launch",
  keywords: ["TODO MAKING REVIEW | DONE DROPPED"],
  trackers: { linear: { "In Progress": "MAKING", "In Review": "REVIEW", Done: "DONE", Canceled: "DROPPED", Duplicate: "DROPPED" } },
  tasks: [
    { title: "Cut", tasks: [
      { id: "t-hero", keyword: "TODO", title: "Hero cut", props: { LINK: "linear:ENG-12 asana:1209876543" } },
    ] },
  ],
})
`

describe("PL8: links to other trackers", () => {
  test("a task's trackers are its LINK entries, in order", () => {
    const p = readPlan(LINKED)
    expect(trackersOf(p.tasks[0])).toEqual([{ system: "linear", id: "ENG-12" }, { system: "asana", id: "1209876543" }])
    // each tracker's own key, as beiming-raea cloud writes them (11-20): GitHub's org/repo#12, Slack's channel/ts, Trello's shortLink
    const keys = readPlan(LINKED.replace("linear:ENG-12 asana:1209876543", "github:acme/site#12 slack:C0123/1700000000.123 trello:aB3dE9 jira:PROJ-7"))
    expect(trackersOf(keys.tasks[0]).map((t) => t.id)).toEqual(["acme/site#12", "C0123/1700000000.123", "aB3dE9", "PROJ-7"])
    expect(checkPlan(keys)).toEqual([])
  })

  test("a status comes in as its keyword, and a keyword goes out as the first status listed for it", () => {
    const p = readPlan(LINKED)
    expect(keywordFor(p, "linear", " in review ")).toBe("REVIEW")
    expect(keywordFor(p, "Linear", "Duplicate")).toBe("DROPPED")
    expect(statusFor(p, "linear", "DROPPED")).toBe("Canceled")
    expect(keywordFor(p, "linear", "Backlog")).toBeUndefined()
    expect(keywordFor(p, "jira", "Done")).toBeUndefined()
    expect([...trackerStates(p).keys()]).toEqual(["linear"])
    expect(checkPlan(p)).toEqual([])
  })

  test("checkPlan says what's wrong with a link, and how to fix it", () => {
    const bad = LINKED.replace("asana:1209876543", "linear:ENG-13 https://linear.app/x ENG-14")
      .replace("] },\n  ],", `{ keyword: "TODO", title: "Same item", props: { LINK: "linear:ENG-12" } }] },\n  ],`)
      .replace('Duplicate: "DROPPED"', 'Blocked: "WAITING"')
    const says = checkPlan(readPlan(bad)).map((d) => d.message)
    expect(says.some((m) => /names linear twice/.test(m))).toBe(true)
    expect(says.some((m) => /is a URL/.test(m))).toBe(true)
    expect(says.some((m) => /"ENG-14" isn't SYSTEM:ID/.test(m))).toBe(true)
    expect(says.some((m) => /linear:ENG-12 is also Hero cut's/.test(m))).toBe(true)
    expect(says.some((m) => /WAITING isn't one of this plan's keywords/.test(m))).toBe(true)
  })

  test("a new plan keeps the keywords it's given", () => {
    expect(readPlan(newPlan("Pong")).doc.keywords).toEqual(["TODO MAKING REVIEW | DONE DROPPED"])
    expect(readPlan(newPlan("Pong", "TODO | DONE DROPPED")).doc.keywords).toEqual(["TODO | DONE DROPPED"])
  })
})
