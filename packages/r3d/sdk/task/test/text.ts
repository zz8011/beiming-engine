// Test fixtures are written as a plan.ts's text: value() reads the literal (as source.ts finds it), and these wrap the
// value API so a test can say what a plan is and what it becomes in the words a person would write.
import type { PlanFile } from "../src/doc.ts"
import * as edit from "../src/edit.ts"
import type { PlanRegistry } from "../src/extend.ts"
import { readValue } from "../src/literal.ts"
import * as model from "../src/model.ts"
import { planModule } from "../src/source.ts"

/** the value plan({...}) writes in a plan.ts's text; none for an empty text */
export function value(text: string): PlanFile | undefined {
  if (!text.trim()) return undefined
  const m = /\bplan\s*\(/.exec(text)
  if (!m) throw new Error("no plan({...})")
  return readValue(text, m.index + m[0].length).value as unknown as PlanFile
}

export function readPlan(text: string, reg?: PlanRegistry): model.Plan {
  try {
    return model.readPlan(value(text), reg)
  } catch (e) {
    return { ...model.readPlan(undefined, reg), problem: (e as Error).message }
  }
}

export function applyEdits(text: string, edits: readonly edit.PlanEdit[], o?: edit.ApplyOptions) {
  const r = edit.applyEdits(value(text), edits, o)
  return { ...r, text: planModule(r.file) }
}

export const newPlan = (title: string, keywords?: string) => planModule(edit.newPlan(title, keywords))
