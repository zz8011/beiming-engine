---
title: "beiming-raea make component"
summary: "Copy a ready-made component or set into the project's components/, or the workspace's shared/components/, to use and change as your own."
order: 103
sources: ["engine/cli/src/index.ts", "engine/cli/src/registry.gen.ts", "engine/cli/src/catalog.ts"]
---

Components are ready-made pieces of a composition (captions, lower thirds, end cards and the like) and sets of them.
`beiming-raea make component list` shows them; `beiming-raea make component add` copies one into `components/NAME/`, where it's yours: beiming-raea
never updates or overwrites it unasked. With `--shared` it goes into the workspace's `shared/components/` instead, for
every project to import as `@shared/components/NAME`. `beiming-raea part` is the old name and still works.

Beside beiming-raea's own sets is the library: several hundred open-source components (text reveals, counters, charts,
transitions, product-screen demos, game HUDs and more), sorted by what they're for rather than who made them.
`beiming-raea make component list` ends with its categories; `list WORDS` searches it by a category (`text`), a category and
type (`text/reveal`), a name or the name it had upstream, the phrases people ask for it with (`"chat input"`,
`composer`, `"lower third"`, `template`), or words in what it does (`"count up"`). `show NAME` tells one in full: what
it draws and how it moves, when to use it and when not, the size and length it was designed at, and each prop with its
type, default and what it does; `--json` gives the same as JSON, for every hit of a `list`. `add NAME` copies the
component into `components/CATEGORY/NAME/`, with the shared helpers it needs under `components/_lib/`. Each file's
first line names the library it came from, and `CREDITS.md` in sdk/raea/library/components holds their licences.

```sh
beiming-raea make component list
beiming-raea make component add captions end-card
beiming-raea make component add reel --shared
beiming-raea make component list text/reveal
beiming-raea make component list count up
beiming-raea make component list chat input
beiming-raea make component show prompt-send
beiming-raea make component add soft-blur-in
```

<!-- generated:begin by tools/manual-ref/cli.ts from `beiming-raea help --json`; edit only the flag descriptions -->

## Usage

```sh
beiming-raea make component list [WORDS] [--json] | beiming-raea make component show NAME [--json] | beiming-raea make component add NAME ... [--shared] [--force]   (a ready component or set copied into components/, or the workspace's shared/components/ with --shared, yours to change; WORDS search the library by use and by how people ask: text/reveal, "count up", "chat input", template; show tells one in full: what it draws, when to use it and when not, its props)
```

Headless: it needs nothing running and opens no window. Takes any number of arguments besides its flags.

## Flags

| Flag | Takes | What it does |
| --- | --- | --- |
| `--force` | – | Replace a component's files that are already there. Without it, an existing component is left alone and the command stops. |
| `--json` | – | The library's items as JSON (`list`: every hit, best first; `show`: the one), each with its props, when to use it and when not, and the phrases it's asked for with. |
| `--shared` | – | Copy into the workspace's `shared/components/` instead, where every project in the workspace imports it as `/components/NAME`. |

<!-- generated:end -->
