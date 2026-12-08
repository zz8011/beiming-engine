---
title: "beiming-raea make sao"
summary: "Make a sound effect from a description with Stable Audio Open, on this machine."
order: 111
sources: ["apps/tools/src/sound.rs", "io/assets/src/local.rs"]
---

`beiming-raea make sao` makes foley and sound effects from words with Stable Audio Open Small (on Core ML), running locally. It goes through the same
asset store a render does, with the same defaults as `sao("…", {seconds})` in a composition, so a sound made here is
the one the composition finds already made, and the other way round. The model installs itself the first time (or
with [`beiming-raea setup-audio`](setup-audio.md)).

```sh
beiming-raea make sao "a heavy wooden door creaks open" --seconds 3 -o door.wav
beiming-raea make sao "rain on a tin roof" --seconds 8 --seed 4 -o media/sfx/rain-4.wav
```

A take is up to 11.9 s long; a longer `--seconds` comes back that long. Another `--seed` is another take of the same
prompt: `sao()` in a composition has no seed, so play a seed's take from its file (`staticFile("sfx/rain-4.wav")`).
Stable Audio Open Small does better on effects and field recordings than on music, so build an effect from short
layers (a transient, a body, a tail) and write music as notes on instruments (`beiming-raea guide music`). Its licence is
Stability AI's Community License: [`beiming-raea setup-audio`](setup-audio.md) says what that means.

<!-- generated:begin by tools/manual-ref/cli.ts from `beiming-raea help --json`; edit only the flag descriptions -->

## Usage

```sh
beiming-raea make sao "PROMPT" [--seconds 2] [--seed 1] [--dir EDIT_DIR] [-o OUT.wav]   (foley, local)
```

Headless: it needs nothing running and opens no window. Takes up to 1 argument besides its flags.

## Flags

| Flag | Takes | What it does |
| --- | --- | --- |
| `--dir` | `EDIT_DIR` | The edit's folder, whose asset store keeps the sound (the current folder by default). |
| `--seconds` | `2` | How long the sound is. |
| `--seed` | `1` | The seed; another seed gives another take of the same prompt. |
| `-o` | `OUT.wav` | Also write the sound to this file. |

<!-- generated:end -->
