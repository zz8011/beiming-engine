//! `render --keys PATH`: what each frame of the composition draws, as a key, with nothing drawn, no clip read and no
//! sound made (docs/rerender.feature RR4, docs/cloud-render.feature CR30). React is stepped through every frame as a
//! render steps it and the page made to match its tree; a frame's key is the page's (beiming_raea_core_wire::tree::key: its
//! elements and each video's file and time) with the frame's 3D rows. A render farm holds a run of frames it drew
//! before to its frames' keys, and draws again only the runs whose keys changed: a caption edited in one shot redraws
//! that shot's runs, a change to the sound alone redraws none.
//!
//! A key is a frame's own: the same key at another frame number isn't the same picture (an element's CSS animation
//! runs on the page's clock, not in its props), and neither is the same key over other files (they're named, not
//! read). Whoever keeps pictures by these holds both to them. With 3D, a frame's picture can hang on the frames before
//! it (physics, particles, a path tracer's light), which `has3d` says.
//!
//! The piece's sounds are written beside the keys as a render's manifest holds them (`sounds`): a run taken from a
//! farm's cache brings the manifest of the render that drew it, whose sounds are that render's, not this edit's.

use super::*;

pub(crate) fn write(to: &Path, app: &mut App, page: &mut beiming_raea_runtime_page::BevyPage, cx: &mut Ctx, (w, h, fps, total): (u32, u32, f64, i64)) -> R<String> {
    use std::hash::{Hash, Hasher};
    page.keyed = Some(0);
    let (mut keys, mut has3d) = (Vec::with_capacity(total.max(0) as usize), false);
    let (mut frames, mut tones) = (Vec::new(), Vec::new());
    for f in 0..total {
        step_react(app, page, cx, (f, fps), true)?;
        page.at_frame(f, fps);
        bevy_page_sync(app.world_mut(), page, cx)?;
        let mut h = std::collections::hash_map::DefaultHasher::new();
        (page.keyed, format!("{:?}{:?}", cx.scene, cx.clear)).hash(&mut h);
        has3d |= !cx.scene.is_empty();
        keys.push(format!("{:016x}", h.finish()));
        tones.push(beiming_raea_runtime_sound::tone_at(app.world_mut(), f, fps, cx.dir, media_path, true));
        frames.push((f, Frame { mix: cx.mix, page: None, sounds: cx.sounds.clone(), scene: Vec::new(), clear: None, same: false, screens: Vec::new() }));
    }
    to.parent().map_or(Ok(()), std::fs::create_dir_all).map_err(|e| format!("{}: {e}", to.display()))?;
    std::fs::write(to, json!({"width": w, "height": h, "fps": fps, "length": total, "has3d": has3d, "keys": keys, "sounds": heard(&frames, &tones, cx, fps), "drawn": drawn(page, cx.dir)}).to_string()).map_err(|e| format!("{}: {e}", to.display()))?;
    Ok(format!("APPLIED  {total} frames' keys written to {} (nothing drawn)", to.display()))
}

/// The largest each clip was drawn, by its path from the composition's folder: {"media/a.mp4": [w, h]} in output px,
/// null where a frame's size wasn't known (CR36)
fn drawn(page: &beiming_raea_runtime_page::BevyPage, dir: &Path) -> Value {
    let size = |s: &[f32; 2]| if s.iter().all(|v| v.is_finite()) { json!([s[0].ceil(), s[1].ceil()]) } else { Value::Null };
    Value::Object(page.drawn.iter().map(|(f, s)| (f.strip_prefix(dir).unwrap_or(f).to_string_lossy().into_owned(), size(s))).collect())
}
