//! `beiming_raea scene faults EDIT.tsx --seed N`: the judge measured on faults of known size. N props that rest as they should
//! are each moved once (sunk into what they stand on, lifted a few millimetres off it, or lifted into the air), the
//! lint run again, and the planted fault's finding judged. What it says: how many the lint found, and of those a camera
//! sees at two pixels or more, how many the judge calls faults; of those no camera sees, how many it still calls one.
//! Nothing is written: a planted fault's truth is its size, which the judge's own features already carry, so it
//! measures the judge rather than teaching it.

use bevy::math::{Mat4, Vec3};
use serde_json::Value;

use beiming_raea_core_scene::{Item, label};
use beiming_raea_sys_motionfaults::plant::Rng;
use beiming_raea_sys_notice::{Cam, FAULT, Model, Scene, camera};

/// Props this big across or smaller are moved.
const PROP: f32 = 1.2;
/// Pixels a planted fault covers at the least to count as plain to see.
const PLAIN: f32 = 2.0;


fn moved(its: &[Item], name: &str, by: Vec3) -> Vec<Item> {
    its.iter().cloned().map(|mut it| {
        if (it.kind == "mesh" || it.kind == "model") && label(&it, "") == name {
            it.world = Mat4::from_translation(by) * it.world;
        }
        it
    }).collect()
}

#[allow(clippy::too_many_arguments)]
pub fn run(now: &[Item], next: &[Item], views: &[Vec<Item>], found: &[Value], w: u32, h: u32, model: &Model, n: usize) -> String {
    let count = |name: &str| now.iter().filter(|it| (it.kind == "mesh" || it.kind == "model") && label(it, "") == name).count();
    let props: Vec<&str> = found
        .iter()
        .filter(|v| v["check"] == "rests")
        .filter(|v| {
            let (lo, hi) = (&v["box"]["min"], &v["box"]["max"]);
            (0..3).all(|k| hi[k].as_f64().unwrap_or(9.0) - lo[k].as_f64().unwrap_or(0.0) <= PROP as f64)
        })
        .filter_map(|v| v["part"].as_str())
        .filter(|p| count(p) == 1)
        .collect();
    let cams: Vec<Cam> = views.iter().filter_map(|f| camera(f)).collect();
    // only props some camera of the shot sees (the middle of the box's top): a fault planted out of view tells
    // nothing of how the judge weighs one in it
    let scene = Scene::of(now);
    let in_view = |p: &str| {
        let Some(v) = found.iter().find(|v| v["part"] == p) else { return false };
        let at = |k: usize, e: &str| v["box"][e][k].as_f64().unwrap_or(0.0) as f32;
        let top = Vec3::new((at(0, "min") + at(0, "max")) / 2.0, at(1, "max") + 0.01, (at(2, "min") + at(2, "max")) / 2.0);
        beiming_raea_sys_notice::seen(&[beiming_raea_sys_notice::sight::Spot { at: top, facing: None, size: 0.0 }], false, &cams, &scene, w as f32, h as f32).shown > 0
    };
    let props: Vec<&str> = props.into_iter().filter(|p| in_view(p)).collect();
    if props.is_empty() {
        return "no prop the shot sees rests on anything to plant a fault in".into();
    }
    let mut rng = Rng(0x9e37_79b9_7f4a_7c15);
    let (mut lines, mut lint_found, mut plain, mut plain_flagged, mut hidden, mut hidden_flagged, mut small, mut small_flagged) = (Vec::new(), 0, 0, 0, 0, 0, 0, 0);
    for i in 0..n {
        let part = props[(rng.next() * props.len() as f32) as usize % props.len()];
        let r = rng.next();
        let (kind, d) = if r < 0.4 { ("floats", 0.002 + rng.next() * 0.028) } else if r < 0.8 { ("sunk", 0.005 + rng.next() * 0.035) } else { ("air", 0.08 + rng.next() * 0.22) };
        let by = Vec3::new(0.0, if kind == "sunk" { -d } else { d }, 0.0);
        let (a, b) = (moved(now, part, by), moved(next, part, by));
        let (again, _) = beiming_raea_sys_contact::lint(&a, &b);
        let want = |c: &str| c == kind || (kind == "sunk" && c == "seated") || (kind == "air" && c == "floats") || (kind != "sunk" && c == "mounted");
        let Some(f) = again.iter().find(|v| v["part"] == part && v["check"].as_str().is_some_and(want)) else {
            // what it said of the part instead (a prop lifted against a wall reads as mounted on it)
            let said: Vec<&str> = again.iter().filter(|v| v["part"] == part).filter_map(|v| v["check"].as_str()).collect();
            lines.push(format!("{i:>3} {kind:<6} {:>6.1} mm  {part}: not found as {kind} (the lint said {})", d * 1000.0, said.join(", ")));
            eprintln!("{}", lines.last().unwrap());
            continue;
        };
        lint_found += 1;
        let scene = Scene::of(&a);
        let j = beiming_raea_sys_notice::judge_in(std::slice::from_ref(f), &scene, &cams, w, h, model);
        let Some(j) = j.first() else { continue };
        let flagged = j.p >= FAULT;
        if j.seen.shown == 0 {
            hidden += 1;
            hidden_flagged += flagged as usize;
        } else if j.seen.px >= PLAIN {
            plain += 1;
            plain_flagged += flagged as usize;
        } else {
            small += 1;
            small_flagged += flagged as usize;
        }
        lines.push(format!("{i:>3} {kind:<6} {:>6.1} mm  {part}: seen {}/{} frames, {:.1} px -> {:.2}{}", d * 1000.0, j.seen.shown, j.seen.frames, j.seen.px, j.p, if flagged { " FAULT" } else { "" }));
        // each trial lints the scene again (half a minute on a furnished room): said as it goes
        eprintln!("{}", lines.last().unwrap());
    }
    lines.push(format!(
        "planted {n} in {} props: the lint found {lint_found}; plain to see (>= {PLAIN} px) {plain}, judged faults {plain_flagged}; seen under {PLAIN} px {small}, judged faults {small_flagged}; no camera sees {hidden}, judged faults {hidden_flagged}",
        props.len()
    ));
    lines.join("\n")
}
