//! `beiming_raea playable GAME.tsx -o DIR`: a beiming_raea game exported as a playable ad (docs/playables.feature PA13). The same TSX
//! that renders with `beiming_raea render` as the video ad (it plays itself) is linted (lint.rs), bundled once with
//! sdk/playable's browser host by beiming_raea's own bundler (Rolldown, in process: minified, its pictures and tables carried
//! in the script; three.js only when the lint found a 3D kind, PA15; a sound player only for a game with sound, Tone.js
//! only for a beiming_raea/tone graph, and its generated sounds made and carried in the page, PA6), and written as each
//! network's page or ZIP (pages.rs), each checked against its cap.
mod fonts;
mod lint;
mod pages;
mod sound;

use std::path::{Path, PathBuf};

type R<T> = Result<T, String>;

pub const USAGE: &str = "beiming_raea playable GAME.tsx -o DIR [--name NAME] [--networks LIST] [--ios URL] [--android URL] [--title TEXT] [--cta TEXT] [--orientation portrait|landscape|both]";
pub const ABOUT: &str = "a game as a playable ad: one page or ZIP per network (applovin, unity, google, meta, moloco, mintegral, tiktok, liftoff, preview), each under its 5 MB cap, from the TSX that renders as the video ad";

/// A path as an import specifier (no Windows verbatim prefix, which Rolldown can't open): beiming_raea-bundle's own
pub(crate) use beiming_raea_runtime_bundle::spec;

fn flag<'a>(args: &'a [String], name: &str) -> Option<&'a str> {
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).map(String::as_str)
}

/// The folder whose node_modules holds a package the page carries (three.js to draw 3D, Tone.js to play a beiming_raea/tone
/// graph): the project's own (`beiming_raea add three@0.185.0`), else the copy beside sdk/playable or sdk/r3f in beiming_raea's own files
fn package_dir(game: &Path, home: &Path, name: &str, why: &str, add: &str) -> R<PathBuf> {
    let has = |d: &Path| d.join("node_modules").join(name).join("package.json").is_file();
    let mut d = game.parent();
    while let Some(dir) = d {
        if has(dir) {
            return Ok(dir.to_path_buf());
        }
        d = dir.parent();
    }
    ["sdk/playable", "sdk/r3f"]
        .iter()
        .map(|p| home.join(p))
        .find(|d| has(d))
        .ok_or_else(|| format!("a playable {why} with {name}, which this project doesn't have: `beiming_raea add {add}` in it"))
}

/// runtime/ecs as wasm (sdk/playable/ecs/build.sh), base64
fn ecs_wasm(home: &Path) -> R<String> {
    use base64::Engine;
    let f = home.join("sdk/playable/src/host/ecs.wasm");
    let b = std::fs::read(&f).map_err(|e| format!("{}: beiming_raea/ecs's world as wasm isn't there ({e}): bash sdk/playable/ecs/build.sh", f.display()))?;
    Ok(base64::engine::general_purpose::STANDARD.encode(b))
}

/// What sound a game makes, as the lint found it: none, media only (<Audio>, generated sounds) or a beiming_raea/tone graph
#[derive(Clone, Copy, PartialEq, Debug)]
enum Sounds {
    None,
    Media,
    Tone,
}

/// What a page carries beside the game and the host, as the lint found the game needs it
#[derive(Clone, Copy, PartialEq, Debug)]
struct Carry {
    /// a 3D drawer (Bevy's programs, its scene read by three.js), for a game with a 3D kind (PA11, PA15)
    with_3d: bool,
    sounds: Sounds,
    /// Bevy's world as wasm, for a game that makes a beiming_raea/ecs World (PA12)
    ecs: bool,
}

/// The bundle's entry: Bevy's world first for a game on beiming_raea/ecs (PA12: a World made as the game's module loads is
/// already Bevy's), the game, then the host started with Bevy's PBR programs as its 3D drawer (PA11) only for a game
/// with 3D (PA15: a 2D game's page carries no renderer) and a sound player only for a game with sound, Tone.js in it only for a
/// beiming_raea/tone graph (PA6)
fn entry(game: &Path, host: &Path, carry: Carry) -> String {
    let Carry { with_3d, sounds, ecs } = carry;
    let first = if ecs { format!("import {:?};\n", spec(&host.join("ecs.ts"))) } else { String::new() };
    let mut e = format!("{first}import {:?};\nimport {{ start }} from {:?};\n", spec(game), spec(&host.join("main.tsx")));
    if with_3d {
        e.push_str(&format!("import {{ bevy3d }} from {:?};\n", spec(&host.join("bevy.ts"))));
    }
    if sounds != Sounds::None {
        e.push_str(&format!("import {{ sound }} from {:?};\n", spec(&host.join("sound.ts"))));
    }
    if sounds == Sounds::Tone {
        e.push_str(&format!("import {{ tone }} from {:?};\n", spec(&host.join("tone.ts"))));
    }
    let d3 = if with_3d { "bevy3d" } else { "undefined" };
    e.push_str(&match sounds {
        Sounds::None if with_3d => "start(bevy3d);\n".into(),
        Sounds::None => "start();\n".into(),
        Sounds::Media => format!("start({d3}, sound());\n"),
        Sounds::Tone => format!("start({d3}, sound(tone));\n"),
    });
    e
}

