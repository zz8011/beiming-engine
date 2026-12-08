//! An MP4 or QuickTime file's frame times from its own sample tables. Opening a video asked ffprobe for every packet's
//! time, and for these files ffprobe reads every packet to say it: each open of a 1 GB interview read 1 GB (two
//! minutes on a cloud Sprite's disk, 12-01), and a contact sheet opened its file once a frame.

use std::path::Path;

use beiming_raea_io_codec::mp4box::{be32, be64, boxes, child, moov_of};

/// Every frame's presentation time in seconds, sorted, as ffprobe's packets give them up to one shift of them all
/// (the decoder uses them from the first on). None for a file that isn't MP4 or QuickTime, one in fragments (mvex), and one
/// whose edit list does more than set where the track starts: those are asked of ffprobe as before.
pub(crate) fn frame_times(path: &Path) -> Option<Vec<f64>> {
    let ext = path.extension()?.to_string_lossy().to_ascii_lowercase();
    if !["mp4", "mov", "m4v"].contains(&ext.as_str()) {
        return None;
    }
    times_in(&moov_of(path)?)
}

fn times_in(moov: &[u8]) -> Option<Vec<f64>> {
    if child(moov, b"mvex").is_some() {
        return None;
    }
    for (k, trak) in boxes(moov) {
        if &k != b"trak" {
            continue;
        }
        let Some(mdia) = child(trak, b"mdia") else { continue };
        if child(mdia, b"hdlr").and_then(|h| h.get(8..12)) != Some(&b"vide"[..]) {
            continue;
        }
        // an edit list that plays the track from one place on is a shift of every time; one with a gap ahead of it,
        // or more than one piece, moves frames apart
        if let Some(elst) = child(trak, b"edts").and_then(|e| child(e, b"elst")) {
            if be32(elst, 4)? != 1 {
                return None;
            }
            let from = if elst.first() == Some(&1) { be64(elst, 16)? as i64 } else { be32(elst, 12)? as i32 as i64 };
            if from < 0 {
                return None;
            }
        }
        let mdhd = child(mdia, b"mdhd")?;
        let scale = if mdhd.first() == Some(&1) { be32(mdhd, 20)? } else { be32(mdhd, 12)? } as f64;
        if scale <= 0.0 {
            return None;
        }
        let stbl = child(child(mdia, b"minf")?, b"stbl")?;
        let stts = child(stbl, b"stts")?;
        let mut times: Vec<i64> = Vec::new();
        let mut dts = 0i64;
        for e in 0..be32(stts, 4)? as usize {
            let (n, d) = (be32(stts, 8 + e * 8)?, be32(stts, 12 + e * 8)? as i64);
            // a table that claims more frames than a day of 240 a second isn't one to trust
            if times.len() + n as usize > 20_736_000 {
                return None;
            }
            for _ in 0..n {
                times.push(dts);
                dts += d;
            }
        }
        if let Some(ctts) = child(stbl, b"ctts") {
            let mut i = 0usize;
            for e in 0..be32(ctts, 4)? as usize {
                // signed whatever the version says: QuickTime writes negative offsets in version 0 boxes
                let (n, off) = (be32(ctts, 8 + e * 8)? as usize, be32(ctts, 12 + e * 8)? as i32 as i64);
                for t in times.iter_mut().skip(i).take(n) {
                    *t += off;
                }
                i += n;
            }
        }
        if times.is_empty() {
            return None;
        }
        times.sort_unstable();
        return Some(times.into_iter().map(|t| t as f64 / scale).collect());
    }
    None
}
