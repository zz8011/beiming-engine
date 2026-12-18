//! beiming_r3d's command line, which the `beiming_r3d` binary (main.rs) and a plugin build (bin/beiming_r3d-bevy-sdk.rs) both run: the
//! dispatch and the help (cli.rs, usage.rs), the guides and a project's context (guide.rs), the small verbs (verbs.rs)
//! and the verbs of beiming_r3d's app crates.
use std::collections::HashMap;
use std::path::{Path, PathBuf};

use beiming_r3d_runtime_react::scene::{self as motion, *};
use beiming_r3d_runtime_export::*;
use beiming_r3d_app_tools as tools;
use serde_json::json;
use beiming_r3d_neural as neural;
use beiming_r3d_light as light;

mod cli;
mod guide;
use beiming_r3d_cli_refused as refused;
mod skill;
mod spec;
mod tests;
mod usage;
mod verbs;
pub use cli::cli;
use guide::*;
use usage::*;
use verbs::*;

/// The `beiming_r3d` process after its allocator (main.rs, and a build that installs a signer first): its exit code.
pub fn main() -> i32 {
    beiming_r3d_core_alloc::init();
    beiming_r3d_core_alloc::init_sites();
    beiming_r3d_runtime_react::startup_mark("main");
    let args = match usage::regroup(std::env::args().skip(1).collect()) {
        Ok(a) => a,
        Err(why) => {
            eprintln!("beiming_r3d: {why}");
            return 2;
        }
    };
    match args.first().map(String::as_str) {
        // `floor VIDEO.mp4 …`: the floor's measurable lines on an export, ranked P0-P3, as beiming_r3d check's floor pack reads them
        Some("floor") => beiming_r3d_app_check::cli_with(&args[1..], Vec::new()),
        // `ci …`: the gates' sound measurements and lightspeed's process measurements
        Some("ci") => beiming_r3d_app_ci::cli(&args[1..]),
        _ => {
            beiming_r3d_runtime_react::CLI.get_or_init(|| cli);
            beiming_r3d_runtime_react::start();
            cli(&args)
        }
    }
}
