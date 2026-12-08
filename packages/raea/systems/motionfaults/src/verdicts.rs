//! What the motion checks learn from verdicts: each finding's key is its check and its joint's role ("skate:foot_l",
//! "finger:index_02_r", "buckle:calf_l"), and a verdict moves that key's line. `fine` at a size raises the line to just
//! above it (a foot that drags in a crouch, a captured hand bent further than the table allows); `real` at a size
//! lowers it to that size, never under what was called fine. A size is the finding's `value`: for a finger or a
//! joint limit, degrees past its range (a pinky bent back 25° against a 10° range is 15), not the angle said. Kept as JSON beside the scene judge's model
//! (beiming_raea's models folder, notice/motion.json; BEIMING_RAEA_NOTICE_MOTION names another file).

use std::collections::BTreeMap;

use serde_json::{Value, json};

use crate::Fault;

#[derive(Clone, Debug, Default)]
pub struct Verdicts {
    /// key -> (the largest size called fine, the smallest called real)
    pub keys: BTreeMap<String, (Option<f32>, Option<f32>)>,
}

/// A finding's key: its check and its joint by role (the game_engine rig's name), so a verdict on one body holds on
/// another rig's.
pub fn key(f: &Fault) -> String {
    format!("{}:{}", f.check, beiming_raea_sys_body::rig::role_name(&f.joint))
}

impl Verdicts {
    pub fn of_json(v: &Value) -> Verdicts {
        let mut keys = BTreeMap::new();
        for (k, x) in v["keys"].as_object().into_iter().flatten() {
            let n = |s: &str| x[s].as_f64().map(|v| v as f32);
            keys.insert(k.clone(), (n("fine"), n("real")));
        }
        Verdicts { keys }
    }

    pub fn to_json(&self) -> Value {
        json!({"keys": self.keys.iter().map(|(k, (f, r))| (k.clone(), json!({"fine": f, "real": r}))).collect::<serde_json::Map<_, _>>()})
    }

    pub fn load(path: &std::path::Path) -> Verdicts {
        Self::of_json(&crate::read_json(path).unwrap_or_default())
    }

    /// A verdict on a finding at its size.
    pub fn give(&mut self, f: &Fault, real: bool) {
        self.give_at(&key(f), f.value, real);
    }

    /// A verdict on a key at a size.
    pub fn give_at(&mut self, k: &str, value: f32, real: bool) {
        let e = self.keys.entry(k.to_string()).or_default();
        if real {
            e.1 = Some(e.1.map_or(value, |r| r.min(value)));
        } else {
            e.0 = Some(e.0.map_or(value, |x| x.max(value)));
        }
    }

    /// Whether a verdict called this key real at this size or smaller: then it stands whatever the critic says (a
    /// verdict on the finding itself outranks what the critic generalised from its neighbours).
    pub fn real_at(&self, f: &Fault) -> bool {
        self.keys.get(&key(f)).and_then(|e| e.1).is_some_and(|r| f.value >= r)
    }

    /// Whether a finding still stands after the verdicts: one called real at its size or smaller stands; else one no
    /// bigger than the largest called fine (by a twentieth) is held back.
    pub fn stands(&self, f: &Fault) -> bool {
        let Some((fine, real)) = self.keys.get(&key(f)) else { return true };
        if real.is_some_and(|r| f.value >= r) {
            return true;
        }
        !fine.is_some_and(|x| f.value <= x * 1.05)
    }
}

/// A finding as the next run reads it back: its key, its frames and its size.
pub fn record(f: &Fault) -> Value {
    json!({"key": key(f), "from": f.from, "to": f.to, "value": f.value})
}

/// Frames a finding may move by between runs and still be the same one.
const SLOP: usize = 10;

/// What a fix shows. Of the last run's findings (`record`s), each gone now, no finding of its key within SLOP frames
/// of its own, was fixed: a person or an agent changed the motion until it went, so it was real at its size. The
/// caller compares runs of one character over the same frames.
pub fn fixed(last: &[Value], now: &[Fault]) -> Vec<(String, f32, usize)> {
    last.iter()
        .filter_map(|r| {
            let (k, from, to, v) = (r["key"].as_str()?, r["from"].as_u64()? as usize, r["to"].as_u64()? as usize, r["value"].as_f64()? as f32);
            let still = now.iter().any(|f| key(f) == k && f.from <= to + SLOP && from <= f.to + SLOP);
            (!still).then(|| (k.to_string(), v, to.saturating_sub(from) + 1))
        })
        .collect()
}
