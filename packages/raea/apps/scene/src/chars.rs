//! `beiming_raea scene faults EDIT.tsx --composition ID --motion`: the composition's characters held to what a body does
//! (beiming_raea-sys-motionfaults), read from the scene itself, with no clip written out. beiming_raea/character's `<Character>` draws
//! each joint as a marker part named `<name>-<joint>` (its joint.glb) at the joint's place and turn, and every joint's
//! rest frame is the world's, so a joint's turn from rest against its parent is its parent's world turn undone from its
//! own: each frame's pose comes back exactly. The skeleton is the body's skeleton.json beside its joint.glb.
//!
//! And the hands against the scene: each finger bone, the thumb's too, as a segment from its joint toward its tip,
//! tested against every other part's real triangles (beiming_raea-sys-notice's BVH). A bone that crosses a surface has gone in
//! at least a finger's half thickness: a thumb through a grip, fingers through a mug's wall. And the other way: while
//! two or more fingertips rest on a surface (the hand holds something), a tip left 3 cm or more off it hasn't closed:
//! the thumb not wrapping round a post.

use std::path::{Path, PathBuf};

use bevy::math::{Quat, Vec3};
use beiming_raea_core_scene::Item;
use beiming_raea_sys_body::rig::{FINGERS, Pose, Side, Skeleton};
use beiming_raea_sys_motionfaults::{Clip, Fault, Hit, grip, stretches};
use serde_json::Value;

/// A distal bone is tested this far toward its tip (its tip is the skin's end, which rests on what it touches).
const ALONG: f32 = 0.85;

fn name(it: &Item) -> Option<&str> {
    it.props.get("name").and_then(Value::as_str)
}

/// The characters on a frame: each one's name and the folder its joint.glb is in.
fn characters(its: &[Item]) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    for it in its {
        let (Some(n), Some(src)) = (name(it), it.props.get("src").and_then(Value::as_str)) else { continue };
        if let (Some(body), true) = (n.strip_suffix("-body"), src.ends_with("/body.glb")) {
            let folder = src.trim_end_matches("/body.glb").to_string();
            if !out.iter().any(|o| o.0 == body) {
                out.push((body.to_string(), folder));
            }
        }
    }
    out
}

/// The body's skeleton.json, its folder as the scene names it found from the composition's folder up.
fn skeleton(dir: &Path, folder: &str) -> Option<(PathBuf, Skeleton)> {
    let rel = folder.trim_start_matches('/');
    for up in dir.ancestors().take(4) {
        for sub in ["", "media", "assets", "public", "compositions/media"] {
            let p = up.join(sub).join(rel).join("skeleton.json");
            if let Ok(t) = std::fs::read_to_string(&p) {
                return Skeleton::from_json(&t).ok().map(|s| (p, s));
            }
        }
    }
    None
}

/// A part's place and turn (its scale taken out).
fn placed(it: &Item) -> (Vec3, Quat) {
    let (_, r, t) = it.world.to_scale_rotation_translation();
    (t, r)
}

/// One character's frames as a clip, and each frame's joint places in the scene (for the hands against it).
fn clip_of(skel: &Skeleton, who: &str, frames: &[Vec<Item>], fps: f32) -> (Clip, Vec<Vec<Option<(Vec3, Quat)>>>) {
    let (mut poses, mut places) = (Vec::new(), Vec::new());
    for its in frames {
        let at: Vec<Option<(Vec3, Quat)>> = skel.joints.iter().map(|j| its.iter().find(|it| name(it) == Some(&format!("{who}-{}", j.name))).map(placed)).collect();
        let mut p: Pose = skel.rest();
        for (i, j) in skel.joints.iter().enumerate() {
            let Some((pos, rot)) = at[i] else { continue };
            match j.parent.and_then(|q| at[q]) {
                Some((_, prot)) => p.turns[i] = (prot.inverse() * rot).normalize(),
                None if j.parent.is_none() => {
                    p.turns[i] = rot;
                    p.root = pos;
                }
                None => {}
            }
        }
        poses.push(p);
        places.push(at);
    }
    (Clip { skel: skel.clone(), fps, poses, held: None }, places)
}

