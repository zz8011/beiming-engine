use glam::{Quat, Vec3};
use beiming_raea_sys_body::rig::{Pose, Side, Skeleton, hand_rest, mannequin};
use beiming_raea_sys_body::shape::{Solid, Thing};

use crate::{Clip, Fault, check, clip_of};

fn clip(skel: &Skeleton, poses: Vec<Pose>, held: Option<crate::Held>) -> Clip {
    Clip { skel: skel.clone(), fps: 30.0, poses, held }
}

fn kinds(f: &[Fault]) -> Vec<String> {
    f.iter().map(|f| format!("{}:{}", f.check, f.joint)).collect()
}

use crate::plant::bend;

/// both legs bent like a squat by `a` degrees, the body moved so the left ball stays where it stands at rest
fn squat(skel: &Skeleton, a: f32) -> Pose {
    let mut p = skel.rest();
    for s in Side::BOTH {
        let (t, c) = (skel.joint(&format!("thigh_{}", s.sx())).unwrap(), skel.joint(&format!("calf_{}", s.sx())).unwrap());
        p.turns[t] = bend(skel, t, a);
        p.turns[c] = bend(skel, c, 2.0 * a);
    }
    let ball = skel.joint("ball_l").unwrap();
    let (rest, now) = (skel.fk(&skel.rest()).pos[ball], skel.fk(&p).pos[ball]);
    p.root += rest - now;
    p
}

#[test]
fn a_body_standing_still_has_no_faults() {
    let skel = mannequin();
    let f = check(&clip(&skel, vec![skel.rest(); 12], None));
    assert!(f.is_empty(), "{:?}", kinds(&f));
}

#[test]
fn a_stance_that_folds_once_is_fine_and_one_that_folds_again_buckles() {
    let skel = mannequin();
    let fine: Vec<Pose> = [0.0, 2.0, 4.0, 6.0, 8.0, 10.0, 12.0, 10.0, 8.0, 6.0, 4.0, 2.0, 0.0].iter().map(|&a| squat(&skel, a)).collect();
    let f = check(&clip(&skel, fine, None));
    assert!(f.iter().all(|f| f.check != "buckle" && f.check != "skate"), "{:?}", kinds(&f));
    let buckled: Vec<Pose> = [0.0, 4.0, 8.0, 12.0, 9.0, 5.0, 2.0, 10.0, 3.0, 0.0].iter().map(|&a| squat(&skel, a)).collect();
    let f = check(&clip(&skel, buckled, None));
    let b = f.iter().find(|f| f.check == "buckle").unwrap_or_else(|| panic!("no buckle: {:?}", kinds(&f)));
    assert_eq!(b.peak, 7, "{}", b.says);
    assert!(b.value > 10.0, "{}", b.says);
}

#[test]
fn a_standing_foot_that_slides_skates() {
    let skel = mannequin();
    let poses: Vec<Pose> = (0..10)
        .map(|k| {
            let mut p = skel.rest();
            p.root.x += 0.01 * k as f32;
            p
        })
        .collect();
    let f = check(&clip(&skel, poses, None));
    let s: Vec<&Fault> = f.iter().filter(|f| f.check == "skate").collect();
    assert_eq!(s.len(), 2, "{:?}", kinds(&f));
    assert!((s[0].value - 0.09).abs() < 0.005, "{}", s[0].says);
    assert!(f.iter().all(|f| f.check != "jolt"), "steady motion isn't a jolt: {:?}", kinds(&f));
}

#[test]
fn a_knee_bent_backwards_and_a_pop_are_said() {
    let skel = mannequin();
    let calf = skel.joint("calf_l").unwrap();
    let spine = skel.joint("spine_02").unwrap();
    let mut poses = vec![skel.rest(); 10];
    poses[5].turns[spine] = Quat::from_rotation_y(30f32.to_radians());
    for p in &mut poses[2..4] {
        p.turns[calf] = bend(&skel, calf, -30.0);
    }
    let f = check(&clip(&skel, poses, None));
    let limit = f.iter().find(|f| f.check == "limit" && f.joint == "calf_l").unwrap_or_else(|| panic!("{:?}", kinds(&f)));
    assert_eq!((limit.from, limit.to), (2, 3));
    assert!(f.iter().any(|f| f.check == "jolt" && f.joint == "spine_02" && f.peak == 5), "{:?}", kinds(&f));
}

/// a finger joint turned about its bone's curl axis (positive folds it toward the palm) or about the bone itself
fn finger_turn(skel: &Skeleton, i: usize, curl: f32, twist: f32) -> Quat {
    let j = &skel.joints[i];
    let bone = (j.tail - j.head).normalize();
    let palm = hand_rest(skel, Side::L).unwrap().palm;
    let palm = (palm - bone * palm.dot(bone)).normalize();
    // the curl after the twist (a turn read as swing x twist): twisted about its own bone, then folded
    Quat::from_axis_angle(bone.cross(palm).normalize(), curl.to_radians()) * Quat::from_axis_angle(bone, twist.to_radians())
}

