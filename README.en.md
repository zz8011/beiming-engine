<div align="center">

# 北冥引擎 · Beiming Engine

[简体中文](README.md) · English

**Code is the film.**

A 5-layer strict DAG core engine (`FilmIR v1`, three universal plugin SPIs, and zero-Base64 `FramePacket` frame streams), four deterministic render routes, in-repo headless 3D modeling and multi-view texture painting tools, a deterministic audio stack, 131 watchable films, plus an isomorphic 5-verb agent API and 4 local stdio MCP servers.

Geometry, lighting, ink lines, cameras, typography and mixing are written as code, and every frame is determined solely by its frame number: re-renderable, traceable and restylable.<br>
Hand-painted plates, pitch artwork, AI-generated imagery or public-domain footage are used only as source assets, with provenance recorded per case in the archive.

<a href="https://cuiyucheng0104-afk.github.io/beiming-engine/"><img src="media/preview.gif" width="100%" alt="Three shots from the Beiming sample: a dusk river city and ferry, a side profile of a sailor wearing glasses, and a seagrass-covered kun swimming overhead. Click to open the showcase site"></a>

<sub>*Beiming* concept sample · 10 s · full version with audio: <a href="https://github.com/cuiyucheng0104-afk/beiming-engine/releases/tag/v1.0">1080p and native 4K</a></sub>

<br>

