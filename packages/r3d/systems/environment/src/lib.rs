//! An <Environment> on the camera: equirectangular panoramas (.hdr, .exr, .png, .jpg) made into cubemaps at load,
//! lighting the scene through Bevy's environment-map filter (GeneratedEnvironmentMapLight: a fixed blue noise, so the
//! light is a function of its panorama alone) and drawn as its sky with a Skybox. Every panorama the piece uses is
//! converted once, at one face size, and each frame's row picks one, so a cut from a hall to a street changes the light
//! on that frame, in a render as in play.
//!
//! The filter runs once per panorama, not every frame: each panorama has a bake entity of its own (EnvBake) carrying
//! a GeneratedEnvironmentMapLight with its own diffuse and specular targets, and the camera carries a plain
//! EnvironmentMapLight pointing at the targets of the panorama its row picks. Once Bevy has filtered a bake (its
//! pipelines ready and its bind groups made, seen in the render world), the bake's GeneratedEnvironmentMapLight is
//! taken off and its targets keep the filtered light. Filtering every frame was 2.2 ms of GPU a frame at 1920x1080 in
//! the Rome film (lightprobe_radiance_map and lightprobe_irradiance_map), for the same light each frame.
//!
//! Camera columns: env_srcs (a JSON list of panorama paths, or `room:SIGMA` for three's RoomEnvironment, which room.rs
//! makes), env_i (which one this frame, -1 none; keyed), env_k (its
//! intensity in cd/m²; keyed), env_rot (a turn about +Y, radians; keyed), sky_k (the sky's brightness, 0 no sky;
//! keyed), env_portals (a JSON list of the openings the sky lights the scene through, each a corner and its two
//! neighbours: bevy_solari's SkyPortals, for traced lighting).

use std::collections::BTreeMap;
use std::path::Path;

use bevy::prelude::*;
use bevy::render::render_resource::TextureFormat;
use beiming_r3d_core_program::eval::Tup;
use beiming_r3d_core_program::ir::V;
use beiming_r3d_sys_frame::*;
use beiming_r3d_sys_frame::bevy_api;
use bevy::core_pipeline::Skybox;
use bevy::light::{EnvironmentMapLight, GeneratedEnvironmentMapLight};
use bevy::render::render_resource::{Extent3d, TextureDimension, TextureViewDescriptor, TextureViewDimension};

/// <EnvironmentMapLight>'s own prefiltered maps and <Skybox>
mod prefiltered;
use prefiltered::prefiltered;
pub use prefiltered::{sync_prefiltered, Prefiltered};
/// A panorama's sun, for traced lighting (RT6)
mod sun;
pub use sun::{sync_suns, Suns};
/// three.js's RoomEnvironment made as a panorama (<Environment room>, #165)
mod room;

/// The camera's panoramas as cubemaps, in env_srcs' order, and each one's bake entity (its filtered light).
#[derive(Component)]
pub struct EnvMaps(Vec<Handle<Image>>, Vec<Entity>);

/// A panorama's filtered light: Bevy's generator runs on it (GeneratedEnvironmentMapLight) until it has once, then its
/// EnvironmentMapLight's targets hold the light (retire_bakes).
#[derive(Component)]
pub struct EnvBake;

/// The bakes the render world has seen filtered (their main-world entities): shared by both worlds.
#[derive(Resource, Clone, Default)]
pub struct EnvBaked(std::sync::Arc<std::sync::Mutex<std::collections::HashSet<Entity>>>);

