---
title: "beiming-raea make sounds"
summary: "Search open sample libraries for instruments and drums, and fetch one for a Sampler."
order: 113
sources: ["apps/tools/src/sound/library.rs"]
---

`beiming-raea make sounds` searches open, freely licensed sample libraries by the words producers use ("kick", "hihat", "upright
piano") and lists what matches. `beiming-raea make sounds get` fetches one instrument's samples into the project, ready for a
Tone.js `Sampler`. For a pitched instrument it takes one sample per note, at the middle dynamic.

```sh
beiming-raea make sounds piano
beiming-raea make sounds get vcsl/upright-piano-knight --notes C2,C3,C4,C5 -o media/piano/
beiming-raea make sounds get vcsl/bass-drum-1 --all
```

The ids are exact: `beiming-raea make sounds kick` lists the kicks by their ids (`vcsl/bass-drum-1`, `-2`, `-3-legacy`). A drum or a
hit comes as its first 12 takes unless `--all` is given. The four libraries are Salamander's grand piano, FluidR3's
General MIDI set and tonejs-instruments (all three CC-BY 3.0: credit them), and the Versilian Community Sample Library
(CC0). Larger libraries, effect packs and MIDI grooves are fetched by hand: `beiming-raea guide sources` lists them with
their licences and the command that fetches each.

<!-- generated:begin by tools/manual-ref/cli.ts from `beiming-raea help --json`; edit only the flag descriptions -->

## Usage

```sh
beiming-raea make sounds [WORDS] | sounds get PACK/INSTRUMENT [--notes ..|--all] [-o DIR]   (open sample libraries for a Sampler)
```

Headless: it needs nothing running and opens no window. Takes up to 2 arguments besides its flags.

## Flags

| Flag | Takes | What it does |
| --- | --- | --- |
| `--all` | – | Fetch every sample: a pitched instrument's every sampled note (still one take a note, at the middle dynamic), a drum's every take. |
| `--notes` | `..\|--all` | Fetch only these notes, comma-separated (`C2,C4`). |
| `-o` | `DIR` | The folder the samples go to. |

<!-- generated:end -->