![three.js](https://img.shields.io/badge/three.js-r170-1d2140?style=flat-square)
![WebGPU / TSL](https://img.shields.io/badge/WebGPU-TSL-1d2140?style=flat-square)
![Rust / WASM](https://img.shields.io/badge/Rust-WASM-1d2140?style=flat-square)
![FFmpeg](https://img.shields.io/badge/FFmpeg-H.264-1d2140?style=flat-square)
![License](https://img.shields.io/badge/code-MIT-1d2140?style=flat-square)

Watch films → [**Showcase site**](https://cuiyucheng0104-afk.github.io/beiming-engine/) · Browse cases & rights → [Casebook](cases/INDEX.md) · Pick a route → [Four routes](routes/README.md) · Architecture → [5-layer DAG spec](docs/specs/2026-12-06-core-refactor-spec.md) · Guide for agents → [AGENTS.md](AGENTS.md) / [Agent Reference](docs/AGENT_REFERENCE.md) · [Downloads](https://github.com/cuiyucheng0104-afk/beiming-engine/releases/tag/casebook-2026.11) · [Docs map](docs/README.md)

</div>

---

## Latest Pure-Native 3D Sample: *PROVOKE: 9,000 RPM* (60 s · Native 4K)

<a href="https://github.com/cuiyucheng0104-afk/beiming-engine/releases/tag/gt3rs-v6-2026.12"><img src="site/data/posters/gt3rs-provoke-v6.jpg" width="100%" alt="Finale frame of the PROVOKE: 9,000 RPM v6 pure-native 3D sample: heavy braking on a rain-slick overpass under a natively rendered BEIMING-ENGINE steel gantry. Click to watch and download on GitHub Release"></a>

- **100% Pure-Native WebGL2 3D (1,440/1,440 frames, zero generated video clips)**: Built on Beiming Style · WebGL Cel-Shading with 4-layer `MaterialID (0-9)` decoupling, Darkroom 2.0 Fresnel clearcoat and wet dual-roughness shaders, Blender 5.2.3 camera-arm and A-pillar pass-through rigs, global `>= 4x` to `24x` offline physical subframe motion blur, and a 48 kHz real-car exhaust mix.
- **Watch and download**: [Watch on showcase site](https://cuiyucheng0104-afk.github.io/beiming-engine/#works-webgl-3d) · [GitHub Release (1080p preview & native 4K 10-bit master)](https://github.com/cuiyucheng0104-afk/beiming-engine/releases/tag/gt3rs-v6-2026.12) · [Case study & specs](docs/cases/gt3rs-provoke-v6/README.md) · [0 to 1 workflow guide](docs/cases/gt3rs-provoke-v6/WORKFLOW.md)

## Repository Overview: 5 Core Pillars & How They Connect

| Pillar | What Ships Today | Key Paths & Entrypoints |
|---|---|---|
| **1. 5-Layer Strict DAG Core & Four Render Routes** | Agent-first `core/` 5-layer strict DAG core engine (`FilmIR v1`, three universal plugin SPIs, zero-Base64 `FramePacket` streams, single-process streaming mux, SQLite WAL job store and isomorphic 5-verb API) + four independently verified routes (A/B/C/D) and nine picture-engine layers; route B native runtime lives in-repo under `packages/raea/` and builds out-of-repo with a tree-hash lock (D21); the in-repo path-tracing core frame source passed hard-surface takeover gates on 2026-12-08 (28-day parallel comparison window until 2027-01-05) | [core/ architecture spec](docs/specs/2026-12-06-core-refactor-spec.md), [routes/](routes/README.md), [engine/](engine/render/README.md), [docs/offscreen/](docs/offscreen/README.md), [packages/raea/](packages/raea/README.md), [hard-surface takeover summary](beiming/bench/takeover/hard-surface/README.md) |
| **2. Procedural 3D Modeling & Mesh Conditioning** | In-repo pure-Rust/WASM headless polyhedral modeling kernel `beiming-forma-3d` (~2.8 MB native / ~1.1 MB WASM, declarative `Forma-Pipe` language, manifold CSG booleans, QEM decimation, zero-GPU 4-view studio PNG preview, GLB/STEP/3MF/STL/SVG export) + `engine/form/` mesh repair, retopo, BVH, SDF/AO, UV, physics audit and transactional edits | [packages/forma/](packages/forma/README.md), [`engine/form/`](engine/form), `npm run forma:smoke` |
| **3. Multi-View Texture Painting, PBR/KTX2 & DCC Sync** | Resumable local multi-view projection painting (procedural fallback or loopback-only ComfyUI at `127.0.0.1:8188`), outputting `atlas.png`, `provenance.json` and `projection.json` QA records; experimental dry-run-first DCC sync packages exporting Blender and Unreal import scripts | [`tools/paint/cli.mjs`](tools/paint/cli.mjs), [tools/dcc/](tools/dcc/README.md), `npm run paint`, `npm run dcc:sync` |
| **4. Deterministic Audio, Foley, Voice & SFX Routing** | Unified `resolve_sfx.py` sound router with `audio.lock.json` hash locking (local BYO, parametric `.bne`, CC0 and procedural fallback), 96-band ERB synthesis, local GPU sound foundry, voice/subtitles/lipsync (`dialogue.json`), `packages/audio/` in-memory single-pass BS.1770-4 loudness and 4x polyphase FIR true-peak mastering, loudness QA and frame-accurate cuecheck | [`engine/audio/resolve_sfx.py`](engine/audio/resolve_sfx.py), [`packages/audio/`](packages/audio), [voice & subtitles](engine/audio/voice/README.md), `npm run audio:qa` |
| **5. Automated QA Gates, Baselines & Agent Control Plane** | Unified film orchestration and delivery QA (`tools/film/`, `tools/qa/`), golden pixel baselines, 131 showcase films and 96 restorable archives; `core/api/` isomorphic 5-verb SDK/CLI/MCP/HTTP coexisting with the `beiming/` thin compatibility subsystem (12 top-level components, 72 technique cards including `asset.forma`, 23-verb `beiming/api`, content-locked async inference `beiming/infer/` and job ledger) | [`core/api/`](core/api), [beiming/](beiming/README.md), [beiming/api/](beiming/api/README.md), [beiming/infer/](beiming/infer/README.md), [QA gates](docs/quality/QA-GATE.md) |

### Core Engine: 5-Layer Strict DAG Architecture (`core/`)

`core/` is organized into 5 strict acyclic layers (6 module directories) running alongside `beiming/` (including `beiming/api` and `beiming/infer`), which acts as the legacy-entry thin compatibility adapter layer:

| Module | Responsibilities & Capabilities | Key Entrypoints |
|---|---|---|
| **`core/foundation/`** | Zero-dependency foundation (Node built-ins only): atomic writes with random suffixes, centralized environment config, NDJSON structured logging, subprocess tree management, one-click crash repro bundles and `node:sqlite` runtime wrapper | [`core/foundation/index.mjs`](core/foundation/index.mjs) |
| **`core/kernel/`** | Zero-dependency pure-function kernel: deterministic `FilmIR v1` compiler (integer frames, rational FPS, content-hash locks) and three universal plugin SPIs (`PackProvider`, `RenderBackend`, `JobStore & ClusterExecutor`) | [`core/kernel/film-ir.mjs`](core/kernel/film-ir.mjs), [`core/kernel/spi.mjs`](core/kernel/spi.mjs) |
| **`core/backends/`** | Unified zero-Base64 in-memory `FramePacket` streams: Node + Dawn offscreen WebGPU, `5.3x` faster WebSocket binary `page` channel, and unified `RenderBackend` SPI hooks for Blender 5.2.3 and `pathtrace` (see [split-repo contract](docs/architecture/core-render-split-boundary.md) for `core-render`) | [`core/backends/frame-packet.mjs`](core/backends/frame-packet.mjs), [`core/backends/webgpu/`](core/backends/webgpu), [`core/backends/page/`](core/backends/page) |
| **`core/comp/`** | Zero-disk-intermediate compositing and streaming mux: pre-baked LUTs, `alpha_over_srgb8` fully opaque fast path (WASM SIMD128 and worker pool), single-process FFmpeg `rawvideo` streaming mux and `faststart` checks, paired with `inspect` / `diff` in `core/api` | [`core/comp/alpha-over.mjs`](core/comp/alpha-over.mjs), [`core/comp/stream-mux.mjs`](core/comp/stream-mux.mjs) |
| **`core/jobs/`** | Default local `node:sqlite` WAL `JobStore` with monotonic `epoch` fencing, `LocalExecutor`, pluggable executor extension points and `legacy-adapter.mjs` compatibility bridge | [`core/jobs/index.mjs`](core/jobs/index.mjs), [`core/jobs/sqlite-store.mjs`](core/jobs/sqlite-store.mjs) |
| **`core/api/`** | Isomorphic 5-verb (`compile`, `preview`, `render`, `inspect`, `diff`) SDK / CLI / 5-tool stdio MCP / HTTP compatibility gateway (`http-compat.mjs`), with 5-part self-explaining errors and JSON Patch repair hints | [`core/api/cli.mjs`](core/api/cli.mjs), [`core/api/mcp.mjs`](core/api/mcp.mjs) |

**How they connect end to end**: build a watertight `.glb` prop with `packages/forma` → run `npm run film -- paint-plan` / `paint-approve` / `paint-act` (or `npm run paint`) to project multi-view textures and check `npm run qa -- projection` → optionally export to Blender/Unreal via `npm run dcc:sync`, or place the asset in `films/<name>/` to render and mix with `npm run film -- build` and `engine/audio/`, or drive agent production through `core/api` (5 verbs) or the `beiming/api` (23-verb compatibility layer) contract verbs.

## Capability Boundaries & Prerequisites

| Area | Available Today | Explicit Boundaries & Prerequisites |
|---|---|---|
| **Runtime & Hosting** | Everything runs deterministically on your own workstation or self-hosted CI; local loopback preview via `npm run serve` | No hosted cloud service, and not an interactive 60fps desktop NLE or drag-and-drop 3D sculpting GUI |
| **5-Layer DAG & Legacy Coexistence** | The `core/` 5-layer strict DAG core, the four production routes (`routes/` + `engine/` + `tools/film/`) and the `beiming/` thin compatibility subsystem all run independently | `beiming/` coexists alongside `core/` as a legacy-entry compatibility layer, strictly isolated from legacy routes by [`beiming/kernel/guard.mjs`](beiming/kernel/guard.mjs); `beiming/sources/core/` currently serves draft and benchmark scene packs, with hard-surface takeover in its 28-day parallel window starting 2026-12-08 |
| **Render Backends & Hardware** | Routes A and C need only Node 22+, FFmpeg 7+ and the pinned headless browser (optional Node + Dawn offscreen WebGPU); `packages/forma` ships WASM requiring zero GPU | Route B compiles `packages/raea/` locally into an out-of-repo cache pointed to by `RAEA_BIN` (Rust, Bun and GPU driver, D21); Route D requires an external MIT runtime via `BEIMING_PT_BIN` (ThreeRT); the Blender frame source and `dcc:sync --live blender` require pinned Blender 5.2.3 (D15) |
| **AI Painting, Audio & Review** | `tools/paint` supports procedural mode or loopback-only local ComfyUI at `127.0.0.1:8188` (prompts never leave loopback); `beiming/infer/` caches by content lock | Paid cloud painting requires human verbatim approval via `film paint-approve` (deliberately excluded from agent MCP tools); `audio:foundry` needs at least 18 GiB free VRAM; L5 visual review honestly reports `not-run` when no vision model is configured |
| **Creative Gates & Rights** | Enforces three separate statuses (rendered / QA passed / user accepted) and automated machine QA | D08 creative review gates (look, animatic, final) require human approval; archived internal-clearance assets must not be reused in new works or external materials; AI-generated assets require [docs/rights/aigc.md](docs/rights/aigc.md) disclosure |

## The Four Render Routes

| Route | Role | Manual |
|---|---|---|
| **A · Beiming Style · WebGL Cel-Shading** | Deterministic Beiming cel-shading: procedural geometry, three-band toon lighting, screen-space ink outlines, Kuwahara brushwork and plate parallax (optional `--renderer offscreen` WebGPU) | [routes/a-webgl](routes/a-webgl/README.md) |
| **B · Beiming Native Edition (BNE)** | General native rendering ("render anything") that can reuse Beiming assets without requiring the Beiming look; written as a TSX composition and rendered frame by frame by the native GPU runtime built out-of-repo from `packages/raea/` (D21) | [routes/b-native](routes/b-native/README.md) |
| **C · Beiming Code-Animation Styles · 86 Styles** | Method library for page-based code animation plus the C template (including 33 executable craft-style cards); shares the page or offscreen renderer with A rather than adding another GPU backend | [routes/c-style](routes/c-style/README.md) |
| **D · Beiming Ray Tracing · Physical Path Tracing** | Deterministic physically based 3D rendering: global illumination, area-light soft shadows, brushed metal and volumetric effects via an external MIT path-tracing runtime (`BEIMING_PT_BIN`) | [routes/d-pathtrace](routes/d-pathtrace/README.md) |

The single source of truth for route selection is [routes/README.md](routes/README.md), and execution-surface coverage is tracked in [docs/TRACKS.md](docs/TRACKS.md). Each route is verified independently and evidence is never mixed across routes.

## How Reproducibility Is Enforced

- **Frame-number only**: film code never reads wall-clock time and seeds all randomness so any frame can be re-rendered in isolation or across parallel workers; check multi-worker seams with `npm run determinism -- films/my-film --seams --workers 4`.
- **Single film description**: legacy routes treat `film.json` as the sole time source while the refactored core expands `FilmIR v1` into deterministic plans and content-hash locks, with shots and events in integer frames ([engine/production](engine/production/README.md)).
- **Automated QA**: the build chain verifies frame count, resolution, audio loudness, decode integrity and on-screen text ([criteria](docs/quality/QA-GATE.md)).
- **Pixel baselines**: shared visual changes are diffed pixel-by-pixel against registered references, and intentional shifts require human sign-off ([policy](docs/style-baselines/POLICY.md)).
- **Three creative gates**: under review mode, look keyframes and animatics require approval or valid waiver, and "delivered" is recorded only after the user accepts the final render ([creative review](docs/creative-review/README.md)).

## The Nine Picture-Engine Layers

The shared visual engine for routes A and C is structured into nine layers:

| Layer | Responsibility | Code |
|---|---|---|
| **Form** | Profile lofting, airfoil fins, spine waves, seeded scattering, plus mesh repair, retopo, BVH, SDF/AO, UVs, physics audit and transactional ops | [`engine/form`](engine/form) |
| **Shade** | Three-band cel shading, quantized shadows, rim and under-fill lighting, with optional weathered surface layers | [`engine/shade`](engine/shade) |
| **Stage** | Painted plates placed as 3D planes and domes for natural camera parallax, plus multi-view planning | [`engine/stage`](engine/stage) |
| **Look** | Screen-space ink lines, atmospheric perspective, bloom, grading, Kuwahara brushwork, paper grain and projection QA | [`engine/look`](engine/look) |
| **Paint** | Stroke-by-stroke Canvas 2D characters (paths, variable-width ink, wash) and multi-view atlas projection/consolidation | [`engine/paint`](engine/paint) |
| **Overlay** | Display layer and brush-stroke titles, composited last and always crisp | [`engine/overlay`](engine/overlay) |
| **Core** | Layered animation clocks, deterministic math and seeded RNG utilities | [`engine/core`](engine/core) |
| **Audio** | Deterministic sound routing, ERB and `.bne` synthesis, mixing, loudness/cuecheck QA, voice and subtitles | [`engine/audio`](engine/audio) |
| **Render** | Headless browser frame capture, multi-worker parallelism and FFmpeg muxing | [`engine/render`](engine/render) |

Beyond the nine layers, `engine/` also holds [`production`](engine/production/README.md) (film specs and review gates), [`offscreen`](docs/offscreen/README.md) (WebGPU/TSL offscreen host), [`native`](routes/b-native/README.md) (route B authoring layer and build lock) and [`pathtrace`](routes/d-pathtrace/README.md) (route D render entry).

## Quick Start

Requires Node.js >= 22 (24 recommended, see `.nvmrc`), FFmpeg >= 7 (with libx264) and Python 3.12. Run all commands from the repository root; full platform instructions and environment variables are in [docs/ENVIRONMENT.md](docs/ENVIRONMENT.md).

### 1. First-Time Setup & Make a New Film

```sh
npm ci
npm run setup                                    # install dependencies, pinned headless browser and local Python 3.12 .venv
npm run env:doctor -- --route a                  # read-only environment check; exits 3 with exact fix commands if missing deps
npm run new -- a my-film --title 晨渡            # scaffold films/my-film/ from a route template (same for b, c, d)
npm run fonts:fetch                              # route A first time only: fetch pinned OFL fonts (not committed to git)
npm run fonts:subset -- films/my-film            # route A only: subset fonts for the exact text in film.json
npm run film -- build films/my-film              # working render into films/my-film/out/<run-id>/
```

Pass `--final` for a full-quality render with automated QA; see [tools/film/README.md](tools/film/README.md) for every subcommand. Before your first route B render, run `npm run b:build-runtime` to build the native runtime from in-repo `packages/raea/`. Any page satisfying these 4 minimal hooks can be rendered frame by frame (full spec in [engine/render/README.md](engine/render/README.md)):

```js
window.DUR = 10;                 // duration in seconds
window.render = t => { … };      // draw frame at time t deterministically
window.READY = true;             // textures, fonts and shaders are ready
window.TEXTS = t => [ … ];       // optional: on-screen text at time t for QA
```

### 2. 3D Modeling, Multi-View Painting & DCC Sync

```sh
npm run forma:smoke                              # verify the in-repo pure-Rust/WASM 3D modeling kernel packages/forma
node packages/forma/bin/beiming-forma.mjs spec   # print the compact Forma-Pipe language specification
npm run paint -- --help                          # inspect local multi-view projection painting options
npm run film -- paint-plan --help                # inspect film paint planning, approval and background run commands
npm run dcc:sync -- --help                       # inspect Blender / Unreal sync-package export options
```

### 3. Agent Integration: The 4 In-Repo MCP Servers

The repository currently ships 4 focused stdio MCP servers (all local-only, zero cloud hosting):

| MCP Server | Launch Command | Scope & Safety Boundary |
|---|---|---|
| **`core-api`** | `node core/api/cli.mjs mcp` | Isomorphic 5-verb zero-dependency stdio JSON-RPC 2.0 MCP for the 5-layer DAG core (`compile`, `preview`, `render`, `inspect`, `diff`, implemented in [`core/api/mcp.mjs`](core/api/mcp.mjs)), covering `FilmIR v1` plan compilation, sampled previews, zero-disk renders and QA diffs; a standalone launch can run `compile`, `inspect`, `diff` directly, while `preview` and `render` need a concrete `RenderBackend` injected by the host via `createMcpServer({ backendRegistry })` or `runCli(argv, { backendRegistry })`, because the default `DEFAULT_BACKEND_REGISTRY` only holds a built-in placeholder that throws `ENV_BACKEND_MISSING` |
| **`beiming-api`** | `node beiming/api/cli.mjs mcp` | 23 film-production verbs generated from `beiming/api/contract.mjs` ([OpenAPI](beiming/api/openapi.json)) (create, patch, render, query, contact sheet, verify, deliver, delegate), backed by local HTTP server and workspace tokens |
| **`beiming-film`** | `node tools/mcp/server.mjs` | 5 film/paint background job tools (`film_job_status`, `film_job_cancel`, `film_paint_plan`, `film_paint_act`, `film_paint_status`); deliberately excludes `paint-approve` so only humans approve spend |
| **`forma-mcp`** | `node packages/forma/bin/beiming-forma-mcp.mjs` | 4 local Rust/WASM 3D CAD tools (`eval`, `inspect`, `tx`, `export`, ~1,006 `o200k` tokens) outputting `.glb` assets and inline 4-view preview PNGs |

Example startup for `core-api`, `beiming/api` and the remaining MCP entrypoints (details in [beiming/api/README.md](beiming/api/README.md)):

```sh
node core/api/cli.mjs --help                                                    # inspect the core-api 5-verb CLI and mcp subcommand
node core/api/cli.mjs mcp                                                       # start the core-api 5-tool stdio MCP server (standalone runs compile/inspect/diff; preview/render require an injected backendRegistry)
node beiming/api/cli.mjs issue-token --data-dir out/.beiming-api                # issue an account token (printed once)
node beiming/api/cli.mjs serve --data-dir out/.beiming-api --port 8787          # start loopback server (run commands below in another terminal)
export BEIMING_API_URL=http://127.0.0.1:8787 BEIMING_API_TOKEN=bma_xxxx         # replace with your token; PowerShell uses $env:NAME = 'value'
node beiming/api/cli.mjs --list-verbs                                           # list all 23 film-production verbs
node beiming/api/cli.mjs mcp                                                    # start the beiming-api stdio MCP server
node tools/mcp/server.mjs --help                                                # inspect the beiming-film 5-tool stdio MCP server
node packages/forma/bin/beiming-forma-mcp.mjs                                   # start the forma-mcp 4-tool stdio MCP server (connect via MCP client stdin/stdout)
```

### 4. Rebuild *Beiming*, Preview Locally & Restore Archived Cases

```sh
npm run beiming:build                                      # build the 10 s 1920x1040 sample out/beiming.mp4
npm run beiming:build -- --4k                              # build the 3840x2080 working render out/beiming_4k.mp4
npm run serve                                              # http://127.0.0.1:8080/ preview for Beiming and ?test= lab pages
npm run site:build                                         # build the showcase site into out/site/
npm run site:serve                                         # http://127.0.0.1:8090/ browse the showcase site locally
npm run cases:list                                         # list all 96 archive records and rights statuses
npm run cases:check                                        # verify archive source hashes, asset refs and catalog
npm run cases:restore -- style-02-watercolor --source-only # restore source only into out/casebook/; add --download for assets
```

The *Beiming* sample lives in [films/beiming-10s](films/beiming-10s/README.md), and offline showcase playback is covered in [site/CONTRACT.md](site/CONTRACT.md). Check out the repo with LF line endings (enforced by `.gitattributes`); Windows notes are in [THIRD-PARTY.md section 5](THIRD-PARTY.md#5-windows-注意).

## Films & Archive

| What | Count | Notes |
|---|---:|---|
| On the showcase site | 131 films | 1 Beiming Style WebGL 3D short (*PROVOKE: 9,000 RPM*, 60 s native 4K), 99 Beiming code-animation style films (including 33 executable craft-style cards and 10 s pure-code films hosted in [styles-33-2026.12](https://github.com/cuiyucheng0104-afk/beiming-engine/releases/tag/styles-33-2026.12)), 7 PowerPoint-based story films, and 24 launch-event animations (WONDER project cases, finished films only), all with previews |
| In the repository archive | 96 records | 95 creative and experimental projects plus 1 shared resource pack; includes look experiments and technical previews, not 96 formal works. All 73 films in the first two site groups are in the archive |

The *Beiming* sample registers only 13 image plates (12 loaded in the film, AI-generated then cleaned by hand; provenance in [assets/plates/plates.json](assets/plates/plates.json); paper grain marked undocumented) and a code-arranged CC0 sample score ([audio/CREDITS](audio/CREDITS)); all 3D forms, ink lines, lighting, display overlays and sound effects are generated by code. 4K measurements and upscaling notes are in [docs/渲染与4K.md](docs/渲染与4K.md).

## Repository Map

```text
core/       5-layer strict DAG core engine: foundation / kernel (FilmIR v1 & 3 SPIs) / backends (FramePacket) / comp / jobs / api (5 verbs)
routes/     the four routes: overview, routes.json registry, four manuals and templates, directing craft
films/      film workspaces generated by npm run new (films/<name>/out/ is not committed)
engine/     nine picture-engine layers + production / offscreen / native / pathtrace / audio
packages/   in-repo packages: BS.1770-4 audio mastering packages/audio/, pure-Rust/WASM 3D kernel packages/forma/, and route B runtime packages/raea/
beiming/    contract-driven subsystem & legacy-entry compatibility layer (12 top-level components): kernel / sources (incl. core) / host / comp / observe / verify / cards / bench / calib / infer / api / jobs
tools/      orchestration film/, multi-view painting paint/, DCC sync dcc/, MCP mcp/, QA qa/, repo-check/, compliance/, eval/, env and casebook tools
site/       showcase site source, built into out/site/
cases/      96 archive records: entries/ previews/ source/ vendor/ catalog.json
tests/      contract, governance, rendering, invariant & chaos, and tooling tests
evals/      agent evaluation tasks and results
skills/     bundled agent skills (others live in .claude/skills/)
docs/       documentation hub in docs/README.md and full command list in docs/CLI.md
lab/        module self-test pages (?test=<name>)
src/        compatibility forwarding for legacy Beiming sample module URLs
assets/ audio/ fonts/ media/   painted plates and paper grain, Beiming audio, font subsets and licences, promo media
examples/   10-second Beiming example film for route B (directory keeps its compatibility name)
```

## Maintainer Checks, CI & Releases

All 115 npm scripts are cataloged in [docs/CLI.md](docs/CLI.md), and local CI reproduction plus release steps live in [tests/ci/README.md](tests/ci/README.md). Standard pre-PR checks:

```sh
npm test                                         # run all Node and Python tests (missing prerequisites skip with reason)
npm run check                                    # run full checks (conventions, compliance, casebook, changelog fragments)
npm run check:repo                               # run all 104 repository convention rules only
npm run check:pre-push                           # run fast pre-push hard pack (architecture guard, lint, changelog and core rules)
npm run comp:scan                                # scan for secrets, local paths and licence boundaries
npm run changelog:check                          # validate changelog.d/ fragments (do not edit CHANGELOG.md directly)
```

Every PR runs `.github/workflows/ci.yml` (unit/render tests, repo conventions, GPU-free software smoke renders, Linux/macOS/Windows env self-checks, PowerShell and CJK path checks); pushing a `v*` tag triggers `.github/workflows/release.yml` to draft a GitHub Release.

## Rights & Licences

- The repository's own code is released under [MIT](LICENSE). Third-party code, fonts and audio sample licences are listed item by item in [THIRD-PARTY.md](THIRD-PARTY.md).
- Beiming Native Edition (BNE) builds its native runtime from in-repo `packages/raea/` (`beiming-raea`) into an out-of-repo cache directory via `node engine/native/runtime.mjs build`, pointed to by `RAEA_BIN`; compiled artifacts are never committed to git (see [REUSE.toml](REUSE.toml), [D21](docs/decisions/2026-12-07-b-route-own-runtime.md) and [docs/rights/fsl-boundary.md](docs/rights/fsl-boundary.md)).
- Licence boundaries and build notes for the in-repo 3D modeling package `packages/forma/` are documented in [packages/forma/README.md](packages/forma/README.md) and [REUSE.toml](REUSE.toml).
- Beiming Ray Tracing · Physical Path Tracing calls the third-party open-source path-tracing runtime ThreeRT (meshy-dev/ThreeRT, MIT), whose runtime package is not distributed with this repository. The path-tracing kernel of the new system's core frame source derives from ThreeRT (MIT, copyright Meshy LLC) and Blender Cycles (BSD-3-Clause and Apache-2.0, copyright holders in each file header).
- Each archived case tracks technical status, user acceptance and rights independently. Internal client and IP assets are not restored by default and must not be reused in new works or external materials ([rights register](docs/rights/register.md)).

## Star History

<a href="https://www.star-history.com/?repos=cuiyucheng0104-afk%2Fbeiming-engine&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=cuiyucheng0104-afk/beiming-engine&type=date&theme=dark&legend=top-left" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=cuiyucheng0104-afk/beiming-engine&type=date&legend=top-left" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=cuiyucheng0104-afk/beiming-engine&type=date&legend=top-left" />
 </picture>
</a>
