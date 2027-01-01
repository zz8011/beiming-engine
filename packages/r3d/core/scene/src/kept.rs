//! What a part's row keeps from the frame it was spawned in, and the guards that keep a later frame's change from being
//! lost (docs/stage-guards.feature SG1). The engine builds a part's mesh, its words' layout and its surface's maps once,
//! when its row is spawned; a later frame reaches only the columns it takes frame by frame (live_dynamic). So a live
//! scene spawns a part again when one of its kept columns changes (`respawns`), and a render's tracks are cut where a
//! part's kept inputs change (`split_kept`). A Sphere whose radius grows, a RichText whose words change and a Ribbon's
//! newest box each draw as their own frame has them, never as their first frame did. (11-21: every curve of the
//! mobile-ads essay broke into dashes, its counters read "0.0 MB" and its typed lines stopped half-typed.)

use std::hash::{Hash, Hasher};
use std::sync::Arc;

use serde_json::{Map, Value};

use crate::Item;

/// A row missing this many frames is dropped from the engine (its entity, mesh and surface freed) and forgotten: a game
/// that spawns entities with fresh names (`rock-${id}`) would otherwise keep every one it ever made, hidden. Coming back
/// later, it's a new row with the same values, so nothing drawn changes.
pub const LIVE_FORGET: u32 = 240;

/// The kinds a live frame keys column by column (live_dynamic); every other kind is diffed whole.
pub const LIVE_GROUPS: [&str; 5] = ["light", "mesh", "model", "panel", "decal"];

/// A <Model animations>'s keyed columns (its clips' times and weights) and a <Model morphs>'s (its targets' weights).
pub const MIX_COLS: [(&str, &str); 4] = [("mix0_t", "mix0_w"), ("mix1_t", "mix1_w"), ("mix2_t", "mix2_w"), ("mix3_t", "mix3_w")];
pub const GRAPH_COLS: [[&str; 2]; 16] = [["g0_w", "g0_t"], ["g1_w", "g1_t"], ["g2_w", "g2_t"], ["g3_w", "g3_t"], ["g4_w", "g4_t"], ["g5_w", "g5_t"], ["g6_w", "g6_t"], ["g7_w", "g7_t"], ["g8_w", "g8_t"], ["g9_w", "g9_t"], ["g10_w", "g10_t"], ["g11_w", "g11_t"], ["g12_w", "g12_t"], ["g13_w", "g13_t"], ["g14_w", "g14_t"], ["g15_w", "g15_t"]];
/// Up to 64 morph weights a model (Bevy takes 256; a MakeHuman face has 34 expression units).
pub const MORPH_COLS: [&str; 64] = ["morph0", "morph1", "morph2", "morph3", "morph4", "morph5", "morph6", "morph7", "morph8", "morph9", "morph10", "morph11", "morph12", "morph13", "morph14", "morph15", "morph16", "morph17", "morph18", "morph19", "morph20", "morph21", "morph22", "morph23", "morph24", "morph25", "morph26", "morph27", "morph28", "morph29", "morph30", "morph31", "morph32", "morph33", "morph34", "morph35", "morph36", "morph37", "morph38", "morph39", "morph40", "morph41", "morph42", "morph43", "morph44", "morph45", "morph46", "morph47", "morph48", "morph49", "morph50", "morph51", "morph52", "morph53", "morph54", "morph55", "morph56", "morph57", "morph58", "morph59", "morph60", "morph61", "morph62", "morph63"];

