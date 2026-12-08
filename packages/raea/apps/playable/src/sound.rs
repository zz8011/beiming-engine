//! A playable's generated sounds (docs/playables.feature PA6). A game's `sao(...)` effects and TokenSynth notes are
//! made by the native renderer the first time a render meets them (runtime/sound: beiming_raea's asset store, beside the edit).
//! A playable makes no requests, so the export makes each one the game describes (sdk/playable walk.ts lists them,
//! each with its model, prompt, seed and params as the renderer passes them, so the store's cache is shared with
//! renders) and carries it in the page as a data URL under its src (`asset:sao/...`), AAC at 64 kb/s mono when FFmpeg
//! is there (a two-second effect is about 16 KB), else the file as made. The host plays it after the first touch.

use super::R;
use base64::Engine;
use serde_json::Value;
use std::path::Path;

/// The page's sounds: a script that sets `__beiming_raeaSounds` (src -> data URL), how many and their bytes
pub struct Made {
    pub script: String,
    pub count: usize,
    pub bytes: usize,
}

/// Each generated sound the game describes, made (or found made) beside the game and inlined
pub fn make(game: &Path, assets: &[Value]) -> R<Made> {
    let store = beiming_raea_io_assets::Store::beside(game);
    let ffmpeg = beiming_raea_io_assets::ffmpeg_tool("ffmpeg", false).ok();
    let mut out = serde_json::Map::new();
    let mut bytes = 0;
    for a in assets {
        let (Some(src), Some(model), Some(prompt)) =
            (a["src"].as_str(), a["model"].as_str(), a["prompt"].as_str())
        else {
            continue;
        };
        let seed = a["seed"].as_u64().unwrap_or(1);
        let made = store
            .make(model, prompt, seed, &a["params"])
            .map_err(|e| format!("the sound {model} \"{prompt}\" couldn't be made: {e}"))?;
        let file = store.path(&made);
        let (mime, data) = match ffmpeg.as_deref().and_then(|f| aac(f, &file)) {
            Some(d) => ("audio/mp4", d),
            None => (
                mime(&made.ext),
                std::fs::read(&file).map_err(|e| format!("{}: {e}", file.display()))?,
            ),
        };
        bytes += data.len();
        out.insert(
            src.into(),
            Value::from(format!(
                "data:{mime};base64,{}",
                base64::engine::general_purpose::STANDARD.encode(&data)
            )),
        );
    }
    let count = out.len();
    let script = if count == 0 {
        String::new()
    } else {
        format!("globalThis.__beiming_raeaSounds={};", Value::Object(out))
    };
    Ok(Made {
        script,
        count,
        bytes,
    })
}

/// The file as AAC in an MP4 (what WebKit and every other browser decode), mono at 64 kb/s
fn aac(ffmpeg: &Path, file: &Path) -> Option<Vec<u8>> {
    let to = std::env::temp_dir().join(format!("beiming_raea-playable-sound-{}.m4a", std::process::id()));
    let ok = std::process::Command::new(ffmpeg)
        .args(["-v", "error", "-y", "-i"])
        .arg(file)
        .args(["-vn", "-ac", "1", "-c:a", "aac", "-b:a", "64k", "-f", "mp4"])
        .arg(&to)
        .status()
        .is_ok_and(|s| s.success());
    let data = if ok { std::fs::read(&to).ok() } else { None };
    let _ = std::fs::remove_file(&to);
    data
}

fn mime(ext: &str) -> &'static str {
    match ext {
        "mp3" => "audio/mpeg",
        "ogg" => "audio/ogg",
        "flac" => "audio/flac",
        "m4a" | "mp4" | "aac" => "audio/mp4",
        _ => "audio/wav",
    }
}
