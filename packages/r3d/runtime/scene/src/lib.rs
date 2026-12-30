//! A composition's 3D (the data-3d elements of beiming_r3d/3d, read by read3d) as beiming_r3d-render rows: camera, lights, meshes,
//! glTF models and pictures in space, with every value that changes from frame to frame keyed on each frame. Rows
//! are matched across frames by identity, not by position in the tree: a part's `name` if it has one, else its
//! kind and shape (or source), counted in tree order. A part missing from some frames gets a `visible` column, so one
//! that appears later (inside a Sequence) shows in play exactly when it shows in a render. Groups compose their
//! transforms into their children's, in world space. The columns are beiming_r3d-render's (runtime/scene3d/src/lib.rs).

use std::collections::BTreeMap;

use bevy::math::{Mat4, Vec3};
use beiming_r3d_core_program::ir::{Program, V};
use serde_json::{Map, Value};

use beiming_r3d_core_scene::*;
pub use beiming_r3d_runtime_look::{camera, column};
use beiming_r3d_runtime_look::*;

// the rows of the kinds placed as a whole (models, panels, decals, plates, fog, fire, splats, mesh sequences, grass)
use beiming_r3d_runtime_kinds::*;
mod parts;
use parts::*;
mod live;
pub use live::{LiveScene, Shot};
pub use beiming_r3d_core_scene::{LIVE_GROUPS, cam_keyed, live_dynamic};
mod fast;

/// The scene-wide parts placed by their parent alone, a camera column or a post effect each: node kind, item kind. An
/// <Atmosphere> is Bevy's procedural sky round the scene, a <Skybox> Bevy's cubemap sky on the camera.
const BY_PARENT: [(&str, &str); 19] = [("AmbientLight", "ambient"), ("Bloom", "bloom"), ("Atmosphere", "atmosphere"), ("Fog", "fog"), ("ToneMapping", "tonemapping"), ("DepthOfField", "dof"), ("Grade", "grade"), ("VolumetricFog", "volfog"), ("Environment", "environment"), ("Skybox", "skybox"),
    ("AmbientOcclusion", "ssao"), ("AntiAliasing", "aa"), ("Shadows", "shadows"), ("Look", "framelook"), ("Outline", "outline"), ("Fisheye", "fisheye"), ("LensDistortion", "distortion"), ("MotionBlur", "mblur"), ("BevyResource", "resource")];