/// The diffuse (32x32) and specular (the source's size, all its mips) targets Bevy's generator fills for a source
/// cubemap `size` texels a face, made as generate_environment_map_light makes them.
fn filter_targets(images: &mut Assets<Image>, size: u32) -> (Handle<Image>, Handle<Image>) {
    use bevy::asset::RenderAssetUsages;
    use bevy::render::render_resource::TextureUsages;
    let mut diffuse = Image::new_fill(Extent3d { width: 32, height: 32, depth_or_array_layers: 6 }, TextureDimension::D2, &[0; 8], TextureFormat::Rgba16Float, RenderAssetUsages::all());
    diffuse.texture_descriptor.usage = TextureUsages::TEXTURE_BINDING | TextureUsages::STORAGE_BINDING;
    diffuse.texture_view_descriptor = Some(TextureViewDescriptor { dimension: Some(TextureViewDimension::Cube), ..default() });
    let mips = 32 - size.leading_zeros();
    let mut specular = Image::new_fill(Extent3d { width: size, height: size, depth_or_array_layers: 6 }, TextureDimension::D2, &[0; 8], TextureFormat::Rgba16Float, RenderAssetUsages::all());
    specular.texture_descriptor.usage = TextureUsages::TEXTURE_BINDING | TextureUsages::STORAGE_BINDING;
    specular.texture_descriptor.mip_level_count = mips;
    specular.data = None;
    specular.texture_view_descriptor = Some(TextureViewDescriptor { dimension: Some(TextureViewDimension::Cube), mip_level_count: Some(mips), ..default() });
    (images.add(diffuse), images.add(specular))
}

/// Bevy's environment filter with 16 times its samples in its place: the bake runs once a panorama, and at Bevy's
/// count a glossy coat at middle roughness showed the filter's blue-noise rotation as soft cells (the fridge's enamel,
/// 2026-10-21). Bevy's own shader is patched where it loads (one line), not copied, so a Bevy bump only re-checks the
/// hash. Bevy registers its shader in its plugin's finish, so this goes in at finish too, after it (plugins finish in
/// the order they were added).
struct FilterShader;

impl Plugin for FilterShader {
    fn build(&self, _: &mut App) {}
    fn finish(&self, app: &mut App) {
        // (Bevy's own sample count for the before/after stills: bevy_api::adopt_0_20, temporary)
        if bevy_api::adopt_0_20("envfilter") {
            return;
        }
        // false where compute isn't supported: Bevy's generator plugin leaves its shader out, and nothing bakes
        let _ = bevy_api::swap_embedded_shader(app, "bevy_pbr/light_probe/environment_filter.wesl", 0x4ca3_5fdf_81e7_9309, |bevy| {
            // beiming_r3d: 16 times Bevy's samples (32 to 512 by roughness)
            replace_once(bevy, "let sample_count = constants.sample_count;", "let sample_count = constants.sample_count * 16u;")
        });
    }
}

/// The bakes' bookkeeping: EnvBaked in both worlds, the render world noting each bake once Bevy's generator could run
/// on it, and the main world taking its generator off after.
pub fn install(app: &mut App) {
    app.add_plugins(FilterShader);
    let baked = EnvBaked::default();
    app.insert_resource(baked.clone()).add_systems(Update, retire_bakes);
    if let Some(render) = app.get_sub_app_mut(bevy::render::RenderApp) {
        render.insert_resource(baked).add_systems(
            bevy::render::Render,
            note_baked.after(bevy::pbr::generate::filtering_system).before(bevy::render::RenderSystems::Render),
        );
    }
}

/// Render world: a bake whose generator ran this frame (every pipeline it takes is ready and its bind groups are made,
/// what downsampling_system and filtering_system need before they dispatch).
fn note_baked(
    q: Query<&bevy::render::sync_world::MainEntity, (With<bevy::pbr::generate::GeneratorBindGroups>, With<bevy::pbr::generate::RenderEnvironmentMap>)>,
    pipelines: Option<Res<bevy::pbr::generate::GeneratorPipelines>>,
    cache: Res<bevy::render::render_resource::PipelineCache>,
    baked: Res<EnvBaked>,
) {
    let Some(p) = pipelines else { return };
    if [p.downsample_first, p.downsample_second, p.copy, p.radiance, p.irradiance].iter().any(|id| cache.get_compute_pipeline(*id).is_none()) {
        return;
    }
    let mut set = baked.0.lock().unwrap();
    for m in &q {
        set.insert(m.id());
    }
}

