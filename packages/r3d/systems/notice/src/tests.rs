use super::*;
use bevy::math::{Mat4, Vec3};
use serde_json::json;

fn cam(eye: [f32; 3], at: [f32; 3], fov: f32) -> Cam {
    let props = json!({"position": eye, "lookAt": at, "fov": fov}).as_object().unwrap().clone();
    camera(&[Item { kind: "camera", props: std::sync::Arc::new(props), shape: None, at: None, material: None, world: Mat4::IDENTITY }]).unwrap()
}

/// A box's twelve triangles.
fn cube(c: Vec3, s: Vec3) -> Vec<[Vec3; 3]> {
    let h = s / 2.0;
    let p = |x: f32, y: f32, z: f32| c + Vec3::new(x * h.x, y * h.y, z * h.z);
    let quads = [
        [p(-1., -1., 1.), p(1., -1., 1.), p(1., 1., 1.), p(-1., 1., 1.)],
        [p(1., -1., -1.), p(-1., -1., -1.), p(-1., 1., -1.), p(1., 1., -1.)],
        [p(-1., 1., 1.), p(1., 1., 1.), p(1., 1., -1.), p(-1., 1., -1.)],
        [p(-1., -1., -1.), p(1., -1., -1.), p(1., -1., 1.), p(-1., -1., 1.)],
        [p(1., -1., 1.), p(1., -1., -1.), p(1., 1., -1.), p(1., 1., 1.)],
        [p(-1., -1., -1.), p(-1., -1., 1.), p(-1., 1., 1.), p(-1., 1., -1.)],
    ];
    quads.iter().flat_map(|q| [[q[0], q[1], q[2]], [q[0], q[2], q[3]]]).collect()
}

/// A room: a floor slab, a wall at z = -2 and a table, with a mug on the table.
fn room() -> Scene {
    let mut t = cube(Vec3::new(0.0, -0.05, 0.0), Vec3::new(6.0, 0.1, 6.0));
    t.extend(cube(Vec3::new(0.0, 1.25, -2.05), Vec3::new(6.0, 2.5, 0.1)));
    t.extend(cube(Vec3::new(0.0, 0.725, 0.0), Vec3::new(1.2, 0.05, 0.8)));
    Scene::new(t)
}

#[test]
fn rays_stop_at_parts() {
    let s = room();
    // through the wall
    assert!(s.blocked(Vec3::new(0.0, 1.0, -3.0), Vec3::new(0.0, 1.0, 2.0), 0.003));
    // over the table, in the open
    assert!(!s.blocked(Vec3::new(0.0, 1.0, -1.5), Vec3::new(0.0, 1.0, 2.0), 0.003));
    // from the table's top straight up
    assert!(!s.blocked(Vec3::new(0.0, 0.751, 0.0), Vec3::new(0.0, 2.0, 0.0), 0.003));
    // from under the table, up through it
    assert!(s.blocked(Vec3::new(0.0, 0.5, 0.0), Vec3::new(0.0, 2.0, 0.0), 0.003));
}

fn floats(name: &str, gap: f64, c: [f32; 3]) -> Value {
    let (lo, hi) = ([c[0] - 0.04, c[1], c[2] - 0.04], [c[0] + 0.04, c[1] + 0.1, c[2] + 0.04]);
    json!({"part": name, "check": "floats", "level": "error", "on": "table", "gap": gap, "at": [c[0], c[1] - gap as f32, c[2]], "box": {"min": lo, "max": hi}, "says": format!("{name} floats")})
}

#[test]
fn a_gap_in_view_is_a_fault_and_one_out_of_it_is_not() {
    let s = room();
    let m = Model::prior();
    let near = [cam([0.0, 1.2, 1.0], [0.0, 0.75, 0.0], 40.0)];
    let far = [cam([0.0, 1.6, 5.0], [0.0, 0.75, 0.0], 40.0)];
    let behind = [cam([0.0, 1.2, -1.0], [0.0, 1.2, -3.0], 40.0)];
    let mug = [floats("mug", 0.004, [0.1, 0.754, 0.1])];
    let j = |c: &[Cam]| judge_in(&mug, &s, c, 1920, 1080, &m).remove(0);
    let (a, b, c) = (j(&near), j(&far), j(&behind));
    assert_eq!(a.seen.shown, 1);
    assert!(a.seen.px > 4.0, "{:?}", a.seen);
    assert!(a.p >= FAULT, "{}", a.p);
    // five metres off it covers under two pixels: still seen, less sure
    assert!(b.seen.px < a.seen.px / 3.0, "{:?}", b.seen);
    assert!(b.p < a.p);
    // the camera turned to the wall: not seen, no fault
    assert_eq!(c.seen.shown, 0);
    assert!(c.p < 0.1, "{}", c.p);
}

