---
title: "beiming-raea judge"
summary: "Judge a 3D scene's review sheets blind, by a model on a frozen rubric or a fresh agent session, with the pass decided in code."
order: 44
sources: ["apps/judge/src/lib.rs", "apps/judge/src/rubric.rs", "apps/judge/src/agent.rs", "apps/judge/src/eye.rs"]
---

`beiming-raea judge` reads the sheets [`beiming-raea render --review`](render.md) makes (`colour.png`, `clay.png`) and has them
judged without the code or the conversation that made them: by a fresh session of the agent this project runs on,
on the judge prompt, where the beiming-raea app or beiming-raea cloud started that agent; else by clef-omni on a frozen rubric. Who
judges is beiming-raea's to settle: there's no flag for it. The scores come back as data, and whether the scene passes is
decided in code from them. clef only advises until it has been calibrated against a person's or an agent's eye.

`--kind scene|kit|shot` judges on that kind's own rubric, for a scene, kit or shot goal ([`beiming-raea goal`](goal.md)): a scene on layout,
props, signage, materials, light, atmosphere, plausibility and composition; a kit on cohesion, reference fidelity,
the brief, mesh, texture, assembly, scale and labels; a shot on framing, move, focus, clearance, continuity and grade
(read from `framing.png`, which `beiming-raea make framing` writes). Form categories (layout, props, mesh, assembly, scale) are
judged on the clay sheet. The bar is a production base: don't nitpick, at most five fixes, each to do in a script.
The verdict and the log line say the kind, and `beiming-raea judge calibrate --kind KIND` fits that kind's calibration on its
own.

```sh
beiming-raea render scene.tsx --review review/
beiming-raea judge review/ --brief brief.ts
beiming-raea judge review/ --target reference.png --json
beiming-raea judge review/r3 --kind kit --brief brief.ts   # a kit job's round, on the kit rubric
beiming-raea judge eye review/ composition=4 light=3 --pass yes      # record your own scores, for calibration
beiming-raea judge calibrate
```

<!-- generated:begin by tools/manual-ref/cli.ts from `beiming-raea help --json`; edit only the flag descriptions -->

## Usage

```sh
beiming-raea judge DIR [--kind scene|kit|shot] [--brief brief.ts] [--target T.png] [--json] [--dry] | judge eye DIR [--read] [CATEGORY=SCORE ...] [--pass yes|no] | judge calibrate [--kind scene|kit|shot] [--json]   (a --review folder's sheets judged blind: a fresh session of the project's own agent on the judge prompt where its host offers one, else clef-omni on the frozen rubric; --kind asks a scene, kit or shot goal's own rubric (a shot list's framing.png); the pass decided in code; clef advises until calibrated against your eye or an agent's, each kind on its own)
```

Headless: it needs nothing running and opens no window. Takes any number of arguments besides its flags.

## Flags

| Flag | Takes | What it does |
| --- | --- | --- |
| `--brief` | `brief.ts` | The project's brief, so the judge knows what the scene is for. |
| `--dry` | – | Print what the judge would be asked, with its images, without asking. |
| `--json` | – | Print the verdict as JSON: each score, the defects found and the pass. |
| `--kind` | `scene\|kit\|shot` | The rubric: `scene`, `kit` or `shot` (the make loop's categories), instead of the film rubric. |
| `--pass` | `yes\|no` | With `judge eye`: whether you'd pass it, recorded with your scores. |
| `--read` | – | With `judge eye`: a fresh session of the project's agent reads the round, recorded as its eye. |
| `--target` | `T.png` | A reference image the colour sheet is judged against. |

<!-- generated:end -->