/// Main world: a bake the render world has filtered keeps its targets and stops filtering.
fn retire_bakes(mut commands: Commands, q: Query<Entity, (With<EnvBake>, With<GeneratedEnvironmentMapLight>)>, baked: Res<EnvBaked>) {
    let set = baked.0.lock().unwrap();
    for e in &q {
        if set.contains(&e) {
            commands.entity(e).remove::<GeneratedEnvironmentMapLight>();
        }
    }
}

/// A panorama's linear RGB, row by row from the top.
struct Equirect {
    w: usize,
    h: usize,
    px: Vec<[f32; 3]>,
}

fn srgb_to_linear(c: f32) -> f32 {
    if c <= 0.04045 { c / 12.92 } else { ((c + 0.055) / 1.055).powf(2.4) }
}

/// Explicit upper bounds for equirectangular panorama decoding: generous enough for 16K+ HDRIs while
/// rejecting malformed/adversarial headers with `Err` instead of aborting on OOM.
const MAX_PANORAMA_DIM: u32 = 32_768;
const MAX_PANORAMA_ALLOC: u64 = 4 * 1024 * 1024 * 1024;

fn panorama_limits() -> image::Limits {
    let mut limits = image::Limits::no_limits();
    limits.max_image_width = Some(MAX_PANORAMA_DIM);
    limits.max_image_height = Some(MAX_PANORAMA_DIM);
    limits.max_alloc = Some(MAX_PANORAMA_ALLOC);
    limits
}

/// A panorama file decoded by `image` (Radiance HDR, OpenEXR, 8-bit pictures). Not ffmpeg: it fails every block of
/// some PIZ .exr files and still exits 0, so the sky came out black with nothing said.
fn equirect(path: &Path) -> Result<Equirect, String> {
    // default `image` limits stop at 512 MiB, which a 16K panorama exceeds; raise them explicitly rather than removing all bounds
    let read = || {
        let mut r = image::ImageReader::open(path)?;
        r.limits(panorama_limits());
        r.decode()
    };
    // a grey (luminance-only) .exr is the one kind this reader has no colours for
    let img = read().map_err(|e| format!("{}: {e}{}", path.display(), if e.to_string().contains("rgb channels") { " (save it as an RGB .exr, or as .hdr)" } else { "" }))?;
    let hdr = matches!(img, image::DynamicImage::ImageRgb32F(_) | image::DynamicImage::ImageRgba32F(_));
    let rgb = img.to_rgb32f();
    let (w, h) = (rgb.width() as usize, rgb.height() as usize);
    // an 8-bit picture is sRGB-encoded; a float one is already linear light
    let px = rgb.pixels().map(|p| if hdr { [p[0], p[1], p[2]] } else { [srgb_to_linear(p[0]), srgb_to_linear(p[1]), srgb_to_linear(p[2])] }).collect();
    Ok(Equirect { w, h, px })
}

/// One of env_srcs as a panorama: three's room made here (`room:` and its blur), else the file, found as a media
/// source is.
fn source(inserted: &[Tup], src: &str, dir: &Path) -> Result<Equirect, String> {
    if let Some(sigma) = room::blur_of(src) {
        return Ok(room::room(sigma));
    }
    let path = resolve_src(inserted, src, dir).map_err(|e| format!("Environment: {e}"))?;
    equirect(&path).map_err(|e| format!("Environment: {e}"))
}