/// The hands against the scene's other parts, frame by frame: finger bones through a surface (`through`), and tips
/// left off what the hand holds (`grip`), as faults over the stretches they last.
fn hands(skel: &Skeleton, who: &str, frames: &[Vec<Item>], places: &[Vec<Option<(Vec3, Quat)>>], numbers: &[i64]) -> Vec<Fault> {
    let mut hits: Vec<Hit> = Vec::new();
    let bones: Vec<usize> = Side::BOTH.iter().flat_map(|&s| FINGERS.iter().filter_map(move |f| skel.finger(f, s))).flatten().collect();
    let tips: Vec<Vec<usize>> = Side::BOTH.iter().map(|&s| FINGERS.iter().filter_map(|f| skel.finger(f, s).map(|b| b[2])).collect()).collect();
    for (k, its) in frames.iter().enumerate() {
        // the scene but the character itself (its skin is drawn at its bind pose in the parts, its markers are specks)
        let mine = format!("{who}-");
        let others: Vec<Item> = its.iter().filter(|it| !name(it).is_some_and(|n| n.starts_with(&mine))).cloned().collect();
        // every part: a mesh's place is often in its own vertices, its transform the world's origin (gambit's ladder lab),
        // so nothing can be left out by where its transform sits
        if bones.iter().all(|&i| places[k][i].is_none()) {
            continue;
        }
        let near: Vec<Item> = others.into_iter().filter(|it| it.kind != "camera").collect();
        let scene = beiming_raea_sys_notice::Scene::of(&near);
        let bone = |i: usize, along: f32| places[k][i].map(|(a, rot)| (a, a + rot * ((skel.joints[i].tail - skel.joints[i].head) * along)));
        for &i in &bones {
            if let Some((a, b)) = bone(i, ALONG)
                && scene.blocked(a, b, 0.0)
            {
                hits.push(Hit { check: "through", joint: skel.joints[i].name.clone(), f: k, value: 0.0, unit: "m", what: String::new() });
            }
        }
        for side in &tips {
            let off: Vec<(usize, f32)> = side.iter().filter_map(|&i| bone(i, 1.0).map(|(_, tip)| (i, scene.reach(tip, grip::LOOK)))).collect();
            for o in grip::open(&off.iter().map(|o| o.1).collect::<Vec<_>>()) {
                hits.push(Hit { check: "grip", joint: skel.joints[off[o].0].name.clone(), f: k, value: off[o].1, unit: "m", what: String::new() });
            }
        }
    }
    // one fault per check and joint while the frames run on, as a clip's are (motionfaults' stretches)
    let mut out = stretches(hits);
    for f in &mut out {
        (f.from, f.to, f.peak) = (numbers[f.from] as usize, numbers[f.to] as usize, numbers[f.peak] as usize);
        f.says = match f.check {
            "grip" => format!("{} is {:.0} mm off what the hand holds (it hasn't closed on it), frames {}-{}", f.joint, f.value * 1000.0, f.from, f.to),
            _ => format!("{} passes through a part of the scene, frames {}-{}", f.joint, f.from, f.to),
        };
    }
    out
}

/// One character's findings over the composition's frames.
pub struct Found {
    pub who: String,
    pub skeleton: PathBuf,
    pub frames: usize,
    pub faults: Vec<Fault>,
}

/// Every character's motion faults over the frames given (their numbers alongside); a character whose skeleton.json
/// can't be found is said in the second list.
pub fn run(dir: &Path, frames: &[(i64, Vec<Item>)], fps: f32) -> Result<(Vec<Found>, Vec<String>), String> {
    let Some((_, first)) = frames.first() else { return Err("no frames".into()) };
    let found = characters(first);
    if found.is_empty() {
        return Err("no characters in the composition (a <Character> draws <name>-body and <name>-<joint> parts)".into());
    }
    let numbers: Vec<i64> = frames.iter().map(|f| f.0).collect();
    let items: Vec<Vec<Item>> = frames.iter().map(|f| f.1.clone()).collect();
    let (mut out, mut missing) = (Vec::new(), Vec::new());
    for (who, folder) in found {
        let Some((path, skel)) = skeleton(dir, &folder) else {
            missing.push(format!("{who}: no skeleton.json for {folder}, not checked"));
            continue;
        };
        let (clip, places) = clip_of(&skel, &who, &items, fps);
        let mut faults = beiming_raea_sys_motionfaults::check(&clip);
        // the clip's frames are the composition's from its first
        for f in &mut faults {
            (f.from, f.to, f.peak) = (numbers[f.from] as usize, numbers[f.to.min(numbers.len() - 1)] as usize, numbers[f.peak] as usize);
        }
        faults.extend(hands(&skel, &who, &items, &places, &numbers));
        out.push(Found { who, skeleton: path, frames: clip.poses.len(), faults });
    }
    Ok((out, missing))
}
