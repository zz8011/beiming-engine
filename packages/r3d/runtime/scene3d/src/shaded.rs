//! Shaders over the lit standard surface put on (docs/shaders.feature SH1-SH4; beiming_r3d-sys-shader) once
//! the edit's rows are applied, so a texture's "render:NAME" is the image its camera draws: a mesh row's `shader` (one
//! spec, JSON), a model row's `shader` (a list, each naming the glTF `material` it's for, or none for the rest), and the
//! scene's <SurfaceShader> (a `surface_shader` row) over every lit standard part left, models' meshes included; and the
//! frame's <FramePass>es (frame_pass rows, beiming_r3d-sys-framepass) on the scene's camera, and its <Compute>s (compute rows,
//! beiming_r3d-sys-compute).

use super::*;
use beiming_r3d_sys_shader::{self as shader_ext, OwnSurface, Shaded, ShadedMaterial, ShaderExt};
use std::collections::HashMap;

/// A mesh row's surface shader, until the rows are applied (shade_rows).
#[derive(Component)]
pub struct MeshShader {
    pub id: String,
    pub spec: serde_json::Value,
}

/// The scene's <SurfaceShader>s, built: each row's (one a source), the one on now with its uniforms, and the shaded
/// materials made for it.
#[derive(Resource, Default)]
pub struct SceneShader {
    tracks: Vec<(String, ShaderExt)>,
    now: Option<(usize, String)>,
    made: Made,
}

/// A part the scene's shader is on (not one of its own), so it comes off on a frame without it.
#[derive(Component)]
struct ByScene;

type Made = HashMap<(AssetId<StandardMaterial>, u128), Handle<ShadedMaterial>>;

/// After apply_rows: each new mesh row's shader on, and the scene's built if these rows give one (a load clears the
/// last edit's first).
pub fn shade_rows(world: &mut World, inserted: &[Tup]) -> Result<(), String> {
    world.remove_resource::<shader_ext::own::OwnMade>(); // a load's <Material>s share only among themselves
    let scene = ordered(inserted, "surface_shader");
    if !scene.is_empty() {
        let mut tracks = Vec::new();
        for t in scene {
            tracks.push((t.id.clone(), shader_ext::build(world, &spec(t)?, plugins::image).map_err(|e| format!("SurfaceShader: {e}"))?));
        }
        world.insert_resource(SceneShader { tracks, ..default() });
    }
    shade_meshes(world)?;
    pass_rows(world, inserted)?;
    compute_rows(world, inserted)
}

/// Each mesh row waiting for its shader (MeshShader) given it. A load runs it with the rest of shade_rows; apply_rows
/// runs it after a live frame's or a fed render's rows, so a shaded mesh that first appears after the load gets its
/// shader too. (It ran only when a model spawned, so a shaded part with no model beside it drew its bare standard
/// surface: gambit's gate set after a shot of plain meshes, its street in its own vertex colours, 11-17.)
pub fn shade_meshes(world: &mut World) -> Result<(), String> {
    let todo: Vec<Entity> = world.query_filtered::<Entity, With<MeshShader>>().iter(world).collect();
    if todo.is_empty() {
        return Ok(());
    }
    let mut made = Made::new();
    for e in todo {
        let Some(s) = world.entity_mut(e).take::<MeshShader>() else { continue };
        shader_ext::put(world, e, &s.spec, plugins::image, &mut made).map_err(|err| format!("mesh {}: shader: {err}", s.id))?;
    }
    Ok(())
}

/// Rows of `kind` in the order written (`kind`0 first).
fn ordered<'a>(inserted: &'a [Tup], kind: &str) -> Vec<&'a Tup> {
    let mut rows: Vec<&Tup> = inserted.iter().filter(|t| t.kind == kind).collect();
    rows.sort_by_key(|t| t.id.trim_start_matches(kind).parse::<usize>().unwrap_or(0));
    rows
}

/// The frame's <Compute>s (compute rows) built, in order, as the frame's computes (docs/shaders.feature SH10); a load
/// with none clears the last edit's.
fn compute_rows(world: &mut World, inserted: &[Tup]) -> Result<(), String> {
    let mut list = Vec::new();
    for t in ordered(inserted, "compute") {
        let v = spec(t)?;
        let mut c = beiming_r3d_sys_compute::build(world, &v, &t.id, plugins::image).map_err(|e| format!("Compute: {e}"))?;
        if let Some(w) = c.written.as_mut() {
            let all = |k: &str| beiming_r3d_sys_frame::keyed_all(&t.vals, k);
            beiming_r3d_sys_compute::written::check(w, &all("entry"), &all("bind")).map_err(|e| format!("Compute {}: {e}", t.id))?;
        }
        list.push(c);
    }
    world.get_resource_or_insert_with(beiming_r3d_sys_compute::Computes::default).list = list;
    Ok(())
}

