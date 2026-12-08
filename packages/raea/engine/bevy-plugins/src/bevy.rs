//! Bevy's own optional features (the declaration's builtin "bevy" entry): gamepads (gilrs), RectLight's LUTs, PCSS,
//! the pbr texture features, picking backends, gizmos, dev tools, hot reload, every image format, meshlets and Solari.
//! They need no plugin of beiming_raea's: turning a feature on puts its plugin in Bevy's DefaultPlugins, which beiming_raea-render's Engine
//! builds. One exception is handled here: bevy_audio's AudioPlugin plays to the device, not into beiming_raea's mixer, so a
//! render wouldn't hear it and a play would hear it twice. The Engine leaves it out; a TypeScript App that wants
//! Bevy's audio asks for it by name (`plugins: ["bevy_audio"]`). And under BEIMING_RAEA_OFFLINE the http asset source is left out.

use bevy::app::PluginGroupBuilder;
use bevy::prelude::*;

pub fn register() {
    beiming_raea_runtime_plugins::register(beiming_raea_runtime_plugins::Registered { name: "bevy", install: |_| {}, group: Some(group), on_demand: false });
    beiming_raea_runtime_plugins::register(beiming_raea_runtime_plugins::Registered {
        name: "bevy_audio",
        install: |app| {
            app.add_plugins(bevy::audio::AudioPlugin::default());
        },
        group: None,
        on_demand: true,
    });
}

fn group(b: PluginGroupBuilder) -> PluginGroupBuilder {
    let b = b.disable::<bevy::audio::AudioPlugin>();
    // BEIMING_RAEA_OFFLINE: no http(s) asset source, so a model or texture named by URL is refused rather than fetched
    if beiming_raea_io_home::offline("Bevy's http asset source").is_err() { b.disable::<bevy::asset::io::web::WebAssetPlugin>() } else { b }
}