#[test]
fn fingers_bent_back_or_twisted_are_faults_and_a_fist_is_not() {
    let skel = mannequin();
    let mid = skel.finger("index", Side::L).unwrap()[1];
    let curl = |deg: f32, tw: f32| {
        let mut p = skel.rest();
        for f in ["index", "middle", "ring", "pinky"] {
            for &i in &skel.finger(f, Side::L).unwrap() {
                p.turns[i] = finger_turn(&skel, i, deg, 0.0);
            }
        }
        p.turns[mid] = finger_turn(&skel, mid, deg, tw);
        p
    };
    let f = check(&clip(&skel, vec![curl(80.0, 0.0); 4], None));
    assert!(f.is_empty(), "a fist: {:?}", kinds(&f));
    let mut back = skel.rest();
    back.turns[mid] = finger_turn(&skel, mid, -40.0, 0.0);
    let f = check(&clip(&skel, vec![back; 4], None));
    assert!(f.iter().any(|f| f.check == "finger" && f.joint == "index_02_l" && f.says.contains("bent back")), "{:?}", f.iter().map(|f| &f.says).collect::<Vec<_>>());
    let f = check(&clip(&skel, vec![curl(60.0, 45.0); 4], None));
    assert!(f.iter().any(|f| f.check == "finger" && f.says.contains("twisted")), "{:?}", f.iter().map(|f| &f.says).collect::<Vec<_>>());
}

#[test]
fn a_thumb_through_the_grip_is_said_and_a_grip_beside_it_is_not() {
    let skel = mannequin();
    let thumb = skel.finger("thumb", Side::L).unwrap()[1];
    let w = skel.fk(&skel.rest());
    let at = w.pos[thumb].lerp(crate::tip(&skel, &w, thumb), 0.5);
    let grip = Solid::Cylinder { half: 0.05, r: 0.012 };
    let through = vec![Some(Thing::new(grip, at)); 4];
    let f = check(&clip(&skel, vec![skel.rest(); 4], Some(through)));
    let t = f.iter().find(|f| f.check == "through" && f.joint == "thumb_02_l").unwrap_or_else(|| panic!("{:?}", kinds(&f)));
    assert!(t.value > 0.015, "{}", t.says);
    let beside = vec![Some(Thing::new(grip, at + Vec3::new(0.0, 0.0, 0.2))); 4];
    let f = check(&clip(&skel, vec![skel.rest(); 4], Some(beside)));
    assert!(f.is_empty(), "{:?}", kinds(&f));
}

#[test]
fn a_clip_reads_from_json() {
    let skel = mannequin();
    let joints: Vec<serde_json::Value> = skel
        .joints
        .iter()
        .map(|j| serde_json::json!({"name": j.name, "parent": j.parent.map_or(-1, |p| p as i64), "head": j.head.to_array(), "tail": j.tail.to_array()}))
        .collect();
    let rest: Vec<[f32; 4]> = skel.joints.iter().map(|_| [0.0, 0.0, 0.0, 1.0]).collect();
    let frames: Vec<serde_json::Value> = (0..5).map(|k| serde_json::json!({"root": [0.01 * k as f32, 0.0, 0.0], "turns": rest, "thing": {"at": [2.0, 0.0, 0.0]}})).collect();
    let v = serde_json::json!({"joints": joints, "fps": 30, "frames": frames, "thing": {"box": [0.1, 0.1, 0.1]}});
    let c = clip_of(&v).unwrap();
    assert_eq!(c.poses.len(), 5);
    assert!(c.held.as_ref().unwrap().iter().all(|t| t.is_some()));
    assert_eq!(c.skel.joints.len(), skel.joints.len());
}


#[test]
fn verdicts_move_a_line_for_that_joint_only() {
    use crate::verdicts::{Verdicts, key};
    let f = |joint: &str, value: f32| Fault { check: "skate", joint: joint.into(), from: 0, to: 9, peak: 4, value, unit: "m", says: String::new() };
    let mut v = Verdicts::default();
    // a crouch's drag of 9 cm called fine: 9 cm again is held back, 15 cm still stands, the other foot unmoved
    v.give(&f("LeftFoot", 0.09), false);
    assert_eq!(key(&f("LeftFoot", 0.09)), "skate:foot_l");
    assert!(!v.stands(&f("LeftFoot", 0.09)));
    assert!(v.stands(&f("LeftFoot", 0.15)));
    assert!(v.stands(&f("RightFoot", 0.09)));
    // a smaller one called real stands, and so does anything that size or more
    v.give(&f("LeftFoot", 0.085), true);
    assert!(v.stands(&f("LeftFoot", 0.09)));
    let back = Verdicts::of_json(&v.to_json());
    assert_eq!(back.keys, v.keys);
}

