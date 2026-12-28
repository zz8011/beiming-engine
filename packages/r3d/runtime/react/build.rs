// beiming_r3d-bundle's library (bundle/: Rolldown, lightningcss, the Z3 compile), built with beiming_r3d-runtime-react and put beside the
// binaries (target/<profile>/libbeiming_r3d_bundle.dylib, .so on Linux, beiming_r3d_bundle.dll on Windows), where beiming_r3d loads it at run
// time (beiming_r3d-runtime-bundle's inproc). It's never a Cargo dependency: its crates' features would reach beiming_r3d's own
// (f60e0b7). Only builds that bundle need it (the `modules` feature, on a desktop); the exported game player (no default
// features) and the iPhone go without.
use std::path::PathBuf;
use std::process::Command;

fn main() {
    println!("cargo:rerun-if-changed=../../engine/bundle/src");
    println!("cargo:rerun-if-changed=../../engine/bundle/Cargo.toml");
    println!("cargo:rerun-if-changed=../../engine/bundle/Cargo.lock");
    println!("cargo:rerun-if-env-changed=BEIMING_R3D_BUNDLE_SKIP");
    let name = match std::env::var("CARGO_CFG_TARGET_OS").as_deref() {
        Ok("macos") => "libbeiming_r3d_bundle.dylib",
        Ok("linux") => "libbeiming_r3d_bundle.so",
        Ok("windows") => "beiming_r3d_bundle.dll",
        _ => return,
    };
    if std::env::var_os("CARGO_FEATURE_MODULES").is_none() || std::env::var_os("BEIMING_R3D_BUNDLE_SKIP").is_some() {
        return;
    }
    let manifest = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    // OUT_DIR is target/<profile>/build/beiming_r3d-runtime-react-<hash>/out, from Cargo 1.100 build/<package>/<hash>/out:
    // the binaries are beside build/
    let out = PathBuf::from(std::env::var("OUT_DIR").unwrap());
    let bins = out.ancestors().find(|p| p.ends_with("build")).and_then(|p| p.parent()).expect("target/<profile>").to_path_buf();
    // its own target folder inside the same target folder, so its build is kept between beiming_r3d's
    let target = bins.parent().expect("target").join("beiming_r3d-bundle");
    let cargo = std::env::var("CARGO").unwrap_or_else(|_| "cargo".into());
    // a cross build (Windows from Linux) builds the library for the same target, under target/beiming_r3d-bundle/<triple>
    let (triple, host) = (std::env::var("TARGET").unwrap(), std::env::var("HOST").unwrap());
    let cross = (triple != host).then_some(triple);
    let mut cmd = Command::new(cargo);
    cmd.args(["build", "--release", "--lib", "--manifest-path"]).arg(manifest.join("../../engine/bundle/Cargo.toml"));
    if let Some(t) = &cross {
        cmd.args(["--target", t]);
    }
    let status = cmd
        .arg("--target-dir")
        .arg(&target)
        // the outer build's target folder and profile settings aren't the library's
        .env_remove("CARGO_TARGET_DIR")
        .env_remove("CARGO_BUILD_TARGET_DIR")
        .status()
        .expect("cargo, to build beiming_r3d-bundle's library");
    assert!(status.success(), "beiming_r3d-bundle's library didn't build (bundle/); BEIMING_R3D_BUNDLE_SKIP=1 builds beiming_r3d without it");
    let lib = cross.map_or(target.clone(), |t| target.join(t)).join("release").join(name);
    // copied beside and renamed into place: a copy over the old file keeps its inode, whose code signature macOS has
    // cached, so the next process to load it was killed (SIGKILL, Code Signature Invalid; the legacy app's panel thread, 10-21)
    let tmp = bins.join(format!("{name}.new"));
    std::fs::copy(&lib, &tmp).and_then(|_| std::fs::rename(&tmp, bins.join(name))).unwrap_or_else(|e| panic!("{} -> {}: {e}", lib.display(), bins.display()));
}
