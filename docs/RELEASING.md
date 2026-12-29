# 发一版北冥 npm 包

读者｜第一次给北冥发版的维护者。发版是公开动作：发到 npm 的版本号永远不能复用，打出去的标签和 Release 别人立刻看得到。

本仓库采用 **两段式 PR 发版（two-stage PR release）+ GitHub Environment（`production-release`）人工审批** 机制：`main` 保持 Classic Branch Protection 必走 PR，任何流水线路径绝不向 `main` 直推提交；演练与提 Release PR 路径不绑定审批环境，随时可跑；只有正式发布作业挂载 `environment: production-release`，必须由仓库所有者点击审批后才可读取 `NPM_TOKEN` 并对外发布。

## 1. 这一版的包里有什么

包名 `beiming-engine-server`，装好后命令叫 `beiming`。（`beiming-engine` 是主仓发的内容包，装好后用 `beiming content` 找和取。）装好就能做片，也能把北冥接到 agent 上：

| 装包后能用 | 做什么 |
|---|---|
| `beiming setup` | 把放片子的文件夹变成做片目录，之后在里面用 `beiming new`、`beiming film`、`beiming qa` 等全部做片命令；装了新版引擎文件自动跟着换，`films/` 不动 |
| `beiming doctor` | 体检本机缺什么。还没建做片目录时，要等 `beiming setup` 之后才有的几项（浏览器、Python 环境等）标成「不检查」，不算不合格 |
| `beiming capabilities` | 能做什么、不能做什么，和 MCP 的 capabilities 工具同一份（含内置 beiming-for3D 建模状态与已验证的预编译原生运行时状态） |
| `beiming for3d` | 随主包内置分发的无头三维建模 CLI 与 MCP（`beiming for3d eval` / `spec` / `mcp`），基于内置 MIT WASM，零 Rust 工具链与显卡依赖 |
| `beiming install r3d` | 从 GitHub Releases、镜像（`BEIMING_R3D_MIRROR` / `--mirror`）或本地归档（`--from`）拉取、核验四项 SHA-256 并原子安装 B 路线预编译原生运行时（`beiming-r3d`）到默认缓存；主包 `postinstall` 和 `beiming setup` 也会自动尝试安装（失败不阻断；npm 12 起默认不跑 `postinstall`） |
| `beiming mcp connect` | 给 agent 工具起的连接，八个工具，能试渲、能出片；数据默认在家目录的 `.beiming`，`--data-dir` 或 `BEIMING_HOME` 可换 |
| `beiming mcp setup` | 一次性把主引擎 `beiming`（`beiming mcp connect`）与内置建模 `beiming-for3d`（`beiming for3d mcp`）登记到 Claude Code、Codex、Cursor、Gemini CLI |
| `beiming content find` / `get` | 到主仓的内容包 `beiming-engine` 里找和取风格、卡、手册、路线模版；内容包是引擎包的依赖，一起装上 |
| `beiming plugin add` / `list` / `remove` | 登记别人写的渲染后端插件，写法见仓库的 `docs/PLUGINS.md` |

上面这些在哪里都能用。做片的命令（`new`、`film`、`qa`、`paint`、`offscreen`、`fonts`、`plates`、`b` 等）在**做片目录**里用：使用者进到想放片子的文件夹，运行一次 `beiming setup`，引擎文件从安装包放进来，`films/` 里的作品归使用者。作品模版用相对路径引用引擎（比如 `routes/a-webgl/template/main.js` 里的 `../../engine/…`），所以引擎文件要和 `films/` 放在同一个文件夹里；放在安装目录之外，升级、重装、卸载都碰不到作品。装了新版后，第一次在做片目录里敲 `beiming` 会自动换上新的引擎文件，使用者改过的那几份另存到 `engine-backup/`。

维护引擎用的几条（`check`、`smoke`、`b build-runtime`、`audio build`、`c styles|setup|runtime`）不随包发，敲了退出码 3，有别的办法时一并说明。

哪条命令在哪里能用，由 `tools/cli.mjs` 子命令表里每一项的 `where` 决定（`anywhere`、`films` 或 `checkout`）。包里带哪些文件由 `node tools/pack-files.mjs` 从前两类命令出发算出来写进 `package.json` 的 `files`；按路径读、静态分析看不到的文件写在 `tools/pack-files.extra.json`，每条带理由。改了标记或入口多 import 了文件，重跑这条命令再提交；推送前检查里的 `node tools/pack-files.mjs --check` 会拦住忘了重跑的情况。

