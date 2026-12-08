<div align="center">

# Beiming Engine · 北冥引擎

[简体中文](README.md) · English

**Code is the film.**

Four routes to a finished film, 131 films ready to play on the showcase site, and a film-making interface for agents (in development).

Modelling, lighting, ink lines, camera, layout and the sound mix are all written as code, and every frame is determined by its frame number alone: you can re-render it, trace how it was produced, or render it again in a different visual style.<br>
Hand-painted plates, pitch artwork, AI-generated images and public-domain footage are used only as source material; each archived work's case card records its provenance.

<a href="https://cuiyucheng0104-afk.github.io/beiming-engine/"><img src="media/preview.gif" width="100%" alt="Three shots from the Beiming sample film: a city and a ferry on the river at dusk, a female sailor wearing glasses, seen in profile, and a kun with seaweed on its back swimming overhead. Click to open the showcase site"></a>

<sub><i>Beiming</i> concept sample · 10 seconds · full version with sound: <a href="https://github.com/cuiyucheng0104-afk/beiming-engine/releases/tag/v1.0">1080p and native 4K</a></sub>

<br>

![three.js](https://img.shields.io/badge/three.js-r170-1d2140?style=flat-square)
![Canvas 2D](https://img.shields.io/badge/Canvas-2D-1d2140?style=flat-square)
![FFmpeg](https://img.shields.io/badge/FFmpeg-H.264-1d2140?style=flat-square)
![License](https://img.shields.io/badge/code-MIT-1d2140?style=flat-square)

Watch the films → [**Showcase site**](https://cuiyucheng0104-afk.github.io/beiming-engine/) · Projects and rights → [Casebook](cases/INDEX.md) · Pick a route and make a film → [Four routes](routes/README.md) · Brief an agent → [AGENTS.md](AGENTS.md) · [Download films and assets](https://github.com/cuiyucheng0104-afk/beiming-engine/releases/tag/casebook-2026.11) · [Docs index](docs/README.md)

</div>

---

## Latest Pure Native 3D Showcase: *PROVOKE: 9,000 RPM* (60s · Native 4K)

<a href="https://github.com/cuiyucheng0104-afk/beiming-engine/releases/tag/gt3rs-v6-2026.12"><img src="site/data/posters/gt3rs-provoke-v6.jpg" width="100%" alt="PROVOKE: 9,000 RPM (v6) pure native 3D showcase finale: decelerating on a rain-slick overpass under the native-rendered BEIMING-ENGINE gantry. Click to open GitHub Release"></a>

- **100% Pure Native WebGL2 3D (1,440/1,440 frames, zero video-gen clips)**: built on the Beiming Style Route (WebGL toon rendering) with `MaterialID (0-9)` 4-layer decoupling, Darkroom 2.0 Fresnel clearcoat and wet puddle contrast, Blender 5.2.3 camera rigs, deterministic `4x-24x` subframe motion blur, and a 48 kHz real-engine audio mix.
- **Watch & Docs**: [Showcase Site](https://cuiyucheng0104-afk.github.io/beiming-engine/#works-webgl-3d) · [GitHub Release (1080p web preview & native 4K 10-bit)](https://github.com/cuiyucheng0104-afk/beiming-engine/releases/tag/gt3rs-v6-2026.12) · [Case Specs](docs/cases/gt3rs-provoke-v6/README.md) · [0-to-1 Workflow Playbook](docs/cases/gt3rs-provoke-v6/WORKFLOW.md)

The Chinese [README.md](README.md) is the source of truth, and the documents linked below are written in Chinese. The route names here are translations of the Chinese names, which are the official ones.

## What is in this repository

- **Four routes to a finished film.** Each route has a manual and a template: generate a film directory from the template, render with one shared command, and the film is checked automatically at the end.
- **131 films and 96 archive records.** The films play directly on the [showcase site](https://cuiyucheng0104-afk.github.io/beiming-engine/); the archive keeps source code, asset hashes and rights status, and each record can be restored by its id.
- **A film-making interface for agents** ([`beiming/`](beiming/README.md), in development). An agent never touches a renderer directly. It uses one set of verbs to create a film, edit it, render it, look at the frames, verify it and deliver it, step by step.

## Films and archive

| What | Count | Notes |
|---|---:|---|
| On the showcase site | 131 films | 1 Beiming Style WebGL 3D short (*PROVOKE: 9,000 RPM*, 60s native 4K), 99 Beiming code-animation style films (including 33 newly upgraded executable craft-style cards and 10s pure-code films hosted in [styles-33-2026.12](https://github.com/cuiyucheng0104-afk/beiming-engine/releases/tag/styles-33-2026.12)), 7 story films based on PowerPoint pitch artwork, and 24 launch-event animations (WONDER project cases, with only the finished films released). All have a watchable preview |
| In the repository archive | 96 records | 95 creative and experimental projects plus 1 set of shared resources. These records include look experiments and technical previews as well as finished films; they are not 96 formal works. The first two groups on the site, 73 films in total, are all in the archive |

The image assets registered for *Beiming* are just 13 plates: sky, clouds, city skyline, river, low mist and paper grain. The film itself loads 12 of them. The 12 colour painted plates were generated by AI (Midjourney V8 / GPT Image 2.5) and then cleaned up by hand; the provenance and processing details are in [assets/plates/plates.json](assets/plates/plates.json). The provenance of the paper grain was not recorded and is marked as undocumented. The score is programmed using CC0 instrument samples, see [audio/CREDITS](audio/CREDITS). The kun, the ferry, the characters, the ink lines, the lighting, the display layer and every sound effect are generated by code.

In the 4K version of *Beiming*, the 3D elements, ink lines, paper grain and display layer are native 4K, while the painted plates are upscaled. 4K render measurements and instructions are in [docs/渲染与4K.md](docs/渲染与4K.md).

## Four routes

| Route | What it is for | Manual |
|---|---|---|
| **A · Beiming Style Route · WebGL toon rendering**<br>北冥风格路线 · WebGL 三渲二 | Deterministic toon rendering that gives 3D models a hand-drawn 2D look in the Beiming style: procedural modelling, three-step cel shading, screen-space ink lines, Kuwahara brush strokes and plate parallax | [routes/a-webgl](routes/a-webgl/README.md) |
| **B · Beiming Native Edition · BNE**<br>北冥原生 · BNE | General-purpose native rendering (render anything). It can reuse Beiming assets but does not require the Beiming look; a film is written as one TSX composition file and rendered frame by frame by a native GPU runtime | [routes/b-native](routes/b-native/README.md) |
| **C · Beiming Code Animation · 86 Styles**<br>北冥代码动画风格 · 86 式 | A library of methods for page-based code animation, plus a C template that renders a film directly. It shares its renderer with A and is not another GPU backend | [routes/c-style](routes/c-style/README.md) |
| **D · Beiming Ray Tracing · Physical Path Tracing**<br>北冥光追 · 物理路径追踪 | Deterministic physically based 3D rendering: global illumination, soft shadows from area lights, brushed metal and volumetric effects | [routes/d-pathtrace](routes/d-pathtrace/README.md) |

How to choose a route is in [routes/README.md](routes/README.md). Where each route runs, how far it has got and what is still unfinished is in [docs/TRACKS.md](docs/TRACKS.md). Each route is validated separately using its own evidence. Route B builds its native runtime from in-repo `packages/raea/` into an out-of-repo cache (`node engine/native/runtime.mjs build`), and route D depends on an external runtime that is not distributed with this repository; both must be prepared before rendering (see "Rights and licences" at the end).

## How frames stay reproducible

- **Frame number only**: film code never reads the wall clock and random number generators are initialised with fixed seeds, so any frame can be re-rendered on its own or in parallel. Film authors are responsible for following this convention; the engine does not enforce all of it, and shots with accumulated state need their own handling. Before a multi-worker render, check with `npm run determinism -- films/my-film --seams --workers 4`, using the same worker count as the real render.
- **One film description**: each film's `film.json` is the single source of timing, and shot boundaries and event timings are specified as integer frame numbers ([details](engine/production/README.md)).
- **Automated QA**: the render chain ends by checking the frame count, frame dimensions, audio track and whether the output decodes, and page-based routes also check on-screen text. A film that fails has not passed the technical check (what each route checks is in the [criteria](docs/quality/QA-GATE.md)).
- **Picture baselines**: a change that affects shared visuals is compared pixel by pixel against registered reference frames, and an intended picture change has to be approved by a person ([policy](docs/style-baselines/POLICY.md)).
- **Three gates**: with human review enabled, look keyframes and the animatic need the user's confirmation or a valid waiver, and the user must approve this specific version of the final render. "Delivered" is written only after that approval ([review gates](docs/creative-review/README.md)).

## The nine engine layers

The picture engine shared by routes A and C, split into nine layers by responsibility:

| Layer | What it does | Code |
|---|---|---|
| **Form** 形 | Lofts the fish body from profile tables, shapes the pectoral fins using airfoil profiles, and drives the whole body with a wave travelling along the spine; props are scattered on surfaces deterministically from a seed | [`engine/form`](engine/form) |
| **Shade** 光 | Three-step cel shading, quantised shadows, rim lighting on both the backlit and light-facing sides, fill from below, with optional mottled and weathered surface layers | [`engine/shade`](engine/shade) |
| **Stage** 景 | Painted plates placed as cards and dome layers in 3D space, so parallax appears naturally as soon as the camera moves | [`engine/stage`](engine/stage) |
| **Look** 笔 | Screen-space ink lines, aerial perspective, bloom, colour grading, Kuwahara paint strokes, paper grain and film grain | [`engine/look`](engine/look) |
| **Paint** 人 | Characters drawn stroke by stroke in Canvas 2D: a path language, variable-width ink lines, rim light and colour bleed, watercolour mottling | [`engine/paint`](engine/paint) |
| **Overlay** 界 | The display layer and titles, composited last and always sharp; brush lettering is written in stroke order with dry-brush streaks | [`engine/overlay`](engine/overlay) |
| **Time** 时 | Layered clocks: characters animate on twos, the kun on threes, while camera, mist and water move every frame | [`engine/core`](engine/core) |
| **Sound** 声 | Procedural sound effects, sample arrangement, mixing and loudness, all deterministic; sound QA, sound-to-picture cue checks, voice tracks for narration and dialogue, and subtitles | [`engine/audio`](engine/audio) |
| **Film** 片 | A headless browser captures frame by frame across parallel workers, and FFmpeg encodes and joins the result | [`engine/render`](engine/render) |

Beyond the nine layers, `engine/` mainly holds four more parts: [`production`](engine/production/README.md) handles film descriptions and review gates, [`offscreen`](docs/offscreen/README.md) is an optional way for new A and C films to render without a browser, [`native`](routes/b-native/README.md) is the production layer for route B, and [`pathtrace`](routes/d-pathtrace/README.md) is the rendering entry point for route D. Two registries, `assets` and `style`, record shared assets and looks.

## Quick start

You need Node.js ≥ 22 (24 recommended, see `.nvmrc`), FFmpeg ≥ 7 (with libx264) and Python 3.12. Run every command below from the repository root; bash, zsh and PowerShell use the same syntax. Installation per platform, versions and all environment variables are in [docs/ENVIRONMENT.md](docs/ENVIRONMENT.md).

### Make a new film

```sh
npm ci
npm run setup                                    # npm dependencies, the pinned headless browser, and a Python 3.12 virtual environment inside the repo (.venv)
npm run env:doctor -- --route a                  # read-only health check; exits with code 3 if a required check fails and lists the fix commands in the order to run them
npm run new -- a my-film --title 晨渡            # generate films/my-film/ from the route template; b, c and d work the same way
npm run fonts:fetch                              # route A only: fetch the pinned OFL fonts the first time on this machine (not committed)
npm run fonts:subset -- films/my-film            # route A only: build this film's font subset from the text in film.json; fails on a missing glyph
npm run film -- build films/my-film              # render a working version; output goes to films/my-film/out/<run-id>/
```

Add `--final` to produce the final render and run automated QA. When human review is needed, review the look keyframes and the animatic in turn, then render the final with `--delivery-mode review` and record the user's confirmation of it. See the [render orchestration manual](tools/film/README.md).

Any page that meets the contract below can be handed to the renderer and captured frame by frame (the full contract is in [engine/render/README.md](engine/render/README.md)):

```js
window.DUR = 10;                 // duration in seconds
window.render = t => { … };      // draw the picture at time t; must be deterministic
window.READY = true;             // textures, fonts and shaders are all ready
window.TEXTS = t => [ … ];       // optional: the text on screen at that time, for checks
```

### Rebuild the *Beiming* sample

```sh
npm run beiming:build              # out/beiming.mp4 (1920×1040, 24 fps, 10 seconds); the run record and QA report are in out/beiming/<run-id>/
npm run beiming:build -- --4k      # 3840×2080 working version: out/beiming_4k.mp4
```

The sample's source code and browser entry page are in [films/beiming-10s](films/beiming-10s/README.md).

### Preview in a browser

```sh
npm run serve                      # http://127.0.0.1:8080/ is the Beiming film page; a parameter such as ?test=kun opens the self-test page of that module under lab/
npm run site:build                 # build the showcase site into out/site/
npm run site:serve                 # http://127.0.0.1:8090/
```

Both servers listen on 127.0.0.1 only. Previews on the showcase site play directly from the GitHub Release by default; how to preview offline is in [site/CONTRACT.md](site/CONTRACT.md).

### List and restore archived cases

```sh
npm run cases:list                                         # the 96 archive records and their status
npm run cases:check                                        # check archived source bytes, asset references and manifests
npm run cases:restore -- style-02-watercolor --source-only # restore source only into out/casebook/; add --download to restore assets too, and use --dry-run first to see the download size
```

The repository has to be checked out with LF line endings (fixed by `.gitattributes`), otherwise hash checks fail; notes for Windows are in [THIRD-PARTY.md section 5](THIRD-PARTY.md#5-windows-注意).

## The film-making interface for agents

`beiming/` is a new system under development. It is maintained separately from the render tools of the four routes above, and the films and commands of those routes keep working as before. The system exposes each step of film production as a verb. An agent calls the verbs in the order "create the film, edit the film description, render, look at the frames, verify, deliver", and every step returns a result in one common format together with downloadable outputs.

```sh
node beiming/api/cli.mjs issue-token --data-dir out/.beiming-api                # issue an account token; it is printed only this once
node beiming/api/cli.mjs serve --data-dir out/.beiming-api --port 8787          # start the server, local-only by default; the server runs in the foreground, so run the rest in another terminal
export BEIMING_API_URL=http://127.0.0.1:8787 BEIMING_API_TOKEN=bma_xxxx         # replace bma_xxxx with the token from the first step; in PowerShell use $env:NAME = 'value'
node beiming/api/cli.mjs --list-verbs                                           # list every verb
node beiming/api/cli.mjs mcp                                                    # expose the same verbs as MCP tools
```

Install dependencies first as in "Quick start" (`npm ci`, `npm run setup`). Rendering needs FFmpeg and, depending on the frame source a shot uses, Blender or the pinned headless browser. The visual review stage requires a separately configured vision model; without one, the stage is marked as not run. The repository only provides a server you run on your own machine; it does not offer a hosted service.

The system is built from a few components: contracts, frame sources and hosts, compositing, observation, verification, technique cards, benchmark questions, and the protocol and job layers. Components hand work to each other only through contracts. What each component owns is in [beiming/README.md](beiming/README.md), the interface guide is in [beiming/api](beiming/api/README.md), and the contract is the [OpenAPI](beiming/api/openapi.json) file.

## Repository map

```text
routes/     the four routes: overview, the route registry routes.json, four manuals and templates, directing method
films/      films, one directory each, generated by npm run new; films/<name>/out/ is not committed
engine/     the nine picture-engine layers, plus film descriptions, browser-free rendering, the route B production layer and the route D rendering entry point
beiming/    the new system under development: contracts, frame sources, compositing, observation, verification, technique cards, protocol and jobs
packages/   in-repo packages: forma geometry kernel (packages/forma/) and route B native runtime (packages/raea/)
site/       showcase site source, built into out/site/
cases/      96 archive records: entries/ previews/ source/ vendor/ catalog.json
tools/      render orchestration, new-film scaffolding, convention checks, QA, environment, casebook and showcase-site tools
tests/      contract, governance and rendering tests
evals/      agent evaluation tasks and results
skills/     agent skills that ship with the repository (others are in .claude/skills/)
docs/       documentation, indexed in docs/README.md
lab/        module self-test pages (?test=<name>)
src/        forwards old URLs to the Beiming sample modules so historical links keep working
assets/ audio/ fonts/ media/   painted plates and paper grain, audio for Beiming, font subsets and licences, the sample and stills
examples/   the 10-second Beiming example film for route B (the directory keeps the upstream project name)
```

## Tests, CI and releases

- `npm test` runs all Node and Python tests, skipping test domains whose prerequisites are missing and saying why; `npm run check` runs every check; `npm run lint` reports the number of lint warnings (report only).
- Every PR runs `.github/workflows/ci.yml`: unit and rendering tests, repository convention checks, a smoke render of the route templates under software rendering without a GPU compared against reference frames (routes without their dedicated runtime only run asset preparation or are recorded as skipped), an environment self-check on Linux, macOS and Windows, and checks for PowerShell and for paths containing Chinese characters.
- Pushing a `v*` tag triggers `.github/workflows/release.yml`, which creates a draft Release from the matching section of CHANGELOG.md for a maintainer to check and publish.
- How to reproduce the checks locally and the release steps are in [tests/ci/README.md](tests/ci/README.md).

## Rights and licences

- The repository's own code is released under [MIT](LICENSE). The source and licence of third-party code, fonts and audio samples are listed item by item in [THIRD-PARTY.md](THIRD-PARTY.md).
- Beiming Native Edition (BNE) builds its native runtime from in-repo `packages/raea/` (`beiming-raea`) into an out-of-repo cache directory via `node engine/native/runtime.mjs build`, pointed to by `RAEA_BIN`; build artifacts are not committed to git (see [REUSE.toml](REUSE.toml), [D21](docs/decisions/2026-12-07-b-route-own-runtime.md), and [docs/rights/fsl-boundary.md](docs/rights/fsl-boundary.md)).
- Beiming Ray Tracing · Physical Path Tracing calls the third-party open-source path-tracing runtime ThreeRT (meshy-dev/ThreeRT, MIT), whose runtime package is not distributed with this repository. The path-tracing kernel of the new system's core frame source is derived from ThreeRT (MIT, copyright Meshy LLC) and Blender Cycles (BSD-3-Clause and Apache-2.0, copyright holders in each file header).
- Every archived case has three independent states: technical status, user acceptance and rights. Client and IP-related assets are not restored by default and must not be used in new works or in any materials intended for external recipients ([rights register](docs/rights/register.md)).

## Star History

<a href="https://www.star-history.com/?repos=cuiyucheng0104-afk%2Fbeiming-engine&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=cuiyucheng0104-afk/beiming-engine&type=date&theme=dark&legend=top-left" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=cuiyucheng0104-afk/beiming-engine&type=date&legend=top-left" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=cuiyucheng0104-afk/beiming-engine&type=date&legend=top-left" />
 </picture>
</a>
