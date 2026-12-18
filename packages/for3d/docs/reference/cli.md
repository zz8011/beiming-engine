# CLI reference (for3d and beiming-for3d)

for3D ships two command-line executables backed by the same `beiming-for3d-lang` and `beiming-for3d-core` crates (`v0.4.5`):

- `beiming-for3d`: native Rust binary compiled from `crates/beiming-for3d-cli/src/main.rs`.
- `beiming-for3d` (alias `for3d` inside the npm package): Node.js (`>=18.0.0`) WebAssembly wrapper at `bin/beiming-for3d.mjs`.

## Subcommands

| Subcommand | Native `beiming-for3d` | WASM `beiming-for3d` | Description |
| --- | --- | --- | --- |
| `eval` | Yes | Yes | Evaluate a script from a file path or stdin (`-` or omitted), print observation, and optionally export mesh, PNG, or SVG. |
| `lint` | Yes | Yes | Evaluate a script and run deterministic Layer A craftsmanship lint + pairwise assembly contact graph. |
| `render` | Yes | Yes | Evaluate a script and render a software PNG preview (`--out preview.png` required; pass `--scene` for all parts). |
| `draw` | Yes | Yes | Evaluate a script and generate a 3-view orthographic SVG blueprint (`--out blueprint.svg` required; pass `--scene` for all parts). |
| `spec` | Yes | Yes | Print the compiled `for3D-Pipe` or `for3D-DSL` specification, a progressive `--topic` spec, or the `--gbnf` grammar. |
| `mcp` | Separate binary (`beiming-for3d-mcp`) | Yes (`beiming-for3d mcp` / `beiming-for3d-mcp`) | Start the stdio JSON-RPC 2.0 MCP server. |
| `version` / `--version` / `-V` | Yes | Yes | Print the CLI version string (`for3d 0.4.5`). |
| `help` / `--help` / `-h` | Yes | Yes | Print usage summary. |

## `eval` options

| Flag | Default | Native `beiming-for3d` | WASM `beiming-for3d` | Behavior |
| --- | --- | --- | --- | --- |
| `--dialect`, `-d <pipe\|compact>` | `pipe` | Yes | Yes | Select `for3D-Pipe` (`pipe`) or `for3D-DSL` (`compact`). |
| `--unit`, `-u <m\|cm\|mm\|um\|in\|ft>` | `m` | Yes | Yes | Set initial scene model unit before evaluating script. |
| `--strict` | Enabled | Yes | Yes | Enforce watertightness, zero non-manifold edges, finite vertices, and non-degenerate volume. |
| `--no-strict` | Disabled | Yes | Yes | Disable strict invariant rejection and exit code `3`. |
| `--critique` | Disabled | Yes | Yes | Append deterministic craftsmanship lint & assembly contact diagnostics. |
| `--json` | Disabled | Yes | Yes | Print full `Observation` JSON to stdout instead of compact text. |
| `--scene` | Disabled | Yes | Yes | Export/render/draw ALL named parts together (`.glb`/`.blend` nodes, multi-object `.obj`/`.3mf`, multi-solid `.step`, combined `.stl`, and full-scene `.png`/`.svg`). Without `--scene`, only the last-modified part exports (a stderr `NOTE:` warns when `parts > 1`). |
| `--out`, `-o <path>` | None | Yes | Yes | Export mesh (`.glb`, `.obj`, `.stl`, `.3mf`, `.step`, `.blend` via Blender bridge). |
| `--render <path.png>` | None | Yes | Yes | Render PNG preview alongside `eval`. |
| `--view <view>` | `quad` | Yes | Yes | Camera view for `--render` / `render`: `quad`, `front`, `back`, `right`, `left`, `top`, `iso`. |
| `--size <px>` | `512` | Yes | Yes | Output PNG dimension in pixels (`quad` renders 4-view preview at `size`). |
| `--draw <path.svg>` | None | Yes | Yes | Emit 3-view orthographic SVG engineering drawing. |
| `[file\|-]` | stdin | Yes | Yes | Script file path; reads stdin when omitted or `-`. |

## `render`, `draw`, and `spec` options

### `render`

- Native: `beiming-for3d render [--dialect pipe|compact] [--unit m|cm|mm|um|in|ft] [--scene] [--view quad|front|back|right|left|top|iso] [--size 512] --out preview.png [file|-]`
- WASM: `beiming-for3d render [--dialect pipe|compact] [--unit m|cm|mm|um|in|ft] [--scene] [--view quad|front|back|right|left|top|iso] [--size 512] --out preview.png [file|-]`

### `draw`

- Native: `beiming-for3d draw [--dialect pipe|compact] [--unit m|cm|mm|um|in|ft] [--scene] --out blueprint.svg [file|-]`
- WASM: `beiming-for3d draw [--dialect pipe|compact] [--unit m|cm|mm|um|in|ft] [--scene] --out blueprint.svg [file|-]`

### `spec`

- Both CLIs: `spec [--dialect pipe|compact] [--topic <deform|curves|uv|normals|remesh|scene>] [--gbnf]` (also accepts topic as a positional argument, e.g. `beiming-for3d spec deform`).

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Evaluation and all requested exports/renders succeeded. |
| `1` | Script syntax/evaluation error, export error, or file I/O error. |
| `2` | Invalid CLI argument, missing required flag value, or unknown subcommand. |
| `3` | Strict manifold/invariant check failed (`--strict` auto-rollback or `obs.ok == false`, e.g. `WT!=ok`, `NM>0`, self-intersection). |

## Environment variables

| Variable | Surface | Default | Effect |
| --- | --- | --- | --- |
| `BLENDER_BIN` | Native `beiming-for3d`/`beiming-for3d-mcp` and Node `beiming-for3d`/`beiming-for3d-mcp` | `blender` on `PATH` (or macOS `/Applications/Blender.app/Contents/MacOS/Blender`) | Path to local Blender binary invoked when exporting `.blend`. |
| `FOR3D_BIN` | `sandbox/for3d.py` | Auto-discovered | Explicit path to static `beiming-for3d` binary in air-gapped Python sandboxes. |

## Native vs WASM parity matrix

| Capability | Native `beiming-for3d` | WASM `beiming-for3d` | Notes |
| --- | --- | --- | --- |
| `for3D-Pipe` and `for3D-DSL` evaluation | Yes | Yes | Identical `beiming-for3d-lang` and `beiming-for3d-core` code. |
| In-script `units("mm")` declaration | Yes | Yes | Portable across every runtime surface. |
| CLI `--unit` / `-u` flag | Yes | Yes | Sets initial unit before evaluating the script. |
| CLI `--view` single-angle PNG flag | Yes | Yes | Both CLIs support `quad`, `front`, `back`, `right`, `left`, `top`, `iso`. |
| `.glb`, `.step`, `.3mf`, `.stl`, `.obj`, `.png`, `.svg` | Yes | Yes | Identical exporters and software rasterizer. |
| `.blend` stock-Blender bridge export | Yes | Yes (Node CLI/MCP) | Uses local Blender (`BLENDER_BIN` or `blender` on `PATH`). |
| Built-in `mcp` subcommand | Separate binary (`beiming-for3d-mcp`) | Yes (`beiming-for3d mcp`) | Native builds separate `for3d` and `beiming-for3d-mcp` binaries. |
