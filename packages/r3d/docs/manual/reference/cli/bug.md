---
title: "beiming-r3d bug"
summary: "Report a bug in beiming-r3d itself to beiming-r3d's server: a line saying what's wrong and what happened, with beiming-r3d's version and the OS added, no account needed."
order: 130
sources: ["engine/cli/src/bug.ts", "engine/cli/src/cli.rs"]
---

Report a bug in beiming-r3d itself to beiming-r3d's server: a line saying what's wrong and what happened, with beiming-r3d's version and the OS added, no account needed.

<!-- generated:begin by tools/manual-ref/cli.ts from `beiming-r3d help --json`; edit only the flag descriptions -->

## Usage

```sh
beiming-r3d bug TITLE... --text TEXT [--command CMD] [--error TEXT] [--agent NAME] [--dry-run]   (a bug in beiming-r3d itself, not in your own composition, sent to beiming-r3d's server with beiming-r3d's version and the OS, no account needed: words only, paths, emails and keys taken out before it goes; five a day from a machine, the same bug again counted on the first report; --dry-run prints what would go and sends nothing)
```

Headless: it needs nothing running and opens no window. Takes any number of arguments besides its flags.

## Flags

| Flag | Takes | What it does |
| --- | --- | --- |
| `--agent` | `NAME` | Who is reporting: the agent or harness's name (claude-code, codex, kimi). Unless said, `BeimingBEIMING_R3D_AGENT`, else the harness beiming-r3d finds it running under. |
| `--command` | `CMD` | The beiming-r3d command that went wrong, as you ran it (paths in it are taken out). |
| `--dry-run` | – | Print exactly what would be sent, beiming-r3d's version and the OS included, and send nothing. |
| `--error` | `TEXT` | What the command printed when it went wrong, up to 4,000 characters (paths, emails and keys taken out). |
| `--text` | `TEXT` | What you did, what you expected and what happened instead, up to 4,000 characters. Needed. |

<!-- generated:end -->

`beiming-r3d bug` is how an agent tells beiming-r3d about a bug it thinks it found in beiming-r3d itself: a command that fails or hangs, a
result that's wrong, or help that says one thing while beiming-r3d does another. It's for beiming-r3d's bugs, not the composition
you're writing. It works in any shell, headless or in the app, and needs no account.

The report is words only. beiming-r3d adds its version and the OS, and takes out paths, emails and anything shaped like a
key or token before it leaves the machine; beiming-r3d's server takes them out again. A machine sends at most five a day,
and the same bug sent again (by the same line, numbers and paths aside, on the same version) is counted on the first
report instead of being kept twice. `--dry-run` prints exactly what would be sent and sends nothing.

```sh
beiming-r3d bug "beiming-r3d render stops at frame 12 with no error" \
  --text "Rendered compositions/teaser.tsx to mp4; it printed frame 12 of 240 and exited 0 with no file." \
  --command "beiming-r3d render compositions/teaser.tsx -o out/teaser.mp4" --error "frame 12/240"
```
