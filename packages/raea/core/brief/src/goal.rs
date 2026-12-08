//! A goal (docs/goal.feature): one step of the work, on a project's brief.ts as `goal:` (one, or several in order: a
//! workflow), written with `cut()`, `shot()`, `kit()`, `scene()`, `playable()` or `rules()` from "beiming_raea/brief" before
//! anything is built, and read here. Each kind turns its packs on: a scene (a dressed, lit place), a kit (props that
//! belong together), a shot (stills or camera moves of a built scene), a cut (ads from footage to a client's brief), a
//! playable (a game exported as a playable ad, playable.rs), and rules (any other work: only its own rules). Any goal can carry `rules` and an `aim`. Every object carries its real
//! size and whether it came from the reference or was invented; every dial its value, where the value came from, and
//! what it meant here. `beiming_raea goal check` (sdk/goal) holds each goal to it.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(rename = "GoalKind")]
pub enum Kind {
    /// a dressed, lit place from references or a brief
    Scene,
    /// a set of props in one style, at real size, to drop into any scene
    Kit,
    /// stills or camera moves of a built scene, from words
    Shot,
    /// ads cut from footage to a client's brief: its deliverables, phrases, claims and CTA as rules (cut.rs, MK25)
    Cut,
    /// any other work, held only to its rules: commands that must pass, files that must exist, words a critic judges
    Rules,
    /// a game exported as a playable ad by `beiming_raea playable`: each network's page, the preview, both orientations unless
    /// the brief says one (playable.rs, docs/playables.feature PA19)
    Playable,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(optional_fields)]
pub struct Goal {
    pub kind: Kind,
    /// how the plan, the report and other goals' `after` name it ([a-z0-9_]); the kind when left out
    pub name: Option<String>,
    /// the workflow step it serves, by the workflow's name for it (`edit`, `deliver`)
    pub step: Option<String>,
    /// the goals that must be done before this one starts, by name
    #[serde(default)]
    #[ts(as = "Option<Vec<String>>", optional)]
    pub after: Vec<String>,
    /// what the goal is, in the person's words
    pub aim: Option<String>,
    /// what must hold before the agent may stop, beside the kind's packs: each checked in code or by a fresh critic
    #[serde(default)]
    #[ts(as = "Option<Vec<crate::rules::Rule>>", optional)]
    pub rules: Vec<crate::rules::Rule>,
    /// the pictures the job answers to (paths beside the brief): what is in it and where for a scene, the style for a kit
    #[serde(default)]
    #[ts(as = "Option<Vec<String>>", optional)]
    pub references: Vec<String>,
    /// one paragraph every reference prompt carries: era, palette, materials, wear, and one fictional maker
    pub style: Option<String>,
    /// by name, from the kind's set (DIALS); one left out is read from the references
    #[serde(default)]
    #[ts(as = "Option<BTreeMap<String, Dial>>", optional)]
    pub dials: BTreeMap<String, Dial>,
    #[serde(default)]
    #[ts(as = "Option<Vec<Object>>", optional)]
    pub objects: Vec<Object>,
    #[serde(default)]
    #[ts(as = "Option<Vec<Shot>>", optional)]
    pub shots: Vec<Shot>,
    /// the compositions the job's checks hold (relative to the brief): each needs a clean render or check newer than it
    #[serde(default)]
    #[ts(as = "Option<Vec<String>>", optional)]
    pub compositions: Vec<String>,
    /// what must exist when it's done, relative to the brief; replaces the kind's own list (`deliverables`)
    #[serde(default)]
    #[ts(as = "Option<Vec<String>>", optional)]
    pub deliverables: Vec<String>,
    /// the most critic rounds the job gets; at the cap it is delivered with what's still missing (8 by default)
    pub rounds: Option<u32>,
    /// a cut job's contract: the brief as rules (cut.rs)
    pub cut: Option<crate::cut::Cut>,
    /// a playable job's game, networks and orientation (playable.rs)
    pub playable: Option<crate::playable::Playable>,
    /// what the job shows but never delivers, relative to the brief (pictures, render tests, examples): each a file or a
    /// `dir/` (review/ and previews/ when left out). Deliverables are what it hands over; previews are how it got there
    #[serde(default)]
    #[ts(as = "Option<Vec<String>>", optional)]
    pub previews: Vec<String>,
    /// beiming_raea's packs switched by name over the kind's defaults (`{ surprise: true, place: false }`): which of
    /// beiming_raea/goal's rules hold this goal (docs/goal.feature)
    #[serde(default)]
    #[ts(as = "Option<BTreeMap<String, bool>>", optional)]
    pub packs: BTreeMap<String, bool>,
    /// the project's own checks (beiming_raea/check `check()`, imported into brief.ts), run by `beiming_raea goal check`; as data, only
    /// their declarations (id, text, over, at) reach Rust
    #[serde(default)]
    #[ts(type = "Array<unknown>", optional)]
    pub checks: Vec<serde_json::Value>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(rename = "GoalSource")]
