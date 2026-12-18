---
title: "beiming-r3d init"
summary: "Add a project's starting files where they're missing: edit.tsx, cuts.ts, components/ and AGENTS.md."
order: 22
sources: ["engine/cli/src/index.ts"]
---

`beiming-r3d init` writes the files a project starts from, in the current folder, and only the ones that aren't there yet:
`edit.tsx` (the composition), `cuts.ts`, `components/` and `AGENTS.md` (what an agent working here should know).
Running it again in a project that has them all says there's nothing to make. It never overwrites a file.

```sh
mkdir spring && cd spring && beiming-r3d init
```

For a project inside a workspace, with its brief and folders, use [`beiming-r3d project new`](project.md).

<!-- generated:begin by tools/manual-ref/cli.ts from `beiming-r3d help --json`; edit only the flag descriptions -->

## Usage

```sh
beiming-r3d init   (a project's files where they're missing: edit.tsx, cuts.ts, components/, AGENTS.md)
```

Headless: it needs nothing running and opens no window. Takes no arguments besides its flags.

<!-- generated:end -->
