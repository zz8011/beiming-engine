// Generated from beiming-raea-core-brief (core/brief) by its `goal_declarations`; edit the Rust, not this.

export type Goal = { kind: GoalKind, 
/**
 * how the plan, the report and other goals' `after` name it ([a-z0-9_]); the kind when left out
 */
name?: string, 
/**
 * the workflow step it serves, by the workflow's name for it (`edit`, `deliver`)
 */
step?: string, 
/**
 * the goals that must be done before this one starts, by name
 */
after?: Array<string>, 
/**
 * what the goal is, in the person's words
 */
aim?: string, 
/**
 * what must hold before the agent may stop, beside the kind's packs: each checked in code or by a fresh critic
 */
rules?: Array<GoalRule>, 
/**
 * the pictures the job answers to (paths beside the brief): what is in it and where for a scene, the style for a kit
 */
references?: Array<string>, 
/**
 * one paragraph every reference prompt carries: era, palette, materials, wear, and one fictional maker
 */
style?: string, 
/**
 * by name, from the kind's set (DIALS); one left out is read from the references
 */
dials?: { [key in string]: GoalDial }, objects?: Array<GoalObject>, shots?: Array<GoalShot>, 
/**
 * the compositions the job's checks hold (relative to the brief): each needs a clean render or check newer than it
 */
compositions?: Array<string>, 
/**
 * what must exist when it's done, relative to the brief; replaces the kind's own list (`deliverables`)
 */
deliverables?: Array<string>, 
/**
 * the most critic rounds the job gets; at the cap it is delivered with what's still missing (8 by default)
 */
rounds?: number, 
/**
 * a cut job's contract: the brief as rules (cut.rs)
 */
cut?: CutGoal, 
/**
 * a playable job's game, networks and orientation (playable.rs)
 */
playable?: PlayableGoal, 
/**
 * what the job shows but never delivers, relative to the brief (pictures, render tests, examples): each a file or a
 * `dir/` (review/ and previews/ when left out). Deliverables are what it hands over; previews are how it got there
 */
previews?: Array<string>, 
/**
 * beiming_raea's packs switched by name over the kind's defaults (`{ surprise: true, place: false }`): which of
 * beiming_raea/goal's rules hold this goal (docs/goal.feature)
 */
packs?: { [key in string]: boolean }, 
/**
 * the project's own checks (beiming_raea/check `check()`, imported into brief.ts), run by `beiming_raea goal check`; as data, only
 * their declarations (id, text, over, at) reach Rust
 */
checks?: Array<unknown>, };

export type GoalKind = "scene" | "kit" | "shot" | "cut" | "rules" | "playable";

export type GoalSource = "customer" | "reference";

export type GoalDialValue = number | string;

export type GoalDial = GoalDialValue | { value: GoalDialValue, source?: GoalSource, 
/**
 * what the value meant for this job, in one line
 */
means?: string, };

export type GoalRoute = "solid" | "rule" | "gen" | "library" | "picture";

export type GoalOrigin = "reference" | "invented";

export type GoalPick = { 
/**
 * "tripo-h31", "meshy", ...
 */
generator: string, 
/**
 * one line: why this one ("sharper dial numerals; Tripo fused the handset to the cradle")
 */
why: string, };

export type GoalObject = { 
/**
 * snake_case, unique in the job
 */
id: string, label: string, 
/**
 * real height in metres
 */
h?: number, 
/**
 * [width, depth, height] in metres, for boxy things (generators invent depth)
 */
dims?: [number, number, number], 
/**
 * largest extent in metres, for things that lie flat (tools, papers)
 */
max?: number, route?: GoalRoute, 
/**
 * one object, its condition and its materials; never a real brand
 */
prompt?: string, source?: GoalOrigin, 
/**
 * where it is in reference 0: [x0, y0, x1, y1] in 0..1
 */
crop?: [number, number, number, number], 
/**
 * where it stands in a scene: metres, the floor's front-left corner at the origin, rot 0 = facing the entrance
 */
at?: [number, number, number], rot?: number, hero?: boolean, 
/**
 * how large it is planned to be seen, which is how much of it gets built: 0 the hero (half the frame or more),
 * 1 featured (under 50%), 2 dressing (under 20%), 3 background (under 8%: a grey box reads), 4 far (under 2%: a
 * silhouette). A render that shows it finer than this says so (`lod-closer`; `beiming_raea scene lod` lists every part)
 */
lod?: number, pick?: GoalPick, 
/**
 * what was fixed by script ("glass made transmissive, label kept opaque")
 */
fixes?: Array<string>, };

export type GoalShot = { 
/**
 * [a-z0-9_]: the file it lands as (out/shots/<name>.png or .mp4)
 */
name: string, 
/**
 * in a crew's words: "slow push along the counter, rack focus to the register"
 */
description?: string, 
/**
 * static, dolly, truck, pedestal, crane, pan, tilt, orbit, dollyZoom, path
 */
move?: string, seconds?: number, lens?: number, 
/**
 * none, subtle, walk
 */
handheld?: string, 
/**
 * a still rather than a move
 */
still?: boolean, 
/**
 * the composition that renders it (relative to the brief): `beiming_raea make shots` draws its framing sheet and lens chart
 */
composition?: string, 
/**
 * its frame rate, for the frames `seconds` spans (30 when left out)
 */
fps?: number, };

