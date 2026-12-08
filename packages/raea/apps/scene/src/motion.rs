//! `beiming_raea scene faults --clip CLIP.json|FOLDER [--clip ...]`: a character's motion held to what a body does, frame by frame
//! (beiming_raea-sys-motionfaults): knees that buckle while the foot stands, feet that skate, joints past their range, fingers
//! twisted or bent back, jolts, and fingers through what the hand holds. A clip is the skeleton's `joints` (and its
//! `surface`, for the palm), `fps`, and `frames` of `{ root, turns }` (with `thing` for what the hand holds).
//!
//! It learns: `--fine KEY` and `--real KEY` on a clip's finding (each line ends with its key: check and joint role)
//! move that key's line for every run after (beiming_raea-sys-motionfaults' verdicts, kept beside the scene judge's model).

use beiming_raea_sys_motionfaults::critic;
use serde_json::{Value, json};

pub fn cli(args: &[String]) -> Result<String, String> {
    // each --clip a clip's JSON, or a folder of them
    let mut files: Vec<String> = Vec::new();
    for given in args.windows(2).filter(|w| w[0] == "--clip").map(|w| &w[1]) {
        match std::fs::read_dir(given) {
            Ok(dir) => {
                let mut v: Vec<String> = dir.flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x == "json")).map(|p| p.to_string_lossy().into()).collect();
                v.sort();
                files.extend(v);
            }
            Err(_) => files.push(given.clone()),
        }
    }
    if let Some(n) = args.windows(2).find(|w| w[0] == "--seed").map(|w| &w[1]) {
        let n = n.parse::<usize>().map_err(|_| "--seed takes how many faults of each kind to plant in each clip")?;
        return seed(&files, n);
    }
    let as_json = args.iter().any(|a| a == "--json");
    let (mut text, mut out, mut faults) = (String::new(), Vec::new(), 0);
    let store = verdicts_path();
    let mut verdicts = beiming_raea_sys_motionfaults::verdicts::Verdicts::load(&store);
    let (cpath, epath) = critic::paths(&store);
    let judge = critic::Critic::load(&cpath);
    let mut examples = Vec::new();
    let (mut given, mut held) = (0usize, 0usize);
    for file in &files {
        let v: Value = serde_json::from_str(&std::fs::read_to_string(file).map_err(|e| format!("{file}: {e}"))?).map_err(|e| format!("{file}: {e}"))?;
        let clip = beiming_raea_sys_motionfaults::clip_of(&v).map_err(|e| format!("{file}: {e}"))?;
        let mut found = beiming_raea_sys_motionfaults::check(&clip);
        // verdicts given now, on this clip's findings by key, then every verdict's lines applied
        for (flag, real) in [("--real", true), ("--fine", false)] {
            for k in args.windows(2).filter(|w| w[0] == flag).map(|w| &w[1]) {
                let hit: Vec<_> = found.iter().filter(|f| beiming_raea_sys_motionfaults::verdicts::key(f) == *k).collect();
                if hit.is_empty() {
                    return Err(format!("{file}: no finding has the key {k} (each line ends with its key)"));
                }
                let (from, upto) = sizes(args, real);
                for f in hit {
                    if f.value < from || f.value > upto {
                        continue;
                    }
                    verdicts.give(f, real);
                    examples.push(critic::row(f, real, by(args)));
                    given += 1;
                }
            }
        }
        let before = found.len();
        found.retain(|f| stands(f, &verdicts, &judge));
        held += before - found.len();
        faults += found.len();
        let name = std::path::Path::new(file).file_stem().map_or(file.to_string(), |s| s.to_string_lossy().into());
        text += &format!("{name}: {} frames, {} fault{}\n", clip.poses.len(), found.len(), if found.len() == 1 { "" } else { "s" });
        for f in &found {
            text += &format!("  {:<8} {}  key: {}\n", f.check, f.says, beiming_raea_sys_motionfaults::verdicts::key(f));
        }
        out.push(json!({"clip": file, "frames": clip.poses.len(), "faults": found.iter().map(|f| f.to_json()).collect::<Vec<_>>()}));
    }
    if out.is_empty() {
        return Err("--clip takes a clip's JSON (joints, fps, frames of root and turns)".into());
    }
    if given > 0 {
        if let Some(dir) = store.parent() {
            std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        }
        std::fs::write(&store, serde_json::to_string_pretty(&verdicts.to_json()).unwrap()).map_err(|e| format!("{}: {e}", store.display()))?;
        critic::append(&epath, &examples)?;
        text += &format!("{given} verdict{} kept in {}\n", if given == 1 { "" } else { "s" }, store.display());
    }
    if held > 0 {
        text += &format!("{held} finding{} held back by earlier verdicts (fine at that size)\n", if held == 1 { " is" } else { "s are" });
    }
    if as_json {
        return Ok(serde_json::to_string_pretty(&json!({"clips": out, "faults": faults, "held": held})).unwrap());
    }
    if faults > 0 {
        eprint!("{text}");
        return Err(format!("{faults} motion fault{} in {} clip{}", if faults == 1 { "" } else { "s" }, out.len(), if out.len() == 1 { "" } else { "s" }));
    }
    Ok(text)
}

