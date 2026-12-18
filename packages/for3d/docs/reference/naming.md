# Naming correspondence (frozen family)

Single source of truth for every `beiming-for3d*` identifier (SPEC.md §1.2). When a name changes, update this table first, then sweep with the §9 repro loop (`grep -rn 'for3d-core\|for3d-cli\|…' | grep -v 'beiming[-_]for3d'`).

## Workspace crates (7 members)

| Path | Package | Role |
|------|---------|------|
| `crates/beiming-for3d-core` | `beiming-for3d-core` | Pure-Rust double-precision polyhedral mesh kernel |
| `crates/beiming-for3d-lang` | `beiming-for3d-lang` | `for3D-Pipe` declarative modeling language evaluator |
| `crates/beiming-for3d-cli` | `beiming-for3d-cli` | Builds the `beiming-for3d` CLI binary |
| `crates/beiming-for3d-mcp` | `beiming-for3d-mcp` | Builds the `beiming-for3d-mcp` stdio MCP server |
| `crates/beiming-for3d-server` | `beiming-for3d-server` | Zero-dep HTTP/1.1 headless microservice |
| `crates/beiming-for3d-wasm` | `beiming-for3d-wasm` | Zero-dep WebAssembly core |
| `crates/beiming-for3d-print` | `beiming-for3d-print` | Opt-in 3D-printing Tier 1 crate (excluded from `default-members`) |

## Native binaries

| Binary | Built from | Size (stripped, release) |
|--------|-----------|--------------------------|
| `beiming-for3d` | `crates/beiming-for3d-cli` | 2,943,320 B (~2.8 MB) |
| `beiming-for3d-mcp` | `crates/beiming-for3d-mcp` | 2,972,080 B (~2.8 MB) |

## npm package `beiming-for3d` (v0.4.5)

| npm bin | Maps to |
|---------|---------|
| `beiming-for3d` | `bin/beiming-for3d.mjs` |
| `beiming-for3d-mcp` | `bin/beiming-for3d-mcp.mjs` |

WASM artifact: `wasm/beiming-for3d.wasm` (1,127,335 B ≈ 1.1 MB after `wasm-opt -Oz`; produced by `npm run build:wasm`).

## Surface names

- **CLI subcommands**: `eval`, `lint`, `render`, `draw`, `inspect`, `spec`, `version`
- **MCP tools (4)**: `eval`, `inspect`, `tx`, `export` — `tools/list` = 1,006 `o200k` tokens, hard ceiling `< 1250` (e2e T1-13-4)
- **Agent skill**: `SKILL.md` frontmatter `name: beiming-for3d`
- **Contribute docs**: `contribute/beiming-for3d-print.md`, `contribute/beiming-for3d-ue.md`, `contribute/craftsmanship.md`, `contribute/retopo.md`
- **Feature codename (not a path)**: `for3d-retopo` — curvature-aligned quad retopology (feasibility note in `contribute/retopo.md`)

## Repositories

| Repo | Remote | Role |
|------|--------|------|
| for3D (Rust workspace) | `JuHaoLi/beiming-for3d` | Kernel, CLI, MCP, WASM, docs |
| Engine (JS/TS) | `cuiyucheng0104-afk/beiming-engine` | Consumes for3D via CLI/MCP/WASM (never imports for3D source) |