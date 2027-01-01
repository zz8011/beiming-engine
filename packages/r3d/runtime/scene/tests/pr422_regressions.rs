//! PR #422 Slice A regression tests for blockers #2, #7, #8 in `beiming-r3d-runtime-scene`.
//! All live tests enable `BEIMING_R3D_LIVE3D_CHECK=1` so every fast-path frame is verified against the full path.

use beiming_r3d_core_program::eval::Tup;
use beiming_r3d_core_program::ir::{Program, V};
use beiming_r3d_core_scene::{Node3, live_dynamic};
use beiming_r3d_runtime_scene::{LiveScene, Shot, items_of, rows};
use serde_json::{Value, json};
use std::sync::Once;

fn enable_parity_check() {
    static ON: Once = Once::new();
    // SAFETY: every test in this binary sets the same env var once before calling LiveScene::frame.
    ON.call_once(|| unsafe { std::env::set_var("BEIMING_R3D_LIVE3D_CHECK", "1") });
}

fn node(kind: &str, props: Value, shape: Option<&str>, kids: Vec<Node3>) -> Node3 {
    Node3 {
        kind: kind.into(),
        props: std::sync::Arc::new(props.as_object().cloned().unwrap_or_default()),
        shape: shape.map(Into::into),
        at: None,
        kids: kids.into(),
    }
}

fn find_kind<'a>(set: &'a [Tup], kind: &str) -> Option<&'a Tup> {
    set.iter().find(|t| t.kind == kind)
}

/// Blocker #2: A `<Model>` that has no `look` on frame 0 and gains `look` + look options mid-film must emit
/// `look`, `look_px`, `look_edge`, `look_lift`, `look_gain`, `look_theme` and stay identical to the full path.
#[test]
fn mid_film_model_look_triggers_update_and_matches_full_path() {
    enable_parity_check();
    let plain = vec![node("Model", json!({"name": "hero", "src": "/media/hero.glb"}), None, vec![])];
    let with_look = vec![node(
        "Model",
        json!({
            "name": "hero",
            "src": "/media/hero.glb",
            "look": "pixel",
            "pixelSize": 8,
            "edgeColor": "#112233",
            "lift": 0.4,
            "gain": 0.8,
            "theme": "light"
        }),
        None,
        vec![],
    )];
    let updated_look = vec![node(
        "Model",
        json!({
            "name": "hero",
            "src": "/media/hero.glb",
            "look": "pixel",
            "pixelSize": 12,
            "edgeColor": "#445566",
            "lift": 0.5,
            "gain": 0.7,
            "theme": "dark"
        }),
        None,
        vec![],
    )];
    let cleared_look = vec![node(
        "Model",
        json!({"name": "hero", "src": "/media/hero.glb", "look": "none"}),
        None,
        vec![],
    )];

    let mut ls = LiveScene::default();
    ls.open(Shot { scene: &plain, clear: None }, 64, 64, 30.0);
    // Frame 1: unchanged (exercises fast path)
    let _ = ls.frame(Shot { scene: &plain, clear: None });
    // Frame 2: mid-film look appears
    let (set2, gone2) = ls.frame(Shot { scene: &with_look, clear: None });
    assert!(gone2.is_empty(), "look change must not drop model: {gone2:?}");
    let m2 = find_kind(&set2, "model").expect("mid-film <Model look> must emit model update");
    assert!(m2.vals.contains_key("look"), "missing look column: {:?}", m2.vals);
    assert_eq!(m2.vals.get("look_px"), Some(&V::N(8.0)), "missing look_px: {:?}", m2.vals);
    assert_eq!(m2.vals.get("look_edge"), Some(&V::S("#112233".into())), "missing look_edge: {:?}", m2.vals);
    assert_eq!(m2.vals.get("look_lift"), Some(&V::N(0.4)), "missing look_lift: {:?}", m2.vals);
    assert_eq!(m2.vals.get("look_gain"), Some(&V::N(0.8)), "missing look_gain: {:?}", m2.vals);
    assert_eq!(m2.vals.get("look_theme"), Some(&V::S("light".into())), "missing look_theme: {:?}", m2.vals);
    // Frame 3: subsequent look parameter update must not fall back into stale fast path
    let (set3, _) = ls.frame(Shot { scene: &updated_look, clear: None });
    let m3 = find_kind(&set3, "model").expect("subsequent look parameter update must emit");
    assert_eq!(m3.vals.get("look_px"), Some(&V::N(12.0)));
    assert_eq!(m3.vals.get("look_edge"), Some(&V::S("#445566".into())));
    assert_eq!(m3.vals.get("look_theme"), Some(&V::S("dark".into())));
    // Frame 4: clearing look to "none" sends look=0.0
    let (set4, _) = ls.frame(Shot { scene: &cleared_look, clear: None });
    let m4 = find_kind(&set4, "model").expect("clearing look must emit look=0");
    assert_eq!(m4.vals.get("look"), Some(&V::N(0.0)));
}

