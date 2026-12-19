# Games on the web: WebAssembly and WebGPU

A beiming-r3d game, played in a browser tab: the same edit.tsx, the same fold, the same rows, drawn by the same engine.

## The shape of it

On the Mac a game runs as React inside JavaScriptCore, its page painted by Blitz and its 3D drawn by beiming-r3d-render's engine on
Bevy, both on the GPU. In a browser most of that is already there:

- **React runs in the browser's own JavaScript engine.** The game's bundle is a normal React app; its page (titles,
  keycaps, captions in the DOM) is real DOM, laid out and painted by the browser.
- **The 3D is beiming-r3d-render's engine, compiled to WebAssembly, on WebGPU.** It draws into a canvas behind the page. Bevy and wgpu
  both target wasm32 and WebGPU.
- **The 3D gets each frame's scene the way live play gives it** (runtime/scene LiveScene): the frame's
  3D parts, read from the page (every `<div data-3d>` the SDK's components render), turned into rows, and only what
  changed set on the engine (Engine::set_rows, remove_rows, draw).
- **Sound is Web Audio.** beiming-r3d/tone is Tone.js's API already: in the browser it is Tone.js, with the instruments
  and foley the export generated (TokenSynth, SAO) as files beside the page.
- **The narrator is pre-spoken.** Pocket TTS in a tab is a download of hundreds of megabytes. The export says every
  line the game can say (each line from each place it can be resumed after an interruption, each aside at each of its
  takes) and ships them with their word timings, so `speechAt` answers from the file.

What stays native-only: Blitz and Stylo (the page is the browser's), the media stack (decode, encode, VideoToolbox),
the mixer, Core ML and ONNX Runtime, SQLite and the native calls, the GPU kernels and the readback.

## Milestones

1. **beiming-r3d-render's 3D engine builds for wasm32.** A `native` feature (on by default) carries the page engine (beiming-r3d), media,
   mixer, GPU kernel, gputrace and everything that only exists to render or analyse on the Mac; without it, beiming-r3d-render is the
   relational core and the 3D engine (rows, timeline, scene3d, materials, models, skinning, fog, outlines).
   Done when `cargo check -p beiming-r3d-render --target wasm32-unknown-unknown --no-default-features --features web` passes.
2. **beiming-r3d-web**: a wasm-bindgen crate opening Engine::new_live on a WebGPU canvas, with open / setRows / removeRows /
   draw from JavaScript, and LiveScene (frame items to rows) moved where both beiming-r3d-runtime-react and beiming-r3d-web can use it.
3. **The browser runtime of beiming-r3d**: the clock (a fixed 60 steps a second off requestAnimationFrame, so a fold
   steps as it does natively), useGameState, useInput (keys, the pointer), staticFile (the export's asset URLs),
   Composition and registerRoot, and the 3D components' frame collected from the DOM each step.
4. **Sound and speech**: beiming-r3d/tone as Tone.js with the exported samples; beiming-r3d/speech from the
   pre-spoken lines and their timings.
5. **`beiming-r3d export-web EDIT.tsx -o DIR`**: index.html, the bundle, beiming-r3d_web.wasm and the assets, ready for any
   static host. The Hero's Journey at beiming-r3d.io/play.

## Notes

- Use rustup's toolchain for wasm (`~/.cargo/bin/cargo`): Homebrew's rustc comes first on PATH here and has no
  wasm32 standard library.
- A browser gives WebGPU on recent Chrome, Edge and Safari; the export should say so on a browser without it rather
  than fall back to a slower path.

## Rows are the contract; Bevy is the reference

The page and the engine agree on rows, nothing else: the page's `data-3d` parts become rows (runtime/scene's LiveScene,
the same code native live play runs), and beiming-r3d-web sets them on beiming-r3d-render as the native engine does. So a frame in
a browser is the frame `beiming-r3d render` draws, and Bevy's own examples stay the reference for what a row means (docs/
control.feature). Any other host that draws rows is a host of the same edits.

## Measured (meadow-low, 11-06)

Chrome on the M5 Pro Mac, headless (tools in the site lab: webshot.ts), the meadow's composition at 1920x1080 with its
paint look's 4 px cells:

| | before | now | budget |
|---|---|---|---|
| beiming-r3d_web.wasm, wasm-opt'd and brotli'd | 10.3 MB | 7.9 MB | 8 MB |
| first live frame | 4.8 s | 1.3-1.5 s | 3 s |
| a frame | 219 ms | 14-17 ms | 16.7 ms (60 fps) |

What got it there, biggest first:

- **Clouds baked into cards.** A `<Volume>` cloud simulates and raymarches every frame (two thirds of a frame here, and
  the 4 s of simulation before the first). Each cloud is rendered once natively, lit and in the look, as meadow-low's
  camera sees it, and the page shows the picture on an `<ImagePlane cutout>` facing the camera: no surface where it's
  clear, a shadow in its shape.
- **A mesh's vertex data written once.** `<BufferMesh>` checked and wrote its arrays as text every React render (half
  a frame for a terrain and its flowers); it's kept per mesh's arrays now.