/// A shader row's spec (its `shader` column, JSON).
fn spec(t: &Tup) -> Result<serde_json::Value, String> {
    let Some(V::S(s)) = t.vals.get("shader") else { return Err(format!("{}: a shader needs its source", t.id)) };
    serde_json::from_str(s).map_err(|e| format!("{}: shader: {e}", t.id))
}

/// The frame's <FramePass>es (frame_pass rows, frame_pass0 first) built and put on the scene's camera (docs/shaders.feature
/// SH6), not on a camera drawing into a render:NAME image or a look's composite.
fn pass_rows(world: &mut World, inserted: &[Tup]) -> Result<(), String> {
    let rows = ordered(inserted, "frame_pass");
    if rows.is_empty() {
        return Ok(());
    }
    let mut passes = Vec::new();
    for t in rows {
        let v = spec(t)?;
        let mut pass = beiming_r3d_sys_framepass::build(world, &v, plugins::image).map_err(|e| format!("FramePass: {e}"))?;
        if let Some(w) = pass.written.as_mut() {
            w.id = t.id.clone();
        }
        if let Some(i) = pass.inline.as_mut() {
            i.id = t.id.clone();
        }
        passes.push(pass);
    }
    let cams: Vec<Entity> = world.query_filtered::<(Entity, &Camera), (With<Camera3d>, Without<BareEntity>)>().iter(world).filter(|(_, c)| c.order == 0).map(|(e, _)| e).collect();
    for c in cams {
        beiming_r3d_sys_framepass::put(world, c, passes.clone());
    }
    Ok(())
}

/// A model row's `shader` column: its specs, each with the glTF material it names.
pub fn model_shaders(t: &Tup) -> Result<Vec<(Option<String>, serde_json::Value)>, String> {
    let Some(V::S(s)) = t.vals.get("shader") else { return Ok(Vec::new()) };
    let list: Vec<serde_json::Value> = serde_json::from_str(s).map_err(|e| format!("model {}: shader: {e}", t.id))?;
    Ok(list.into_iter().map(|v| (v.get("material").and_then(serde_json::Value::as_str).map(str::to_string), v)).collect())
}

/// On a model once it's shaded: each spec's shader as built and the materials made with it, and the row's uniforms
/// (`shader_u`) last packed into them.
#[derive(Component)]
pub struct ModelShaders {
    at: String,
    made: Vec<Option<(ShaderExt, Vec<Handle<ShadedMaterial>>)>>,
}

/// Each shaded model's uniforms, the frame's (its row's `shader_u`, a list as long as its `shader`): they were its first
/// frame's, as a mesh's were before own_live.rs.
pub fn sync_model_shaders(frame: Res<FrameRows>, mut models: Query<(Entity, &mut ModelShaders)>, mut mats: ResMut<Assets<ShadedMaterial>>, mut error: ResMut<Error>) {
    for (e, mut m) in &mut models {
        let Some(now) = beiming_r3d_sys_frame::keyed(|c| frame.get(e, c), "shader_u") else { continue };
        if now == m.at {
            continue;
        }
        let given: Vec<Option<serde_json::Map<String, serde_json::Value>>> = serde_json::from_str(&now).unwrap_or_default();
        for (made, given) in m.made.iter_mut().zip(given) {
            let Some((ext, made)) = made else { continue };
            match ext.follow(&given.unwrap_or_default()) {
                Ok(moved) => {
                    for h in made.iter().filter(|_| moved) {
                        if let Some(mut mat) = mats.get_mut(h) {
                            mat.extension = ext.clone();
                        }
                    }
                }
                Err(err) => drop(error.0.get_or_insert(format!("model: shader: {err}"))),
            }
        }
        m.at = now;
    }
}

