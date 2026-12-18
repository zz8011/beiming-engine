# packages/for3d：beiming-for3d 并入本仓库的许可与边界

> **状态**：已落地。
> **权利人**：项目所有者 —— 两个仓库的作者是同一组人，for3d 的开发初衷就是为 beiming-engine 服务，无第三方权属。
> **结论**：许可无冲突，可以并入；但**不合并许可证文本**，两套许可在一个仓库里各自生效。

## 1. 为什么并、怎么并

`beiming-for3d` 原本是独立仓库（Rust 几何内核 + 管道语言 + CLI + MCP + 打印切片 + WASM），
为 beiming-engine 提供 3D 建模与几何能力。两个仓库分治的代价是：跨仓库改接口要开两个 PR、
版本对不齐、agent 要读两份 AGENTS.md。

并入方式：**for3d 主干的文件树整体放进 `packages/for3d/`**，在本仓库里是一个普通提交。
for3d 原仓库的提交历史没有带进来，`packages/for3d/` 下的历史从这次并入开始。

两套构建系统**互不污染**：

- for3d 的 Cargo workspace 根仍是 `packages/for3d/Cargo.toml`，7 个 crate 的相对路径不变；
- engine 的 npm 构建不受影响，`npm run check` 的既有语义不变；`npm test` 不进 `packages/`（for3d 的测试用 `npm run for3d:test` 跑）；
- `packages/for3d/.gitignore` 里的 `/target` 保证 Rust 构建产物不入库。

## 2. 许可证怎么共存

| 项 | beiming-engine（根） | packages/for3d |
|---|---|---|
| 许可 | MIT | beiming-engine Source Available License |
| 原文 | `LICENSE` | `packages/for3d/LICENSE`（原样保留，未改动） |
| REUSE 标识 | `MIT` | `LicenseRef-beiming-source-available` |

规则（写在 `REUSE.toml`）：

1. 根 `REUSE.toml` 的 `path = "**"` 仍兜底为 MIT；
2. 后面追加一条 `path = "packages/for3d/**"` → `LicenseRef-beiming-source-available`，
   REUSE 规范里**后写的条目优先**，因此 for3d 子树的许可标识不会被根 MIT 覆盖；
3. `packages/for3d/LICENSE` 等许可与声明原文单独再声明一次，保证署名义务不被覆盖逻辑吞掉。

**为什么用 `LicenseRef-` 前缀**：for3d 的许可不是 SPDX 标准列表里的标识（它是本项目自定的
Source Available 文本）。REUSE 规范 3.3 对这种情况的规定就是自定义 `LicenseRef-` 标识，
并保留原文。这样 `reuse lint` 不会因为"未知许可标识"报错，也不会把专有条款错标成 MIT。

**没有做的事**（故意）：
- 没有把 `packages/for3d/LICENSE` 换成 MIT；
- 没有把 for3d 的源码重新许可；
- 没有改动 for3d 的 `Cargo.toml` 里的 `license = "beiming-engine"` 字段（那是它自己的声明）。

## 3. 合规扫描怎么放行

engine 的 `tools/compliance/` 里有两条规则会拦格式不对的东西，for3d 并入后各加了一处显式放行：

### 3.1 `comp.fsl-boundary`（Rust / WESL 源码禁令）

**这条规则的本意**：本仓库主体不写 Rust，出现 `.rs` / `.wesl` / `Cargo.toml` 就先怀疑是搬了
上游 RAEA（FSL-1.1，与 MIT 冲突）。它不是"禁止 Rust"，是"禁止**来源不明的** Rust"。

**放行方式**（`tools/compliance/lib/patterns.mjs`）：

```js
const SELF_RUST_PREFIX = /^packages\/for3d\//;
if (UPSTREAM_SHAPE.test(rel) && !SELF_RUST_PREFIX.test(rel)) { /* 报错 */ }
```

放行范围**只有** `packages/for3d/` 这一条路径前缀，可审计、可 review。
其余任何位置出现 Rust 仍然照原样报错，防上游污染的原意完整保留。

### 3.2 `comp.private-network` / `comp.local-paths`（内网地址与本机路径）

for3d 的 `research/` 是被收录的**公开资料原文**（3D 打印机厂商手册、JSON Schema 定义），里面有两类误报：

| 命中 | 实际情况 | 处理 |
|---|---|---|
| JSON Schema 的 `$id` 域名（保留名后缀，非真实主机） | 用 RFC 2606 / 6761 约定的保留名作占位域名，是 schema 文档惯例 | allowlist 记 false-positive |
| RatOS 文档里的示例登录串（用户名 pi，域名后缀是保留名） | RatOS 官方文档（os.ratrig.com）的标准示例主机名 | allowlist 记 false-positive |
| 树莓派默认用户（pi）下的 printer_data 日志目录 | Klipper 官方文档里的标准日志路径样例 | allowlist 记 false-positive |
| nurb 项目的许可元数据字段 | RAG 知识库里描述第三方项目用了什么许可的**数据**，不是许可正文 | allowlist 记 false-positive |

