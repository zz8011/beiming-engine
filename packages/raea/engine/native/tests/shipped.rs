//! A file importing a package beiming_raea ships (beiming_raea's own, or a project's with no node_modules) finds it in the React runtime's node_modules (#278): a release has
//! no node_modules above sdk/app, so `beiming_raea goal check` ended every render "Cannot find package 'react'". Its own test
//! binary: beiming_raea's home is read once a process.
#![cfg(feature = "modules")]
use std::fs;

#[test]
fn beiming_raeas_own_file_finds_the_react_beiming_raea_ships() {
    let home = std::env::temp_dir().join(format!("beiming_raea-native-shipped-{}", std::process::id()));
    let (pkg, own, theirs) = (home.join("sdk/react/js/node_modules/react"), home.join("sdk/app/src"), std::env::temp_dir().join("beiming_raea-native-elsewhere"));
    for d in [&pkg, &own] {
        fs::create_dir_all(d).unwrap();
    }
    fs::write(pkg.join("package.json"), r#"{"name":"react","main":"index.js"}"#).unwrap();
    fs::write(pkg.join("index.js"), "module.exports = {}").unwrap();
    // SAFETY: the one test here, before anything reads the environment
    unsafe { std::env::set_var("BEIMING_RAEA_HOME", &home) };
    assert_eq!(beiming_raea_native::node::resolve_file("react", &own, true).unwrap(), pkg.join("index.js"));
    // a project's file with no node_modules of its own gets the same React (brief.ts, a scene it registers): a release's
    // render was applied and then failed its checks on "Cannot find package 'react'"
    fs::create_dir_all(&theirs).unwrap();
    assert_eq!(beiming_raea_native::node::resolve_file("react", &theirs, true).unwrap(), pkg.join("index.js"));
    // its own copy, when it has one, wins
    let mine = theirs.join("node_modules/react");
    fs::create_dir_all(&mine).unwrap();
    fs::write(mine.join("package.json"), r#"{"name":"react","main":"index.js"}"#).unwrap();
    fs::write(mine.join("index.js"), "module.exports = {}").unwrap();
    assert_eq!(beiming_raea_native::node::resolve_file("react", &theirs, true).unwrap(), mine.join("index.js"));
    // a file asked for by its whole path is that file, on Windows too (`D:\..` was read as a package's name)
    let whole = pkg.join("index.js");
    assert_eq!(beiming_raea_native::node::resolve_file(whole.to_str().unwrap(), &theirs, true).unwrap(), whole);
    // and a package beiming_raea doesn't ship is still not found
    assert!(beiming_raea_native::node::resolve_file("left-pad", &own, true).unwrap_err().contains("Cannot find package 'left-pad'"));
    fs::remove_dir_all(&theirs).ok();
    fs::remove_dir_all(&home).ok();
}
