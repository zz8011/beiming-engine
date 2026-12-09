// beiming-raea/goal (@beiming-raea/goal): the loop's goals (docs/goal.feature): plan, run, check, done, for one goal or a workflow of
// them. This entry is pure, as brief.ts imports it: the packs (./packs) and the runner (./run, `beiming-raea check`) read
// files and run programs, and are loaded only by the runner.
export { cut, DEFAULTS, goal, goalsOf, kit, momentsOf, nameOf, PACKS, packsOf, playable, rules, scene, shot, unknownPacks, workflow } from "./contract.ts"
export type { Contract, Goals, Moment, PackName, Workflow } from "./contract.ts"
export { check, found } from "beiming-raea/check"
export type { Check, Found } from "beiming-raea/check"
