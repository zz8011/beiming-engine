# Naming correspondence (frozen family)

Single source of truth for every `beiming-forma*` identifier (SPEC.md §1.2). When a name changes, update this table first, then sweep with the §9 repro loop (`grep -rn 'forma-core\|forma-cli\|…' | grep -v 'beiming[-_]forma'`).

## Workspace crates (7 members)

| Path | Package | Role |
|------|---------|------|
| `crates/beiming-forma-core` | `beiming-forma-core` | Pure-Rust double-precision polyhedral mesh kernel |
| `crates/beiming-forma-lang` | `beiming-forma-lang` | `Forma-Pipe` declarative modeling language evaluator |
| `crates/beiming-forma-cli` | `beiming-forma-cli` | Builds the `beiming-forma` CLI binary |
| `crates/beiming-forma-mcp` | `beiming-forma-mcp` | Builds the `beiming-forma-mcp` stdio MCP server |
| `crates/beiming-forma-server` | `beiming-forma-server` | Zero-dep HTTP/1.1 headless microservice |
| `crates/beiming-forma-wasm` | `beiming-forma-wasm` | Zero-dep WebAssembly core |
| `crates/beiming-forma-print` | `beiming-forma-print` | Opt-in 3D-printing Tier 1 crate (excluded from `default-members`) |

## Native binaries

| Binary | Built from | Size (stripped, release) |
|--------|-----------|--------------------------|
| `beiming-forma` | `crates/beiming-forma-cli` | 2,943,320 B (~2.8 MB) |
| `beiming-forma-mcp` | `crates/beiming-forma-mcp` | 2,972,080 B (~2.8 MB) |

## npm package `beiming-forma-3d` (v0.4.5)

| npm bin | Maps to |
|---------|---------|
| `beiming-forma` | `bin/beiming-forma.mjs` |
| `beiming-forma-3d` | `bin/beiming-forma.mjs` (alias) |
| `beiming-forma-mcp` | `bin/beiming-forma-mcp.mjs` |
| `beiming-forma-3d-mcp` | `bin/beiming-forma-mcp.mjs` (alias) |

WASM artifact: `wasm/beiming-forma.wasm` (1,127,335 B ≈ 1.1 MB after `wasm-opt -Oz`; produced by `npm run build:wasm`).

## Surface names

- **CLI subcommands**: `eval`, `lint`, `render`, `draw`, `inspect`, `spec`, `version`
- **MCP tools (4)**: `eval`, `inspect`, `tx`, `export` — `tools/list` = 1,006 `o200k` tokens, hard ceiling `< 1250` (e2e T1-13-4)
- **Agent skill**: `SKILL.md` frontmatter `name: beiming-forma`
- **Contribute docs**: `contribute/beiming-forma-print.md`, `contribute/beiming-forma-ue.md`, `contribute/craftsmanship.md`, `contribute/retopo.md`
- **Feature codename (not a path)**: `forma-retopo` — curvature-aligned quad retopology (feasibility note in `contribute/retopo.md`)

## Repositories

| Repo | Remote | Role |
|------|--------|------|
| Forma (Rust workspace) | `JuHaoLi/beiming-forma` | Kernel, CLI, MCP, WASM, docs |
| Engine (JS/TS) | `cuiyucheng0104-afk/beiming-engine` | Consumes Forma via CLI/MCP/WASM (never imports Forma source) |