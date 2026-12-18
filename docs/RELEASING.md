# 发一版北冥 npm 包

读者｜第一次给北冥发版的维护者。发版是公开动作：发到 npm 的版本号永远不能复用，打出去的标签和 Release 别人立刻看得到。

## 1. 这一版的包里有什么

包名 `beiming-engine-server`，装好后命令叫 `beiming`。（`beiming-engine` 是主仓发的内容包，装好后用 `beiming content` 找和取。）第一版的范围是「给 agent 的这扇门」：

| 装包后能用 | 做什么 |
|---|---|
| `beiming doctor` | 体检本机缺什么。装包状态下，几项只在仓库检出里才有的检查（锁文件、仓内 Python、仓内字体等）标成「不检查」，不算不合格 |
| `beiming capabilities` | 能做什么、不能做什么，和 MCP 的 capabilities 工具同一份（含内置 beiming-for3D 建模状态与已验证的预编译原生运行时状态） |
| `beiming for3d` | 随主包内置分发的无头三维建模 CLI 与 MCP（`beiming for3d eval` / `spec` / `mcp`），基于内置 MIT WASM，零 Rust 工具链与显卡依赖 |
| `beiming install r3d` | 从 GitHub Releases、镜像（`BEIMING_R3D_MIRROR` / `--mirror`）或本地归档（`--from`）拉取、核验四项 SHA-256 并原子安装 B 路线预编译原生运行时（`beiming-r3d`）到默认缓存；主包 `postinstall` 也会自动尝试静默安装（失败不阻断装包） |
| `beiming mcp connect` | 给 agent 工具起的连接，八个工具，能试渲、能出片；数据默认在家目录的 `.beiming`，`--data-dir` 或 `BEIMING_HOME` 可换 |
| `beiming mcp setup` | 一次性把主引擎 `beiming`（`beiming mcp connect`）与内置建模 `beiming-for3d`（`beiming for3d mcp`）登记到 Claude Code、Codex、Cursor、Gemini CLI |
| `beiming content find` / `get` | 到主仓的内容包 `beiming-engine` 里找和取风格、卡、手册、路线模版；内容包是引擎包的依赖，一起装上 |
| `beiming plugin add` / `list` / `remove` | 登记别人写的渲染后端插件，写法见仓库的 `docs/PLUGINS.md` |

其余命令（`new`、`film`、`audio` 等）在装包状态下直接拒绝，退出码 3，提示去仓库检出里用。原因：四条路线的作品工程现在只能在仓库检出里做——作品模版用相对路径引用引擎（比如 `routes/a-webgl/template/main.js` 里的 `../../engine/…`），新建作品写进仓库根的 `films/`，流水线、质检、守卫都按这个结构走。装包状态下照做，作品会落进包的安装目录，升级或重装时被整个删掉。让四条路线在仓库外工作是另一项改造。

哪条命令装包后能用，由 `tools/cli.mjs` 子命令表里每一项的 `where` 决定（`anywhere` 或 `checkout`）。包里带哪些文件由 `node tools/pack-files.mjs` 从 `anywhere` 的命令出发算出来写进 `package.json` 的 `files`；按路径读、静态分析看不到的文件写在 `tools/pack-files.extra.json`，每条带理由。改了标记或入口多 import 了文件，重跑这条命令再提交；推送前检查里的 `node tools/pack-files.mjs --check` 会拦住忘了重跑的情况。

## 2. 第一次发版前要准备的

只需要做一次：