pub enum Source {
    /// set by the person who asked: an instruction, even when the reference says otherwise
    Customer,
    /// read from the references, because nobody set it
    Reference,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(untagged)]
#[ts(rename = "GoalDialValue")]
pub enum DialValue {
    Number(f64),
    Text(String),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(untagged)]
#[ts(rename = "GoalDial")]
pub enum Dial {
    /// `wear: 0.4`: the value alone, set by the person
    Bare(DialValue),
    /// `wear: { value: 0.4, source: "reference", means: "scuffed bakelite, worn paint on the edges" }`
    Full {
        value: DialValue,
        #[ts(optional)]
        source: Option<Source>,
        /// what the value meant for this job, in one line
        #[ts(optional)]
        means: Option<String>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(rename = "GoalRoute")]
pub enum Route {
    /// defined by numbers: Manifold solids, beiming_raea/room
    Solid,
    /// defined by a rule: fields, growth, instances
    Rule,
    /// defined by its looks: generated (beiming_raea gen)
    Gen,
    /// an exact asset that already exists
    Library,
    /// far background: a picture on a plane
    Picture,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(rename = "GoalOrigin")]
pub enum Origin {
    /// seen in a reference
    Reference,
    /// added to complete the place or the set, in the same world
    Invented,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(optional_fields)]
#[ts(rename = "GoalPick")]
pub struct Pick {
    /// "tripo-h31", "meshy", ...
    pub generator: String,
    /// one line: why this one ("sharper dial numerals; Tripo fused the handset to the cradle")
    pub why: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(optional_fields)]
#[ts(rename = "GoalObject")]
pub struct Object {
    /// snake_case, unique in the job
    pub id: String,
    pub label: String,
    /// real height in metres
    pub h: Option<f64>,
    /// [width, depth, height] in metres, for boxy things (generators invent depth)
    pub dims: Option<[f64; 3]>,
    /// largest extent in metres, for things that lie flat (tools, papers)
    pub max: Option<f64>,
    pub route: Option<Route>,
    /// one object, its condition and its materials; never a real brand
    pub prompt: Option<String>,
    pub source: Option<Origin>,
    /// where it is in reference 0: [x0, y0, x1, y1] in 0..1
    pub crop: Option<[f64; 4]>,
    /// where it stands in a scene: metres, the floor's front-left corner at the origin, rot 0 = facing the entrance
    pub at: Option<[f64; 3]>,
    pub rot: Option<f64>,
    pub hero: Option<bool>,
    /// how large it is planned to be seen, which is how much of it gets built: 0 the hero (half the frame or more),
    /// 1 featured (under 50%), 2 dressing (under 20%), 3 background (under 8%: a grey box reads), 4 far (under 2%: a
    /// silhouette). A render that shows it finer than this says so (`lod-closer`; `beiming_raea scene lod` lists every part)
    pub lod: Option<u8>,
    pub pick: Option<Pick>,
    /// what was fixed by script ("glass made transmissive, label kept opaque")
    #[serde(default)]
    #[ts(as = "Option<Vec<String>>", optional)]
    pub fixes: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(optional_fields)]
#[ts(rename = "GoalShot")]
pub struct Shot {
    /// [a-z0-9_]: the file it lands as (out/shots/<name>.png or .mp4)
    pub name: String,
    /// in a crew's words: "slow push along the counter, rack focus to the register"
    pub description: Option<String>,
    /// static, dolly, truck, pedestal, crane, pan, tilt, orbit, dollyZoom, path
    #[serde(rename = "move")]
    #[ts(rename = "move")]
    pub move_: Option<String>,
    pub seconds: Option<f64>,
    pub lens: Option<f64>,
    /// none, subtle, walk
    pub handheld: Option<String>,
    /// a still rather than a move
    pub still: Option<bool>,
    /// the composition that renders it (relative to the brief): `beiming_raea make shots` draws its framing sheet and lens chart
    pub composition: Option<String>,
    /// its frame rate, for the frames `seconds` spans (30 when left out)
    pub fps: Option<f64>,
}

impl Kind {
    /// as brief.ts writes it, and as beiming_raea judge's rubrics are named
    pub fn name(self) -> &'static str {
        // in the enum's order
        ["scene", "kit", "shot", "cut", "rules", "playable"][self as usize]
    }
}