/// The game and the host in one minified script that carries its files
fn bundle(game: &Path, home: &Path, carry: Carry) -> R<String> {
    let Carry { with_3d, sounds, .. } = carry;
    let host = home.join("sdk/playable/src/host");
    if !host.join("main.tsx").is_file() {
        return Err(format!("{}: beiming_raea's playable host isn't there", host.display()));
    }
    let out = std::env::temp_dir().join(format!("beiming_raea-playable-{}.js", std::process::id()));
    let mut flags = vec!["--minify".to_string(), "1".into(), "--inline".into(), "1".into()];
    if with_3d {
        flags.extend(["--alias".into(), format!("three/={}", package_dir(game, home, "three", "draws its 3D", "three@0.185.0")?.display())]);
    }
    if sounds == Sounds::Tone {
        flags.extend(["--alias".into(), format!("tone/={}", package_dir(game, home, "tone", "plays beiming_raea/tone", "tone@15.1.22")?.display())]);
    }
    let flags: Vec<&str> = flags.iter().map(String::as_str).collect();
    let r = beiming_raea_runtime_bundle::bundle_entry(&entry(game, &host, carry), &out, &flags);
    let js = r.and_then(|_| std::fs::read_to_string(&out).map_err(|e| e.to_string()));
    let _ = std::fs::remove_file(&out);
    js
}

pub fn cli(args: &[String]) -> R<String> {
    let game = args.get(1).filter(|a| !a.starts_with('-')).ok_or(USAGE)?;
    let game = dunce::canonicalize(game).map_err(|e| format!("{game}: {e}"))?;
    let out = PathBuf::from(flag(args, "-o").ok_or(format!("-o DIR is required: {USAGE}"))?);
    let networks: Vec<&str> = flag(args, "--networks").map(|n| n.split(',').filter(|s| !s.is_empty()).collect()).unwrap_or_else(|| pages::NETWORKS.to_vec());
    if let Some(bad) = networks.iter().find(|n| !pages::NETWORKS.contains(n)) {
        return Err(format!("beiming_raea playable: no network {bad} (one of {})", pages::NETWORKS.join(", ")));
    }
    let orientation = flag(args, "--orientation").unwrap_or("both");
    if !["portrait", "landscape", "both"].contains(&orientation) {
        return Err("--orientation is portrait, landscape or both".into());
    }
    let store = serde_json::json!({"ios": flag(args, "--ios").unwrap_or(""), "android": flag(args, "--android").unwrap_or("")}).to_string();
    let card = serde_json::json!({"title": flag(args, "--title").unwrap_or(""), "cta": flag(args, "--cta").unwrap_or("Play now")}).to_string();
    // the files' name: the brief's (`playable({ playable: { name } })`), else the game's file name
    let stem = game.file_stem().map(|s| s.to_string_lossy().into_owned());
    let name = flag(args, "--name").map(str::to_string).or(stem).unwrap_or_else(|| "playable".into());
    if name.is_empty() || name.contains(['/', '\\']) {
        return Err(format!("--name {name:?}: a file name, no folders"));
    }

    let mut report = Vec::new();
    let found = lint::lint(&game)?;
    report.push(format!("3D kinds: {}", if found.kinds.is_empty() { "none".into() } else { found.kinds.join(", ") }));
    for c in &found.comps {
        let shape = if c.height > c.width { "portrait" } else { "landscape" };
        report.push(format!("composition {}: {}x{} {shape}, {} fps, {:.0} s", c.id, c.width, c.height, c.fps, c.frames as f64 / c.fps.max(1.0)));
    }
    report.extend(found.notes.iter().map(|n| format!("note: {n}")));
    if !found.refusals.is_empty() {
        // the reasons first: the CLI marks an error's first line REFUSED
        let mut why = found.refusals.clone();
        why.extend(report);
        return Err(why.join("\n"));
    }

    let is = |k: &str| found.sound[k].as_bool() == Some(true);
    let sounds = if is("tone") { Sounds::Tone } else if is("media") { Sounds::Media } else { Sounds::None };
    let carry = Carry { with_3d: !found.kinds.is_empty(), sounds, ecs: found.ecs };
    let home = beiming_raea_io_home::home();
    let js = bundle(&game, &home, carry)?;
    // its generated sounds, made (or found made) beside the game and carried in the page (PA6)
    let assets = found.sound["assets"].as_array().cloned().unwrap_or_default();
    let made = sound::make(&game, &assets)?;
    report.push(match sounds {
        Sounds::None => "sound: none".into(),
        _ => format!("sound: {}{} generated ({} KB), played after the first touch", if sounds == Sounds::Tone { "a beiming_raea/tone graph, " } else { "" }, made.count, made.bytes / 1024),
    });
    // Bevy's world, for a game on beiming_raea/ecs (PA12): the wasm the host loads before the game
    let ecs = if found.ecs { ecs_wasm(&home)? } else { String::new() };
    report.push(if found.ecs { format!("ecs: Bevy's world as wasm ({} KB)", ecs.len() * 3 / 4 / 1024) } else { "ecs: none".into() });
    let ecs = if ecs.is_empty() { ecs } else { format!("globalThis.__beiming_raeaEcsWasm={ecs:?};") };
    let js = format!("{ecs}{}{js}", made.script);
    // the faces the native page draws with, for the families the game names (PA8)
    let style = fonts::style(&js);
    std::fs::create_dir_all(&out).map_err(|e| format!("{}: {e}", out.display()))?;
    let mut over = false;
    let mut written = Vec::new();
    for net in networks {
        let script = format!("{}\n{js}", pages::preamble(net, &store, &card));
        let w = pages::write(net, &name, &script, &out, orientation, &style)?;
        let ok = w.bytes <= pages::CAP;
        over |= !ok;
        report.push(format!("{:<10} {:<40} {:>6} KB / {} KB {}", w.network, w.file.display(), w.bytes / 1024, pages::CAP / 1024, if ok { "ok" } else { "OVER" }));
        written.push(w);
    }
    // what was written, for beiming_raea goal's playable pack (sdk/goal packs/playable.ts) and beiming_raea cloud's review
    let manifest = serde_json::json!({
        "name": name, "game": game.display().to_string(), "orientation": orientation, "kinds": found.kinds,
        "compositions": found.comps.iter().map(|c| serde_json::json!({"id": c.id, "width": c.width, "height": c.height, "fps": c.fps, "frames": c.frames})).collect::<Vec<_>>(),
        "pages": written.iter().map(|w| serde_json::json!({"network": w.network, "file": w.file.file_name().map(|f| f.to_string_lossy().to_string()).unwrap_or_default(), "bytes": w.bytes})).collect::<Vec<_>>(),
        "cap": pages::CAP,
    });
    let mf = out.join(format!("{name}.playable.json"));
    std::fs::write(&mf, serde_json::to_string_pretty(&manifest).unwrap_or_default()).map_err(|e| format!("{}: {e}", mf.display()))?;
    if over {
        report.insert(0, format!("a page is over its network's {} KB cap", pages::CAP / 1024));
        return Err(report.join("\n"));
    }
    report.push(format!("APPLIED  {name} exported as a playable to {}", out.display()));
    Ok(report.join("\n"))
}

