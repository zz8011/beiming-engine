//! Solids kept on disk between runs. An expression's mesh is the same every time this build makes it, and making it
//! is the cost: the boolean cuts of a furnished set were a quarter of the seconds its scene took to open, every time
//! it opened (a launch-film set, 11-10). A kept mesh is named by the expression and by this build (the running
//! program's size and time: another build may cut differently), and read back as the bytes that were written, so
//! what is drawn from it is what would have been made. BEIMING_R3D_SHAPE_CACHE=0 turns it off, =DIR moves it from beiming_r3d's
//! caches folder (shapes/ in it).

use crate::Tris;
use std::path::PathBuf;

/// beiming_r3d's caches folder, as beiming_r3d-io-home names it (this crate is below it): ~/Library/Caches/beiming_r3d on macOS,
/// %LOCALAPPDATA%\beiming_r3d\cache on Windows, $XDG_CACHE_HOME/beiming_r3d or ~/.cache/beiming_r3d elsewhere.
pub(crate) fn caches() -> Option<PathBuf> {
    let base = PathBuf::from(std::env::var_os(if cfg!(windows) { "LOCALAPPDATA" } else { "HOME" })?);
    if base.as_os_str().is_empty() {
        return None;
    }
    if cfg!(windows) {
        return Some(base.join("beiming_r3d").join("cache"));
    }
    if cfg!(target_os = "macos") {
        return Some(base.join("Library/Caches/beiming_r3d"));
    }
    let xdg = std::env::var_os("XDG_CACHE_HOME").map(PathBuf::from);
    Some(match xdg {
        Some(d) if d.is_absolute() => d,
        _ => base.join(".cache"),
    }
    .join("beiming_r3d"))
}

fn this_build() -> (u64, u128) {
    static BUILD: std::sync::OnceLock<(u64, u128)> = std::sync::OnceLock::new();
    *BUILD.get_or_init(|| {
        let m = std::env::current_exe().and_then(std::fs::metadata).ok();
        let t = m.as_ref().and_then(|m| m.modified().ok()).and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_nanos()).unwrap_or(0);
        (m.map(|m| m.len()).unwrap_or(0), t)
    })
}

/// Where the mesh for `expr` is kept, or None when nothing is (off, or no caches folder here).
pub fn place(expr: &str) -> Option<PathBuf> {
    let root = match std::env::var("BEIMING_R3D_SHAPE_CACHE") {
        Ok(v) if v == "0" => return None,
        Ok(v) if !v.is_empty() => PathBuf::from(v),
        _ => caches()?.join("shapes"),
    };
    let (len, time) = this_build();
    let files = files_read(expr);
    let mut key: u64 = 0xcbf2_9ce4_8422_2325;
    for b in expr.as_bytes().iter().chain(&len.to_le_bytes()).chain(&time.to_le_bytes()).chain(&files) {
        key = (key ^ *b as u64).wrapping_mul(0x100_0000_01b3);
    }
    Some(root.join(format!("{key:016x}-{:x}.tris", expr.len())))
}

/// The mesh files an expression reads (obj("..."), glb("..."), wherever they sit in it), each as its length and its
/// modified time. They go into the key, so a file written again at the same path is read again rather than drawn as
/// the mesh kept from the file it replaced (a scan remeshed in place kept drawing its first mesh, gambit, 11-17).
pub(crate) fn files_read(expr: &str) -> Vec<u8> {
    let mut out = Vec::new();
    for tag in ["obj(\"", "glb(\""] {
        for (i, _) in expr.match_indices(tag) {
            let rest = &expr[i + tag.len()..];
            let Some(end) = rest.find("\")") else { continue };
            // the path as the expression quotes it ({:?}): a backslash is written doubled
            let m = std::fs::metadata(rest[..end].replace("\\\\", "\\")).ok();
            let t = m.as_ref().and_then(|m| m.modified().ok()).and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_nanos()).unwrap_or(0);
            out.extend_from_slice(&m.map(|m| m.len()).unwrap_or(0).to_le_bytes());
            out.extend_from_slice(&t.to_le_bytes());
        }
    }
    out
}

const MAGIC: &[u8; 16] = b"beiming_r3d_tri1";
const HEADER_LEN: usize = MAGIC.len() + 8;

