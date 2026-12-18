<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/logo/cat-white.svg">
    <img src="docs/logo/cat-black.svg" width="72" alt="beiming-r3d's cat">
  </picture>
</p>

<h1 align="center">beiming-r3d</h1>

<p align="center"><b>Render Anything Engine</b> <i>(for Anyone)</i></p>

<p align="center">
  Tell your AI what to make. Videos, motion graphics, 3D and games, written as React and TypeScript<br>
  (the code your AI already writes) and rendered on your own GPU, faster than they play.
</p>

<p align="center">
  <a href="https://beiming-r3d.io">beiming-r3d.io</a> ·
  <a href="https://beiming-r3d.io/made/">Made in beiming-r3d</a> ·
  <a href="https://beiming-r3d.io/why/">Why beiming-r3d</a> ·
  <a href="https://beiming-r3d.io/learn/">Docs</a> ·
  <a href="https://github.com/beiming/beiming-r3d/releases">Releases</a>
</p>

<p align="center">
  <img alt="licence FSL-1.1-ALv2" src="https://img.shields.io/badge/licence-FSL--1.1--ALv2-black">
  <img alt="latest release" src="https://img.shields.io/github/v/release/beiming/beiming-r3d?label=release&color=black">
  <img alt="macOS, Apple Silicon" src="https://img.shields.io/badge/macOS-Apple%20Silicon-black">
  <img alt="Linux x86_64" src="https://img.shields.io/badge/Linux-x86__64-black">
  <img alt="Windows x86_64" src="https://img.shields.io/badge/Windows-x86__64-black">
</p>

---

