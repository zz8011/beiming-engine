---
title: "beiming-raea doctor"
summary: "Find what doesn't match this version of beiming-raea: old brief files, an older workspace format, an agent's stale skill."
order: 51
sources: ["apps/workspace/src/doctor.rs"]
---

`beiming-raea doctor` looks for drift between a project and the beiming-raea you have: brief files beiming-raea no longer reads, a workspace
or project file missing what this version writes or not included from the repository's git config, and an agent's
copy of the beiming-raea skill from another version. It reads files and git config only, so it's quick.
[`beiming-raea context`](context.md) runs the same checks and says when it finds something.

```sh
beiming-raea doctor
beiming-raea doctor --fix
```

<!-- generated:begin by tools/manual-ref/cli.ts from `beiming-raea help --json`; edit only the flag descriptions -->

## Usage

```sh
beiming-raea doctor [--fix] [DIR]   (what doesn't match this beiming-raea: old brief files, an older workspace format, an agent's skill from another version)
```

Headless: it needs nothing running and opens no window. Takes up to 1 argument besides its flags.

## Flags

| Flag | Takes | What it does |
| --- | --- | --- |
| `--fix` | – | Fix what can be fixed safely (set missing keys, add the git include, update the skill) and say what's left. |

<!-- generated:end -->
