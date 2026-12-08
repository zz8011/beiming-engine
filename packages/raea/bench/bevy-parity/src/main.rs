//! Bevy's own examples with the parity probe (docs/control.feature FC0a). BEIMING_RAEA_PARITY_EXAMPLE=stress_tests/many_cubes
//! picks one; the rest of the command line is the example's own (`-- --benchmark --instance-count 10000`).
//! tools/bevy-parity runs it beside the example's TSX port.

use bevy::prelude::*;

include!(concat!(env!("OUT_DIR"), "/registry.rs"));

/// The example's App: a fixed 60 fps clock (BEIMING_RAEA_PARITY_FPS) and the probe, before the example's own plugins.
pub fn parity_app() -> App {
    let mut app = App::new();
    let fps = std::env::var("BEIMING_RAEA_PARITY_FPS").ok().and_then(|f| f.parse().ok()).unwrap_or(60.0);
    beiming_raea_sys_parity::fixed_clock(&mut app, fps);
    beiming_raea_sys_parity::install(&mut app);
    if beiming_raea_sys_parity::headless() {
        app.set_runner(beiming_raea_sys_parity::run);
    }
    app
}

/// The example's DefaultPlugins, without WinitPlugin when it runs headless (beiming_raea_sys_parity::headless): no window
/// opens, and the window's cameras draw into the probe's offscreen image as they do with one.
pub fn plugins(g: impl PluginGroup) -> bevy::app::PluginGroupBuilder {
    let g = g.build();
    if beiming_raea_sys_parity::headless() { g.disable::<bevy::winit::WinitPlugin>().add_after::<bevy::winit::WinitPlugin>(beiming_raea_sys_parity::Reserve) } else { g }
}

fn main() {
    let ex = std::env::var("BEIMING_RAEA_PARITY_EXAMPLE").unwrap_or_default();
    if !run(&ex) {
        if BEVY_SRC.is_empty() {
            eprintln!("beiming_raea-bevy-parity: built without Bevy's examples: clone bevy v0.20.0 to BEVY_SRC (~/.cache/beiming_raea-vendor/bevy-0.20.0) and rebuild");
            std::process::exit(2);
        }
        eprintln!("beiming_raea-bevy-parity: BEIMING_RAEA_PARITY_EXAMPLE={ex:?} isn't in bench/bevy-parity/examples.list");
        std::process::exit(2);
    }
}