/// Each kind's dials: what may be set, and what an unset one is read from the references as.
pub fn dials(kind: Kind) -> &'static [&'static str] {
    match kind {
        Kind::Scene => &["density", "tidiness", "wear", "wetness", "time_of_day", "weather", "atmosphere", "power", "warmth", "look"],
        Kind::Kit => &["count", "variety", "detail", "wear", "wetness", "warmth", "look"],
        Kind::Shot => &["res", "seconds", "lens", "handheld", "look"],
        Kind::Cut => &["look"],
        Kind::Rules => &[],
        Kind::Playable => &["look"],
    }
}

/// The round cap when the plan names none: AnyKit's and beiming_raea judge's 8.
pub const ROUNDS: u32 = 8;

/// What must exist when the goal is done, relative to the brief's folder: its own list, else its kind's; and each of
/// its `file` rules.
pub fn deliverables(m: &Goal) -> Vec<String> {
    let mut out = if m.deliverables.is_empty() { by_kind(m) } else { m.deliverables.clone() };
    for f in m.rules.iter().filter_map(|r| r.file.clone()) {
        if !out.contains(&f) {
            out.push(f);
        }
    }
    out
}

fn by_kind(m: &Goal) -> Vec<String> {
    match m.kind {
        // the stills are counted (three or more), not named: apps/make checks the folder
        Kind::Scene => vec!["out/stills/".into()],
        Kind::Kit => {
            let mut v: Vec<String> = m
                .objects
                .iter()
                .flat_map(|o| [format!("out/kit/{0}/{0}.glb", o.id), format!("out/kit/{0}/{0}_lod1.glb", o.id), format!("out/kit/thumbs/{}.png", o.id)])
                .collect();
            // the reference sheet every reference was checked on before any 3D (MK10)
            v.extend(["out/kit/lineup.png".into(), "out/kit/kit.json".into(), "review/refs.png".into()]);
            v
        }
        // a shot is a still or a move, so either file answers; apps/make reads `a|b`
        Kind::Shot => m.shots.iter().map(|s| format!("out/shots/{0}.png|out/shots/{0}.mp4", s.name)).collect(),
        Kind::Cut => m.cut.as_ref().map(crate::cut::deliverables).unwrap_or_default(),
        // only its `file` rules, added above
        Kind::Rules => vec![],
        Kind::Playable => m.playable.as_ref().map(crate::playable::deliverables).unwrap_or_default(),
    }
}

/// What the job shows but doesn't deliver: the plan's own list, else review/ and previews/.
pub fn previews(m: &Goal) -> Vec<String> {
    if m.previews.is_empty() { vec!["review/".into(), "previews/".into()] } else { m.previews.clone() }
}

/// A name a file lands as: [a-z0-9_], not empty.
pub fn is_name(s: &str) -> bool {
    !s.is_empty() && s.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
}

