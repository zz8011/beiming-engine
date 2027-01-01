//! A camera row's place among the cameras drawing into one target (Bevy's Camera order, clear_color and viewport:
//! <Camera3d order clear_color viewport>, 3d/two_passes and 3d/split_screen).

use super::*;
use bevy::camera::{RenderTarget, Viewport};

/// The camera row's `order` among the cameras on its target, `clear` "none" to draw over the ones before without
/// clearing, and its viewport (`vp_x`, `vp_y`, `vp_w`, `vp_h`: physical px from the target's top left), on its Camera.
/// Written only when the row says something else than the Camera holds, so a camera the row doesn't move isn't
/// marked changed (the live route calls this every frame).
pub fn camera_pass(world: &mut World, e: Entity, vals: &BTreeMap<String, V>) {
    let Some(c) = world.get::<Camera>(e) else { return };
    let order = vals.get("order").map_or(c.order, |v| v.num() as isize);
    let clear = if matches!(vals.get("clear"), Some(V::S(s)) if s == "none") { ClearColorConfig::None } else { c.clear_color };
    let n = |k: &str| vals.get(k).map(|v| v.num().max(0.0) as u32);
    let viewport = match (n("vp_x"), n("vp_y"), n("vp_w"), n("vp_h")) {
        (Some(x), Some(y), Some(w), Some(h)) => Some(Viewport { physical_position: UVec2::new(x, y), physical_size: UVec2::new(w.max(1), h.max(1)), ..default() }),
        _ => c.viewport.clone(),
    };
    let same_vp = match (&viewport, &c.viewport) {
        (Some(a), Some(b)) => a.physical_position == b.physical_position && a.physical_size == b.physical_size,
        (None, None) => true,
        _ => false,
    };
    if order == c.order && same_vp && std::mem::discriminant(&clear) == std::mem::discriminant(&c.clear_color) {
        return;
    }
    let Some(mut c) = world.get_mut::<Camera>(e) else { return };
    c.order = order;
    c.clear_color = clear;
    c.viewport = viewport;
}

/// What a camera row's frame clears to: its `bg` (a page's colour, a camera's own clear_color: beiming_r3d-runtime-look's
/// clears), or Bevy's ClearColor resource where a frame has none (""). None where the row says nothing of it: no `bg`, or
/// a camera that doesn't clear (camera_pass).
pub fn clear_of(v: &BTreeMap<String, V>) -> Option<ClearColorConfig> {
    if matches!(v.get("clear"), Some(V::S(s)) if s == "none") {
        return None;
    }
    let bg = keyed(|c| v.get(c).cloned(), "bg")?;
    Some(if bg.is_empty() { ClearColorConfig::Default } else { ClearColorConfig::Custom(colour(Some(&V::S(bg)), [0.0, 0.0, 0.0, 1.0])) })
}

pub fn same_clear(a: &ClearColorConfig, b: &ClearColorConfig) -> bool {
    match (a, b) {
        (ClearColorConfig::Default, ClearColorConfig::Default) | (ClearColorConfig::None, ClearColorConfig::None) => true,
        (ClearColorConfig::Custom(x), ClearColorConfig::Custom(y)) => x == y,
        _ => false,
    }
}

/// Whether the camera of row `e` draws this frame, for what follows the screen's one camera (a look, an outline, the
/// passes): a second one's row turns it off outside its own frames (`on`). One into an image always counts.
pub fn drawing(frame: &FrameRows, e: Entity) -> bool {
    let Some(r) = frame.ix.get(&e) else { return true };
    frame.at(*r, "into").is_some() || frame.at(*r, "on").is_none_or(|o| o.num() > 0.5)
}

/// A group of the camera row's columns and what it puts on the camera (beiming_r3d-sys-post camera.rs's GROUPS, and a
/// system's own given beside them, as beiming_r3d-sys-fog-half's volumetric fog): `on` puts it on as the row has it (nothing,
/// or Bevy's default, where the row has none of its columns), `off` takes off what `on` put on.
pub struct Group {
    pub keys: fn(&str) -> bool,
    pub on: fn(&mut World, Entity, &BTreeMap<String, V>),
    pub off: fn(&mut World, Entity),
}

/// A group's `off` that takes the components `B` off the camera.
pub fn remove<B: Bundle>(world: &mut World, e: Entity) {
    world.entity_mut(e).remove::<B>();
}

/// A camera drawing into a render image ("render:NAME:WxH", docs/r3f.feature R3F23a): a pass before the screen's, which
/// what follows the screen camera (a three shader's tone mapping) passes over.
#[derive(Component, Clone, Copy, Default)]
pub struct IntoImage;

/// The image a camera row draws into (a rendercam's `into`, "render:NAME:WxH[:float]": docs/r3f.feature R3F23a), made
/// if it's new, as the camera's size and target; None for a screen camera.
pub fn image_of(world: &mut World, vals: &BTreeMap<String, V>) -> Result<Option<((u32, u32), RenderTarget)>, String> {
    let Some(V::S(into)) = vals.get("into") else { return Ok(None) };
    let image = RenderImages::image(world, into, None)?;
    let size = RenderImages::name(into).and_then(|n| world.resource::<RenderImages>().0.get(n)).map_or((512, 512), |i| i.1);
    Ok(Some((size, RenderTarget::Image(image.into()))))
}

/// A camera on a render image (`into`, image_of's), as three draws into a render target: no multisampling (a target has
/// none unless it asks), no dither, and Hdr for a float image (":float") so its values stay as drawn, unclamped and
/// signed. Its tone curve is its row's (`tonemap` "none" unless it names one: beiming_r3d-runtime-look's rendercam.rs). A
/// screen camera's row (no `into`) is left as it is.
pub fn into_image(world: &mut World, e: Entity, vals: &BTreeMap<String, V>) -> Result<(), String> {
    let Some(V::S(into)) = vals.get("into") else { return Ok(()) };
    let float = matches!(RenderImages::spec(into), Ok((_, _, RenderKind::Float)));
    let mut c = world.entity_mut(e);
    c.insert((IntoImage, Msaa::Off, bevy::core_pipeline::tonemapping::DebandDither::Disabled));
    if float {
        c.insert(bevy::camera::Hdr);
    }
    Ok(())
}
