//! A project's compositions and components (docs/projects.feature PJ8): beiming_r3d-app-registry's reading of its files.
use std::path::Path;

pub use beiming_r3d_app_registry::{Component, Composition, Fix, How, Level, Lint, Prop, Registry, apply, scan};

/// What `beiming_r3d context` reads of the project, as (section, text): its compositions and components as beiming_r3d reads them.
pub fn context(from: &Path) -> Vec<(String, String)> {
    crate::doctor::registry_dir(from).map(|dir| ("PROJECT FILES (beiming_r3d project scan)".to_string(), scan(&dir).summary())).into_iter().collect()
}