- **Drawn at the look's cell size.** `play({ pixel: 4 })` draws at a quarter of the composition's size, a `<Look>`'s
  cell becomes one drawn pixel, and the canvas is that size, scaled up by the browser with hard pixels
  (`image-rendering: pixelated`): the GPU shades a sixteenth of the pixels and blits nothing.
- **One shadow cascade** (`<Shadows cascades={1}>`), for phones.
- **The web profile** (root Cargo.toml): opt-level s, fat LTO, one codegen unit, abort, stripped. z is 7.2 MB but its
  frames are 6x slower (the ECS's systems want inlining); 3 is 9.0 MB at the same frame as s. Bevy's built-in font,
  JPEG, SMAA's and area lights' tables and gamepads are beiming-r3d-render's `native` features, so a page goes without them.

A browser frame against `beiming-r3d render --frame 0` of the same composition (`play({ hold: 0 })`, both box-filtered to
480x270, the page's labels cropped off): SSIM 0.9985 drawn at the composition's size (`pixel: 1`), so the engine in a
page draws what it draws natively; 0.903 at `pixel: 4`, where a cell is one drawn pixel instead of the mean of 4x4
(the same scene, framing and light; the grass's texture is sampled differently).

Still to measure: an iPad in Safari (30 fps) and the poster's first paint (1.5 s).

## beiming-r3d's own kinds in the browser

The kinds three.js can't draw (sdk/r3f/src/three/kinds.ts "engine": SurfaceShader, FramePass, Compute, BevyComponent,
BevyResource, VolumetricFog, FogVolume) and <Entities> are drawn here by beiming-r3d's own engine. `sdk/web/tools/parity.sh`
renders each case in sdk/web/test/parity with `beiming-r3d render` and with beiming-r3d-web in headless Chrome on WebGPU and compares
them by SSIM: all seven at least 0.976, five at 0.9998 or more (docs/r3f.feature R3F10). A page's files (a glTF, a
picture) are fetched from `assets/` beside the page, Bevy's asset folder on the web. Each GitHub release carries
beiming-r3d-web's module (`beiming-r3d_web.js`, `beiming-r3d_web_bg.wasm`), built by tools/release-web.sh.

## Sound

In a page beiming-r3d/tone is Tone.js (the page's bundler maps `beiming-r3d/tone` to `tone`), so an edit's sound is written once in
Tone's API: a render mixes it on beiming-r3d's core, a page plays it through Web Audio. A browser starts audio only after a
gesture, and a touch counts as one only when the finger lifts (pointerup, touchend), never on pointerdown: the page
starts Tone on any of them and keeps listening until the context runs. The meadow's bed (wind and birds) is
site-lab/beiming-r3d/chair/meadow-sound.ts.

Two gaps of beiming-r3d/tone against Tone.js, found writing it (worked around there, to build properly):

- A ramp starts at its callback's time, not at the event before it, so several ramps scheduled in one callback start
  together and the last wins.
- A Synth's `frequency` automation doesn't move a note that's sounding (the chirps' sweeps are MembraneSynth's own).

## Next

- **three.js as a second, light web host.** The rows are the contract, so a host that draws rows with three.js (a few
  hundred KB, no wasm) can play the same edits wherever beiming-r3d-web is too heavy, with beiming-r3d-web as its reference.
- **R3F both ways.** Authoring in React Three Fiber compiled to rows, so an R3F scene plays on beiming-r3d's engines; and an
  edit exported back out as R3F components, so a team can take a beiming-r3d scene into its own three.js app. One edit,
  several targets.