/// What the plan still lacks before it can be built against, each with what to do. Empty when it's ready.
pub fn doctor(m: &Goal) -> Vec<String> {
    let mut out = Vec::new();
    let allowed = dials(m.kind);
    for name in m.dials.keys().filter(|k| !allowed.contains(&k.as_str())) {
        out.push(format!("dial `{name}` isn't one of a {:?}'s ({}): drop it or say it in `style`", m.kind, allowed.join(", ")));
    }
    match m.kind {
        Kind::Shot if m.shots.is_empty() => out.push("no shots: list each with a name and a description".into()),
        Kind::Scene | Kind::Kit if m.objects.is_empty() => out.push("no objects: list every object with its real size and route".into()),
        _ => {}
    }
    match (&m.cut, m.kind) {
        (Some(c), Kind::Cut) => out.extend(crate::cut::doctor(c)),
        (None, Kind::Cut) => out.push("no `cut`: the brief as rules (count, cuts, say, never, cta, open), each quoting it".into()),
        (Some(_), k) => out.push(format!("`cut` is for a cut job, not a {k:?}: drop it, or make this `cut({{...}})`")),
        _ => {}
    }
    match (&m.playable, m.kind) {
        (Some(p), Kind::Playable) => out.extend(crate::playable::doctor(p)),
        (None, Kind::Playable) => out.push("no `playable`: the game's TSX (`game`), and its networks and orientation when the brief names them".into()),
        (Some(_), k) => out.push(format!("`playable` is for a playable job, not a {k:?}: drop it, or make this `playable({{...}})`")),
        _ => {}
    }
    out.extend(crate::rules::doctor(&m.rules));
    if m.kind == Kind::Rules {
        if m.aim.as_deref().is_none_or(|a| a.trim().is_empty()) {
            out.push("no `aim`: the goal in the person's own words".into());
        }
        if m.rules.is_empty() {
            out.push("no `rules`: what must hold before you stop, each a `run` command, a `file` or words a critic judges (`says`)".into());
        }
    }
    if let Some(n) = m.name.as_deref().filter(|n| !is_name(n)) {
        out.push(format!("name `{n}`: names are [a-z0-9_]"));
    }
    if m.kind == Kind::Kit && m.style.is_none() {
        out.push("no `style`: one paragraph (era, palette, materials, wear, one fictional maker) every reference carries".into());
    }
    let mut seen = std::collections::BTreeSet::new();
    for o in &m.objects {
        if !seen.insert(o.id.as_str()) {
            out.push(format!("object `{}` is listed twice", o.id));
        }
        if o.h.is_none() && o.dims.is_none() && o.max.is_none() {
            out.push(format!("object `{}` has no size: give `h` (metres), `dims` for boxy things or `max` for flat ones", o.id));
        }
        if o.lod.is_some_and(|l| l > 4) {
            out.push(format!("object `{}` has lod {}: 0 (the hero, half the frame or more) to 4 (far, under 2% of it)", o.id, o.lod.unwrap_or(0)));
        }
        if o.route.is_none() && m.kind == Kind::Scene {
            out.push(format!("object `{}` has no route: solid, rule, gen, library or picture", o.id));
        }
        if matches!(o.route, Some(Route::Gen)) || m.kind == Kind::Kit {
            if o.prompt.is_none() {
                out.push(format!("object `{}` is generated but has no prompt: one object, its condition and materials", o.id));
            }
        }
    }
    let mut names = std::collections::BTreeSet::new();
    for s in &m.shots {
        if !names.insert(s.name.as_str()) {
            out.push(format!("shot `{}` is listed twice", s.name));
        }
        if !is_name(&s.name) {
            out.push(format!("shot `{}`: names are [a-z0-9_], the file it lands as", s.name));
        }
        if s.composition.is_none() {
            out.push(format!("shot `{}` has no composition: the .tsx that renders it, for its framing sheet and lens chart", s.name));
        }
    }
    out
}


/// A brief's `goal`: one goal, or several in order (a workflow inline). `after` orders them past the list's order.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(untagged)]
pub enum Goals {
    One(Box<Goal>),
    Many(Vec<Goal>),
}

impl Goals {
    /// every goal, in the order written
    pub fn all(&self) -> Vec<&Goal> {
        match self {
            Goals::One(g) => vec![g.as_ref()],
            Goals::Many(v) => v.iter().collect(),
        }
    }
}

/// A goal's name: its own, else its kind's.
pub fn name_of(g: &Goal) -> String {
    g.name.clone().unwrap_or_else(|| g.kind.name().to_string())
}

/// What the goals still lack together: names given twice, an `after` naming no goal.
pub fn doctor_all(gs: &Goals) -> Vec<String> {
    let all = gs.all();
    let mut out = Vec::new();
    let names: Vec<String> = all.iter().map(|g| name_of(g)).collect();
    let mut seen = std::collections::BTreeSet::new();
    for n in &names {
        if !seen.insert(n.as_str()) && all.len() > 1 {
            out.push(format!("two goals are named `{n}`: give each its own `name`"));
        }
    }
    for g in &all {
        for a in g.after.iter().filter(|a| !names.contains(a)) {
            out.push(format!("goal `{}` comes after `{a}`, which no goal is named", name_of(g)));
        }
        let n = name_of(g);
        out.extend(doctor(g).into_iter().map(|d| if all.len() > 1 { format!("{n}: {d}") } else { d }));
    }
    out
}
