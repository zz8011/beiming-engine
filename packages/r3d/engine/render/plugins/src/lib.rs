//! beiming_r3d's Engine as Bevy plugins (docs/sdk.feature S6a). Each module that brings materials, passes or render-world
//! systems is a Plugin, and BeimingR3dPlugins adds them in Engine::new's order, so any Bevy App can draw beiming_r3d's looks beside
//! its own: `app.add_plugins((DefaultPlugins, BeimingR3dPlugins))`, or `BeimingR3dPlugins.build().disable::<LookPlugin>()` as with
//! Bevy's own groups. A plugin is the module's `install`, unchanged, so Engine::new and this group add the same things.
//!
//! RegisteredPlugins adds a project's Bevy plugins (package.json beiming_r3d.bevy.plugins) and the clock they step by.
//!
//! Scene3dPlugin moves the 3D by the frame's rows (meshes, models, camera, lights, looks) each Update, as Engine::new
//! does: Engine::new runs the same systems, scene3d_systems(), inside its frame's chain between its own marks.
use bevy::app::{PluginGroup, PluginGroupBuilder};
use bevy::ecs::schedule::ScheduleConfigs;
use bevy::ecs::system::ScheduleSystem;
use bevy::prelude::*;
// the frame's system sets, beiming_r3d-sys-frame's: a plugin orders its systems by them
pub use beiming_r3d_sys_frame::{FrameSystems, Scene3dSystems};

// beiming_r3d's modules, by the names Engine::new installs them under (beiming_r3d-render's engine.rs)
use beiming_r3d_runtime_plugins as plugins;
use beiming_r3d_runtime_scene3d as scene3d;
use beiming_r3d_sys_compose::{compose, passes};
use beiming_r3d_sys_environment as environment;
use beiming_r3d_sys_fog::{fire, froxel, froxel_glass};
use beiming_r3d_sys_fog_half as fog_half;
use beiming_r3d_sys_frame::bevy_api;
use beiming_r3d_sys_grid as grid;
use beiming_r3d_sys_look::{look, paint};
use beiming_r3d_sys_material::{decal, shadow_catch, shadow_only};
use beiming_r3d_sys_meshseq as meshseq;
use beiming_r3d_sys_post::{cut, dof, effect_stack, lens, motion_blur, outline};
use beiming_r3d_sys_screen as screen;
use beiming_r3d_sys_shader as shader_ext;
use beiming_r3d_sys_splat as splat;
use beiming_r3d_sys_sprite as sprite2d;
use beiming_r3d_sys_text3d as text3d;
use beiming_r3d_sys_toon as toon;
use beiming_r3d_sys_volume as volume;

macro_rules! beiming_r3d_plugin {
    ($($name:ident: $install:path, $doc:literal;)*) => {
        $(
            #[doc = $doc]
            #[derive(Default)]
            pub struct $name;
            impl Plugin for $name {
                fn build(&self, app: &mut App) {
                    $install(app);
                }
            }
        )*
        /// Every beiming_r3d plugin, in the order Engine::new installs them.
        pub struct BeimingR3dPlugins;
        impl PluginGroup for BeimingR3dPlugins {
            fn build(self) -> PluginGroupBuilder {
                PluginGroupBuilder::start::<Self>().add(FramePlugin)$(.add($name))*
            }
        }
    };
}