#[test]
fn a_zfight_inside_a_wall_is_hidden() {
    let s = room();
    let m = Model::prior();
    let cams = [cam([0.0, 1.4, 1.5], [0.0, 1.0, -2.0], 50.0)];
    // a carpet's edge running under the wall: its faces in the floor's plane, but inside the wall's foot
    let under = json!({"part": "carpet", "into": "walls", "check": "zfight", "level": "error", "area": 0.03, "spots": [[0.5, 0.0, -2.05, 0.0, 1.0, 0.0, 0.03]], "says": "x"});
    // a rug's face in the floor's, out in the room
    let open = json!({"part": "rug", "into": "floor", "check": "zfight", "level": "error", "area": 0.5, "spots": [[1.5, 0.0, -1.0, 0.0, 1.0, 0.0, 0.25], [1.2, 0.0, -1.2, 0.0, 1.0, 0.0, 0.25]], "says": "x"});
    let j = judge_in(&[under, open], &s, &cams, 1920, 1080, &m);
    let by = |n: &str| j.iter().find(|x| x.fault.part == n).unwrap();
    assert_eq!(by("carpet").seen.shown, 0);
    assert!(by("carpet").p < 0.1);
    assert_eq!(by("rug").seen.shown, 1);
    assert!(by("rug").p >= FAULT);
}

#[test]
fn verdicts_teach_it_words() {
    // three maps in the air marked fine, three mugs in the air marked real, all seen alike
    let s = Seen { frames: 4, shown: 4, px: 40.0, near: 1.5, ..Seen::default() };
    let air = |name: &str| {
        let v = json!({"part": name, "check": "air", "level": "error", "box": {"min": [0, 1, 0], "max": [0.3, 1.4, 0.02]}, "says": "x"});
        features(&fault(&v).unwrap(), &s)
    };
    let mut ex = Vec::new();
    for _ in 0..3 {
        let (x, t) = air("r106_map");
        ex.push((x, t, 0.0));
        let (x, t) = air("mug");
        ex.push((x, t, 1.0));
    }
    let m = Model::fit(&ex);
    let (xm, tm) = air("office_map");
    let (xg, tg) = air("mug_b");
    assert!(m.score(&xm, &tm) < 0.5, "{}", m.score(&xm, &tm));
    assert!(m.score(&xg, &tg) > 0.8, "{}", m.score(&xg, &tg));
    // and the model round-trips through its file's JSON
    let back = Model::of_json(&m.to_json()).unwrap();
    assert!((back.score(&xm, &tm) - m.score(&xm, &tm)).abs() < 1e-3);
}

#[test]
fn a_fixed_finding_is_a_real_one() {
    let mut seen = vec![0.0f32; 18];
    seen[1] = 1.0;
    let row = |key: &str, part: &str, into: &str, x: &[f32]| json!({"key": key, "part": part, "into": into, "x": x, "toks": [], "shot": "a"});
    let last = vec![
        row("floats:mug|table", "mug", "table", &seen),
        row("air:lamp|", "lamp", "", &seen),
        // no camera saw this one: its going teaches nothing
        row("floats:cup|table", "cup", "table", &[0.0f32; 18]),
        // a gap that became a mount isn't fixed, only renamed
        row("floats:socks|carpet", "socks", "carpet", &seen),
    ];
    let parts: Vec<String> = ["mug", "table", "cup", "socks", "carpet"].map(String::from).to_vec();
    // the mug's gap is gone, both parts still there; the lamp's finding went with the lamp
    let rows = labels::fixed(&last, &["mounted:socks|carpet".into()], &parts);
    assert_eq!(rows.len(), 1, "{rows:?}");
    assert_eq!(rows[0]["key"], "floats:mug|table");
    assert_eq!(rows[0]["label"], 1);
}