impl Equirect {
    /// The panorama's light along a world direction (Bevy's: +Y up, -Z ahead, +X right), bilinear. The middle of the
    /// picture is straight ahead (-Z) and its right half to the right, as a panorama viewer shows it.
    fn sample(&self, d: Vec3) -> [f32; 3] {
        let d = d.normalize();
        let lon = d.x.atan2(-d.z);
        let u = 0.5 + lon / std::f32::consts::TAU;
        let v = d.y.clamp(-1.0, 1.0).acos() / std::f32::consts::PI;
        let fx = u * self.w as f32 - 0.5;
        let fy = (v * self.h as f32 - 0.5).clamp(0.0, (self.h - 1) as f32);
        let (x0, y0) = (fx.floor(), fy.floor());
        let (tx, ty) = (fx - x0, fy - y0);
        let wrap = |x: f32| (x as i64).rem_euclid(self.w as i64) as usize;
        let (xa, xb) = (wrap(x0), wrap(x0 + 1.0));
        let (ya, yb) = (y0 as usize, (y0 as usize + 1).min(self.h - 1));
        let p = |x: usize, y: usize| self.px[y * self.w + x];
        let mut out = [0.0; 3];
        for k in 0..3 {
            let top = p(xa, ya)[k] * (1.0 - tx) + p(xb, ya)[k] * tx;
            let bot = p(xa, yb)[k] * (1.0 - tx) + p(xb, yb)[k] * tx;
            out[k] = top * (1.0 - ty) + bot * ty;
        }
        out
    }
}

/// An f32 as IEEE half (round to nearest; above 65504 clamps, below the normal range flushes to 0).
fn half(x: f32) -> u16 {
    let x = if x.is_finite() { x.clamp(-65504.0, 65504.0) } else { 0.0 };
    let b = x.to_bits();
    let sign = ((b >> 16) & 0x8000) as u16;
    let exp = ((b >> 23) & 0xff) as i32 - 127 + 15;
    if exp <= 0 {
        return sign;
    }
    let mant = b & 0x7f_ffff;
    let mut h = ((exp as u32) << 10) | (mant >> 13);
    if mant & 0x1000 != 0 && (mant & 0x2fff) != 0 {
        h += 1;
    }
    sign | (h.min(0x7bff) as u16)
}

/// A panorama as a cubemap of `size` (a power of two) a face, Rgba16Float, in wgpu's face order (+X -X +Y -Y +Z -Z).
/// Bevy samples cubemaps with z negated (they're left-handed), so a texel's world direction is its face direction
/// with z flipped. Each texel averages four samples.
fn cubemap(eq: &Equirect, size: u32) -> Image {
    let n = size as usize;
    let mut data = Vec::with_capacity(6 * n * n * 8);
    for face in 0..6 {
        for y in 0..n {
            for x in 0..n {
                let mut acc = [0.0f32; 3];
                for (ox, oy) in [(0.25, 0.25), (0.75, 0.25), (0.25, 0.75), (0.75, 0.75)] {
                    let u = 2.0 * (x as f32 + ox) / n as f32 - 1.0;
                    let v = 2.0 * (y as f32 + oy) / n as f32 - 1.0;
                    let c = match face {
                        0 => Vec3::new(1.0, -v, -u),
                        1 => Vec3::new(-1.0, -v, u),
                        2 => Vec3::new(u, 1.0, v),
                        3 => Vec3::new(u, -1.0, -v),
                        4 => Vec3::new(u, -v, 1.0),
                        _ => Vec3::new(-u, -v, -1.0),
                    };
                    let s = eq.sample(Vec3::new(c.x, c.y, -c.z));
                    for k in 0..3 {
                        acc[k] += s[k] * 0.25;
                    }
                }
                for c in [acc[0], acc[1], acc[2], 1.0] {
                    data.extend_from_slice(&half(c).to_le_bytes());
                }
            }
        }
    }
    let mut img = Image::new(
        Extent3d { width: size, height: size, depth_or_array_layers: 6 },
        TextureDimension::D2,
        data,
        TextureFormat::Rgba16Float,
        bevy::asset::RenderAssetUsages::RENDER_WORLD,
    );
    img.texture_view_descriptor = Some(TextureViewDescriptor { dimension: Some(TextureViewDimension::Cube), ..default() });
    img.sampler = bevy::image::ImageSampler::linear();
    img
}