/// Faults of each kind planted in every clip (beiming_raea-sys-motionfaults' plant), and how many `check` finds: one that is
/// new against the clip's own faults, of its kind, on its joint (any joint for a grip), over its frame.
fn seed(files: &[String], n: usize) -> Result<String, String> {
    use beiming_raea_sys_motionfaults::plant::{KINDS, Rng, plant};
    use std::collections::BTreeMap;
    let mut tally: BTreeMap<&str, (usize, usize, Vec<f32>, Vec<f32>)> = BTreeMap::new();
    let mut text = String::new();
    for (k, file) in files.iter().enumerate() {
        let v: Value = serde_json::from_str(&std::fs::read_to_string(file).map_err(|e| format!("{file}: {e}"))?).map_err(|e| format!("{file}: {e}"))?;
        let clip = beiming_raea_sys_motionfaults::clip_of(&v).map_err(|e| format!("{file}: {e}"))?;
        let own = beiming_raea_sys_motionfaults::check(&clip);
        let mut rng = Rng(0x9e37_79b9_7f4a_7c15 ^ (k as u64 + 1) * 0x1000_0001);
        for kind in KINDS {
            for _ in 0..n {
                let Some((moved, p)) = plant(&clip, kind, &mut rng) else { continue };
                let near = |f: &beiming_raea_sys_motionfaults::Fault| f.check == p.check && (p.check == "through" || p.check == "skate" || f.joint == p.joint) && f.from <= p.frame + 2 && p.frame <= f.to + 2;
                let found = beiming_raea_sys_motionfaults::check(&moved);
                let caught = found.iter().any(|f| near(f) && !own.iter().any(|o| o.check == f.check && o.joint == f.joint && o.from <= f.to && f.from <= o.to));
                let t = tally.entry(p.check).or_default();
                t.0 += 1;
                if caught {
                    t.1 += 1;
                    t.2.push(p.size);
                } else {
                    t.3.push(p.size);
                    let name = std::path::Path::new(file).file_stem().map_or(String::new(), |s| s.to_string_lossy().into());
                    text += &format!("  missed in {name}: {}\n", p.says);
                }
            }
        }
    }
    let mut out = format!("planted in {} clips:\n", files.len());
    for (kind, (planted, caught, got, missed)) in &tally {
        out += &format!("  {kind:<8} {caught}/{planted} caught{}{}\n", if got.is_empty() { String::new() } else { format!(", smallest caught {:.3}", beiming_raea_sys_motionfaults::bounds(got).0) }, if missed.is_empty() { String::new() } else { format!(", smallest missed {:.3}", beiming_raea_sys_motionfaults::bounds(missed).0) });
    }
    Ok(out + text.as_str())
}

