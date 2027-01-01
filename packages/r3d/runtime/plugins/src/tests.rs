use super::*;

fn app() -> App {
    let mut app = App::new();
    app.register_type::<Transform>().register_type::<Visibility>().register_type::<bevy::light::DirectionalLightShadowMap>();
    app
}

#[test]
fn a_component_from_json_through_the_registry() {
    let mut app = app();
    let w = app.world_mut();
    let e = w.spawn_empty().id();
    // a struct with a default: the fields given, the rest default
    insert_reflect(w, e, "bevy_transform::components::transform::Transform", &json!({"translation": [1.0, 2.0, 3.0]})).unwrap();
    let t = w.get::<Transform>(e).unwrap();
    assert_eq!(t.translation, Vec3::new(1.0, 2.0, 3.0));
    assert_eq!(t.scale, Vec3::ONE);
    // a short path names it too; an enum is its variant's name
    insert_reflect(w, e, "Visibility", &json!("Hidden")).unwrap();
    assert_eq!(*w.get::<Visibility>(e).unwrap(), Visibility::Hidden);
    assert!(insert_reflect(w, e, "no::Such", &json!({})).unwrap_err().contains("no reflected type"));
    assert!(insert_reflect(w, e, "Transform", &json!({"translation": "up"})).is_err());
}

#[test]
fn a_resource_from_json_and_the_schema() {
    let mut app = app();
    let w = app.world_mut();
    insert_reflect_resource(w, "bevy_light::directional_light::DirectionalLightShadowMap", &json!({"size": 512})).unwrap();
    assert_eq!(w.resource::<bevy::light::DirectionalLightShadowMap>().size, 512);
    let s = schema(w, &|p| p.starts_with("bevy_transform::components::transform::Transform"));
    let t = &s["types"]["bevy_transform::components::transform::Transform"];
    assert_eq!(t["kind"], "struct");
    assert_eq!(t["component"], true);
    assert_eq!(t["fields"][0]["name"], "translation");
    assert_eq!(t["default"]["scale"], json!([1.0, 1.0, 1.0]));
    // the types its fields reach come along
    assert!(s["types"].get("glam::Vec3").is_some());
}

/// beiming_r3d-render's host methods: world.spawn_entity reads an Entity field by name (a ChildOf naming its parent), a saved
/// world loads back with its references remapped to the new entities, and the diagnostics list entity_count
#[test]
fn world_save_and_load() {
    let mut app = App::new();
    app.add_plugins((MinimalPlugins, bevy::asset::AssetPlugin::default()));
    app.register_type::<Transform>().register_type::<Name>().register_type::<ChildOf>().register_type::<Children>();
    world_methods(&mut app);
    app.update();
    app.update();
    let w = app.world_mut();
    let dad = beiming_r3d_bevy_world::call(w, "world.spawn_entity", json!({"components": {"bevy_ecs::name::Name": "dad"}})).unwrap()["entity"].as_u64().unwrap();
    let kid = beiming_r3d_bevy_world::call(w, "world.spawn_entity", json!({"components": {"bevy_ecs::name::Name": "kid", "bevy_ecs::hierarchy::ChildOf": "dad"}})).unwrap()["entity"].as_u64().unwrap();
    let (dad, kid) = (Entity::from_bits(dad), Entity::from_bits(kid));
    assert_eq!(w.get::<ChildOf>(kid).map(|c| c.parent()), Some(dad));
    let saved = beiming_r3d_bevy_world::call(w, "beiming-r3d/world.save", json!({})).unwrap();
    assert_eq!(saved["entities"].as_object().map(|o| o.len()), Some(2), "{saved}");
    let loaded = beiming_r3d_bevy_world::call(w, "beiming-r3d/world.load", json!({"world": saved})).unwrap();
    let map = loaded["entities"].as_object().unwrap();
    let new = |e: Entity| Entity::from_bits(map[&e.to_bits().to_string()].as_u64().unwrap());
    let (dad2, kid2) = (new(dad), new(kid));
    assert_ne!(dad2, dad);
    assert_eq!(w.get::<Name>(kid2).map(|n| n.as_str()), Some("kid"));
    assert_eq!(w.get::<ChildOf>(kid2).map(|c| c.parent()), Some(dad2), "the loaded kid's parent is the loaded dad");
    let d = beiming_r3d_bevy_world::call(w, "beiming-r3d/diagnostics", json!({})).unwrap();
    assert!(d.get("entity_count").is_some() && d.get("fps").is_some(), "{d}");
}

