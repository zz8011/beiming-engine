//! What the judge learns from: verdicts kept beside each project, in review/faults.labels.jsonl, one row a verdict with
//! the finding's features as they were (so training never re-runs a scene). Two kinds:
//! - marked: a person or agent says a finding is real (`--real KEY`) or fine (`--fine KEY`, meant as it is);
//! - fixed: a finding the last run reported where a camera saw it is gone, both its parts are still there and no
//!   finding names the part now, so someone moved one: it was real. A finding no camera of a shot saw teaches nothing
//!   from its fix there, and one whose part is still found under another check (a gap that became a mount) wasn't
//!   fixed, only renamed. The last run's findings are kept in review/faults.last.json for that.
//!
//! `beiming_raea scene faults train` gathers every project's labels under a folder and fits the model (model.rs).

use std::path::{Path, PathBuf};

use serde_json::{Value, json};

/// What marks a project's folder.
const PROJECT_MARKS: [&str; 2] = ["brief.ts", "AGENTS.md"];

/// The project a composition belongs to: the nearest folder up holding brief.ts or AGENTS.md, else its own.
pub fn project_of(tsx: &Path) -> PathBuf {
    let start = tsx.parent().unwrap_or(Path::new("."));
    start.ancestors().find(|d| PROJECT_MARKS.iter().any(|m| d.join(m).is_file())).unwrap_or(start).to_path_buf()
}

fn now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// One verdict's row.
pub fn row(key: &str, label: bool, by: &str, shot: &str, x: &[f32], toks: &[String]) -> Value {
    let at = now();
    json!({"key": key, "label": label as u8, "by": by, "shot": shot, "x": x, "toks": toks, "at": at})
}

/// Rows appended to the project's labels.
pub fn append(project: &Path, rows: &[Value]) -> Result<(), String> {
    if rows.is_empty() {
        return Ok(());
    }
    use std::io::Write;
    let dir = project.join("review");
    std::fs::create_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    let p = dir.join("faults.labels.jsonl");
    let mut f = std::fs::OpenOptions::new().create(true).append(true).open(&p).map_err(|e| format!("{}: {e}", p.display()))?;
    for r in rows {
        writeln!(f, "{r}").map_err(|e| format!("{}: {e}", p.display()))?;
    }
    Ok(())
}

/// The last run's findings for `shot`: key, parts, features, words.
pub fn last(project: &Path, shot: &str) -> Vec<Value> {
    let p = project.join("review").join("faults.last.json");
    std::fs::read_to_string(p).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()).and_then(|v| v[shot].as_array().cloned()).unwrap_or_default()
}

/// This run's findings kept as the last for `shot` (other shots' left as they were).
pub fn keep_last(project: &Path, shot: &str, rows: Vec<Value>) -> Result<(), String> {
    let dir = project.join("review");
    std::fs::create_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    let p = dir.join("faults.last.json");
    let mut all = std::fs::read_to_string(&p).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()).filter(Value::is_object).unwrap_or(json!({}));
    all[shot] = Value::Array(rows);
    std::fs::write(&p, serde_json::to_string(&all).unwrap_or_default()).map_err(|e| format!("{}: {e}", p.display()))
}

/// The part a finding's key is about ("floats:mug|table" is the mug's).
fn part_of(key: &str) -> &str {
    key.split_once(':').and_then(|(_, r)| r.split('|').next()).unwrap_or("")
}

/// The last run's findings, seen on this shot, now gone though both their parts are still in the scene and nothing
/// else is found of the part: fixed, so real.
pub fn fixed(last: &[Value], now_keys: &[String], parts: &[String]) -> Vec<Value> {
    let here = |n: &Value| n.as_str().is_none_or(|n| n.is_empty() || parts.iter().any(|p| p == n));
    let busy = |p: &Value| p.as_str().is_some_and(|p| now_keys.iter().any(|k| part_of(k) == p));
    let seen = |r: &Value| r["x"].get(1).and_then(Value::as_f64).is_some_and(|s| s > 0.0);
    last.iter()
        .filter(|r| r["key"].as_str().is_some_and(|k| !now_keys.iter().any(|n| n == k)))
        .filter(|r| here(&r["part"]) && here(&r["into"]) && !busy(&r["part"]) && seen(r))
        .map(|r| {
            let x: Vec<f32> = serde_json::from_value(r["x"].clone()).unwrap_or_default();
            let toks: Vec<String> = r["toks"].as_array().into_iter().flatten().filter_map(|v| v.as_str().map(String::from)).collect();
            row(r["key"].as_str().unwrap_or(""), true, "fixed", r["shot"].as_str().unwrap_or(""), &x, &toks)
        })
        .collect()
}

/// Every labels file under `root` (node_modules, .git, target and out left out), at most `depth` folders down.
pub fn files(root: &Path, depth: usize) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let p = root.join("review").join("faults.labels.jsonl");
    if p.is_file() {
        out.push(p);
    }
    if depth == 0 {
        return out;
    }
    let Ok(rd) = std::fs::read_dir(root) else { return out };
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        if name.starts_with('.') || ["node_modules", "target", "out", "media", "assets", "review"].contains(&name.as_str()) {
            continue;
        }
        if e.file_type().is_ok_and(|t| t.is_dir()) {
            out.extend(files(&e.path(), depth - 1));
        }
    }
    out
}

/// A file's verdicts as examples, the newest verdict on each finding winning.
pub fn examples(file: &Path) -> Vec<(Vec<f32>, Vec<String>, f32)> {
    shots(file).into_iter().map(|(_, x, t, y)| (x, t, y)).collect()
}

/// The verdicts as `examples` reads them, each with the shot it was given on (for a fit held out a shot at a time).
pub fn shots(file: &Path) -> Vec<(String, Vec<f32>, Vec<String>, f32)> {
    // per shot and key the newest verdict, a person's over a vision model's (`by: "ask"`) whatever their order
    let mut by: std::collections::BTreeMap<String, (Vec<f32>, Vec<String>, f32, bool)> = Default::default();
    for line in std::fs::read_to_string(file).unwrap_or_default().lines() {
        let Ok(r) = serde_json::from_str::<Value>(line) else { continue };
        let x: Vec<f32> = serde_json::from_value(r["x"].clone()).unwrap_or_default();
        if x.len() != crate::features::NAMES.len() {
            continue;
        }
        let toks = r["toks"].as_array().into_iter().flatten().filter_map(|v| v.as_str().map(String::from)).collect();
        let key = format!("{}|{}", r["shot"].as_str().unwrap_or(""), r["key"].as_str().unwrap_or(""));
        let asked = r["by"] == "ask";
        if asked && by.get(&key).is_some_and(|e| !e.3) {
            continue;
        }
        by.insert(key, (x, toks, r["label"].as_f64().unwrap_or(0.0) as f32, asked));
    }
    by.into_iter().map(|(k, (x, t, y, _))| (k.split('|').next().unwrap_or("").to_string(), x, t, y)).collect()
}