1. **npm 上的包名**：确认 `beiming-engine-server` 在 npm 上没被别人占（`npm view beiming-engine-server` 返回 404 才行）。被占了要先改 `package.json` 的 `name`，同时改本页和插件清单里的写法。`package.json` 的 `repository` 写的是 `zz8011/beiming-engine`：发包时附的来源证明要求它和跑流水线的仓库一致，换仓库发要一起改。
2. **npm 令牌**：用有发布权的 npm 账号建一个「Automation」类型的令牌（打开了两步验证也能在流水线里用），存进 GitHub 仓库的 Settings → Secrets and variables → Actions，名字叫 `NPM_TOKEN`。令牌只放在这里，不写进任何文件，不发到聊天里。
3. **流水线权限**：Settings → Actions → General → Workflow permissions 允许读写（发版 job 要往 main 推发版提交、打标签、建 Release）。如果 main 开了分支保护，要允许 GitHub Actions 推送，否则「推发版提交到 main」这一步会被拒。
4. **问题区开关**：Settings → General → Features 里把 Issues 打开，装了包的人遇到问题才有地方报。
5. **版本号**：`v1.0`（更新日志里记作 `1.0.0`）已经发过，npm 上的第一版和内容包 `beiming-engine` 一样从 `2.0.0` 起步。仓库里的版本号已经改成 `2.0.0`，插件清单和技能里的版本也同步过了，第一次发版选 `current`，流水线不再改版本号、不产生提交。以后要自己定版本号时照这个做法：改 `package.json`、跑 `node tools/sync-agent-versions.mjs --write`、合进 main，再选 `current`。
6. **更新说明**：GitHub 的 Release 正文最多 125000 个字符，流水线在生成更新说明后会核对长度，超了，真发版就在推送和发包之前停下；演练只给出警告，后面的打包和冒烟照常跑。`2.0.0` 的更新说明已经归并成给使用者看的一版，写在 `CHANGELOG.md` 的 `## [2.0.0]` 下面，标题里的日期是写下它的那天；真正发版那天不是这一天的，发版前把日期改成当天再合进 main。发 `2.0.0` 之前 `changelog.d/` 里要是又进了新片段，先把它们手工并进 `## [2.0.0]` 这一段并删掉片段：选 `current` 时流水线只会把新片段收进 [Unreleased]，包里带着这些改动、这一版的说明里却没有。以后改更新日志时留着「Blender 卡库新增 M3 T14」开头的那一条，`beiming/cards/t14-cards.test.mjs` 要在更新日志里找到它。

## 3. 发一版要点哪几下

1. 打开仓库的 Actions → 左边选 **release** → 右边 **Run workflow**。
2. 分支选 **main**（选别的分支在第一个检查就失败，不会跑后面的）。
3. **升哪一档**：
   - `prerelease`：预发布号加一，例如 `1.0.0` → `1.0.1-alpha.0`，`1.0.1-alpha.0` → `1.0.1-alpha.1`；
   - `patch` / `minor` / `major`：补丁、次版本、主版本，例如从 `1.0.1-alpha.1` 选 `patch` 得到 `1.0.1`；
   - `current`：不升，直接发 `package.json` 里现在的版本（第一次发 `2.0.0` 用这个；上一次跑到一半失败、版本号已经升过时也用这个）。
4. **只演练**：默认勾着。先演练一次，看运行摘要里的版本号、更新说明、文件清单、体积和 `SHA256SUMS` 都对，再取消勾选正式跑一次。
5. **强制重编原生运行时（`rebuild_r3d`）**：默认关闭。`guard` 会按 `packages/r3d` 源码树与 `engine/native/runtime-release.json` 自动判定：源码树变化或三平台校验和未就绪时自动触发 `build-r3d`，已就绪且源码未变时直接复用上一版 Release 的预编译包；需要强行重编（例如升级工具链）时再勾上。
6. 点 **Run workflow**。

每一步会发生什么：