/// The camera's environment from its row: every panorama decoded and made a cubemap (one face size for all: the
/// largest panorama's width / 4, a power of two from 64 to 2048, since the generated light's targets are sized by the
/// first), then the light and the sky set up as the first frame has them (sync_environment moves them per frame).
pub fn environment(world: &mut World, e: Entity, vals: &BTreeMap<String, V>, inserted: &[Tup], dir: &Path) -> Result<(), String> {
    prefiltered(world, e, vals)?;
    let Some(V::S(list)) = vals.get("env_srcs") else { return Ok(()) };
    let srcs: Vec<String> = serde_json::from_str(list).map_err(|e| format!("camera: env_srcs: {e}"))?;
    if srcs.is_empty() || preview() {
        return Ok(());
    }
    let mut eqs = Vec::new();
    for s in &srcs {
        eqs.push(source(inserted, s, dir)?);
    }
    let widest = eqs.iter().map(|q| q.w).max().unwrap_or(1024) as u32;
    let size = (widest / 4).max(64).next_power_of_two().min(2048);
    // each panorama's cubemap and its light, filtered once by its own bake
    let (mut maps, mut lights, mut bakes) = (Vec::new(), Vec::new(), Vec::new());
    for q in &eqs {
        let (m, light, bake) = panorama(world, q, size);
        maps.push(m);
        lights.push(light);
        bakes.push(bake);
    }
    let i = num(vals, "env_i", 0.0).round().max(0.0) as usize;
    let rot = Quat::from_rotation_y(num(vals, "env_rot", 0.0));
    let at = &lights[i.min(lights.len() - 1)];
    let atmo_light = world.get::<bevy::light::AtmosphereEnvironmentMapLight>(e).is_some()
        || (vals.get("atmosphere").is_some_and(V::truthy) && vals.get("atmo_light").is_some_and(V::truthy));
    world.entity_mut(e).insert((
        EnvMaps(maps.clone(), bakes),
        Suns(eqs.iter().map(Equirect::sun).collect()),
    ));
    if !atmo_light {
        world.entity_mut(e).insert(EnvironmentMapLight {
            diffuse_map: at.diffuse_map.clone(),
            specular_map: at.specular_map.clone(),
            intensity: if num(vals, "env_i", 0.0) < -0.5 { 0.0 } else { num(vals, "env_k", 1000.0) },
            rotation: rot,
            ..default()
        });
    }
    if let Some(V::S(list)) = vals.get("env_portals") {
        let portals: Vec<[[f32; 3]; 3]> = serde_json::from_str(list).map_err(|e| format!("camera: env_portals: {e}"))?;
        world.entity_mut(e).insert(bevy::solari::scene::SkyPortals(portals.iter().map(|q| q.map(Vec3::from)).collect()));
    }
    if vals.contains_key("sky_k") {
        let k = num(vals, "sky_k", 0.0);
        world.entity_mut(e).insert(Skybox { image: (k > 0.0 && num(vals, "env_i", 0.0) > -0.5).then(|| maps[i.min(maps.len() - 1)].clone()), brightness: k, rotation: rot });
    }
    Ok(())
}

/// A panorama made a cubemap of `size` and its light, with the bake that filters that light once.
fn panorama(world: &mut World, q: &Equirect, size: u32) -> (Handle<Image>, EnvironmentMapLight, Entity) {
    let map = world.resource_mut::<Assets<Image>>().add(cubemap(q, size));
    let (diffuse_map, specular_map) = filter_targets(&mut world.resource_mut::<Assets<Image>>(), size);
    let light = EnvironmentMapLight { diffuse_map, specular_map, intensity: 0.0, ..default() };
    let bake = world.spawn((EnvBake, GeneratedEnvironmentMapLight { environment_map: map.clone(), intensity: 0.0, ..default() }, light.clone())).id();
    (map, light, bake)
}

