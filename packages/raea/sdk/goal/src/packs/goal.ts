// The rules pack: a goal's command rules, each run in the brief's folder within its timeout (300 s by default), run
// again each time. A goal's `file` rules are deliverables (the deliverables pack holds them). Nothing here asks a model
// to judge the work (12-04, Shane: "removing ask and judge completely and all that exists is check").
import { check, found } from "beiming-raea/check"
import type { Job } from "../facts.ts"

export const TIMEOUT = 300

export const runPack = check<Job>({ id: "run", text: "each command rule exits 0", over: "job", at: ["done"] }, async (j) => {
  for (const r of j.contract?.rules ?? []) {
    if (!r.run) continue
    const { ok, said } = await j.run(r.run, r.timeout ?? TIMEOUT)
    if (!ok) found({ says: `${r.id}: \`${r.run}\` ${said}`, about: [r.id] })
  }
})
