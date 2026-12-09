---
title: "beiming-raea make wear"
summary: "Bake what weathers a model: where rain reaches and runs, what the sun sees, edges, hollows and touch, as maps beiming-raea/wear reads."
order: 110
sources: ["runtime/wear/src/lib.rs", "systems/weathering/src"]
---

Weathering in beiming-raea has causes. A bake traces them through a `.glb`'s own geometry once: rain and the sky, the sun's
path over the year, edges and hollows, the height over the ground, where hands and feet touch, and where run-off
carries soot, rust or copper and leaves it. It returns the model with a second UV set and four maps over it, which
beiming-raea/wear's recipes read. A composition gets the same bake from the native call `wear.bake`; `beiming-raea make wear bake` makes
it from a shell, in the current folder's asset store. The same request gives the same files, and a second run reads
the first's.

```sh
beiming-raea make wear bake corner.json -o corner.bake.json
```

A request names the model and, optionally, the world it stands in and the class of each of its materials:

```json
{
  "src": "/media/corner.glb",
  "env": { "density": 8, "walk": ["ground"], "sun": { "lat": 52.5 } },
  "classes": { "facade": "plaster", "plinth": "sandstone", "ground": "ground" }
}
```

<!-- generated:begin by tools/manual-ref/cli.ts from `beiming-raea help --json`; edit only the flag descriptions -->

## Usage

```sh
beiming-raea make wear bake REQUEST.json [-o OUT.json]   (a .glb's weathering causes for beiming-raea/wear: the model with a second UV set and its cause maps, made once in the asset store)
```

Headless: it needs nothing running and opens no window. Takes up to 2 arguments besides its flags.

## Flags

| Flag | Takes | What it does |
| --- | --- | --- |
| `-o` | `OUT.json` | Also write the result to this file, in place of printing it. |

<!-- generated:end -->

## See also

- [beiming-raea make physics](physics.md) makes the other bakes a composition plays.
