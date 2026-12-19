---
title: "beiming-r3d skill"
summary: "Print the agent skill this beiming-r3d ships, matched to its version, or one of its references."
order: 127
sources: ["engine/cli/src/skill.rs"]
---

`beiming-r3d skill` prints the beiming-r3d skill, the instructions agents read to work with beiming-r3d, exactly as this version ships it.
`--reference` prints one of its generated references instead: the CLI, the feed, the project's files or the SDK.
To put the skill where an agent reads skills, use [`beiming-r3d skills install`](skills.md).

The skill beiming-r3d ships matches the version it ships with. An agent can hold a copy from an older or newer install;
its front matter names the version it came with, and when that differs from `beiming-r3d --version` the agent reads
`beiming-r3d skill` instead.

```sh
beiming-r3d skill
beiming-r3d skill --reference sdk
```

<!-- generated:begin by tools/manual-ref/cli.ts from `beiming-r3d help --json`; edit only the flag descriptions -->

## Usage

```sh
beiming-r3d skill [NAME] [--reference cli|feed|files|sdk] | beiming-r3d skills install --agent claude|codex|kimi|gemini|grokbot [--pin MOVE]... [--no-mcp] [--no-hooks]   (the agent skill this beiming-r3d ships, for its version, which beiming-r3d --version prints: an agent whose copy names another version reads this; install puts beiming-r3d's skills where that agent reads skills, adds the blender MCP server unless --no-mcp, makes each --pin MOVE a /MOVE of its own, and adds beiming-r3d's hooks to that agent unless --no-hooks (beiming-r3d hook AGENT: media opened in the Mac's viewer goes to beiming-r3d show, and the quick check after a composition is saved); a skill folder that's a link is left as it is; grokbot, the Grok Bot app, keeps its skills on its own computer, so its copy is staged on this Mac (BeimingBEIMING_R3D_GROKBOT_HOME moves it) with the grokbot:// links that finish it in Grok Bot, and gets no hooks or MCP server)
```

Headless: it needs nothing running and opens no window. Takes up to 1 argument besides its flags.

## Flags

| Flag | Takes | What it does |
| --- | --- | --- |
| `--agent` | `claude\|codex\|kimi\|gemini\|grokbot` | Used by `skills install`; see [`beiming-r3d skills`](skills.md). |
| `--no-hooks` | – | Used by `skills install`; see [`beiming-r3d skills`](skills.md). |
| `--no-mcp` | – | Used by `skills install`; see [`beiming-r3d skills`](skills.md). |
| `--pin` | `MOVE` | Used by `skills install`; see [`beiming-r3d skills`](skills.md). |
| `--reference` | `cli\|feed\|files\|sdk` | Print this reference of the skill's instead of the skill itself. |

<!-- generated:end -->
