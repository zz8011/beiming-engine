//! The default mix (DEFAULT_GRAPH): a bus-less music file ducks DEFAULT_DUCK_DB under talking, then comes back (two bounces' difference).
use crate::{RATE, Sound, offline::Cue};

#[test]
fn music_ducks_under_the_talking_by_default() {
    let dir = std::env::temp_dir().join(format!("beiming_raea-mixer-test-duck-{}", std::process::id())); std::fs::create_dir_all(&dir).unwrap();
    let tone = |name: &str, hz: f32| {
        let ch: Vec<f32> = (0..6 * RATE as usize).map(|i| 0.5 * (i as f32 * hz * std::f32::consts::TAU / RATE as f32).sin()).collect();
        crate::write_wav(&beiming_raea_io_media::Audio { rate: RATE, channels: vec![ch.clone(), ch] }, &dir.join(name)).unwrap();
        dir.join(name)
    };
    let (song, talk) = (tone("song.wav", 220.0), tone("interview_voice.wav", 990.0));
    let s = |k: &str, f: &std::path::Path, at: i64| Sound { key: k.into(), file: f.into(), at: at as f64 / 30.0, volume: 0.25, rate: 1.0, fade_in: 0.0, fade_out: 0.0, bus: None };
    let cues = |song_on: bool| -> Vec<Cue> { (0..150).map(|f| Cue { sounds: [song_on.then(|| s("song", &song, f)), (45..105).contains(&f).then(|| s("talk", &talk, f - 45))].into_iter().flatten().collect(), ..Default::default() }).collect() };
    let (both, alone) = (crate::offline::bounce_raw(&cues(true), 30.0).unwrap(), crate::offline::bounce_raw(&cues(false), 30.0).unwrap());
    let db = |a: f64, b: f64| { let r = (a * RATE as f64) as usize..(b * RATE as f64) as usize; let n = r.len() as f64; 10.0 * (r.map(|k| ((both.channels[0][k] - alone.channels[0].get(k).copied().unwrap_or(0.0)) as f64).powi(2)).sum::<f64>() / n).log10() };
    let (before, under, after) = (db(0.5, 1.4), db(2.2, 3.3), db(4.3, 4.9));
    assert!((under - before - crate::DEFAULT_DUCK_DB).abs() < 1.5, "the music under the talk is {:.1} dB from before it", under - before);
    assert!((after - before).abs() < 1.0, "the music came back to {:.1} dB from before", after - before);
}
