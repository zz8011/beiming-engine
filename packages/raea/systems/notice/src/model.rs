//! The judge: a logistic model over a finding's features and the words of its parts' names, the chance a viewer would
//! call it wrong. It starts from a prior written down here (seen, and large enough on screen, is a fault; hidden is
//! not) and learns from every verdict people and fixes leave (labels.rs): a weight drifts from its prior only as far as
//! the labels pull it, and a word's weight starts at nothing. Small enough to run on every lint in microseconds and to
//! read whole.

use std::collections::BTreeMap;

use serde_json::{Value, json};

use crate::features::{N, NAMES};

/// The prior, NAMES' order: how the judge weighs a finding before any label.
pub const PRIOR: [f32; N] = [
    -3.0, // bias: a finding no camera sees is no fault
    1.5,  // seen on some frame
    1.0,  // and on more of them
    1.4,  // log2(1 + pixels): a millimetre gap at arm's length is a few pixels, at five metres under one
    0.0,  // log2(1 + mm) in the world: what shows is what counts, the pixels say it
    0.0,  // floats
    0.0,  // sunk
    1.0,  // in the air: a thing with weight touching nothing reads wrong at any size
    0.5,  // clips
    0.0,  // z-fight between two parts
    -1.0, // z-fight inside one model: doubled faces often share a material and draw alike
    -0.5, // tilted
    -2.5, // seated: a post in the ground, a frame in its wall
    -1.0, // both parts structural: a room's shell meeting itself
    -0.7, // soft: cloth folds into and lifts off what it lies on
    0.0,  // small
    -1.5, // mounted with a gap under it: mostly what hangs (a picture, a shelf, a sconce)
    4.0,  // ... and named as a thing that stands (a lamp, a phone, a cup): lifted against the wall beside it
];

/// A finding's chance of being a fault at or over this is said as one.
pub const FAULT: f32 = 0.5;
/// A verdict its finding already scores this sure of, either way, stops teaching.
const MARGIN: f32 = 0.9;

#[derive(Clone, Debug)]
pub struct Model {
    pub w: [f32; N],
    pub tokens: BTreeMap<String, f32>,
    /// labels it was fitted on (0: the prior alone)
    pub labels: usize,
    pub from: String,
}

use beiming_raea_core_ease::sigmoid;

impl Model {
    pub fn prior() -> Model {
        Model { w: PRIOR, tokens: BTreeMap::new(), labels: 0, from: "the prior".into() }
    }

    /// The model kept in beiming_raea's models folder (notice/faults.json, what `beiming_raea scene faults train` writes), else the prior.
    pub fn load() -> Model {
        let p = path();
        std::fs::read_to_string(&p).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()).and_then(|v| Model::of_json(&v)).map(|mut m| {
            m.from = p.display().to_string();
            m
        }).unwrap_or_else(Model::prior)
    }

    pub fn logit(&self, x: &[f32], toks: &[String]) -> f32 {
        let mut z: f32 = self.w.iter().zip(x).map(|(w, x)| w * x).sum();
        for t in toks {
            z += self.tokens.get(t).copied().unwrap_or(0.0);
        }
        z
    }

    pub fn score(&self, x: &[f32], toks: &[String]) -> f32 {
        sigmoid(self.logit(x, toks))
    }

    pub fn to_json(&self) -> Value {
        let w: serde_json::Map<String, Value> = NAMES.iter().zip(self.w).map(|(n, w)| (n.to_string(), json!((w * 1e4).round() / 1e4))).collect();
        let t: serde_json::Map<String, Value> = self.tokens.iter().filter(|(_, w)| w.abs() >= 1e-3).map(|(k, w)| (k.clone(), json!((w * 1e4).round() / 1e4))).collect();
        json!({"weights": w, "tokens": t, "labels": self.labels})
    }

    pub fn of_json(v: &Value) -> Option<Model> {
        let mut w = PRIOR;
        for (k, n) in NAMES.iter().enumerate() {
            if let Some(x) = v["weights"][n].as_f64() {
                w[k] = x as f32;
            }
        }
        let tokens = v["tokens"].as_object()?.iter().filter_map(|(k, x)| Some((k.clone(), x.as_f64()? as f32))).collect();
        Some(Model { w, tokens, labels: v["labels"].as_u64().unwrap_or(0) as usize, from: String::new() })
    }

    /// Fitted to labelled findings (features, words, 1 for a fault, 0 for fine): logistic regression by gradient
    /// descent, each weight held toward its prior and each word's toward nothing, so a few labels nudge it and many
    /// move it.
    pub fn fit(examples: &[(Vec<f32>, Vec<String>, f32)]) -> Model {
        let mut m = Model::prior();
        m.labels = examples.len();
        if examples.is_empty() {
            return m;
        }
        let (hold_w, hold_t, rate, steps) = (0.5f32, 0.3f32, 0.3f32, 3000);
        let n = examples.len() as f32;
        for (_, toks, _) in examples {
            for t in toks {
                m.tokens.entry(t.clone()).or_insert(0.0);
            }
        }
        // verdicts all one way (every one real, say) say what's wrong but nothing about where the line between
        // wrong and fine sits: then only the words learn, and the weights stay at the prior. 15 real verdicts and no fine
        // ones on room 106 (11-27) otherwise raised every weight toward "fault" and flipped walls' fixtures, mounted as
        // they should be, to faults
        let both = examples.iter().any(|e| e.2 >= 0.5) && examples.iter().any(|e| e.2 < 0.5);
        for _ in 0..steps {
            let mut gw = [0f32; N];
            let mut gt: BTreeMap<&str, f32> = BTreeMap::new();
            for (x, toks, y) in examples {
                let p = m.score(x, toks);
                // one already on its side by a margin teaches no more (else agreeing verdicts push forever)
                if (*y >= 0.5 && p >= MARGIN) || (*y < 0.5 && p <= 1.0 - MARGIN) {
                    continue;
                }
                let e = p - y;
                for k in 0..N {
                    gw[k] += e * x[k];
                }
                for t in toks {
                    *gt.entry(t).or_insert(0.0) += e;
                }
            }
            if both {
                for k in 0..N {
                    m.w[k] -= rate * (gw[k] / n + hold_w * (m.w[k] - PRIOR[k]) / n);
                }
            }
            for (t, g) in gt {
                let w = m.tokens.get_mut(t).unwrap();
                *w -= rate * (g / n + hold_t * *w / n);
            }
        }
        m
    }
}

/// Where the trained judge is kept: BEIMING_RAEA_NOTICE_MODEL when set (a trial fit kept apart), else the models folder.
pub fn path() -> std::path::PathBuf {
    match std::env::var_os("BEIMING_RAEA_NOTICE_MODEL").filter(|v| !v.is_empty()) {
        Some(p) => p.into(),
        None => beiming_raea_io_home::models().join("notice").join("faults.json"),
    }
}
