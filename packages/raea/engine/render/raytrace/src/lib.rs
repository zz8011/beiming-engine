//! beiming_raea-render's ray tracing (docs/raytracing.feature): Bevy's Solari for a scene whose camera asks for it (RT3,
//! solari.rs), MetalFX's temporal denoiser on its lighting on the Mac (RT4, metalfx.rs), and its temporal scaler for a
//! view drawn below its size (RT9, upscale.rs). beiming_raea-render brings this
//! crate in under its `raytracing` feature and adds it to an engine only when the program asks.

use bevy::prelude::*;
use std::collections::HashMap;

mod solari;
#[cfg(target_os = "macos")]
mod metalfx;
#[cfg(target_os = "macos")]
mod emit_taa;
#[cfg(target_os = "macos")]
mod upscale;
// BEIMING_RAEA_LIGHT: one light path for every camera (docs/realism.feature LT1)
pub mod force;
// SolariSettings' environment overrides (docs/nobuild.feature NB1a)
mod settings;

/// RT9: the fraction of the view's size a side this camera's main pass draws at (a third to 1), which MetalFX's
/// temporal scaler brings up to the whole view after it (upscale.rs); 1 draws at the full size. <SolariLighting scale>
/// sets it. On the Mac only: elsewhere the view draws at its full size and beiming_raea says so once.
#[derive(Component, Reflect, Clone, Copy, Debug, PartialEq)]
#[reflect(Component, Default)]
pub struct RenderScale {
    pub scale: f32,
}

impl Default for RenderScale {
    fn default() -> Self {
        RenderScale { scale: 1.0 }
    }
}

/// A Solari camera's settings for the denoiser, its guides, the emission's history and the jitter (docs/nobuild.feature
/// NB1a): what <SolariLighting>'s props set in TypeScript, through <BevyComponent> by this type's path, so a value is
/// tried in a composition, never a build. Each field's environment variable overrides it for every camera, as a
/// developer's A/B (settings.rs); a camera without it has the defaults. Read on the view, each frame.
#[derive(Component, Reflect, Clone, Debug, PartialEq, bevy::render::extract_component::ExtractComponent)]
#[extract_app(bevy::render::RenderApp)]
#[reflect(Component, Default)]
pub struct SolariSettings {
    /// MetalFX's denoiser on the lighting (RT4); off shows Solari's noise (BEIMING_RAEA_SOLARI_DENOISE=0)
    pub denoise: bool,
    /// the denoiser guided by Solari's own guides, a mirror's pixel taking what it reflects (RT17); off, by the G-buffer
    /// (BEIMING_RAEA_SOLARI_PSR=0)
    pub guides: bool,
    /// a glossy pixel as far off as what it reflects in the denoiser's depth, so its reflection doesn't trail (RT34;
    /// BEIMING_RAEA_SOLARI_PSR_DEPTH=0)
    pub reflection_depth: bool,
    /// an emissive surface's own light: "taa", taken out before the denoiser and gathered over frames (RT11, RT32);
    /// "split", each frame's alone; "mask", left in for the denoiser (BEIMING_RAEA_SOLARI_EMISSIVE)
    pub emissive: String,
    /// a view drawn small: denoised and brought up in "one" pass, or denoised small and scaled in a second, "two"
    /// (BEIMING_RAEA_SOLARI_UPSCALE)
    pub upscale: String,
    /// what MetalFX divides the colour by before it denoises and multiplies it by after: bright light kept, at the cost
    /// of fireflies past 16 (metalfx.rs pre_exposure; BEIMING_RAEA_METALFX_PREEXPOSURE)
    pub preexposure: f32,
    /// where the denoiser's soft knee starts, in its white (the colour at `preexposure / 16`); 0 turns it off
    /// (BEIMING_RAEA_METALFX_KNEE). Above it a pixel's light goes in as its log: W (1 + ln(m / W)), its colour scaled to match,
    /// and comes out undone after the denoiser. MetalFX averages a silhouette against bright sky or a lit doorway in
    /// linear light, so its jittered edge pixel swung with the sky's share, 8 frames a cycle (MALL RAT t1 frame 1699:
    /// steady 3.72, 0.81 with the jitter off). Light under the knee is untouched, so it isn't biased
    pub knee: f32,
    /// a full-size view denoised after the main pass instead of before it, so the sky and the forward meshes (drawn
    /// there, with the jittered camera) are gathered over frames too and their edges stop stepping with the jitter
    /// (metalfx.rs denoise_late; BEIMING_RAEA_SOLARI_DENOISE_LATE)
    pub late: bool,
    /// a full-size view jittered too, so the denoiser anti-aliases its edges as it gathers frames (BEIMING_RAEA_SOLARI_AA=0)
    pub aa: bool,
    /// which of MetalFX's passes is told the jitter: "" the denoiser, "scaler", "both", "flip", "0" none (and none is
    /// made) (BEIMING_RAEA_SOLARI_JITTER)
    pub jitter: String,
    /// how fast a sample's weight falls with its distance from a pixel's centre in the emission's history, exp(-k d^2)
    /// in output pixels (BEIMING_RAEA_EMIT_TAA_SHARP): at Blackman-Harris's 2.29 the forest's canopy came out 1.28 times the
    /// tracer's as seen (tone mapped), its sky through the twigs spread wider than a pixel, and a screen's detail 0.38
    /// of the tracer's
    pub emissive_sharpness: f32,
    /// the jitter's cycle at the full size, in frames: a view drawn at s of its size a side cycles through
    /// `jitter_frames / s²` offsets (DLSS's 8), and emit_taa lets a twig glimpsed through it stay away that long
    pub jitter_frames: f32,
    /// the traced scene follows what moves: a skinned mesh's traced twin posed each frame (RT5, a trial;
    /// BEIMING_RAEA_SOLARI_DYNAMIC). A hidden part leaves the traced scene with or without it (SG9)
    pub dynamic: bool,
    /// overscan: the main pass draws this much of the view more on every side (0.05 is a twentieth), and the denoiser
    /// crops the middle back out, so the light at the frame's border has neighbours and history to gather from as the
    /// camera moves (RT40; BEIMING_RAEA_SOLARI_OVERSCAN). 0, the default, is off. The view then draws at 1 / (1 + 2 x overscan)
    /// of its size at most and is brought up; with the denoiser off, or `upscale` "two", it does nothing
    pub overscan: f32,
}

