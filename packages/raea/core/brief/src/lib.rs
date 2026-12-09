//! What an agent writes for beiming_raea, as Rust types: a project's brief, a script (storyboard or screenplay), a person's
//! taste and an object's parts. The agent writes them as TypeScript modules (docs/handoff/authoring.md); `beiming_raea run`
//! evaluates one, and its default export arrives here as JSON. The TypeScript declarations are generated from these
//! types (`declarations`), so what tsc checks is exactly what this crate reads.

pub mod brief;
pub mod cut;
pub mod goal;
pub mod parts;
pub mod playable;
pub mod rules;
pub mod script;
pub mod taste;

pub use brief::Brief;
pub use goal::{Goal, Goals};
pub use parts::Parts;
pub use script::Script;
pub use taste::Taste;

use serde::de::DeserializeOwned;
use ts_rs::{Config, TS};

/// Reads one of the schemas from the JSON a module's default export evaluated to. The error names the field and
/// what was wrong with it (an unknown field is an error too, so a misspelt `belive` isn't silently dropped).
pub fn read<T: DeserializeOwned>(what: &str, json: &str) -> Result<T, String> {
    serde_json::from_str(json).map_err(|e| format!("{what}: {e}"))
}

macro_rules! decls {
    ($cfg:ident; $($t:ty),* $(,)?) => { vec![$(format!("export {}", <$t as TS>::decl(&$cfg))),*] };
}

/// The file the goal's declarations are written to, beside brief.gen.ts (which re-exports them)
pub const GOAL_FILE: &str = "brief-goal.gen";

/// The TypeScript declarations of every schema, two files' worth (a file stays under 500 lines, tools/size.sh):
/// sdk/raea/src/brief.gen.ts is this, the goal's (`goal_declarations`) re-exported from it, each checked by a test,
/// and `beiming_raea/brief` (sdk/raea/src/brief.ts) types its builders with them, so the declarations ship with the SDK.
pub fn declarations() -> String {
    let cfg = Config::new();
    let mut out = vec![format!(
        "// Generated from beiming-raea-core-brief (core/brief) by its `declarations`; edit the Rust, not this.\nimport type {{ Goals }} from \"./{GOAL_FILE}\";\nexport type * from \"./{GOAL_FILE}\";"
    )];
    out.extend(decls!(cfg;
        brief::Brief, brief::Section, brief::Deliverable, brief::Reference, brief::Agent,
        script::Script, script::Scene, script::Beat, script::Line,
        taste::Taste, taste::TasteSection, taste::Rule, taste::RuleCheck, taste::RuleLevel, taste::Check,
        parts::Parts, parts::Concept, parts::Level, parts::Count, parts::Part,
    ));
    out.join("\n\n") + "\n"
}

/// The goal's declarations (what the work is held to: goal.rs, cut.rs, playable.rs, rules.rs): sdk/raea/src/brief-goal.gen.ts
pub fn goal_declarations() -> String {
    let cfg = Config::new();
    // a cut's beats are its own (cut.rs Beat, CutBeat in TypeScript: feel, story, asl, tempo), not a script's
    let mut out = vec!["// Generated from beiming-raea-core-brief (core/brief) by its `goal_declarations`; edit the Rust, not this.".to_string()];
    out.extend(decls!(cfg;
        goal::Goal, goal::Kind, goal::Source, goal::DialValue, goal::Dial, goal::Route, goal::Origin, goal::Pick, goal::Object, goal::Shot, goal::Goals,
        cut::Cut, cut::Quoted<u32>, cut::CutPlan, cut::Beat, cut::Phrase, cut::Cta, cut::Open,
        playable::Playable, playable::Orientation,
        rules::Rule,
    ));
    out.join("\n\n") + "\n"
}

#[cfg(test)]
mod tests;