/// Where the motion verdicts are kept: beside the scene judge's model (notice/motion.json), or BEIMING_RAEA_NOTICE_MOTION.
/// `beiming_raea scene faults EDIT.tsx --composition ID --motion`: the composition's characters (chars.rs) held to the motion
/// checks, verdicts given (`--real`/`--fine KEY`) and applied as `--clip`'s are. And what a change shows: each run's
/// findings are kept (review/motion.last/<shot>.json), and one the last run reported that's gone now, the character
/// and its frames the same, was fixed, so it's kept as a real verdict at its size (beiming_raea-sys-motionfaults `fixed`).
pub fn composition(tsx: &std::path::Path, shot: &str, dir: &std::path::Path, frames: &[(i64, Vec<beiming_raea_core_scene::Item>)], fps: f32, args: &[String]) -> Result<(String, Value, usize), String> {
    use beiming_raea_sys_motionfaults::verdicts::{fixed, key, record};
    let (found, missing) = crate::chars::run(dir, frames, fps)?;
    let store = verdicts_path();
    let mut verdicts = beiming_raea_sys_motionfaults::verdicts::Verdicts::load(&store);
    let (cpath, epath) = critic::paths(&store);
    let judge = critic::Critic::load(&cpath);
    let mut examples = Vec::new();
    let lastp = beiming_raea_sys_notice::labels::project_of(tsx).join("review").join("motion.last").join(format!("{shot}.json"));
    let last: Value = std::fs::read_to_string(&lastp).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null);
    let (mut text, mut rows, mut total, mut given, mut fixes, mut held) = (missing.join("\n"), Vec::new(), 0, 0, 0, 0);
    let mut keep = serde_json::Map::new();
    for c in &found {
        for (flag, real) in [("--real", true), ("--fine", false)] {
            for k in args.windows(2).filter(|w| w[0] == flag).map(|w| &w[1]) {
                let (from, upto) = sizes(args, real);
                for f in c.faults.iter().filter(|f| key(f) == *k && f.value >= from && f.value <= upto) {
                    verdicts.give(f, real);
                    examples.push(critic::row(f, real, by(args)));
                    given += 1;
                }
            }
        }
        let mut lines = String::new();
        let was = &last["characters"][&c.who];
        if was["frames"].as_u64() == Some(c.frames as u64) && last["checks"] == beiming_raea_sys_motionfaults::CHECKS {
            for (k, v, n) in fixed(was["faults"].as_array().map(Vec::as_slice).unwrap_or(&[]), &c.faults) {
                verdicts.give_at(&k, v, true);
                let (check, joint) = k.split_once(':').unwrap_or((&k, ""));
                examples.push(critic::row_of(check, joint, v, n, true, "fixed"));
                fixes += 1;
                lines += &format!("  fixed    {k} at {v:.3}: gone since the last run, kept as real\n");
            }
        }
        keep.insert(c.who.clone(), json!({"frames": c.frames, "faults": c.faults.iter().map(record).collect::<Vec<_>>()}));
        let mut stand: Vec<&beiming_raea_sys_motionfaults::Fault> = Vec::new();
        for f in &c.faults {
            if stands(f, &verdicts, &judge) {
                stand.push(f);
            }
        }
        held += c.faults.len() - stand.len();
        total += stand.len();
        for f in &stand {
            lines += &format!("  {:<8} {}  key: {}\n", f.check, f.says, key(f));
        }
        text += &format!("{} ({}): {} frames, {} fault{}\n{lines}", c.who, c.skeleton.display(), c.frames, stand.len(), if stand.len() == 1 { "" } else { "s" });
        rows.push(json!({"character": c.who, "skeleton": c.skeleton, "frames": c.frames, "faults": stand.iter().map(|f| f.to_json()).collect::<Vec<_>>()}));
    }
    if given + fixes > 0 {
        std::fs::create_dir_all(store.parent().unwrap_or(std::path::Path::new("."))).map_err(|e| e.to_string())?;
        std::fs::write(&store, serde_json::to_string_pretty(&verdicts.to_json()).unwrap_or_default()).map_err(|e| format!("{}: {e}", store.display()))?;
    }
    critic::append(&epath, &examples)?;
    if let Some(dir) = lastp.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    std::fs::write(&lastp, serde_json::to_string_pretty(&json!({"checks": beiming_raea_sys_motionfaults::CHECKS, "characters": keep})).unwrap_or_default()).map_err(|e| format!("{}: {e}", lastp.display()))?;
    text += &format!("{held} held back by verdicts and the critic ({} labels), {given} verdicts given, {fixes} fixed since the last run (kept as real) in {}", judge.labels, store.display());
    Ok((text, json!({"characters": rows, "faults": total, "held": held, "fixed": fixes}), total))
}

