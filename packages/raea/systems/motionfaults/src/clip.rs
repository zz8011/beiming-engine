//! A clip as JSON: the skeleton (`joints`, as skeleton.json and `character.take` have them), `fps`, and `frames`, each
//! `{ root, turns }` as a pose is everywhere in beiming_raea/character. A clip that holds something says the thing's shape
//! once (`thing`: ball, box, capsule or cylinder, as `character.take` takes it) and where it is on each frame
//! (`frames[i].thing: { at, turn }`, what `character.take` answers), in the frame the body is posed in.

use glam::Quat;
use beiming_raea_sys_body::json::{quat, solid, vec3};
use beiming_raea_sys_body::rig::{Pose, Posed, Skeleton};
use beiming_raea_sys_body::shape::Thing;
use serde_json::Value;

use crate::Held;

pub struct Clip {
    pub skel: Skeleton,
    pub fps: f32,
    pub poses: Vec<Pose>,
    pub held: Option<Held>,
}


impl Clip {
    /// Every frame posed: each joint's place and turn, in the clip's frame.
    pub fn world(&self) -> Vec<Posed> {
        self.poses.iter().map(|p| self.skel.fk(p)).collect()
    }
}

/// A clip read from its JSON.
pub fn clip_of(v: &Value) -> Result<Clip, String> {
    let skel = Skeleton::from_value(v)?;
    let fps = v["fps"].as_f64().unwrap_or(30.0) as f32;
    let frames = v["frames"].as_array().ok_or("the clip has no frames")?;
    let shape = if v["thing"].is_null() { None } else { Some(solid(&v["thing"])?) };
    let (mut poses, mut held) = (Vec::with_capacity(frames.len()), Vec::with_capacity(frames.len()));
    for (k, f) in frames.iter().enumerate() {
        let mut p = skel.rest();
        p.root = vec3(&f["root"], &format!("frame {k}'s root"))?;
        for (slot, t) in p.turns.iter_mut().zip(f["turns"].as_array().ok_or_else(|| format!("frame {k} has no turns"))?) {
            *slot = quat(t, &format!("frame {k}'s turn"))?;
        }
        poses.push(p);
        held.push(match (shape, f.get("thing").filter(|t| !t.is_null())) {
            (Some(solid), Some(t)) => {
                let turn = if t["turn"].is_null() { Quat::IDENTITY } else { quat(&t["turn"], "a thing's turn")? };
                Some(Thing { solid, at: vec3(&t["at"], "a thing's at")?, turn })
            }
            _ => None,
        });
    }
    if poses.len() < 3 {
        return Err("a clip needs three frames or more to say how it moves".into());
    }
    Ok(Clip { skel, fps, poses, held: shape.map(|_| held) })
}
