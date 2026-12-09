//! beiming_raea-page: HTML, CSS and React pages in Bevy (docs/blitz-bevy.feature), as one plugin, and a composition's page.
//! The layers under it: beiming_raea-sys-page (a Blitz document restyled, laid out and painted by Vello on Bevy's device),
//! beiming_raea-runtime-twins (a page's elements as Bevy entities, and a page over a camera), beiming_raea-runtime-dom (TSX roots on a
//! page: their scripts, events and media) and beiming_raea-runtime-input (pointer and keys to the page they hit). Here: the
//! composition's page (motion.rs, html.rs) and the page handed to a render's encoder (feed.rs).

pub mod feed;
pub mod html;
pub mod motion;
/// What the page asked for and didn't get (#34), said once when a render ends
pub use blitz_dom::not_applied;
/// B3 H11's scenarios: the hooks together (bench/bridge/run.sh)
#[cfg(test)]
mod scenarios;

use bevy::prelude::*;

/// Pages in an App: the page system, the twins (React roots' op ids from beiming_raea-runtime-dom), a page over a camera, and
/// getComputedStyle answered by the page's own cascade (stylo's).
pub struct PagePlugin;

impl Plugin for PagePlugin {
    fn build(&self, app: &mut App) {
        beiming_raea_runtime_dom::computed::register();
        beiming_raea_runtime_edit::register();
        app.add_plugins((
            beiming_raea_sys_page::PaintPlugin,
            beiming_raea_runtime_twins::bridge::BridgePlugin::<beiming_raea_runtime_dom::host::Roots>::default(),
            beiming_raea_runtime_twins::overlay::OverlayPlugin,
        ));
    }
}
