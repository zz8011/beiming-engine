// MK40: a plan.org moved to plan.ts, once (src/from-org.ts): every task, keyword, date, property and line under it.
import { describe, expect, test } from "vitest"
import { checkPlan, readPlan, trackersOf } from "../src"
import { orgStamp, planFromOrg } from "../src/from-org.ts"
import { planModule } from "../src/source.ts"

const GNARLY = `#+TITLE: The Ides of March
#+TODO: TODO MAKING REVIEW | DONE DROPPED
#+STARTUP: overview
Some words before any headline, kept as they are.

* Act one                                                            :act_one:
** DONE [#A] Cast the narrator                                         :score:
   CLOSED: [2026-11-02 Mon 10:14] DEADLINE: <2026-11-01 Sun>
   :PROPERTIES:
   :ID:       t-cast
   :AGENT:    a-score
   :CUSTOM_thing: kept   as   written
   :END:
   :LOGBOOK:
   - State "DONE"       from "TODO"       [2026-11-02 Mon 10:14]
   :END:
** TODO Rome storyboard [1/3]
SCHEDULED: <2026-11-20 Fri 10:00-11:00 +1w -2d>
- [X] the forum
- [ ] the steps
  - [x] a nested one
- [-] the senate
| a | table |
|---+-------|
#+BEGIN_SRC tsx
* not a headline inside a block? Org says it is one, and so do we
#+END_SRC
*bold* at the start of a line is no headline
* WAITING an unknown keyword is part of the title
*** Deep, skipping a level
:PROPERTIES:
:ID: unterminated drawer, so this is body
* COMMENT a commented heading
* Last line without a newline`

describe("MK40: plan.org to plan.ts", () => {
  const text = planModule(planFromOrg(GNARLY))
  const p = readPlan(planFromOrg(GNARLY))
  test("the plan's own fields from the head; the rest of the head as notes", () => {
    expect(p.problem).toBeUndefined()
    expect(text.startsWith('import { plan } from "beiming-raea/task"\n\nexport default plan({\n  title: "The Ides of March",\n  keywords: ["TODO MAKING REVIEW | DONE DROPPED"],\n')).toBe(true)
    expect(p.doc.notes).toEqual(["#+STARTUP: overview", "Some words before any headline, kept as they are."])
  })
  test("each headline a task with its keyword, priority, tags, dates and properties; its lines as notes; links and cookies made plan.ts's", () => {
    expect(p.entries.map((t) => `${t.level} ${t.keyword ?? "-"} ${t.title}`)).toEqual([
      "1 - Act one",
      "2 DONE Cast the narrator",
      "2 TODO Rome storyboard",
      "1 - not a headline inside a block? Org says it is one, and so do we",
      "1 - WAITING an unknown keyword is part of the title",
      // a level Org skipped is the next one down in a tree
      "2 - Deep, skipping a level",
      "1 - COMMENT a commented heading",
      "1 - Last line without a newline",
    ])
    const cast = p.entries[1]
    expect(cast).toMatchObject({ priority: "A", tags: ["score"], closed: { date: "2026-11-02", time: "10:14" }, deadline: { date: "2026-11-01" }, props: { ID: "t-cast", AGENT: "a-score", CUSTOM_THING: "kept   as   written" } })
    expect(cast.body).toBe('   :LOGBOOK:\n   - State "DONE"       from "TODO"       [2026-11-02 Mon 10:14]\n   :END:')
    const rome = p.entries[2]
    expect(rome.scheduled).toMatchObject({ date: "2026-11-20", time: "10:00", end: "11:00", repeat: "+1w", warn: "-2d" })
    expect(rome.progress).toEqual({ done: 1, total: 3 })
    // the unterminated drawer stays as lines under its task
    expect(p.entries[5].body).toBe(":PROPERTIES:\n:ID: unterminated drawer, so this is body")
    expect(readPlan(planFromOrg("* TODO see [[item:i-1][the cut]] [[id:t-2]] [2/3]\n")).entries[0].title).toBe("see [the cut](item:i-1) [](id:t-2)")
    expect(readPlan(planFromOrg("#+FILETAGS: :film:cut:\n#+LINK_STATES: linear Done=DONE; In Review=REVIEW\n* TODO a\n")).doc).toMatchObject({ filetags: ["film", "cut"], trackers: { linear: { Done: "DONE", "In Review": "REVIEW" } } })
  })
  test("Org's timestamps, read for the move", () => {
    expect(orgStamp("<2026-11-14 Sat 10:00-11:30 .+1d --3d>")).toEqual({ active: true, date: "2026-11-14", time: "10:00", end: "11:30", repeat: ".+1d", warn: "--3d" })
    expect(orgStamp("<2026-11-14 Sat]")).toBeUndefined()
  })
})