每一条都写在 `tools/compliance/allowlist.json`，带 `reason` 与 `owner: "for3d"`，
按仓库既有规矩（见该文件里 `beiming/sources/core/path/**` 的先例）登记。

## 4. engine 怎么调用 for3d（三条通道）

合并仓库只是让两者住在一起；真正的调用走 for3d 自己的接口。

| 通道 | 入口 | engine 侧用法 | 是否需要 Rust 工具链 |
|---|---|---|---|
| **WASM** | `packages/for3d/lib/index.mjs` → `wasm/beiming-for3d.wasm`（1.08 MiB） | 直接按相对路径 `import('packages/for3d/lib/index.mjs')` 进程内调用（已随主包内置 MIT 分发，不再经 `file:packages/for3d` 符号链依赖） | **不需要**（产物已内置在仓库与发行包里） |
| **CLI** | `packages/for3d/bin/beiming-for3d.mjs`（统一入口 `beiming for3d`） | 子命令转发或 `child_process.spawn`（默认走内置 WASM，零 Rust 依赖） | **不需要**（仅编译原生二进制 `npm run for3d:build` 时需要） |
| **MCP** | `packages/for3d/bin/beiming-for3d-mcp.mjs`（统一入口 `beiming for3d mcp`，4 tools：`eval`/`inspect`/`tx`/`export`） | 经 `beiming mcp setup <工具>` 与主引擎 MCP 一并自动登记 | **不需要**（默认走内置 WASM） |

**engine 的主力通道是 WASM**：零依赖、毫秒级、不需要 Rust，`tests/for3d/smoke.mjs` 已验证。资产卡 `asset.for3d`
（`beiming/cards/asset/for3d/`）走的也是这条，它登记在 `bake` 落点（在 Node 进程里出文件，不进页面宿主）；`tests/render/for3d-glb.test.mjs` 把卡导出的 GLB 装进真实渲染页面，核对画出了可见帧。

根 `package.json` 的转发脚本：

| 脚本 | 作用 |
|---|---|
| `npm run for3d:smoke` | 集成冒烟：engine 侧经 WASM 求值 / 出 GLB·STL·PNG·SVG（不需要 Rust） |
| `npm run for3d:build` | 构建 for3d 原生二进制（需要 cargo） |
| `npm run for3d:build:wasm` | 重建 `wasm/beiming-for3d.wasm`（需要 cargo + wasm 目标） |
| `npm run for3d:test` | 跑 for3d 自己的测试套件 |

## 5. 已知边界与待办

- **for3d 的 Rust 测试和它自带的测试不在本仓库 CI 里跑**：改 `packages/for3d/` 后，要在装好 cargo 的机器上
  在 `packages/for3d/` 下跑 `cargo test --workspace --locked`，并在仓库根跑 `npm run for3d:test`。
  并入时两套都跑过：Rust 271 条、for3d 自带 5 组，全部通过。
- **`target/`**：已被 `packages/for3d/.gitignore` 忽略，但根 `.gitignore` 未加对应规则，
  建议后续补一条（本次未改，因为 for3d 自带的那条对 `packages/for3d/` 内的路径已经生效）。
- **for3d 的大文件**（`research/rag/for3d_print_kb.sqlite` 1.7 MB、`wasm/beiming-for3d.wasm` 1.1 MB 等）：
  均未超过 5 MiB 门槛，不需要登记 `LARGE-FILES.allow`。
- **`packages/for3d/AGENTS.md` 与 `SKILL.md`**：已在
  `tools/repo-check/rules/agent/instruction-files.json` 登记，角色写明是"for3d 子系统的说明，
  不是本仓库的指令来源"——本仓库唯一指令仍是根目录 `AGENTS.md`。
- **`packages/for3d/CONTRIBUTING.md` 里写的 `npm run build:wasm`**：根 `package.json` 已加同名转发脚本，
  文档里的命令可照抄执行。

## 6. 相关文件

- `REUSE.toml` —— `packages/for3d/**` 的许可标识
- `tools/compliance/lib/patterns.mjs` —— `SELF_RUST_PREFIX` 放行
- `tools/compliance/allowlist.json` —— 4 条 research 目录的误报登记
- `tools/repo-check/rules/agent/instruction-files.json` —— AGENTS.md / SKILL.md 登记
- `tests/for3d/smoke.mjs` —— engine↔for3d WASM 通道冒烟测试
- `beiming/cards/asset/for3d/` —— 资产卡 `asset.for3d`（WASM 与命令行两条通道）
- `tests/render/for3d-glb.test.mjs` —— 卡导出的 GLB 进真实渲染页面的端到端测试
- `packages/for3d/SPEC.md` —— for3d 自己的开发规格（v2）
