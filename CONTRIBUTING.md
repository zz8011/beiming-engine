# 参与贡献（Contributing）

感谢你关注并参与北冥引擎（Beiming Engine）。本指南面向第一次接触本仓库的贡献者与开发者，所有规则均与仓库现行工程基线（[AGENTS.md](AGENTS.md)、[决定记录](docs/DECISIONS.md)、[推送前硬包规范](docs/dev-pre-push-and-gpu-smoke.md)）保持一致。

---

## 1. 搭建开发环境

前置软件要求：Node.js ≥ 22（推荐 24，见 `.nvmrc`）、FFmpeg ≥ 7（带 `libx264`、`aac`、`loudnorm`、`ebur128`）以及 `uv`（或 Python 3.12）。各平台详细安装步骤见 [docs/SETUP.md](docs/SETUP.md) 与 [docs/ENVIRONMENT.md](docs/ENVIRONMENT.md)。

克隆仓库后，在仓库根目录执行：

```bash
npm ci
npm run setup
npm link              # 注册本机 beiming 命令；不执行 link 也可直接用 node tools/cli.mjs <子命令>
beiming doctor
beiming capabilities
```

- `npm run setup` 会配齐 npm 依赖、锁定版本的无头浏览器、仓库内 `.venv`（Python 3.12）并配置 `.githooks`。
- `beiming doctor` 为只读体检；必需项未就绪时退出码为 `3`，按末尾「按顺序执行」提示修复后重跑直至退出码为 `0`。
- 需要运行仓库 Python 脚本时，统一使用 `node tools/env/py.mjs <脚本>`，避免不同平台的 Python 路径与终端编码问题。

---

## 2. 日常命令写法

仓库里开发时，执行一次 `npm link` 即可使用 `beiming` 命令（或等价写 `node tools/cli.mjs <子命令>`）：

- **环境与能力**：`beiming doctor`、`beiming capabilities`
- **作品流**：`beiming new <a|b|c|d> <名字> --title <片名>`、`beiming film <check|plan|build|render|qa|review|status> films/<名字>`
- **接入 AI 助手（MCP）**：`beiming mcp connect`
- **开发检查（npm / node 脚本）**：`npm run check:pre-push`、`node tools/repo-check.mjs`、`npm run check:fence`、`npm run comp:scan -- --staged`

---

## 3. 哪些目录不能碰

提交改动前请确认没有越过以下边界：

- **只读禁区（严禁修改）**：
  - `cases/vendor/`（第三方风格库固定快照）
  - `cases/source/`（历史源码归档）
  - `films/beiming-10s/src/`（《北冥》冻结参考样片）
  - `LICENSES/`、`THIRD-PARTY.md`（仅在架构决定需要同步许可署名时随决定一起更新）
  - `.claude/`、`.githooks/`（仓内护栏与提交钩子）