impl Default for SolariSettings {
    fn default() -> Self {
        SolariSettings {
            denoise: true,
            guides: true,
            reflection_depth: true,
            emissive: "taa".into(),
            upscale: "one".into(),
            preexposure: 16.0,
            knee: 1.0,
            late: false,
            aa: true,
            jitter: String::new(),
            emissive_sharpness: 6.0,
            jitter_frames: 8.0,
            dynamic: false,
            overscan: 0.0,
        }
    }
}

/// Solari's plugins, and BEIMING_RAEA_LIGHT's camera override when it names a path.
pub fn add(app: &mut App) {
    app.register_type::<RenderScale>().register_type::<SolariSettings>().register_type::<beiming_raea_sys_rt::pathtracer::PathtracerSettings>();
    app.add_plugins(bevy::render::extract_component::ExtractComponentPlugin::<SolariSettings>::default());
    app.add_plugins(bevy::render::extract_component::ExtractComponentPlugin::<beiming_raea_sys_rt::pathtracer::PathtracerSettings>::default());
    // the denoiser's own shaders, read from a project's engine-shaders/ or the checkout as its pipelines are made
    #[cfg(target_os = "macos")]
    beiming_raea_sys_engine_shaders::declare(&[("beiming_raea_render_raytrace/metalfx_guides.wgsl", metalfx::DECODE_WGSL), ("beiming_raea_render_raytrace/emit_taa.wgsl", emit_taa::WGSL)]);
    solari::add(app);
    force::add(app);
}

/// The program asks for Solari (a camera's SolariLighting or Pathtracer component; `prog` is beiming_raea-render's Program),
/// or BEIMING_RAEA_LIGHT forces it.
pub fn wanted(prog: &impl std::fmt::Debug) -> bool {
    force::needs_solari() || format!("{prog:?}").contains("bevy_solari::")
}

/// After app.finish(): MetalFX's denoiser after Solari's lighting and its scaler after the main pass, on the Mac;
/// elsewhere a RenderScale below 1 is said once to be ignored.
pub fn add_denoiser(app: &mut App) {
    #[cfg(target_os = "macos")]
    {
        metalfx::add(app);
        upscale::add(app);
    }
    #[cfg(not(target_os = "macos"))]
    app.add_systems(PostUpdate, |q: Query<&RenderScale>, mut said: Local<bool>| {
        if !*said && q.iter().any(|r| r.scale < 0.999) {
            *said = true;
            eprintln!("beiming_raea: <SolariLighting scale>: no scaler off the Mac; the view draws at its full size (docs/raytracing.feature RT9)");
        }
    });
}

/// The path tracer starts its accumulation again on the next draw (a reference frame of its own, BEIMING_RAEA_LIGHT_SPP,
/// docs/realism.feature LT1; it starts again by itself only when the camera moves).
pub fn restart_pathtracer(world: &mut World) {
    for mut p in world.query::<&mut bevy::solari::pathtracer::Pathtracer>().iter_mut(world) {
        p.reset = true;
    }
}

/// A cut to another camera (docs/rerender.feature RR2): Solari's and the path tracer's history start again, as on their
/// first frame, so the last shot's light isn't carried into this one (Bevy's `reset`, for "sudden camera cuts").
pub fn cut(world: &mut World) {
    for mut s in world.query::<&mut bevy::solari::prelude::SolariLighting>().iter_mut(world) {
        s.reset = true;
    }
    for mut p in world.query::<&mut bevy::solari::pathtracer::Pathtracer>().iter_mut(world) {
        p.reset = true;
    }
}
