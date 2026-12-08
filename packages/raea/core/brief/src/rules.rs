//! A goal's rules (docs/goal.feature): what must hold before the agent may stop, on any goal of brief.ts (11-26, Shane:
//! "we essentially just need to make sure that it can't stop unless all the goals pass, or all the rules in the
//! brief"). `/goal` in beiming_raea.app and an agent's own goal are this: the goal's `aim` in the person's words, then each
//! thing that must hold, as a command that must pass, a file that must exist, or words a fresh critic must find true.
//! beiming_raea/goal's rule packs (sdk/goal/src/packs/goal.ts) decide from them whether the agent may stop; the agent saying so
//! never does.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// One thing that must hold. Exactly one of `run`, `file` or `says`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(optional_fields)]
#[ts(rename = "GoalRule")]
pub struct Rule {
    /// a short name: [a-z0-9_], how status, the critic and NOTES.md name it
    pub id: String,
    /// a command that must exit 0, run in the brief's folder (`bun test`, `beiming_raea check edit.tsx`)
    pub run: Option<String>,
    /// the seconds `run` gets before it counts as failed (300 when left out)
    pub timeout: Option<u32>,
    /// a file that must exist, relative to the brief (`a|b`: either; `dir/`: three or more pictures in it)
    pub file: Option<String>,
    /// words that must be true of the work, judged by a fresh critic (`beiming_raea goal judge`), never by the agent that did it
    pub says: Option<String>,
}

/// What a goal's rules still lack, each with what to do. Empty when they're ready.
pub fn doctor(rules: &[Rule]) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = std::collections::BTreeSet::new();
    for r in rules {
        if !crate::goal::is_name(&r.id) {
            out.push(format!("rule `{}`: ids are [a-z0-9_]", r.id));
        }
        if !seen.insert(r.id.as_str()) {
            out.push(format!("rule `{}` is listed twice", r.id));
        }
        let n = [r.run.is_some(), r.file.is_some(), r.says.is_some()].iter().filter(|x| **x).count();
        if n != 1 {
            out.push(format!("rule `{}` needs exactly one of `run`, `file` or `says` (it has {n})", r.id));
        }
        if r.timeout.is_some() && r.run.is_none() {
            out.push(format!("rule `{}` has a `timeout` but no `run`", r.id));
        }
    }
    out
}