/// A live camera's panoramas as they come (#38): live play's camera row lists those its frames have shown so far
/// (runtime/scene's LiveScene), so one first seen mid-play is made and baked when the row brings it, beside the ones
/// before it at their face size, as a render's are all made at load (environment). A camera with none yet gets its
/// whole environment then.
fn grow(world: &mut World, e: Entity, vals: &BTreeMap<String, V>, inserted: &[Tup], dir: &Path) -> Result<(), String> {
    let Some(V::S(list)) = vals.get("env_srcs") else { return Ok(()) };
    let srcs: Vec<String> = serde_json::from_str(list).map_err(|e| format!("camera: env_srcs: {e}"))?;
    let Some((have, first)) = world.get::<EnvMaps>(e).map(|m| (m.0.len(), m.0[0].clone())) else {
        return environment(world, e, vals, inserted, dir);
    };
    if srcs.len() <= have || preview() {
        return Ok(());
    }
    let size = world.resource::<Assets<Image>>().get(&first).map_or(512, |i| i.width());
    for s in &srcs[have..] {
        let q = source(inserted, s, dir)?;
        let (map, _, bake) = panorama(world, &q, size);
        let mut m = world.get_mut::<EnvMaps>(e).ok_or("camera: its environment went")?;
        m.0.push(map);
        m.1.push(bake);
        if let Some(mut s) = world.get_mut::<Suns>(e) {
            s.0.push(q.sun());
        }
    }
    Ok(())
}

/// A live frame's camera rows (an Engine's set_rows): a panorama first shown now (runtime/scene's LiveScene sends
/// env_srcs when its list grows) made and baked beside the ones before it (grow), and its light filtered before the
/// frame draws, as one at load is (#38), by updates that draw nothing and step no time (the frame's own sets its step).
pub fn live_rows(app: &mut App, rows: &[Tup], dir: &Path) -> Result<(), String> {
    for t in rows {
        if t.kind != "camera" || !t.vals.contains_key("env_srcs") {
            continue;
        }
        let world = app.world_mut();
        let Some(e) = beiming_r3d_sys_frame::store::find(world, &t.kind, &t.id) else { continue };
        let Some(row) = world.resource::<FrameRows>().vals(e).map(|v| v.into_owned()) else { continue };
        grow(world, e, &row, &[], dir)?;
    }
    let baking = |w: &mut World| w.query_filtered::<(), (With<EnvBake>, With<GeneratedEnvironmentMapLight>)>().iter(w).next().is_some();
    if !baking(app.world_mut()) {
        return Ok(());
    }
    let was = app.world_mut().remove_resource::<bevy::time::TimeUpdateStrategy>();
    app.world_mut().insert_resource(bevy::time::TimeUpdateStrategy::ManualDuration(std::time::Duration::ZERO));
    for _ in 0..8 {
        app.update();
        if !baking(app.world_mut()) {
            break;
        }
    }
    match was {
        Some(w) => app.world_mut().insert_resource(w),
        None => {
            app.world_mut().remove_resource::<bevy::time::TimeUpdateStrategy>();
        }
    }
    Ok(())
}

