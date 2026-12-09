//! Generation flows run: route.rs sends each step of a flow to a backend (made.app, fal, Replicate, OpenRouter, a Modal
//! endpoint, Fish Audio, a ComfyUI server, or a model the host runs locally) and run.rs makes them, cached by content; cli.rs is
//! `beiming_raea gen`. The flow format and hosted backends are beiming_raea-io-gen-core, ComfyUI import and export beiming_raea-io-gen-comfy,
//! both re-exported here under their old paths, as is fit (beiming_raea-io-gen-fit, a generated model measured and fitted).

pub mod cli;
mod hosted;
pub mod native;
pub mod route;
pub mod run;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod tests_tripo;
#[cfg(test)]
mod tests_keys;

pub use beiming_raea_io_gen_comfy as comfy;
pub use beiming_raea_io_gen_fit as fit;
pub use beiming_raea_io_gen_core::{direct, fal, fish, flow, http, made, modal, openrouter, replicate, setting, tripo, tsflow, types};
