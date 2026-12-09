---
title: "beiming-raea skill"
summary: "Print the agent skill this beiming-raea ships, matched to its version, or one of its references."
order: 127
sources: ["engine/cli/src/skill.rs"]
---

`beiming-raea skill` prints the beiming-raea skill, the instructions agents read to work with beiming-raea, exactly as this version ships it.
`--reference` prints one of its generated references instead: the CLI, the feed, the project's files or the SDK.
To put the skill where an agent reads skills, use [`beiming-raea skills install`](skills.md).

The skill beiming-raea ships matches the version it ships with. An agent can hold a copy from an older or newer install;
its front matter names the version it came with, and when that differs from `beiming-raea --version` the agent reads
`beiming-raea skill` instead.

```sh
beiming-raea skill
beiming-raea skill --reference sdk
```

<!-- generated:begin by tools/manual-ref/cli.ts from `beiming-raea help --json`; edit only the flag descriptions -->

## Usage

```sh
beiming-raea skill [NAME] [--reference cli|feed|files|sdk] | beiming-raea skills install --agent claude|codex|kimi|gemini|grokbot [--pin MOVE]... [--no-mcp] [--no-hooks]   (the agent skill this beiming-raea ships, for its version, which beiming-raea --version prints: an agent whose copy names another version reads this; install puts beiming-raea's skills where that agent reads skills, adds the blender MCP server unless --no-mcp, makes each --pin MOVE a /MOVE of its own, and adds beiming-raea's hooks to that agent unless --no-hooks (beiming-raea hook AGENT: media opened in the Mac's viewer goes to beiming-raea show, and the quick check after a composition is saved); a skill folder that's a link is left as it is; grokbot, the Grok Bot app, keeps its skills on its own computer, so its copy is staged on this Mac (BeimingBEIMING_RAEA_GROKBOT_HOME moves it) with the grokbot:// links that finish it in Grok Bot, and gets no hooks or MCP server)
```

Headless: it needs nothing running and opens no window. Takes up to 1 argument besides its flags.

## Flags

| Flag | Takes | What it does |
| --- | --- | --- |
| `--agent` | `claude\|codex\|kimi\|gemini\|grokbot` | Used by `skills install`; see [`beiming-raea skills`](skills.md). |
| `--no-hooks` | – | Used by `skills install`; see [`beiming-raea skills`](skills.md). |
| `--no-mcp` | – | Used by `skills install`; see [`beiming-raea skills`](skills.md). |
| `--pin` | `MOVE` | Used by `skills install`; see [`beiming-raea skills`](skills.md). |
| `--reference` | `cli\|feed\|files\|sdk` | Print this reference of the skill's instead of the skill itself. |

<!-- generated:end -->
