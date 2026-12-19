---
title: "beiming-r3d make"
summary: "The asset tools: everything a project is made from, each a `beiming-r3d make TOOL` (components, solids, clothes, motion, splats, physics, bakes, foley, instruments); and a scene, kit or shot goal's steps."
order: 102
sources: ["engine/cli/src/usage.rs", "apps/make/src/lib.rs", "apps/make/src/asked.rs", "apps/make/src/kit.rs", "apps/make/src/kitout.rs", "apps/make/src/shots.rs", "apps/make/src/floor.rs", "apps/make/src/sheet.rs"]
---

`beiming-r3d make` holds the tools that make things: each is `beiming-r3d make TOOL`, with its own page. What the work is held to,
and when it's done, is `beiming-r3d goal`'s.

| Tool | Makes |
| --- | --- |
| [`beiming-r3d make component`](component.md) | a ready component or set copied into the project |
| [`beiming-r3d make solid`](solid.md) | solids written in TypeScript, measured and printed |
| [`beiming-r3d make clothes`](clothes.md) | clothes for SOMA's body |
| [`beiming-r3d make motion`](motion.md) | a body's motion from a line |
| [`beiming-r3d make splat`](splat.md) | Gaussian splats trained from a video or images |
| [`beiming-r3d make physics`](physics.md) | physics bakes |
| [`beiming-r3d make bake`](bake.md) | light bakes |
| [`beiming-r3d make wear`](wear.md) | a model's weathering causes |
| [`beiming-r3d make sao`](sao.md), [`beiming-r3d make tokensynth`](tokensynth.md), [`beiming-r3d make sounds`](sounds.md) | foley, instruments and open sample libraries, on this machine |
| `beiming-r3d make place` | the clearest places in a shot for a text box |

## The steps

Each step reads the scene, kit or shot goal from the brief.ts at or above DIR and works beside it.

- **The blockout stop** (a goal with placed objects): `beiming-r3d make blockout` draws `review/plan/floor-plan.png` (every
  object's footprint at its `at`, turned by its `rot`, labelled with its height; invented ones dashed), renders a
  grey-box blockout of the plan from the entrance (`blockout.png`, and its review sheets unless `--no-review`), and
  puts the first reference, the blockout and the floor plan on `comparison.png`.
- **A kit**, in order:
  - `beiming-r3d make refs` makes each object's reference from the plan's style images, in its style paragraph, with the
    scan template (one object, whole, on plain grey, even light), then the reference sheet `review/refs.png`.
    `--only` remakes some, `--dry` quotes it and spends nothing.
  - `beiming-r3d make gen` sends each reference to Tripo H3.1 (150 000 faces for a hero, 60 000 for a prop) and Meshy on
    fal, into `out/kit/gen/ID/` (`--tripo`, `--meshy` to change either; `--dry` quotes it).
  - `beiming-r3d make pick-sheet` fits both models to the object's real size and draws each in colour and in clay beside
    the reference: `review/picks.png`. `beiming-r3d make pick ID tripo|meshy "why"` records the pick in out/kit/picks.json.
  - `beiming-r3d make prep` fits each pick to its real size with `beiming-r3d gen check`, makes a quarter-triangle `ID_lod1.glb`
    beside it (`beiming-r3d blender run blender/decimate.py`), and writes a `.glb.json` sidecar for each.
  - `beiming-r3d make kit` lands the kit as a component set: the workspace's `shared/components/KIT/` (else the project's
    `components/KIT/`, or `--to`), one component per object importing its model and LOD from beside it, `lineup.tsx`
    with a 1 m bar, `cover.png`, `thumbs/` and `kit.json`; and the job's own `out/kit/` record that the deliverables pack counts.
- **A shot list**: `beiming-r3d make framing` renders every shot's first, middle and last frame (from its `seconds` at its
  `fps`, 30 when left out) with `beiming-r3d render --at` and puts them on `review/framing.png`, a row a shot, stamped with
  its name and time. `beiming-r3d make lenschart SHOT` renders a shot's first frame at 18, 24, 35, 50, 85 and 135 mm
  (BeimingBEIMING_R3D_LENS) onto `review/lens-SHOT.png`. Each shot needs its `composition`.

