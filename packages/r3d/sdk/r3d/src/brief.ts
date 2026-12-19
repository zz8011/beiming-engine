// beiming-r3d/brief: what an agent writes for beiming-r3d as data (docs/handoff/authoring.md, docs/projects.feature PJ0). A spec is a
// module whose default export is one of these values; it renders nothing and imports nothing that renders.
//
//   // brief.ts
//   import { brief } from "beiming-r3d/brief";
//   export default brief({ title: "Spring drop", believe: "...", mode: ["pitch"] });
//
// The types are generated from the Rust schemas (core/brief, beiming-r3d-core-brief) into brief.gen.ts, so what tsc checks is
// what beiming-r3d reads: `beiming-r3d context` evaluates the module and Rust validates its default export again.
import type { Brief, Parts, Script, Taste } from "./brief.gen";

export type * from "./brief.gen";
export { fingerprint } from "./fingerprint";
export type { Applies, Axis, Fingerprint, Modality } from "./fingerprint";

/** A project's brief (brief.ts): what to make, for whom, the one thing to believe and its deliverables; its `goal`
 *  (one, or a workflow of several) and its `plan` (tasks, inline or a module it imports). The one registered root:
 *  beiming-r3d runs it, and every beiming-r3d file in the project is reached from it (docs/goal.feature MK43). */
export const brief = (b: Brief): Brief => b;
/** A storyboard or a screenplay (script.ts): scenes, beats, lines, camera and cut. */
export const script = (s: Script): Script => s;
/** Taste (taste.ts): standing rules, the person's, a workspace's or a project's. A rule beiming-r3d can hold the work to
 *  carries a check: one of six measured forms (`{ form: "text-above", value: 75 }`), one of beiming-r3d's checks by name
 *  (`"loudness"`), or the project's own by its path from this file (`"../checks/clear.ts"`), with its `values`.
 *  `beiming-r3d check` runs every one that applies. */
export const taste = (t: Taste): Taste => t;
/** An object's parts (NAME.parts.ts), written before any geometry: each by name, its level, count and material. */
export const parts = (p: Parts): Parts => p;

/** What the work is held to (docs/goal.feature): `goal: cut({...})`, `shot`, `kit`, `scene` or `rules`, or a list of
 *  them in order (a workflow; `workflow()` shares one), each with its kind's packs and its own `rules`; `beiming-r3d goal
 *  check` holds each goal at every save, render, hand-over and stop. They're beiming-r3d/goal's, here too so a brief imports
 *  one module; `plan` is beiming-r3d/task's. */
export { cut, goal, kit, playable, rules, scene, shot, workflow } from "beiming-r3d/goal";
export { plan } from "beiming-r3d/task";