> beiming-r3d releases experimentally and often, so the newest release is always on
> [Releases](https://github.com/beiming/beiming-r3d/releases). The app is unstable for now, especially on Linux and
> Windows: expect rough edges, and tell us what you hit in an [issue](https://github.com/beiming/beiming-r3d/issues), or
> from your agent with `beiming-r3d bug`.

## The app

The beiming-r3d app is where you make video, 3D and games with your AI. You ask in a chat; your own AI (Claude, ChatGPT, Kimi
or a local model) writes the beiming-r3d code and renders it; what it makes lands in the project's feed, where you watch it,
scrub it, mark it up and send it back with notes. Download it from [beiming-r3d.io](https://beiming-r3d.io) for the Mac, Windows or
Linux. It tells you when a new version is out; on the Mac it updates itself.

<p align="center">
  <a href="https://media.beiming-r3d.io/#goose-learns-beiming-r3d"><img src="docs/readme/goose-learns-beiming-r3d.jpg" width="720" alt="The beiming-r3d app tutorial"></a>
</p>

New to the app? **[Watch the tutorial](https://media.beiming-r3d.io/#goose-learns-beiming-r3d)** (5:50).

What the app does now:

- **The chat comes first** (0.1.5): your projects in a rail, the conversation in the middle, and `/goal` to keep an
  agent going until a condition you set holds.
- **A timeline you edit by hand** (0.1.4): trim, split and move clips, speed curves, freeze frames and keys, the way
  CapCut works, under every film, sound and scene.
- **Scenes you walk around in** (0.1.3): your agent posts a 3D scene and you walk through it, pin comments in it and
  move its parts by hand; every change is written into the scene's own code.
- **Index** (0.1.5): your folders, drives and Apple Photos made searchable by what's in them, on your Mac. On an M5 Pro,
  10,000 pictures were searchable in under a minute.
- **Review** (0.1.6): each project has a Review tab, every comment you leave reaches the agent, and export is one
  window.
- **Lighter** (0.1.6): the window gives back memory it's finished with and rests when nothing changes, 34% less CPU
  at rest.

The app and the engine are free. Pro adds cloud storage, search across your computers and publishing; Team puts up to
five people on one plan ([pricing](https://beiming-r3d.io/pricing/)). Each release's notes are on the
[releases page](https://github.com/beiming/beiming-r3d/releases).

## Install

```sh
curl -fsSL https://beiming-r3d.io/install | sh
```

The installer puts the `beiming-r3d` command under `~/.beiming-r3d`, links it into `~/.local/bin`, and adds beiming-r3d's agent skills to
`~/.claude/skills`, so Claude Code (or any agent that reads that folder) knows how to write, render and check beiming-r3d
work. Run it again to update. The engine is free and needs no account. Tarballs and checksums are on the
[releases page](https://github.com/beiming/beiming-r3d/releases).

Linux release builds also package an x86_64 AppImage of the engine command and
attach it and its SHA256 checksum beside the release archives.
Make it executable with `chmod +x beiming-r3d-*.AppImage`, then run
`./beiming-r3d-VERSION-linux-x86_64.AppImage --help` or pass the usual `beiming-r3d` arguments.
See [the AppImage release recipe](tools/release/README.md#linux-appimage) for build
instructions, runtime requirements and running without FUSE.

On Windows 10 or 11, in PowerShell:

```powershell
irm https://beiming-r3d.io/install.ps1 | iex
```

It does the same under `~\.beiming-r3d` and adds beiming-r3d to your PATH. beiming-r3d needs a DirectX 12 or Vulkan GPU driver; what
else it needs (the Visual C++ runtime, FFmpeg and uv) is in its `bin\` folder.

## Hello

A composition is a React component that draws a frame for a given moment:

```tsx
import { AbsoluteFill, Composition, interpolate, registerRoot, useCurrentFrame } from "beiming-r3d";

function Hello() {
  const f = useCurrentFrame();
  return <AbsoluteFill style={{ background: "#000", color: "#fff", fontSize: 120, opacity: interpolate(f, [0, 20], [0, 1]) }}>Hello</AbsoluteFill>;
}

registerRoot(() => <Composition id="hello" component={Hello} width={1920} height={1080} fps={30} durationInFrames={90} />);
```

```sh
beiming-r3d render hello.tsx -o hello.mp4
```

On an Apple Silicon Mac those 90 frames render in about a second. The same file can play live as a game
(`beiming-r3d play`), render one frame for an agent to look at (`-o frame.png --frame 45`), or be checked against a quality
floor (`beiming-r3d check hello.mp4`). `beiming-r3d init` starts a project, and `beiming-r3d --help` lists every verb.

## What it does

- **Video and motion graphics.** Layout, text, Tailwind, SVG and animation, composited on the GPU and encoded in
  hardware where the machine has it. Footage is cut by what's said in it (`beiming-r3d cut`), and `beiming-r3d check` catches clipped
  text, low contrast, unsafe areas, freezes and loudness problems before anyone watches.
- **Games.** Input, physics, sound and 3D, played live with `beiming-r3d play`, and exported as a program of their own
  (`beiming-r3d export-game`).
- **3D.** Scenes in TypeScript drawn by [Bevy](https://bevyengine.org) 0.20: cameras, lights, materials, glTF models,
  Gaussian splats, and Bevy plugins compiled into the engine. three.js work runs as it's written: a React Three Fiber
  scene inside `<R3F>`, or a three.js page's script inside `<Three program>`.
- **Sound.** One mixer for live play and offline render, instruments and effects, and local models for foley and
  instrument notes (`beiming-r3d make sao`, `beiming-r3d make tokensynth`).
- **Built for agents.** Everything it draws stays queryable as data, so an agent can render a frame, look at it, and
  fix what's wrong without a person in the loop.

## Made in beiming-r3d

Films, music videos, a tutorial and a game made with beiming-r3d are on [media.beiming-r3d.io](https://media.beiming-r3d.io). Six of them
come with their source in [beiming-r3d-films](https://github.com/beiming/beiming-r3d-films): each project's code under
Apache-2.0, to read, render and take apart, and its models, textures and sound for anyone with a free beiming-r3d account.

## Use it from your agent

- **Agent skills.** They live in [beiming-r3d-skills](https://github.com/beiming/beiming-r3d-skills), pinned here as
  [`skills/`](skills): `beiming-r3d` teaches an agent to write, render and check beiming-r3d compositions, 3D and games
  included. The installer adds it to `~/.claude/skills`, and `beiming-r3d skills install --agent NAME` to other agents.
- **Claude plugin.** The beiming-r3d skill and two hooks (beiming-r3d's quick check after a composition is saved, and media shown in
  the beiming-r3d app). In Claude Code: `/plugin install beiming-r3d --marketplace beiming/beiming-r3d-skills`. It's the `skills/`
  folder of beiming-r3d-skills, and `/plugin marketplace add beiming/beiming-r3d` installs the same one.
- **Craft guides.** `beiming-r3d guide` prints the floor every edit is held to and the guides for pitches, explainers, stories,
  games, motion, music and layout. `beiming-r3d context PROJECT` says what to read before working on a project.
- **Bug reports.** When an agent finds a bug in beiming-r3d itself, `beiming-r3d bug TITLE --text TEXT` sends it to beiming-r3d's server
  with beiming-r3d's version and the OS, no account needed. It sends words only: paths, emails and keys are taken out before
  it goes, and `--dry-run` prints what would go.

## Build from source

Requirements: [Rust](https://rustup.rs) (rustup reads the pinned version from rust-toolchain.toml), [bun](https://bun.sh)
and CMake. On macOS, Xcode's command-line tools; on Linux, the ALSA, fontconfig, udev, xkbcommon (with its X11
part, which the app targets' windows also load at run time) and Vulkan libraries and NASM (Ubuntu: `cmake ninja-build
nasm libasound2-dev libfontconfig1-dev libudev-dev libvulkan-dev libxkbcommon-dev libxkbcommon-x11-dev`), as public CI
installs them.

```sh
git clone https://github.com/beiming/beiming-r3d && cd beiming-r3d
cargo build --release -p beiming-r3d-cli --no-default-features
for d in sdk/r3d sdk/react/js sdk/react/tw; do (cd $d && bun install); done
target/release/beiming-r3d render sdk/react/bench/games/pong/edit.tsx -o pong.mp4
```

`--no-default-features` builds the public engine, as the releases are. The default features add one hosted service,
Content Credentials signed by beiming-r3d's signing server, which isn't part of this repository. beiming-r3d sends nothing on its
own: no telemetry, crash reports or update checks. What reaches the network is what you ask for (a remote URL in a
composition, a model downloaded on first use, a `beiming-r3d gen` step on a provider you hold a key for), and `BeimingBEIMING_R3D_OFFLINE=1`
refuses all of it. [docs/settings.md](docs/settings.md) lists the settings beiming-r3d reads.

## What's in here

The workspace is layered, from pure building blocks up to the command.

| Folder | What |
|---|---|
| [`core/`](core) | Pure building blocks: the kernel language (K, interpreted on the CPU and compiled to WGSL), easing and animation, shapes, fonts, the scene and wire formats |
| [`gpu/`](gpu) | The one shared GPU device and its telemetry |
| [`io/`](io) | Decode and encode (VideoToolbox, software codecs, AV1, a muxer), files, network, npm packages, traces |
| [`systems/`](systems) | Engine systems: layout, canvas, compositing, filters, mixing, speech, ML on ONNX Runtime, footage reading, lighting, contact checks for 3D parts, splats |
| [`runtime/`](runtime) | Running a composition: the JavaScript engine seam (JavaScriptCore on macOS, QuickJS elsewhere), React and HTML on Bevy, baking, encode, live play |
| [`engine/`](engine) | The renderer (`engine/render`), the in-process TypeScript bundler, the Bevy plugin catalog, and the `beiming-r3d` command itself (`engine/cli`) |
| [`apps/`](apps) | The crates behind the CLI's verbs: check, play, games, media |
| [`sdk/`](sdk) | `beiming-r3d`, the TypeScript SDK (`sdk/r3d`), its 3D, physics, audio, video and UI packages, the craft guides, and the agent skills |
| [`vendor/`](vendor) | Patched upstream crates, under their own licences ([`vendor/vendor.toml`](vendor/vendor.toml) says why each is patched) |
| [`tools/`](tools) | Build and release helpers |

Behaviour specs written in Gherkin (`.feature`) sit beside the code they describe.

## Licence

beiming-r3d is under the [Functional Source License 1.1, ALv2 Future License](LICENSE) (FSL-1.1-ALv2), copyright Shane
Murphy. Use it, change it, build on it and pass it on for anything except a product that competes with beiming-r3d. Each
version becomes Apache-2.0 two years after its release. Third-party parts keep their own licences; see
[NOTICE](NOTICE).
