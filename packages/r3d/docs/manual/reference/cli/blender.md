---
title: "beiming-r3d blender"
summary: "Run a Blender Python script headless, with beiming-r3d's library of mesh scripts: convert, decimate, repair, split, bake, rig, cloth."
order: 115
sources: ["apps/tools/src/blender.rs", "apps/engines/src/blender_ts.rs"]
---

`beiming-r3d blender run` runs `blender --background --python SCRIPT.py -- ARGS` with the Blender [`beiming-r3d setup
blender`](setup.md) found. A script named `blender/X.py` that the project doesn't have is copied in from beiming-r3d's
library first: `convert`, `decimate`, `repair`, `split`, `bake`, `rig` and `cloth`. The copy is the project's own
to change.

A `.ts` script runs on beiming-r3d's engine against a headless Blender instead, through `beiming-r3d/blender`: Blender's whole
Python API (bpy, bmesh, mathutils) typed. `FILE.blend` is opened first, the script reads ARGS as Python does, from
`sys.argv` after `--`, and Blender quits when its default export returns. The guide is `beiming-r3d guide bevy/blender`.

```sh
beiming-r3d blender run blender/decimate.py -- model.glb 0.3 model-low.glb
beiming-r3d blender run blender/repair.py -- scan.glb scan-fixed.glb
```

<!-- generated:begin by tools/manual-ref/cli.ts from `beiming-r3d help --json`; edit only the flag descriptions -->

## Usage

```sh
beiming-r3d setup blender [--check] [--download]   (find Blender or download the LTS into ~/.beiming-r3d/tools/blender, and install beiming-r3d's add-on and the MCP add-on)
beiming-r3d blender run SCRIPT.py [ARGS...]   (blender --background --python SCRIPT.py -- ARGS, headless; blender/X.py missing from the project is copied from the library: convert, decimate, repair, split, bake, rig, cloth)
beiming-r3d blender run SCRIPT.ts [FILE.blend] [ARGS...]   (a TypeScript script against Blender's whole Python API through beiming-r3d/blender: bpy, bmesh, mathutils, typed; a headless Blender, FILE.blend opened, quit when the script ends)
```

Headless: it needs nothing running and opens no window. Its arguments go to a parser of its own, whose forms are listed above.

<!-- generated:end -->
