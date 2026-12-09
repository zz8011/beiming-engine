//! A render's end checks as its frames come (docs/stage-guards.feature SG4a): each frame's parts read into what the
//! clipping check (beiming_raea-sys-contact; BEIMING_RAEA_CLIP_CHECK=0 skips it), the staging (beiming_raea-sys-stage; BEIMING_RAEA_STAGE_CHECK=0) and
//! the manifest's word on the parts (beiming_raea_sys_stage::Mounts) keep of them, and let go, so a long render never holds its
//! frames' parts for its checks. beiming_raea-runtime-export hands each frame in as it's drawn, and a still's at its end.
//! With them, each part held to its planned detail (beiming_raea-runtime-lod-plan; BEIMING_RAEA_LOD_CHECK=0 skips it): its own `lod`, else
//! its name's on the plan above the composition (its plan.rs: `lod` on the brief's make objects, MK22). And the scene
//! lint's other faults judged as this render shows them (faults.rs, beiming_raea-sys-notice; BEIMING_RAEA_FAULTS_CHECK=0 skips it).

mod faults;

use beiming_raea_core_facts::Finding;
use beiming_raea_core_scene::Item;
use serde_json::Value;

pub struct EndChecks {
    clip: Option<beiming_raea_sys_contact::Clipping>,
    stage: Option<beiming_raea_sys_stage::Staging>,
    lod: Option<beiming_raea_runtime_lod_plan::Lods>,
    faults: Option<faults::Faults>,
    mounts: beiming_raea_sys_stage::Mounts,
    any: bool,
    parts: usize,
}

impl EndChecks {
    pub fn new(w: u32, h: u32, fps: f64) -> EndChecks {
        let on = |k: &str| std::env::var(k).as_deref() != Ok("0");
        let (clip, stage) = (on("BEIMING_RAEA_CLIP_CHECK").then(|| beiming_raea_sys_contact::Clipping::new(w, h, fps)), on("BEIMING_RAEA_STAGE_CHECK").then(|| beiming_raea_sys_stage::Staging::new(w, h, fps)));
        let lod = on("BEIMING_RAEA_LOD_CHECK").then(|| beiming_raea_runtime_lod_plan::Lods::new(w, h, fps, beiming_raea_runtime_lod_plan::plan::here(), false));
        let faults = on("BEIMING_RAEA_FAULTS_CHECK").then(|| faults::Faults::new(w, h));
        EndChecks { clip, stage, lod, faults, mounts: beiming_raea_sys_stage::Mounts::new(w, h), any: false, parts: 0 }
    }

    /// The next frame (its number, `frame`): its parts, and its page where the manifest has it.
    pub fn push(&mut self, frame: i64, its: &[Item], page: Option<&beiming_raea_sys_stage::Page>) {
        (self.any, self.parts) = (self.any || !its.is_empty(), self.parts + its.len());
        if let Some(c) = &mut self.clip {
            c.push(frame, its);
        }
        if let Some(s) = &mut self.stage {
            s.push(frame, its, page);
        }
        if let Some(l) = &mut self.lod {
            l.push(frame, its);
        }
        if let Some(f) = &mut self.faults {
            f.push(frame, its);
        }
        self.mounts.push(frame, its);
    }

    /// The findings, each said on stderr, and what the manifest says of the parts (none when no frame had any); `mark`
    /// after each step (beiming_raea-render's mem_mark: the footprint, with BEIMING_RAEA_MEM_MARKS).
    pub fn told(self, mark: impl Fn(&str)) -> (Vec<Finding>, Option<Value>) {
        if !self.any {
            return (Vec::new(), None);
        }
        mark(&format!("end checks: each frame's parts checked as they came, {} in all", self.parts));
        let seen = self.mounts.value();
        mark("end checks: what's on screen");
        let mut found = self.clip.map_or_else(Vec::new, beiming_raea_sys_contact::Clipping::told);
        mark("end checks: clipping");
        found.extend(self.stage.map_or_else(Vec::new, beiming_raea_sys_stage::Staging::told));
        mark("end checks: staging");
        // parts shown closer than their planned detail, said as the staging's are
        let closer = self.lod.map_or_else(Vec::new, |l| l.findings(beiming_raea_sys_stage::BY));
        closer.iter().for_each(|f| eprintln!("beiming_raea: {}", f.line()));
        beiming_raea_core_facts::finding::said(&closer);
        found.extend(closer);
        // the lint's other faults (floating, sunk, lifted, fighting faces), judged as this render shows them
        found.extend(self.faults.map_or_else(Vec::new, |f| f.told(beiming_raea_sys_stage::BY)));
        mark("end checks: judged faults");
        // the clipping check's solids, kept for the process, aren't needed again by a render
        beiming_raea_sys_contact::forget();
        mark("end checks: done, their solids let go");
        (found, Some(seen))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::Arc;

    fn item(kind: &'static str, props: Value, shape: Option<&str>) -> Item {
        Item { kind, props: Arc::new(props.as_object().cloned().unwrap_or_default()), shape: shape.map(Arc::from), at: None, material: None, world: Default::default() }
    }

    // MK21: a render's end checks say a part shown closer than its planned detail, with its other findings
    #[test]
    fn a_render_says_a_part_shown_closer_than_its_planned_detail() {
        let frame = |z: f32, lod: u8| vec![item("camera", json!({"position": [0.0, 0.0, z], "lookAt": [0, 0, 0], "fov": 50}), None), item("mesh", json!({"name": "kiosk", "lod": lod}), Some("box(1, 1, 1)"))];
        let run = |z: f32, lod: u8| {
            let mut e = EndChecks::new(1280, 720, 30.0);
            e.push(0, &frame(z, lod), None);
            e.told(|_| {}).0.into_iter().filter(|f| f.check == "lod-closer").collect::<Vec<_>>()
        };
        let found = run(2.0, 4);
        assert_eq!((found.len(), found[0].level, found[0].by.as_str()), (1, beiming_raea_core_facts::Level::Error, "beiming_raea render"), "{found:?}");
        assert!(run(2.0, 0).is_empty() && run(80.0, 4).is_empty(), "a hero up close and a far part far away are as planned");
    }
}
