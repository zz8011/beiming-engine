//! A take scored for the faults a body shows (sheet3d plan E3), so `beiming_raea make motion --seeds N` can keep the best of N:
//! a foot sliding while it's planted, the shoulders shrugging up, the hips sinking, and a hand or forearm inside the
//! torso or head. Read from the take's own joints (Kimodo's SOMA skeleton, metres, Y up) and its foot contacts.
//! Collision is a skeletal proxy: capsules round the spine and a sphere for the head, sized for SOMA's average adult;
//! the mesh check on the body a clip drives is the join's (sheet3d's join.py: head-in-body frames).

use beiming_raea_sys_kimodo::decode::Motion;
use beiming_raea_sys_kimodo::skeleton::Skeleton;

use glam::Vec3;

/// each fault in centimetres (collision: the deepest a hand or forearm point goes into the torso or head), and
/// their sum, each over its own allowance: 1 cm of drift, 3 cm of shrug, 5 cm of sinking, 1 cm into the body
pub struct Score {
    pub foot_drift_cm: f32,
    pub shoulder_rise_cm: f32,
    pub hip_drop_cm: f32,
    pub collision_cm: f32,
    pub total: f32,
}

fn idx(sk: &Skeleton, n: &str) -> usize {
    sk.names77.iter().position(|x| x == n).unwrap_or(0)
}

/// how far p is inside the capsule a-b of radius r (0 outside)
fn inside(p: [f32; 3], a: [f32; 3], b: [f32; 3], r: f32) -> f32 {
    let (p, a, b) = (Vec3::from(p), Vec3::from(a), Vec3::from(b));
    let ab = b - a;
    let t = ((p - a).dot(ab) / ab.length_squared().max(1e-9)).clamp(0.0, 1.0);
    (r - p.distance(a + t * ab)).max(0.0)
}

fn median(mut v: Vec<f32>) -> f32 {
    if v.is_empty() {
        return 0.0;
    }
    v.sort_by(|a, b| a.total_cmp(b));
    v[v.len() / 2]
}

pub fn score(m: &Motion, sk: &Skeleton) -> Score {
    let j = &m.joints77;
    let n = j.len();
    // a foot planted: its horizontal travel over each run of contact frames, the worst run
    let feet = [("LeftFoot", 0), ("LeftToeBase", 1), ("RightFoot", 3), ("RightToeBase", 4)];
    let mut drift = 0f32;
    for (name, c) in feet {
        let k = idx(sk, name);
        let mut start: Option<usize> = None;
        for f in 0..=n {
            let on = f < n && m.contacts[f][c];
            match (on, start) {
                (true, None) => start = Some(f),
                (false, Some(s)) => {
                    let mut far = 0f32;
                    for g in s..f {
                        let d = Vec3::from(j[g][k]) - Vec3::from(j[s][k]);
                        far = far.max(d.x.hypot(d.z));
                    }
                    drift = drift.max(far);
                    start = None;
                }
                _ => {}
            }
        }
    }
    // shoulders above the chest: the highest against the take's own usual, both sides
    let chest = idx(sk, "Chest");
    let mut rise = 0f32;
    for s in ["LeftShoulder", "RightShoulder"] {
        let k = idx(sk, s);
        let h: Vec<f32> = j.iter().map(|f| f[k][1] - f[chest][1]).collect();
        let med = median(h.clone());
        rise = rise.max(h.iter().fold(f32::MIN, |a, &b| a.max(b)) - med);
    }
    // hips below where they stand: the lowest against the first second's median
    let hips = idx(sk, "Hips");
    let stand = median(j.iter().take(30).map(|f| f[hips][1]).collect());
    let drop = (stand - j.iter().fold(f32::MAX, |a, f| a.min(f[hips][1]))).max(0.0);
    // hands and forearms against the torso (hips to chest, chest to neck) and the head
    let (spine1, neck, head) = (idx(sk, "Spine1"), idx(sk, "Neck1"), idx(sk, "Head"));
    let limbs: Vec<usize> = ["LeftHand", "RightHand", "LeftHandMiddle1", "RightHandMiddle1"].iter().map(|x| idx(sk, x)).collect();
    let fore = [("LeftArm", "LeftForeArm", "LeftHand"), ("RightArm", "RightForeArm", "RightHand")];
    let mut deep = 0f32;
    for f in j {
        let mut pts: Vec<[f32; 3]> = limbs.iter().map(|&k| f[k]).collect();
        for (_, e, h) in fore {
            let (a, b) = (f[idx(sk, e)], f[idx(sk, h)]);
            pts.push([(a[0] + b[0]) / 2.0, (a[1] + b[1]) / 2.0, (a[2] + b[2]) / 2.0]);
        }
        for p in pts {
            let d = inside(p, f[hips], f[spine1], 0.12)
                .max(inside(p, f[spine1], f[chest], 0.13))
                .max(inside(p, f[chest], f[neck], 0.11))
                .max(inside(p, f[head], f[head], 0.09));
            deep = deep.max(d);
        }
    }
    let (d, r, h, c) = (drift * 100.0, rise * 100.0, drop * 100.0, deep * 100.0);
    Score { foot_drift_cm: d, shoulder_rise_cm: r, hip_drop_cm: h, collision_cm: c, total: d / 1.0 + r / 3.0 + h / 5.0 + c / 1.0 }
}

impl Score {
    pub fn line(&self) -> String {
        format!(
            "score {:.2} (foot drift {:.1} cm, shoulder rise {:.1} cm, hip drop {:.1} cm, hand into body {:.1} cm)",
            self.total, self.foot_drift_cm, self.shoulder_rise_cm, self.hip_drop_cm, self.collision_cm
        )
    }
}
