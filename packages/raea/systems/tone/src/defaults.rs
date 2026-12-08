//! The mix an edit gets when it writes no Tone graph of its own (beiming_raea-sys-mix routes bus-less sounds by it).

use std::path::Path;

/// How far the default mix ducks a music file under the talking (dB): slight, enough that the voice sits on top
/// (11-30, Shane: the StreetTalk cuts' music was "about 4 or 5 decibels too loud ... move audio down in the mix
/// especially while talking, but a CTA or something with no audio, that's fine"). It lets go where nobody talks.
pub const DEFAULT_DUCK_DB: f64 = -6.0;

/// The mix an edit gets when it writes no Tone graph of its own: a `talk` bus (footage and voice files) and a `bed` bus
/// (music files) ducked DEFAULT_DUCK_DB under it, both at unity; effects stay on the master. The names aren't
/// beiming_raea/tone's (music, voice), so an edit's own buses are never changed by it, and `bus="master"` (any name no bus has)
/// keeps a sound out of it.
pub static DEFAULT_GRAPH: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
    format!(
        r#"{{"nodes":[{{"id":0,"kind":"Destination","options":{{"volume":0}}}},{{"id":1,"kind":"Channel","name":"bed","options":{{"volume":0,"pan":0,"duck":{{"amount":{DEFAULT_DUCK_DB},"threshold":-42,"attack":0.08,"release":0.45}}}}}},{{"id":2,"kind":"Channel","name":"talk","options":{{"volume":0,"pan":0}}}}],"edges":[[1,0,0],[2,0,0],[2,1,1]]}}"#
    )
});

/// Whether `hay` holds any of `needles`, ignoring ASCII case, without allocating (the live mixer calls it each frame)
fn has_any(hay: &str, needles: &[&str]) -> bool {
    let h = hay.as_bytes();
    needles.iter().any(|n| h.windows(n.len()).any(|w| w.eq_ignore_ascii_case(n.as_bytes())))
}

/// The default mix's bus for a sound with none (DEFAULT_GRAPH): footage (a video file: the people on screen talking) and
/// a voice file (vo, voice, narration, dialogue, speech in its name) on `talk`; an effect (sfx, foley, whoosh, sting,
/// riser, hit) on the master; any other audio file, the music, on `bed`.
pub fn default_bus(file: &Path) -> Option<&'static str> {
    let name = file.file_name().and_then(|n| n.to_str()).unwrap_or("");
    let ext = file.extension().and_then(|e| e.to_str()).unwrap_or("");
    if ["mp4", "mov", "m4v", "webm", "mkv", "avi", "mxf"].iter().any(|e| ext.eq_ignore_ascii_case(e)) {
        return Some("talk");
    }
    if has_any(name, &["voice", "narrat", "dialog", "speech", "_vo", "vo_", "-vo", "vo-", "interview"]) {
        return Some("talk");
    }
    if has_any(name, &["sfx", "foley", "whoosh", "swoosh", "sting", "riser", "impact", "click", "_fx", "fx_"]) {
        return None;
    }
    Some("bed")
}
