//! The asset tools for a scene, kit or shot goal (docs/goal.feature): `beiming_raea make blockout|refs|...` build to the goal's
//! frozen plan (`goal` on brief.ts, core/brief goal.rs), and `beiming_raea goal gates` gives the record and critic gates
//! beiming_raea/goal's packs read. The loop itself, every rule at its moments, is TypeScript: `beiming_raea goal check|tasks|seen|judge`
//! run sdk/goal/src/run.ts (engine/cli verbs.rs goal_ts).
//!
//!   beiming_raea goal gates [DIR] [--goal NAME] --json     (the record and critic gates of a scene, kit or shot goal)
//!   beiming_raea make blockout|refs|sheet refs|gen|pick-sheet|pick|prep|kit|framing|lenschart ...   (the steps, USAGE)

pub mod asked;
pub mod floor;
pub mod kit;
pub mod kitout;
pub mod sheet;
pub mod shots;
pub mod gates;

use std::path::{Path, PathBuf};

use beiming_raea_core_brief::goal::Goal;
use serde_json::Value;

pub const USAGE: &str = "beiming_raea make place FILE [--at S[,S...]] [--box WxH]   (the clearest places in a shot for a text box that size, in a 1080-wide frame)
       beiming_raea goal gates [DIR] [--goal NAME] --json   (a scene, kit or shot goal's record and critic gates, as beiming_raea/goal's packs read them)
       beiming_raea make blockout [DIR] [--no-review]   (a scene's blockout stop: review/plan/floor-plan.png, a grey-box blockout from the entrance and its review sheets, comparison.png beside reference 0)
       beiming_raea make refs [DIR] [--only ID,...] [--model M] [--dry]   (a kit: every object's reference from the style images, in the plan's style, then review/refs.png; --dry quotes it)
       beiming_raea make sheet refs [DIR]   (review/refs.png again: the style images, then every reference)
       beiming_raea make gen [DIR] [--only ID,...] [--tripo M] [--meshy M] [--dry]   (each reference to both generators, Tripo H3.1 and Meshy on fal: out/kit/gen/ID/)
       beiming_raea make pick-sheet [DIR] [--only ID,...]   (review/picks.png: reference | Tripo | Tripo clay | Meshy | Meshy clay, fitted to size)
       beiming_raea make pick ID tripo|meshy \"why\" [DIR]   (the pick and its reason, out/kit/picks.json)
       beiming_raea make prep [DIR] [--only ID,...]   (each pick fitted to its real size, a quarter-triangle _lod1 beside it, .glb.json sidecars)
       beiming_raea make kit [DIR] [--name KIT] [--to FOLDER]   (the kit as a component set: shared/components/KIT, lineup.tsx, cover.png, thumbs, kit.json)
       beiming_raea make framing [DIR] [--only NAME,...] [--out DIR]   (a shot list: each shot's first, middle and last frame on framing.png, stamped)
       beiming_raea make lenschart SHOT [DIR] [--out DIR]   (a shot's first frame at 18, 24, 35, 50, 85 and 135 mm on lens-SHOT.png)";

/// The brief.ts the job is read from: DIR's own, else the nearest above it inside its beiming_raea project.
pub fn brief_path(dir: &Path) -> Option<PathBuf> {
    let dir = dunce::canonicalize(dir).ok()?;
    let project = beiming_raea_core_facts::record::up(&dir, ".beiming_raea/project");
    for d in dir.ancestors() {
        let p = d.join("brief.ts");
        if p.is_file() {
            return Some(p);
        }
        if project.as_deref() == Some(d) {
            break;
        }
    }
    None
}

/// Whether a brief.ts has a goal at all, read from its words: cheap enough for a hook at every turn's end, so the
/// module is only evaluated when it can matter.
pub fn has_goal(brief: &Path) -> bool {
    std::fs::read_to_string(brief).is_ok_and(|t| t.contains("goal:") || t.contains("goal :"))
}

/// The goals of brief.ts, evaluated by `beiming_raea spec FILE --as brief` (the module runs; Rust checks it against core/brief).
pub fn read_goals(brief: &Path) -> Result<Vec<Goal>, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let out = std::process::Command::new(exe).arg("spec").arg(brief).args(["--as", "brief"]).env("BEIMING_RAEA_RECORD", "off").output().map_err(|e| e.to_string())?;
    let text = String::from_utf8_lossy(&out.stdout);
    let start = text.find('{').ok_or_else(|| format!("{} didn't read as a brief: {}", brief.display(), beiming_raea_app_judge::why_refused(&out)))?;
    let v: Value = serde_json::from_str(&text[start..]).map_err(|e| format!("{}: {e}", brief.display()))?;
    let b = v.get("brief").cloned().unwrap_or(v);
    match b.get("goal") {
        None | Some(Value::Null) => Ok(vec![]),
        Some(g) => {
            let gs: beiming_raea_core_brief::goal::Goals = serde_json::from_value(g.clone()).map_err(|e| format!("{}: goal: {e}", brief.display()))?;
            Ok(gs.all().into_iter().cloned().collect())
        }
    }
}

/// The scene, kit or shot goal the asset tools build to: the one named, else the only one of those kinds.
pub fn read_goal(brief: &Path) -> Result<Option<Goal>, String> {
    read_goal_named(brief, None)
}

pub fn read_goal_named(brief: &Path, name: Option<&str>) -> Result<Option<Goal>, String> {
    use beiming_raea_core_brief::goal::{name_of, Kind};
    let all = read_goals(brief)?;
    if let Some(n) = name {
        return all.into_iter().find(|g| name_of(g) == n).map(Some).ok_or_else(|| format!("{}: no goal is named {n}", brief.display()));
    }
    let mut built: Vec<Goal> = all.into_iter().filter(|g| matches!(g.kind, Kind::Scene | Kind::Kit | Kind::Shot)).collect();
    match built.len() {
        0 => Ok(None),
        1 => Ok(built.pop()),
        _ => Err(format!("{}: several scene, kit or shot goals ({}): name one with --goal", brief.display(), built.iter().map(name_of).collect::<Vec<_>>().join(", "))),
    }
}

/// The judge's rounds beside the brief (review/judge.log.jsonl, as `beiming_raea judge` keeps them), the newest round's
/// verdict (judge.json, or judge.BY.json for an agent critic), and when the log was last written.
fn judged(dir: &Path) -> (Vec<Value>, Option<Value>, Option<std::time::SystemTime>) {
    let log = dir.join("review").join("judge.log.jsonl");
    let rounds: Vec<Value> = std::fs::read_to_string(&log).unwrap_or_default().lines().filter_map(|l| serde_json::from_str(l).ok()).collect();
    let verdict = rounds.last().and_then(|r| {
        let d = gates::round_dir(dir, r)?;
        let file = r["by"].as_str().filter(|b| *b != "clef").map_or_else(|| "judge.json".to_string(), |b| format!("judge.{b}.json"));
        serde_json::from_str(&std::fs::read_to_string(d.join(file)).ok()?).ok()
    });
    let at = std::fs::metadata(&log).and_then(|m| m.modified()).ok();
    (rounds, verdict, at)
}

/// The record and critic gates of the job whose brief is at `brief`, with its plan already read.
pub fn gates_of(brief: &Path, make: &Goal) -> Value {
    let dir = brief.parent().unwrap_or(Path::new("."));
    let project = beiming_raea_core_facts::record::up(dir, ".beiming_raea/project");
    let record = project.as_deref().map(beiming_raea_core_facts::record::read).unwrap_or_default();
    let (rounds, verdict, judged_at) = judged(dir);
    let ledger = asked::Ledger::read();
    let job = gates::Job { make, dir, project: project.as_deref(), record: &record, rounds: &rounds, verdict: verdict.as_ref(), judged_at, ledger: &ledger, score_gates: beiming_raea_app_judge::kind_gates(make.kind.name()) };
    let mut s = gates::gates(&job);
    s["brief"] = Value::String(brief.display().to_string());
    s
}

/// The flags that take a value: what follows them isn't a positional argument.
const VALUED: [&str; 9] = ["--only", "--model", "--tripo", "--meshy", "--name", "--to", "--out", "--by", "--goal"];

fn flag<'a>(args: &'a [String], k: &str) -> Option<&'a str> {
    args.iter().position(|a| a == k).and_then(|i| args.get(i + 1)).map(String::as_str)
}

