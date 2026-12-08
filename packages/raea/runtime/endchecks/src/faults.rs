//! The scene lint's other faults judged at a render's end (docs/notice.feature NT9; BEIMING_RAEA_FAULTS_CHECK=0 skips it):
//! parts floating, sunk, in the air, a prop lifted against a wall, faces fighting for the same depth. The first frame's
//! parts are linted (beiming_raea-sys-contact) and each finding judged by beiming_raea-sys-notice as a viewer of this render would see
//! it: through every frame's camera (up to CAMERAS, evenly over the render), by its size on screen, by the learned
//! judge. Only the likely faults are said. Parts clipping each other are the clipping check's, which already follows
//! them through every frame, so they're left out here.
//!
//! A render keeps the first two frames' parts and each frame's camera (one item a frame), nothing more.

use beiming_raea_core_facts::{Finding, Level};
use beiming_raea_core_scene::Item;

/// The most frames whose cameras are asked.
const CAMERAS: usize = 48;

pub struct Faults {
    w: u32,
    h: u32,
    first: Option<(i64, Vec<Item>)>,
    second: Option<Vec<Item>>,
    cams: Vec<Item>,
}

impl Faults {
    pub fn new(w: u32, h: u32) -> Faults {
        Faults { w, h, first: None, second: None, cams: Vec::new() }
    }

    pub fn push(&mut self, frame: i64, its: &[Item]) {
        if its.is_empty() {
            return;
        }
        match (&self.first, &self.second) {
            (None, _) => self.first = Some((frame, its.to_vec())),
            (Some(_), None) => self.second = Some(its.to_vec()),
            _ => {}
        }
        if let Some(c) = its.iter().find(|i| i.kind == "camera") {
            self.cams.push(c.clone());
        }
    }

    pub fn told(self, by: &str) -> Vec<Finding> {
        let Some((frame, first)) = self.first else { return Vec::new() };
        let t = std::time::Instant::now();
        let next = self.second.as_deref().unwrap_or(&first);
        let (found, _) = beiming_raea_sys_contact::lint_with(&first, next, false);
        let linted = t.elapsed();
        let step = self.cams.len().div_ceil(CAMERAS).max(1);
        let mut views = vec![first.clone()];
        views.extend(self.cams.iter().step_by(step).map(|c| vec![c.clone()]));
        let model = beiming_raea_sys_notice::Model::load();
        let judged = beiming_raea_sys_notice::judge(&found, &views, self.w, self.h, &model);
        let out: Vec<Finding> = judged
            .iter()
            .filter(|j| j.p >= beiming_raea_sys_notice::FAULT && j.fault.check != "clips")
            .map(|j| {
                let f = &j.fault;
                let mut x = Finding::new(&f.check, Level::Warn, format!("{} (likely a fault, {:.2}: seen on {} of {} frames asked, {:.1} px)", f.says, j.p, j.seen.shown, j.seen.frames, j.seen.px), by).frames(frame, frame + 1).about(f.part.clone(), None).measure("likely", f64::from(j.p), "", Some(f64::from(beiming_raea_sys_notice::FAULT)));
                if let Some(into) = &f.into {
                    x = x.about(into.clone(), None);
                }
                x
            })
            .collect();
        for f in &out {
            eprintln!("beiming_raea: {}", f.line());
        }
        beiming_raea_core_facts::finding::said(&out);
        if std::env::var("BEIMING_RAEA_TIMES").is_ok() {
            eprintln!("beiming_raea times: the judged faults {:.0} ms, the lint {:.0} of it ({} findings, {} likely faults)", t.elapsed().as_secs_f64() * 1e3, linted.as_secs_f64() * 1e3, judged.len(), out.len());
        }
        out
    }
}