#[test]
fn a_finding_gone_after_a_change_was_fixed() {
    use crate::verdicts::{fixed, record};
    let f = |check: &'static str, joint: &str, from: usize, value: f32| Fault { check, joint: joint.into(), from, to: from + 5, peak: from, value, unit: "deg", says: String::new() };
    let last = vec![record(&f("finger", "thumb_03_r", 200, 40.0)), record(&f("skate", "foot_l", 30, 0.09)), record(&f("buckle", "calf_l", 100, 15.0))];
    // the thumb fixed; the skate still there, moved a few frames; the buckle still there
    let now = vec![f("skate", "foot_l", 36, 0.08), f("buckle", "calf_l", 100, 15.0)];
    let got = fixed(&last, &now);
    assert_eq!(got.len(), 1, "{got:?}");
    assert!(got[0].0.starts_with("finger:") && got[0].1 == 40.0);
    assert!(fixed(&last, &[f("finger", "thumb_03_r", 205, 40.0), f("skate", "foot_l", 30, 0.09), f("buckle", "calf_l", 100, 15.0)]).is_empty(), "nothing changed");
}

#[test]
fn a_verdict_on_the_finding_outranks_the_critic() {
    use crate::critic::{Critic, SAY, features};
    use crate::verdicts::Verdicts;
    let f = |v: f32| Fault { check: "finger", joint: "pinky_02_r".into(), from: 0, to: 3, peak: 0, value: v, unit: "deg", says: String::new() };
    // the critic taught that the pinky's small bends are fine, and over-learns it onto the big one
    let ex: Vec<_> = (0..12).map(|k| { let (x, t) = features(&f(10.0 + k as f32 * 0.4)); (x, t, 0.0) }).collect();
    let c = Critic::fit(&ex);
    assert!(c.score(&f(24.0)) < SAY);
    let mut v = Verdicts::default();
    v.give(&f(24.0), true);
    assert!(v.real_at(&f(24.0)) && v.real_at(&f(30.0)) && !v.real_at(&f(12.0)));
}

#[test]
fn a_shin_roll_its_foot_takes_back_is_no_limit_and_one_it_doesnt_is() {
    // a crouch's shin, then the same shin rolled half a turn about its bone: with the foot rolled back (the world pose
    // unchanged, as a solve's flipped roll leaves it) nothing is past its range; with the foot left, the roll is real
    let skel = mannequin();
    let (calf, foot) = (skel.joint("calf_l").unwrap(), skel.joint("foot_l").unwrap());
    let j = &skel.joints[calf];
    let roll = Quat::from_axis_angle((j.tail - j.head).normalize(), std::f32::consts::PI);
    let mut bent = skel.rest();
    bent.turns[calf] = bend(&skel, calf, 70.0);
    let mut undone = bent.clone();
    undone.turns[calf] = bent.turns[calf] * roll;
    undone.turns[foot] = roll.inverse() * bent.turns[foot];
    let (a, b) = (skel.fk(&bent), skel.fk(&undone));
    assert!(a.pos.iter().zip(&b.pos).all(|(x, y)| x.distance(*y) < 1e-4), "the roll moved a joint");
    let hits = crate::legs::limits(&skel, &[undone.clone()]);
    assert!(hits.is_empty(), "{:?}", hits.iter().map(|h| h.what.clone()).collect::<Vec<_>>());
    let mut kept = bent.clone();
    kept.turns[calf] = bent.turns[calf] * roll;
    assert!(!crate::legs::limits(&skel, &[kept]).is_empty());
}

#[test]
fn a_hands_roll_stays_on_the_hand_and_a_change_of_checks_is_no_fix() {
    // a hand has five children: its roll moved to one finger would move the others, so it stays and is judged
    let skel = mannequin();
    let hand = skel.joint("hand_l").unwrap();
    assert!(skel.joints.iter().filter(|j| j.parent == Some(hand)).count() > 1, "the mannequin's hand has fingers");
    let j = &skel.joints[hand];
    let mut p = skel.rest();
    p.turns[hand] = Quat::from_axis_angle((j.tail - j.head).normalize(), 60f32.to_radians());
    let hits = crate::legs::limits(&skel, &[p]);
    assert!(hits.iter().any(|h| h.joint == j.name), "{:?}", hits.iter().map(|h| h.what.clone()).collect::<Vec<_>>());
}
