// Generated from beiming-raea-core-brief (core/brief) by its `declarations`; edit the Rust, not this.
import type { Goals } from "./brief-goal.gen";
export type * from "./brief-goal.gen";

export type Brief = { title: string, logline?: string, 
/**
 * who the work is for (a person or a client)
 */
for?: string, 
/**
 * YYYY-MM-DD
 */
due?: string, 
/**
 * who watches or plays it, and where
 */
audience?: string, 
/**
 * the one thing they should think afterwards
 */
believe?: string, 
/**
 * pitch, explain, story, play, tool: an open set, one guide each; a piece can mix two
 */
mode?: Array<string>, 
/**
 * the narrator and the tone
 */
voice?: string, sound?: string, 
/**
 * the project's committed world: palette by role, type, camera language, light, references
 */
look?: string, 
/**
 * the anti-goals
 */
notDoing?: Array<string>, 
/**
 * facts an agent wrote and the person hasn't confirmed, by key ("voice", "audience")
 */
assumed?: Array<string>, 
/**
 * prose sections beyond the fields above (Goal, Background), in order
 */
sections?: Array<Section>, deliver?: Array<Deliverable>, references?: Array<Reference>, agents?: Array<Agent>, 
/**
 * the project's stories, imported explicitly (beiming_raea/story, docs/story.md): one, or several by name. Kept as written:
 * beiming_raea reads nothing in it, the story SDK and the checks that import it do
 */
story?: unknown, 
/**
 * the project's tasks (beiming_raea/task `plan({...})`, docs/plan.feature): written inline or imported from a module, read
 * from the brief's run by `beiming_raea goal tasks`; kept as written, beiming_raea/task reads it
 */
plan?: import("beiming_raea/task").PlanFile, 
/**
 * what the work is held to (docs/goal.feature): one goal, or several in order (a workflow inline), each a `cut()`,
 * `shot()`, `kit()`, `scene()` or `rules()` from "beiming_raea/brief"; `beiming_raea goal check` decides when each is done
 */
goal?: Goals, };

export type Section = { heading: string, text: string, };

export type Deliverable = { name: string, 
/**
 * "90 s", "16:9", "with sound"
 */
specs?: Array<string>, 
/**
 * the feed item it lands as
 */
item?: string, 
/**
 * its own brief module, when it differs from the project in mode, look or audience
 */
brief?: string, 
/**
 * its script module (storyboard or screenplay)
 */
script?: string, };

export type Reference = { target: string, note?: string, };

export type Agent = { name: string, role?: string, };

export type Script = { title: string, logline?: string, scenes: Array<Scene>, };

export type Scene = { 
/**
 * where and when ("INT. SENATE - NIGHT", or "The brief page")
 */
heading?: string, beats: Array<Beat>, 
/**
 * what the scene must land
 */
payoff?: string, 
/**
 * the story beat it plays, by its id (beiming_raea/story's compileScript writes it; docs/story.feature ST0c)
 */
beat?: string, };

export type Beat = { 
/**
 * what's seen (a screenplay's action)
 */
onScreen: string, 
/**
 * the move ("push in on the knife", "orbit left, keeps moving through the cut")
 */
camera?: string, 
/**
 * how this beat is cut into ("match on motion", "hard cut")
 */
cut?: string, lines?: Array<Line>, 
/**
 * sound and music cues ("strings drop out", "the theme's second hit")
 */
cues?: Array<string>, seconds?: number, 
/**
 * the word the beat cuts on, so a new take keeps the cut in sync with the transcript
 */
onWord?: string, };

export type Line = { 
/**
 * a character, or "narrator"
 */
who: string, says: string, 
/**
 * a screenplay's parenthetical ("quietly")
 */
how?: string, };

export type Taste = { title: string, 
/**
 * when this file is read ("Read for pitch, explain and story")
 */
note?: string, for?: string, 
/**
 * the kinds of work with their own taste file (motion, games, sound, ui)
 */
kinds?: Array<string>, sections: Array<TasteSection>, };

export type TasteSection = { 
/**
 * "Always", "Never", "Camera"
 */
heading: string, rules: Array<Rule>, };

export type Rule = { text: string, check?: RuleCheck, 
/**
 * what a named or a .ts check is held to (`{ band: 0.8 }`); a form carries its own value
 */
values?: Record<string, number | string | boolean>, 
/**
 * how bad what its check finds is: error, warn or note (unset: a form's findings are errors, another check's keep
 * its own level)
 */
level?: RuleLevel, };

export type RuleCheck = Check | string;

export type RuleLevel = "error" | "warn" | "note";

export type Check = { "form": "text-hold", "value": number } | { "form": "text-above", "value": number } | { "form": "text-below", "value": number } | { "form": "text-margin", "value": number } | { "form": "loudness", "value": number } | { "form": "still-max", "value": number };

export type Parts = { concept: Concept, 
/**
 * by name; the build's parts are typed from these keys, so a planned part the build skips is a tsc error
 */
parts: { [key in string]: Part }, };

export type Concept = { 
/**
 * what it is ("flight feather", "toy rocking horse")
 */
what: string, style: string, 
/**
 * its largest extent, in metres
 */
size: number, 
/**
 * how close it's seen, in metres: sets how much detail up close must hold
 */
seenFrom: number, material?: string, use?: string, };

export type Level = "primary" | "secondary" | "tertiary";

export type Count = number | { min: number, max: number, };

export type Part = { 
/**
 * the label it carries into the world ("seat", "leaf", "gem")
 */
role: string, level: Level, 
/**
 * the part it sits on or in; none for the root
 */
parent?: string, count?: Count, 
/**
 * its own, else its parent's, else the concept's
 */
material?: string, style?: string, 
/**
 * what a near crop of it must show
 */
near?: string, };