export type Goals = Goal | Array<Goal>;

export type CutGoal = { 
/**
 * the brief as text, relative to brief.ts (`pdftotext -layout brief.pdf media/brief.txt`): every `from` is found in it
 */
brief: string, 
/**
 * how many cuts the brief asks for; fewer planned is held open until an answered `open` item about "count" says why
 */
count?: Quoted<number>, 
/**
 * a cut's length when its own `seconds` says none: [least, most]
 */
seconds?: [number, number], 
/**
 * the formats every cut is delivered in when its own `formats` says none: "9:16", "16:9", "1:1", "4:5"
 */
formats?: Array<string>, cuts?: Array<CutPlan>, 
/**
 * what is said or shown: in every cut unless `every: false` (then in one or more)
 */
say?: Array<Phrase>, 
/**
 * what no cut says or shows: a banned claim, a word, a name
 */
never?: Array<Phrase>, 
/**
 * the line every cut ends on, heard or on screen in its last `within` seconds
 */
cta?: Cta, 
/**
 * the brief's open items ([TO CONFIRM]): each holds the job open until it has an answer
 */
open?: Array<CutOpen>, 
/**
 * every face whole and every text big enough, by the frames check of each file (true when left out)
 */
frames?: boolean, };

export type Quoted<T> = { value: T, 
/**
 * the brief's own words, as they are in its text
 */
from: string, };

export type CutPlan = { 
/**
 * [a-z0-9_], unique: each format lands as out/cuts/<id>_<W>x<H>.mp4 ("a1_s1_9x16.mp4")
 */
id: string, angle?: string, 
/**
 * solo or mashup
 */
kind?: string, 
/**
 * one of the brief's hook types ("Direct Problem", "Reaction")
 */
hook?: string, 
/**
 * captions, hook (a text hook) or none
 */
text?: string, formats?: Array<string>, seconds?: [number, number], 
/**
 * the cut's beats in order (docs/goal.feature MK48): what each must make the viewer feel and understand, decided
 * before the cut (Murch: emotion and story weigh most), and its pace
 */
beats?: Array<CutBeat>, };

export type CutBeat = { 
/**
 * where it starts, in seconds from the cut's start (0 for the first)
 */
at: number, 
/**
 * what the viewer feels here, in the person's words ("the itch of a chore left undone")
 */
feel: string, 
/**
 * what the viewer understands by its end ("the app does the reminding")
 */
story?: string, 
/**
 * its average shot length in seconds: the shots inside it average within a third of this
 */
asl?: number, 
/**
 * how its shot lengths move: "build" (shorter as it goes), "release" (longer) or "hold" (even)
 */
tempo?: string, };

export type Phrase = { 
/**
 * as it's said or shown; compared in lower case, by letters and digits ("24/7" and "24-7" are the same)
 */
text: string, from: string, 
/**
 * `say` only: false when one cut saying it is enough
 */
every?: boolean, };

export type Cta = { text: string, from: string, 
/**
 * the other lines a brief rotates (two host lines, a paid take's): any one lands it, each found in the brief
 */
also?: Array<string>, 
/**
 * how near the end it must land, in seconds (8 when left out)
 */
within?: number, };

export type CutOpen = { question: string, from: string, 
/**
 * what it decides: "count", "cta", "offer", a cut's id...
 */
about?: string, 
/**
 * the person's answer, as they gave it, and who gave it: until then the job can't be done
 */
answer?: string, by?: string, };

export type PlayableGoal = { 
/**
 * the game's TSX, relative to the brief: it renders as the video ad and exports as the playable
 */
game: string, 
/**
 * the files' name ([a-z0-9_], `NAME-NETWORK.html`); the game's file name when left out
 */
name?: string, 
/**
 * the networks it ships to (applovin, unity, google, meta, moloco, mintegral, tiktok, liftoff); all of them when
 * left out. The preview page is always made: it's what the review plays
 */
networks?: Array<string>, 
/**
 * both unless the brief says one: Unity, AppLovin, Moloco and Mintegral want both
 */
orientation?: PlayableOrientation, 
/**
 * [least, most] seconds of play before the end card (15 to 60 by default)
 */
seconds?: [number, number], 
/**
 * the same game rendered as the video ad too, as out/cuts/NAME_9x16.mp4 (PA17)
 */
video?: boolean, };

export type PlayableOrientation = "both" | "portrait" | "landscape";

export type GoalRule = { 
/**
 * a short name: [a-z0-9_], how status, the critic and NOTES.md name it
 */
id: string, 
/**
 * a command that must exit 0, run in the brief's folder (`bun test`, `beiming_raea check edit.tsx`)
 */
run?: string, 
/**
 * the seconds `run` gets before it counts as failed (300 when left out)
 */
timeout?: number, 
/**
 * a file that must exist, relative to the brief (`a|b`: either; `dir/`: three or more pictures in it)
 */
file?: string, 
/**
 * words that must be true of the work, judged by a fresh critic (`beiming_raea goal judge`), never by the agent that did it
 */
says?: string, };