/// The mesh kept at `p`: None when there is none or it isn't whole (a write that was cut short).
pub fn read(p: &std::path::Path) -> Option<Tris> {
    let b = std::fs::read(p).ok()?;
    if b.len() < HEADER_LEN || &b[..MAGIC.len()] != MAGIC {
        return None;
    }
    let n = usize::try_from(u64::from_le_bytes(b.get(MAGIC.len()..HEADER_LEN)?.try_into().ok()?)).ok()?;
    let expected_len = n.checked_mul(24).and_then(|v| v.checked_add(HEADER_LEN))?;
    if b.len() != expected_len {
        return None;
    }
    let f = |at: usize| f32::from_le_bytes(b[at..at + 4].try_into().unwrap());
    let run = |from: usize| (0..n).map(|i| [f(from + i * 12), f(from + i * 12 + 4), f(from + i * 12 + 8)]).collect::<Vec<_>>();
    Some(Tris { positions: run(HEADER_LEN), normals: run(HEADER_LEN + n * 12) })
}

/// `t` kept at `p`, written beside it and moved into place so a reader never sees half of it. Failing is fine: the
/// mesh is made again next time.
pub fn write(p: &std::path::Path, t: &Tris) {
    if t.positions.len() != t.normals.len() {
        return;
    }
    let mut b = Vec::with_capacity(HEADER_LEN + t.positions.len() * 24);
    b.extend_from_slice(MAGIC);
    b.extend_from_slice(&(t.positions.len() as u64).to_le_bytes());
    for v in t.positions.iter().chain(&t.normals) {
        for x in v {
            b.extend_from_slice(&x.to_le_bytes());
        }
    }
    let Some(dir) = p.parent() else { return };
    let part = dir.join(format!(".{}.{}.part", p.file_name().unwrap_or_default().to_string_lossy(), std::process::id()));
    if std::fs::create_dir_all(dir).is_ok() && std::fs::write(&part, b).is_ok() && std::fs::rename(&part, p).is_err() {
        let _ = std::fs::remove_file(&part);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("beiming_r3d-shape-kept-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn roundtrip_writes_24_byte_header_and_exact_payload() {
        let dir = temp_dir("roundtrip");
        let p = dir.join("mesh.tris");
        let mesh = Tris {
            positions: vec![[1.0, -2.5, 3.25], [0.0, 0.5, -1.0], [4.0, 5.0, 6.0]],
            normals: vec![[0.0, 0.0, 1.0], [0.0, 1.0, 0.0], [1.0, 0.0, 0.0]],
        };
        write(&p, &mesh);
        let raw = std::fs::read(&p).unwrap();
        assert_eq!(raw.len(), HEADER_LEN + mesh.positions.len() * 24);
        assert_eq!(&raw[..MAGIC.len()], MAGIC);
        assert_eq!(u64::from_le_bytes(raw[MAGIC.len()..HEADER_LEN].try_into().unwrap()), 3);

        let back = read(&p).unwrap();
        assert_eq!(back.positions, mesh.positions);
        assert_eq!(back.normals, mesh.normals);

        let empty = Tris { positions: vec![], normals: vec![] };
        write(&p, &empty);
        assert_eq!(std::fs::read(&p).unwrap().len(), HEADER_LEN);
        let back_empty = read(&p).unwrap();
        assert!(back_empty.positions.is_empty() && back_empty.normals.is_empty());

        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn malformed_headers_and_overflow_counts_return_none_without_panic() {
        let dir = temp_dir("malformed");
        let p = dir.join("bad.tris");

        for len in [0usize, 8, MAGIC.len(), HEADER_LEN - 1] {
            let mut bytes = vec![0u8; len];
            let copy = len.min(MAGIC.len());
            bytes[..copy].copy_from_slice(&MAGIC[..copy]);
            std::fs::write(&p, &bytes).unwrap();
            assert!(read(&p).is_none(), "expected None for truncated header of len {len}");
        }

        let mut bad_magic = Vec::with_capacity(HEADER_LEN);
        bad_magic.extend_from_slice(b"wrong_magic_tri1");
        bad_magic.extend_from_slice(&0u64.to_le_bytes());
        std::fs::write(&p, &bad_magic).unwrap();
        assert!(read(&p).is_none());

        let mut trailing = Vec::with_capacity(HEADER_LEN + 1);
        trailing.extend_from_slice(MAGIC);
        trailing.extend_from_slice(&0u64.to_le_bytes());
        trailing.push(0);
        std::fs::write(&p, &trailing).unwrap();
        assert!(read(&p).is_none());

        let overflow_counts = [
            u64::MAX,
            (usize::MAX / 24 + 1) as u64,
            (usize::MAX / 24) as u64,
            1_000_000,
        ];
        for n in overflow_counts {
            let mut bytes = Vec::with_capacity(HEADER_LEN);
            bytes.extend_from_slice(MAGIC);
            bytes.extend_from_slice(&n.to_le_bytes());
            std::fs::write(&p, &bytes).unwrap();
            assert!(read(&p).is_none(), "expected None for malformed vertex count {n}");
        }

        std::fs::remove_dir_all(&dir).unwrap();
    }
}