#[test]
fn keyed_components_land_on_their_frame_forwards_backwards_and_jumping() {
    let mut app = app();
    let w = app.world_mut();
    let (a, b) = (w.spawn_empty().id(), w.spawn_empty().id());
    let ty = "bevy_transform::components::transform::Transform".to_string();
    let at = |x: f64| json!({"translation": [x, 0.0, 0.0]});
    // a keyed every frame 0-8; b at 0 and 5 only: in frame order, as apply_rows leaves them
    let mut rows: Vec<_> = (0..=8).map(|f| (Some(a), ty.clone(), at(f as f64), f)).collect();
    rows.extend([(Some(b), ty.clone(), at(100.0), 0), (Some(b), ty.clone(), at(105.0), 5)]);
    rows.sort_by_key(|r| r.3);
    w.insert_resource(Keyed { rows, ..default() });
    w.insert_resource(Error(None));
    let x = |w: &World, e: Entity| w.get::<Transform>(e).map(|t| t.translation.x);
    for (f, want_a, want_b) in [(0, 0.0, 100.0), (1, 1.0, 100.0), (2, 2.0, 100.0), (6, 6.0, 105.0), (3, 3.0, 100.0), (8, 8.0, 105.0)] {
        w.insert_resource(Clock(f));
        keyed_rows(w);
        assert_eq!((x(w, a), x(w, b)), (Some(want_a), Some(want_b)), "frame {f}");
    }
}

/// A live engine's rows (a fed render to MP4) still take a row held for its frame: the frames' rows only carry values
/// that change, and a `from` row never does, so a rigid body from frame 36 stayed asleep
#[test]
fn a_live_engine_takes_a_row_held_for_its_frame() {
    let mut app = app();
    let w = app.world_mut();
    let a = w.spawn_empty().id();
    let ty = "bevy_transform::components::transform::Transform".to_string();
    w.insert_resource(Keyed { rows: vec![(Some(a), ty, json!({"translation": [7.0, 0.0, 0.0]}), 3)], ..default() });
    w.insert_resource(Error(None));
    let mut fed = FrameRows::default();
    fed.live = Some(vec![]);
    w.insert_resource(fed);
    let x = |w: &World| w.get::<Transform>(a).map(|t| t.translation.x);
    w.insert_resource(Clock(2));
    keyed_rows(w);
    assert_eq!(x(w), None, "not before its frame");
    w.insert_resource(Clock(3));
    keyed_rows(w);
    assert_eq!(x(w), Some(7.0), "on its frame, in a live engine too");
}

/// A `material:` row sets only the fields it gives on the part's own copy of its material (#38): it took the whole
/// StandardMaterial from them, every other field at its default, so a patch of emissive_exposure_weight blacked out the
/// emissive and whitened the base, and a render's frames after the first drew the glowing cube grey
#[test]
fn a_material_row_sets_only_its_fields() {
    let mut app = app();
    app.register_type::<StandardMaterial>();
    let w = app.world_mut();
    let mut mats = Assets::<StandardMaterial>::default();
    let (black, red) = (Color::BLACK, LinearRgba::rgb(1.0, 0.0, 0.0));
    let shared = mats.add(StandardMaterial { base_color: black, emissive: red, ..default() });
    w.insert_resource(mats);
    let e = w.spawn(MeshMaterial3d(shared.clone())).id();
    insert_reflect(w, e, "material:bevy_pbr::pbr_material::StandardMaterial", &json!({"emissive_exposure_weight": 0.5})).unwrap();
    let own = w.get::<MeshMaterial3d<StandardMaterial>>(e).unwrap().0.clone();
    assert_ne!(own, shared, "the part's own copy, not the shared material");
    let m = w.resource::<Assets<StandardMaterial>>().get(&own).unwrap();
    assert_eq!((m.emissive_exposure_weight, m.emissive, m.base_color), (0.5, red, black));
    let err = insert_reflect(w, e, "material:bevy_pbr::pbr_material::StandardMaterial", &json!({"no_such": 1.0})).unwrap_err();
    assert!(err.contains("no field no_such"), "{err}");
}