/// The columns a frame may change, per kind (what `rows_into` and `camera` key); everything else is the first frame's.
pub fn live_dynamic(kind: &str) -> &'static [&'static str] {
    match kind {
        "light" => &["lux", "lumens", "x", "y", "z", "dir_x", "dir_y", "dir_z", "rot_qx", "rot_qy", "rot_qz", "rot_qw", "inner", "outer", "soft", "range", "radius", "width", "height", "frame_sets", "frame_set_i"],
        "mesh" => &["x", "y", "z", "q_x", "q_y", "q_z", "q_w", "scale_x", "scale_y", "scale_z", "visible", "col_r", "col_g", "col_b", "em_r", "em_g", "em_b", "rough", "metal", "emissive_k", "opacity", "sh_r", "sh_g", "sh_b", "rim_k", "spec_k", "outline_w", "pass", "inst"],
        "model" => &["x", "y", "z", "q_x", "q_y", "q_z", "q_w", "scale_x", "scale_y", "scale_z", "visible", "anim_t", "mix0_t", "mix0_w", "mix1_t", "mix1_w", "mix2_t", "mix2_w", "mix3_t", "mix3_w", "morph0", "morph1", "morph2", "morph3", "morph4", "morph5", "morph6", "morph7", "morph8", "morph9", "morph10", "morph11", "morph12", "morph13", "morph14", "morph15", "morph16", "morph17", "morph18", "morph19", "morph20", "morph21", "morph22", "morph23", "morph24", "morph25", "morph26", "morph27", "morph28", "morph29", "morph30", "morph31", "morph32", "morph33", "morph34", "morph35", "morph36", "morph37", "morph38", "morph39", "morph40", "morph41", "morph42", "morph43", "morph44", "morph45", "morph46", "morph47", "morph48", "morph49", "morph50", "morph51", "morph52", "morph53", "morph54", "morph55", "morph56", "morph57", "morph58", "morph59", "morph60", "morph61", "morph62", "morph63", "g0_w", "g0_t", "g1_w", "g1_t", "g2_w", "g2_t", "g3_w", "g3_t", "g4_w", "g4_t", "g5_w", "g5_t", "g6_w", "g6_t", "g7_w", "g7_t", "g8_w", "g8_t", "g9_w", "g9_t", "g10_w", "g10_t", "g11_w", "g11_t", "g12_w", "g12_t", "g13_w", "g13_t", "g14_w", "g14_t", "g15_w", "g15_t", "look", "glitch_explode", "glitch_scramble", "glitch_jitter", "glitch_snap", "glitch_smear_x", "glitch_smear_y", "glitch_smear_z", "glitch_seed", "cloth_frame", "screen_power", "pass", "inst", "look_px", "look_lift", "look_gain", "look_edge", "look_theme", "surfaces", "shader_u"],
        "panel" => &["x", "y", "z", "q_x", "q_y", "q_z", "q_w", "scale_x", "scale_y", "scale_z", "visible", "screen_power", "screen_bright", "pass", "sheet_frame", "sheet_cols", "sheet_rows", "src"],
        "decal" => &["x", "y", "z", "q_x", "q_y", "q_z", "q_w", "scale_x", "scale_y", "scale_z", "visible", "col_r", "col_g", "col_b", "opacity", "rough", "metal"],
        _ => &[],
    }
}

/// A camera column a render keys when it changes (beiming_r3d-runtime-look camera.rs), which a live frame sends when it does:
/// its place and look, lens, roll (up_*), view window, ambient, sky and environment, aberration, depth of field, motion
/// blur, the paint look and its parts' rotations (*_qx..qw). The rest is the first frame's, as a render's is.
pub fn cam_keyed(k: &str) -> bool {
    // paint_cut: the paint look's worlds, each cut's centre, radius and style moving frame by frame (beiming_r3d-runtime-look paint_cut_rows)
    ["lens_", "mb_", "up_", "view_", "paint_cut"].iter().any(|p| k.starts_with(p))
        || ["_qx", "_qy", "_qz", "_qw"].iter().any(|q| k.ends_with(q))
        || matches!(k, "x" | "y" | "z" | "look_x" | "look_y" | "look_z" | "fov" | "focus" | "ortho" | "ambient" | "ambient_color" | "bg" | "skybox_k" | "env_srcs" | "env_i" | "env_k" | "env_rot" | "sky_k" | "aberration" | "dof_aperture" | "paint_bands" | "paint_grain" | "paint_rag" | "paint_seed")
}

/// What a text block or a glyph takes frame by frame: its placement and whether it shows (text3d's sync_texts,
/// scene3d's sync_meshes; a glyph's colour and fade too, as col_* and opacity).
const PLACED: [&str; 16] = ["x", "y", "z", "q_x", "q_y", "q_z", "q_w", "scale_x", "scale_y", "scale_z", "visible", "pass", "col_r", "col_g", "col_b", "opacity"];

