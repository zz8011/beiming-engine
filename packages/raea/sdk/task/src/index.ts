// @beiming-raea/task, also beiming-raea/task (docs/plan.feature, docs/goal.feature MK40, MK43): a project's tasks, typed: `plan({ tasks:
// [...] })`, the brief's `plan`, written inline or in a module the brief imports, and run with it. This package reads
// the value the brief gives, edits it by task id, writes the edit back where each task is written (source.ts), and
// lets a plugin add keywords, properties, kinds and views. React hooks and components are in ./react; the one move
// from an Org plan, in ./from-org.
export { checksOf, fileSequences, linksIn, linkText, linkTo, plan, setCheck, type Check, type Link, type PlanFile, type Planning, type Props, type TaskEntry } from "./doc.ts"
export { entrySpan, planModule, planSpan, registerPlan, writeBack, type Source } from "./source.ts"
export { dateOf, dayName, dayOf, formatStamp, nowStamp, parseStamp, type Timestamp } from "./time.ts"
export { find, isClosed, keywordsOf, openTasks, planOf, readPlan, shortDay, type Plan, type State, type Task } from "./model.ts"
export { applyEdits, newId, newPlan, tagOf, toggled, type Applied, type ApplyOptions, type PlanEdit, type TaskFields } from "./edit.ts"
export { checkPlan, createRegistry, defineKeywords, definePlanKind, defineProperty, defineView, plans, sequence, STATES, view, type Diagnostic, type KeywordSequence, type PlanKind, type PlanRegistry, type PlanView, type PropertyDef } from "./extend.ts"
export { agenda, board, outline, type Agenda, type AgendaDay, type Lane, type OutlineNode } from "./views.ts"
export { planDigest, taskLine } from "./digest.ts"
export { answerPlanTool, PLAN_TOOLS, planToolEdits, type NewTaskInput, type PlanTool, type PlanToolHost, type TaskChange } from "./tools.ts"
export { keywordFor, statusFor, trackerStates, trackersOf, type Tracker, type TrackerStates } from "./trackers.ts"