fn walk(n: &Node3, parent: Mat4, out: &mut Vec<Item>) {
    let item = |kind: &'static str, world: Mat4, material: Option<Node3>| Item { kind, props: n.props.clone(), shape: n.shape.clone(), at: n.at.clone(), material, world };
    match &*n.kind {
        "Group" => {
            let w = parent * local(&n.props);
            // a parent entity's own components (<BevyComponent> children of <Entity transform>): an entity at its place
            // carrying them, as a bare <Entity>'s. Its children are placed in it here, not Bevy ChildOf children of it
            if n.kids.iter().any(|k| &*k.kind == "BevyComponent") {
                let mut it = item("entity", w, None);
                bevy_parts(n, &mut it);
                out.push(it);
            }
            let start = out.len();
            for k in n.kids.iter() {
                walk(k, w, out);
            }
            // a group's composition pass (`pass`) is every part's inside it that doesn't name its own
            if let Some(pass) = n.props.get("pass").filter(|v| v.is_string()) {
                for it in out[start..].iter_mut().filter(|it| matches!(it.kind, "mesh" | "model" | "panel" | "text") && !it.props.contains_key("pass")) {
                    std::sync::Arc::make_mut(&mut it.props).insert("pass".into(), pass.clone());
                }
            }
        }
        // <Refinish>: every model inside re-covered (after the model's own MeshStandardMaterial children, which name
        // theirs more closely)
        "Refinish" => {
            let start = out.len();
            for k in n.kids.iter() {
                walk(k, parent, out);
            }
            let Some(Value::Array(given)) = n.props.get("materials") else { return };
            let specs: Vec<Value> = given.iter().filter_map(Value::as_object).map(surface_spec).collect();
            for it in out[start..].iter_mut().filter(|it| it.kind == "model") {
                let p = std::sync::Arc::make_mut(&mut it.props);
                let mut all = match p.remove("surfaces") {
                    Some(Value::Array(own)) => own,
                    _ => Vec::new(),
                };
                all.extend(specs.iter().cloned());
                p.insert("surfaces".into(), Value::Array(all));
            }
        }
        "Mesh" => {
            let w = parent * local(&n.props);
            let mat = n.kids.iter().find(|k| k.kind.ends_with("Material")).cloned();
            let mut it = item("mesh", w, mat);
            // a compiled-in Bevy plugin's components on it (<BevyComponent>), applied through the TypeRegistry
            bevy_parts(n, &mut it);
            out.push(it);
            // a mesh's children (three.js parents meshes to meshes) move with it
            for k in n.kids.iter() {
                walk(k, w, out);
            }
        }
        "Model" => {
            let mut it = item("model", parent * local(&n.props), None);
            bevy_parts(n, &mut it);
            // MeshToonMaterial children: toon surfaces over its glTF materials (all, or the one each names)
            let toons: Vec<Value> = n.kids.iter().filter(|k| &*k.kind == "MeshToonMaterial").map(|k| toon_spec(&k.props, true)).collect();
            if !toons.is_empty() {
                std::sync::Arc::make_mut(&mut it.props).insert("toon".into(), Value::Array(toons));
            }
            // MeshStandardMaterial children: its glTF materials (all, or the one each names) given another colour,
            // texture or finish, the rest of each kept
            // (and its <Lightmap> children, a bake on each glTF mesh one names: beiming_r3d-sys-material's lightmap.rs)
            let mats: Vec<_> = n.kids.iter().filter(|k| matches!(&*k.kind, "MeshStandardMaterial" | "MeshPhysicalMaterial" | "Lightmap")).collect();
            let surfaces: Vec<Value> = mats.iter().map(|k| surface_spec(&k.props)).collect();
            if !surfaces.is_empty() {
                std::sync::Arc::make_mut(&mut it.props).insert("surfaces".into(), Value::Array(surfaces));
            }
            // their shaders (docs/shaders.feature SH2): each over the glTF material it names, or the rest
            let shaders: Vec<Value> = mats.iter().filter_map(|k| {
                let Some(Value::Object(sh)) = k.props.get("shader") else { return None };
                let mut sh = sh.clone();
                if let Some(m) = k.props.get("material") {
                    sh.insert("material".into(), m.clone());
                }
                Some(Value::Object(sh))
            }).collect();
            if !shaders.is_empty() {
                std::sync::Arc::make_mut(&mut it.props).insert("shader".into(), Value::Array(shaders));
            }
            out.push(it)
        }
        // a bare Bevy entity (<Entity>): a Transform, and its <BevyComponent> children through the TypeRegistry
        "Entity" => {
            let mut it = item("entity", parent * local(&n.props), None);
            bevy_parts(n, &mut it);
            out.push(it)
        }
        // a picture in space or a live picture on a quad (<Screen>, beiming_r3d-render screen.rs: a panel with a `screen`
        // column), with its layer key (bevy_parts)
        "ImagePlane" | "Screen" => {
            let mut it = item("panel", parent * local(&n.props), None);
            bevy_parts(n, &mut it);
            out.push(it)
        }
        // a picture pressed onto whatever surface its box crosses (<Decal>: beiming_r3d-render's forward decal, its +y out of the surface)
        "Decal" => out.push(item("decal", parent * local(&n.props), None)),
        // footage behind the 3D, filling the camera's view (<Plate>, <Matchmove>): not moved by groups
        "Plate" => out.push(item("plate", Mat4::IDENTITY, None)),
        "PerspectiveCamera" | "DirectionalLight" | "PointLight" | "SpotLight" | "RectAreaLight" => {
            let kind = match &*n.kind {
                "PerspectiveCamera" if n.props.get("target").is_some_and(Value::is_string) => "rendercam", // into an image (R3F23a)
                "PerspectiveCamera" => "camera",
                "DirectionalLight" => "directional",
                "PointLight" => "point",
                "RectAreaLight" => "rect",
                _ => "spot",
            };
            // the scene's components written inside the camera (<AntiAliasing>, <Grade>) are the scene's all the same
            if kind == "camera" {
                for k in n.kids.iter().filter(|k| &*k.kind != "AmbientLight" && BY_PARENT.iter().any(|(n, _)| *n == &*k.kind)) {
                    walk(k, parent, out);
                }
            }
            let mut it = item(kind, parent, None);
            bevy_parts(n, &mut it);
            out.push(it)
        }
        k if BY_PARENT.iter().any(|(n, _)| *n == k) => out.push(item(BY_PARENT.iter().find(|(n, _)| *n == k).map_or("", |&(_, i)| i), parent, None)),
        // text in the 3D world (<RichText>): a block and its glyphs (beiming_r3d-render's text3d.rs)
        "RichText" => out.push(item("text", parent * local(&n.props), None)),
        "FogVolume" => out.push(item("fogvolume", parent * local(&n.props), None)),
        "Fire" => out.push(item("fire", parent * local(&n.props), None)),
        // a field of grass made by the engine from its grids (<Grass>): grass.rs
        "Grass" => out.push(item("grass", Mat4::IDENTITY, None)),
        "Splat" => out.push(item("splat", parent * local(&n.props), None)),
        // 2D over the 3D (<Sprite>, <Shape2D>): placed in composition px by their own props, not by groups
        "Sprite" => out.push(item("sprite", Mat4::IDENTITY, None)),
        "Shape2D" => out.push(item("shape2d", Mat4::IDENTITY, None)),
        "MeshSequence" => out.push(item("meshseq", parent * local(&n.props), None)),
        // one shader over every lit standard surface left (<SurfaceShader>, docs/shaders.feature SH4)
        "SurfaceShader" => out.push(item("surface_shader", parent, None)),
        // a shader over the frame (<FramePass>, docs/shaders.feature SH6)
        "FramePass" => out.push(item("frame_pass", parent, None)),
        // a compute shader run before the cameras draw (<Compute>, docs/shaders.feature SH10)
        "Compute" => out.push(item("compute", parent, None)),
        _ => {
            for k in n.kids.iter() {
                walk(k, parent, out);
            }
        }
    }
}


