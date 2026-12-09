//! `beiming_raea scene faults EDIT.tsx`: the lint's findings judged as a viewer of the shot would see them (beiming_raea-sys-notice):
//! every frame's camera asked where each one shows and how large, a small model saying how likely it is to read as a
//! fault, the likeliest first. Hidden ones (walls meeting the ceiling inside the slab) are counted, not listed.
//!
//! It learns: `--real KEY` and `--fine KEY` keep a verdict on a finding beside the project (review/
//! faults.labels.jsonl), and a finding the last run said that's gone while both its parts remain is kept as fixed,
//! so real. `beiming_raea scene faults train [FOLDER]` fits the model to every project's verdicts under FOLDER.

use serde_json::{Value, json};

use beiming_raea_runtime_bundle::{bundle_composition, comp_opts};
use beiming_raea_runtime_export::{frame_of, items};
use beiming_raea_sys_notice::{FAULT, Judged, Model, labels};

/// The most frames whose cameras are asked (evenly over the shot).
const CAMERAS: usize = 48;

pub fn cli(args: &[String]) -> Result<String, String> {
    let Some(edit) = args.get(2) else { return Err(crate::USAGE.into()) };
    if edit == "train" {
        return train(args.get(3).map(String::as_str));
    }
    if edit == "--clip" {
        return crate::motion::cli(args);
    }
    let tsx = dunce::canonicalize(std::path::PathBuf::from(edit)).map_err(|e| format!("{edit}: {e}"))?;
    let dir = tsx.parent().unwrap().to_path_buf();
    let frame = frame_of(args)?;
    let opts = comp_opts(args)?;
    let shot = opts.composition.clone().unwrap_or_default();
    let js = std::env::temp_dir().join(format!("beiming_raea-faults-{}.js", std::process::id()));
    bundle_composition(&tsx, &js, &opts, None)?;
    let got = beiming_raea_runtime_export::scene_frames(&js, &dir, 0, true, &[]);
    let _ = std::fs::remove_file(&js);
    let (frames, w, h, fps) = got?.ok_or("the composition has no 3D")?;
    // the composition's characters held to what a body does, read from the scene (chars.rs)
    if args.iter().any(|a| a == "--motion") {
        let all: Vec<(i64, Vec<beiming_raea_core_scene::Item>)> = frames.iter().map(|fr| (fr.0, items(&fr.1))).collect();
        let (text, v, n) = crate::motion::composition(&tsx, &shot, &dir, &all, fps as f32, args)?;
        return finish(if args.iter().any(|a| a == "--json") { serde_json::to_string_pretty(&v).unwrap_or_default() } else { text }, n);
    }
    let k = frames.iter().position(|(f, _)| *f == frame).ok_or_else(|| format!("no frame {frame}"))?;
    let other = if k + 1 < frames.len() { k + 1 } else { k.saturating_sub(1) };
    let (now, next) = (items(&frames[k].1), items(&frames[other].1));
    let (found, _) = beiming_raea_sys_contact::lint(&now, &next);
    // the cameras: the frame's own and evenly over the rest of the shot
    let step = frames.len().div_ceil(CAMERAS).max(1);
    // and each view's frame number, for the frame a fault shows largest on (--ask)
    let (mut views, mut view_frames) = (vec![now.clone()], vec![frame]);
    for (i, (f, fr)) in frames.iter().enumerate() {
        if i != k && i % step == 0 {
            views.push(items(fr));
            view_frames.push(*f);
        }
    }
    let model = Model::load();
    let judged = beiming_raea_sys_notice::judge(&found, &views, w, h, &model);
    // faults of known size planted and judged: the judge measured, nothing kept (seed.rs)
    if let Some(n) = beiming_raea_runtime_bundle::flag(args, "--seed") {
        let n = n.parse::<usize>().map_err(|_| "--seed takes how many faults to plant")?;
        return Ok(crate::seed::run(&now, &next, &views, &found, w, h, &model, n));
    }

    // a vision model asked whether the likeliest faults are meant (ask.rs), its answers kept as verdicts
    if let Some(n) = beiming_raea_runtime_bundle::flag(args, "--ask") {
        let n = n.parse::<usize>().map_err(|_| "--ask takes how many of the likeliest faults to ask about")?;
        return crate::ask::run(&tsx, &shot, &judged, &view_frames, w, h, n, args.iter().any(|a| a == "--dry"));
    }

    // what it learns from: this run against the last, and any verdict given now
    let project = labels::project_of(&tsx);
    let keys: Vec<String> = judged.iter().map(|j| j.fault.key.clone()).collect();
    let parts: Vec<String> = found.iter().flat_map(|v| ["part", "on", "into"].into_iter().filter_map(move |n| v[n].as_str())).map(String::from).collect();
    let mut rows = labels::fixed(&labels::last(&project, &shot), &keys, &parts);
    let fixed = rows.len();
    for (name, real) in [("--real", true), ("--fine", false)] {
        for key in beiming_raea_runtime_bundle::flags(args, name) {
            let j = judged.iter().find(|j| j.fault.key == key).ok_or_else(|| format!("{name} {key}: no finding by that key on this shot (keys are listed with --json, or after each line)"))?;
            rows.push(labels::row(&key, real, "marked", &shot, &j.x, &j.toks));
        }
    }
    labels::append(&project, &rows)?;
    let last: Vec<Value> = judged.iter().map(|j| json!({"key": j.fault.key, "part": j.fault.part, "into": j.fault.into, "x": j.x, "toks": j.toks, "shot": shot})).collect();
    labels::keep_last(&project, &shot, last)?;

    let faults: Vec<&Judged> = judged.iter().filter(|j| j.p >= FAULT).collect();
    let hidden = judged.iter().filter(|j| j.seen.shown == 0).count();
    if args.iter().any(|a| a == "--json") {
        let rows: Vec<Value> = judged
            .iter()
            .map(|j| json!({"key": j.fault.key, "check": j.fault.check, "part": j.fault.part, "into": j.fault.into, "p": (j.p * 1e3).round() / 1e3, "fault": j.p >= FAULT,
                "seen": {"frames": j.seen.frames, "shown": j.seen.shown, "px": (j.seen.px * 10.0).round() / 10.0, "near": (j.seen.near * 1e3).round() / 1e3}, "says": j.fault.says}))
            .collect();
        let text = serde_json::to_string_pretty(&json!({"frame": frame, "model": model.from, "labels": model.labels, "findings": rows, "faults": faults.len(), "hidden": hidden, "fixed": fixed})).unwrap_or_default();
        return finish(text, faults.len());
    }
    let mut out: Vec<String> = Vec::new();
    for j in &judged {
        if j.seen.shown == 0 && j.p < FAULT {
            continue;
        }
        let tag = if j.p >= FAULT { "FAULT" } else { "maybe" };
        out.push(format!("{:.2} {tag} {}  (seen on {}/{} frames, {:.1} px, {:.2} m off)  key: {}", j.p, j.fault.says, j.seen.shown, j.seen.frames, j.seen.px, j.seen.near, j.fault.key));
    }
    out.push(format!(
        "frame {frame}: {} findings, {} likely faults, {} seen but likely fine, {hidden} no camera sees; judged by {} ({} labels){}",
        judged.len(),
        faults.len(),
        judged.len() - faults.len() - judged.iter().filter(|j| j.seen.shown == 0 && j.p < FAULT).count(),
        model.from,
        model.labels,
        if fixed > 0 { format!("; {fixed} fixed since the last run, kept as real") } else { String::new() }
    ));
    finish(out.join("\n"), faults.len())
}

