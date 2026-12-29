use super::*;

/// A 64x64 VP9 WebM with alpha, a red square on nothing (#113), made by this machine's ffmpeg; None without ffmpeg or
/// libvpx (the test then has nothing to read).
fn alpha_webm(dir: &Path) -> Option<PathBuf> {
    let p = dir.join("square.webm");
    let made = Command::new("ffmpeg")
        .args(["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=red@0.0:s=64x64:d=0.4,format=rgba,geq=r=255:g=0:b=0:a='if(lt(abs(X-32),16)*lt(abs(Y-32),16),255,0)'"])
        .args(["-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p", "-auto-alt-ref", "0"])
        .arg(&p)
        .status()
        .is_ok_and(|s| s.success());
    made.then_some(p)
}

#[test]
fn vp9_webm_keeps_its_alpha() {
    let dir = std::env::temp_dir().join(format!("beiming_r3d-ffmpeg-alpha-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let Some(webm) = alpha_webm(&dir) else { return eprintln!("skipped: no ffmpeg with libvpx-vp9 here") };
    // as made, and copied by ffmpeg's muxer, which writes the tag as ALPHA_MODE (#224)
    let copy = dir.join("copy.webm");
    let copied = Command::new("ffmpeg").args(["-v", "error", "-y", "-i"]).arg(&webm).args(["-c", "copy"]).arg(&copy).status().is_ok_and(|s| s.success());
    assert!(copied, "ffmpeg copies the WebM");
    for file in [&webm, &copy] {
        let mut d = Ffmpeg.open_video(file).expect("the ffmpeg backend opens a VP9 WebM");
        for t in [0.0, 0.2] {
            let f = d.frame_at(t).expect("a frame");
            let at = |x: usize, y: usize| f.rgba[(y * f.width as usize + x) * 4 + 3];
            assert_eq!((at(2, 2), at(32, 32)), (0, 255), "{} at {t} s: outside the square is transparent, inside opaque", file.display());
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
}

/// Where NVIDIA's encoder and decoder don't work (this Mac, a GPU without the driver's video libraries) the one-frame
/// tries fail, so BEIMING_R3D_NV=1 keeps libx264 and ffmpeg's own decoders instead of refusing (CR34)
#[test]
fn nv_falls_back_where_nvidia_isnt() {
    if Command::new("ffmpeg").arg("-version").output().is_err() {
        return eprintln!("skipped: no ffmpeg here");
    }
    if !Command::new("nvidia-smi").output().is_ok_and(|o| o.status.success()) {
        assert!(!nv_works(true) && !nv_works(false), "no NVIDIA here, so neither is used");
    }
    if std::env::var_os("BEIMING_R3D_NV").is_none() {
        assert!(!nv(true) && !nv(false), "off without BEIMING_R3D_NV=1");
    }
}

/// libx264's arguments are what they were, and the system's encoder (macOS's here, Windows' Media Foundation the same
/// way) takes a bitrate even when a quality is asked, and encodes with them (#279)
#[test]
fn a_system_encoder_takes_the_bitrate() {
    let o = |quality| EncodeOpts { width: 256, height: 256, fps: 30.0, kbps: 900, quality, nv12: false, realtime: false };
    assert_eq!(video_args("libx264", &o(Some(0.85))), ["-c:v", "libx264", "-preset", "medium", "-crf", "13"]);
    assert_eq!(video_args("libx264", &o(None)), ["-c:v", "libx264", "-preset", "medium", "-b:v", "900k", "-maxrate", "1350k", "-bufsize", "1800k"]);
    let args = video_args("h264_videotoolbox", &o(Some(0.85)));
    assert_eq!(args, ["-c:v", "h264_videotoolbox", "-b:v", "900k", "-maxrate", "1350k", "-bufsize", "1800k"]);
    if !lists("-encoders", "h264_videotoolbox") {
        return eprintln!("skipped the encode: no h264_videotoolbox in this ffmpeg");
    }
    let out = std::env::temp_dir().join(format!("beiming_r3d-ffmpeg-system-{}.mp4", std::process::id()));
    let ok = Command::new("ffmpeg").args(["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=256x256:d=0.3"]).args(&args).args(["-pix_fmt", "yuv420p"]).arg(&out).status().is_ok_and(|s| s.success());
    assert!(ok && std::fs::metadata(&out).is_ok_and(|m| m.len() > 500), "ffmpeg encodes with the system encoder's arguments");
    let _ = std::fs::remove_file(&out);
}

/// An MP4's and a QuickTime file's frame times, read from their own tables, are the ones ffprobe's packets give (up to
/// one shift of them all), with B-frames, at a rate that isn't whole, and the same frames come out either way.
#[test]
fn a_file_s_own_tables_give_ffprobe_s_frame_times() {
    let dir = std::env::temp_dir().join(format!("beiming_r3d-ffmpeg-tables-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let make = |name: &str, args: &[&str]| {
        let p = dir.join(name);
        let ok = Command::new("ffmpeg").args(["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=128x72:r=30000/1001:d=2", "-pix_fmt", "yuv420p"]).args(args).arg(&p).status().is_ok_and(|s| s.success());
        ok.then_some(p)
    };
    let files = [make("b.mp4", &["-c:v", "libx264", "-bf", "3"]), make("b.mov", &["-c:v", "libx264", "-bf", "2", "-g", "12"]), make("plain.mp4", &["-c:v", "mpeg4"])];
    let mut seen = 0;
    for f in files.into_iter().flatten() {
        let Some(tabled) = mov::frame_times(&f) else { panic!("{}: its tables weren't read", f.display()) };
        let (_, asked, ..) = probe_with(&f, None).unwrap();
        assert_eq!(tabled.len(), asked.len(), "{}: as many frames", f.display());
        for (a, b) in tabled.iter().zip(&asked) {
            assert!(((a - tabled[0]) - (b - asked[0])).abs() < 2e-4, "{}: {a} against {b}", f.display());
        }
        // and the decoder gives the same picture at a time either way
        let (info, pts, ..) = probe(&f).unwrap();
        assert_eq!(pts.len(), info.frames);
        let mut d = Ffmpeg.open_video(&f).unwrap();
        let at = d.frame_at(1.0).unwrap();
        assert!((at.pts - 1.0).abs() < 0.04, "{}: the frame at 1 s is at {}", f.display(), at.pts);
        seen += 1;
    }
    let _ = std::fs::remove_dir_all(&dir);
    if seen == 0 {
        eprintln!("skipped: no ffmpeg here to make a file with");
    }
    // a file in fragments, or of another kind, is asked of ffprobe as before
    assert!(mov::frame_times(Path::new("a.webm")).is_none());
}

/// Flat colours through the encoder come back within 2 levels, the file tagged limited-range BT.709
#[test]
fn a_render_s_colours_are_bt709_and_say_so() {
    if listed().is_none() || Command::new("ffmpeg").arg("-version").output().is_err() {
        return eprintln!("skipped: no ffmpeg with an H.264 encoder here");
    }
    let out = std::env::temp_dir().join(format!("beiming_r3d-ffmpeg-colour-{}.mp4", std::process::id()));
    for c in [[128, 128, 128], [255, 0, 0], [0, 255, 0], [0, 0, 255], [224, 172, 145], [10, 20, 90]] {
        let o = EncodeOpts { width: 1280, height: 720, fps: 24.0, kbps: 8000, quality: Some(0.95), nv12: false, realtime: false };
        let mut e = Ffmpeg.encoder(&out, &o).unwrap();
        let frame = [c[0], c[1], c[2], 255].repeat(1280 * 720);
        for _ in 0..3 {
            e.push(&frame).unwrap();
        }
        e.finish(None).unwrap();
        let got = Ffmpeg.open_video(&out).unwrap().frame_at(0.0).unwrap().rgba;
        assert!((0..3).all(|i| got[i].abs_diff(c[i]) <= 2), "{c:?} came back {:?}", &got[..3]);
    }
    let said = Command::new("ffprobe").args(["-v", "error", "-show_entries", "stream=color_range,color_space,color_transfer,color_primaries", "-of", "csv=p=0"]).arg(&out).output().unwrap();
    assert_eq!(String::from_utf8_lossy(&said.stdout).trim(), "tv,bt709,bt709,bt709");
    let _ = std::fs::remove_file(&out);
}