#[test]
fn only_rows_a_plugin_carries_from_frame_to_frame_need_the_frames_before_a_still_stepped() {
    let row = |kind: &str, vals: &[(&str, V)]| Tup { kind: kind.into(), id: "r".into(), vals: vals.iter().map(|(k, v)| (k.to_string(), v.clone())).collect() };
    let ty = |t: &str| row("component", &[("type", V::S(t.into()))]);
    // a film's rows: parts, lights, a camera and Bevy's own components (#77)
    let film = vec![row("camera", &[]), row("light", &[]), row("mesh", &[]), row("model", &[]), row("panel", &[]), row("entity", &[]), ty("bevy_light::NotShadowCaster"), ty("bevy_post_process::bloom::settings::Bloom"), ty("material:bevy_pbr::pbr_material::StandardMaterial"), ty("three:uniforms")];
    assert!(!steps(&film));
    for more in [ty("avian3d::dynamics::rigid_body::RigidBody"), ty("bevy_hanabi::ParticleEffect"), ty("bevy_animation::AnimationPlayer"), ty("RigidBody"), row("mesh", &[("driven", V::N(1.0))]), row("compute", &[])] {
        let mut rows = film.clone();
        rows.push(more.clone());
        assert!(steps(&rows), "{more:?} needs its frames stepped");
    }
}

/// A load with nothing to step (#77) has a pure clock: its keyed rows land on the frame drawn, not frozen until a step
/// that never comes. A still at frame 200 alone drew none, and a batch's second frame drew the first's (#162)
#[test]
fn a_pure_clock_takes_each_frames_keyed_rows_however_it_was_reached() {
    let mut app = app();
    let w = app.world_mut();
    let a = w.spawn_empty().id();
    let ty = "bevy_transform::components::transform::Transform".to_string();
    let rows = [0, 60, 200].map(|f| (Some(a), ty.clone(), json!({"translation": [f as f64, 0.0, 0.0]}), f)).to_vec();
    w.insert_resource(Keyed { rows, ..default() });
    w.insert_resource(Error(None));
    w.insert_resource(PluginClock { stepped: 0, dt: Duration::from_secs_f64(1.0 / 30.0), advancing: false, steps: 0, pure: true });
    let x = |w: &World| w.get::<Transform>(a).map(|t| t.translation.x);
    for (f, want) in [(200, 200.0), (60, 60.0), (61, 60.0), (200, 200.0), (0, 0.0)] {
        w.insert_resource(Clock(f));
        arm(w);
        keyed_rows(w);
        assert_eq!(x(w), Some(want), "frame {f}");
    }
    // a clock that steps still holds them for its step (a plugin's state needs them on the update it steps)
    w.resource_mut::<PluginClock>().pure = false;
    w.insert_resource(Clock(200));
    arm(w);
    keyed_rows(w);
    assert_eq!(x(w), Some(0.0), "held: 200 isn't the frame after the last stepped");
}

/// A pure clock's Time is the frame's, f / fps, in any order: what globals.time and a shader's animation read (#162)
#[test]
fn a_pure_clocks_time_is_the_frame_drawns() {
    let mut app = App::new();
    app.add_plugins(bevy::time::TimePlugin);
    app.insert_resource(TimeUpdateStrategy::ManualDuration(Duration::ZERO));
    app.add_systems(First, pure_time.after(bevy::time::TimeSystems));
    // what reads Time in Update, after the fixed loop has copied Time<Virtual> back into it
    #[derive(Resource, Default)]
    struct Seen(Vec<(f64, f64)>);
    app.init_resource::<Seen>();
    app.add_systems(Update, |t: Res<Time>, mut s: ResMut<Seen>| s.0.push((t.elapsed_secs_f64(), t.delta_secs_f64())));
    let dt = Duration::from_secs_f64(1.0 / 30.0);
    app.insert_resource(PluginClock { stepped: 0, dt, advancing: false, steps: 0, pure: true });
    fn at(app: &mut App, f: i64) -> (f64, f64) {
        app.insert_resource(Clock(f));
        arm(app.world_mut());
        app.update();
        *app.world().resource::<Seen>().0.last().unwrap()
    }
    let near = |(t, d): (f64, f64), want: (f64, f64)| (t - want.0).abs() < 1e-6 && (d - want.1).abs() < 1e-6;
    let step = 1.0 / 30.0;
    for (f, want) in [(60, (2.0, step)), (60, (2.0, 0.0)), (200, (200.0 / 30.0, step)), (61, (61.0 / 30.0, step)), (0, (0.0, 0.0)), (1, (step, step))] {
        let got = at(&mut app, f);
        assert!(near(got, want), "frame {f}: Time {got:?}, want {want:?}");
    }
    // a clock that steps is left to its steps
    app.world_mut().resource_mut::<PluginClock>().pure = false;
    let held = at(&mut app, 500);
    assert!(held.0 < 1.0, "a stepping clock's Time isn't set to the frame's: {held:?}");
}

