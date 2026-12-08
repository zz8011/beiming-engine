---
title: "beiming-raea/brief"
summary: "what an agent writes for beiming-raea as data. A spec is a module whose default export is one of these values; it renders nothing and imports nothing that renders. // brief.ts import { brief } from \"beiming-raea/brief\"; export default brief({ title: \"Spring drop\", believe: \"...\", mode: [\"pitch\"] }); The types are generated from the Rust schemas (core/brief, beiming-raea-core-brief) into brief.gen.ts, so what tsc checks is what beiming-raea reads: `beiming-raea context` evaluates the module and Rust validates its default export again."
order: 4
sources: ["sdk/beiming-raea/src/brief.ts"]
---

what an agent writes for beiming-raea as data. A spec is a module whose default export is one of these values; it renders nothing and imports nothing that renders. // brief.ts import { brief } from "beiming-raea/brief"; export default brief({ title: "Spring drop", believe: "...", mode: ["pitch"] }); The types are generated from the Rust schemas (core/brief, beiming-raea-core-brief) into brief.gen.ts, so what tsc checks is what beiming-raea reads: `beiming-raea context` evaluates the module and Rust validates its default export again.

<!-- generated:begin by tools/manual-ref/sdk.ts from the SDK's exports and doc comments; edit outside this block -->

```ts
import { brief, cut, fingerprint, goal } from "beiming-raea/brief"
```