/// A column a part's row keeps from its spawn, so that a change to it needs the part spawned again: not one the engine
/// takes frame by frame (live_dynamic, PLACED), nor its identity. A mesh's and a glyph's colour and a mesh's glow are
/// sent as columns once they change. A shader's uniforms ride in `three` and `shader`, which change on each frame an
/// animated uniform does: those stay with their own fix (frozen uniforms), not a part spawned every frame. A model's
/// kept inputs are its spawn_sig's (its file, its clips' names, its surfaces), which a live scene holds it by. The kinds a row takes whole from its first
/// frame (footage behind the 3D, a splat, a baked sequence, a fog's density texture, a fire's simulation, a field of
/// grass) keep what they are: a plate on another's row kept the old clip (SG2).
pub fn kept_col(kind: &str, col: &str) -> bool {
    if matches!(col, "id" | "name") {
        return false;
    }
    match kind {
        "mesh" => !live_dynamic(kind).contains(&col) && !matches!(col, "color" | "emissive" | "three" | "shader"),
        "panel" | "decal" => !live_dynamic(kind).contains(&col),
        "model" => col == "src",
        "text" => !PLACED.contains(&col),
        "glyph" => matches!(col, "target" | "at" | "span" | "ch"),
        _ => WHOLE.iter().any(|(k, cols, _)| *k == kind && cols.contains(&col)),
    }
}

/// Whether a row's kept columns differ from those its part was spawned with (`first`), so it must be spawned again.
pub fn respawns<T: PartialEq>(kind: &str, first: &std::collections::BTreeMap<String, T>, now: &std::collections::BTreeMap<String, T>) -> bool {
    let differs = |a: &std::collections::BTreeMap<String, T>, b: &std::collections::BTreeMap<String, T>| a.iter().any(|(k, v)| kept_col(kind, k) && b.get(k) != Some(v));
    differs(first, now) || differs(now, first)
}

/// A model's props that it's made from (models_rows): its file and scene, its clip, what it's fixed to, what covers it.
/// Its clips', graph's, morphs' and nodes' names count beside these (spawn_sig); their times, weights and poses are keyed.
const MODEL_KEPT: [&str; 14] = ["src", "scene", "animation", "loop", "attach", "bones", "flat", "hide", "screens", "sampler", "toon", "grid", "shadow", "receiveShadow"];

/// The columns of a model's `surfaces` a frame changes on its materials where they are (beiming_r3d-sys-material surface.rs's
/// recover, which has the same six); any other makes them again.
const RECOVERED: [&str; 6] = ["color", "rough", "metal", "emissive", "emissive_k", "opacity"];

/// A material's props that reach only columns taken frame by frame (colour, roughness, glow, fade, a toon surface's
/// keyed values) or the part's identity (its shader's source: surface_ident), so they never cut a track.
const MAT_LIVE: [&str; 14] = ["color", "roughness", "metalness", "emissive", "emissiveIntensity", "opacity", "shadowColor", "rimIntensity", "highlightIntensity", "outlineWidth", "uniforms", "shader", "vertexShader", "fragmentShader"];
/// A mesh's own props that its row keeps (meshes_rows): shadows, a page on it, its geometry's attributes, its layers.
const MESH_KEPT: [&str; 9] = ["shadow", "castShadow", "receiveShadow", "surface", "material", "driven", "attributes", "compressed", "layers"];
/// A RichText's props that its block keeps (texts_rows): its words, their runs, em, alignment, wrap and surface.
const TEXT_KEPT: [&str; 13] = ["text", "spans", "size", "align", "lineHeight", "maxWidth", "roughness", "metalness", "emissive", "emissiveIntensity", "unlit", "castShadow", "receiveShadow"];

fn hash_value(v: &Value, h: &mut impl Hasher) {
    match v {
        Value::Null => 0u8.hash(h),
        Value::Bool(b) => b.hash(h),
        Value::Number(n) => n.as_f64().unwrap_or(0.0).to_bits().hash(h),
        Value::String(s) => s.hash(h),
        Value::Array(a) => a.iter().for_each(|x| hash_value(x, h)),
        Value::Object(o) => o.iter().for_each(|(k, x)| {
            k.hash(h);
            hash_value(x, h);
        }),
    }
}