/// Blocker #8: A `<Model>` gaining `glitch` mid-film and a `<Mesh>` animating `emissive` colour/strength
/// must stay 100% consistent between fast path and full path (`BEIMING_R3D_LIVE3D_CHECK=1`), and `live_dynamic("mesh")`
/// must include `em_r`/`em_g`/`em_b`.
#[test]
fn mid_film_model_glitch_and_mesh_emissive_match_full_path() {
    enable_parity_check();
    let frame_scene = |glitch: Option<Value>, emissive: Option<&str>, power: f64| {
        let mut model_props = json!({"name": "hero", "src": "/media/hero.glb"});
        if let Some(g) = glitch {
            model_props["glitch"] = g;
        }
        let mut mat_props = json!({"color": "#222222"});
        if let Some(e) = emissive {
            mat_props["emissive"] = json!(e);
            mat_props["emissive_nits"] = json!(power);
        }
        vec![
            node("Model", model_props, None, vec![]),
            node("Mesh", json!({"name": "lamp"}), Some("sphere(1)"), vec![node("MeshStandardMaterial", mat_props, None, vec![])]),
        ]
    };

    let mut ls = LiveScene::default();
    let f0 = frame_scene(None, None, 0.0);
    ls.open(Shot { scene: &f0, clear: None }, 64, 64, 30.0);
    // Frame 1: steady
    let _ = ls.frame(Shot { scene: &f0, clear: None });
    // Frame 2: ONLY model gains glitch mid-film (mesh unchanged -> exercises fast path directly)
    let f2 = frame_scene(Some(json!({"explode": 0.5, "jitter": 0.2, "seed": 7})), None, 0.0);
    let (set2, _) = ls.frame(Shot { scene: &f2, clear: None });
    let m2 = find_kind(&set2, "model").expect("mid-film <Model glitch> must emit model update");
    assert_eq!(m2.vals.get("glitch_explode"), Some(&V::N(0.5)));
    assert_eq!(m2.vals.get("glitch_seed"), Some(&V::N(7.0)));
    // Frame 3: ONLY model updates glitch (must not fall back into stale fast path because r.first lacked glitch_seed)
    let f3 = frame_scene(Some(json!({"explode": 0.9, "jitter": 0.4, "seed": 9})), None, 0.0);
    let (set3, _) = ls.frame(Shot { scene: &f3, clear: None });
    let m3 = find_kind(&set3, "model").expect("subsequent glitch update must emit");
    assert_eq!(m3.vals.get("glitch_explode"), Some(&V::N(0.9)));
    assert_eq!(m3.vals.get("glitch_seed"), Some(&V::N(9.0)));
    // Frame 4: mesh turns on emissive red, then switches hue, then intensity, then off
    let f4 = frame_scene(Some(json!({"explode": 0.9, "jitter": 0.4, "seed": 9})), Some("#ff3300"), 2.5);
    let (set4, _) = ls.frame(Shot { scene: &f4, clear: None });
    let lamp4 = find_kind(&set4, "mesh").expect("mesh emissive turn-on must emit");
    assert_eq!(lamp4.vals.get("emissive"), Some(&V::S("#ff3300".into())));
    assert_eq!(lamp4.vals.get("emissive_k"), Some(&V::N(2.5)));
    let f5 = frame_scene(Some(json!({"explode": 0.9, "jitter": 0.4, "seed": 9})), Some("#00ff88"), 2.5);
    let (set5, _) = ls.frame(Shot { scene: &f5, clear: None });
    let lamp5 = find_kind(&set5, "mesh").expect("mesh emissive colour change must emit");
    assert_eq!(lamp5.vals.get("emissive"), Some(&V::S("#00ff88".into())));
    let f6 = frame_scene(Some(json!({"explode": 0.9, "jitter": 0.4, "seed": 9})), Some("#00ff88"), 4.0);
    let (set6, _) = ls.frame(Shot { scene: &f6, clear: None });
    let lamp6 = find_kind(&set6, "mesh").expect("mesh emissive intensity change must emit");
    assert_eq!(lamp6.vals.get("emissive_k"), Some(&V::N(4.0)));
    let f7 = frame_scene(Some(json!({"explode": 0.0, "jitter": 0.0, "seed": 9})), Some("#000000"), 4.0);
    let (set7, _) = ls.frame(Shot { scene: &f7, clear: None });
    let lamp7 = find_kind(&set7, "mesh").expect("mesh emissive turn-off must emit");
    assert_eq!(lamp7.vals.get("emissive"), Some(&V::S("#000000".into())));
    assert_eq!(lamp7.vals.get("emissive_k"), Some(&V::N(0.0)));
    for col in ["em_r", "em_g", "em_b"] {
        assert!(live_dynamic("mesh").contains(&col), "live_dynamic(\"mesh\") missing {col}");
    }
}