更新说明是给装包的人看的：里面写到的 `beiming` 命令，装好用不了又没写明「只在引擎仓库里能用」，`node tools/repo-check.mjs --only core.doc-commands` 会报错。

## 2. 第一次发版前要准备的

只需要由仓库所有者本人操作一次（以下仓库设置均由维护者手操，流水线与代理绝不触碰）：

1. **npm 上的包名**：确认 `beiming-engine-server` 在 npm 上没被别人占（`npm view beiming-engine-server` 返回 404 才行）。被占了要先改 `package.json` 的 `name`，同时改本页和插件清单里的写法。`package.json` 的 `repository` 写的是 `zz8011/beiming-engine`：发包时附的来源证明（`--provenance`）要求它和跑流水线的仓库一致，换仓库发要一起改。
2. **创建 `production-release` 环境与审批门禁**：
   - 进入 GitHub 仓库的 **Settings → Environments → New environment**，名称严格填 `production-release`。
   - 勾选 **Required reviewers**，仅添加仓库所有者本人作为审批人（确保任何正式发版必须由所有者在 GitHub UI 中亲自点「Approve and deploy」放行）。
   - 建议在 Deployment branches and tags 中限定只允许 `main` 分支部署。
3. **将 `NPM_TOKEN` 放在 `production-release` Environment Secrets（不要放在仓库级 Secrets）**：
   - 用有发布权的 npm 账号建一个「Automation」类型的令牌（开启两步验证也能在流水线里用）。
   - 存进 **Settings → Environments → `production-release` → Environment secrets**，名称叫 `NPM_TOKEN`；并删除旧的仓库级（Repository secrets）`NPM_TOKEN`。
   - 这样一来：只有挂载 `environment: production-release` 且经维护者审批放行的 `publish-release` 作业才能读取 `NPM_TOKEN`；未挂环境的 `guard`、`prepare-pr`、`release-dry-run` 等作业无法也不应访问该密钥。令牌只存放在环境密钥里，绝不写进任何文件或聊天记录。
4. **保持 `main` 分支保护（无需任何绕过权）与 Actions 权限**：
   - `main` 的 Classic Branch Protection 保持必走 PR、必过必需检查，**不需要**为 GitHub Actions 开任何直推绕过权：两段式发版的任何路径都不再执行 `git push origin HEAD:main`。
   - 在 **Settings → Actions → General → Workflow permissions** 中，勾选允许 GitHub Actions 创建和批准 Pull Request（`Allow GitHub Actions to create and approve pull requests`），供阶段 A（`mode=prepare-pr`）自动创建/更新 Release PR；流水线内部遵循最小权限原则，顶层只读 `contents: read`，仅 `prepare-pr`（推 `release/v*` 与建 PR）和 `publish-release`（打 `v*` 标签、建 Release 与 OIDC provenance）按需声明写权限。
5. **问题区开关**：Settings → General → Features 里把 Issues 打开，装了包的人遇到问题才有地方报。
6. **更新说明长度与保留条目**：
   - GitHub 的 Release 正文上限是 125000 个字符；流水线以 120000 字符作为安全阈值（严格 `<= 125000`）。`publish` 模式会在首个作业 `guard` 阶段 10 秒内即做 Fail-Fast 核验，超长立刻红灯，避免白跑近一小时的 CI 与原生构建；`prepare-pr` 也会在提 PR 前拦截超长说明；`dry-run` 仅发告警，不挡后续打包与冒烟。
   - 以后整理更新日志时保留「Blender 卡库新增 M3 T14」开头的那一条，`beiming/cards/t14-cards.test.mjs` 要在更新日志里找到它。
7. **`r3d` 原生运行时预编译归档状态**：
   - 原历史预编译标签 `r3d-v0.1.0` 已不在仓库中（需重新发布；是否单独补发及发布时机由仓库所有者决定）。
   - 当前在 `mode=publish`（及 `mode=dry-run`）时，`guard` 会按 `packages/r3d` 源码树与 `engine/native/runtime-release.json` 自动判定 `need_r3d_build`：若清单未就绪、源码变更或手动勾选 `rebuild_r3d`，流水线会自动触发 `build-r3d` 编出三平台归档（`darwin-arm64` / `linux-x64` / `win32-x64`），并在 `publish-release` 运行器本地执行 `package-native-release.mjs assemble` 生成 `runtime-release.json`（直接打进本次 npm 发行包，**绝不回推 `main`**），同时将三平台归档、`beiming-for3d-v<版本>.wasm` 与 `SHA256SUMS` 一起上传到 `v<版本>` GitHub Release。

## 3. 标准发版步骤（演练 → 阶段 A 提 PR → 阶段 B 审批发布）