/// A shader's spec by its source: its uniforms and buffers are each frame's own (own_uniforms)
fn hash_source(v: &Value, h: &mut impl Hasher) {
    match v {
        Value::Array(a) => a.iter().for_each(|x| hash_source(x, h)),
        Value::Object(o) => o.iter().filter(|(k, _)| !matches!(k.as_str(), "uniforms" | "buffers")).for_each(|(k, x)| {
            k.hash(h);
            hash_source(x, h);
        }),
        _ => hash_value(v, h),
    }
}

fn hash_props(m: &Map<String, Value>, h: &mut impl Hasher, take: impl Fn(&str) -> bool) {
    for (k, v) in m.iter().filter(|(k, _)| take(k)) {
        k.hash(h);
        hash_value(v, h);
    }
}

/// A standard material's maps whose picture a render swaps frame by frame (beiming_r3d-sys-material's SwappedMaps,
/// docs/render-memory.feature RM6): a change of picture keys the map's column instead of cutting the part's track.
/// The packed roughness and metalness maps are one texture made from two pictures, so they still cut.
pub const SWAPPED_MAPS: [(&str, &str); 5] = [("map", "map"), ("normalMap", "normal_map"), ("metallicRoughnessMap", "mr_map"), ("aoMap", "ao_map"), ("emissiveMap", "emissive_map")];

/// Whether a part's standard material takes its pictures frame by frame in a render (SWAPPED_MAPS): a plain
/// standard or physical surface, none of the surfaces built over it (a grid, paint, wear, a procedural pattern, a
/// shader), whose maps are made into their own material once.
pub fn swaps_maps(it: &Item) -> bool {
    let Some(m) = &it.material else { return false };
    matches!(&*m.kind, "MeshStandardMaterial" | "MeshPhysicalMaterial")
        && !["grid", "paint", "wear", "procedural", "shader", "toon"].iter().any(|k| m.props.contains_key(*k))
        && !["shader", "three", "surface"].iter().any(|k| it.props.contains_key(*k))
}

/// How many numbers an <Instances>' placements hold (its data-at's text, unparsed): another count is another set of copies
fn copies_of(it: &Item) -> usize {
    match (&it.at, it.props.get("at")) {
        (Some(t), _) => t.bytes().filter(|b| *b == b',').count() + usize::from(t.contains(|c: char| c.is_ascii_digit())),
        (None, Some(Value::Array(a))) => a.len(),
        _ => 0,
    }
}

/// The names of the models a model is fixed to: the one its `attach` is on, those its `bones` follow.
fn worn_on(it: &Item) -> impl Iterator<Item = &str> {
    let bones = it.props.get("bones").and_then(Value::as_object).into_iter().flat_map(|b| b.values());
    it.props.get("attach").and_then(|a| a.get("to")).into_iter().chain(bones).filter_map(Value::as_str)
}

/// spawn_sig as a render cuts by it (swapped maps left out), with those of the models this one is fixed to on frame `f`
/// taken in: cut where they are, each piece of a hat is on the piece of the man it's drawn with.
fn cut_sig(it: &Item, f: usize, tracks: &[(String, Vec<Option<Item>>)], deep: u8) -> u64 {
    let own = spawn_sig(it, true);
    if it.kind != "model" || deep > 8 || worn_on(it).next().is_none() {
        return own;
    }
    let mut h = std::collections::hash_map::DefaultHasher::new();
    own.hash(&mut h);
    for name in worn_on(it) {
        let on = tracks.iter().filter_map(|(_, t)| t.get(f)?.as_ref()).find(|b| b.props.get("name").and_then(Value::as_str) == Some(name));
        on.map(|b| cut_sig(b, f, tracks, deep + 1)).hash(&mut h);
    }
    h.finish()
}