#[cfg(test)]
mod tests {
    use super::{Carry, Sounds, entry};
    use std::path::Path;

    fn e(with_3d: bool, sounds: Sounds, ecs: bool) -> String {
        entry(Path::new("/g/game.tsx"), Path::new("/h/host"), Carry { with_3d, sounds, ecs })
    }

    #[test]
    fn a_2d_game_starts_with_no_drawer() {
        let e = e(false, Sounds::None, false);
        assert!(e.contains("start();") && !e.contains("three") && !e.contains("sound") && !e.contains("ecs"), "{e}");
    }

    #[test]
    fn a_3d_game_starts_with_three() {
        let e = e(true, Sounds::None, false);
        assert!(e.contains("bevy3d } from \"/h/host/bevy.ts\"") && e.contains("start(bevy3d);"), "{e}");
    }

    #[test]
    fn a_game_with_sound_starts_with_its_player_and_tone_only_for_a_graph() {
        let media = e(false, Sounds::Media, false);
        assert!(media.contains("start(undefined, sound());") && !media.contains("tone"), "{media}");
        let tone = e(true, Sounds::Tone, false);
        assert!(tone.contains("tone } from \"/h/host/tone.ts\"") && tone.contains("start(bevy3d, sound(tone));"), "{tone}");
    }

    #[test]
    fn a_game_on_beiming_raea_ecs_loads_bevys_world_before_the_game() {
        let e = e(false, Sounds::None, true);
        assert!(e.starts_with("import \"/h/host/ecs.ts\";\nimport \"/g/game.tsx\";"), "{e}");
    }

    #[test]
    fn the_carried_ecs_wasm_is_built_from_runtime_ecs_as_it_is() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let out = std::process::Command::new("bash").arg(root.join("sdk/playable/ecs/from.sh")).output().expect("bash");
        let now = String::from_utf8_lossy(&out.stdout).trim().to_string();
        let built = std::fs::read_to_string(root.join("sdk/playable/src/host/ecs.wasm.from")).unwrap_or_default();
        assert_eq!(built.trim(), now, "runtime/ecs changed since ecs.wasm was built: bash sdk/playable/ecs/build.sh");
    }

    #[test]
    fn the_carried_bevy_programs_are_made_from_bevys_shaders_as_they_are() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let out = std::process::Command::new("bash").arg(root.join("sdk/playable/bevy/from.sh")).output().expect("bash");
        let now = String::from_utf8_lossy(&out.stdout).trim().to_string();
        let built = std::fs::read_to_string(root.join("sdk/playable/src/host/bevy/programs.from")).unwrap_or_default();
        assert_eq!(built.trim(), now, "Bevy's shaders or tools/bevy-glsl changed since programs.ts was made: bash sdk/playable/bevy/build.sh");
    }
}