发版入口统一在仓库的 **Actions → release → Run workflow**，分支必须选 **main**（选其他分支会在 `guard` 第一步以退出码 2 直接失败）。

### 步骤 0：演练（`mode=dry-run`，默认，无需审批）

1. 分支选 **main**，`mode` 保持默认 **`dry-run`**，`bump` 选拟发档位（`prerelease` / `patch` / `minor` / `major`，若要演练 `main` 上已升好的版本则选 `current`），`rebuild_r3d` 默认 `false`（按源码树与清单自动判定）。
2. 点 **Run workflow**。
3. 演练路径 **不挂 `production-release` 环境**，不触发人工审批，也不触碰 `NPM_TOKEN`：
   - 跑 `guard` → 并行跑整套 `ci`、`build-for3d-wasm` 与按需 `build-r3d` → `release-dry-run`（本地模拟升版/组装/校验/打包/安装冒烟并输出文件清单、体积与 `SHA256SUMS`）。
   - 零远端写入：不推分支、不打标签、不建 Release、不发 npm。

### 步骤 1：阶段 A — 提 Release PR（`mode=prepare-pr`，无需审批，快速出 PR）

确认演练无误后，准备目标版本的元数据与更新日志切段：

1. 分支选 **main**，`mode` 选 **`prepare-pr`**，`bump` 选目标档位（如 `prerelease` / `patch` / `minor` / `major`；若已在 `main` 手工改过 `package.json` 版本号只需归并切段，选 `current`）。
2. 点 **Run workflow**。
3. `prepare-pr` **不挂 `production-release` 环境**，也不触发耗时约 56 分钟的 `ci` / `build-r3d`，通常 1–2 分钟内完成：
   - `guard` 先快速校验分支为 `main`、目标标签 `v<next>` 本地与远端均不存在、`CHANGELOG.md` 与 `changelog.d/` 结构合法，并提示远端是否已有同名 `release/v<next>` 分支。
   - `prepare-pr` 执行升版、`node tools/sync-agent-versions.mjs --write`、`node tests/ci/changelog.mjs collect` + `cut`、`node tools/pack-files.mjs`，并跑完版本一致性检查与更新说明长度检查。
   - 提交推送到独立分支 **`release/v<版本>`**（绝不推 `main`），自动创建或更新指向 `main` 的 **Release PR**，PR 正文附版本信息、「Mac 实测」待填处、更新说明摘要与阶段 B 指引。
4. 在维护者的 Mac（Apple 芯片）上测这一版。流水线只测 Linux 和 Windows（GitHub 的 macOS 机器常排不上队，会把发版卡住），所以这一步没有机器把关，没测过不要合入：

   ```sh
   git fetch origin release/v<版本>
   git checkout --detach FETCH_HEAD
   npm ci
   node tools/smoke-packed-packages.mjs --install
   ```

   最后一条把包装进空目录，照使用者的步骤从 `beiming setup` 做到出正式版，再经 `beiming mcp connect` 出一段片。退出码 0 才算过；有步骤被跳过时退出 3，不算过。把测的提交号、macOS 版本和退出码写进 PR 正文的「Mac 实测」；分支后来又有新提交，要重测。
5. 审阅该 Release PR 的版本号、插件清单与 `CHANGELOG.md` 切段，确认 CI 全绿后合入 `main`。
   - 提示：GitHub 出于防递归限制，由默认 `GITHUB_TOKEN` 创建的 PR 可能不会自动触发 `pull_request` 工作流；若未自动触发 CI，关闭再重新打开该 PR 即可触发完整检查。

### 步骤 2：阶段 B — 正式发布（`mode=publish`，经 `production-release` 审批放行）

Release PR 合入 `main` 后，执行正式发布。发布的是 `main` 当时的最新提交，先核对它就是在 Mac 上测过的内容：`git fetch origin main` 后运行 `git diff --stat <实测的提交号> origin/main`，没有输出才能往下走；有差别（别的改动先后合进了 `main`），就 `git checkout --detach origin/main`，把步骤 1 第 4 条的后两条命令重跑一遍。