// what beiming-raea cloud writes (11-20): an * Agent heading, triggers under * Triggers (and the old * Inputs),
// projects with their properties, a project's own sections, checkpoints, team stage checklists and logbook notes
const CLOUD = `#+TITLE: Cutter
#+TODO: TODO MAKING REVIEW | DONE DROPPED
#+LINK_STATES: linear In Progress=MAKING; In Review=REVIEW; Done=DONE

* Agent
:PROPERTIES:
:FOR:      Acme's paid social
:AT_A_TIME: no limit
:TOOLS:    computer judge web
:END:
- [X] Client review (amber): where its review goes
- [ ] Legal (red): legal@acme.com

* Triggers
** Linear: In Review on ENG
:PROPERTIES:
:TRIGGER:  tr-lin1
:APP:      linear
:WHERE:    ENG
:SIGNAL:   status
:VALUE:    In Review
:FIELD:    state
:FILTERS:  label=video; priority=high
:REPLY:    webhook https://hooks.acme.com/beiming-raea
:END:
** Every Monday
:PROPERTIES:
:TRIGGER:  tr-sched
:AT:       09:00
:REPEAT:   weekly
:END:

* Inputs
** Old form
:PROPERTIES:
:INPUT:    in-1
:END:

* Projects
** REVIEW Spring sale cut [1/2]
:PROPERTIES:
:ID:       pj-1
:AGENT:    ag-cutter
:BOT:      bot-1
:SKILL:    sk-cut
:REPO:     project-pj-1
:ASSIGNEE: email:ana@acme.com Ana Ruiz
:FROM:     tr-lin1
:REPLY:    email ana@acme.com
:CLIENT:   Acme
:BRAND:    Acme
:CREATED:  [2026-11-20 Fri 10:02]
:SPENT:    0.039
:RESPONSES: 3
:WAITING:  Client review
:LINK:     linear:ENG-12
:END:
:LOGBOOK:
- Note taken on [2026-11-20 Fri 10:10] \\\\
  first cut posted
:END:
- [X] Approve the plan
- [ ] Client review: Review the first cut
*** Input
[[https://linear.app/acme/issue/ENG-12][ENG-12]]
*** Attachments
*** Expected output
*** Checkpoint: Approve the plan
:PROPERTIES:
:AT:       [2026-11-20 Fri 10:05]
:ANSWER:   approve
:NOTE:     go
:END:
** DROPPED Old idea
:PROPERTIES:
:ID:       pj-0
:OUTCOME:  failed
:END:
*** What went wrong
*** Last answer
*** Delivered
`

test("MK40: a beiming-raea cloud agent's plan.org moves whole and passes checkPlan with nothing flagged", () => {
  const p = readPlan(planFromOrg(CLOUD))
  expect(p.problem).toBeUndefined()
  expect(p.entries.map((t) => t.text)).toContain("Checkpoint: Approve the plan")
  expect(p.entries.find((t) => t.text === "Input")!.body).toBe("[ENG-12](https://linear.app/acme/issue/ENG-12)")
  expect(checkPlan(p)).toEqual([])
  expect(p.tasks.map((t) => t.keyword)).toEqual(["REVIEW", "DROPPED"])
  expect(trackersOf(p.tasks[0])).toEqual([{ system: "linear", id: "ENG-12" }])
})
