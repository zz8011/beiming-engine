//! Which camera draws the output, frame by frame (docs/rerender.feature RR2). A scene may hold several cameras, each
//! active on a frame or not (<Camera3d is_active>, Bevy's Camera is_active); the first active one in tree order is the
//! piece's. The frame another becomes the piece's is a cut: the camera row's stepped `shot` marks it, and the engine
//! draws that frame as a shot rendered alone draws its first (beiming_r3d-sys-frame's Shots).
use super::*;

/// A frame's parts with its inactive cameras (`active: false`) taken out, and the first left stamped `shot` with its
/// place among all the frame's cameras, when it isn't the first: the shot that frame belongs to. A frame with every
/// camera inactive keeps none, and holds the nearest frame's camera as a frame without one does (filled). One that
/// another draws the whole picture over (`hides`) goes too, and the first left is stamped `over`, which the end checks
/// say: two shots' <Canvas3D>s on one frame are one scene with two cameras, and the first shot's was drawn by neither.
pub fn active_cameras(out: &mut Vec<Item>) {
    let cams: Vec<usize> = (0..out.len()).filter(|k| out[*k].kind == "camera").collect();
    let on: Vec<usize> = cams.iter().copied().filter(|k| !inactive(&out[*k])).collect();
    let seen: Vec<usize> = on.iter().copied().filter(|a| !on.iter().any(|b| hides((*b, &out[*b]), (*a, &out[*a])))).collect();
    if seen.len() == cams.len() {
        return;
    }
    if let Some(first) = seen.first() {
        // its place with those drawn over left out: on the frames after, its shot has the scene to itself
        let shot = cams.iter().filter(|k| seen.contains(k) || !on.contains(k)).position(|k| k == first).unwrap_or(0);
        let props = std::sync::Arc::make_mut(&mut out[*first].props);
        if shot > 0 {
            props.insert("shot".into(), Value::from(shot));
        }
        if seen.len() < on.len() {
            props.insert("over".into(), Value::Bool(true));
        }
    }
    let mut k = 0..;
    out.retain(|i| k.next().is_some_and(|k| i.kind != "camera" || seen.contains(&k)));
}

/// The render target a camera draws into (`None` for the primary output): explicit `target` prop, or a `RenderTarget`
/// `<BevyComponent>` on the camera.
fn render_target_of(i: &Item) -> Option<&Value> {
    if let Some(t) = i.props.get("target").filter(|v| !v.is_null()) {
        return Some(t);
    }
    i.props
        .get("components")
        .and_then(Value::as_array)?
        .iter()
        .find(|c| {
            c.get("type")
                .and_then(Value::as_str)
                .is_some_and(|ty| ty == "RenderTarget" || ty.ends_with("::RenderTarget"))
        })
        .map(|c| c.get("value").unwrap_or(c))
}

/// Whether camera `b` draws the whole picture over camera `a` (each with its place in the frame): later in order, on
/// the same render target and layers, with no viewport, and cleared to a colour nothing shows through.
fn hides((at_b, b): (usize, &Item), (at_a, a): (usize, &Item)) -> bool {
    let order = |i: &Item| n(&i.props, "order", 0.0);
    let through = |c: String| c.len() == 9 && !c.to_ascii_lowercase().ends_with("ff");
    render_target_of(b) == render_target_of(a)
        && (order(b), at_b) > (order(a), at_a)
        && layers_of(&b.props) == layers_of(&a.props)
        && !b.props.contains_key("viewport")
        && !b.props.contains_key("clear")
        && !bg_of(b).is_some_and(through)
}

/// A camera drawing nothing this frame (<Camera3d is_active={false}>).
fn inactive(i: &Item) -> bool {
    i.kind == "camera" && matches!(i.props.get("active"), Some(Value::Bool(false)))
}

