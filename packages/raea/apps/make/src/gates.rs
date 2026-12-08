//! A scene, kit or shot job's record and critic gates (docs/goal.feature MK38), from what's on disk and nothing the agent
//! says: the record of renders and checks, the parts seen closer than planned, the judge's rounds on the kind's rubric
//! and the make questions asked of its sheets. `beiming_raea goal gates --json` prints them, and beiming_raea/goal's record and critic
//! packs hold the job to them (sdk/goal/src/packs/job.ts); deliverables and notes are packs of their own. Pure over a
//! `Job` so it is tested on fixtures.

use std::{path::{Path, PathBuf}, time::SystemTime};

use beiming_raea_core_brief::goal::{self, Goal};
use beiming_raea_core_facts::{Level, record::Entry};
use serde_json::{Value, json};

/// Everything the gates read, gathered by `lib.rs` (or a test).
pub struct Job<'a> {
    pub make: &'a Goal,
    /// the brief's folder: deliverables, NOTES.md and review/ are relative to it
    pub dir: &'a Path,
    /// the project's folder (record paths are relative to it), when it is a beiming_raea project
    pub project: Option<&'a Path>,
    pub record: &'a [Entry],
    /// review/judge.log.jsonl's rounds, oldest first
    pub rounds: &'a [Value],
    /// the latest round's judge.json, when there is one
    pub verdict: Option<&'a Value>,
    /// when the judge last wrote its log
    pub judged_at: Option<SystemTime>,
    /// `beiming_raea ask`'s ledger, for the make questions' gate (asked.rs)
    pub ledger: &'a crate::asked::Ledger,
    /// `beiming_raea judge calibrate --kind KIND` agreed with the person's eye for this kind: its score gates too (MK6)
    pub score_gates: bool,
}

/// A round's folder: as the judge wrote it when absolute, else the folder of that name beside the log (review/), since
/// `beiming_raea judge DIR` keeps its log in DIR's parent and DIR was written relative to wherever it ran.
pub fn round_dir(dir: &Path, round: &Value) -> Option<PathBuf> {
    let d = Path::new(round["dir"].as_str()?);
    if d.is_absolute() {
        return Some(d.to_path_buf());
    }
    Some(dir.join("review").join(d.file_name()?))
}

/// The sheets the make questions are asked of: the newest round's (its framing sheet for a shot list, its colour and
/// clay sheets otherwise) and a kit's reference sheet.
pub fn sheets(job: &Job) -> Vec<(&'static str, PathBuf)> {
    let mut out = Vec::new();
    if let Some(r) = job.rounds.last().and_then(|r| round_dir(job.dir, r)) {
        if job.make.kind == goal::Kind::Shot {
            out.push(("framing", r.join("framing.png")));
        } else {
            out.push(("clay", r.join("clay.png")));
            out.push(("colour", r.join("colour.png")));
        }
    }
    if job.make.kind == goal::Kind::Kit {
        out.push(("refs", job.dir.join("review/refs.png")));
    }
    out.into_iter().filter(|(_, f)| f.is_file()).collect()
}

/// When a file last changed, and that as seconds since 1970 (a record entry's clock).
fn mtime(p: &Path) -> Option<SystemTime> {
    std::fs::metadata(p).ok()?.modified().ok()
}
fn mtime_secs(p: &Path) -> Option<u64> {
    Some(mtime(p)?.duration_since(SystemTime::UNIX_EPOCH).ok()?.as_secs())
}

fn is_picture(p: &Path) -> bool {
    matches!(p.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase).as_deref(), Some("png" | "jpg" | "jpeg" | "exr"))
}