/// #182: an Engine's group leaves Bevy's window plugin out in every desktop build, so no App of beiming_r3d's makes an event loop
#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
#[test]
fn an_engine_makes_no_event_loop() {
    let b = group(bevy::app::PluginGroup::build(bevy::DefaultPlugins));
    assert!(b.contains::<bevy::winit::WinitPlugin>(), "bevy_winit is compiled in on the desktop (Cargo.toml)");
    assert!(!b.enabled::<bevy::winit::WinitPlugin>(), "WinitPlugin left in: a second App in the process panics RecreationAttempt");
}

#[derive(Component, Reflect, Default)]
#[reflect(Component)]
struct UncloneableExisting {
    val: u32,
    #[reflect(ignore)]
    _non_clone: std::sync::Mutex<()>,
}

#[derive(Component, Reflect, Default, Clone)]
#[reflect(Component)]
#[require(bevy::camera::Hdr)]
struct NeedsHdrA;

#[derive(Component, Reflect, Default, Clone)]
#[reflect(Component)]
#[require(bevy::camera::Hdr)]
struct NeedsHdrB;

/// Blocker #9: `$gone` in `insert_reflect` must (1) never remove a pre-existing component whose `reflect_clone` fails,
/// and (2) never strip a shared required component (`Hdr`) while another component or `<Grade>` on the entity needs it.
#[test]
fn gone_preserves_uncloneable_existing_component_and_shared_hdr() {
    let mut app = app();
    app.register_type::<UncloneableExisting>()
        .register_type::<NeedsHdrA>()
        .register_type::<NeedsHdrB>();
    let w = app.world_mut();

    // 1) Pre-existing non-cloneable component updated via insert_reflect, then `$gone`: must NOT be removed
    let e1 = w.spawn(UncloneableExisting { val: 42, _non_clone: std::sync::Mutex::new(()) }).id();
    let ty_unclone = std::any::type_name::<UncloneableExisting>();
    // Confirm the test fixture genuinely fails reflect_clone()
    {
        let reg = w.resource::<AppTypeRegistry>().read();
        let rc = registration(&reg, ty_unclone).unwrap().data::<ReflectComponent>().unwrap();
        assert!(rc.reflect(w.entity(e1)).unwrap().reflect_clone().is_err(), "fixture must be non-cloneable");
    }
    insert_reflect(w, e1, ty_unclone, &json!({"val": 99})).unwrap();
    assert_eq!(w.get::<UncloneableExisting>(e1).map(|c| c.val), Some(99));
    insert_reflect(w, e1, ty_unclone, &json!({"$gone": true})).unwrap();
    assert!(
        w.get::<UncloneableExisting>(e1).is_some(),
        "pre-existing non-cloneable component must not be deleted on $gone"
    );

    // 2) Two components sharing required `Hdr`: removing the first must keep `Hdr` for the second
    let e2 = w.spawn_empty().id();
    let ty_a = std::any::type_name::<NeedsHdrA>();
    let ty_b = std::any::type_name::<NeedsHdrB>();
    insert_reflect(w, e2, ty_a, &json!({})).unwrap();
    assert!(w.get::<bevy::camera::Hdr>(e2).is_some(), "NeedsHdrA should bring Hdr");
    insert_reflect(w, e2, ty_b, &json!({})).unwrap();
    insert_reflect(w, e2, ty_a, &json!({"$gone": true})).unwrap();
    assert!(w.get::<NeedsHdrA>(e2).is_none());
    assert!(w.get::<NeedsHdrB>(e2).is_some());
    assert!(w.get::<bevy::camera::Hdr>(e2).is_some(), "Hdr must stay while NeedsHdrB still requires it");
    insert_reflect(w, e2, ty_b, &json!({"$gone": true})).unwrap();
    assert!(w.get::<NeedsHdrB>(e2).is_none());
    assert!(w.get::<bevy::camera::Hdr>(e2).is_none(), "Hdr should be removed once no component requires it");

    // 3) Camera with `<Grade>` (non-default ColorGrading): removing NeedsHdrA must keep `Hdr`
    let e3 = w.spawn_empty().id();
    insert_reflect(w, e3, ty_a, &json!({})).unwrap();
    let mut cg = bevy::render::view::ColorGrading::default();
    cg.global.temperature = 0.25;
    w.entity_mut(e3).insert(cg);
    insert_reflect(w, e3, ty_a, &json!({"$gone": true})).unwrap();
    assert!(w.get::<NeedsHdrA>(e3).is_none());
    assert!(w.get::<bevy::camera::Hdr>(e3).is_some(), "Hdr must stay while <Grade> (ColorGrading) needs it");
}