/// A model's meshes given their shaders once its scene is spawned (after its surfaces and toon, toon_models): each glTF
/// material the spec for its name covers swapped for a shaded one over it, shared materials swapped once. Returns
/// whether it found the meshes.
pub fn shade_model(world: &mut World, root: Entity, specs: &[(Option<String>, serde_json::Value)]) -> Result<bool, String> {
    let mut stack = vec![root];
    let mut found = Vec::new();
    while let Some(x) = stack.pop() {
        if let Some(c) = world.get::<Children>(x) {
            stack.extend(c.iter());
        }
        if world.get::<Mesh3d>(x).is_some() && world.get::<MeshMaterial3d<StandardMaterial>>(x).is_some() {
            found.push((x, world.get::<bevy::gltf::GltfMaterialName>(x).map(|n| n.0.clone())));
        }
    }
    if found.is_empty() {
        return Ok(false);
    }
    let mut built: Vec<Option<(ShaderExt, Vec<Handle<ShadedMaterial>>)>> = vec![None; specs.len()];
    let mut made = Made::new();
    for (x, name) in found {
        let pick = specs.iter().position(|(m, _)| m.is_some() && m.as_deref() == name.as_deref()).or_else(|| specs.iter().position(|(m, _)| m.is_none()));
        let Some(k) = pick else { continue };
        if built[k].is_none() {
            built[k] = Some((shader_ext::build(world, &specs[k].1, plugins::image)?, Vec::new()));
        }
        let Some((ext, mats)) = built[k].as_mut() else { continue };
        shader_ext::shade(world, x, ext, &mut made);
        if let Some(h) = world.get::<MeshMaterial3d<ShadedMaterial>>(x).map(|m| m.0.clone()).filter(|h| !mats.contains(h)) {
            mats.push(h);
        }
    }
    world.entity_mut(root).insert((OwnSurface, ModelShaders { at: String::new(), made: built }));
    Ok(true)
}

/// The scene's <SurfaceShader> over every lit standard part without one of its own, once no model is still putting its
/// own surfaces on: a part under a model that keeps its own (a `flat` or looked one, or one shaded by its own spec) is
/// left, as is an unlit part; both are marked so they aren't looked at again.
pub fn shade_scene(world: &mut World) {
    if !world.contains_resource::<SceneShader>() {
        return;
    }
    let mut models = world.query::<&Model3d>();
    if models.iter(world).any(|m| !m.settled()) {
        return;
    }
    world.resource_scope(|world, mut scene: Mut<SceneShader>| {
        if let Err(e) = follow_scene(world, &mut scene) {
            world.resource_mut::<Error>().0.get_or_insert(format!("SurfaceShader: {e}"));
        }
        shade_parts(world, &mut scene);
    });
}

/// This frame's scene shader from its rows: a part wearing another, or one the frame doesn't have, goes back to its
/// standard material; uniforms that moved are packed into the materials made.
fn follow_scene(world: &mut World, scene: &mut SceneShader) -> Result<(), String> {
    let now = scene.tracks.iter().enumerate().find_map(|(i, (id, _))| {
        let rows = world.get_resource::<FrameRows>();
        let row = rows.and_then(|f| Some((f, f.cols.id.iter().position(|x| x == id)?)));
        let off = row.is_some_and(|(f, r)| f.at(r, "on").is_some_and(|v| !v.truthy()));
        (!off).then(|| (i, row.and_then(|(f, r)| beiming_r3d_sys_frame::keyed(|c| f.at(r, c), "uniforms")).unwrap_or_default()))
    });
    if now == scene.now {
        return Ok(());
    }
    if now.as_ref().map(|n| n.0) != scene.now.as_ref().map(|n| n.0) {
        let worn: Vec<(Entity, Handle<StandardMaterial>)> = world.query_filtered::<(Entity, &Shaded), With<ByScene>>().iter(world).map(|(e, s)| (e, s.std.clone())).collect();
        for (e, std) in worn {
            world.entity_mut(e).remove::<(MeshMaterial3d<ShadedMaterial>, Shaded, OwnSurface, ByScene)>().insert(MeshMaterial3d(std));
        }
        scene.made.clear();
    }
    if let Some((i, uniforms)) = now.as_ref() {
        let given: serde_json::Map<String, serde_json::Value> = if uniforms.is_empty() {
            serde_json::Map::new()
        } else {
            serde_json::from_str(uniforms).map_err(|e| format!("its uniforms: {e}"))?
        };
        let ext = &mut scene.tracks[*i].1;
        if ext.follow(&given)? {
            let mut mats = world.resource_mut::<Assets<ShadedMaterial>>();
            for h in scene.made.values() {
                if let Some(mut m) = mats.get_mut(h) {
                    m.extension = ext.clone();
                }
            }
        }
    }
    scene.now = now;
    Ok(())
}