- **作品与产物边界（[D10](docs/DECISIONS.md#D10)）**：
  - 作品改动只写 `films/<名字>/`；渲染与编译产物只放 `films/<名字>/out/` 或仓外缓存，永不提交进 git。
  - 超过 5 MiB 的二进制资产不进 git（历史存量记在 `LARGE-FILES.allow` 且只减不增）。
- **原生与路径追踪源码边界（[D13](docs/DECISIONS.md#D13)、[D14](docs/DECISIONS.md#D14)、[D21](docs/DECISIONS.md#D21)、[D22](docs/DECISIONS.md#D22)）**：
  - B 路线原生运行时源码在 `packages/raea/`，经 `node engine/native/runtime.mjs build` 编到仓外缓存并由 `RAEA_BIN` 指向，编译产物与 `target/` 永不入库；修改 `packages/raea/` 后须同步更新 `engine/native/runtime.lock.json`。
  - `engine/native/`、`routes/b-native/`、`examples/raea/` 以及 D 路线的 `engine/pathtrace/`、`routes/d-pathtrace/` 不放 `.rs` / `.wesl` / `.wgsl` 源文件或运行时二进制。
  - 自研路径追踪核心源码统一放在 `beiming/sources/core/path/`。
- **人工审批边界（[D08](docs/DECISIONS.md#D08)）**：
  - 创作闸门放行、机器 QA 豁免、画面金标准有意变更审批以及涉及花钱的贴图审批（`paint-approve`），必须由人工确认并附原话与出处，AI 助手不得自行批准。

---

## 4. 改完跑哪些检查

### 必过门禁（每次提交 / 推送前）

```bash
npm run check:pre-push           # 推送前硬包（架构守卫、CI 分流单测、变更日志、合规扫描、ESLint、Python 语法、环境变量登记、拆仓边界、轨道策略）
node tools/repo-check.mjs        # 全仓规范检查
npm run comp:scan -- --staged    # 暂存区合规与泄密扫描
```

开合并请求（PR）前，若按工作范围拆分了改动，运行围栏自检确认没有越界文件：

```bash
npm run check:fence -- --base origin/main --fence '<允许的路径>/' --forbidden '<禁区>/'
```

### 按改动范围加跑

- **改了 `core/` 或 `beiming/`**：运行 `node beiming/kernel/guard.mjs` 与相关单测（`npm test` 或 `node tools/run-tests.mjs --only <域>`）。
- **改了 `engine/` 渲染层、`lab/`、`assets/`、`fonts/` 或路线模版**：运行 `npm run golden -- compare --set beiming-core,lab,templates,fixtures --strict` 与 `npm run ci:smoke`；改了状态相关镜头时加跑 `npm run determinism -- films/<名字> --seams --workers 4`。
- **改了 Python 依赖**：只改 `requirements.in` 范围后跑 `node tools/env/lock.mjs`，一并提交 `.in` 与 `requirements.lock`（保持 `requirements.txt` 只有 `-r requirements.in`）。
- **改了着色器或 GPU 后端**：按 [docs/dev-pre-push-and-gpu-smoke.md](docs/dev-pre-push-and-gpu-smoke.md) 在目标真卡主机用 `flock` 串行跑 30 秒二进制冒烟。

被 `.githooks/pre-commit` 或任一检查拒绝时，照拒绝提示修改做法，**不要使用 `--no-verify` 跳过钩子**。

---

## 5. 提交与合并请求（PR）规矩

1. **按文件名暂存**：只用 `git add <文件路径...>` 显式暂存自己改动的文件，不使用 `git add -A` 或 `git add .`。
2. **提交身份与清洁卫生**：
   - 提交邮箱请使用 GitHub noreply 地址（`<数字 ID>+<用户名>@users.noreply.github.com`），不使用个人邮箱（见 [D02](docs/DECISIONS.md#D02) 与 [SECURITY.md](SECURITY.md)）。
   - 凭据、令牌、`.env`、本机绝对路径、内网地址、个人邮箱均不得入库。
   - 不改写已公开的 git 历史；需要删除误提交内容只在新提交里移除。
3. **写更新日志片段**：合入 `main` 的改动**不要直接改根目录 `CHANGELOG.md`**，而是在 `changelog.d/` 下新建 `<名字>.<分类>.md` 片段（分类为 `added` / `changed` / `deprecated` / `removed` / `fixed` / `security`，格式见 [changelog.d/README.md](changelog.d/README.md)）。
4. **填写 PR 模板**：创建 PR 时按 [.github/pull_request_template.md](.github/pull_request_template.md) 写清关联 issue（`Closes #编号` 或 `Refs #编号`）、改了什么、实际跑过的命令与关键结果（没在 Windows 或特定显卡上实测的不要写成已验证），并确认已附带 `changelog.d/` 片段。
5. **触发独立审阅**：推送并开 PR 后，按 [docs/dev-pre-push-and-gpu-smoke.md](docs/dev-pre-push-and-gpu-smoke.md) 在第一条评论发 `@codex review`，由独立审阅方基于硬证据复核。
6. **行为准则与安全报告**：参与交流与协作请遵守 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)；发现安全漏洞或敏感泄露请勿公开发帖，按 [SECURITY.md](SECURITY.md) 提报。
