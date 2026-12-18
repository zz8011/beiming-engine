//! The app's settings and folders under the feed's name. A setting is BEIMING_R3D_FEED_<name>;
//! the folders are ~/.beiming_r3d-feed and ~/.cache/beiming_r3d-feed.

use std::ffi::OsString;
use std::path::PathBuf;

/// BEIMING_R3D_FEED_<name>.
pub fn var_os(name: &str) -> Option<OsString> {
    std::env::var_os(format!("BEIMING_R3D_FEED_{name}"))
}

/// var_os as a string (None when it isn't one).
pub fn var(name: &str) -> Option<String> {
    var_os(name).and_then(|v| v.into_string().ok())
}

/// The app's folder: BEIMING_R3D_FEED_HOME when set, else ~/.beiming_r3d-feed.
pub fn home() -> PathBuf {
    if let Some(p) = var_os("HOME") {
        return PathBuf::from(p);
    }
    person()
}

/// The person's ~/.beiming_r3d-feed, whatever BEIMING_R3D_FEED_HOME says (an eval's home is its own, but its voices are the
/// person's).
pub fn person() -> PathBuf {
    made(user().join(".beiming_r3d-feed"))
}

/// The app's cache: ~/.cache/beiming_r3d-feed (models' weights live under it).
pub fn cache() -> PathBuf {
    made(user().join(".cache/beiming_r3d-feed"))
}

fn user() -> PathBuf {
    beiming_r3d_io_home::user_home().unwrap_or_else(|| PathBuf::from("."))
}

fn made(dir: PathBuf) -> PathBuf {
    let _ = std::fs::create_dir_all(&dir);
    dir
}