fn shade_parts(world: &mut World, scene: &mut SceneShader) {
    let Some(&(i, _)) = scene.now.as_ref() else { return };
    let ext = scene.tracks[i].1.clone();
    let mut q = world.query_filtered::<(Entity, &MeshMaterial3d<StandardMaterial>), (With<Mesh3d>, Without<OwnSurface>)>();
    let parts: Vec<(Entity, Handle<StandardMaterial>)> = q.iter(world).map(|(e, m)| (e, m.0.clone())).collect();
    for (e, std) in parts {
        let mut up = world.get::<ChildOf>(e).map(ChildOf::parent);
        let mut own = false;
        while let Some(p) = up {
            if world.get::<OwnSurface>(p).is_some() {
                own = true;
                break;
            }
            up = world.get::<ChildOf>(p).map(ChildOf::parent);
        }
        let Some(unlit) = world.resource::<Assets<StandardMaterial>>().get(&std).map(|m| m.unlit) else { continue };
        if own || unlit {
            world.entity_mut(e).insert(OwnSurface);
            continue;
        }
        if shader_ext::shade(world, e, &ext, &mut scene.made) {
            world.entity_mut(e).insert(ByScene);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use beiming_r3d_core_program::eval::Cols;

    fn frame_rows_with_uniforms(id: &str, uniforms: &str) -> FrameRows {
        let mut fr = FrameRows::default();
        let mut vals = BTreeMap::new();
        if !uniforms.is_empty() {
            vals.insert("uniforms".into(), V::S(uniforms.to_string()));
        }
        fr.set_cols(Cols::from_tups(&[Tup {
            kind: "surface_shader".into(),
            id: id.to_string(),
            vals,
        }]));
        fr
    }

    fn map_k(val: f64) -> serde_json::Map<String, serde_json::Value> {
        serde_json::json!({ "k": val }).as_object().unwrap().clone()
    }

    /// Hardening BE-PR422-P2-4: omitting `uniforms` (`""`) on a subsequent frame must call `ext.follow(&Map::new())`
    /// and reset animated uniform slots back to their initial values instead of leaving stale previous-frame values.
    #[test]
    fn surface_shader_omitted_uniforms_resets_slots_to_initial() {
        let mut world = World::new();
        world.init_resource::<Assets<Shader>>();
        world.init_resource::<Assets<StandardMaterial>>();
        world.init_resource::<Assets<ShadedMaterial>>();

        let spec = serde_json::json!({
            "wgsl": "fn lit(in: VertexOutput, pbr: PbrInput, color: vec4<f32>) -> vec4<f32> { return color * u_k(); }",
            "uniforms": { "k": 1.0 }
        });
        let ext = shader_ext::build(&mut world, &spec, plugins::image).expect("build surface shader");
        let std_handle = world.resource_mut::<Assets<StandardMaterial>>().add(StandardMaterial::default());
        let shaded_handle = world.resource_mut::<Assets<ShadedMaterial>>().add(ShadedMaterial {
            base: StandardMaterial::default(),
            extension: ext.clone(),
        });
        let mut scene = SceneShader {
            tracks: vec![("surface_shader0".into(), ext)],
            now: None,
            made: Made::new(),
        };

        // Frame 0: initial uniform k = 1.0 (then shade_parts populates scene.made)
        world.insert_resource(frame_rows_with_uniforms("surface_shader0", r#"{"k":1.0}"#));
        follow_scene(&mut world, &mut scene).unwrap();
        scene.made.insert((std_handle.id(), 0), shaded_handle.clone());
        assert!(scene.tracks[0].1.slots_for(&map_k(1.0)).unwrap().is_none());

        // Frame 1: animated uniform k = 5.0
        world.insert_resource(frame_rows_with_uniforms("surface_shader0", r#"{"k":5.0}"#));
        follow_scene(&mut world, &mut scene).unwrap();
        assert!(scene.tracks[0].1.slots_for(&map_k(5.0)).unwrap().is_none());
        assert!(
            world
                .resource::<Assets<ShadedMaterial>>()
                .get(&shaded_handle)
                .unwrap()
                .extension
                .slots_for(&map_k(5.0))
                .unwrap()
                .is_none()
        );

        // Frame 2: uniforms omitted ("") -> must reset back to initial k = 1.0
        world.insert_resource(frame_rows_with_uniforms("surface_shader0", ""));
        follow_scene(&mut world, &mut scene).unwrap();
        assert!(
            scene.tracks[0].1.slots_for(&map_k(1.0)).unwrap().is_none(),
            "omitted uniforms must reset ShaderExt slot to initial value"
        );
        assert!(
            world
                .resource::<Assets<ShadedMaterial>>()
                .get(&shaded_handle)
                .unwrap()
                .extension
                .slots_for(&map_k(1.0))
                .unwrap()
                .is_none(),
            "omitted uniforms must propagate reset to Assets<ShadedMaterial>"
        );
    }
}
