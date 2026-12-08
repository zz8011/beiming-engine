---
title: "CLI"
summary: "Every beiming-raea verb: what it does, its forms, where it runs and each flag."
order: 1
sources: ["engine/cli/src/cli.rs", "engine/cli/src/usage.rs", "tools/manual-ref/cli.ts"]
---

`beiming-raea` is one program with a verb for each job. Each verb has a page here with its forms, where it runs, every flag
it takes and what each one does. The forms and flags are generated from the binary itself (`beiming-raea help --json`), so
they match the version they were made from; the prose around them is written by hand.

## How every verb behaves

- **Help.** `beiming-raea help` (or `beiming-raea` alone) lists every verb's forms. `beiming-raea help --json` gives the same as data: each
  verb's forms, its flags, how many values each flag takes, how many arguments it takes and where it runs.
- **Strict arguments.** A verb refuses a flag or an argument its forms don't name, rather than ignoring it, so a
  typo is caught. The five verbs with parsers of their own (`media`, `gen`, `physics`, `blender`, `godot`) list their own forms.
- **Output.** A verb prints its result on stdout and exits 0. When it can't do what it was asked, it prints a line
  starting with `REFUSED` that says why and what to do instead, and exits 1. A file refused again is told what
  changed since the last refusal.
- **Where it runs.** Almost every verb is headless: it needs nothing running and opens no window, so it works over
  SSH, in CI and from an agent. `beiming-raea library` needs the beiming-raea app running, and adding a folder waits for a person's
  yes in the app.
- **Sessions.** Each `render` and `play` records its session; [`beiming-raea traces`](traces.md) lists them.
- **Version.** `beiming-raea --version` prints the version. The agent skill and these pages match it.

<!-- generated:begin by tools/manual-ref/cli.ts from `beiming-raea help --json` -->

## Render

Render, play and package what you wrote.

| Verb | What it does |
| --- | --- |
| [`beiming-raea render`](render.md) | Render a composition to an MP4, a PNG or a folder of frames, on the GPU and headless. |
| [`beiming-raea play`](play.md) | Play a game live in a window, or headless with scripted keys, snapshots and a timing report. |
| [`beiming-raea export-game`](export-game.md) | Package a game as a program of its own: a Mac app or a command-line program. |
| [`beiming-raea playable`](playable.md) | Export a game as a playable ad: one page or ZIP for each ad network, under its size cap, from the same TSX that renders as the video ad. |
| [`beiming-raea export`](export.md) | The composition as a CapCut draft ready in its timeline: its footage and sounds as clips of their own files at their trims and gains, everything beiming-raea draws as transparent overlay clips above them. |
| [`beiming-raea bundle`](bundle.md) | Bundle a composition into one JavaScript file that render_bundle draws, on the Mac or the iPhone. |
| [`beiming-raea app`](app.md) | Run, check headless and package a desktop app written as one TSX file on @beiming-raea/ui. |
| [`beiming-raea run`](run.md) | Run a TypeScript program on the engine, headless, and print what it prints. |

## Projects

The workspace, its projects and what a project holds.

| Verb | What it does |
| --- | --- |
| [`beiming-raea init`](init.md) | Add a project's starting files where they're missing: edit.tsx, cuts.ts, components/ and AGENTS.md. |
| [`beiming-raea workspace`](workspace.md) | Make, adopt or show a workspace: the git repository that holds a studio's projects and house taste. |
| [`beiming-raea project`](project.md) | Make a project in the workspace, list them, or move one between inline and a repository of its own. |
| [`beiming-raea spec`](spec.md) | Print a spec file's default export as JSON, checked against its schema: briefs, scripts, taste and an object's parts. |
| [`beiming-raea add`](add.md) | Add, remove and install npm packages for a project, with no Node or npm: beiming-raea.lock and node_modules. |
| [`beiming-raea brand`](brand.md) | Read a brand kit from a website on this machine: colours, fonts and logos into brand/ and BRAND.md. |
| [`beiming-raea library`](library.md) | Search and manage the person's media libraries in the beiming-raea app: folders and drives indexed on this machine, searched by meaning. |
| [`beiming-raea index`](indexer.md) | Make every picture on a folder or a drive searchable by words, embedded on this Mac's Neural Engine, and keep the index open for the beiming-raea app. |

## Goal and checks

