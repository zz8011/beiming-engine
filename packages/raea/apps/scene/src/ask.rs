//! `beiming_raea scene faults EDIT.tsx --composition ID --ask N` (docs/notice.feature NT12): a vision model asked only what
//! geometry can't say, whether a likely fault is meant. The judge has already found it, measured it and found the
//! frame it shows largest on; that frame is rendered, the fault's spots ringed on it, and `beiming_raea ask` (clef-omni) is
//! handed the picture with the scene's own words for it: which part, what it's on or in, by how much. Its answer,
//! meant or a mistake, is kept as a verdict (`by: "ask"`) when it's SURE or more, and any person's verdict on the same
//! finding outranks it.
//! The ringed pictures stay in the project's review/faults-ask/ for a person to look at.

use std::path::Path;
use std::process::Command;

use serde_json::Value;

use beiming_raea_sys_notice::{FAULT, Judged, labels};

/// Rendered this wide (its height kept to the composition's shape).
const WIDE: u32 = 960;
/// An answer this sure or more is kept as a verdict; under it, said as unsure and kept out of training. On room
/// 106's shot-window (2026-11-27) the model was 0.52-0.65 sure on chair feet pressed into carpet and a leg through a
/// strap, and 0.72-0.78 on a sunk kit, a floating hat and a part sunk into a door.
const SURE: f64 = 0.7;

/// One ring around every spot of the fault on the picture, a little out from them, in red.
fn ring(png: &Path, marks: &[[f32; 2]]) -> Result<(), String> {
    let mut img = image::open(png).map_err(|e| format!("{}: {e}", png.display()))?.to_rgb8();
    let (w, h) = (img.width() as f32, img.height() as f32);
    let pts: Vec<(f32, f32)> = marks.iter().map(|m| ((m[0] + 1.0) * 0.5 * w, (1.0 - m[1]) * 0.5 * h)).collect();
    let (cx, cy) = (pts.iter().map(|p| p.0).sum::<f32>() / pts.len() as f32, pts.iter().map(|p| p.1).sum::<f32>() / pts.len() as f32);
    let r = pts.iter().map(|p| (p.0 - cx).hypot(p.1 - cy)).fold(0.0f32, f32::max) + 0.03 * w;
    for y in 0..img.height() {
        for x in 0..img.width() {
            let d = (x as f32 - cx).hypot(y as f32 - cy);
            if (d - r).abs() <= 2.5 {
                img.put_pixel(x, y, image::Rgb([255, 30, 30]));
            }
        }
    }
    img.save(png).map_err(|e| format!("{}: {e}", png.display()))
}

fn question(j: &Judged) -> String {
    let f = &j.fault;
    let what = match &f.into {
        Some(into) => format!("{} (against {into})", f.part),
        None => f.part.clone(),
    };
    format!(
        "This is a frame of a 3D scene. Inside the red ring is {what}. A geometry check measured: {}. Judge only what is inside the ring. Is it meant to be like this (cloth draped over an edge, something hung, feet pressed into soft carpet, something set into a wall), or a mistake a viewer would notice (something floating, sunk into something, passing through something, faces flickering)?",
        f.says
    )
}

/// The likeliest `n` faults asked about, their answers kept as verdicts.
#[allow(clippy::too_many_arguments)]
pub fn run(tsx: &Path, shot: &str, judged: &[Judged], frames: &[i64], w: u32, h: u32, n: usize, dry: bool) -> Result<String, String> {
    let project = labels::project_of(tsx);
    let dir = project.join("review").join("faults-ask");
    std::fs::create_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    let me = std::env::current_exe().map_err(|e| e.to_string())?;
    let tall = ((WIDE as f32 * h as f32 / w as f32 / 2.0).round() as u32 * 2).max(2);
    let (mut out, mut rows) = (Vec::new(), Vec::new());
    for j in judged.iter().filter(|j| j.p >= FAULT && j.seen.best.is_some() && !j.seen.marks.is_empty()).take(n) {
        let frame = frames[j.seen.best.unwrap()];
        let name = format!("{shot}-{}", j.fault.key).replace(|c: char| !(c.is_ascii_alphanumeric() || c == '-'), "_");
        let (png, mp4) = (dir.join(format!("{name}.png")), dir.join(format!("{name}.mp4")));
        // the frame as the render draws it, its own end checks left out (they'd judge the scene again)
        let drawn = Command::new(&me)
            .args(["render", &tsx.to_string_lossy(), "--composition", shot, "--frame", &frame.to_string(), "--w", &WIDE.to_string(), "--h", &tall.to_string(), "-o", &png.to_string_lossy()])
            .env("BEIMING_RAEA_FAULTS_CHECK", "0")
            .env("BEIMING_RAEA_CLIP_CHECK", "0")
            .output()
            .map_err(|e| format!("beiming_raea render: {e}"))?;
        if !drawn.status.success() {
            return Err(format!("beiming_raea render frame {frame}: {}", String::from_utf8_lossy(&drawn.stderr).lines().last().unwrap_or("")));
        }
        ring(&png, &j.seen.marks)?;
        // beiming_raea ask watches a picture move: the still as a second of video
        let made = Command::new("ffmpeg").args(["-y", "-loglevel", "error", "-loop", "1", "-i", &png.to_string_lossy(), "-t", "1", "-r", "10", "-pix_fmt", "yuv420p", &mp4.to_string_lossy()]).status().map_err(|e| format!("ffmpeg: {e}"))?;
        if !made.success() {
            return Err(format!("ffmpeg couldn't make {}", mp4.display()));
        }
        let mut cmd = Command::new(&me);
        cmd.args(["ask", &mp4.to_string_lossy(), &question(j), "--choose", "meant,mistake", "--brief", "none", "--json"]);
        if dry {
            cmd.arg("--dry");
        }
        let asked = cmd.output().map_err(|e| format!("beiming_raea ask: {e}"))?;
        let text = String::from_utf8_lossy(&asked.stdout);
        let first: Value = text.lines().find_map(|l| serde_json::from_str::<Value>(l).ok()).unwrap_or(Value::Null);
        let choice = first["choice"].as_str().or_else(|| first["answer"].as_str()).map(str::to_lowercase);
        let says = first["says"].as_str().unwrap_or("").to_string();
        let sure = first["value"].as_f64().unwrap_or(0.0);
        match choice.as_deref() {
            Some(c) if (c.contains("mistake") || c.contains("meant")) && sure < SURE => {
                out.push(format!("{:.2} {} -> unsure ({says}), not kept  (frame {frame}, {})", j.p, j.fault.key, png.display()));
            }
            Some(c) if c.contains("mistake") || c.contains("meant") => {
                let real = c.contains("mistake");
                rows.push(labels::row(&j.fault.key, real, "ask", shot, &j.x, &j.toks));
                out.push(format!("{:.2} {} -> {}{}  (frame {frame}, {})", j.p, j.fault.key, if real { "a mistake" } else { "meant" }, if says.is_empty() { String::new() } else { format!(": {says}") }, png.display()));
            }
            _ if dry => out.push(format!("{:.2} {} would be asked on frame {frame} ({})", j.p, j.fault.key, png.display())),
            _ => out.push(format!("{:.2} {} not answered: {}", j.p, j.fault.key, first["not_asked"].as_str().or(first["problem"].as_str()).unwrap_or(text.lines().next().unwrap_or("")))),
        }
    }
    labels::append(&project, &rows)?;
    out.push(format!("{} asked, {} answers kept as verdicts (by ask; a person's verdict outranks them) in {}", out.len(), rows.len(), project.join("review").join("faults.labels.jsonl").display()));
    Ok(out.join("\n"))
}
