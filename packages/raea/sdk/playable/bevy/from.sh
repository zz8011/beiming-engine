#!/usr/bin/env bash
# what programs.ts is made from (build.sh): the translator, raea's vendored bevy_pbr shaders, and the Bevy and naga it
# composes them with (Cargo.lock's lines)
set -euo pipefail
root=$(cd "$(dirname "$0")/../../.." && pwd)
{
  cat "$root"/tools/bevy-glsl/Cargo.toml "$root"/tools/bevy-glsl/src/*.rs
  find "$root/vendor/bevy_pbr/src" \( -name '*.wesl' -o -name '*.wgsl' \) | LC_ALL=C sort | xargs cat
  grep -A1 -E '^name = "(bevy_render|bevy_core_pipeline|bevy_shader)"$' "$root/Cargo.lock"
} | shasum -a 256 | cut -c1-64