What the work is held to (brief.ts's `goal`, checked by `beiming-raea goal`), and what's wrong before anyone watches it.

| Verb | What it does |
| --- | --- |
| [`beiming-raea goal`](goal.md) | The loop: the brief's goals, every rule each is held to, run at four moments (a save, a render's end, a hand-over, a stop) by `beiming-raea goal check`; the brief's plan by `beiming-raea goal tasks`; the next steps, the critic and a scene, kit or shot goal's gates. |
| [`beiming-raea check`](check.md) | Check a composition's text in a second, a project against every rule it holds, or an export against the floor: text, contrast, safe areas, freezes, flashing, cues and loudness. |
| [`beiming-raea judge`](judge.md) | Judge a 3D scene's review sheets blind, by a model on a frozen rubric or a fresh agent session, with the pass decided in code. |
| [`beiming-raea fingerprint`](fingerprint.md) | A person's sense of good work, learned on this Mac: axes with small heads over on-device encoders that score a render moment by moment and say what they can't judge yet. |
| [`beiming-raea findings`](findings.md) | What each render and check found, read back from the project's record: fixed, new and carried since the one before. |
| [`beiming-raea scene`](scene.md) | Find floating, sunk and clipping 3D parts, say what each part rests on, meter a shot's light, hold every frame to the stage checks a render runs, and list each part's planned detail beside how large the frames show it. |
| [`beiming-raea light`](light.md) | Measure a scene's light on each light path against its path-traced reference: distance in stops, the worst tile, flicker and cost. |
| [`beiming-raea bench`](bench.md) | Each case on each denoiser against its converged truth: FLIP, RMSE, bias, flicker, blotches, lag after a disocclusion or a light going out, a frame's cost, and how many of MetalFX's numbers each meets. |
| [`beiming-raea world`](world.md) | A frame as one world: its layers, text, 3D parts, camera, shots, clips, cues and lines as entities, queried across media. |
| [`beiming-raea doctor`](doctor.md) | Find what doesn't match this version of beiming-raea: old brief files, an older workspace format, an agent's stale skill. |
| [`beiming-raea hook`](hook.md) | Every agent's tool hooks: media opened in the Mac's viewer goes to beiming-raea show, and the quick check after a composition is saved. |
| [`beiming-raea traces`](traces.md) | List the sessions beiming-raea apps left, newest first, with how each ended and its glitches, or tell one in full. |

## Footage

Takes, cuts and the camera, from your own media.

| Verb | What it does |
| --- | --- |
| [`beiming-raea media`](media.md) | Probe, cut, measure and encode media natively, the same on the Mac and the iPhone, with no ffmpeg. |
| [`beiming-raea words`](words.md) | What FILE says, word by word, into its words.json beside it: parakeet-mlx on a Mac, the farm's Whisper on a beiming-raea cloud box. |
| [`beiming-raea cut`](cut.md) | Cut a take to the lines it says, transcribing it first, and write cuts.ts and words.json. |
| [`beiming-raea frame`](frame.md) | Say how a take fits the edit: a talking take for <FaceFrame>, a screen recording for <ScreenFit>, from where its face is. |
| [`beiming-raea track`](track.md) | Solve a clip's camera on this machine, so 3D can stand in its world with <Matchmove>. |
| [`beiming-raea mezz`](mezz.md) | Make an intra-only ProRes copy of each long-GOP source over 1080p, so scrubbing it is smooth. |
| [`beiming-raea neural`](neural.md) | Run DLSS 5 neural rendering over a render's frames on the Mac, through your own MLX-DLSS build and weights. |

## Sound

Music read, voices, and the audio setup.