/// Each frame's panorama, light, turn and sky: the camera's light points at the targets of the panorama's bake, so
/// switching the source switches the light that frame. While `<Atmosphere light/>` is active on the camera, the
/// resident panorama `EnvironmentMapLight` is removed so Bevy's atmosphere IBL generator is not blocked by
/// `Without<EnvironmentMapLight>`, without disturbing the atmosphere's own generated light, and restored on cut-back.
#[allow(clippy::type_complexity)]
pub fn sync_environment(
    mut commands: Commands,
    frame: Res<FrameRows>,
    mut q: Query<
        (
            Entity,
            &EnvMaps,
            Option<&mut EnvironmentMapLight>,
            Option<&mut Skybox>,
            Has<bevy::light::AtmosphereEnvironmentMapLight>,
        ),
        Without<EnvBake>,
    >,
    bakes: Query<&EnvironmentMapLight, With<EnvBake>>,
) {
    for (e, maps, light, sky, has_atmo_light) in &mut q {
        let Some(v) = frame.vals(e) else { continue };
        let v = &v;
        let at = num(v, "env_i", 0.0).round();
        let on = at > -0.5;
        let idx = (at.max(0.0) as usize).min(maps.0.len() - 1);
        let handle = &maps.0[idx];
        let k = if on { num(v, "env_k", 1000.0) } else { 0.0 };
        let rot = Quat::from_rotation_y(num(v, "env_rot", 0.0));
        let atmo_active = has_atmo_light
            || (v.get("atmosphere").is_some_and(V::truthy) && v.get("atmo_light").is_some_and(V::truthy));
        if atmo_active {
            if let Some(light) = light {
                let is_resident_bake = maps
                    .1
                    .iter()
                    .filter_map(|b| bakes.get(*b).ok())
                    .any(|b| b.diffuse_map == light.diffuse_map && b.specular_map == light.specular_map);
                if is_resident_bake {
                    commands.entity(e).remove::<EnvironmentMapLight>();
                }
            }
        } else if let Some(mut light) = light {
            if let Some(b) = maps.1.get(idx).and_then(|b| bakes.get(*b).ok())
                && (light.diffuse_map != b.diffuse_map || light.specular_map != b.specular_map)
            {
                light.diffuse_map = b.diffuse_map.clone();
                light.specular_map = b.specular_map.clone();
            }
            if light.intensity != k || light.rotation != rot {
                light.intensity = k;
                light.rotation = rot;
            }
        } else if on && let Some(b) = maps.1.get(idx).and_then(|b| bakes.get(*b).ok()) {
            commands.entity(e).insert(EnvironmentMapLight {
                diffuse_map: b.diffuse_map.clone(),
                specular_map: b.specular_map.clone(),
                intensity: k,
                rotation: rot,
                ..default()
            });
        }
        if let Some(mut s) = sky {
            let b = num(v, "sky_k", 0.0);
            let img = (on && b > 0.0).then(|| handle.clone());
            if s.image != img || s.brightness != b || s.rotation != rot {
                s.image = img;
                s.brightness = b;
                s.rotation = rot;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(cols: &[(&str, V)]) -> BTreeMap<String, V> {
        cols.iter().map(|(k, v)| (k.to_string(), v.clone())).collect()
    }

    /// Blocker #6: Cutting from a regular `<Environment>` shot to an `<Atmosphere light/>` shot must remove the
    /// resident panorama `EnvironmentMapLight` (so Bevy's `generate_environment_map_light` can run without being
    /// blocked by `Without<EnvironmentMapLight>`), leave the atmosphere's own generated light untouched on later
    /// frames, and restore the panorama `EnvironmentMapLight` when cutting back to a regular shot.
    #[test]
    fn atmosphere_light_cut_suppresses_resident_env_map_and_restores_on_cut_back() {
        let mut world = World::new();
        let mut images = Assets::<Image>::default();
        let (bake_diff, bake_spec) = filter_targets(&mut images, 64);
        let sky_img = images.add(Image::default());
        let (atmo_diff, atmo_spec) = filter_targets(&mut images, 64);
        world.insert_resource(images);

        let bake = world
            .spawn((
                EnvBake,
                EnvironmentMapLight { diffuse_map: bake_diff.clone(), specular_map: bake_spec.clone(), intensity: 0.0, ..default() },
            ))
            .id();
        let cam = world
            .spawn((
                EnvMaps(vec![sky_img], vec![bake]),
                EnvironmentMapLight { diffuse_map: bake_diff.clone(), specular_map: bake_spec.clone(), intensity: 1000.0, ..default() },
            ))
            .id();

        let mut frame = FrameRows::new([(cam, 0)].into_iter().collect());
        frame.live = Some(vec![row(&[("env_i", V::N(0.0)), ("env_k", V::N(1000.0))])]);
        world.insert_resource(frame);

        let mut sched = Schedule::default();
        sched.add_systems(sync_environment);

        // Shot 1 (regular <Environment>): resident light active at 1000
        sched.run(&mut world);
        let l1 = world.get::<EnvironmentMapLight>(cam).expect("shot 1 has panorama EnvironmentMapLight");
        assert_eq!(l1.intensity, 1000.0);
        assert_eq!(l1.diffuse_map, bake_diff);

        // Shot 2 (cut to <Atmosphere light/>): resident EnvironmentMapLight must be removed, not kept at 0
        world.entity_mut(cam).insert(bevy::light::AtmosphereEnvironmentMapLight::default());
        world.resource_mut::<FrameRows>().live = Some(vec![row(&[("atmosphere", V::N(1.0)), ("atmo_light", V::N(1.0)), ("env_i", V::N(-1.0))])]);
        sched.run(&mut world);
        assert!(
            world.get::<EnvironmentMapLight>(cam).is_none(),
            "shot 2 (<Atmosphere light/>) must remove resident EnvironmentMapLight so atmosphere IBL can generate"
        );

        // Simulate Bevy's generate_environment_map_light inserting the atmosphere's own EnvironmentMapLight
        world.entity_mut(cam).insert(EnvironmentMapLight {
            diffuse_map: atmo_diff.clone(),
            specular_map: atmo_spec.clone(),
            intensity: 1.0,
            ..default()
        });
        // Subsequent frame of Shot 2: sync_environment must NOT strip or overwrite atmosphere's EnvironmentMapLight
        sched.run(&mut world);
        let l2 = world.get::<EnvironmentMapLight>(cam).expect("atmosphere's generated EnvironmentMapLight must stay intact");
        assert_eq!(l2.diffuse_map, atmo_diff);
        assert_eq!(l2.intensity, 1.0);

        // Shot 3 (cut back to regular <Environment>): Bevy's remove observer strips AtmosphereEnvironmentMapLight + EnvironmentMapLight
        world.entity_mut(cam).remove::<(bevy::light::AtmosphereEnvironmentMapLight, EnvironmentMapLight)>();
        world.resource_mut::<FrameRows>().live = Some(vec![row(&[("env_i", V::N(0.0)), ("env_k", V::N(750.0))])]);
        sched.run(&mut world);
        let l3 = world.get::<EnvironmentMapLight>(cam).expect("shot 3 must restore panorama EnvironmentMapLight");
        assert_eq!(l3.diffuse_map, bake_diff);
        assert_eq!(l3.specular_map, bake_spec);
        assert_eq!(l3.intensity, 750.0);
    }

    /// Hardening BE-PR422-P2-2: `equirect` enforces explicit dimension/allocation caps so a malformed header
    /// claiming absurd dimensions returns `Err` instead of OOM-aborting, while normal panoramas still decode.
    #[test]
    fn equirect_enforces_explicit_limits_on_oversized_header() {
        let lim = panorama_limits();
        assert_eq!(lim.max_image_width, Some(MAX_PANORAMA_DIM));
        assert_eq!(lim.max_image_height, Some(MAX_PANORAMA_DIM));
        assert_eq!(lim.max_alloc, Some(MAX_PANORAMA_ALLOC));

        let dir = std::env::temp_dir();
        let pid = std::process::id();
        let bad = dir.join(format!("beiming-r3d-oversized-{pid}.hdr"));
        std::fs::write(&bad, b"#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 100000 +X 100000\n").unwrap();
        let err = equirect(&bad).err().expect("oversized panorama header must fail with Err");
        let _ = std::fs::remove_file(&bad);
        assert!(!err.is_empty());

        let good = dir.join(format!("beiming-r3d-valid-2x2-{pid}.hdr"));
        let mut bytes = b"#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 2 +X 2\n".to_vec();
        bytes.extend_from_slice(&[128u8; 16]);
        std::fs::write(&good, &bytes).unwrap();
        let eq = equirect(&good).expect("small valid HDR panorama must decode");
        let _ = std::fs::remove_file(&good);
        assert_eq!((eq.w, eq.h), (2, 2));
    }
}