/// Blocker #7: Unmounting a non-camera `<BevyComponent>` on `<Mesh>`, `<Model>`, `<DirectionalLight>`, or `<Entity>`
/// while the host stays alive must emit `{"$gone":true}` in live mode (matching multi-frame program mode) without
/// disturbing sibling components that remain mounted.
#[test]
fn non_camera_bevy_component_unmount_emits_gone_in_live_mode_matching_program_mode() {
    enable_parity_check();
    let comp = |ty: &str| node("BevyComponent", json!({"type": ty, "value": {}}), None, vec![]);
    let wireframe = "bevy_pbr::wireframe::Wireframe";
    let no_shadow = "bevy_light::NotShadowCaster";

    let build_scene = |with_wireframe: bool| {
        let mut mesh_kids = vec![node("MeshStandardMaterial", json!({"color": "#ffffff"}), None, vec![])];
        if with_wireframe {
            mesh_kids.push(comp(wireframe));
        }
        mesh_kids.push(comp(no_shadow));
        let opt = |on: bool| if on { vec![comp(wireframe)] } else { vec![] };
        vec![
            node("Mesh", json!({"name": "box"}), Some("box(1,1,1)"), mesh_kids),
            node("Model", json!({"name": "hero", "src": "/media/hero.glb"}), None, opt(with_wireframe)),
            node("DirectionalLight", json!({"name": "sun", "intensity": 1.0}), None, opt(with_wireframe)),
            node("Entity", json!({"name": "marker"}), None, opt(with_wireframe)),
        ]
    };

    let f0 = build_scene(true);
    let f1 = build_scene(false);

    // Reference: multi-frame program mode emits 4 `$gone` rows (one per host) and 0 for NotShadowCaster.
    let mut prog = Program::default();
    rows(&[items_of(&f0), items_of(&f1)], &mut prog);
    let prog_gone: Vec<String> = prog
        .spawns
        .iter()
        .filter(|(k, _)| k == "component")
        .flat_map(|(_, rs)| rs)
        .filter(|r| matches!(r.get("value"), Some(V::S(s)) if s.contains("$gone")))
        .map(|r| match (r.get("target"), r.get("type")) {
            (Some(V::S(t)), Some(V::S(ty))) => format!("{t}:{ty}"),
            _ => String::new(),
        })
        .collect();
    assert_eq!(prog_gone.len(), 4, "program mode baseline should have 4 gone components: {prog_gone:?}");
    assert!(prog_gone.iter().all(|s| s.ends_with(wireframe)), "{prog_gone:?}");

    // Live mode: frame 0 mounts all 4 Wireframes + 1 NotShadowCaster; frame 1 unmounts all 4 Wireframes.
    let mut ls = LiveScene::default();
    ls.open(Shot { scene: &f0, clear: None }, 64, 64, 30.0);
    let (set1, _) = ls.frame(Shot { scene: &f1, clear: None });
    let live_gone: Vec<&Tup> = set1
        .iter()
        .filter(|t| t.kind == "component" && matches!(t.vals.get("value"), Some(V::S(s)) if s.contains("$gone")))
        .collect();
    assert_eq!(
        live_gone.len(),
        4,
        "live mode must emit $gone for all 4 unmounted non-camera BevyComponents (got {live_gone:?}; all={set1:?})"
    );
    // Sibling NotShadowCaster on mesh0 must NOT be touched or marked $gone
    assert!(
        set1.iter().all(|t| !(t.kind == "component" && t.id.contains(no_shadow))),
        "sibling kept component NotShadowCaster must stay untouched: {set1:?}"
    );
    // Frame 2: steady unmounted frame (fast path parity check) must emit nothing for the gone components
    let (set2, _) = ls.frame(Shot { scene: &f1, clear: None });
    assert!(
        set2.iter().all(|t| t.kind != "component"),
        "already-gone components must not re-emit on steady frame: {set2:?}"
    );
    // Frame 3: re-mounting Wireframe sends back value "{}" for all 4 hosts
    let (set3, _) = ls.frame(Shot { scene: &f0, clear: None });
    let remounted: Vec<&Tup> = set3
        .iter()
        .filter(|t| t.kind == "component" && t.vals.get("value") == Some(&V::S("{}".into())))
        .collect();
    assert_eq!(remounted.len(), 4, "re-mounting Wireframe must re-emit value on all 4 hosts: {set3:?}");
}
