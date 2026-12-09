//! The motion critic: a logistic model over a finding's size and length and the words of what it is (its check, its
//! joint's family, its key), the chance a person would call it wrong. The checks find; the critic says which findings
//! matter. It learns only from real verdicts, never from planted faults (it would learn the rules back): a fix that
//! took a finding away, or a look at the render (`--real`, `--fine`). Unlike a key's line (verdicts.rs), a word it
//! learns carries to its neighbours: a pinky called fine bent back says something about the ring finger.
//! Its examples are kept beside its model (beiming_raea's models folder, notice/motion.labels.jsonl); `beiming_raea scene faults
//! train` fits it.

use std::collections::BTreeMap;

use serde_json::{Value, json};

use crate::Fault;

pub const N: usize = 3;
/// bias, size over the check's scale (at most 5), ln(1 + frames it lasts)
pub const NAMES: [&str; N] = ["bias", "size", "frames"];
/// Before any verdict, what the checks flag is a fault, the more so the bigger (a finding at its check's scale, 0.88).
pub const PRIOR: [f32; N] = [1.0, 1.0, 0.0];
/// A finding scored this or more is said.
pub const SAY: f32 = 0.5;
/// A verdict already scored this sure its way stops teaching.
const MARGIN: f32 = 0.9;

/// The size a check's findings are read against: one unit is a clear fault of that kind.
fn scale(check: &str) -> f32 {
    match check {
        "skate" => 0.05,
        "grip" | "through" => 0.03,
        "jolt" => 25.0,
        "buckle" => 12.0,
        _ => 10.0, // finger, limit: degrees past the range
    }
}

/// A joint's family: its name without its segment number and side (pinky_02_r -> pinky, calf_l -> calf).
fn family(joint: &str) -> String {
    let base = joint.trim_end_matches("_l").trim_end_matches("_r");
    base.split('_').next().unwrap_or(base).to_lowercase()
}

/// A finding's features and words, from its check, joint, size and the frames it lasts.
pub fn features_of(check: &str, joint: &str, value: f32, frames: usize) -> (Vec<f32>, Vec<String>) {
    let role = beiming_raea_sys_body::rig::role_name(joint);
    // a bone through a surface has no size of its own (its value is 0): it's a clear one, a unit
    let size = if check == "through" { 1.0 } else { (value.max(0.0) / scale(check)).min(5.0) };
    let x = vec![1.0, size, (1.0 + frames as f32).ln()];
    let toks = vec![format!("check:{check}"), format!("{check}:{}", family(&role)), format!("{check}:{role}")];
    (x, toks)
}

pub fn features(f: &Fault) -> (Vec<f32>, Vec<String>) {
    features_of(f.check, &f.joint, f.value, f.to.saturating_sub(f.from) + 1)
}

/// A verdict as an example row.
pub fn row_of(check: &str, joint: &str, value: f32, frames: usize, real: bool, by: &str) -> Value {
    let (x, toks) = features_of(check, joint, value, frames);
    json!({"key": toks[2], "label": if real { 1 } else { 0 }, "by": by, "x": x, "toks": toks})
}

pub fn row(f: &Fault, real: bool, by: &str) -> Value {
    row_of(f.check, &f.joint, f.value, f.to.saturating_sub(f.from) + 1, real, by)
}

/// The critic's model and its examples: beside the motion verdicts (`verdicts`, notice/motion.json).
pub fn paths(verdicts: &std::path::Path) -> (std::path::PathBuf, std::path::PathBuf) {
    (verdicts.with_file_name("motion-critic.json"), verdicts.with_file_name("motion.labels.jsonl"))
}