/// The <BevyComponent> children of a part (a Mesh, a Model, a light, the camera) onto its item as `components`: Bevy's
/// own reflected components, or a compiled-in plugin's, applied by beiming_r3d-render through the TypeRegistry (plugins.rs).
fn bevy_parts(n: &Node3, it: &mut Item) {
    let mut comps: Vec<Value> = n.kids.iter().filter(|k| &*k.kind == "BevyComponent").map(|k| Value::Object((*k.props).clone())).collect();
    // its source stamp as its layer key (docs/review.feature R2a), a component on the part, not a column its kind reads
    if let Some(key) = beiming_r3d_sys_frame::layer::key_from_props(&n.props) {
        // BEIMING_R3D_HIDE_LAYERS names it: drawn hidden, for the layer pass's oracle (bench/layers; a page element's: page_css)
        if std::env::var("BEIMING_R3D_HIDE_LAYERS").is_ok_and(|h| h.split([',', '\n']).any(|k| k.trim() == key)) {
            comps.push(serde_json::json!({ "type": "bevy_camera::visibility::Visibility", "value": "Hidden" }));
        }
        comps.push(serde_json::json!({ "type": "beiming_r3d_sys_frame::layer::LayerKey", "value": key }));
    }
    if !comps.is_empty() {
        std::sync::Arc::make_mut(&mut it.props).insert("components".into(), Value::Array(comps));
    }
}

/// A scene with a <Compute> whose state carries from frame to frame (a file's images, or buffers of its own), or a camera
/// into a render image (R3F23c: what it drew lasts, a ping-pong's start drawn at frame 0), so a still steps every frame before it (beiming_r3d-runtime-export's scene_frames).
pub fn carries_state(scene: &[Node3]) -> bool {
    scene.iter().any(|n| (&*n.kind == "Compute" && n.props.get("shader").is_some_and(|s| s.get("file").is_some() || s.get("buffers").and_then(Value::as_object).is_some_and(|b| !b.is_empty()))) || (&*n.kind == "PerspectiveCamera" && n.props.get("target").is_some_and(Value::is_string)) || carries_state(&n.kids))
}

/// What a camera's component asks of the ray tracing (SolariLighting with its settings, or the Pathtracer), which is set
/// up once for a whole render, under the name to call it by; its `reset` is a frame's own (a cut starts the history again),
/// and so is a light cache saved or loaded.
fn traced(c: &Value) -> Option<(&'static str, String)> {
    let t = c.get("type").and_then(Value::as_str)?.to_ascii_lowercase();
    if !t.contains("solari") {
        return None;
    }
    let mut c = c.clone();
    if let Some(v) = c.get_mut("value").and_then(Value::as_object_mut) {
        v.retain(|k, _| !matches!(k.as_str(), "reset" | "world_cache_save" | "world_cache_load"));
    }
    Some((if t.contains("pathtracer") { "Pathtracer" } else { "SolariLighting" }, c.to_string()))
}

