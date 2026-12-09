//! `beiming_raea render EDIT.tsx --review DIR`'s tiles and sheets (beiming_raea-runtime-export's review measures the frame's parts and
//! places the cameras, beiming-raea-core-review): each view rendered by a child beiming_raea with BEIMING_RAEA_CAMERA, in colour and (with
//! BEIMING_RAEA_CLAY) in clay, its exposure read, the tiles stitched into DIR/colour.png and DIR/clay.png, and DIR/cameras.json
//! and DIR/review.json written: the cameras, each tile's place on the sheets and its exposure, and what that found.

use beiming_raea_core_review::{Box3, TILE_W, VIEWS, passed};
use serde_json::{Value, json};
use std::path::Path;

/// A view and its camera (eye, target, field of view); None is the scene's own camera (hero).
pub type View<'a> = (&'a str, Option<([f64; 3], [f64; 3], f64)>);

/// What the tiles are of: the frame, its picture's aspect, its parts' box, and whether it's seen from inside.
pub struct Shot {
    pub frame: i64,
    pub aspect: f64,
    pub parts: Box3,
    pub interior: bool,
}

/// The review of `tsx`'s frame from `cams` into `dir_out`; `args` are the render's own (the ones a tile's render
/// takes too are passed on). Answers the render's APPLIED line and what the tiles' exposure found.
pub fn sheets(tsx: &Path, args: &[String], dir_out: &Path, cams: &[View], Shot { frame, aspect, parts: (lo, hi), interior }: Shot) -> Result<String, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let rest = passed(args);
    let mut tiles = Vec::new();
    let mut said = Vec::new();
    for (view, cam) in cams {
        for mode in ["colour", "clay"] {
            let out = dir_out.join(format!("{view}-{mode}.png"));
            let mut cmd = std::process::Command::new(&exe);
            cmd.arg("render").arg(&tsx).args(&rest).args(["--frame", &frame.to_string(), "-o"]).arg(&out);
            // a tile is part of this render: the review keeps the one entry in the project's record (DR3)
            cmd.env_remove("BEIMING_RAEA_CAMERA").env_remove("BEIMING_RAEA_CLAY").env("BEIMING_RAEA_RECORD", "off");
            if let Some((e, t, f)) = cam {
                cmd.env("BEIMING_RAEA_CAMERA", format!("{},{},{},{},{},{},{}", e[0], e[1], e[2], t[0], t[1], t[2], f));
            }
            if mode == "clay" {
                cmd.env("BEIMING_RAEA_CLAY", "1");
            }
            let run = cmd.output().map_err(|e| format!("--review: {e}"))?;
            if !run.status.success() || !out.is_file() {
                let text = format!("{}{}", String::from_utf8_lossy(&run.stdout), String::from_utf8_lossy(&run.stderr));
                return Err(format!("--review: the {view} {mode} render failed: {}", text.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("no output")));
            }
        }
        let colour = dir_out.join(format!("{view}-colour.png"));
        let (_, ev) = beiming_raea_sys_light_meter::exposure::of_pngs(std::slice::from_ref(&colour))?;
        // what a tile's exposure found, counted with the render's findings (DR3)
        let tile: Vec<beiming_raea_core_facts::Finding> = ev["found"].as_array().into_iter().flatten().filter_map(|f| {
            beiming_raea_core_facts::Finding::of_value(&json!({"check": "exposure", "level": f["level"], "says": format!("{view} tile: {}", f["says"].as_str().unwrap_or("").trim_start_matches("the frame: "))}), "beiming_raea render")
        }).collect();
        beiming_raea_core_facts::finding::said(&tile);
        said.extend(tile);
        tiles.push(json!({"view": view, "colour": format!("{view}-colour.png"), "clay": format!("{view}-clay.png"), "exposure": ev["exposure"],
            "camera": cam.map(|(e, t, f)| json!({"eye": e, "target": t, "fov": f}))}));
    }
    // the sheets: three across, two down, each tile TILE_W wide
    let th = (TILE_W as f64 / aspect).round().max(1.0) as u32;
    for mode in ["colour", "clay"] {
        let mut sheet = image::RgbaImage::from_pixel(TILE_W * 3, th * 2, image::Rgba([0, 0, 0, 255]));
        for (i, view) in VIEWS.iter().enumerate() {
            let img = image::open(dir_out.join(format!("{view}-{mode}.png"))).map_err(|e| format!("{view}-{mode}.png: {e}"))?.to_rgba8();
            let small = image::imageops::resize(&img, TILE_W, th, image::imageops::FilterType::Triangle);
            image::imageops::overlay(&mut sheet, &small, (i as u32 % 3 * TILE_W) as i64, (i as u32 / 3 * th) as i64);
        }
        sheet.save(dir_out.join(format!("{mode}.png"))).map_err(|e| format!("{mode}.png: {e}"))?;
    }
    for (i, t) in tiles.iter_mut().enumerate() {
        t["rect"] = json!([i as u32 % 3 * TILE_W, i as u32 / 3 * th, TILE_W, th]);
    }
    let cameras: Vec<Value> = tiles.iter().map(|t| json!({"view": t["view"], "camera": t["camera"]})).collect();
    std::fs::write(dir_out.join("cameras.json"), serde_json::to_string_pretty(&json!({"frame": frame, "box": {"min": lo, "max": hi}, "interior": interior, "cameras": cameras})).unwrap_or_default()).map_err(|e| e.to_string())?;
    let doc = json!({"frame": frame, "sheets": {"colour": "colour.png", "clay": "clay.png"}, "size": [TILE_W * 3, th * 2],
        "caption": if interior { "An interior, seen from inside: tiles left to right, top to bottom: hero, front, right, top (under the ceiling), iso, low (0.3 m). Clay: every standard surface light grey and matte." } else { "Tiles left to right, top to bottom: hero, front, right, top, iso, low (0.3 m). Clay: every standard surface light grey and matte." },
        "box": {"min": lo, "max": hi}, "tiles": tiles, "found": said});
    std::fs::write(dir_out.join("review.json"), serde_json::to_string_pretty(&doc).unwrap_or_default()).map_err(|e| e.to_string())?;
    let mut msg = format!("APPLIED  review of frame {frame}: {} and {} (hero, front, right, top, iso, low), cameras and exposure in {}", dir_out.join("colour.png").display(), dir_out.join("clay.png").display(), dir_out.join("review.json").display());
    for f in &said {
        msg.push_str(&format!("\n{}", f.line()));
    }
    Ok(msg)
}