`beiming-raea/brief` exports 13 functions, 42 types. Source: [sdk/beiming-raea/src/brief.ts](https://github.com/beiming/beiming-raea/blob/main/sdk/beiming-raea/src/brief.ts).

## Functions

### `brief`

A project's brief (brief.ts): what to make, for whom, the one thing to believe and its deliverables; its `goal`
(one, or a workflow of several) and its `plan` (tasks, inline or a module it imports). The one registered root:
beiming-raea runs it, and every beiming-raea file in the project is reached from it.

```ts
function brief(b: Brief): Brief
```

### `cut`

cuts of footage from a client's brief: the brief as rules (`cut: {...}`)

```ts
function cut(m: Kindless): Contract
```

### `fingerprint`

A fingerprint (fingerprint.ts): its axes and the encoders its heads were trained on.

```ts
function fingerprint(f: Fingerprint): Fingerprint
```

### `goal`

a goal as written

```ts
function goal(m: Contract): Contract
```

### `kit`

a kit: a set of props that belong together, from style references

```ts
function kit(m: Kindless): Contract
```

### `parts`

An object's parts (NAME.parts.ts), written before any geometry: each by name, its level, count and material.

```ts
function parts(p: Parts): Parts
```

### `plan`

A plan's value, typed: `plan({ tasks: [...] })`, the brief's `plan` (inline, or a module it imports).

```ts
function plan(p: PlanFile): PlanFile
```

### `rules`

any other work, held only to its rules: `rules({ aim: "the person's words", rules: [...] })`

```ts
function rules(m: Kindless): Contract
```

### `scene`

a scene: a dressed, lit place from references or a brief

```ts
function scene(m: Kindless): Contract
```

### `script`

A storyboard or a screenplay (script.ts): scenes, beats, lines, camera and cut.

```ts
function script(s: Script): Script
```

### `shot`

shots: stills or camera moves of a built scene

```ts
function shot(m: Kindless): Contract
```

### `taste`

Taste (taste.ts): standing rules, the person's, a workspace's or a project's. A rule beiming-raea can hold the work to
carries a check: one of six measured forms (`{ form: "text-above", value: 75 }`), one of beiming-raea's checks by name
(`"loudness"`), or the project's own by its path from this file (`"../checks/clear.ts"`), with its `values`.
`beiming-raea check` runs every one that applies.

```ts
function taste(t: Taste): Taste
```

### `workflow`

a shared workflow: its steps in order, each a goal (`after` orders them past it)

```ts
function workflow(w: Workflow): Workflow
```

## Types

### `Agent`

```ts
type Agent = { name: string, role?: string, }
```

### `Applies`

Which pieces a fingerprint judges, when a project or workspace holds more than one.

| Field | Type | What it is |
| --- | --- | --- |
| `kinds` | `string[]` | film, ad, game, playable, still, sound |
| `tags` | `string[]` | the project's tags |

### `Axis`

| Field | Type | What it is |
| --- | --- | --- |
| `name` (required) | `string` | Its name, short and lowercase (blur, clip, barren): what reports, marks and `--axis` call it. |
| `words` (required) | `string[]` | What people say for it, best first: the word head scores it from these on day one. |
| `modality` (required) | `Modality` | What its head reads. |
| `scope` | `string` | "moment" (the default), "shot" or "whole". |
| `polarity` | `"bad" \| "good"` | "bad" (the default): a high score is the defect; "good": a high score is the quality. |
| `check` | `string` | The `beiming-raea check` rule that measures it exactly, when one does: the check wins over the head. |
| `word_head` | `boolean` | False where words can't find it (silence matches no description). |
| `group` | `string` | The sense it's shown under in the app: pictures, sound or motion. |

### `Beat`

```ts
type Beat = { /** * what's seen (a screenplay's action) */ onScreen: string, /** * the move ("push in on the knife", "orbit left, keeps moving through the cut") */ camera?: string, /** * how this beat is cut into ("match on motion", "hard cut") */ cut?: string, lines?: Array<Line>, /** * sound and music cues…
```

### `Brief`

```ts
type Brief = { title: string, logline?: string, /** * who the work is for (a person or a client) */ for?: string, /** * YYYY-MM-DD */ due?: string, /** * who watches or plays it, and where */ audience?: string, /** * the one thing they should think afterwards */ believe?: string, /** * pitch, explain, story, …
```

### `Check`

```ts
type Check = { "form": "text-hold", "value": number } | { "form": "text-above", "value": number } | { "form": "text-below", "value": number } | { "form": "text-margin", "value": number } | { "form": "loudness", "value": number } | { "form": "still-max", "value": number }
```

### `Concept`

```ts
type Concept = { /** * what it is ("flight feather", "toy rocking horse") */ what: string, style: string, /** * its largest extent, in metres */ size: number, /** * how close it's seen, in metres: sets how much detail up close must hold */ seenFrom: number, material?: string, use?: string, }
```

### `Count`

```ts
type Count = number | { min: number, max: number, }
```

### `Cta`

```ts
type Cta = { text: string, from: string, /** * the other lines a brief rotates (two host lines, a paid take's): any one lands it, each found in the brief */ also?: Array<string>, /** * how near the end it must land, in seconds (8 when left out) */ within?: number, }
```

### `CutGoal`

```ts
type CutGoal = { /** * the brief as text, relative to brief.ts (`pdftotext -layout brief.pdf media/brief.txt`): every `from` is found in it */ brief: string, /** * how many cuts the brief asks for; fewer planned is held open until an answered `open` item about "count" says why */ count?: Quoted<number>, /** * a…
```

### `CutOpen`

```ts
type CutOpen = { question: string, from: string, /** * what it decides: "count", "cta", "offer", a cut's id... */ about?: string, /** * the person's answer, as they gave it, and who gave it: until then the job can't be done */ answer?: string, by?: string, }
```

### `CutPlan`

```ts
type CutPlan = { /** * [a-z0-9_], unique: each format lands as out/cuts/<id>_<W>x<H>.mp4 ("a1_s1_9x16.mp4") */ id: string, angle?: string, /** * solo or mashup */ kind?: string, /** * one of the brief's hook types ("Direct Problem", "Reaction") */ hook?: string, /** * captions, hook (a text hook) or none */ tex…
```

### `Deliverable`

```ts
type Deliverable = { name: string, /** * "90 s", "16:9", "with sound" */ specs?: Array<string>, /** * the feed item it lands as */ item?: string, /** * its own brief module, when it differs from the project in mode, look or audience */ brief?: string, /** * its script module (storyboard or screenplay) */ script?: s…
```

### `Fingerprint`

| Field | Type | What it is |
| --- | --- | --- |
| `name` (required) | `string` | Its folder's name under ~/.beiming-raea/fingerprints, or a project's or workspace's.beiming-raea/fingerprints. |
| `who` | `string` | Whose taste it is, for evidence rows and the app. |
| `about` | `string` | One line: what it tracks and when it judges ("Short ads for one brand: pace, type on screen, the brand's colours"). |
| `extends` | `string` | The fingerprint it builds on, by name: it started from that one's axes. |
| `applies` | `Applies` | Which pieces it judges when its project or workspace holds more than one. |
| `ask` | `"flags" \| "unsure"` | Its flags asked again of the decision model as it scores: "flags", or "unsure" for the moments it's unsure of too (`beiming-raea fingerprint score --ask`). Costs by the flags; each answer is clef's evidence, never yours. |
| `axes` (required) | `Axis[]` | What it notices, each axis with its words and the sense its head reads. |
| `encoders` | `Record<string, string>` | Each encoder's id and its file's sha256: heads trained on other encoders' columns are refused. |

### `Goal`

```ts
type Goal = { kind: GoalKind, /** * how the plan, the report and other goals' `after` name it ([a-z0-9_]); the kind when left out */ name?: string, /** * the workflow step it serves, by the workflow's name for it (`edit`, `deliver`) */ step?: string, /** * the goals that must be done before this one starts, …
```

### `GoalDial`

```ts
type GoalDial = GoalDialValue | { value: GoalDialValue, source?: GoalSource, /** * what the value meant for this job, in one line */ means?: string, }
```

### `GoalDialValue`

```ts
type GoalDialValue = number | string
```

### `GoalKind`

```ts
type GoalKind = "scene" | "kit" | "shot" | "cut" | "rules"
```

### `GoalObject`

```ts
type GoalObject = { /** * snake_case, unique in the job */ id: string, label: string, /** * real height in metres */ h?: number, /** * [width, depth, height] in metres, for boxy things (generators invent depth) */ dims?: [number, number, number], /** * largest extent in metres, for things that lie flat (tools, pap…
```

### `GoalOrigin`

```ts
type GoalOrigin = "reference" | "invented"
```

### `GoalPick`

```ts
type GoalPick = { /** * "tripo-h31", "meshy", ... */ generator: string, /** * one line: why this one ("sharper dial numerals; Tripo fused the handset to the cradle") */ why: string, }
```

### `GoalRoute`

```ts
type GoalRoute = "solid" | "rule" | "gen" | "library" | "picture"
```

### `GoalRule`

```ts
type GoalRule = { /** * a short name: [a-z0-9_], how status, the critic and NOTES.md name it */ id: string, /** * a command that must exit 0, run in the brief's folder (`bun test`, `beiming-raea check edit.tsx`) */ run?: string, /** * the seconds `run` gets before it counts as failed (300 when left out) */ timeout?: num…
```

### `Goals`

```ts
type Goals = Goal | Array<Goal>
```

### `GoalShot`

```ts
type GoalShot = { /** * [a-z0-9_]: the file it lands as (out/shots/<name>.png or .mp4) */ name: string, /** * in a crew's words: "slow push along the counter, rack focus to the register" */ description?: string, /** * static, dolly, truck, pedestal, crane, pan, tilt, orbit, dollyZoom, path */ move?: string, seco…
```

### `GoalSource`

```ts
type GoalSource = "customer" | "reference"
```

### `Level`

```ts
type Level = "primary" | "secondary" | "tertiary"
```

### `Line`

```ts
type Line = { /** * a character, or "narrator" */ who: string, says: string, /** * a screenplay's parenthetical ("quietly") */ how?: string, }
```

### `Modality`

What an axis's head reads: the frames (SigLIP 2), how they change, their look, the sound (CLAP) or its events (YAMNet).

```ts
type Modality = "picture" | "change" | "look" | "sound" | "events" | "text"
```

### `Part`

```ts
type Part = { /** * the label it carries into the world ("seat", "leaf", "gem") */ role: string, level: Level, /** * the part it sits on or in; none for the root */ parent?: string, count?: Count, /** * its own, else its parent's, else the concept's */ material?: string, style?: string, /** * what a near cro…
```

### `Parts`

```ts
type Parts = { concept: Concept, /** * by name; the build's parts are typed from these keys, so a planned part the build skips is a tsc error */ parts: { [key in string]: Part }, }
```

### `Phrase`

```ts
type Phrase = { /** * as it's said or shown; compared in lower case, by letters and digits ("24/7" and "24-7" are the same) */ text: string, from: string, /** * `say` only: false when one cut saying it is enough */ every?: boolean, }
```

### `Quoted`

```ts
type Quoted = { value: T, /** * the brief's own words, as they are in its text */ from: string, }
```

### `Reference`

```ts
type Reference = { target: string, note?: string, }
```

### `Rule`

```ts
type Rule = { text: string, check?: RuleCheck, /** * what a named or a .ts check is held to (`{ band: 0.8 }`); a form carries its own value */ values?: Record<string, number | string | boolean>, /** * how bad what its check finds is: error, warn or note (unset: a form's findings are errors, another check's k…
```

### `RuleCheck`

```ts
type RuleCheck = Check | string
```

### `RuleLevel`

```ts
type RuleLevel = "error" | "warn" | "note"
```

### `Scene`

```ts
type Scene = { /** * where and when ("INT. SENATE - NIGHT", or "The brief page") */ heading?: string, beats: Array<Beat>, /** * what the scene must land */ payoff?: string, /** * the story beat it plays, by its id (beiming-raea/story's compileScript writes it; docs/story.feature ST0c) */ beat?: string, }
```

### `Script`

```ts
type Script = { title: string, logline?: string, scenes: Array<Scene>, }
```

### `Section`

```ts
type Section = { heading: string, text: string, }
```

### `Taste`

```ts
type Taste = { title: string, /** * when this file is read ("Read for pitch, explain and story") */ note?: string, for?: string, /** * the kinds of work with their own taste file (motion, games, sound, ui) */ kinds?: Array<string>, sections: Array<TasteSection>, }
```

### `TasteSection`

```ts
type TasteSection = { /** * "Always", "Never", "Camera" */ heading: string, rules: Array<Rule>, }
```

<!-- generated:end -->