1. 分支选 **main**，`mode` 选 **`publish`**（`bump` 在此模式下不生效，流水线严格发布 `main` 当前已合入版本，绝不改写版本或向 `main` 推送提交）；`rebuild_r3d` 默认 `false`（按需自动构建三平台原生运行时，如需强行重编可勾选 `true`）。
2. 点 **Run workflow**。
3. **`guard` 前置 10 秒 Fail-Fast 门禁**（在启动耗时 ~56 分钟的构建与 CI 之前执行，且不读取 `NPM_TOKEN`）：
   - 确认分支为 `refs/heads/main`，记录当前不可变提交 SHA（后续全部作业锁定同一 `github.sha`，避免等待审批期间 `main` 新提交引发漂移）。
   - 确认 `main` 上 `package.json` 版本对应的本地与远端标签 `refs/tags/v<版本>` 尚不存在。
   - 确认 `CHANGELOG.md` 已含 `## [<版本>]` 切段且 `changelog.d/` 无未并入散落片段（否则当场红灯，提示先跑 `mode=prepare-pr`）。
   - 运行 5 项轻检查（`repo-check`、`guard`、`changelog check`、`sync-agent-versions --check`、`pack-files --check`）。
   - 生成 `notes.md` 并确认字符数 `<= 120000`（严守 GitHub 125000 上限）。
   - 确认工作区零未提交 diff，保证发布阶段无需也不回写 `main`。
4. 并行执行整套 `ci`、`build-for3d-wasm` 与按需 `build-r3d`（全部锁定同一 `github.sha`）。
5. 进入 **`publish-release`** 作业：因该作业绑定 `environment: production-release`，流水线自动暂停等待审批；由仓库所有者在 GitHub Actions 页面点击 **Review deployments → Approve and deploy** 放行。
6. 审批通过后，`publish-release` 按以下不可逆顺序执行：
   - **第一步**先校验 `production-release` 环境密钥 `NPM_TOKEN` 非空（为空则立即以退出码 3 失败，不打标签、不建 Release、不发包）。
   - 核验 `HEAD` 在 `origin/main` 历史内、版本号与 `guard` 一致、标签 `v<版本>` 仍未占用；在 runner 本地组装 `runtime-release.json`、`out/release/assets/*` 与 `SHA256SUMS`（仅用于打进 npm 包与上传 Release，绝不推回 `main`）。
   - 跑版本一致性检查、更新说明生成与长度核验、`npm pack` 及 `tools/smoke-packed-packages.mjs --install`：把包装进空目录，照使用者的步骤从 `beiming setup` 开始，照看片流程做到出正式版、再出一版、汇总，再经 `beiming mcp connect` 出一段片（出片被跳过退出 3 视为失败、不发布）。同一套步骤在每个改到随包文件的合并请求上也会跑（`env-smoke`，Linux 和 Windows，没有显卡，不含经 mcp 出片）。
   - 对当前 `HEAD` 打 `v<版本>` 标签并仅推送标签 `git push origin "v$VERSION"` → 创建 Draft Release 上传全部预编译资产（含 `beiming-for3d-v<版本>.wasm`、三平台 `r3d` 归档与 `SHA256SUMS`）→ 校验后 `gh release edit --draft=false` 转正式公开（预发布版自动标记 `--prerelease`）。
   - 临时去掉运行器本地 `package.json` 的 `private: true`，执行 `npm publish --provenance --access public --tag <next|latest> --ignore-scripts`（此时 GitHub Release 资产已公开就绪，杜绝 `postinstall` 404 竞态），完成后还原 `package.json`。

### 各作业在三种模式下的执行矩阵

| 作业 | `environment` | 写权限 | `dry-run` | `prepare-pr` | `publish` |
|---|---|---|---|---|---|
| `guard`（分支校验、r3d 判定、无密钥 Fail-Fast） | 无 | 只读 | 跑 | 跑 | 跑 |
| `prepare-pr`（升版、切日志、推 `release/v*`、建 PR） | 无 | `contents: write`, `pull-requests: write` | 不跑 | 跑 | 不跑 |
| `ci`（复用 `ci.yml` 整套检查） | 无 | `contents: read`, `actions: read` | 跑 | 不跑 | 跑 |
| `build-for3d-wasm`（构建并烟测 WASM） | 无 | 只读 | 跑 | 不跑 | 跑 |
| `build-r3d`（按判定编三平台原生运行时） | 无 | 只读 | 按判定跑 | 不跑 | 按判定跑 |
| `release-dry-run`（本地模拟组装、打包、出片冒烟） | 无 | 只读 | 跑 | 不跑 | 不跑 |
| `publish-release`（令牌校验、组装、冒烟、打标、Release、npm） | **`production-release`** | `contents: write`, `id-token: write` | 不跑 | 不跑 | 跑（需审批） |

仓库里的 `package.json` 一直保留 `"private": true`，防止有人在本机误发；只有 `publish-release` 在发包前临时去掉，且绝不提交回仓库。