/// `--fine-upto N` / `--fine-from N` (`--real-upto`, `--real-from`): that call's verdicts only on findings of the key
/// within those sizes, in the finding's own units (degrees past the range for a finger or a limit): a pinky's small
/// bends fine, its big one real.
/// A fault that stands: marked real, or not marked fine and scored a fault by the judge.
fn stands(f: &beiming_raea_sys_motionfaults::Fault, verdicts: &beiming_raea_sys_motionfaults::verdicts::Verdicts, judge: &critic::Critic) -> bool {
    verdicts.real_at(f) || (verdicts.stands(f) && judge.score(f) >= critic::SAY)
}

fn sizes(args: &[String], real: bool) -> (f32, f32) {
    let (a, b) = if real { ("--real-from", "--real-upto") } else { ("--fine-from", "--fine-upto") };
    let get = |flag: &str, or: f32| args.windows(2).find(|w| w[0] == flag).and_then(|w| w[1].parse().ok()).unwrap_or(or);
    (get(a, f32::NEG_INFINITY), get(b, f32::INFINITY))
}

/// Who a verdict is by: `--by NAME` (an agent that looked: claude), else a person (marked).
fn by(args: &[String]) -> &str {
    args.windows(2).find(|w| w[0] == "--by").map_or("marked", |w| w[1].as_str())
}

/// The motion critic fitted to every example kept, held out by key, written beside the verdicts.
pub fn train() -> Result<String, String> {
    let (cpath, epath) = critic::paths(&verdicts_path());
    let ex = critic::examples(&std::fs::read_to_string(&epath).unwrap_or_default());
    if ex.is_empty() {
        return Ok(format!("motion critic: no examples yet ({})", epath.display()));
    }
    let c = critic::Critic::fit(&ex);
    let right = ex.iter().filter(|e| (c.score_x(&e.0, &e.1) >= critic::SAY) == (e.2 >= 0.5)).count();
    let prior = ex.iter().filter(|e| (critic::Critic::prior().score_x(&e.0, &e.1) >= critic::SAY) == (e.2 >= 0.5)).count();
    let mut keys: Vec<&String> = ex.iter().map(|e| &e.1[2]).collect();
    keys.sort();
    keys.dedup();
    let held = keys.iter().map(|k| {
        let m = critic::Critic::fit(&ex.iter().filter(|e| &e.1[2] != *k).cloned().collect::<Vec<_>>());
        ex.iter().filter(|e| &e.1[2] == *k && (m.score_x(&e.0, &e.1) >= critic::SAY) == (e.2 >= 0.5)).count()
    }).sum::<usize>();
    std::fs::write(&cpath, serde_json::to_string_pretty(&c.to_json()).unwrap_or_default()).map_err(|e| format!("{}: {e}", cpath.display()))?;
    let real = ex.iter().filter(|e| e.2 >= 0.5).count();
    Ok(format!("motion critic: {} examples on {} keys ({real} real, {} fine): the prior agreed with {prior}, the fitted critic with {right}, and with {held} each fitted without its own key (held out); kept in {}", ex.len(), keys.len(), ex.len() - real, cpath.display()))
}

fn verdicts_path() -> std::path::PathBuf {
    match std::env::var_os("BEIMING_RAEA_NOTICE_MOTION").filter(|v| !v.is_empty()) {
        Some(p) => p.into(),
        None => beiming_raea_sys_notice::model::path().with_file_name("motion.json"),
    }
}