| Verb | What it does |
| --- | --- |
| [`beiming-raea song`](song.md) | Read a song's energy map: beats, bars, sections, builds, drops, stops, hits and cuts per bar. |
| [`beiming-raea setup-audio`](setup-audio.md) | Install or check the local audio models: Stable Audio Open for foley and TokenSynth for instruments. |
| [`beiming-raea voice`](voice.md) | Speech in and out on this computer, as lines of JSON on stdin and stdout: what beiming-raea.app's Ideate hears and speaks with. While it speaks it doesn't listen, unless --duplex (headphones: it listens all the time) or --over (speakers: its own voice is taken out of the microphone's sound, new and not yet tried across real rooms). |

## beiming-raea make: the asset tools

What a project is made from, each a `beiming-raea make TOOL`: components, solids, clothes and motion for SOMA's body, splats, physics, light and weathering bakes, foley and instruments; and generated media, Blender and Godot.

| Verb | What it does |
| --- | --- |
| [`beiming-raea make`](make.md) | The asset tools: everything a project is made from, each a `beiming-raea make TOOL` (components, solids, clothes, motion, splats, physics, bakes, foley, instruments); and a scene, kit or shot goal's steps. |
| [`beiming-raea make component`](component.md) | Copy a ready-made component or set into the project's components/, or the workspace's shared/components/, to use and change as your own. |
| [`beiming-raea make solid`](solid.md) | Measure, view and export a solid: parts built from code with exact volumes, joints and parameters. |
| [`beiming-raea make clothes`](clothes.md) | Clothes for SOMA's body from words: make sews a garment from a sewing pattern (GarmentCode, MIT), cut to SOMA's measurements and draped by beiming-raea's own cloth, as assets/clothes/NAME.json and its .glb; cover lays one on the skin by procedure; wear puts garments on a body. |
| [`beiming-raea make motion`](motion.md) | Body motion made on this machine by Kimodo (NVIDIA), on MLX on a Mac and on PyTorch on Linux and Windows: a SOMA clip from a line of words and, with --keys, Kimodo constraints (full-body keyframes, hand or foot targets, a root path, as sdk/body/tools/between.ts writes them), as the clip sdk/body/tools/fromkimodo.ts reads. |
| [`beiming-raea make splat`](splat.md) | Train footage of a real place or thing into a 3D Gaussian splat for <Splat>, on this Mac's GPU. |
| [`beiming-raea make physics`](physics.md) | Make the bakes <Physics> and <Goo> play: rigid bodies, soft goo, and parts cut out of a .glb. |
| [`beiming-raea make bake`](bake.md) | Bake a composition's bounce light into lightmaps on beiming-raea's own ray tracer, and measure the bake against Cycles. |
| [`beiming-raea make wear`](wear.md) | Bake what weathers a model: where rain reaches and runs, what the sun sees, edges, hollows and touch, as maps beiming-raea/wear reads. |
| [`beiming-raea make sao`](sao.md) | Make a sound effect from a description with Stable Audio Open, on this machine. |
| [`beiming-raea make tokensynth`](tokensynth.md) | Make an instrument's notes from a description of its timbre with TokenSynth, on this machine. |
| [`beiming-raea make sounds`](sounds.md) | Search open sample libraries for instruments and drums, and fetch one for a Sampler. |
| [`beiming-raea gen`](gen.md) | Generate images, video, music, sound, speech, 3D models and text through made.app, fal, Replicate, OpenRouter, Modal or ComfyUI. |
| [`beiming-raea blender`](blender.md) | Run a Blender Python script headless, with beiming-raea's library of mesh scripts: convert, decimate, repair, split, bake, rig, cloth. |
| [`beiming-raea godot`](godot.md) | Run a TypeScript script against Godot's whole API in a headless Godot with GodotJS, record what it draws as frames, or open the editor on the project. |

## Agents and setup

What an agent reads and shows the person, and the tools beiming-raea installs.

| Verb | What it does |
| --- | --- |
| [`beiming-raea guide`](guide.md) | Print beiming-raea's craft guides: the floor read before any edit, the modes, the notes and the 3D guides. |
| [`beiming-raea fix`](fix.md) | A problem looked up before you guess: what you see or the error text, "quoted" for an exact phrase. |
| [`beiming-raea context`](context.md) | Print what to read before working on a project: its taste, brief and look, the floor and its modes' guides. |
| [`beiming-raea notes`](notes.md) | A person's notes as files the work is held to: each taken word for word, then restated as asks before anything changes. |
| [`beiming-raea show`](show.md) | Show the person something in the beiming-raea app, as an item they can use and answer: stills, a video, a sound, a script, an interactive .tsx or a question. |
| [`beiming-raea skill`](skill.md) | Print the agent skill this beiming-raea ships, matched to its version, or one of its references. |
| [`beiming-raea skills`](skills.md) | Install beiming-raea's agent skill where Claude Code, Codex, Kimi or Gemini read skills, with its MCP server and hook. |
| [`beiming-raea setup`](setup.md) | Find Blender, or download its current LTS, and install beiming-raea's add-on and the MCP add-on. |
| [`beiming-raea bug`](bug.md) | Report a bug in beiming-raea itself to beiming-raea's server: a line saying what's wrong and what happened, with beiming-raea's version and the OS added, no account needed. |
| [`beiming-raea ask`](ask.md) | Ask about a piece's picture and sound: clef-omni answers in words and a probability, paid from your beiming-raea plan, and every answer is kept so a question can be calibrated. |

<!-- generated:end -->
