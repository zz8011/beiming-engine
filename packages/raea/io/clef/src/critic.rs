//! The critic a project's rules are judged by when the judgement needs reading rather than watching (Shane, 12-03:
//! never a harness beiming_raea picks or the agent names): a fresh session of the agent this project runs on, which the host
//! that started the agent (beiming_raea cloud's box, sdk/cloud/server/critic.ts; the beiming_raea app) offers as BEIMING_RAEA_JUDGE_URL, with
//! the session's BEIMING_RAEA_JUDGE_TOKEN. `beiming_raea judge`, `beiming_raea fingerprint read` and `beiming_raea goal judge` (sdk/goal) ask it.

use serde_json::{Value, json};

/// What a person reads when there's no critic here: no tool, agent or model named, because none is theirs to pick.
pub const NONE_HERE: &str = "an agent's reading is a fresh session of the agent this project runs on, which only an agent session the beiming_raea app or beiming_raea cloud started has";

/// Whether this session has a critic to ask.
pub fn here() -> bool {
    std::env::var("BEIMING_RAEA_JUDGE_URL").is_ok_and(|u| !u.is_empty())
}

/// One question to a fresh session of this project's agent, in `cwd`: what it says back.
pub fn ask(cwd: &std::path::Path, prompt: &str) -> Result<String, String> {
    let url = std::env::var("BEIMING_RAEA_JUDGE_URL").ok().filter(|u| !u.is_empty()).ok_or(NONE_HERE)?;
    let token = std::env::var("BEIMING_RAEA_JUDGE_TOKEN").unwrap_or_default();
    let r = ureq::post(&url).set("authorization", &format!("Bearer {token}")).timeout(std::time::Duration::from_secs(15 * 60))
        .send_json(json!({"cwd": cwd.display().to_string(), "prompt": prompt}));
    let body: Value = match r {
        Ok(r) => r.into_json().map_err(|e| format!("the critic's answer: {e}"))?,
        Err(ureq::Error::Status(_, r)) => return Err(format!("the critic couldn't: {}", r.into_json::<Value>().ok().and_then(|v| v["error"].as_str().map(String::from)).unwrap_or_default())),
        Err(e) => return Err(format!("the critic: {e}")),
    };
    body["text"].as_str().map(String::from).ok_or_else(|| "the critic gave no text".into())
}
