//! beiming_raea-rune-host: applies beiming_raea's op wire (core/wire, the Rust half of sdk/ui's wire.ts) to a tree and draws that
//! tree with Rune. docs/rune.feature in beiming_raea is the plan.

// the page and its styles, from their crates (beiming_raea-rune-page, beiming_raea-rune-style), at the paths they had here
pub use beiming_raea_rune_look::{dump, look};
pub use beiming_raea_rune_page::{css, events, images, input, kit, layout, measure, motion, page, report, runeprops, session, state, tailwind, tree, variants, view};

/// Rune over Bevy (docs/targets.feature T6c): the app in a Bevy window, and the check's frames drawn by Bevy's device
#[cfg(feature = "bevy")]
pub mod on_bevy;
/// the app's JS against its page, in beiming_raea-rune-js (kept under this name)
pub use beiming_raea_rune_js as js;
pub mod macapp;
pub mod script;
pub mod shot;
pub mod video;
pub mod window;

/// The op protocol version this host speaks: core/wire's, so a wire bump reaches this crate as a build error.
pub const OPS_VERSION: u32 = beiming_raea_core_wire::OPS_VERSION;

#[cfg(test)]
mod tests {
    #[test]
    fn links_rune_and_the_wire() {
        // Both dependencies resolve and link: Rune's view API and the wire's version.
        let _ = rune::col();
        assert_eq!(super::OPS_VERSION, 1);
    }
}
