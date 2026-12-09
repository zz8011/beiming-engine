//! A project's compositions and components (docs/projects.feature PJ8): beiming_raea-app-registry's reading of its files.
use std::path::Path;

pub use beiming_raea_app_registry::{Component, Composition, Fix, How, Level, Lint, Prop, Registry, apply, scan};

/// What `beiming_raea context` reads of the project, as (section, text): its compositions and components as beiming_raea reads them.
pub fn context(from: &Path) -> Vec<(String, String)> {
    crate::doctor::registry_dir(from).map(|dir| ("PROJECT FILES (beiming_raea project scan)".to_string(), scan(&dir).summary())).into_iter().collect()
}
