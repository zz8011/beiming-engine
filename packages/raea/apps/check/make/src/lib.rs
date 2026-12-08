//! beiming_raea-app-check-make: the Stop hook's moment of the loop (docs/goal.feature MK36): an agent working in a project with a
//! brief.ts can't end its turn until `beiming_raea goal check --at done` passes: every goal the brief holds (or, with none, the
//! floor) and every beiming_raea file reached from the brief (`registered`). Run by `beiming_raea goal check`, a child process, so this
//! crate carries none of the rules. A session blocked three times with the same open items goes through: it's going in
//! circles, and the person is better told than the agent looped.

use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::{Path, PathBuf};

use serde_json::Value;

/// How many times the same open items may block one session before the stop goes through.
pub const SAME_BLOCKS: u32 = 3;

/// The project's brief.ts, at or above `cwd` inside its beiming_raea project: every brief is held, none is an outlier.
pub fn brief_with_job(cwd: &Path) -> Option<PathBuf> {
    let project = beiming_raea_core_facts::record::up(cwd, ".beiming_raea/project");
    for d in dunce::canonicalize(cwd).ok()?.ancestors() {
        let p = d.join("brief.ts");
        if p.is_file() {
            return Some(p);
        }
        if project.as_deref() == Some(d) {
            return None;
        }
    }
    None
}

fn hash(parts: &[&str]) -> u64 {
    let mut h = DefaultHasher::new();
    parts.hash(&mut h);
    h.finish()
}

/// Counts this session's blocks on the same open items in `guard` ("<items hash> <count>"); true while it may block.
pub fn may_block(guard: &Path, items: &str) -> bool {
    let key = hash(&[items]).to_string();
    let count = std::fs::read_to_string(guard).ok().and_then(|t| {
        let (k, n) = t.trim().split_once(' ')?;
        (k == key).then(|| n.parse::<u32>().ok()).flatten()
    });
    let next = count.unwrap_or(0) + 1;
    let _ = std::fs::create_dir_all(guard.parent().unwrap_or(Path::new(".")));
    let _ = std::fs::write(guard, format!("{key} {next}"));
    next <= SAME_BLOCKS
}

/// What the agent is told when its turn may not end, or None to let it end: no job here, the job passes, the runner
/// didn't run (never block on beiming_raea's own failure), or the same items have blocked it three times already.
pub fn stop(v: &Value) -> Option<String> {
    let cwd = PathBuf::from(v["cwd"].as_str()?);
    let brief = brief_with_job(&cwd)?;
    let exe = std::env::current_exe().ok()?;
    let out = std::process::Command::new(exe).args(["check", "--at", "done", "--json"]).current_dir(brief.parent()?).env("BEIMING_RAEA_RECORD", "off").output().ok()?;
    let r: Value = serde_json::from_slice(&out.stdout).ok()?;
    let home = beiming_raea_io_home::user_home()?;
    let session = v["session_id"].as_str().unwrap_or("");
    let guard = home.join(".beiming_raea/hooks/goal").join(format!("{:x}", hash(&[session, &brief.display().to_string()])));
    if r["passed"] == true {
        let _ = std::fs::remove_file(&guard);
        return None;
    }
    let items = open_items(&r);
    if !may_block(&guard, &items) {
        return None;
    }
    let goals: Vec<String> = r["goals"].as_array().into_iter().flatten().filter(|g| g["passed"] != true).filter_map(|g| g["name"].as_str().map(String::from)).collect();
    let open = if goals.is_empty() { String::new() } else { format!("goal {}, ", goals.join(", ")) };
    Some(format!("Not done ({open}{}): {items}. Fix each in its composition and render it again (its check runs at the render's end): `beiming_raea check --at done` lists them with their fixes, and review/goal.json holds them all.", brief.display()))
}

/// The open items, one line each: each error-level finding (its check and file), then each check that broke.
pub fn open_items(r: &Value) -> String {
    let mut items: Vec<String> = r["findings"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|x| x["level"] == "error")
        .map(|x| format!("{}{}: {}", x["check"].as_str().unwrap_or(""), x["file"].as_str().map(|f| format!(" {f}")).unwrap_or_default(), x["says"].as_str().unwrap_or("")))
        .collect();
    for b in r["broke"].as_array().into_iter().flatten() {
        items.push(format!("{} broke: {}", b["check"].as_str().unwrap_or(""), b["says"].as_str().unwrap_or("")));
    }
    items.join("; ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("beiming_raea-goal-gate-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("compositions")).unwrap();
        d
    }

    #[test]
    fn every_brief_is_held_with_or_without_a_goal() {
        let d = tmp("job");
        assert_eq!(brief_with_job(&d.join("compositions")), None, "no brief, nothing held");
        std::fs::write(d.join("brief.ts"), "export default brief({ title: \"x\" })").unwrap();
        assert_eq!(brief_with_job(&d.join("compositions")).map(|p| p.file_name().unwrap().to_owned()), Some("brief.ts".into()), "a brief without a goal is held to the floor and registered");
    }

    #[test]
    fn the_same_open_items_block_three_times_then_go_through() {
        let g = tmp("guard").join("g");
        assert!(may_block(&g, "a") && may_block(&g, "a") && may_block(&g, "a"));
        assert!(!may_block(&g, "a"), "a fourth stop on the same items goes through");
        assert!(may_block(&g, "a; b"), "new items start the count again");
    }

    #[test]
    fn open_items_list_each_error_then_each_broken_check() {
        let r = json!({"findings": [
            {"check": "deliverables", "level": "error", "file": null, "says": "missing: out/kit/lineup.png"},
            {"check": "cta", "level": "error", "file": "out/cuts/a_9x16.mp4", "says": "no CTA in its last 8 s"},
            {"check": "place", "level": "warn", "file": "out/cuts/a_9x16.mp4", "says": "a warning holds nothing"}],
            "broke": [{"check": "mine", "says": "x is undefined"}]});
        assert_eq!(open_items(&r), "deliverables: missing: out/kit/lineup.png; cta out/cuts/a_9x16.mp4: no CTA in its last 8 s; mine broke: x is undefined");
    }
}
