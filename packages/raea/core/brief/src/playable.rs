//! A playable goal (docs/playables.feature PA19): a beiming_raea game exported as a playable ad by `beiming_raea playable`, held to its
//! pages. The game is one TSX that renders as the video ad and exports for each network; the goal names it, the
//! networks it ships to and its orientation (both, unless the brief says one), and its deliverables are what the export
//! writes into out/playable/: each network's page or ZIP, the preview, and the export's manifest, which beiming_raea goal's
//! playable pack reads (sizes, compositions, when it was exported).

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// The networks `beiming_raea playable` writes for (apps/playable pages.rs NETWORKS, preview last)
pub const NETWORKS: &[&str] = &[
    "applovin",
    "unity",
    "google",
    "meta",
    "moloco",
    "mintegral",
    "tiktok",
    "liftoff",
];
/// The networks whose package is a ZIP (the rest are one HTML page)
const ZIPPED: &[&str] = &["google", "mintegral", "tiktok"];
/// Where the export writes, relative to the brief
pub const OUT: &str = "out/playable";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(rename = "PlayableOrientation")]
pub enum Orientation {
    /// a portrait and a landscape composition, the host playing the one nearest the screen
    Both,
    Portrait,
    Landscape,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(optional_fields, rename = "PlayableGoal")]
pub struct Playable {
    /// the game's TSX, relative to the brief: it renders as the video ad and exports as the playable
    pub game: String,
    /// the files' name ([a-z0-9_], `NAME-NETWORK.html`); the game's file name when left out
    pub name: Option<String>,
    /// the networks it ships to (applovin, unity, google, meta, moloco, mintegral, tiktok, liftoff); all of them when
    /// left out. The preview page is always made: it's what the review plays
    #[serde(default)]
    #[ts(as = "Option<Vec<String>>", optional)]
    pub networks: Vec<String>,
    /// both unless the brief says one: Unity, AppLovin, Moloco and Mintegral want both
    pub orientation: Option<Orientation>,
    /// [least, most] seconds of play before the end card (15 to 60 by default)
    pub seconds: Option<[f64; 2]>,
    /// the same game rendered as the video ad too, as out/cuts/NAME_9x16.mp4 (PA17)
    pub video: Option<bool>,
}

/// The name its files land as: its own, else the game's file name, as `beiming_raea playable` names them
pub fn name(p: &Playable) -> String {
    p.name.clone().unwrap_or_else(|| {
        std::path::Path::new(&p.game)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("playable")
            .to_string()
    })
}

/// The networks it ships to, in beiming_raea's order
pub fn networks(p: &Playable) -> Vec<&'static str> {
    NETWORKS
        .iter()
        .copied()
        .filter(|n| p.networks.is_empty() || p.networks.iter().any(|m| m == n))
        .collect()
}

/// What the export must have written: each network's page or ZIP, the preview and the manifest, and the video ad
pub fn deliverables(p: &Playable) -> Vec<String> {
    let n = name(p);
    let mut out: Vec<String> = networks(p)
        .iter()
        .map(|net| {
            format!(
                "{OUT}/{n}-{net}.{}",
                if ZIPPED.contains(net) { "zip" } else { "html" }
            )
        })
        .collect();
    out.push(format!("{OUT}/{n}-preview.html"));
    out.push(format!("{OUT}/{n}.playable.json"));
    if p.video == Some(true) {
        out.push(format!("out/cuts/{n}_9x16.mp4"));
    }
    out
}

/// What the playable still lacks before it can be built against
pub fn doctor(p: &Playable) -> Vec<String> {
    let mut out = Vec::new();
    if !p.game.ends_with(".tsx") {
        out.push(format!(
            "`game` {:?}: the game's TSX beside the brief (playable.tsx)",
            p.game
        ));
    }
    if let Some(n) = p.name.as_deref().filter(|n| !crate::goal::is_name(n)) {
        out.push(format!("playable name `{n}`: names are [a-z0-9_]"));
    }
    for n in p
        .networks
        .iter()
        .filter(|n| !NETWORKS.contains(&n.as_str()))
    {
        out.push(format!(
            "network `{n}` isn't one beiming_raea exports to ({})",
            NETWORKS.join(", ")
        ));
    }
    if let Some([a, b]) = p.seconds {
        if !(a > 0.0 && a <= b) {
            out.push(format!("seconds [{a}, {b}]: least then most, both over 0"));
        }
    }
    out
}