打包冒烟要显卡（WebGPU）和 ffmpeg。运行器上缺的时候，出片几步会标成「跳过」，跳过不算通过，流水线到这里就失败、不发布。流水线在托管 `ubuntu-24.04` 上安装软件 Vulkan（`mesa-vulkan-drivers`）给 WebGPU 使用；若某次镜像更新导致软件 Vulkan 不可用，需核查驱动或切换到带显卡的运行器。

本机可以先跑同一套打包冒烟（会从 npm 源下载包声明的依赖）：

```sh
node tools/pack-files.mjs --check
node tools/smoke-packed-packages.mjs --install
```

## 4. 出错了怎么收场

先看是哪一个阶段、哪一步失败：失败之前的远端操作已经生效，之后的均未发生。由于两段式发版绝不直推 `main`，不再存在「推发版提交到 `main` 后卡在半路」的状态。

- **演练（`dry-run`）失败**：零远端写入，按日志修好、走 PR 合入 `main` 后重新演练即可。
- **阶段 A（`prepare-pr`）失败或需要修改 Release PR**：
  - 未建出 PR 或校验不通过：按日志修好问题（例如精简超长更新说明、修复损坏的 `changelog.d/` 片段）合入 `main` 后，重新运行 `mode=prepare-pr`（同一版本的 `release/v<版本>` 分支会自动 `--force-with-lease` 更新并同步已有 PR）。
  - 想放弃本次准备：直接关闭对应 Release PR 并删除远端 `release/v<版本>` 分支即可，对 `main` 零影响。
- **阶段 B（`publish`）在 `guard` 前置门禁失败**：
  - 10 秒内快速止损，未跑 56 分钟构建、未动任何远端状态。
  - 若报「更新日志未切段」或「还有未并入的更新日志片段」：先运行 `mode=prepare-pr` 提 Release PR 并合入 `main`，再重新触发 `mode=publish`。
  - 若报「标签 `vX` 已存在」：确认是否已发过该版本；要发下一版请通过 `mode=prepare-pr` 升新版本。
  - 若报「这一版已经上架」：npm 上已经有这一版，不用再发。同一版被启动两次时，排在后面的那次会停在这里。
- **`build-r3d` 报「打好的渲染程序打不开」**：那个平台编出来的程序启动不了，多半是缺动态库或签名坏了。看这一步报的原话，修好再发。
- **阶段 B 在 `production-release` 审批被拒或 `NPM_TOKEN` 校验失败（退出码 3）**：
  - 此时尚未打标签、未建 Release、未发 npm。检查 **Settings → Environments → `production-release` → Environment secrets** 是否正确配置了 `NPM_TOKEN`，补好后重新运行 `mode=publish` 并审批。
- **阶段 B 在打包或出片冒烟失败**：
  - 此时尚未打标签、未建 Release、未发 npm。按日志修好并合入 `main` 后重跑 `mode=publish`。
- **阶段 B 在打标签 / 建 Release 成功之后、`npm publish` 之前或过程中失败**：
  - 此时 GitHub 上可能已有 `vX` 标签或 Draft/正式 Release，但 npm 上还没有 `X` 版本。
  - 若 Release 仍为 Draft 或想由流水线整套重跑：先在 GitHub Releases 页删掉该 Release，并删掉远端标签 `git push origin :refs/tags/vX`，修好 npm 令牌或故障原因后再从 `main` 重跑 `mode=publish`。
  - 若资产已公开且只需补发 npm：确认资产与 `runtime-release.json` 校验和一致后，由有发布权的维护者按排障结果处理（或删标签重跑以保留 `--provenance` 完整来源证明）。
- **发错了包**（内容不对、带了不该带的文件）：
  - 发布后 72 小时内且没人依赖时，可以 `npm unpublish beiming-engine-server@X`；被撤的版本号永远不能再用，下一版要走 `mode=prepare-pr` 升新号。
  - 超过 72 小时或已有人在用：`npm deprecate beiming-engine-server@X "这个版本有问题，请用 Y"`，再发一个修好的新版本。
  - 预发布版发到了 `latest`：`npm dist-tag add beiming-engine-server@<上一个正式版> latest` 把 `latest` 指回去。
  - 以上 npm 命令要用有发布权的账号在本机登录后执行，由维护者本人做。
- **标签打错了**：`git push origin :refs/tags/vX` 删远端标签，`git tag -d vX` 删本地标签；对应的 Release 在网页上删掉。npm 上已经发出的版本不受影响，按上一条处理。
- **令牌泄露了**：立刻在 npm 网站上吊销，建新的「Automation」令牌替换 `production-release` 环境密钥 `NPM_TOKEN`（同时确认仓库级 Secrets 中无残留旧令牌）。