/// Rows appended to the examples file.
pub fn append(file: &std::path::Path, rows: &[Value]) -> Result<(), String> {
    use std::io::Write;
    if rows.is_empty() {
        return Ok(());
    }
    if let Some(d) = file.parent() {
        std::fs::create_dir_all(d).map_err(|e| e.to_string())?;
    }
    let mut f = std::fs::OpenOptions::new().create(true).append(true).open(file).map_err(|e| format!("{}: {e}", file.display()))?;
    for r in rows {
        writeln!(f, "{r}").map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[derive(Clone, Debug)]
pub struct Critic {
    pub w: [f32; N],
    pub tokens: BTreeMap<String, f32>,
    pub labels: usize,
}

use beiming_raea_core_ease::sigmoid;

impl Critic {
    pub fn prior() -> Critic {
        Critic { w: PRIOR, tokens: BTreeMap::new(), labels: 0 }
    }

    pub fn score_x(&self, x: &[f32], toks: &[String]) -> f32 {
        let z: f32 = self.w.iter().zip(x).map(|(w, x)| w * x).sum::<f32>() + toks.iter().map(|t| self.tokens.get(t).copied().unwrap_or(0.0)).sum::<f32>();
        sigmoid(z)
    }

    pub fn score(&self, f: &Fault) -> f32 {
        let (x, t) = features(f);
        self.score_x(&x, &t)
    }

    /// Fitted to examples (features, words, 1 real / 0 fine): each weight held toward its prior, each word's toward
    /// nothing. Examples all one way teach only the words (they say what's wrong, not where the line is), and one
    /// already MARGIN sure its way stops teaching, as the scene judge does (beiming_raea-sys-notice model.rs).
    pub fn fit(ex: &[(Vec<f32>, Vec<String>, f32)]) -> Critic {
        let mut m = Critic::prior();
        m.labels = ex.len();
        if ex.is_empty() {
            return m;
        }
        let (hold_w, hold_t, rate, n) = (0.5f32, 0.3f32, 0.3f32, ex.len() as f32);
        for (_, toks, _) in ex {
            for t in toks {
                m.tokens.entry(t.clone()).or_insert(0.0);
            }
        }
        let both = ex.iter().any(|e| e.2 >= 0.5) && ex.iter().any(|e| e.2 < 0.5);
        for _ in 0..3000 {
            let mut gw = [0f32; N];
            let mut gt: BTreeMap<&str, f32> = BTreeMap::new();
            for (x, toks, y) in ex {
                let p = m.score_x(x, toks);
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
                // the frames a finding lasts stays at its prior until there's far more than a few dozen verdicts: on
                // the first 50 (11-27) it learned that long ones were fine only because the pinky's fine bends ran long
                for k in 0..N - 1 {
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

    pub fn to_json(&self) -> Value {
        json!({"weights": NAMES.iter().zip(self.w).map(|(n, w)| (n.to_string(), json!(w))).collect::<serde_json::Map<_, _>>(),
               "tokens": self.tokens.iter().filter(|(_, w)| w.abs() >= 1e-3).map(|(k, w)| (k.clone(), json!(w))).collect::<serde_json::Map<_, _>>(),
               "labels": self.labels})
    }

    pub fn of_json(v: &Value) -> Critic {
        let mut w = PRIOR;
        for (k, n) in NAMES.iter().enumerate() {
            if let Some(x) = v["weights"][n].as_f64() {
                w[k] = x as f32;
            }
        }
        let tokens = v["tokens"].as_object().into_iter().flatten().filter_map(|(k, x)| Some((k.clone(), x.as_f64()? as f32))).collect();
        Critic { w, tokens, labels: v["labels"].as_u64().unwrap_or(0) as usize }
    }

    pub fn load(path: &std::path::Path) -> Critic {
        crate::read_json(path).map_or_else(Critic::prior, |v| Critic::of_json(&v))
    }
}

/// Example rows read back (a later row on the same finding, by key and size, replaces an earlier one).
pub fn examples(rows: &str) -> Vec<(Vec<f32>, Vec<String>, f32)> {
    let mut by: BTreeMap<String, (Vec<f32>, Vec<String>, f32)> = BTreeMap::new();
    for v in rows.lines().filter_map(|l| serde_json::from_str::<Value>(l).ok()) {
        let x: Vec<f32> = serde_json::from_value(v["x"].clone()).unwrap_or_default();
        let toks: Vec<String> = v["toks"].as_array().into_iter().flatten().filter_map(|t| t.as_str().map(String::from)).collect();
        if x.len() != N {
            continue;
        }
        let id = format!("{}|{:.3}|{:.3}", v["key"].as_str().unwrap_or(""), x[1], x[2]);
        by.insert(id, (x, toks, v["label"].as_f64().unwrap_or(0.0) as f32));
    }
    by.into_values().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn f(check: &'static str, joint: &str, value: f32) -> Fault {
        Fault { check, joint: joint.into(), from: 10, to: 12, peak: 10, value, unit: "", says: String::new() }
    }

    #[test]
    fn untrained_it_says_what_the_checks_flag() {
        assert!(Critic::prior().score(&f("finger", "pinky_02_r", 15.0)) >= SAY);
    }

    #[test]
    fn a_family_called_fine_carries_to_its_other_joint_and_not_to_other_checks() {
        // the pinky's middle joint bent back a little is fine on both hands, a big bend real; the critic learns the
        // family's word and the size together
        let mut ex = Vec::new();
        for (j, v, real) in [("pinky_02_r", 12.0, false), ("pinky_02_l", 13.0, false), ("pinky_02_r", 11.0, false), ("pinky_02_r", 24.0, true), ("thumb_03_r", 20.0, true)] {
            let (x, t) = features(&f("finger", j, v));
            ex.push((x, t, if real { 1.0 } else { 0.0 }));
        }
        let c = Critic::fit(&ex);
        // the pinky's end joint was never judged: its family word says a small bend is fine
        assert!(c.score(&f("finger", "pinky_03_r", 12.0)) < SAY, "{}", c.score(&f("finger", "pinky_03_r", 12.0)));
        assert!(c.score(&f("finger", "pinky_02_r", 24.0)) >= SAY);
        // a buckle shares none of its words
        assert!(c.score(&f("buckle", "calf_l", 15.0)) >= SAY);
    }

    #[test]
    fn examples_keep_the_latest_verdict_on_a_finding() {
        let a = row(&f("grip", "thumb_03_r", 0.05), true, "fixed").to_string();
        let b = row(&f("grip", "thumb_03_r", 0.05), false, "claude").to_string();
        let ex = examples(&format!("{a}\n{b}\n"));
        assert_eq!(ex.len(), 1);
        assert_eq!(ex[0].2, 0.0);
    }
}