beiming_r3d_plugin! {
    VolumetricFogPlugin: crate::scene3d::install_fog_shader, "Volumetric fog's shader, its dither seeded from the film frame (scene3d.rs).";
    DepthOfFieldPlugin: crate::dof::install, "Bevy's depth of field, keeping the frame's alpha (dof.rs).";
    EffectStackPlugin: crate::effect_stack::install, "The effect stack (a <Grade>'s aberration and vignette), keeping alpha (effect_stack.rs).";
    Bevy019DefaultsPlugin: crate::bevy_api::install_0_19_defaults, "Bevy 0.19's tone curve \"none\" and screen-space transmission, which 0.20 changed (bevy_api.rs).";
    HalfFogPlugin: crate::fog_half::install, "Volumetric fog at a fraction of the frame's resolution, upsampled by depth (fog_half.rs).";
    EnvironmentPlugin: crate::environment::install, "Each panorama's light filtered once (environment.rs).";
    FroxelFogPlugin: crate::froxel::install, "Fog as one medium in a grid along the view (froxel.rs).";
    FroxelGlassPlugin: crate::froxel_glass::install, "Glass seen through froxel fog (froxel_glass.rs).";
    LookPlugin: crate::look::install, "Models drawn as pixel art or the site's grain (look.rs).";
    OutlinePlugin: crate::outline::install, "Ink outlines (outline.rs).";
    SteadyPlugin: beiming_r3d_sys_post::steady::install, "beiming_r3d's temporal filter: each frame jittered and blended with those before it (beiming_r3d-sys-post steady.rs, docs/realism.feature LT12).";
    ComposePlugin: crate::compose::install, "Composition passes: each object's pass mask, read by Look, Outline, Bloom and Grade (compose.rs).";
    Text3dPlugin: crate::text3d::install, "Text in the 3D world: bevy_rich_text3d and its faces (beiming_r3d-sys-text3d).";
    FirePlugin: crate::fire::install, "Flames drawn as volumes (fire.rs).";
    SplatPlugin: crate::splat::install, "Gaussian splats, sorted per frame for the scene camera (beiming_r3d-sys-splat).";
    MeshSequencePlugin: crate::meshseq::install, "Mesh sequences by the frame, glitches on parts (meshseq.rs).";
    Draws2dPlugin: beiming_r3d_sys_sprite::install, "Plugins' 2D drawing brings up the scene's 2D camera (beiming_r3d-sys-sprite's Draws2d).";
    ScreenPlugin: crate::screen::install, "Live pictures on surfaces, drawn as CRTs (screen.rs).";
    GridPlugin: crate::grid::install, "Greybox surfaces: graph paper and outlines (grid.rs).";
    ProcMatPlugin: beiming_r3d_sys_procmat::install, "Procedural surfaces: wood, stone, brick, tiles and the rest, with dust and dirt (systems/procmat).";
    PaintPlugin: crate::paint::install, "The paint and cartoon looks' surfaces (paint.rs).";
    PassesPlugin: crate::passes::install, "Render passes per view (passes.rs).";
    TracedAoPlugin: beiming_r3d_sys_rt::passes, "Traced passes: ambient occlusion, beiming_r3dlism's world probes and the sun's far shadow map (beiming_r3d-sys-rt).";
    GiScreenPlugin: beiming_r3d_sys_gi::install, "beiming_r3dlism's light on screen: each pixel's indirect diffuse from the world cache, read by the main pass (beiming_r3d-sys-gi, BEIMING_R3D_GI=1).";
    VolumePlugin: crate::volume::install, "Simulated smoke, clouds and contrails, raymarched (volume.rs).";
    GrassPlugin: beiming_r3d_sys_grass::install, "Fields of grass, made in tiles as detailed as the camera's distance asks (systems/grass).";
    DetailPlugin: beiming_r3d_sys_lod::install, "Where each part is drawn: levels by distance or size on screen, cross-faded, draw distance and shadows left to a coarser level (beiming_r3d-sys-lod, docs/realism.feature LT21).";
    ShadowOnlyPlugin: crate::shadow_only::install, "Meshes in the shadow maps only (shadow_only.rs).";
    ShadowCatchPlugin: crate::shadow_catch::install, "Surfaces that show only the shadows falling on them (shadow_catch.rs).";
    TintPlugin: beiming_r3d_sys_material::tint::install, "A colour a copy over an <Instances>' surface, three's instanceColor (tint.rs).";
    ToonPlugin: crate::toon::install, "The toon surface and its ink outline's materials (toon.rs).";
    ShaderExtPlugin: crate::shader_ext::install, "Shaders written in TypeScript over the lit standard surface (beiming_r3d-sys-shader).";
    ThreeShaderPlugin: beiming_r3d_sys_three_shader::install, "three.js's shaders: a ShaderMaterial's GLSL (naga) and a node material's WGSL, with three's built-ins (beiming_r3d-sys-three-shader).";
    FramePassPlugin: beiming_r3d_sys_framepass::install, "Full-screen passes written in TypeScript (beiming_r3d-sys-framepass).";
    ComputePlugin: beiming_r3d_sys_compute::install, "Compute shaders written in TypeScript, run before the cameras draw (beiming_r3d-sys-compute).";
    PhaseItemPlugin: beiming_r3d_sys_phase::install, "Your own draws in a camera's opaque phase, as Bevy's custom_phase_item queues one (beiming_r3d-sys-phase).";
    LensPlugin: crate::lens::install, "The camera's lens (Fisheye, LensDistortion), after tone mapping (lens.rs).";
    ParityPlugin: beiming_r3d_sys_parity::install, "The parity probe: a frame's cost and World, written when BEIMING_R3D_PARITY is set (beiming_r3d-sys-parity, docs/control.feature FC0a).";
    CameraCutPlugin: crate::cut::install, "A camera that jumps is a cut: its history starts again and its motion blur waits (cut.rs, RT31).";
    MotionBlurPlugin: crate::motion_blur::install, "Motion blur's frame counter pinned to the frame (motion_blur.rs).";
}

/// The frame's state that beiming_r3d's plugins' systems read (the clock, the frame's rows, the loaded edit, the error), empty
/// until something loads an edit: first in BeimingR3dPlugins, so a plain Bevy App that adds the group runs it with nothing
/// of beiming_r3d's drawn. Engine::new inserts its own over these when it loads.
pub struct FramePlugin;