/// A part's kept inputs as one number: what its row takes from the frame it's spawned in (its shape, its material's
/// maps and modes, its words and their glyphs, a model's file). Two frames of a part with the same number make the
/// same kept columns. With `swapped`, a swapped map's picture is left out (whether it has one still counts), as a
/// render keys it (SWAPPED_MAPS) rather than cutting the part's track for it; without, every picture counts.
pub fn spawn_sig(it: &Item, swapped: bool) -> u64 {
    let mut h = std::collections::hash_map::DefaultHasher::new();
    it.kind.hash(&mut h);
    match it.kind {
        "mesh" => {
            it.shape.hash(&mut h);
            copies_of(it).hash(&mut h);
            // its shader too: the live fast path names parts without it, and drew a late <ExtendedMaterial> unshaded
            crate::surface_ident(it).hash(&mut h);
            if let Some(m) = &it.material {
                m.kind.hash(&mut h);
                let swap = swapped && swaps_maps(it);
                let picture = |k: &str| swap && SWAPPED_MAPS.iter().any(|(p, _)| *p == k) && m.props.get(k).and_then(Value::as_str).is_some_and(|s| !s.starts_with("render:"));
                // a three.js shader's spec is its uniforms and its source, the one keyed and the other its identity
                if &*m.kind != "ThreeShaderMaterial" {
                    hash_props(&m.props, &mut h, |k| !MAT_LIVE.contains(&k) && !picture(k));
                }
                for (p, _) in SWAPPED_MAPS.iter().filter(|(p, _)| picture(p)) {
                    p.hash(&mut h);
                }
            }
            hash_props(&it.props, &mut h, |k| MESH_KEPT.contains(&k));
        }
        "text" => {
            hash_props(&it.props, &mut h, |k| TEXT_KEPT.contains(&k));
            for g in it.props.get("glyphs").and_then(Value::as_array).into_iter().flatten() {
                for k in ["at", "span", "ch"] {
                    hash_value(g.get(k).unwrap_or(&Value::Null), &mut h);
                }
            }
        }
        "model" => {
            copies_of(it).hash(&mut h);
            hash_props(&it.props, &mut h, |k| MODEL_KEPT.contains(&k));
            // toon, graph paper and flat are copies made over its surfaces once: those take a surface whole
            let copied = ["toon", "grid", "flat"].iter().any(|k| it.props.get(*k).is_some_and(|v| *v != Value::Bool(false)));
            for s in it.props.get("surfaces").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_object) {
                1.hash(&mut h);
                hash_props(s, &mut h, |k| copied || !RECOVERED.contains(&k));
            }
            for (list, names) in [("animations", &["clip"][..]), ("graph", &["kind", "clip", "parent", "mask"]), ("morphs", &["target"])] {
                for part in it.props.get(list).and_then(Value::as_array).into_iter().flatten() {
                    names.iter().for_each(|k| hash_value(part.get(k).unwrap_or(&Value::Null), &mut h));
                }
            }
            // its nodes' names and what each is given (its row has a column for that only)
            for (name, part) in it.props.get("nodes").and_then(Value::as_object).into_iter().flatten() {
                name.hash(&mut h);
                part.as_object().into_iter().flat_map(|o| o.keys()).for_each(|k| k.hash(&mut h));
            }
            hash_value(it.props.get("cloth").and_then(|c| c.get("src")).unwrap_or(&Value::Null), &mut h);
            hash_source(it.props.get("shader").unwrap_or(&Value::Null), &mut h);
        }
        // a picture's size and cut, a decal's maps and fade (panels_rows, decals_rows)
        "panel" | "decal" => hash_props(&it.props, &mut h, |k| if it.kind == "panel" { ["width", "height", "shadow", "cutout"] } else { ["src", "normalMap", "fade", "unlit"] }.contains(&k)),
        kind => {
            if let Some((_, _, props)) = WHOLE.iter().find(|(k, ..)| *k == kind) {
                hash_props(&it.props, &mut h, |k| props.contains(&k));
            }
        }
    }
    h.finish()
}

