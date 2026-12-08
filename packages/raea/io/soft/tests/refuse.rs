//! A file of another codec is refused from its moov box alone, and a rotation is read from it, without the file's
//! pictures being read (a 1 GB HEVC interview was read whole on every open to learn it wasn't H.264).
use std::path::{Path, PathBuf};
use std::process::Command;

fn made(dir: &Path, name: &str, args: &[&str]) -> Option<PathBuf> {
    let p = dir.join(name);
    Command::new("ffmpeg").args(["-v", "error", "-y"]).args(args).arg(&p).status().is_ok_and(|s| s.success()).then_some(p)
}

#[test]
fn another_codec_is_refused_by_its_tables_and_a_rotation_read_from_them() {
    let dir = std::env::temp_dir().join(format!("beiming_raea-soft-refuse-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let src = ["-f", "lavfi", "-i", "testsrc2=s=128x72:r=30:d=1", "-pix_fmt", "yuv420p"];
    let Some(other) = made(&dir, "other.mp4", &[&src[..], &["-c:v", "mpeg4"]].concat()) else { return eprintln!("skipped: no ffmpeg here") };
    let e = beiming_raea_io_soft::demux(&other, "avc1").err().expect("an MPEG-4 file isn't H.264");
    assert!(e.contains("mp4v, not avc1"), "{e}");
    // cut short after its moov, the refusal is the same: nothing past the tables was needed
    if let Some(front) = made(&dir, "front.mp4", &[&src[..], &["-c:v", "mpeg4", "-movflags", "+faststart"]].concat()) {
        let bytes = std::fs::read(&front).unwrap();
        let mdat = bytes.windows(4).position(|w| w == b"mdat").unwrap();
        std::fs::write(&front, &bytes[..mdat + 4]).unwrap();
        assert!(beiming_raea_io_soft::demux(&front, "avc1").err().unwrap().contains("mp4v, not avc1"));
        assert_eq!(beiming_raea_io_soft::rotation_of(&front), 0);
    }
    // an H.264 file is read as before, and one turned on its side says so
    if let Some(h264) = made(&dir, "h264.mp4", &[&src[..], &["-c:v", "libx264"]].concat()) {
        assert!(beiming_raea_io_soft::demux(&h264, "avc1").is_ok());
        assert_eq!(beiming_raea_io_soft::rotation_of(&h264), 0);
        let h = h264.to_string_lossy().to_string();
        if let Some(turned) = made(&dir, "turned.mp4", &["-display_rotation:v:0", "90", "-i", &h, "-c", "copy"]) {
            assert_eq!(beiming_raea_io_soft::rotation_of(&turned).rem_euclid(180), 90);
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
}