| 步骤 | 演练 | 正式 |
|---|---|---|
| guard：校验分支为 `main`，判定 `need_r3d_build` 与 macOS 运行器路由（`ENABLE_ISOLATED_MACOS_CI_RUNNER`） | 跑 | 跑 |
| ci：复用 `ci.yml` 在 main 当前提交上跑整套 CI | 跑 | 跑 |
| build-for3d-wasm：在托管 `ubuntu-24.04` 上编译并烟测 `packages/for3d/wasm/beiming-for3d.wasm` | 跑 | 跑 |
| build-r3d：仅在 `need_r3d_build == 'true'` 时并行构建三平台（`darwin-arm64` / `linux-x64` / `win32-x64`）`--profile dist` 预编译归档（`.tar.zst` / `.tar.gz` / `.zip`）与元数据 | 按判定跑 | 按判定跑 |
| 汇总发版清单与升版本号：合入新编 beiming-for3D WASM，生成/校验 `engine/native/runtime-release.json` 与 `SHA256SUMS`，改 `package.json`、同步插件清单与技能里的版本、`changelog.d/` 的片段并进更新日志、把 [Unreleased] 挪到新版本标题下，在运行器上提交「发布 vX」。选 `current` 且更新日志里已有这一版、没有新片段时，不重复切段、不重复提交 | 跑（只在运行器上） | 跑 |
| 版本相关检查：仓库规范、架构守卫、更新日志结构、版本一致、发行包清单 | 跑 | 跑 |
| 生成这一版的更新说明，写进运行摘要 | 跑 | 跑 |
| 打包，把文件清单和体积写进运行摘要 | 跑 | 跑 |
| 打包冒烟：装进空目录，体检、能力清单、双条目 `mcp setup`、`for3d --version`、`install r3d --dry-run`、确认装包状态下拒绝 `new`、经 `beiming mcp connect` 真出一段 12 帧小片并用 ffprobe 读回 | 跑 | 跑 |
| 推发版提交到 main | 不跑 | 跑 |
| 打 `vX` 标签并推送，先建 Draft Release 上传三平台原生运行时归档、`beiming-for3d-vX.wasm` 与 `SHA256SUMS`，再 `gh release edit --draft=false` 转正式公开（预发布版标成 Pre-release） | 不跑 | 跑 |
| 临时去掉 `private`，`npm publish --provenance`（此时 GitHub Release 资产已公开就绪，杜绝 `postinstall` 404 竞态）；预发布版本用 npm 标签 `next`，正式版用 `latest` | 不跑 | 跑 |

仓库里的 `package.json` 一直保留 `"private": true`，防止有人在自己电脑上误发；只有流水线在发包前临时去掉，去掉的改动不提交。

打包冒烟要显卡（WebGPU）和 ffmpeg。运行器上缺的时候，出片几步会标成「跳过」，跳过不算通过，流水线到这里就失败、不发布。流水线在托管 `ubuntu-24.04` 上安装软件 Vulkan（`mesa-vulkan-drivers`）给 WebGPU 使用；若某次镜像更新导致软件 Vulkan 不可用，需核查驱动或切换到带显卡的运行器。

本机可以先跑同一套打包冒烟（会从 npm 源下载包声明的依赖）：

```sh
node tools/pack-files.mjs --check
node tools/smoke-packed-packages.mjs --install
```

## 4. 出错了怎么收场

先看是哪一步失败，失败之前的步骤都已经生效，之后的都没发生。

- **演练失败**：什么都没对外发，按日志修好、合进 main 再演练。
- **推发版提交之后、发包之前失败**：main 上多了一个「发布 vX」提交，但 npm 和标签都没动。修好问题后选 `current` 再跑一次即可（版本号已经升过了，不要再升一档；流水线看到更新日志里已有这一版、也没有新改动，就不再切段、不再提交，直接接着发包）。缺令牌不会走到这一步：推送之前会先确认 `NPM_TOKEN` 在。
- **发包之后、打标签之前失败**：npm 上已经有这个版本，再跑同一个版本 npm 会拒。在本机打标签并建 Release 补上：`git tag vX && git push origin vX`，再在 Releases 页按标签建 Release，正文用 `node tests/ci/changelog.mjs notes vX --package package.json` 的输出（仓库里有 `docs/rights/RELEASE-FOOTER.md` 时再加 `--footer docs/rights/RELEASE-FOOTER.md`，现在没有这个文件）；预发布版本（版本号里带 `-`）要勾上「Set as a pre-release」。
- **发错了包**（内容不对、带了不该带的文件）：
  - 发布后 72 小时内且没人依赖时，可以 `npm unpublish beiming-engine-server@X`；被撤的版本号永远不能再用，下一版要换号。
  - 超过 72 小时或已有人在用：`npm deprecate beiming-engine-server@X "这个版本有问题，请用 Y"`，再发一个修好的新版本。
  - 预发布版发到了 `latest`：`npm dist-tag add beiming-engine-server@<上一个正式版> latest` 把 `latest` 指回去。
  - 以上 npm 命令要用有发布权的账号在本机登录后执行，由维护者本人做。
- **标签打错了**：`git push origin :refs/tags/vX` 删远端标签，`git tag -d vX` 删本地标签；对应的 Release 在网页上删掉。npm 上已经发出的版本不受影响，按上一条处理。
- **令牌泄露了**：立刻在 npm 网站上吊销，建新的令牌替换仓库密钥 `NPM_TOKEN`。