/// The positional arguments after the verb (words), flags and their values left out.
pub fn positional(args: &[String], skip: usize) -> Vec<String> {
    let mut out = Vec::new();
    let mut i = skip;
    while i < args.len() {
        if VALUED.contains(&args[i].as_str()) {
            i += 2;
            continue;
        }
        if !args[i].starts_with("--") {
            out.push(args[i].clone());
        }
        i += 1;
    }
    out
}

/// A flag's comma list (`--only a,b`), empty when it isn't given.
fn list(args: &[String], k: &str) -> Vec<String> {
    let Some(v) = flag(args, k) else { return vec![] };
    v.split(',').map(str::trim).filter(|s| !s.is_empty()).map(String::from).collect()
}

/// What `--only` names of a list (all of it when it names nothing), each item known by `name`.
pub(crate) fn only<'a, T>(all: &'a [T], only: &[String], name: impl Fn(&T) -> &str) -> Vec<&'a T> {
    all.iter().filter(|t| only.is_empty() || only.iter().any(|n| n.as_str() == name(t))).collect()
}

/// The job's brief and plan from a folder.
fn job(dir: &Path, name: Option<&str>) -> Result<(PathBuf, Goal), String> {
    let brief = brief_path(dir).ok_or_else(|| format!("no brief.ts at or above {} in its project", dir.display()))?;
    let goal = read_goal_named(&brief, name)?.ok_or_else(|| format!("{} has no scene, kit or shot goal (`goal: scene({{...}})`, kit() or shot() from beiming_raea/brief)", brief.display()))?;
    Ok((brief, goal))
}