impl Plugin for FramePlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<beiming_r3d_sys_frame::Clock>().init_resource::<beiming_r3d_sys_frame::Error>().init_resource::<beiming_r3d_sys_frame::FrameRows>();
        if !app.world().contains_resource::<beiming_r3d_sys_frame::Edit>() {
            let prog = beiming_r3d_core_program::ir::Program::default();
            let timeline = beiming_r3d_core_program::timeline::Timeline::new(&prog, &[]).expect("an empty timeline");
            app.insert_resource(beiming_r3d_sys_frame::Edit { prog, timeline: std::sync::Arc::new(timeline), media: Vec::new() });
        }
    }
}

/// The registered Bevy plugins (plugins.rs), stepping by a clock at `fps` frames a second. Nothing when none are.
pub struct RegisteredPlugins {
    pub fps: f64,
}

impl Plugin for RegisteredPlugins {
    fn build(&self, app: &mut App) {
        crate::plugins::install(app, self.fps);
    }
}

/// The systems that move the 3D by the frame's rows, in order: models set up, toon materials over a model's own, then
/// meshes, camera, lights, fog, models, bones, looks, paint, decals and 3D text.
pub fn scene3d_systems() -> ScheduleConfigs<ScheduleSystem> {
    (
        // 2D over the 3D: its camera once there's a part, then each part's place, cell and colour (beiming_r3d-sys-sprite)
        (crate::sprite2d::camera_2d, crate::sprite2d::sync_2d).chain(),
        crate::scene3d::model_setup,
        crate::scene3d::instance_models,
        crate::scene3d::model_shadow_markers,
        crate::scene3d::toon_models,
        // what the frame changes of a covered or shaded model's materials
        (beiming_r3d_sys_material::surface::recover, crate::scene3d::sync_model_shaders).chain(),
        ((crate::scene3d::sync_meshes, crate::scene3d::sync_instances, crate::scene3d::sync_pictures, beiming_r3d_sys_rendermap::sync_render_maps, beiming_r3d_sys_material::swapped::sync_swapped_maps, crate::shader_ext::sync_shaded, beiming_r3d_sys_sampler::arrays::sync_arrays, beiming_r3d_sys_sampler::sync_samplers).chain(), crate::toon::sync_toon, (crate::scene3d::sync_camera, crate::scene3d::sync_post).chain(), crate::motion_blur::sync_motion_blur, (crate::environment::sync_environment, crate::environment::sync_prefiltered, crate::environment::sync_suns).chain(), (crate::scene3d::sync_light_sets, crate::scene3d::sync_lights).chain(), crate::scene3d::sync_fog_volumes, crate::scene3d::sync_fog_dither, crate::scene3d::sync_models, crate::scene3d::sync_morphs, crate::scene3d::sync_attach, crate::grid::grid_models, crate::scene3d::sync_bones, crate::look::sync_frame_look, crate::look::sync_looks, crate::compose::sync_passes, crate::look::sync_flat, crate::paint::sync_paint, crate::decal::sync_decals, crate::text3d::sync_texts).chain(),
        // --clay and --review's clay half: every standard surface grey, after the rows set their colours
        crate::scene3d::clay::clay_materials,
    )
        .chain()
}

/// The 3D moved by the frame's rows each Update (scene3d_systems), in the Scene3dSystems set.
pub struct Scene3dPlugin;

impl Plugin for Scene3dPlugin {
    fn build(&self, app: &mut App) {
        app.add_systems(Update, scene3d_systems().in_set(Scene3dSystems));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_group_holds_every_plugin_and_disables_one_as_bevys_do() {
        let all = BeimingR3dPlugins.build();
        assert!(all.contains::<VolumetricFogPlugin>() && all.contains::<LookPlugin>() && all.contains::<MotionBlurPlugin>());
        let off = BeimingR3dPlugins.build().disable::<LookPlugin>();
        assert!(off.contains::<LookPlugin>() && !off.enabled::<LookPlugin>() && off.enabled::<ToonPlugin>());
    }

    #[test]
    fn the_frame_plugin_gives_a_plain_app_the_state_beiming_r3ds_systems_read() {
        let mut app = App::new();
        app.add_plugins(FramePlugin);
        let w = app.world();
        assert!(w.contains_resource::<beiming_r3d_sys_frame::Clock>() && w.contains_resource::<beiming_r3d_sys_frame::Error>());
        assert!(w.contains_resource::<beiming_r3d_sys_frame::FrameRows>() && w.contains_resource::<beiming_r3d_sys_frame::Edit>());
        assert!(BeimingR3dPlugins.build().enabled::<FramePlugin>());
    }

    #[test]
    fn scene3d_plugin_adds_its_systems_to_update_in_its_set() {
        let mut app = App::new();
        app.add_plugins(Scene3dPlugin);
        let update = app.get_schedule(Update).expect("Update");
        assert!(update.systems_len() >= 21);
        assert!(update.graph().system_sets.contains(Scene3dSystems));
    }
}