/// One deliverable: a file, `a|b` (either), or `dir/` (three or more pictures in it). Returns the files that answer it.
fn answered(dir: &Path, want: &str) -> Result<Vec<PathBuf>, String> {
    if let Some(folder) = want.strip_suffix('/') {
        let pics: Vec<PathBuf> = std::fs::read_dir(dir.join(folder)).into_iter().flatten().flatten().map(|e| e.path()).filter(|p| is_picture(p)).collect();
        return if pics.len() >= 3 { Ok(pics) } else { Err(format!("{want} holds {} picture{}; three or more", pics.len(), if pics.len() == 1 { "" } else { "s" })) };
    }
    let found: Vec<PathBuf> = want.split('|').map(|w| dir.join(w)).filter(|p| p.is_file()).collect();
    if found.is_empty() { Err(want.replace('|', " or ")) } else { Ok(found) }
}

fn notes_text(dir: &Path) -> Option<String> {
    std::fs::read_to_string(dir.join("NOTES.md")).ok()
}

/// AnyKit's stall: three rounds in a row without beating the best mean before them. Not the judge's own `stall`
/// (the same defect twice: change the approach), which is advice to the agent, not a reason to let it stop.
pub fn stalled(rounds: &[Value]) -> bool {
    let means: Vec<f64> = rounds.iter().filter_map(|r| r["mean"].as_f64()).collect();
    means.len() >= 4 && {
        let (before, last) = means.split_at(means.len() - 3);
        last.iter().cloned().fold(f64::MIN, f64::max) <= before.iter().cloned().fold(f64::MIN, f64::max)
    }
}

fn gate(name: &str, of: Option<&str>, clear: bool, says: String) -> Value {
    let mut g = json!({"gate": name, "clear": clear, "says": says});
    if let Some(of) = of {
        g["of"] = json!(of);
    }
    g
}

/// Tier 1: each composition the plan names has a render or check newer than it that found no error.
fn checks(job: &Job) -> Vec<Value> {
    job.make
        .compositions
        .iter()
        .map(|c| {
            let file = job.dir.join(c);
            let rel = job.project.map(|p| beiming_raea_core_facts::record::rel(p, &file)).unwrap_or_else(|| c.clone());
            let Some(last) = job.record.iter().rev().find(|e| e.of == rel) else {
                return gate("checks", Some(c), false, format!("never rendered or checked: beiming_raea render {c} (or beiming_raea scene lint {c})"));
            };
            let changed = mtime_secs(&file);
            if changed.is_some_and(|t| t > last.at) {
                return gate("checks", Some(c), false, format!("changed since its last {} ({}): run it again", last.by, last.id));
            }
            let errors: Vec<&str> = last.findings.iter().filter(|f| f.level == Level::Error).map(|f| f.says.as_str()).collect();
            match errors.as_slice() {
                [] => gate("checks", Some(c), true, format!("clean at {} ({})", last.id, last.by)),
                [one] => gate("checks", Some(c), false, format!("{} found: {one}", last.id)),
                many => gate("checks", Some(c), false, format!("{} found {} errors, first: {}", last.id, many.len(), many[0])),
            }
        })
        .collect()
}

/// MK24: parts a composition's last render showed closer than planned, held until replanned or answered (beiming_raea-runtime-lod-plan)
fn lods(job: &Job, notes: &str) -> Vec<Value> {
    let plans = job.make.objects.iter().any(|o| o.lod.is_some());
    let last = |c: &String| job.record.iter().rev().find(|e| e.of == job.project.map(|p| beiming_raea_core_facts::record::rel(p, &job.dir.join(c))).unwrap_or_else(|| c.clone()));
    job.make.compositions.iter().filter_map(|c| last(c).and_then(|l| beiming_raea_runtime_lod_plan::gate(c, &l.id, &l.findings, notes, plans)).map(|(clear, says)| gate("lod", Some(c), clear, says))).collect()
}

