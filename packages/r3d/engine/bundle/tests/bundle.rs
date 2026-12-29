//! A work folder bundled as beiming_r3d's bundle_fresh lays it out: tsconfig `paths`, the automatic JSX runtime from
//! node_modules, process.env.NODE_ENV defined, and the same bytes from any folder (lightspeed T3: a bundle that names
//! its work folder changes every function the incremental bake compares).
use std::path::{Path, PathBuf};

fn folder(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("beiming_r3d-bundle-test-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    let w = |p: &str, s: &str| {
        let f = d.join(p);
        std::fs::create_dir_all(f.parent().unwrap()).unwrap();
        std::fs::write(f, s).unwrap();
    };
    w("tsconfig.json", r#"{ "compilerOptions": { "jsx": "react-jsx", "jsxImportSource": "react", "baseUrl": ".", "paths": { "@lib/*": ["./lib/*"] } } }"#);
    w("node_modules/react/package.json", r#"{ "name": "react", "version": "0.0.0", "exports": { "./jsx-runtime": "./jsx-runtime.js" } }"#);
    w("node_modules/react/jsx-runtime.js", "export const jsx = (t, p) => ({ t, p }); export const jsxs = jsx;");
    w("lib/greet.ts", "export const greet = (n: string): string => `hello ${n}`;");
    w("entry.tsx", "import { greet } from \"@lib/greet\";\nconst el = <div title={greet(\"beiming_r3d\")} />;\n(globalThis as any).out = [el, process.env.NODE_ENV];\n");
    d
}

#[test]
fn bundles_a_work_folder_the_same_from_anywhere() {
    let (a, b) = (folder("a"), folder("b-longer-name"));
    let ja = beiming_r3d_bundle::bundle(&a.join("entry.tsx")).expect("bundles").js;
    let jb = beiming_r3d_bundle::bundle(&b.join("entry.tsx")).expect("bundles").js;
    for d in [&a, &b] {
        let _ = std::fs::remove_dir_all(d);
    }
    assert!(ja.contains("hello ${n}"), "the paths alias resolved: {ja}");
    assert!(ja.contains("\"production\""), "NODE_ENV defined: {ja}");
    assert!(ja.contains("({ t, p })") || ja.contains("t,\n") || ja.contains("jsx"), "the automatic runtime from node_modules: {ja}");
    assert!(!ja.contains("<div"), "JSX compiled");
    assert!(!ja.contains(&*std::env::temp_dir().to_string_lossy()) && !ja.contains("beiming_r3d-bundle-test"), "no folder named: {ja}");
    assert_eq!(ja, jb, "the same bytes from two folders");
}

#[test]
fn reports_a_missing_import() {
    let d = folder("missing");
    std::fs::write(d.join("entry.tsx"), "import { x } from \"./nowhere\";\nconsole.log(x);\n").unwrap();
    let e = beiming_r3d_bundle::bundle(Path::new(&d.join("entry.tsx"))).expect_err("can't resolve it");
    let _ = std::fs::remove_dir_all(&d);
    assert!(e.contains("nowhere"), "names what it couldn't find: {e}");
}

/// CSS (A2): a global stylesheet with an @import and nesting, and a CSS module with `composes`, imported by the entry
fn css_folder(name: &str) -> PathBuf {
    let d = folder(name);
    let w = |p: &str, s: &str| std::fs::write(d.join(p), s).unwrap();
    w("base.css", "body { margin: 0 }\n");
    w("site.css", "@import \"./base.css\";\n.card { color: red; & .title { font-weight: 700 } }\n");
    w("card.module.css", ".shell { padding: 4px }\n.card { composes: shell; background: oklch(70% 0.1 200) }\n");
    w("entry.tsx", "import \"./site.css\";\nimport s from \"./card.module.css\";\n(globalThis as any).out = s.card;\n");
    d
}

#[test]
fn bundles_css_imports_and_modules() {
    let (a, b) = (css_folder("css-a"), css_folder("css-b-other"));
    let ba = beiming_r3d_bundle::bundle(&a.join("entry.tsx")).expect("bundles");
    let bb = beiming_r3d_bundle::bundle(&b.join("entry.tsx")).expect("bundles");
    for d in [&a, &b] {
        let _ = std::fs::remove_dir_all(d);
    }
    let css = &ba.css;
    // the order the modules run: site.css (base.css inlined first), then the module
    let (base, card, shell) = (css.find("margin: 0").unwrap_or_else(|| panic!("@import inlined: {css:?} js: {}", ba.js)), css.find(".card").unwrap(), css.find("shell").unwrap());
    assert!(base < card && card < shell, "in import order: {css}");
    assert!(css.contains(".card .title"), "nesting written out: {css}");
    assert!(!css.contains("oklch"), "oklch() lowered for Stylo: {css}");
    // the module's classes: its file, the class, its CSS's hash; `composes` adds the composed class
    let class = regex_like(&ba.js, "card-module_card_").expect("the module's class map in the script");
    assert!(css.contains(&format!(".{class}")), "the class {class} in the CSS: {css}");
    assert!(ba.js.contains("card-module_shell_"), "composes names the composed class: {}", ba.js);
    assert_eq!(ba, bb, "the same script and CSS from two folders");
}

/// the first token in `s` starting with `prefix`
fn regex_like(s: &str, prefix: &str) -> Option<String> {
    let i = s.find(prefix)?;
    Some(s[i..].chars().take_while(|c| c.is_alphanumeric() || *c == '_' || *c == '-').collect())
}

#[test]
fn no_css_is_empty() {
    let d = folder("no-css");
    let b = beiming_r3d_bundle::bundle(&d.join("entry.tsx")).expect("bundles");
    let _ = std::fs::remove_dir_all(&d);
    assert_eq!(b.css, "");
}

#[test]
fn a_slip_says_its_file_and_line() {
    let d = folder("slip");
    std::fs::write(d.join("film.tsx"), "export const a = 1;\nexport const B = () => <i/><b/>;\n").unwrap();
    std::fs::write(d.join("entry.tsx"), "import { a } from \"./film\";\nconsole.log(a);\n").unwrap();
    let e = beiming_r3d_bundle::bundle(&d.join("entry.tsx")).unwrap_err();
    let _ = std::fs::remove_dir_all(&d);
    assert!(e.starts_with("film.tsx:2:"), "{e}");
}

/// A script's bundle with the engine's resolution (script.rs, as react/js/bundle.ts did on bun's)
#[test]
fn bundles_a_script_with_the_engines_resolution() {
    let d = std::env::temp_dir().join(format!("beiming_r3d-bundle-script-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    let w = |p: &str, s: &str| {
        let f = d.join(p);
        std::fs::create_dir_all(f.parent().unwrap()).unwrap();
        std::fs::write(f, s).unwrap();
    };
    w("js/shims/test.ts", "export const test = (n: string) => 'TEST_SHIM:' + n;\n");
    w("js/shims/node/zlib.ts", "export const gzip = () => 'ZLIB_SHIM';\n");
    w("js/node_modules/react/package.json", r#"{ "name": "react", "main": "index.js" }"#);
    w("js/node_modules/react/index.js", "export const version = 'ENGINE_REACT';\n");
    // the fake SDK laid out as the real one (sdk/r3d/src under sdk/), with the import names in sdk/tsconfig.base.json's
    // paths, which is where the resolver reads "beiming_r3d" and "beiming_r3d/<module>" from (script.rs, docs/sdk.feature S1d; #90)
    w("sdk/r3d/src/index.tsx", "export * from \"./prelude\";\nexport const motion = 'MOTION_INDEX';\n");
    w("sdk/r3d/src/ecs.ts", "export const ecs = 'MOTION_ECS';\n");
    w("sdk/r3d/src/prelude.ts", "export const prelude = 'MOTION_PRELUDE';\n");
    w("sdk/tsconfig.base.json", r#"{ "compilerOptions": { "paths": { "beiming_r3d": ["./beiming_r3d/src/index.tsx"], "beiming_r3d/*": ["./beiming_r3d/src/*"] } } }"#);
    w("lib/aliased.ts", "export const aliased = 'ALIASED';\n");
    // the script's own folder carries another react: the engine's must win
    w("work/node_modules/react/package.json", r#"{ "name": "react", "main": "index.js" }"#);
    w("work/node_modules/react/index.js", "export const version = 'OTHER_REACT';\n");
    w("work/entry.ts", r#"
import { motion } from "beiming_r3d";
import { ecs } from "beiming_r3d/ecs";
import { prelude } from "beiming_r3d";
import { ecs as ecs2 } from "beiming_r3d/ecs";
import { test } from "bun:test";
import { gzip } from "zlib";
import fs from "node:fs";
import { aliased } from "~lib";
import { version } from "react";
(globalThis as any).out = [motion, ecs, prelude, ecs2 === ecs, test("x"), gzip(), aliased, version, typeof fs, FLAG];
"#);
    let script = beiming_r3d_bundle::script::Script {
        js: d.join("js"),
        motion: d.join("sdk/r3d/src"),
        shell: d.join("nope.ts"),
        aliases: [("~lib".to_string(), d.join("lib/aliased.ts"))].into_iter().collect(),
        stubs: vec!["fs".into()],
    };
    let o = beiming_r3d_bundle::Options { z3: false, script: Some(script.clone()), defines: vec![("FLAG".into(), "\"ON\"".into())], edit: None, stamps: false, ..Default::default() };
    let b = beiming_r3d_bundle::bundle_with(&d.join("work/entry.ts"), o).expect("bundles");
    for want in ["MOTION_INDEX", "MOTION_ECS", "MOTION_PRELUDE", "TEST_SHIM:", "ZLIB_SHIM", "ALIASED", "ENGINE_REACT", "isn't available in beiming_r3d's V8", "\"ON\""] {
        assert!(b.js.contains(want), "{want} in the bundle: {}", b.js);
    }
    assert!(!b.js.contains("OTHER_REACT"), "one React: the engine's");
    // a Node built-in beiming_r3d doesn't carry, not listed as a stub: the bundle fails, naming it
    w("work/bad.ts", "import { createServer } from \"http\";\nconsole.log(createServer);\n");
    let e = beiming_r3d_bundle::bundle_with(&d.join("work/bad.ts"), beiming_r3d_bundle::Options { z3: false, script: Some(script), defines: vec![], edit: None, stamps: false, ..Default::default() }).expect_err("http isn't carried");
    assert!(e.contains("\"http\" is a Node built-in") && e.contains("--node-stub http"), "{e}");
    let _ = std::fs::remove_dir_all(&d);
}

/// A composition's bundle sees the edit's own packages (edit.rs): its sources are copied to a work folder whose
/// node_modules is the engine's, so a package only the edit installed (motion/react) was missing. The edit's package
/// importing react gets the engine's React, not the edit's own copy.
#[test]
fn bundles_a_composition_with_the_edits_packages() {
    let d = std::env::temp_dir().join(format!("beiming_r3d-bundle-edit-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    let w = |p: &str, s: &str| {
        let f = d.join(p);
        std::fs::create_dir_all(f.parent().unwrap()).unwrap();
        std::fs::write(f, s).unwrap();
    };
    w("js/node_modules/react/package.json", r#"{ "name": "react", "main": "index.js" }"#);
    w("js/node_modules/react/index.js", "export const version = 'ENGINE_REACT';\n");
    // the edit's folder: its own react, and a package (with a subpath export, as motion/react) that imports react
    w("edit/node_modules/react/package.json", r#"{ "name": "react", "main": "index.js" }"#);
    w("edit/node_modules/react/index.js", "export const version = 'EDIT_REACT';\n");
    w("edit/node_modules/anim/package.json", r#"{ "name": "anim", "exports": { "./react": "./react.js" } }"#);
    w("edit/node_modules/anim/react.js", "import { version } from 'react';\nexport const anim = 'EDIT_ANIM with ' + version;\n");
    // the work folder beiming_r3d makes: the edit's source copied, node_modules the engine's
    w("work/src/edit.tsx", "import { anim } from 'anim/react';\nimport { version } from 'react';\n(globalThis as any).out = [anim, version];\n");
    w("work/entry.ts", "import './src/edit.tsx';\n");
    #[cfg(unix)]
    std::os::unix::fs::symlink(d.join("js/node_modules"), d.join("work/node_modules")).unwrap();
    let edit = beiming_r3d_bundle::edit::Edit { dir: d.join("edit"), js: d.join("js"), work: d.join("work") };
    let b = beiming_r3d_bundle::bundle_with(&d.join("work/entry.ts"), beiming_r3d_bundle::Options { edit: Some(edit), ..Default::default() }).expect("bundles");
    assert!(b.js.contains("EDIT_ANIM with ") && b.js.contains("ENGINE_REACT"), "the edit's package, the engine's React: {}", b.js);
    assert!(!b.js.contains("EDIT_REACT"), "one React: the engine's");
    // without it, as before: the edit's package isn't found, and Rolldown leaves it an external global (undefined when the
    // composition runs)
    let before = beiming_r3d_bundle::bundle_with(&d.join("work/entry.ts"), beiming_r3d_bundle::Options::default()).expect("bundles");
    assert!(!before.js.contains("EDIT_ANIM"), "anim/react only resolves from the edit's folder");
    let _ = std::fs::remove_dir_all(&d);
}

/// A package the edit's folders don't have resolves from the person's plugins (BEIMING_R3D_PLUGINS, ~/.beiming_r3d/plugins: what the
/// beiming_r3d app's Plugins page installs), after the edit's own: an edit that installed the same package keeps its copy.
#[test]
fn bundles_a_composition_with_the_persons_plugins() {
    let d = std::env::temp_dir().join(format!("beiming_r3d-bundle-plugins-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    let w = |p: &str, s: &str| {
        let f = d.join(p);
        std::fs::create_dir_all(f.parent().unwrap()).unwrap();
        std::fs::write(f, s).unwrap();
    };
    w("js/node_modules/react/package.json", r#"{ "name": "react", "main": "index.js" }"#);
    w("js/node_modules/react/index.js", "export const version = 'ENGINE_REACT';\n");
    w("plugins/node_modules/grain/package.json", r#"{ "name": "grain", "main": "index.js", "beiming_r3d": {} }"#);
    w("plugins/node_modules/grain/index.js", "import { version } from 'react';\nexport const grain = 'PLUGIN_GRAIN with ' + version;\n");
    w("plugins/node_modules/both/package.json", r#"{ "name": "both", "main": "index.js" }"#);
    w("plugins/node_modules/both/index.js", "export const both = 'PLUGIN_BOTH';\n");
    w("edit/node_modules/both/package.json", r#"{ "name": "both", "main": "index.js" }"#);
    w("edit/node_modules/both/index.js", "export const both = 'EDIT_BOTH';\n");
    w("work/src/edit.tsx", "import { grain } from 'grain';\nimport { both } from 'both';\n(globalThis as any).out = [grain, both];\n");
    w("work/entry.ts", "import './src/edit.tsx';\n");
    #[cfg(unix)]
    std::os::unix::fs::symlink(d.join("js/node_modules"), d.join("work/node_modules")).unwrap();
    // SAFETY: only this test reads BEIMING_R3D_PLUGINS
    unsafe { std::env::set_var("BEIMING_R3D_PLUGINS", d.join("plugins")) };
    let edit = beiming_r3d_bundle::edit::Edit { dir: d.join("edit"), js: d.join("js"), work: d.join("work") };
    let b = beiming_r3d_bundle::bundle_with(&d.join("work/entry.ts"), beiming_r3d_bundle::Options { edit: Some(edit), ..Default::default() }).expect("bundles");
    assert!(b.js.contains("PLUGIN_GRAIN with ") && b.js.contains("ENGINE_REACT"), "the plugin's package, the engine's React: {}", b.js);
    assert!(b.js.contains("EDIT_BOTH") && !b.js.contains("PLUGIN_BOTH"), "the edit's own copy first");
    let _ = std::fs::remove_dir_all(&d);
}

/// A package that imports the SDK ("beiming_r3d", "beiming_r3d/<module>") gets the work folder's copy of it, the one the edit's own
/// sources were pointed at, so the package's hooks read the same Clock (#151: a package in the project's node_modules
/// importing `beiming_r3d` was refused, "Can't find variable: beiming_r3d", while the same file imported by a relative path drew).
#[test]
fn a_package_importing_the_sdk_gets_the_work_folders_copy() {
    let d = std::env::temp_dir().join(format!("beiming_r3d-bundle-pkg-sdk-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    let w = |p: &str, s: &str| {
        let f = d.join(p);
        std::fs::create_dir_all(f.parent().unwrap()).unwrap();
        std::fs::write(f, s).unwrap();
    };
    // beiming_r3d's home: the SDK's sources and their names, the engine's node_modules under sdk/react/js
    w("home/sdk/tsconfig.base.json", r#"{ "compilerOptions": { "paths": { "beiming_r3d": ["./beiming_r3d/src/prelude.ts"], "beiming_r3d/clock": ["./app/src/clock.tsx"], "beiming_r3d/*": ["./beiming_r3d/src/*"], "@beiming_r3d/app": ["./app/src/index.ts"], "@beiming_r3d/app/*": ["./app/src/*"] } } }"#);
    w("home/sdk/r3d/src/prelude.ts", "export const prelude = 'SDK_ORIGINAL_PRELUDE';\n");
    w("home/sdk/r3d/src/easing.ts", "export const easing = 'SDK_ORIGINAL_EASING';\n");
    w("home/sdk/app/src/clock.tsx", "export const clock = 'SDK_ORIGINAL_CLOCK';\n");
    w("home/sdk/react/js/node_modules/react/package.json", r#"{ "name": "react", "main": "index.js" }"#);
    w("home/sdk/react/js/node_modules/react/index.js", "export const version = 'ENGINE_REACT';\n");
    // the work folder beiming_r3d makes: the SDK copied (motion/ and app/), the edit's source copied with its imports pointed
    w("work/motion/prelude.ts", "export const prelude = 'WORK_PRELUDE';\n");
    w("work/motion/easing.ts", "export const easing = 'WORK_EASING';\n");
    w("work/app/clock.tsx", "export const clock = 'WORK_CLOCK';\n");
    w("work/src/edit.tsx", "import { prelude } from '../motion/prelude';\nimport { bar } from 'vk-parts';\n(globalThis as any).out = [prelude, bar];\n");
    w("work/entry.ts", "import './src/edit.tsx';\n");
    // the edit's own package, importing the SDK by its names
    w("edit/node_modules/vk-parts/package.json", r#"{ "name": "vk-parts", "version": "0.0.1", "main": "index.tsx", "peerDependencies": { "beiming_r3d": "*" } }"#);
    w("edit/node_modules/vk-parts/index.tsx", "import { prelude } from 'beiming_r3d';\nimport { clock } from 'beiming_r3d/clock';\nimport { easing } from 'beiming_r3d/easing';\nexport const bar = [prelude, clock, easing].join(' ');\n");
    #[cfg(unix)]
    std::os::unix::fs::symlink(d.join("home/sdk/react/js/node_modules"), d.join("work/node_modules")).unwrap();
    let edit = beiming_r3d_bundle::edit::Edit { dir: d.join("edit"), js: d.join("home/sdk/react/js"), work: d.join("work") };
    let b = beiming_r3d_bundle::bundle_with(&d.join("work/entry.ts"), beiming_r3d_bundle::Options { edit: Some(edit), ..Default::default() }).expect("bundles");
    for want in ["WORK_PRELUDE", "WORK_CLOCK", "WORK_EASING"] {
        assert!(b.js.contains(want), "{want}: the package's SDK import is the work folder's copy: {}", b.js);
    }
    assert!(!b.js.contains("SDK_ORIGINAL"), "one SDK, the copy, not its sources: {}", b.js);
    // one copy of each module for the edit and the package alike
    assert_eq!(b.js.matches("WORK_PRELUDE").count(), 1, "{}", b.js);
    let _ = std::fs::remove_dir_all(&d);
}