/// Faults fail it, as the lint's errors do.
fn finish(text: String, faults: usize) -> Result<String, String> {
    if faults > 0 {
        println!("{text}");
        std::process::exit(1);
    }
    Ok(text)
}

/// `beiming_raea scene faults train [FOLDER]`: every project's verdicts under FOLDER (default: here) fitted, the model kept in
/// beiming_raea's models folder for every run after.
fn train(root: Option<&str>) -> Result<String, String> {
    let root = std::path::PathBuf::from(root.unwrap_or("."));
    let files = labels::files(&root, 4);
    let ex: Vec<_> = files.iter().flat_map(|f| labels::examples(f)).collect();
    if ex.is_empty() {
        return Err(format!("no verdicts under {} (review/faults.labels.jsonl: --real KEY, --fine KEY, and fixes)", root.display()));
    }
    let m = Model::fit(&ex);
    let right = ex.iter().filter(|(x, t, y)| (m.score(x, t) >= FAULT) == (*y >= 0.5)).count();
    let before = ex.iter().filter(|(x, t, y)| (Model::prior().score(x, t) >= FAULT) == (*y >= 0.5)).count();
    let p = beiming_raea_sys_notice::model::path();
    std::fs::create_dir_all(p.parent().unwrap()).map_err(|e| e.to_string())?;
    std::fs::write(&p, serde_json::to_string_pretty(&m.to_json()).unwrap_or_default()).map_err(|e| format!("{}: {e}", p.display()))?;
    let real = ex.iter().filter(|e| e.2 >= 0.5).count();
    // held out: each finding (one finding judged on two shots shares its words) fitted without, then asked
    let (held, finds) = held_out(&ex.iter().map(|e| (e.1.clone(), e.0.clone(), e.1.clone(), e.2)).collect::<Vec<_>>());
    // and a shot at a time (each project's own shot names, so a shot is a project's view): a scene it has never seen
    let by_shot: Vec<_> = files.iter().enumerate().flat_map(|(n, f)| labels::shots(f).into_iter().map(move |(s, x, t, y)| (format!("{n}/{s}"), x, t, y))).collect();
    let (unseen, names) = held_out(&by_shot);
    Ok(format!(
        "{} verdicts on {} findings from {} projects ({real} real, {} fine): the prior agreed with {before}, the fitted judge with {right}, with {held} each fitted without its own finding (held out), and with {unseen} each fitted without its whole shot ({} shots, a scene it hasn't seen); kept in {}\n{}",
        ex.len(),
        finds,
        files.len(),
        ex.len() - real,
        names,
        p.display(),
        crate::motion::train()?
    ))
}

/// Verdicts a judge gets right fitted without their own group (a finding's words, a shot): each group left out in
/// turn, fitted on the rest, then asked. With how many groups there were.
fn held_out<K: Ord>(rows: &[(K, Vec<f32>, Vec<String>, f32)]) -> (usize, usize) {
    let mut groups: Vec<&K> = rows.iter().map(|r| &r.0).collect();
    groups.sort();
    groups.dedup();
    let (mut right, n) = (0, groups.len());
    for g in groups {
        let rest: Vec<_> = rows.iter().filter(|r| &r.0 != g).map(|r| (r.1.clone(), r.2.clone(), r.3)).collect();
        let m = Model::fit(&rest);
        right += rows.iter().filter(|r| &r.0 == g && (m.score(&r.1, &r.2) >= FAULT) == (r.3 >= 0.5)).count();
    }
    (right, n)
}
