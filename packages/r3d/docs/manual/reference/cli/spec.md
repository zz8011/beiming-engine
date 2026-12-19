---
title: "beiming-r3d spec"
summary: "Print a spec file's default export as JSON, checked against its schema: briefs, scripts, taste and an object's parts."
order: 25
sources: ["engine/cli/src/spec.rs"]
---

beiming-r3d's specs are TypeScript files whose default export is data: `brief.ts`, `NAME.script.ts`, `taste.ts` and
`NAME.parts.ts`. `beiming-r3d spec` evaluates one, checks it against its schema and prints it as JSON,
so an agent can read a brief without running anything else, and a wrong field is caught before it matters.

```sh
beiming-r3d spec brief.ts
beiming-r3d spec launch.script.ts
beiming-r3d spec notes.ts --as taste
```

<!-- generated:begin by tools/manual-ref/cli.ts from `beiming-r3d help --json`; edit only the flag descriptions -->

## Usage

```sh
beiming-r3d spec FILE.ts [--as brief|script|taste|parts]   (a spec's default export as JSON, checked against its schema: brief.ts, script.ts, taste.ts, NAME.parts.ts)
```

Headless: it needs nothing running and opens no window. Takes up to 1 argument besides its flags.

## Flags

| Flag | Takes | What it does |
| --- | --- | --- |
| `--as` | `brief\|script\|taste\|parts` | Which schema to check it against. By default from the file's name (`brief`, `script`, `parts`), and `taste` otherwise. |

<!-- generated:end -->
