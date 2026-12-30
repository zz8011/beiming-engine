//! A sun placed by its own rotation (a Bevy Transform's, as brick-rush's `Transform.fromXyz(2, 8, 6).lookingAt(...)`)
//! keeps that rotation exact on live play's fast rows as on the full rows (docs/playables.feature PA18): the fast path
//! rounded it to 6 decimals, so a sun that never moved was sent again on the first fast frame, and BEIMING_R3D_LIVE3D_CHECK
//! panicked there.
use beiming_r3d_core_scene::Node3;
use beiming_r3d_runtime_scene::{LiveScene, Shot};
use serde_json::{Value, json};

/// A part as a frame's scene hands it on: its kind, props, shape and children
fn part(kind: &str, props: Value, shape: Option<&str>, kids: Vec<Node3>) -> Node3 {
    let props = std::sync::Arc::new(props.as_object().cloned().unwrap_or_default());
    Node3 {
        kind: kind.into(),
        props,
        shape: shape.map(Into::into),
        at: None,
        kids: kids.into(),
    }
}

/// A bulb whose reach, size and shadow's softness a frame changes: the fast rows send them as the full ones do.
#[test]
fn a_bulb_s_reach_and_size_are_the_same_on_both_paths() {
    // SAFETY: both tests in this binary set the same value, before anything reads the environment
    unsafe { std::env::set_var("BEIMING_R3D_LIVE3D_CHECK", "1") };
    let scene = |k: f64| {
        let bulb = json!({ "position": [0, 2, 0], "intensity": 100, "distance": 2.0 * k, "radius": 0.1 * k, "softShadow": 0.2 * k });
        vec![part("PointLight", bulb, None, vec![]), part("Mesh", json!({ "name": "ball" }), Some("sphere(1)"), vec![])]
    };
    let mut ls = LiveScene::default();
    ls.open(Shot { scene: &scene(1.0), clear: None }, 64, 64, 30.0);
    for f in 0..3 {
        let (set, _) = ls.frame(Shot { scene: &scene(1.0), clear: None });
        assert!(f == 0 || set.is_empty(), "frame {f}: a still bulb is not sent again: {set:?}");
    }
    let (set, _) = ls.frame(Shot { scene: &scene(2.0), clear: None });
    let bulb = &set.iter().find(|t| t.kind == "light").expect("the bulb is sent").vals;
    assert_eq!((bulb.get("range"), bulb.get("radius")), (Some(&beiming_r3d_core_program::ir::V::N(4.0)), Some(&beiming_r3d_core_program::ir::V::N(0.2))));
}

fn scene(q: [f64; 4]) -> Vec<Node3> {
    let sun = json!({ "position": [2, 8, 6], "rotation": q, "illuminance": 9600, "shadow_maps_enabled": true });
    let paint = part(
        "MeshStandardMaterial",
        json!({ "color": "#ff6a3d" }),
        None,
        vec![],
    );
    vec![
        part("DirectionalLight", sun, None, vec![]),
        part(
            "Mesh",
            json!({ "name": "brick" }),
            Some("box(1,0.4,0.5)"),
            vec![paint],
        ),
    ]
}

#[test]
fn a_sun_placed_by_its_rotation_is_the_same_on_both_paths() {
    // SAFETY: both tests in this binary set the same value, before anything reads the environment
    unsafe { std::env::set_var("BEIMING_R3D_LIVE3D_CHECK", "1") };
    // looking from (2, 8, 6) at the origin: digits past the sixth decimal
    let q = [
        -0.42470818758010864,
        0.33985114097595215,
        0.17591990530490875,
        0.8204732537269592,
    ];
    let mut ls = LiveScene::default();
    let s = scene(q);
    ls.open(
        Shot {
            scene: &s,
            clear: None,
        },
        64,
        64,
        30.0,
    );
    for f in 0..3 {
        let (set, gone) = ls.frame(Shot {
            scene: &s,
            clear: None,
        });
        assert!(gone.is_empty(), "frame {f}: nothing dropped: {gone:?}");
        assert!(
            set.iter()
                .all(|t| !t.vals.keys().any(|k| k.starts_with("rot_q"))),
            "frame {f}: a still sun is never sent again: {set:?}"
        );
    }
    // a sun that turns sends the part of its rotation that changed, exact
    let q2 = [
        -0.42470818758010864,
        0.3398512,
        0.17591990530490875,
        0.8204732537269592,
    ];
    let s2 = scene(q2);
    let (set, _) = ls.frame(Shot {
        scene: &s2,
        clear: None,
    });
    let sun = set
        .iter()
        .find(|t| t.vals.contains_key("rot_qy"))
        .expect("the turned sun's rotation is sent");
    assert_eq!(
        sun.vals.get("rot_qy"),
        Some(&beiming_r3d_core_program::ir::V::N(q2[1]))
    );
}
