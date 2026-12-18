---
title: "beiming-r3d doctor"
summary: "Find what doesn't match this version of beiming-r3d: old brief files, an older workspace format, an agent's stale skill."
order: 51
sources: ["apps/workspace/src/doctor.rs"]
---

`beiming-r3d doctor` looks for drift between a project and the beiming-r3d you have: brief files beiming-r3d no longer reads, a workspace
or project file missing what this version writes or not included from the repository's git config, and an agent's
copy of the beiming-r3d skill from another version. It reads files and git config only, so it's quick.
[`beiming-r3d context`](context.md) runs the same checks and says when it finds something.

```sh
beiming-r3d doctor
beiming-r3d doctor --fix
```

<!-- generated:begin by tools/manual-ref/cli.ts from `beiming-r3d help --json`; edit only the flag descriptions -->

## Usage

```sh
beiming-r3d doctor [--fix] [DIR]   (what doesn't match this beiming-r3d: old brief files, an older workspace format, an agent's skill from another version)
```

Headless: it needs nothing running and opens no window. Takes up to 1 argument besides its flags.

## Flags

| Flag | Takes | What it does |
| --- | --- | --- |
| `--fix` | – | Fix what can be fixed safely (set missing keys, add the git include, update the skill) and say what's left. |

<!-- generated:end -->
