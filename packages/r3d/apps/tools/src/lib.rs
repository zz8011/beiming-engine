//! The verbs that run beiming_r3d's local tools: sound (`beiming_r3d make sao`, `tokensynth`, `setup-audio`, `sounds`: foley and an
//! instrument's notes made by local models, and the open sample libraries), `beiming_r3d make splat` (footage trained into a
//! Gaussian splat), `beiming_r3d song` (a song's energy map, apps/tools/src/song.rs) and `beiming_r3d gen` (generation flows on
//! made.app, fal, Replicate, OpenRouter, Modal and ComfyUI, with sao as the local model: apps/tools/src/generate.rs).

pub mod generate;
/// `beiming_r3d make motion` and `beiming_r3d setup motion`: body motion made by Kimodo, on MLX on a Mac, on PyTorch elsewhere (apps/motion)
pub use beiming_r3d_app_motion as motion;
pub mod song;
pub mod sound;
pub mod splat;

/// the MCP servers `beiming_r3d skills install` offers an agent (blender, for a running Blender)
pub mod agent_mcp;
pub mod agent_hooks;
/// Grok Bot as a `beiming_r3d skills install` target: its copy staged on this Mac, and the links that finish it in Grok Bot
pub mod agent_grokbot;
/// where each agent reads a person's skills
pub mod agent_skills;
/// `beiming_r3d setup blender` and `beiming_r3d blender run`
pub mod blender;
