<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/zz8011/beiming-engine/main/docs/brand/kun-emblem-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/zz8011/beiming-engine/main/docs/brand/kun-emblem-light.svg" />
  <img src="https://raw.githubusercontent.com/zz8011/beiming-engine/main/docs/brand/kun-emblem-dark.svg" alt="Beiming Kun Emblem · 北冥鲲图腾" width="180" />
</picture>
<br />
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/zz8011/beiming-engine/main/docs/brand/wonderx-wordmark-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/zz8011/beiming-engine/main/docs/brand/wonderx-wordmark-light.svg" />
  <img src="https://raw.githubusercontent.com/zz8011/beiming-engine/main/docs/brand/wonderx-wordmark-dark.svg" alt="WonderX" width="200" />
</picture>

# 北冥引擎 · Beiming Engine

English · [简体中文](https://github.com/zz8011/beiming-engine/blob/main/README.zh-CN.md)

**Code is the film. What you envision is what renders.**

`Code to Video` · `Deterministic Cinema Engine`<br>
Named for the *Kun* of the northern abyss, Beiming keeps ruthless engineering determinism behind the curtain so intent lands without dice rolls or guesswork.

A 5-layer strict DAG core engine (`FilmIR v1`, three universal plugin SPIs, and zero-Base64 `FramePacket` frame streams), four deterministic render routes, in-repo headless 3D modeling and multi-view texture painting tools, a deterministic audio stack, 131 watchable films, plus one MCP entry for agents (eight tools) and plugins for four agent tools.

Geometry, lighting, ink lines, cameras, typography, and mixing are written as code, and every frame is determined solely by its frame number: re-renderable, traceable, and restylable.<br>
Craft carries intent; dig deep, never loud; below ninety there is no dignity; final creative judgment always belongs to the human.<br>
Hand-painted plates, pitch artwork, AI-generated imagery, or public-domain footage are used only as source assets, with provenance recorded per case in the archive.

<a href="https://github.com/zz8011/beiming-engine/blob/main/films/beiming-10s/README.md"><img src="https://raw.githubusercontent.com/zz8011/beiming-engine/main/media/preview.gif" width="100%" alt="Three shots from the Beiming sample: a dusk river city and ferry, a side profile of a sailor wearing glasses, and a seagrass-covered kun swimming overhead. Click to view the sample project and rebuild guide"></a>

<sub>*Beiming* concept sample · 10 s · <a href="https://github.com/zz8011/beiming-engine/blob/main/films/beiming-10s/README.md">sample project &amp; rebuild</a> · <a href="https://github.com/zz8011/beiming-engine/releases">releases</a></sub>

<br>

![three.js](https://img.shields.io/badge/three.js-r187-8C5F17?style=flat-square&labelColor=211F1C)
![WebGPU / TSL](https://img.shields.io/badge/WebGPU-TSL-B07D2B?style=flat-square&labelColor=211F1C)
![Rust / WASM](https://img.shields.io/badge/Rust-WASM-302E2A?style=flat-square&labelColor=211F1C)
![FFmpeg](https://img.shields.io/badge/FFmpeg-H.264-8C5F17?style=flat-square&labelColor=211F1C)
![License](https://img.shields.io/badge/code-MIT-ECC372?style=flat-square&labelColor=211F1C)

[**WonderX**](https://wonderx.video) · Browse cases & rights → [Casebook](https://github.com/zz8011/beiming-engine/blob/main/cases/INDEX.md) · Pick a route → [Four routes](https://github.com/zz8011/beiming-engine/blob/main/routes/README.md) · Architecture → [5-layer DAG spec](https://github.com/zz8011/beiming-engine/blob/main/docs/specs/2026-12-06-core-refactor-spec.md) · Guide for agents → [AGENTS.md](https://github.com/zz8011/beiming-engine/blob/main/AGENTS.md) / [Agent Reference](https://github.com/zz8011/beiming-engine/blob/main/docs/AGENT_REFERENCE.md) · [Releases](https://github.com/zz8011/beiming-engine/releases) · [Docs map](https://github.com/zz8011/beiming-engine/blob/main/docs/README.md)

</div>

---

## What It Is

Beiming writes a film as code: geometry, lighting, cameras, typography, and the mix are all programs, rendered frame by frame, composited, and encoded into video. Every frame is determined solely by its frame number, so any frame can be re-rendered on its own and a new look is a code change. It is a deterministic film pipeline built for agents: Claude Code, Codex, Cursor, and the Gemini CLI connect through a single entry, submit a film document, probe one frame, render the whole film, and read the result back.

| Works today | Not yet |
|---|---|
| `npm install -g beiming-engine-server` is enough to make films: run `beiming setup` once in the folder that will hold them, and one `beiming` command covers four render routes, audio, automated QA, and review records | Route D needs a separate path-tracing runtime; Beiming's own models (the Kun, the Peng, and so on) are source code of the film *Beiming* and live only in the repository |
| The same package also checks your machine, runs the built-in headless 3D modeler (`beiming for3d`), and connects Beiming to an agent | The route B renderer is fetched during install or by `beiming setup`; if both fail, run `beiming install r3d` once |
| Agents use the eight tools behind `beiming mcp connect` to open a workspace, probe a frame, and render a full film | Only rendering is wired through this entry; verify, deliver, review, and the other actions are not ([itemized list](https://github.com/zz8011/beiming-engine/blob/main/beiming/api/RENDER.md)) |
| A 3D modeling kernel that runs without a GPU, and local multi-view texture painting; everything runs offline on your workstation or self-hosted CI | No cloud hosting, and not a drag-and-drop editor or modeling app |

<a href="https://github.com/zz8011/beiming-engine/blob/main/docs/cases/gt3rs-provoke-v6/README.md"><img src="https://raw.githubusercontent.com/zz8011/beiming-engine/main/site/data/posters/gt3rs-provoke-v6.jpg" width="100%" alt="Finale frame of the PROVOKE: 9,000 RPM v6 pure-native 3D sample: heavy braking on a rain-slick overpass under a natively rendered BEIMING-ENGINE steel gantry. Click to view case specs"></a>

<sub><i>PROVOKE: 9,000 RPM</i> · 60 s · native 4K · all 1,440 frames rendered from code, no generated video clips · <a href="https://github.com/zz8011/beiming-engine/blob/main/docs/cases/gt3rs-provoke-v6/README.md">specs</a> · <a href="https://github.com/zz8011/beiming-engine/blob/main/docs/cases/gt3rs-provoke-v6/WORKFLOW.md">how it was made</a> · <a href="https://github.com/zz8011/beiming-engine/releases">releases</a></sub>

**Open-Core Boundary**

This repository keeps a strict open-core boundary, holding the deterministic cinema kernel and local toolchain.

| Layer | Role | Boundary |
|---|---|---|
| **Layer 1 · Origin & Ethos** | [**WonderX (万有戏)**](https://wonderx.video) | Built by film-industry veterans alongside graphics and AI-engine engineers. *Every story finds its listener; what you envision is what renders.* |
| **Layer 2 · Open Deterministic Core** | `zz8011/beiming-engine` (MIT) | This repository: a `Code to Video` cinema engine built for traceability and per-layer control, running offline on local workstations and self-hosted CI |
| **Layer 3 · Commercial Cloud Extension** | Offered separately by WonderX (closed-source) | Enterprise-scale production orchestration, hosted rendering, collaborative studio surfaces, and audited delivery; one-way read-only dependency over the open core, not distributed here |

## Four Ways to Start

All four begin with the same step: get the `beiming` command on your machine. You need Node.js >= 22 (24 recommended, see `.nvmrc`) and FFmpeg >= 7 (with libx264); per-platform setup is in [docs/SETUP.md](https://github.com/zz8011/beiming-engine/blob/main/docs/SETUP.md).

To connect it to an agent, make films, or model (ways 1, 2, and 3), the npm package is enough:

```sh
npm install -g beiming-engine-server
beiming doctor    # read-only check: lists what is missing with the exact fix command
```

`postinstall` automatically fetches the precompiled route B native runtime for your platform. npm 12 and later skip install scripts by default and warn that 3 packages had them blocked; you can ignore that warning, because `beiming setup` fetches the runtime instead. Offline or mirror errors never block either step and can be retried with `beiming install r3d`. Making films also needs uv or Python 3.12, for audio and fonts.

Changing the engine or rebuilding the samples (way 4) needs a checkout:

```sh
git clone https://github.com/zz8011/beiming-engine && cd beiming-engine
npm ci
npm link          # beiming now works from any directory
beiming setup     # install the headless browser and the in-repo Python environment
beiming doctor
```

### 1. Connect it to your agent

Installing the plugin brings three skills ([make a film](https://github.com/zz8011/beiming-engine/blob/main/skills/beiming-film/SKILL.md), [3D modeling](https://github.com/zz8011/beiming-engine/blob/main/skills/beiming-model/SKILL.md), [writing shaders](https://github.com/zz8011/beiming-engine/blob/main/skills/beiming-tsl/SKILL.md)) and one connection; use the right-hand column if you only want the connection. Both connect to `beiming mcp connect`, so both need the `beiming` command on your machine first.

| Tool | Install the plugin | Register the connection only |
|---|---|---|
| Claude Code | `claude plugin marketplace add zz8011/beiming-engine`<br>`claude plugin install beiming@beiming` | `beiming mcp setup claude --yes` |
| Codex | `codex plugin marketplace add zz8011/beiming-engine`<br>`codex plugin add beiming@beiming` | `beiming mcp setup codex --yes` |
| Gemini CLI | `gemini extensions install https://github.com/zz8011/beiming-engine` | `beiming mcp setup gemini --yes` |
| Cursor | No command-line plugin install; the manifest is `.cursor-plugin/plugin.json` | `beiming mcp setup cursor --yes` (writes the current project's `.cursor/mcp.json`) |

Without `--yes`, `beiming mcp setup <tool>` only prints what it would do and changes nothing. Installing the plugin currently copies the whole repository (about 440 MB).

Once connected the agent has eight engine tools (`capabilities`, `index`, `compile`, `probe`, `run`, `inspect`, `diff`, `job`), and `beiming mcp setup <tool>` also registers the built-in 3D modeling MCP (`beiming for3d mcp`, 4 tools). A film goes `compile` (submit the film document), `probe` (render one frame), `run` (render the film), `job` (check progress); the exact calls and what is not wired yet are in [beiming/api/RENDER.md](https://github.com/zz8011/beiming-engine/blob/main/beiming/api/RENDER.md).

Render backends written by others install as plugins with no change to Beiming's code: `beiming plugin add <dir>`; once installed they show up in the capability list and can render. The format and a minimal example are in [docs/PLUGINS.md](https://github.com/zz8011/beiming-engine/blob/main/docs/PLUGINS.md); this version loads render backends only.

### 2. Make a film from the command line

```sh
mkdir my-films                               # the folder for your films; any place, any name
cd my-films
beiming setup                                # once: add the engine files, install the headless browser and the Python environment
beiming new a my-film --title 晨渡           # scaffold films/my-film/ from a route template (same for b, c, d)
beiming fonts fetch --only ma-shan-zheng,noto-sans-sc   # route A only, once per film folder: fetch the two fonts the template uses (about 24 MB, not committed)
beiming fonts subset films/my-film           # route A only: subset fonts to the text in the film
beiming film stills films/my-film            # look at a few still frames first
beiming film build films/my-film             # write films/my-film/brief.md and one line per shot in film.json first; working render into films/my-film/out/<run-id>/
beiming film status films/my-film            # where you are and what to run next: the final needs your OK on the stills and a reviewed draft
beiming film build films/my-film --final     # final render with automated QA
```

The films in `films/` are yours. After you install a newer engine, the first `beiming` command you run in this folder swaps in the new engine files and leaves `films/` alone; reinstalling and uninstalling leave it alone too. If you have a checkout, start from `beiming new` right inside it. The route B renderer is already there after install or `beiming setup`; in the engine repository you can also compile it yourself with `beiming b build-runtime` (needs Rust, Bun, and GPU drivers). The route D renderer is not shipped with the engine; if you have one, point `BEIMING_PT_BIN` to it. Before the first route D film in each folder, fetch the title font: `beiming fonts fetch --only noto-sans-sc` (about 18 MB). To pick a route read [routes/README.md](https://github.com/zz8011/beiming-engine/blob/main/routes/README.md); every subcommand is in `beiming --help` and [docs/CLI.md](https://github.com/zz8011/beiming-engine/blob/main/docs/CLI.md).

### 3. 3D modeling and textures

```sh
npm run for3d:smoke                              # engine repository only: verify the 3D modeling kernel (Rust/WASM, no GPU)
beiming for3d spec                               # print the built-in 3D modeling pipeline syntax (works from npm install)
beiming paint --help                             # local multi-view texture painting
beiming film paint-plan --help                   # in-film paint plans, approval and background runs
beiming dcc sync --help                          # export sync bundles for Blender / Unreal (experimental)
```

Models export as GLB, STEP, 3MF, STL, or SVG. Painting uses procedural drawing or your local ComfyUI by default and sends no prompts out; paid cloud painting can only be approved by a person, never by the agent.

### 4. Watch films and rebuild the sample

The showcase site can be built and previewed offline locally (see [site/CONTRACT.md](https://github.com/zz8011/beiming-engine/blob/main/site/CONTRACT.md)); projects and rights records live in the [casebook](https://github.com/zz8011/beiming-engine/blob/main/cases/INDEX.md). These commands exist only in the engine repository:

```sh
npm run beiming:build                                      # rebuild the 10 s Beiming sample out/beiming.mp4 (add -- --4k for 3840x2080)
npm run site:build                                         # build the showcase site locally into out/site/
npm run cases:list                                         # list archive records and rights status
npm run cases:restore -- style-02-watercolor --source-only # restore one record's source into out/casebook/; add --download for assets
```

| What | Count | Notes |
|---|---:|---|
| On the showcase site | 131 films | 1 Beiming Style cel-shaded short, 99 Beiming code-animation style films, 7 PPT story films, and 24 keynote animations (finished films only) |
| In the repository archive | 96 records | 95 creative and experimental projects plus 1 shared resource pack; includes look experiments and technical previews, not 96 formal works |

## The Four Render Routes

| Route | Role | Manual |
|---|---|---|
| **A · Beiming Style · WebGL Cel-Shading** | Deterministic Beiming cel-shading: procedural geometry, three-band toon lighting, screen-space ink outlines, Kuwahara brushwork, and plate parallax (optional `--renderer offscreen` WebGPU) | [routes/a-webgl](https://github.com/zz8011/beiming-engine/blob/main/routes/a-webgl/README.md) |
| **B · Beiming Native Edition (BNE)** | General native rendering ("render anything") that can reuse Beiming assets without requiring the Beiming look; written as a TSX composition and rendered frame by frame by the native GPU runtime built out-of-repo from `packages/r3d/` | [routes/b-native](https://github.com/zz8011/beiming-engine/blob/main/routes/b-native/README.md) |
| **C · Beiming Code-Animation Styles · 86 Styles** | Method library for page-based code animation plus the C template (including 33 executable craft-style cards); shares the page or offscreen renderer with A rather than adding another GPU backend | [routes/c-style](https://github.com/zz8011/beiming-engine/blob/main/routes/c-style/README.md) |
| **D · Beiming Ray Tracing · Physical Path Tracing** | Deterministic physically based 3D rendering: global illumination, area-light soft shadows, brushed metal, and volumetric effects via an external MIT path-tracing runtime (`BEIMING_PT_BIN`) | [routes/d-pathtrace](https://github.com/zz8011/beiming-engine/blob/main/routes/d-pathtrace/README.md) |

Each route is verified independently and evidence is never mixed across routes; execution-surface coverage is tracked in [docs/TRACKS.md](https://github.com/zz8011/beiming-engine/blob/main/docs/TRACKS.md).

## How Reproducibility Is Enforced

Reproducibility relies on verifiable engineering constraints rather than lucky generations:

- **Frame-number only**: film code never reads wall-clock time and seeds all randomness, so any frame can be re-rendered in isolation or across parallel workers; in the engine repository you can check multi-worker seams with `npm run determinism -- films/my-film --seams --workers 4`.
- **Single film description**: shots and events are integer frames, and the film description is the only time source ([engine/production](https://github.com/zz8011/beiming-engine/blob/main/engine/production/README.md)).
- **Automated QA**: the build chain verifies frame count, resolution, audio tracks, decode integrity, and on-screen text ([criteria](https://github.com/zz8011/beiming-engine/blob/main/docs/quality/QA-GATE.md)).
- **Pixel baselines**: shared visual changes are diffed pixel-by-pixel against registered references, and intentional shifts require human sign-off ([policy](https://github.com/zz8011/beiming-engine/blob/main/docs/style-baselines/POLICY.md)).
- **Review flow**: a new film gets its final render only after the user approves the stills, an agent that did not make the film has reviewed a draft, and every problem found has an outcome; "delivered" is recorded only after the user accepts the final render ([creative review](https://github.com/zz8011/beiming-engine/blob/main/docs/creative-review/README.md)).

## The Nine Engine Layers

Routes A and C share a picture engine split into nine layers by responsibility:

| Layer | What it does | Code |
|---|---|---|
| **Form** | Profile lofting, airfoil fins, spine-wave swimming, seeded scattering, plus mesh repair, retopology, UVs, and physical audits | [`engine/form`](https://github.com/zz8011/beiming-engine/tree/main/engine/form) |
| **Light** | Three-band toon shading, quantized shadows, rim and under-fill light, with optional mottled and weathered surface layers | [`engine/shade`](https://github.com/zz8011/beiming-engine/tree/main/engine/shade) |
| **Stage** | Painted plates as 3D cards and layered domes, so camera moves produce natural parallax | [`engine/stage`](https://github.com/zz8011/beiming-engine/tree/main/engine/stage) |
| **Brush** | Screen-space ink lines, aerial perspective, bloom, grading, Kuwahara brushwork, and paper grain | [`engine/look`](https://github.com/zz8011/beiming-engine/tree/main/engine/look) |
| **Figure** | Canvas 2D stroke-by-stroke characters (paths, variable-width ink, bleed mottling) and multi-view atlas projection | [`engine/paint`](https://github.com/zz8011/beiming-engine/tree/main/engine/paint) |
| **Overlay** | Display layer and brush-lettered titles, composited last and always sharp | [`engine/overlay`](https://github.com/zz8011/beiming-engine/tree/main/engine/overlay) |
| **Time** | Layered clocks and deterministic math and random utilities | [`engine/core`](https://github.com/zz8011/beiming-engine/tree/main/engine/core) |
| **Sound** | Deterministic SFX routing, synthesis, mixing, loudness and beat QA, voice, and subtitles | [`engine/audio`](https://github.com/zz8011/beiming-engine/tree/main/engine/audio) |
| **Film** | Headless-browser frame capture, parallel workers, and FFmpeg encoding | [`engine/render`](https://github.com/zz8011/beiming-engine/tree/main/engine/render) |

## Repository Map

```text
core/       the new core: foundation, film-document compiler, render backends, compositing and muxing, job store, media and verification, the agent entry (eight tools)
routes/     the four render routes: guide, four manuals and templates, directing method
films/      film folders (created by beiming new; films/<name>/out/ is not committed)
engine/     the nine picture-engine layers, plus film description, offscreen host and the route B / D render entries
packages/   in-repo packages: aesthetic gates aesthetic-gates/, audio mastering audio/, 3D modeling kernel for3d/, route B runtime source r3d/
beiming/    the parts of the older middle layer still in use: cards, frame sources, contracts and guards, plus the render wiring and plugin registry behind the eight tools
tools/      the beiming subcommands, plus QA, repo checks, compliance, evals and other maintenance tools
skills/     the three public skills shipped with the plugin
site/       showcase site source, built into out/site/
cases/      archive records
tests/      contract, governance, render, invariant and tool tests
docs/       all documentation: index in docs/README.md, commands in docs/CLI.md, architecture decisions in docs/DECISIONS.md
assets/ audio/ fonts/ media/   painted plates and paper grain, Beiming audio, font subsets and licences, promo media
```

Core layering and dependency rules are in the [architecture spec](https://github.com/zz8011/beiming-engine/blob/main/docs/specs/2026-12-06-core-refactor-spec.md) and the [decision record](https://github.com/zz8011/beiming-engine/blob/main/docs/DECISIONS.md).

## Contributing

See [CONTRIBUTING.md](https://github.com/zz8011/beiming-engine/blob/main/CONTRIBUTING.md) for how to submit changes and [docs/FAQ.md](https://github.com/zz8011/beiming-engine/blob/main/docs/FAQ.md) for common questions. User-facing commands are all `beiming <subcommand>`; npm scripts meant only for development and maintenance are cataloged in [docs/CLI.md](https://github.com/zz8011/beiming-engine/blob/main/docs/CLI.md). Day-to-day checks:

```sh
npm test                 # all Node and Python tests (missing prerequisites skip with a reason)
npm run check            # full checks (conventions, compliance, casebook, changelog fragments)
npm run check:pre-push   # fast pre-push pack (architecture guard, lint, changelog and core rules)
npm run comp:scan        # scan for secrets, local paths and licence boundaries
```

Every PR runs `.github/workflows/ci.yml` (unit tests, repo conventions, GPU-free software smoke renders, environment self-checks on Linux and Windows). To reproduce CI locally see [tests/ci/README.md](https://github.com/zz8011/beiming-engine/blob/main/tests/ci/README.md). Check the repository out with LF line endings (pinned by `.gitattributes`); Windows notes are in [THIRD-PARTY.md section 5](https://github.com/zz8011/beiming-engine/blob/main/THIRD-PARTY.md#5-windows-注意). Releases are cut by a maintainer running `.github/workflows/release.yml` by hand from Actions (dry run by default); see [docs/RELEASING.md](https://github.com/zz8011/beiming-engine/blob/main/docs/RELEASING.md).

## Rights & Licences

- The repository's own code is released under [MIT](https://github.com/zz8011/beiming-engine/blob/main/LICENSE). Third-party code, fonts, and audio sample licences are listed item by item in [THIRD-PARTY.md](https://github.com/zz8011/beiming-engine/blob/main/THIRD-PARTY.md).
- Beiming Native Edition (BNE) builds its native runtime from in-repo `packages/r3d/` (`beiming-r3d`) into an out-of-repo cache directory via `beiming b build-runtime` in the engine repository, pointed to by `R3D_BIN`; compiled artifacts are never committed to git (see [REUSE.toml](https://github.com/zz8011/beiming-engine/blob/main/REUSE.toml), [D21](https://github.com/zz8011/beiming-engine/blob/main/docs/DECISIONS.md#D21), and [docs/rights/fsl-boundary.md](https://github.com/zz8011/beiming-engine/blob/main/docs/rights/fsl-boundary.md)).
- Licence boundaries and build notes for the in-repo 3D modeling package `packages/for3d/` are documented in [packages/for3d/README.md](https://github.com/zz8011/beiming-engine/blob/main/packages/for3d/README.md) and [REUSE.toml](https://github.com/zz8011/beiming-engine/blob/main/REUSE.toml).
- Beiming Ray Tracing · Physical Path Tracing calls the third-party open-source path-tracing runtime ThreeRT (meshy-dev/ThreeRT, MIT), whose runtime package is not distributed with this repository. The path-tracing kernel of the new system's core frame source derives from ThreeRT (MIT, copyright Meshy LLC) and Blender Cycles (BSD-3-Clause and Apache-2.0, copyright the authors named in each file header).
- The *Beiming* sample registers only 13 image plates (AI-generated then cleaned by hand; provenance in [assets/plates/plates.json](https://github.com/zz8011/beiming-engine/blob/main/assets/plates/plates.json)) and a code-arranged CC0 sample score ([audio/CREDITS](https://github.com/zz8011/beiming-engine/blob/main/audio/CREDITS)); works containing AI-generated content are labelled per [docs/rights/aigc.md](https://github.com/zz8011/beiming-engine/blob/main/docs/rights/aigc.md).
- Each archived case tracks technical status, user acceptance, and rights independently. Internal client and IP assets are not restored by default and must not be reused in new works or external materials ([rights register](https://github.com/zz8011/beiming-engine/blob/main/docs/rights/register.md)).

## Star History

<a href="https://www.star-history.com/?repos=zz8011%2Fbeiming-engine&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=zz8011/beiming-engine&type=date&theme=dark&legend=top-left" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=zz8011/beiming-engine&type=date&legend=top-left" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=zz8011/beiming-engine&type=date&legend=top-left" />
 </picture>
</a>

---

<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/zz8011/beiming-engine/main/docs/brand/wonderx-w-icon-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/zz8011/beiming-engine/main/docs/brand/wonderx-w-icon-light.svg" />
  <img src="https://raw.githubusercontent.com/zz8011/beiming-engine/main/docs/brand/wonderx-w-icon-dark.svg" alt="WonderX" width="26" />
</picture>

<sub>WonderX · 万有戏（上海）文化科技有限公司<br><a href="https://wonderx.video">wonderx.video</a> · <a href="mailto:hi@wonderx.video">hi@wonderx.video</a><br>Every story finds its listener.</sub>

</div>