/// Tracks cut where a part's kept inputs change: each run of frames with the same spawn_sig (swapped maps left out) is a track of its own
/// (`ID~1`, `ID~2` after the first), so a render's row never holds one frame's shape or words over another frame's.
pub fn split_kept(tracks: Vec<(String, Vec<Option<Item>>)>) -> Vec<(String, Vec<Option<Item>>)> {
    let mut out = Vec::with_capacity(tracks.len());
    // a part in one frame (every live frame's, a still's) has nothing to cut
    let sigs: Vec<Vec<u64>> = tracks.iter().map(|(_, t)| if t.iter().flatten().nth(1).is_none() { Vec::new() } else { t.iter().enumerate().map(|(f, it)| it.as_ref().map_or(0, |it| cut_sig(it, f, &tracks, 0))).collect() }).collect();
    for ((id, track), sigs) in tracks.into_iter().zip(sigs) {
        if sigs.is_empty() {
            out.push((id, track));
            continue;
        }
        let n = track.len();
        let mut runs: Vec<(u64, Vec<Option<Item>>)> = Vec::new();
        for (i, slot) in track.into_iter().enumerate() {
            let Some(it) = slot else { continue };
            let s = sigs[i];
            if runs.last().is_none_or(|(r, _)| *r != s) {
                runs.push((s, vec![None; n]));
            }
            runs.last_mut().expect("a run was just pushed").1[i] = Some(it);
        }
        out.extend(runs.into_iter().enumerate().map(|(k, (_, t))| (if k == 0 { id.clone() } else { format!("{id}~{k}") }, t)));
    }
    out
}

/// The kinds whose rows take what they are from their first frame: the kind, its row's columns that say it, the props
/// they're made from (plates_rows, fogs_rows, fires_rows, grass.rs, splat.rs, meshseq.rs).
const WHOLE: [(&str, &[&str], &[&str]); 6] = [
    ("plate", &["src", "k1"], &["src", "k1"]),
    ("splat", &["src", "morph_to"], &["src", "morphTo"]),
    ("meshseq", &["src", "map"], &["src", "map"]),
    ("fogvolume", &["density_tex"], &["density_texture"]),
    ("fire", &["sim", "seed", "steps"], &["sim", "seed", "steps"]),
    ("grass", &["grass", "shadow"], &["spec", "shadow"]),
];

/// A mesh's kept inputs as a live scene's row holds them, so a frame on the fast path can tell when one changed (then
/// the full path, which spawns the part again). Its props are held, not copied: held, they are never changed in place
/// (read3d's props_in_place takes only props nobody else holds), so the same Arc is the same props, and only a new
/// one is hashed.
#[derive(Clone)]
pub struct KeptInputs {
    sig: u64,
    props: Arc<Map<String, Value>>,
    mat: Option<Arc<Map<String, Value>>>,
    shape: Option<Arc<str>>,
}

impl KeptInputs {
    /// The number itself: a model whose number changes is spawned again.
    pub fn sig(&self) -> u64 {
        self.sig
    }

    pub fn of(it: &Item) -> KeptInputs {
        KeptInputs { sig: spawn_sig(it, false), props: it.props.clone(), mat: it.material.as_ref().map(|m| m.props.clone()), shape: it.shape.clone() }
    }

    /// Whether `it` has the kept inputs these were taken from; when it has, its props are held from now on.
    pub fn same(&mut self, it: &Item) -> bool {
        let held = |a: &Option<Arc<Map<String, Value>>>, b: Option<&Arc<Map<String, Value>>>| match (a, b) {
            (Some(a), Some(b)) => Arc::ptr_eq(a, b),
            (None, None) => true,
            _ => false,
        };
        if Arc::ptr_eq(&self.props, &it.props) && held(&self.mat, it.material.as_ref().map(|m| &m.props)) && self.shape == it.shape {
            return true;
        }
        // what a model wears or toggles mid-film (surfaces, shader uniforms, look/options, glitch) and any part's pass
        // change go through the full path, which keys those columns
        if spawn_sig(it, false) != self.sig
            || self.props.get("pass") != it.props.get("pass")
            || it.kind == "model"
                && ["surfaces", "shader", "look", "pixelSize", "edgeColor", "lift", "gain", "theme", "glitch"]
                    .iter()
                    .any(|k| self.props.get(*k) != it.props.get(*k))
        {
            return false;
        }
        *self = KeptInputs::of(it);
        true
    }
}