/// What a render can't do with these frames' parts, said before anything is drawn: which component, which frame, and
/// how to write it instead.
pub fn refusals<'a>(frames: impl Iterator<Item = (i64, &'a [Item])>) -> Result<(), String> {
    let rays = |its: &[Item]| -> Vec<(&'static str, String)> { its.iter().filter(|i| i.kind == "camera").flat_map(|i| i.props.get("components").and_then(Value::as_array).into_iter().flatten()).filter_map(traced).collect() };
    let mut first: Option<Vec<(&'static str, String)>> = None;
    let mut resources: std::collections::BTreeSet<String> = Default::default();
    let mut sources: std::collections::BTreeSet<String> = Default::default();
    // (a frame with nothing 3D on it, a title card's, asks for none of this)
    for (f, its) in frames.filter(|(_, its)| !its.is_empty()) {
        if its.iter().filter(|i| i.kind == "grade").count() > 1 {
            return Err(format!("Grade: two of them on frame {f}, and only one would take; write them as one <Grade> with all their props (two <Canvas3D> on one frame are one scene, so shots that overlap in a cross-fade count together: fade inside one <Canvas3D>, or don't let them overlap)"));
        }
        let now = rays(its);
        let then = first.get_or_insert_with(|| now.clone());
        if let Some((name, _)) = now.iter().find(|r| !then.contains(r)).or_else(|| then.iter().find(|r| !now.contains(r))) {
            return Err(format!("{name}: it comes, goes or changes on frame {f}, and the ray tracing is set up once for a whole render; keep it the same on every frame that has 3D (a shot without it is a film of its own)"));
        }
        let here: std::collections::BTreeSet<String> = its.iter().filter(|i| i.kind == "resource").filter_map(|i| Some(i.props.get("type")?.as_str()?.to_string())).collect();
        if let Some(t) = resources.iter().find(|t| !here.contains(*t)) {
            return Err(format!("BevyResource {t}: it's gone on frame {f}, and a resource once set stays; keep it on every frame with the value that frame wants"));
        }
        resources.extend(here);
        for (id, i) in beiming_r3d_core_scene::ids_of(its, &["frame_pass", "compute", "surface_shader", "grass"]) {
            sources.insert(id);
            // each source is built once and held for the whole render
            if sources.len() > 32 {
                return Err(format!("{}: more than 32 different sources (a grass field: specs) by frame {f}; keep the source (spec) the same and animate its uniforms", match i.kind { "frame_pass" => "FramePass", "compute" => "Compute", "surface_shader" => "SurfaceShader", _ => "Grass" }));
            }
        }
    }
    Ok(())
}

/// What a live render takes only when its 3D opens (it follows the parts, the lights and the post stack's values, not
/// these): a frame where it differs starts the video again from every frame's rows, which hold each frame's own.
pub fn opening_only(its: &[Item]) -> String {
    let mut cameras = 0;
    let mut held: Vec<String> = its.iter().filter_map(|i| {
        let p = |k: &str| i.props.get(k).map_or_else(String::new, Value::to_string);
        Some(match i.kind {
            "framelook" => format!("framelook {:?}", look_fixed(&i.props)),
            "outline" => format!("outline {:?}", outline_fixed(&i.props)),
            "fisheye" | "distortion" => format!("{} {} {}", i.kind, p("mode"), p("edges")),
            "mblur" => format!("mblur {} {}", p("kind"), p("samples")),
            "environment" | "skybox" => format!("{} {}", i.kind, p("background")),
            "frame_pass" | "compute" => {
                let mut sh = i.props.get("shader").cloned().unwrap_or_default();
                if let Some(o) = sh.as_object_mut() {
                    o.remove("uniforms");
                }
                format!("{} {sh}", i.kind)
            }
            "surface_shader" => format!("surface_shader {}", p("shader")),
            "grass" => format!("grass {}", p("spec")),
            "resource" => format!("resource {}", p("type")),
            "camera" => {
                cameras += 1;
                // one after the first holds the place it opened at (LiveScene::open): any change of it
                if cameras > 1 {
                    return Some(format!("camera{cameras} {}", Value::Object((*i.props).clone())));
                }
                let on = i.props.get("components").and_then(Value::as_array).into_iter().flatten().filter_map(|c| traced(c).map(|(_, v)| v).or_else(|| Some(c.get("type")?.as_str()?.to_string())));
                format!("camera {} {}", i.props.contains_key("rotation"), on.collect::<Vec<_>>().join(" "))
            }
            _ => return None,
        })
    }).collect();
    held.sort();
    held.join("\n")
}

/// A frame's scene walked into its parts, each placed in the world.
pub fn items_of(scene: &[Node3]) -> Vec<Item> {
    let mut out = Vec::new();
    for n in scene {
        walk(n, Mat4::IDENTITY, &mut out);
    }
    // the cameras not drawing this frame (<Camera3d is_active={false}>) out, the piece's stamped with its shot (RR2)
    active_cameras(&mut out);
    // a camera's own AmbientLight (<Camera3d>'s <AmbientLight> child, Bevy 0.20's component) lights its view in place of
    // the scene's others (GlobalAmbientLight)
    let own = |i: &Item| i.kind == "ambient" && i.props.get("camera") == Some(&Value::Bool(true));
    if out.iter().any(own) { out.retain(|i| i.kind != "ambient" || own(i)); }
    beiming_r3d_core_review::camera_override(&mut out); // a review's fixed camera in place of the scene's own (BEIMING_R3D_CAMERA)
    out.retain(|i| beiming_r3d_sys_layers::draws_part(std::env::var("BEIMING_R3D_LAYER").ok().as_deref(), i.kind)); // an export's layer (LA2a)
    out
}



/// The lights, meshes, models and pictures in space, as rows, from each frame's parts.
pub fn rows(all: &[Vec<Item>], p: &mut Program) {
    let before = p.spawns.len();
    rows_into_of(all, &Tracks::of(all), p);
    // BEIMING_R3D_SCENE_ROWS=1: the 3D rows printed (what play and render draw), for checking a scene
    if std::env::var_os("BEIMING_R3D_SCENE_ROWS").is_some() {
        for (kind, rows) in p.spawns.iter().filter(|(k, _)| k == "camera").chain(p.spawns[before..].iter()) {
            for r in rows {
                let keyed: Vec<&str> = p.keys.keys().filter(|(id, _)| Some(&V::S(id.clone())) == r.get("id")).map(|(_, c)| c.as_str()).collect();
                eprintln!("3d row {kind}: {r:?} keyed {keyed:?}");
            }
        }
    }
}


/// Each kind group's tracks, worked out once (a live frame worked them out twice: in rows_into and again for its ids)
struct Tracks {
    lights: Vec<Track>,
    meshes: Vec<Track>,
    models: Vec<Track>,
    panels: Vec<Track>,
    decals: Vec<Track>,
    fogs: Vec<Track>,
    fires: Vec<Track>,
    grasses: Vec<Track>,
    splats: Vec<Track>,
    sprites: Vec<Track>,
    shapes2d: Vec<Track>,
    plates: Vec<Track>,
    meshseqs: Vec<Track>,
    entities: Vec<Track>,
    texts: Vec<Track>,
}

impl Tracks {
    fn of(all: &[Vec<Item>]) -> Tracks {
        Tracks {
            lights: tracks_of(all, &["directional", "point", "spot", "rect"]),
            // cut where a part's shape, words, file or size change (SG1): a row keeps its first frame's
            meshes: split_kept(tracks_of(all, &["mesh"])),
            models: split_kept(tracks_of(all, &["model"])),
            panels: split_kept(tracks_of(all, &["panel"])),
            decals: split_kept(tracks_of(all, &["decal"])),
            fogs: split_kept(tracks_of(all, &["fogvolume"])),
            fires: split_kept(tracks_of(all, &["fire"])),
            grasses: split_kept(tracks_of(all, &["grass"])),
            splats: split_kept(tracks_of(all, &["splat"])),
            sprites: tracks_of(all, &["sprite"]),
            shapes2d: tracks_of(all, &["shape2d"]),
            plates: split_kept(tracks_of(all, &["plate"])),
            meshseqs: split_kept(tracks_of(all, &["meshseq"])),
            entities: tracks_of(all, &["entity"]),
            texts: split_kept(tracks_of(all, &["text"])),
        }
    }
}

fn rows_into_of(all: &[Vec<Item>], tr: &Tracks, p: &mut Program) {
    let names = pass_names(all);
    resources(p, all);
    surface_shader_rows(all, p);
    ordered_shader_rows(all, p, "frame_pass");
    ordered_shader_rows(all, p, "compute");
    lights_rows(all, tr, p);
    meshes_rows(tr, &names, p);
    entities_rows(tr, p);
    texts_rows(tr, &names, p);
    models_rows(&tr.models, &names, p);
    panels_rows(&tr.panels, &names, p);
    decals_rows(&tr.decals, p);
    plates_rows(&tr.plates, p);
    fogs_rows(&tr.fogs, p);
    fires_rows(&tr.fires, p);
    // fields of grass (<Grass>): grass.rs
    grass::rows(&tr.grasses, p);
    // gaussian splats (<Splat>): splat.rs
    splat::rows(&tr.splats, p);
    // 2D over the 3D (<Sprite>, <Shape2D>): sprite2d.rs
    beiming_r3d_runtime_scene2d::sprites(&tr.sprites, p);
    beiming_r3d_runtime_scene2d::shapes(&tr.shapes2d, p);
    // baked simulations (<MeshSequence>, <Goo>): meshseq.rs
    meshseq::rows(&tr.meshseqs, p);
    render_cameras(all, &tracks_of(all, &["rendercam"]), p); // cameras into images (R3F23a): beiming_r3d-runtime-look rendercam.rs
}

#[cfg(test)]
mod mid_film {
    use super::*;
    use serde_json::json;

    fn node(kind: &str, props: Value, kids: Vec<Node3>) -> Node3 {
        Node3 { kind: kind.into(), props: std::sync::Arc::new(props.as_object().unwrap().clone()), shape: None, at: None, kids: kids.into() }
    }

    /// A row's column on each frame: its keys where it has them, else its value.
    fn col(p: &Program, id: &str, name: &str, frames: i64) -> Vec<f64> {
        let base = p.spawns.iter().flat_map(|s| &s.1).find(|r| r.get("id") == Some(&V::S(id.into()))).unwrap_or_else(|| panic!("no row {id}"))[name].num();
        let keys = p.keys.get(&(id.to_string(), name.to_string()));
        (0..frames).map(|f| keys.and_then(|k| k.iter().rev().find(|k| k.0 <= f)).map_or(base, |k| k.1)).collect()
    }

    fn made(frames: &[Vec<Node3>]) -> Program {
        let mut p = Program::default();
        rows(&frames.iter().map(|f| items_of(f)).collect::<Vec<_>>(), &mut p);
        p
    }

    fn pass(src: &str) -> Node3 {
        node("FramePass", json!({"shader": {"wgsl": src}, "uniforms": "{\"a\":1}"}), vec![])
    }

    #[test]
    fn what_comes_late_or_goes_is_on_only_on_its_frames() {
        let grass = node("Grass", json!({"spec": {"density": 4}}), vec![]);
        let shader = node("SurfaceShader", json!({"shader": {"wgsl": "s", "uniforms": {"r": 1}}}), vec![]);
        // "late" is written before "early" and comes after it
        let p = made(&[vec![pass("early")], vec![pass("late"), pass("early"), grass.clone(), shader.clone()], vec![pass("late"), grass, shader]]);
        assert_eq!(col(&p, "frame_pass0", "on", 3), [0.0, 1.0, 1.0]);
        assert_eq!(col(&p, "frame_pass1", "on", 3), [1.0, 1.0, 0.0]);
        assert_eq!(col(&p, "grass0", "visible", 3), [0.0, 1.0, 1.0]);
        assert_eq!(col(&p, "surface_shader0", "on", 3), [0.0, 1.0, 1.0]);
        // the same source at another place in the frame is another pass, on for its own frames
        let placed = |at: &str| vec![node("FramePass", json!({"shader": {"wgsl": "s", "at": at}, "uniforms": "{}"}), vec![])];
        let p = made(&[placed("before-tonemap"), placed("after-tonemap")]);
        assert_eq!((col(&p, "frame_pass0", "on", 2), col(&p, "frame_pass1", "on", 2)), (vec![0.0, 1.0], vec![1.0, 0.0]));
    }

    #[test]
    fn a_fog_s_a_fire_s_and_a_lamp_s_values_are_each_frame_s_own() {
        let lamp = |e: Option<&str>| {
            let mut m = node("Mesh", json!({}), vec![node("MeshStandardMaterial", e.map_or(json!({}), |e| json!({"emissive": e})), vec![])]);
            m.shape = Some("box(1,1,1)".into());
            m
        };
        let p = made(&[
            vec![node("FogVolume", json!({"scattering": 0.1, "soft": 0.5}), vec![]), node("Fire", json!({}), vec![]), lamp(None)],
            vec![node("FogVolume", json!({"absorption": 2.0}), vec![]), node("Fire", json!({"opacity": 0.2}), vec![]), lamp(Some("#ff0000"))],
        ]);
        let two = |id: &str, c: &str| col(&p, id, c, 2);
        assert_eq!((two("fog0", "scattering"), two("fog0", "absorption"), two("fog0", "soft")), (vec![0.1, 0.3], vec![0.3, 2.0], vec![0.5, 0.0]));
        assert_eq!(two("fire0", "opacity"), [1.0, 0.2]);
        assert_eq!((two("mesh0", "em_r"), two("mesh0", "em_g")), (vec![0.0, 1.0], vec![0.0, 0.0]));
    }

    #[test]
    fn a_frame_without_an_ambient_light_has_none_on_its_camera() {
        let cam = node("PerspectiveCamera", json!({}), vec![]);
        let light = node("AmbientLight", json!({"intensity": 1.0}), vec![]);
        let all: Vec<Vec<Item>> = [vec![cam.clone()], vec![cam.clone(), light], vec![cam]].iter().map(|f| items_of(f)).collect();
        let (mut p, mut row) = (Program::default(), BTreeMap::from([("id".to_string(), V::S("cam".into()))]));
        beiming_r3d_runtime_look::camera(&all, &[], &mut p, &mut row);
        p.spawns.push(("camera".into(), vec![row]));
        let a = col(&p, "cam", "ambient", 3);
        assert!(a[0] < 0.0 && a[1] > 0.0 && a[2] < 0.0, "{a:?}");
    }

    #[test]
    fn what_is_written_in_the_camera_is_the_scene_s_and_two_grades_are_refused() {
        let aa = node("AntiAliasing", json!({"mode": "none"}), vec![]);
        assert!(items_of(&[node("PerspectiveCamera", json!({}), vec![aa])]).iter().any(|i| i.kind == "aa"));
        let grade = node("Grade", json!({}), vec![]);
        let its = items_of(&[grade.clone(), grade]);
        assert!(refusals(std::iter::once((7, &its[..]))).unwrap_err().contains("frame 7"));
    }

    #[test]
    fn ray_tracing_holds_for_a_whole_render_and_only_its_reset_is_a_frame_s_own() {
        let cam = |c: Vec<(&str, Value)>| items_of(&[node("PerspectiveCamera", json!({}), c.into_iter().map(|(t, v)| node("BevyComponent", json!({"type": t, "value": v}), vec![])).collect())]);
        let said = |a: Vec<Item>, b: Vec<Item>| (refusals([(5, &a[..]), (6, &b[..])].into_iter()).err().unwrap_or_default(), opening_only(&a) == opening_only(&b));
        let (light, path) = ("bevy_solari::realtime::SolariLighting", "bevy_solari::pathtracer::Pathtracer");
        assert_eq!(said(cam(vec![(light, json!({"max_bounces": 3, "reset": false}))]), cam(vec![(light, json!({"max_bounces": 3, "reset": true}))])), (String::new(), true));
        assert_eq!(said(cam(vec![(path, json!({"reset": false}))]), cam(vec![(path, json!({"reset": true}))])), (String::new(), true));
        assert!(said(cam(vec![]), cam(vec![(path, json!({"reset": false}))])).0.starts_with("Pathtracer: it comes, goes or changes on frame 6"));
        assert!(said(cam(vec![(path, json!({"reset": false}))]), cam(vec![])).0.starts_with("Pathtracer: it comes, goes or changes on frame 6"));
        for other in [cam(vec![]), cam(vec![(light, json!({"max_bounces": 1}))])] {
            assert!(said(cam(vec![(light, json!({"max_bounces": 3}))]), other).0.starts_with("SolariLighting: it comes, goes or changes on frame 6"));
        }
        // a light cache's files are a frame's own too: baked on one, read on the rest
        let cache = |load: &str| cam(vec![(light, json!({"world_cache_load": load}))]);
        assert_eq!(said(cache(""), cache("a.bin")), (String::new(), true));
        let set = items_of(&[node("BevyResource", json!({"type": "R", "value": 1}), vec![])]);
        assert!(refusals([(0, &set[..]), (4, &cam(vec![])[..])].into_iter()).unwrap_err().contains("BevyResource R: it's gone on frame 4"));
        // a card with no 3D on it isn't a change: the film goes on, or ends, on one
        assert!(refusals([(0, &set[..]), (4, &[][..])].into_iter()).is_ok());
        assert_eq!(said(cam(vec![(path, json!({"reset": false}))]), vec![]).0, "");
    }

    #[test]
    fn a_mesh_given_a_shader_is_spawned_again() {
        let sig = |mat: Value| beiming_r3d_core_scene::spawn_sig(&items_of(&[node("Mesh", json!({}), vec![node("BoxGeometry", json!({}), vec![]), node("MeshStandardMaterial", mat, vec![])])])[0], false);
        assert_ne!(sig(json!({})), sig(json!({"shader": {"wgsl": "s", "uniforms": {"r": 1}}})));
        assert_eq!(sig(json!({"shader": {"wgsl": "s", "uniforms": {"r": 1}}})), sig(json!({"shader": {"wgsl": "s", "uniforms": {"r": 2}}})));
    }

    #[test]
    fn a_model_is_spawned_again_for_what_it_s_made_from_and_not_for_what_a_frame_changes_on_it() {
        let sig = |props: Value, kids: Vec<Node3>| beiming_r3d_core_scene::spawn_sig(&items_of(&[node("Model", props, kids)])[0], false);
        let paint = |m: Value| vec![node("MeshStandardMaterial", m, vec![])];
        let base = sig(json!({"src": "a.glb", "animation": "walk", "time": 0.1}), paint(json!({"color": "#ff0000"})));
        // its clock, and a colour or finish laid on its materials
        for (props, m) in [(json!({"src": "a.glb", "animation": "walk", "time": 0.5}), json!({"color": "#ff0000"})), (json!({"src": "a.glb", "animation": "walk"}), json!({"color": "#00ff00", "roughness": 0.2, "opacity": 0.5}))] {
            assert_eq!(base, sig(props, paint(m)));
        }
        // another clip, a node hidden, a texture on it, another material named, one more
        assert_ne!(base, sig(json!({"src": "a.glb", "animation": "run"}), paint(json!({"color": "#ff0000"}))));
        assert_ne!(base, sig(json!({"src": "a.glb", "animation": "walk", "hide": ["hat"]}), paint(json!({"color": "#ff0000"}))));
        for m in [json!({"color": "#ff0000", "map": "a.png"}), json!({"color": "#ff0000", "material": "skin"})] {
            assert_ne!(base, sig(json!({"src": "a.glb", "animation": "walk"}), paint(m)));
        }
        assert_ne!(base, sig(json!({"src": "a.glb", "animation": "walk"}), [paint(json!({"color": "#ff0000"})), paint(json!({"material": "b"}))].concat()));
        // toon copies are made over the surfaces once: with them a colour counts
        let toon = |c: &str| [paint(json!({"color": c})), vec![node("MeshToonMaterial", json!({}), vec![])]].concat();
        assert_ne!(sig(json!({"src": "a.glb"}), toon("#ff0000")), sig(json!({"src": "a.glb"}), toon("#00ff00")));
    }

    #[test]
    fn a_hat_is_cut_where_its_head_is_and_worn_on_that_piece() {
        let head = |clip: &str| node("Model", json!({"name": "head", "src": "h.glb", "animation": clip}), vec![]);
        let hat = node("Model", json!({"name": "hat", "src": "c.glb", "attach": {"to": "head", "bone": "top"}}), vec![]);
        let p = made(&[vec![head("nod"), hat.clone()], vec![head("shake"), hat.clone()], vec![head("shake"), hat]]);
        let rows: Vec<_> = p.spawns.iter().filter(|s| s.0 == "model").flat_map(|s| &s.1).collect();
        let word = |r: &BTreeMap<String, V>, k: &str| match r.get(k) { Some(V::S(s)) => s.clone(), _ => String::new() };
        let worn: Vec<(String, String)> = rows.iter().filter(|r| word(r, "name") == "hat").map(|r| (word(r, "id"), word(r, "attach_to"))).collect();
        assert_eq!(worn.len(), 2, "{rows:?}");
        for (hat, on) in worn {
            let on = rows.iter().find(|r| word(r, "id") == on).unwrap();
            assert_eq!(col(&p, &hat, "visible", 3), col(&p, &word(on, "id"), "visible", 3));
        }
    }

    #[test]
    fn a_set_of_copies_is_cut_where_their_number_changes() {
        let set = |n: usize| {
            let mut m = node("Mesh", json!({}), vec![]);
            m.shape = Some("box(1,1,1)".into());
            m.at = Some(Value::from_iter((0..n * 9).map(|i| i % 9 / 6)).to_string().into());
            m
        };
        let p = made(&[vec![set(2)], vec![set(3)], vec![set(3)]]);
        let ids: Vec<String> = p.spawns.iter().filter(|s| s.0 == "mesh").flat_map(|s| &s.1).map(|r| match &r["id"] { V::S(s) => s.clone(), _ => unreachable!() }).collect();
        assert_eq!(ids.iter().map(|id| col(&p, id, "inst_n", 1)).collect::<Vec<_>>(), [[2.0], [3.0]]);
        assert_eq!(ids.iter().map(|id| col(&p, id, "visible", 3)).collect::<Vec<_>>(), [[1.0, 0.0, 0.0], [0.0, 1.0, 1.0]]);
    }

    #[test]
    fn a_live_render_is_outgrown_by_what_it_only_takes_opening() {
        let held = |n: Vec<Node3>| opening_only(&items_of(&n));
        assert_ne!(held(vec![]), held(vec![pass("a")]));
        // an outline's colour, a second camera's place
        let line = |c: &str| vec![node("Outline", json!({"color": c, "width": 2}), vec![])];
        assert_ne!(held(line("#000000")), held(line("#ff0000")));
        let two = |x: f64| vec![node("PerspectiveCamera", json!({}), vec![]), node("PerspectiveCamera", json!({"position": [x, 0, 5], "viewport": {"physical_size": [8, 8]}}), vec![])];
        assert_ne!(held(two(0.0)), held(two(1.0)));
        // the ambient light's colour and the camera's clear are sent each frame
        let sky = |c: &str| vec![node("PerspectiveCamera", json!({"bg": c}), vec![]), node("AmbientLight", json!({"color": c}), vec![])];
        assert_eq!(held(sky("#000000")), held(sky("#ff0000")));
        assert_eq!(held(vec![pass("a")]), held(vec![node("FramePass", json!({"shader": {"wgsl": "a", "uniforms": {"a": 2}}}), vec![])]));
    }
}