/// The camera row's `shot` (`cams`: each frame's piece camera, filled), keyed by step where it changes, so a cut is a
/// key: nothing while the first camera is the piece's throughout.
pub fn shot_column(p: &mut Program, row: &mut BTreeMap<String, V>, id: &str, cams: &[Item]) {
    let shots: Vec<f64> = cams.iter().map(|c| num(&c.props, "shot").unwrap_or(0.0)).collect();
    if shots.iter().all(|s| *s == 0.0) {
        return;
    }
    row.insert("shot".into(), V::N(shots[0]));
    // a key at the first frame and at each cut: a step holds its value until the next key's frame
    let keys = step_keys(&shots);
    if keys.len() > 1 {
        p.keys.insert((id.to_string(), "shot".to_string()), keys);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cam(x: f64, active: Option<bool>) -> Item {
        let mut props = Map::new();
        props.insert("position".into(), serde_json::json!([x, 1.0, 5.0]));
        if let Some(a) = active {
            props.insert("active".into(), Value::Bool(a));
        }
        Item { kind: "camera", props: std::sync::Arc::new(props), shape: None, material: None, at: None, world: bevy::math::Mat4::IDENTITY }
    }

    #[test]
    fn the_first_active_camera_draws_and_says_its_shot() {
        let mut a = vec![cam(0.0, None), cam(1.0, Some(false))];
        active_cameras(&mut a);
        assert_eq!(a.len(), 1);
        assert_eq!(a[0].props.get("shot"), None);
        let mut b = vec![cam(0.0, Some(false)), cam(1.0, None)];
        active_cameras(&mut b);
        assert_eq!(b.len(), 1);
        assert_eq!(b[0].props.get("position"), Some(&serde_json::json!([1.0, 1.0, 5.0])));
        assert_eq!(b[0].props.get("shot"), Some(&Value::from(1)));
        let mut none = vec![cam(0.0, Some(false)), cam(1.0, Some(false))];
        active_cameras(&mut none);
        assert!(none.is_empty());
    }

    #[test]
    fn a_camera_another_draws_over_is_left_out() {
        let with = |x: f64, k: &str, v: Value| {
            let mut c = cam(x, None);
            std::sync::Arc::make_mut(&mut c.props).insert(k.into(), v);
            c
        };
        let left = |mut v: Vec<Item>| {
            active_cameras(&mut v);
            assert!(v.iter().all(|c| !c.props.contains_key("shot")), "not a cut of one scene's cameras");
            v.iter().map(|c| (vec3(&c.props, "position", [0.0; 3])[0], c.props.contains_key("over"))).collect::<Vec<_>>()
        };
        // two shots sharing a frame: the later one's camera
        assert_eq!(left(vec![cam(0.0, None), cam(1.0, None)]), [(1.0, true)]);
        assert_eq!(left(vec![with(0.0, "order", Value::from(1)), cam(1.0, None)]), [(0.0, true)]);
        // a split screen, a pass over the first, another layer's, a clear seen through: both
        for (k, v) in [("viewport", serde_json::json!({"physical_size": [8, 8]})), ("clear", "none".into()), ("layers", serde_json::json!([1])), ("bg", "#00000000".into())] {
            assert_eq!(left(vec![cam(0.0, None), with(1.0, k, v)]), [(0.0, false), (1.0, false)], "{k}");
        }
        assert_eq!(left(vec![cam(0.0, None), cam(1.0, Some(false))]), [(0.0, false)]);
    }

    #[test]
    fn a_cut_is_a_step_key() {
        let frames: Vec<Item> = [0, 0, 0, 1, 1, 0].iter().map(|k| {
            let mut v = vec![cam(0.0, Some(*k == 0)), cam(1.0, Some(*k == 1))];
            active_cameras(&mut v);
            v.remove(0)
        }).collect();
        let (mut p, mut row) = (Program::default(), BTreeMap::new());
        shot_column(&mut p, &mut row, "cam", &frames);
        assert_eq!(row.get("shot"), Some(&V::N(0.0)));
        let keys = &p.keys[&("cam".to_string(), "shot".to_string())];
        assert_eq!(keys.iter().map(|k| (k.0, k.1)).collect::<Vec<_>>(), vec![(0, 0.0), (3, 1.0), (5, 0.0)]);
        // one camera throughout: no column
        let (mut p, mut row) = (Program::default(), BTreeMap::new());
        shot_column(&mut p, &mut row, "cam", &frames[..3]);
        assert!(row.get("shot").is_none() && p.keys.is_empty());
    }

    #[test]
    fn offscreen_target_cameras_never_hide_main_camera_and_same_target_still_occludes() {
        let with = |x: f64, extra: &[(&str, Value)]| {
            let mut c = cam(x, None);
            let p = std::sync::Arc::make_mut(&mut c.props);
            for (k, v) in extra {
                p.insert((*k).into(), v.clone());
            }
            c
        };
        let xs = |mut v: Vec<Item>| {
            active_cameras(&mut v);
            v.iter().map(|c| vec3(&c.props, "position", [0.0; 3])[0]).collect::<Vec<_>>()
        };
        // 1) main camera + offscreen string target camera (not reclassified as rendercam)
        assert_eq!(xs(vec![cam(0.0, None), with(1.0, &[("target", Value::from("render:fbo:64x64")), ("order", Value::from(10))])]), [0.0, 1.0], "string target must not hide main");
        // 2) main camera + offscreen non-string target camera (object/handle target)
        assert_eq!(xs(vec![cam(0.0, None), with(2.0, &[("target", serde_json::json!({"Image": "tex0"})), ("order", Value::from(10))])]), [0.0, 2.0], "non-string target must not hide main");
        // 3) offscreen camera before higher-order main camera: main must not hide offscreen
        assert_eq!(xs(vec![with(3.0, &[("target", serde_json::json!({"Image": "tex0"})), ("order", Value::from(-1))]), with(4.0, &[("order", Value::from(1))])]), [3.0, 4.0], "main must not hide offscreen");
        // 4) camera with RenderTarget BevyComponent must not hide main camera
        assert_eq!(
            xs(vec![
                cam(0.0, None),
                with(5.0, &[("components", serde_json::json!([{"type": "bevy_camera::camera::RenderTarget", "value": {"Image": "tex1"}}]))]),
            ]),
            [0.0, 5.0],
            "RenderTarget component must isolate camera"
        );
        // 5) different offscreen targets both survive; same offscreen target still occludes earlier one
        assert_eq!(
            xs(vec![
                with(6.0, &[("target", Value::from("render:a:64x64"))]),
                with(7.0, &[("target", Value::from("render:b:64x64"))]),
            ]),
            [6.0, 7.0],
            "distinct offscreen targets both survive"
        );
        assert_eq!(
            xs(vec![
                with(8.0, &[("target", Value::from("render:a:64x64"))]),
                with(9.0, &[("target", Value::from("render:a:64x64"))]),
            ]),
            [9.0],
            "same offscreen target still occludes earlier camera"
        );
    }
}
