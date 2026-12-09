---
title: "beiming-raea add"
summary: "Add, remove and install npm packages for a project, with no Node or npm: beiming-raea.lock and node_modules."
order: 26
sources: ["io/npm/src/lib.rs"]
---

A composition can import npm packages. `beiming-raea add` resolves them, fetches each tarball once into a store every project
shares (`~/.beiming-raea/npm/store`, checked against the registry's hash) and lays out `node_modules` the way pnpm does. The
resolution is kept in `beiming-raea.lock` beside `package.json`, so an install with nothing new asks the registry nothing.

```sh
beiming-raea add d3-shape@^3 culori
beiming-raea add --dev @types/d3-shape
beiming-raea remove culori
beiming-raea install --offline
```

Install scripts never run, since there is no Node to run them; a package that needs one is named in the report.

<!-- generated:begin by tools/manual-ref/cli.ts from `beiming-raea help --json`; edit only the flag descriptions -->

## Usage

```sh
beiming-raea add PKG[@RANGE]... [--dev] | remove NAME... | install [--offline]  [--in DIR]   (npm packages for the project: beiming-raea.lock, node_modules)
```

Headless: it needs nothing running and opens no window. Takes any number of arguments besides its flags.

## Flags

| Flag | Takes | What it does |
| --- | --- | --- |
| `--dev` | – | Add the packages as dev dependencies. |
| `--in` | `DIR` | The project folder holding `package.json` (the current folder by default). |
| `--offline` | – | With `install`: use only what `beiming-raea.lock` and the store already have, asking the registry nothing. |

<!-- generated:end -->