/// Tier 3: a fresh critic has judged a round newer than the newest deliverable, and each blocking defect it named is
/// fixed (the round passed) or answered in NOTES.md by its name. Its score gates once the judge is calibrated.
fn critic(job: &Job, newest: Option<SystemTime>, notes: &str) -> Vec<Value> {
    let Some(last) = job.rounds.last() else {
        let kind = job.make.kind.name();
        let what = match job.make.kind {
            goal::Kind::Kit => "beiming_raea render shared/components/KIT/lineup.tsx --review review/r1",
            goal::Kind::Shot => "beiming_raea make framing --out review/r1",
            goal::Kind::Scene | goal::Kind::Cut | goal::Kind::Rules | goal::Kind::Playable => "beiming_raea render EDIT.tsx --review review/r1",
        };
        return vec![gate("critic", None, false, format!("no round yet: {what}, then beiming_raea judge review/r1 --kind {kind} --by claude --brief brief.ts"))];
    };
    let mut out = Vec::new();
    let fresh = match (job.judged_at, newest) {
        (Some(j), Some(n)) => j >= n,
        (Some(_), None) => true,
        _ => false,
    };
    out.push(gate("critic", None, fresh, if fresh { format!("round {} judged after the newest deliverable", job.rounds.len()) } else { "the newest deliverable came after the last round: review and judge it again".into() }));
    // the kind's own rubric (MK5): a round judged on another's doesn't count
    let kind = job.make.kind.name();
    if last["kind"].as_str() != Some(kind) {
        let dir = last["dir"].as_str().unwrap_or("review/rN");
        out.push(gate("rubric", None, false, format!("the last round wasn't judged on the {kind} rubric: beiming_raea judge {dir} --kind {kind} --by claude")));
    }
    let blocking: Vec<&str> = beiming_raea_app_judge::rubric::blocking(last["defects"].as_array().map(Vec::as_slice).unwrap_or_default());
    let open: Vec<&str> = if last["pass"] == true { Vec::new() } else { blocking.into_iter().filter(|d| !notes.contains(d)).collect() };
    out.push(gate("defects", None, open.is_empty(), if open.is_empty() { "no blocking defect left unanswered".into() } else { format!("blocking, neither fixed nor answered in NOTES.md: {}", open.join(", ")) }));
    // the score gates once the judge is calibrated for this kind; before that, fixed-or-answered is enough (MK6)
    if job.score_gates {
        let p = beiming_raea_app_judge::progress(job.rounds);
        let done = p["done"] == true;
        out.push(gate("score", None, done, format!("the calibrated judge: {} passes in a row, two needed", p["passesInARow"])));
    }
    out
}

/// The job's gates: each, whether all are clear, and why it's delivered short (out of rounds, or stalled) when it is.
pub fn gates(job: &Job) -> Value {
    // the newest deliverable: a round judged before it is stale (the deliverables pack says what's missing)
    let newest = goal::deliverables(job.make).iter().filter_map(|w| answered(job.dir, w).ok()).flatten().filter_map(|f| mtime(&f)).max();
    let notes = notes_text(job.dir).unwrap_or_default();
    let mut gates = checks(job);
    gates.extend(lods(job, &notes));
    gates.extend(critic(job, newest, &notes));
    let (asks, said) = crate::asked::gates(&sheets(job), job.ledger, &notes);
    gates.extend(asks);
    let cap = job.make.rounds.unwrap_or(goal::ROUNDS) as usize;
    let clear = gates.iter().all(|g| g["clear"] == true);
    let mut short = Vec::new();
    if job.rounds.len() >= cap && !clear {
        short.push(format!("capped: {} critic rounds, the most this job gets; delivered with what's still open", job.rounds.len()));
    }
    if stalled(job.rounds) && !clear {
        short.push("stalled: three rounds without beating the best before them; delivered with what's still open".to_string());
    }
    let advice = beiming_raea_app_judge::progress(job.rounds);
    json!({
        "kind": job.make.kind,
        "clear": clear,
        "short": short,
        "gates": gates,
        "judge": {"rounds": job.rounds.len(), "cap": cap, "passesInARow": advice["passesInARow"], "changeApproach": advice["stall"], "again": advice["again"]},
        "advice": said,
    })
}