```sh
beiming-r3d make blockout
beiming-r3d make refs --dry && beiming-r3d make refs
beiming-r3d make gen --only rotary_phone
beiming-r3d make pick rotary_phone meshy "Tripo fused the handset to the cradle"
beiming-r3d make prep && beiming-r3d make kit --name flight-desk
beiming-r3d make framing --only counter_push
beiming-r3d make lenschart counter_push
```

<!-- generated:begin by tools/manual-ref/cli.ts from `beiming-r3d help --json`; edit only the flag descriptions -->

## Usage

```sh
beiming-r3d make place FILE [--at S[,S...]] [--box WxH]   (the clearest places in a shot for a text box that size, in a 1080-wide frame)
beiming-r3d make blockout [DIR] [--no-review]   (a scene's blockout stop: review/plan/floor-plan.png, a grey-box blockout from the entrance and its review sheets, comparison.png beside reference 0)
beiming-r3d make refs [DIR] [--only ID,...] [--model M] [--dry]   (a kit: every object's reference from the style images, in the plan's style, then review/refs.png; --dry quotes it)
beiming-r3d make sheet refs [DIR]   (review/refs.png again: the style images, then every reference)
beiming-r3d make gen [DIR] [--only ID,...] [--tripo M] [--meshy M] [--dry]   (each reference to both generators, Tripo H3.1 and Meshy on fal: out/kit/gen/ID/)
beiming-r3d make pick-sheet [DIR] [--only ID,...]   (review/picks.png: reference | Tripo | Tripo clay | Meshy | Meshy clay, fitted to size)
beiming-r3d make pick ID tripo|meshy "why" [DIR]   (the pick and its reason, out/kit/picks.json)
beiming-r3d make prep [DIR] [--only ID,...]   (each pick fitted to its real size, a quarter-triangle _lod1 beside it, .glb.json sidecars)
beiming-r3d make kit [DIR] [--name KIT] [--to FOLDER]   (the kit as a component set: shared/components/KIT, lineup.tsx, cover.png, thumbs, kit.json)
beiming-r3d make framing [DIR] [--only NAME,...] [--out DIR]   (a shot list: each shot's first, middle and last frame on framing.png, stamped)
beiming-r3d make lenschart SHOT [DIR] [--out DIR]   (a shot's first frame at 18, 24, 35, 50, 85 and 135 mm on lens-SHOT.png)
```

Headless: it needs nothing running and opens no window. Takes up to 5 arguments besides its flags.

## Flags

| Flag | Takes | What it does |
| --- | --- | --- |
| `--at` | `S` | The moment `check` runs the rules of (default `done`); for `place`, the seconds to read (`S[,S...]`). |
| `--box` | `WxH` | The text box `place` finds room for, in a 1080-wide frame. |
| `--dry` | – | Quote the generation (refs, gen) and make nothing. |
| `--meshy` | `M` | The Meshy model for `gen` (default `fal:meshy/v7.1/image-to-3d`). |
| `--model` | `M` | The image model for `refs` (default beiming-r3d gen image's). |
| `--name` | `KIT` | The kit's folder name for `kit` (default the brief's directory name). |
| `--no-review` | – | `plan` without the blockout's `beiming-r3d render --review` sheets. |
| `--only` | `ID,...` | `check`: only these checks. Otherwise only these objects (refs, gen, pick-sheet, prep) or shots (framing), by id or name. |
| `--out` | `DIR` | Where the sheet or chart is written (default the job's review/). |
| `--to` | `FOLDER` | Where `kit` lands the components (default the workspace's shared/components/KIT). |
| `--tripo` | `M` | The Tripo model for `gen` (default `tripo:H3.1`). |

<!-- generated:end -->