/// The steps: each reads the plan from DIR's brief.ts and works beside it.
fn step(verb: &str, args: &[String]) -> Result<String, String> {
    let skip = if verb == "sheet" { 3 } else { 2 };
    let pos = positional(args, skip);
    let (words, dir_at) = match verb {
        "pick" => (3, 3),
        "lenschart" => (1, 1),
        _ => (0, 0),
    };
    if pos.len() < words {
        return Err(USAGE.into());
    }
    let dir = pos.get(dir_at).map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."));
    let (brief, m) = job(&dir, flag(args, "--goal"))?;
    let here = brief.parent().unwrap_or(Path::new(".")).to_path_buf();
    let only = list(args, "--only");
    let dry = args.iter().any(|a| a == "--dry");
    let out_or = |d: PathBuf| flag(args, "--out").map(PathBuf::from).unwrap_or(d);
    match verb {
        "blockout" => floor::draw_plan(&here, &m, !args.iter().any(|a| a == "--no-review")),
        "refs" => kit::refs(&here, &m, &only, flag(args, "--model"), dry),
        "sheet" => match args.get(2).map(String::as_str) {
            Some("refs") => kit::sheet_refs(&here, &m),
            Some("picks") => kitout::pick_sheet(&here, &m, &only),
            Some("framing") => shots::framing(&here, &m, &only, &out_or(here.join("review"))),
            _ => Err("beiming_raea make sheet refs|picks|framing [DIR]".into()),
        },
        "gen" => kit::generate(&here, &m, &only, flag(args, "--tripo").unwrap_or(kit::TRIPO), flag(args, "--meshy").unwrap_or(kit::MESHY), dry),
        "pick-sheet" => kitout::pick_sheet(&here, &m, &only),
        "pick" => kit::choose(&here, &m, &pos[0], &pos[1], &pos[2]),
        "prep" => kit::prep(&here, &m, &only),
        "kit" => kitout::land(&here, &m, flag(args, "--name"), flag(args, "--to")),
        "framing" => shots::framing(&here, &m, &only, &out_or(here.join("review"))),
        "lenschart" => shots::lenschart(&here, &m, &pos[0], &out_or(here.join("review"))),
        _ => Err(USAGE.into()),
    }
}

pub fn cli(args: &[String]) -> Result<String, String> {
    match args.get(1).map(String::as_str) {
        Some("gates") => {
            let dir = positional(args, 2).first().map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."));
            let (brief, make) = job(&dir, flag(args, "--goal"))?;
            Ok(serde_json::to_string_pretty(&gates_of(&brief, &make)).unwrap_or_default())
        }
        Some(v @ ("blockout" | "refs" | "sheet" | "gen" | "pick-sheet" | "pick" | "prep" | "kit" | "framing" | "lenschart")) => step(v, args),
        _ => Err(USAGE.into()),
    }
}

#[cfg(test)]
mod tests;
#[cfg(test)]
mod tests_steps;
