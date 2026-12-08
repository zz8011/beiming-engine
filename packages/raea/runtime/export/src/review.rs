//! `beiming_raea render EDIT.tsx --review DIR [--frame N]`: the same fixed cameras every round, in colour and in clay. The
//! cameras come from the frame's parts (scene lint's boxes; ground slabs and other flat, wide parts left out): hero
//! (the scene's own camera), front (+z looking -z), right, top, iso, and low (0.3 m off the floor, for feet and
//! floaters); an interior (a ceiling over the plan) gets the same views from inside, under the ceiling. Each is rendered by a child beiming_raea with BEIMING_RAEA_CAMERA (beiming-raea-core-review, which also places the cameras) and, for clay, BEIMING_RAEA_CLAY
//! (runtime/scene3d's clay.rs). The tiles are stitched into DIR/colour.png and DIR/clay.png, and DIR/review.json gives
//! the cameras, each tile's place on the sheets and its exposure, and what the exposure found.

use super::*;
use crate::scene::items;
use beiming_raea_core_review::{boxes_of, cameras, ceiling, inside, parts_box, whole};

pub fn review(args: &[String], dir_out: &Path) -> R<String> {
    let tsx = dunce::canonicalize(&PathBuf::from(&args[1])).map_err(|e| format!("{}: {e}", args[1]))?;
    let dir = tsx.parent().unwrap().to_path_buf();
    let frame = crate::scene::frame_of(args)?;
    std::fs::create_dir_all(dir_out).map_err(|e| format!("{}: {e}", dir_out.display()))?;
    // the frame's parts, measured as scene lint measures them
    let js = std::env::temp_dir().join(format!("beiming_raea-review-{}.js", std::process::id()));
    bundle_composition(&tsx, &js, &comp_opts(args)?, None)?;
    let got = scene_frames_to(&js, &dir, frame + 1);
    let _ = std::fs::remove_file(&js);
    let (frames, w, h, _) = got?.ok_or("--review: the composition has no 3D")?;
    let k = frames.iter().position(|(f, _)| *f == frame).ok_or_else(|| format!("--review: no frame {frame}"))?;
    let its = items(&frames[k].1);
    let (found, _) = beiming_raea_sys_contact::lint(&its, &its);
    let (lo, hi) = parts_box(&found).ok_or("--review: no part with a size in the frame")?;
    let aspect = w as f64 / h.max(1) as f64;
    let mut cams: Vec<(&str, Option<([f64; 3], [f64; 3], f64)>)> = vec![("hero", None)];
    let all = boxes_of(&found);
    let (wlo, whi) = whole(&all).unwrap_or((lo, hi));
    let ceil = ceiling(&all, wlo, whi);
    let fixed = match ceil { Some(y) => inside(wlo, whi, y), None => cameras(lo, hi, aspect) };
    cams.extend(fixed.into_iter().map(|(v, e, t, f)| (v, Some((e, t, f)))));
    beiming_raea_runtime_review::sheets(&tsx, args, dir_out, &cams, beiming_raea_runtime_review::Shot { frame, aspect, parts: (lo, hi), interior: ceil.is_some() })
}