#[test]
fn words_of_names() {
    assert_eq!(features::words("r106_table (its \"table_lam\")"), vec!["table", "lam"]);
    assert_eq!(features::words("/media/props/bed_kit.glb"), vec!["media", "props", "bed", "kit"]);
}

#[test]
fn a_lamp_lifted_against_the_wall_is_a_fault_and_a_picture_is_not() {
    let s = room();
    let m = Model::prior();
    let cams = [cam([0.0, 1.4, 1.5], [0.0, 1.0, -2.0], 50.0)];
    let mounted = |name: &str, y: f32, gap: f64| json!({"part": name, "check": "mounted", "level": "ok", "on": "wall", "gap": gap, "under": "floor",
        "box": {"min": [0.4, y, -2.0], "max": [0.7, y + 0.4, -1.8]}, "says": "x"});
    let j = judge_in(&[mounted("r106_lamp_b", 0.27, 0.27), mounted("r106_picture", 1.2, 1.2)], &s, &cams, 1920, 1080, &m);
    let by = |n: &str| j.iter().find(|x| x.fault.part == n).unwrap();
    assert!(by("r106_lamp_b").p >= FAULT, "{}", by("r106_lamp_b").p);
    assert!(by("r106_picture").p < 0.2, "{}", by("r106_picture").p);
    // and mounted flush on what's under it (no gap) is no candidate
    assert!(fault(&json!({"part": "shelf", "check": "mounted", "level": "ok", "on": "wall", "says": "x"})).is_none());
}

#[test]
fn a_persons_verdict_outranks_a_vision_models() {
    let dir = std::env::temp_dir().join(format!("notice-ask-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("faults.labels.jsonl");
    let x = vec![0.0f32; crate::features::NAMES.len()];
    let rows = [crate::labels::row("air:map|", false, "marked", "shot-tv", &x, &[]), crate::labels::row("air:map|", true, "ask", "shot-tv", &x, &[]), crate::labels::row("air:mug|", true, "ask", "shot-tv", &x, &[])];
    std::fs::write(&file, rows.iter().map(|r| r.to_string()).collect::<Vec<_>>().join("\n")).unwrap();
    let mut ex = crate::labels::examples(&file);
    ex.sort_by(|a, b| a.2.total_cmp(&b.2));
    // the map: Shane's fine stands over the later ask; the mug: only the ask, so it counts
    assert_eq!(ex.iter().map(|e| e.2).collect::<Vec<_>>(), vec![0.0, 1.0]);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn verdicts_all_one_way_teach_words_not_the_line() {
    use crate::model::{Model, PRIOR};
    let n = crate::features::NAMES.len();
    let mut x = vec![0.0f32; n];
    x[0] = 1.0;
    x[1] = 1.0;
    let ex: Vec<(Vec<f32>, Vec<String>, f32)> = (0..15).map(|_| (x.clone(), vec!["seated:carpet".to_string()], 1.0)).collect();
    let m = Model::fit(&ex);
    assert_eq!(m.w, PRIOR, "the weights stay at the prior");
    assert!(m.tokens["seated:carpet"] > 0.0, "the word learns");
    // a finding sharing no word scores as the prior did
    assert_eq!(m.score(&x, &["mounted:fixtures".to_string()]), Model::prior().score(&x, &["mounted:fixtures".to_string()]));
}

#[test]
fn reach_is_the_distance_to_the_nearest_surface() {
    use bevy::math::Vec3;
    // a floor 2 m square at y = 0
    let (a, b, c, d) = (Vec3::new(-1.0, 0.0, -1.0), Vec3::new(1.0, 0.0, -1.0), Vec3::new(1.0, 0.0, 1.0), Vec3::new(-1.0, 0.0, 1.0));
    let floor = crate::Scene::new(vec![[a, b, c], [a, c, d]]);
    let r = floor.reach(Vec3::new(0.1, 0.02, 0.0), 0.06);
    assert!((r - 0.02).abs() < 0.002, "20 mm above the floor read as {r}");
    assert_eq!(floor.reach(Vec3::new(0.0, 0.5, 0.0), 0.06), 0.06, "nothing within the look");
}
