# 测试、检查、CI 与发布

读者｜改了仓库、要确认「没改坏」的人和 agent；维护 CI 与发布的人

这里是仓库的质量入口：一条命令跑全部测试，一条命令跑全部检查，CI 在每个 PR 上跑同样的命令，打标签时自动出草稿 Release。命令都直接用 `node <路径>` 写，npm 脚本只是别名。

| 想做的事 | 命令 | 说明 |
|---|---|---|
| 跑全部测试 | `node tools/run-tests.mjs`（`npm test`） | 退出码 0 通过；1 有失败；3 环境缺依赖；124 超时 |
| 跑全部检查 | `node tools/check-all.mjs`（`npm run check`） | 规范、测试、风格索引、案例库、导演规范、语法、更新日志、阈值与回归集（`floorgate`） |
| 只看 lint 告警 | `node tools/check-all.mjs --only lint`（`npm run lint`） | 只报告，不影响退出码 |
| 无显卡冒烟出片 | `node tests/ci/smoke-render.mjs` | 四条路线的模版与《北冥》都真出一遍（无外部运行时或无 GPU 时 b-render / d-render 自动跳过） |
| 路径与编码检查 | `node tests/ci/windows-paths.mjs` | 目录联接、中文与空格路径、GBK 管道 |
| 校验更新日志 | `node tests/ci/changelog.mjs check` | Keep a Changelog 结构 |

所有命令都支持 `--help`（只打印用法，不做别的事）和 `--json`（stdout 只输出一个对象，见下文「输出约定」）。

## 改完代码要跑什么

1. `node tools/run-tests.mjs`：全部测试。只改了某一块时可以只跑那一域，例如 `--only engine`、`--only audio`。
2. `node tools/check-all.mjs --skip tests`：其余检查（测试已在第 1 步跑过）。
3. 动了渲染、模版或出片链路时，再跑一遍冒烟：`BEIMING_ANGLE=swiftshader node tests/ci/smoke-render.mjs`。

## 测试放在哪里，怎么被发现

`tools/run-tests.mjs` 按文件名发现仓库自己的测试：

- `*.test.mjs`、`*.test.js`、`*.test.cjs` 是 Node 测试（`node:test`）；`test_*.py` 是 Python unittest。
- 范围是 git 跟踪的文件，加上还没提交、也没被忽略的新文件。
- 不进 `cases/`（历史作品与第三方快照，自带的 test.js 跑不起来）、`films/`（用户作品）。任何一级叫 `fixtures`、`__fixtures__`、`node_modules`、`out`、`__pycache__` 或以点开头的目录也不进：故意写坏的夹具放进 `fixtures/`。

测试按「域」分组运行，`--only` 与 `--skip` 用的就是域名：

| 文件位置 | 域 |
|---|---|
| `tests/<域>/…` | `<域>`（新测试优先放这里，一个工作包一个域；仓库根与 `tests/` 顶层文件属 `root`） |
| `engine/audio/…`、`audio/…` | `audio` |
| `engine/<其他层>/…` | `engine` |
| `beiming/api/…` | `beiming-api`（不归入 `beiming`，只传 `--only beiming` 会漏跑） |
| `beiming/bench/…` | `beiming-bench`（不归入 `beiming`，只传 `--only beiming` 会漏跑） |
| `beiming/<其他目录>/…`、`lab/…`、`tools/…` 等其他目录 | 第一级目录名 |

同名的 `tests/<域>/` 与源码目录里的测试合成一个域，例如 `tests/engine/` 与 `engine/form/form.test.mjs` 都属于 `engine`。`beiming/api` 与 `beiming/bench` 独立归属 `beiming-api`、`beiming-bench` 域，要连同 `beiming/` 其余测试一起跑时应传 `--only beiming,beiming-api,beiming-bench`。`eval`（`tests/eval/`）属于按需运行的域（`OPT_IN_DOMAINS`），不传 `--only eval` 时默认跳过（不列入默认 `node tools/run-tests.mjs --list` 表格，在 stderr 提示「默认不跑的域：eval」），显式传 `--only eval` 才列出或执行。旧的 npm 脚本与域的对应：test:routes → `--only ci,production,tools`，test:engine → `--only engine,lab`，test:audio → `--only audio`，test:cases → `--only tools`。旧 `npm test` 里的 routes:check、cases:check 是检查不是测试，现在在 `tools/check-all.mjs` 里。

每个域的 Node 测试由一个 `node --test` 进程运行，Python 测试默认由一个解释器进程运行；加上 `--parallel` 时，Python 组与 Node 组分成两条流水线同时跑，且多文件 Python 组（如 `audio:python`）会自动按文件分片并发执行（默认上限 4 进程，受 `tests/<域>/suite.json` 的 `concurrency` 约束，默认限制子进程 BLAS 单线程，也可通过 `--py-workers <n>` 显式指定或传 `1` 关闭分片）。域与域之间按顺序跑。

对墙钟耗时做上界断言的测试文件要进「串行名单」：Python 在模块顶层写一行 `BEIMING_TEST_SERIAL = '<原因>'`，Node 在文件顶层写一行 `export const BEIMING_TEST_SERIAL = '<原因>';`。它们不和别的测试同时跑：不论加不加 `--parallel`，所有域的并发部分（Python 分片、`node --test` 的多文件并发、两条流水线）全部结束之后，再按域依次单独跑（Python 在一个进程里，Node 用 `--test-concurrency=1`），结果照常计入所在的域，时限按整组另算一份。`run-tests.test.mjs` 的「串行名单守卫」查漏标的文件：Python 认 `assertLess` 一类与带比较号的 `assert`，Node 认 `assert` / `assert.ok` / `assert.equal` 第一个参数里的比较，都按比较方向只认上界（两侧都是同次运行里的计时量的比值不算），注释与字符串里的不算；Python 变量按函数作用域记，Node 变量与对象属性按整个文件记，从别的文件导入的计时量（例如 `tests/ci/helpers.mjs` 的 `runNode` 交回的 `ms`）认不出来，靠评审。比起进串行名单，更好的是改成与机器快慢无关的判法：同一次运行里先量一个对照再断言比例，或者用事件、握手确认后台动作已经结束再断言。

- **Python 模块名**：所在目录有 `__init__.py` 时，按相对仓库根的点分名导入，例如 `engine/audio/test_audio.py` 导入为 `engine.audio.test_audio`，包内的绝对导入照常可用。不是包时，把文件所在目录加进 `sys.path`，用文件名导入。
- **Python 解释器**：`--python` 优先，其余复用 `core/foundation/python.mjs` 的查找顺序：依次为 `BEIMING_PYTHON`、`BEIMING_PY`、`PYTHON`、仓库 `.venv`、`python3`、`python`、`py -3.12`、`py -3`。显式指定（`--python`、`BEIMING_PYTHON`、`BEIMING_PY`、`PYTHON`）或仓库 `.venv` 不可用时直接报错，不静默回退。
- **域的运行要求**：可以在 `tests/<域>/suite.json` 里声明，对整个域生效：

  ```json
  { "requires": ["browser", "ffmpeg", "python:numpy+scipy"], "timeoutSec": 600, "testTimeoutSec": 120, "concurrency": 1 }
  ```

  缺少某项能力时，整域跳过并写明原因。能力有 `python`、`python:<模块>`、`browser`（playwright-core 锁定版本的 headless shell）、`ffmpeg`、`sh`、`gpu`、`network`；其中 `gpu` 与 `network` 不自动探测，要设 `BEIMING_TEST_GPU=1` 或 `BEIMING_TEST_NETWORK=1` 才算具备。`--require <能力,…>` 把能力变成前置条件，缺了直接退出码 3，CI 的渲染 job 用它，保证该跑的测试没有因为缺浏览器而被悄悄跳过。
- **缺依赖不算代码坏了**：测试因为缺 `package.json` 或 `requirements.txt` / `requirements.in` / `requirements.lock` 里声明过的依赖而导入失败，整组标为「缺依赖」，退出码 3，并给出安装命令（`npm ci`；Python 侧运行 `beiming setup` 或 `pip install -r requirements.txt`，按锁文件安装可用 `pip install --require-hashes -r requirements.lock`，也可以用 `BEIMING_PYTHON` / `BEIMING_PY` 指向装好依赖的解释器）。没声明过的模块找不到，仍然按测试失败处理。
- **会开浏览器的测试**要自己判断浏览器在不在，不在就 `t.skip(原因)`；用完关掉浏览器、服务器和子进程。测试结束后进程组里还有残留进程，`run-tests` 会强制结束它们并写进 warnings。

## CI 的 job，以及在本机怎么复现

工作流在 `.github/workflows/ci.yml`：filter、rust、rust-gate、unit-matrix（Node 22 四片并行：tests-beiming、tests-media、tests-ci、tests-rest）、unit（汇总 unit-matrix，检查名 unit (Node 22)）、unit-node24、check、render（按 LPT 耗时降序置顶十一路并行：golden、smoke、tests-beiming-a、tests-engine-a、tests-engine-b、tests-render-env、tests-beiming-b、tests-rest、tests-audio-a、tests-audio-b、tests-beiming-api）、smoke-render（汇总 unit-node24 与 render 各路）、env-smoke-matrix（三平台自检）、env-smoke（汇总 env-smoke-matrix）、windows-paths-matrix（Windows 九路并行：core + tests-beiming、tests-rest、tests-core-media、tests-audio-py-a、tests-bench、tests-audio-py-b、tests-offscreen、tests-api-prod）、windows-paths（汇总 windows-paths-matrix）、blender（独立检查，装锁定的 Blender 实跑 `beiming/sources/blender/` 的测试）。直接由 `pull_request` 触发（且 `inputs.from_call` 为空、`CI_FULL_ONLY` 不为 `true`）时，`filter` 用 `git diff -z --name-only --no-renames "$BASE_SHA...$HEAD_SHA" | node tests/ci/ci-filter.mjs --null --tree-ref HEAD` 计算路径过滤与分片计划输出：

- `docs_or_site_only` / `run_render`：仅当全部变更路径均落入纯文档（根部 `AGENTS.md`/`README.md`/`CHANGELOG.md`/`CONTRIBUTING.md`/`CODE_OF_CONDUCT.md`/`SECURITY.md`、`changelog.d/*.md`、`.github/pull_request_template.md`、`.github/ISSUE_TEMPLATE/*.{md,yml,yaml}`、`docs/**/*.md` 大小写不敏感排除 `docs/style-baselines/` 与 `docs/rights/`）或作品站（`site/` 排除被 `run-tests.mjs` 发现的测试文件）时输出 `docs_or_site_only=true`、`run_render=false`，跳过 `unit-node24`、`render`、`env-smoke-matrix` 与 `windows-paths-matrix`；当直接 PR 的全部非纯文档改动均落入纯 Node 非渲染后端逻辑域（`core/jobs/`、`core/api/`、`tests/chaos/`、`tests/invariants/`，零触及 `engine/`、`beiming/`、`packages/`、`tools/baseline/`、`public/`、`docs/style-baselines/`、`.github/`、`package*.json` 等）时输出 `docs_or_site_only=false`、`run_render=false`（跳过 10 路 `render` 与 `golden`），但仍完整保留 `check`、`unit-matrix`、`unit-node24` 与对应 `windows-paths` 分片；
- `run_windows`：仅当全部变更路径均落入非跨平台纯文档（含根目录 `AGENTS.md` / `README.md` / `changelog.d/*.md`）、许可与合规元数据（`REUSE.toml`、`LICENSE`、`LICENSES/*.{txt,md}`、`cases/licenses/*.{txt,md}`、`THIRD-PARTY.md`、`README.en.md`）、案例说明（`cases/README.md`、`cases/NOTICES.md`、`cases/INDEX.md`）、导演规范与样式元数据（`routes/directing/**` 非代码文档与元数据）、`docs/**`（非代码文档/元数据/图片）、`changelog.d/*.md`、PR/Issue 模板或作品站静态前端资源（`site/**` 排除 `site/dev/**` 与代码/脚本/测试扩展名）时输出 `run_windows=false`，跳过 `windows-paths-matrix`；在任何白名单判定之前先逐段拦截 Windows / Git for Windows 保留设备名（`CON`/`CONIN$`/`CONOUT$`/`PRN`/`AUX`/`NUL`/`COM0..9`/`COM¹²³`/`LPT0..9`/`LPT¹²³`）、非法路径字符（`<>:"|?*` 与控制字符）及段末空格/点，同时用 `--tree-ref HEAD` 读取目标树检查受变更影响路径与各级父目录是否存在大小写不敏感文件/目录冲突（无法读取树清单时亦 fail-closed，均同时强制 `run_render=true` 与 `run_windows=true`），并按文件名优先拦截任意目录下的构建/依赖/换行配置（`package*.json`/`npm-shrinkwrap.json`/`pnpm-lock.ya?ml`/`yarn.lock`/`tsconfig*.json`/`jsconfig*.json`/`Cargo.*`/`pyproject.toml`/`requirements*.txt`/`CMakePresets.json`/`CMakeUserPresets.json`/`CMakeLists.txt`/`Dockerfile*`/`.gitattributes`）；其余任何跨平台代码、脚本（`*.ps1`/`*.cmd`/`*.bat`/`*.py`/`*.rs`/`*.mjs`/`*.js`/`*.cjs`/`*.ts`）、工作流、测试以及 `routes/`（`directing` 除外）或 `films/` 入口变更与空差异一律 fail-closed 输出 `run_windows=true`。
- `plan`：`unit-matrix`、`render`、`windows-paths-matrix` 三个矩阵的分片计划（分片表与可分流区域集中在 `tests/ci/shards.mjs`，汇总门 `EXPECTED_LEGS` 同步读取 `fromJSON(needs.filter.outputs.plan || '{}')`）。直接 PR 仅改测试文件或仅改可分流区域代码（`audio/`、`beiming/api|jobs|calib|infer/`、`core/backends|comp|foundation|jobs|kernel/`、`packages/audio/`）时只跑受影响分片（只改测试文件时不跑 `smoke`）；存在命中 `windows_blocking` 但不在 `blocking` 内的路径（如 `site/dev/` 下的 `.mjs` 混入可分流改动）时，`windows` 矩阵强制回退全量九路兜底；其余路径、空差异、大小写冲突、读不到目标树、非直接 PR（含任何非空 `inputs.from_call`）或仓库变量 `CI_FULL_ONLY=true` 一律 fail-closed 输出全量计划。
- `use_isolated_render` / `use_isolated_unit`：`render` 十一路的运行器路由，默认 `false`（全 11 路留在 GitHub 托管 `ubuntu-24.04`）。仓库变量 `ENABLE_ISOLATED_CI_RUNNERS` 支持三态：仅**直接触发**（`inputs.from_call` 为空；任何非空值都按 `workflow_call` 复用处理）且来源可信（同仓 `User` 维护者 PR、推 `main` 或 `workflow_dispatch`）时，设为 `true` 将全部 11 路 `render` 路由到隔离自托管容器 `[self-hosted, linux, x64, ci-isolated-cpu]`；设为 `hybrid` 将最重且最吃浏览器/FFmpeg 预装缓存的 4 路（`golden`、`smoke`、`tests-audio-a`、`tests-beiming-a`）经 `matrix.runs_on` 路由到 `[self-hosted, linux, x64, ci-isolated-cpu]`，其余 7 路 `render` 与全部 `unit-matrix` / `check` / `env-smoke` 走免费托管 `ubuntu-24.04` 实现混合并发零排队；其余值、fork PR、Bot 与 `workflow_call` 一律 fail-closed 落回 `false`（全托管）。判定是 `filter` 的**第一步**（`id: runner`，排在 `checkout` 与 `classify` 之前：判定时工作区零检出，没有 PR 代码先执行过、不可能先污染 `$GITHUB_ENV` / `$BASH_ENV`；纯内联 bash、不依赖检出，外部上下文先进 `env`，变量名避开平台保留的 `GITHUB_*`），`tests/ci/workflows.test.mjs` 会真实执行它核对整张真值表。路由到自托管容器时没有 `sudo`、不写 `/etc/apt`：Chromium 的系统依赖由镜像预装，只执行 `playwright-core install chromium-headless-shell`（不再 `--with-deps`），apt 缓存四步只在托管 runner 上跑；Playwright 浏览器缓存键带 `runner.environment`，托管与自托管不共用同一份缓存。

  **信任边界**：公开仓 `pull_request` 的工作流文件取自 PR 合并树，能改 `.github/workflows/` 的 PR 同样能改这段判定，所以 `id: runner` 只是纵深防御，不是独立安全边界。打开 `ENABLE_ISOLATED_CI_RUNNERS=true` 之前必须三项并存：① 仓库 Actions 设置启用 *Require approval for all outside collaborators*；② 维护者审批外部 PR 前核验 `.github/workflows/` 未改；③ 自托管容器一次性即焚（`--ephemeral`）、非特权只读、零凭据，并在宿主机级做网络隔离。

跳过对应矩阵时始终保留 `check` 与 `unit (Node 22)`；非矩阵汇总门 `smoke-render`、`env-smoke` 与 `windows-paths` 仍正常执行，在 `filter` 成功且对应上游按路径过滤跳过时打印清晰跳过原因并退出 0（绝不以 `skipped` 阻塞 `main` 分支保护），若上游任一依赖 `failure` 或 `cancelled` 仍强制失败。推送 `main`、定时 `schedule`、手动 `workflow_dispatch` 与 `release.yml` 复用（`workflow_call`）一律跑全套（含 Windows）。四个汇总门（含 `unit (Node 22)`）在 `GITHUB_ACTIONS=true` 下都调用同一个脚本 `tests/ci/gate-legs.mjs`（门里只检出这一个文件）逐路核对矩阵真实结论；查询接口遇到 5xx、限流 429 或网络错误时，最多重试 3 次、间隔 5、10、20 秒（总时限 240 秒，低于门的 5 分钟上限），仍不行就打一条 `::warning::`「GitHub 接口不可用」并退回 `needs.<矩阵任务>.result`（前面已核对全为 success 才会走到这一步），汇总门不因接口故障变红；接口正常返回却查出缺失、失败或未完成时照旧拒绝；4xx（权限、找不到）与认不出的错误不重试，直接失败。核对时，仅当全部未通过项均为 `status` 未 `completed`（如 `in_progress`/`queued` 且 `conclusion` 为空）且无任何硬失败或缺失预期分片时，执行最多 5 次、每次间隔 5 秒（总上限 25 秒）的只读轮询复查以消除 GitHub REST API 2–10 秒最终一致性假红；一旦出现任意 `failure`/`cancelled`/`timed_out`/`action_required`、缺失预期分片或处于离线 `JOBS_JSON_FILE` 测试模式，立即退出 1、零重试。下面每条命令都与 job 里的一致，在仓库根目录运行。每个 job 都检出完整历史（`fetch-depth: 0`）：金标准清单的源提交以及 `check-all` 的 `floorgate` 步骤计算 `merge-base` 都要在本仓库里找得到，浅克隆会报「找不到」或取不到基准。

### unit（Node 22、Python 3.12）与 unit-node24（Node 24 纯单测域）

`unit (Node 22)` 是汇总门，真正跑测试的是 `unit-matrix` 的四片（检查名 `unit-shard (tests-beiming)`、`(tests-media)`、`(tests-ci)`、`(tests-rest)`），合起来跑全部域，不装浏览器和 FFmpeg（需要浏览器或 FFmpeg 的测试会自己跳过，留到 `render (tests-*)` 里跑）。分片：`tests-beiming` 跑 `--only beiming,audio --kind node`，`tests-media` 跑 `--only env,beiming-bench,film`，`tests-ci` 跑 `--only ci`，`tests-rest` 用 `--skip` 这三片的并集兜底（新增的域自动落进它，不会漏）；任一片失败、超时或被取消，汇总门都失败；文档类 PR 也始终跑。各片上传自己的报告 `unit-node22-<片名>`，不再有单一的 `unit-node22` 产物。Node 24 的 Linux 全量测试拆成两层：不依赖浏览器与 FFmpeg 的 13 个纯单测域（`agent-layer`、`assets`、`beiming-bench`、`chaos`、`ci`、`cli`、`dcc`、`governance`、`invariants`、`lab`、`packages`、`pathtrace`、`routes`）在轻量作业 `unit-node24` 里跑（不装浏览器、FFmpeg、apt 依赖与字体），其余实际依赖浏览器或 FFmpeg 的媒体/渲染域在 `render` 十路（golden、smoke 与八片 tests-*）里跑，两者合起来不重不漏覆盖全部域，并由 `smoke-render` 统一汇总。

```sh
npm ci
python3.12 -m venv .venv && .venv/bin/python -m pip install --require-hashes -r requirements.lock   # 仓库已附带 requirements.lock（无锁文件时回退 -r requirements.txt）
node tools/fonts/fetch.mjs --only barlow-condensed-black,manrope,noto-serif-cjk-sc,noto-sans-cjk-sc
node tools/fonts/subset.mjs films/wonderx-m0
node tools/fonts/subset.mjs films/wonderx
node tools/run-tests.mjs --parallel   # CI 的写法：Python 组与 Node 组两条流水线同时跑；本机想按域顺序看输出就去掉 --parallel
```

PowerShell 的写法：`.venv\Scripts\python -m pip install --require-hashes -r requirements.lock`，其余命令相同。干净检出里 `films/wonderx-m0/fonts/` 与 `films/wonderx/fonts/` 不进 git，未先生成这两组 WonderX 字体子集会触发 `style` 域里 `route-a.film-fonts` 规则报错。

### Linux 搭建缓存与新架构目录分流

`unit-matrix`、`unit-node24`、`check` 与 `render` 在 `actions/setup-python` 后用锁定 40 位 commit SHA 的 `actions/cache` 缓存仓外 `${{ runner.temp }}/.venv-ci` 整目录。键为 `venv-ci-v1 + runner.os + runner.arch + setup-python 的完整 Python 版本 + hashFiles('requirements.lock')`；命中后必须用 `.venv-ci/bin/python -I` 核对 Python 3.12 并导入 `numpy`、`scipy`、`numba`、`soundfile`、`soxr`、`PIL`、`fontTools`、`brotli`，失败则清空目录重装，重装后再次验真。未命中或验真失败时，有 `uv` 就用 `uv pip install --require-hashes -r requirements.lock`，否则用 `pip install --require-hashes`，不得去掉哈希校验；后续测试与字体生成统一使用 `steps.venv.outputs.python-path`。`render` 的 `self-hosted` 分支不读写云端缓存，继续使用 `setup-python` 的解释器与原哈希安装路径，不写预装只读目录。

`unit-matrix (tests-media/tests-rest)` 与 `render (tests-rest/tests-render-env/tests-engine-a/tests-engine-b/tests-beiming-a)` 另外缓存 `films/wonderx-m0/fonts/` 和 `films/wonderx/fonts/`。缓存键覆盖 `subset.mjs` 及其字体处理依赖、`fonts/fonts.lock.json`、`requirements.lock`、Python/平台版本和两部作品全部输入的 `hashFiles(...)`；只有精确命中且逐作品 `node tools/fonts/subset.mjs <作品> --check` 通过（清单、码位、子集文件存在与 sha256 均一致）才复用，否则照常取原始字体并重新生成，生成后再 `--check`。这不是跳过检查，而是避免重复的 fontTools 子集化。

五个新架构稳定目录的 `domains` 由 `ci-plan.test.mjs` 的真实静态引用图逐域守卫，且均不触及 `GOLDEN_PIXEL_PATHS` 的传递闭包，所以 `golden: false`；`smoke` 仍保留，未知子目录、非受控扩展名与共享配置继续 Fail-Closed 全量。单个代表 `.mjs` 文件的实际矩阵路数如下（另均输出 `run_rust=false`，不触发 Rust 作业）：

| 目录 | unit | render | windows | 合计 |
|---|---:|---:|---:|---:|
| `core/backends/` | 4 | 6 | 5 | 15 |
| `core/comp/` | 4 | 8 | 9 | 21 |
| `core/foundation/` | 4 | 6 | 6 | 16 |
| `core/kernel/` | 4 | 7 | 7 | 18 |
| `packages/audio/` | 4 | 8 | 9 | 21 |

`render` 浏览器系统依赖沿用现有按 runner 镜像版本与 `package-lock.json` 分键的 apt `.deb` 缓存，再由锁定版 `playwright-core install --with-deps chromium-headless-shell` 完成安装；自托管仍复用不可变镜像里的系统库。本阶段不引入自定义 Docker 镜像：那会新增 digest 锁定与镜像拉取成本，且没有证据证明优于现有 apt 缓存。线上冷/暖缓存耗时以 PR 的 Actions 日志为准，不用本机耗时冒充托管 runner 数据。

### check

```sh
npm ci
python3.12 -m venv .venv && .venv/bin/python -m pip install --require-hashes -r requirements.lock
python3.12 -m venv /tmp/bm-lint && /tmp/bm-lint/bin/python -m pip install --require-hashes -r tests/ci/requirements-lint.txt
node tools/fonts/fetch.mjs --only barlow-condensed-black,manrope,noto-serif-cjk-sc,noto-sans-cjk-sc
node tools/fonts/subset.mjs films/wonderx-m0
node tools/fonts/subset.mjs films/wonderx
node beiming/kernel/guard.mjs
PATH="/tmp/bm-lint/bin:$PATH" node tools/check-all.mjs --skip tests
```

干净检出里 `films/wonderx-m0/fonts/` 与 `films/wonderx/fonts/` 不进 git，未先生成这两组 WonderX 字体子集（依赖 `requirements.lock` 中的 `fonttools` / `brotli`）会在 `repo` 步骤触发 `route-a.film-fonts` 报错。CI 还会先跑 `node beiming/kernel/guard.mjs` 检查 `beiming/` 的目录归属、模块引用边界、求值核纯度与体量预算。`check-all` 的阻塞步骤包含 `floorgate`（阈值与回归集，运行 `merge-base` 上的 `beiming/verify/floorguard.mjs`）：默认以 `origin/main` 为基准；推到 `main` 时 `origin/main` 已指向 `HEAD`，CI 通过环境变量 `BEIMING_FLOORGATE_BASE` 传入推前提交（PR 下留空，全零提交号亦按未设处理），本机需要换基准比对时可设 `BEIMING_FLOORGATE_BASE=<提交或引用>`。`package.json` 的 `devDependencies` 已登记 `eslint`、`@eslint/js`、`globals`，`npm ci` 会一并装上；未安装时 `eslint` 这一步显示「跳过」，并写明原因。

### render 与 smoke-render（无显卡、软件渲染）

CI 里这一块是 matrix 九路并行（矩阵由 `filter.outputs.plan` 给出），按需准备环境（均装 FFmpeg；需浏览器的分片再装字体、Playwright headless shell 与按 runner 镜像版本缓存的 Chromium apt 依赖）：`render (tests-beiming-a)` 与 `render (tests-beiming-b)` 由 `tests/ci/shard-tests.mjs` 按一级子目录二分跑 `beiming:node`（浏览器 + FFmpeg；若出现 `beiming:python` 立即报错提示扩展），`render (tests-audio)` 跑 `--only audio`（浏览器 + FFmpeg），`render (tests-beiming-api)` 跑 `--only beiming-api`（浏览器 + FFmpeg），`render (tests-beiming-bench)` 跑 `--only beiming-bench`（仅 FFmpeg，免装浏览器与字体），`render (tests-engine)` 跑 `--only engine,qa`（浏览器 + FFmpeg），`render (tests-render-env)` 跑 `--only render,env`（浏览器 + FFmpeg），`render (tests-rest)` 跑 `--skip beiming,beiming-api,beiming-bench,audio,engine,qa,render,env,agent-layer,assets,ci,cli,dcc,governance,lab,pathtrace,routes`（剩余媒体/渲染域；新增的域自动落进这一片，不会漏），`render (smoke)` 跑 `smoke-render.mjs`（含金标准；只改测试文件时不跑）。`smoke-render` 汇总 `unit-node24` 与 `render` 各路，都通过才绿；检查名沿用拆分前，分支保护选它就不会漏掉任何一路。产物：`smoke` 一路上传 `smoke-render`（接触印、静帧、报告，`release.yml` 取它）与 `golden-capture-linux-swiftshader`，`unit-node24` 上传 `unit-node24`，八片 tests 各上传 `render-tests-beiming-a`、`render-tests-beiming-b`、`render-tests-audio`、`render-tests-beiming-api`、`render-tests-beiming-bench`、`render-tests-engine`、`render-tests-render-env`、`render-tests-rest`。`tests/ci/workflows.test.mjs` 的「分片不重不漏且按真实媒体依赖划分」用 `run-tests.mjs --list --json` 结合真实源码扫描核对：Node 24 各路测试文件两两不相交且并起来恰好等于全集，所有依赖浏览器或 FFmpeg 的域都留在具备对应能力的 `render` 分片，纯单测域统一归 `unit-node24`。各路互不依赖，本机想只验证其中一块就只跑对应那条命令。

需要 playwright-core 锁定版本自带的 headless shell，以及 FFmpeg ≥ 7（带 libx264、aac、ebur128）。

```sh
./node_modules/.bin/playwright-core install chromium-headless-shell
node tools/fonts/fetch.mjs                                      # A 模版与 WonderX 字体子集要锁定的 OFL 原始字体（一次即可）
export BEIMING_ANGLE=swiftshader BEIMING_GPU=software-ok      # macOS 上也能这样模拟 CI 的软件渲染
export BEIMING_PY="$PWD/.venv/bin/python"
node tools/fonts/subset.mjs films/wonderx-m0                    # 干净检出需先生成 WonderX 字体子集（tests-rest 会检查）
node tools/fonts/subset.mjs films/wonderx
node tools/run-tests.mjs --require browser,ffmpeg,python --skip-grep "R35 墨线：宽线"
node tests/ci/smoke-render.mjs --out out/ci/smoke
```

`smoke-render.mjs` 的几个阶段：

| 阶段 | 做什么 | 核对 |
|---|---|---|
| a | `new-film a` → `tools/fonts/subset.mjs`（按本片文字生成字体子集）→ `film build --size 384x216 --gpu software-ok` | 尺寸、帧数 = film.json 的 output.frameCount、帧率、H.264 yuv420p、BT.709 有限范围且四项标注齐全、AAC 48 kHz 立体声、−14 ± 1 LUFS、真峰值 ≤ −1.0 dBTP、中段一帧不是黑屏或纯色、联系表 |
| c | `new-film c` → `film build --size 320x180 --gpu software-ok` | 同上，外加海报 |
| b | `new-film b` → `engine/native/prepare.mjs`（资产桥） | 声明的素材齐全、GLB 有效、prepared.json 的哈希与文件一致；再准备一遍，产物逐字节相同 |
| b-render | 只在设了 `RAEA_BIN` 时运行：`film build --gpu software-ok`（B 的画幅只来自 film.json，按模版原尺寸出） | 与 a、c 相同的成片核对 |
| d-render | 只在本机有光追运行时缓存（或设了 `BEIMING_PT_BIN`）且 GPU 探测可用时运行：`new-film d` → `film build --size 384x216` | 与 a、c 相同的成片核对与中段静帧接触印 |
| beiming | 《北冥》1.5、4.0、7.6 秒与 lab 自测页 look 的静帧 | 不是黑屏或纯色 |
| golden | 有 `tools/baseline/golden.mjs` 时：清单在就比对，缺失时默认跳过采集（首次采集需显式传 `--golden capture`） | 与金标准一致（退出码 4 表示像素变了） |

临时作品建在 `films/ci-smoke-*/`（页面服务只认仓库内的目录），结束、出错或被中断时都会删掉；加 `--keep` 可以保留下来排查。产物、报告和接触印 `contact.jpg` 放在 `--out` 指定的目录。`--plan` 只打印每段要跑的命令，不执行。

B 路线原生运行时需从仓内 `packages/raea/` 构建并依赖硬件 GPU（D21），D 路线外部运行时不随仓库分发（D13），所以无显卡 CI 上的 b-render 与 d-render 总是跳过；在工作站上构建并设好 `RAEA_BIN` 与光追运行时缓存（或 `BEIMING_PT_BIN`），就能把四条路线都完整走一遍。

### env-smoke（Linux、macOS、Windows 三平台）

按锁文件一键装环境，装 FFmpeg（Linux、Windows 用与 smoke-render 同一版 BtbN 静态构建并核对 sha256，macOS 用 Homebrew；`setup.mjs` 不装系统工具），再跑 A、C 两条路线的环境自检。B 路线要原生运行时，CI 上没有，所以不自检 B。这两个入口归环境工作包（`tools/env/`）：还没合入时，这两步自动跳过，job 照样是绿的。

```sh
node tools/env/setup.mjs
node tools/env/doctor.mjs --route a --json
node tools/env/doctor.mjs --route c --json
```

env-smoke-matrix（三平台自检，由非矩阵汇总门 `env-smoke` 收口）与 windows-paths-matrix 都没有 `continue-on-error`：红了就是红，偶发红灯找根因修、不加重试。建议在分支保护里把 `env-smoke`（非矩阵汇总门）与 `windows-paths` 加为必需检查。

### windows-paths（Windows Server 2025、PowerShell、无 Git Bash）

CI 里拆成五路并行（`windows-paths-matrix`：`core` + 四路测试，矩阵由 `filter.outputs.plan` 给出），按 GitHub Windows 机器上的实测耗时配平：Node 组各域顺序跑、Python 组与之并行，拆分前一个 job 的测试一步约 960 秒。

| 一路 | 内容 / 测试域 | 拆分前的耗时 |
|---|---|---|
| `windows-paths (core)` | 仅跑检查（`check-all.mjs --skip tests`）与路径编码（`windows-paths.mjs`），任何计划都必跑 | 检查约 72 秒、路径编码约 42 秒 |
| `windows-paths (tests-audio)` | `--only audio` | Python 组约 414 秒 |
| `windows-paths (tests-beiming)` | `--only beiming,offscreen` | 约 253 + 136 秒 |
| `windows-paths (tests-bench)` | `--only beiming-bench,agent-layer` | 约 183 + 145 秒 |
| `windows-paths (tests-rest)` | `--skip` 上面六个域（新增的域自动落进这一路） | 约 230 秒 |

非矩阵的 `windows-paths` 汇总各路：都通过才绿，PR 仅触及纯文档、许可文本、REUSE、作品站静态资源、导演规范或案例说明等非跨平台路径（`run_windows=false`）时按路径过滤跳过 `windows-paths-matrix`，并由 `windows-paths` 汇总门清晰打印跳过原因退出 0，必需检查名不变。按上述四路 `windows-2025` 分片实测耗时加上每路约 2 分钟环境准备（检出、`npm ci`、`pip` 与字体子集）估算，单次跳过可节省约 **34.5 分钟 Windows 机器时间**（按 GitHub Actions Windows 2× 计费倍率折合约 **69 分钟计费额度**，并缩短约 9–10 分钟 PR 等待耗时）。每一路各上传 `windows-paths-<一路>` 报告。分片同样由「分片不重不漏」守着。本机复现不必分片：

```powershell
npm ci
python -m venv .venv; .venv\Scripts\python -m pip install --require-hashes -r requirements.lock
$env:BEIMING_PY = "$PWD\.venv\Scripts\python.exe"
node tools/fonts/fetch.mjs --only barlow-condensed-black,manrope,noto-serif-cjk-sc,noto-sans-cjk-sc
node tools/fonts/subset.mjs films/wonderx-m0
node tools/fonts/subset.mjs films/wonderx
node tools/run-tests.mjs --parallel
node tools/check-all.mjs --skip tests
node tests/ci/windows-paths.mjs
```

PowerShell 调 `npm.ps1` 时会吞掉单独的 `--`，参数传不到脚本里，所以要传参数时直接用 `node` 调入口。`windows-paths.mjs` 在 macOS 和 Linux 上也能跑，别名用符号链接代替目录联接。

### blender（托管 Linux 上实跑 Blender 测试）

独立检查，不进四个汇总门，也不按路径分流；每个 PR 与推 main 都跑，`release.yml` 经 `workflow_call` 复用时不跑（任务的 `if` 判 `inputs.from_call` 为空，与 filter 同一口径），免得给早于本任务的旧标签发布时检出的代码里没有取包脚本、挡住建草稿 Release。`node tools/env/fetch-blender.mjs --dir ~/.cache/beiming-blender` 从官方目录下载 `tools/env/spec.json` 登记的 linux-x64 包，先核对包的 SHA-256、解包后再核对主程序的 SHA-256，任一不符就删掉这次的文件并非零退出；目录里已有且主程序哈希相符时直接复用（CI 按包哈希缓存解包结果）。暂存目录用 `mkdtemp` 建在目标的上级、每次独占；只往不存在的路径或空目录里装，`--dir` 指到非空目录时（哪怕是以前装的旧版本）以退出码 2 拒绝；脚本任何时候都不删目标目录里的东西，换版本要换一个新目录。打印出的主程序路径写进 `BEIMING_BLENDER`，Blender 的用户配置隔离到 `$RUNNER_TEMP/blender-user`（`BLENDER_USER_RESOURCES`）。接着跑 `node tools/env/doctor.mjs --quick`，只认 `blender.runtime` 为 `pass`；最后实跑 `node --test 'beiming/sources/blender/*.test.mjs'`，TAP 报告由 `node tests/ci/blender-skips.mjs` 读回：没写原因的跳过（如 `{ skip: !BLENDER }`）、原因不在脚本里 `ALLOWED` 名单上的跳过（「本机没有 Blender」、版本不对、没有 Python 等都不在名单上）、报告读不到或零用例，都判失败。名单只放与 Blender 无关、在托管 Linux 上必然跳过的原因：核心渲染程序没编好或起不来、第 17 级标准答案目录没配、只在 Windows 上测、S19 场景脚本不在仓库里。另装了无头运行要的 X11 客户端库与 GL/EGL 加载器，以及与 render 同一份 FFmpeg（`s14.test.mjs` 要用）。任务汇总写冷、热缓存下取包与测试各自的耗时。本机复现（Linux x64）：

```sh
export BEIMING_BLENDER="$(node tools/env/fetch-blender.mjs --dir ~/.cache/beiming-blender)"
node tools/env/doctor.mjs --quick
node --test 'beiming/sources/blender/*.test.mjs'
```

要编好的核心渲染程序的几项实渲对照（`core-parity.test.mjs` 等）在这个任务里照旧以「没有编好的核心渲染程序」一类原因跳过，在名单上放行。

### conformance-5090（帧源一致性，RTX 5090 自托管运行器，限 10 分钟）

工作流在 `.github/workflows/conformance-5090.yml`，与 ci.yml 分开，不进 ci.yml 的必需检查。

- **PR**：先跑轻量 `filter`（托管 runner，限 5 分钟），`tests/ci/conformance-filter.mjs` 判定变更路径是否触及帧源与一致性边界：`beiming/sources/`、`beiming/host/`、`beiming/kernel/conformance/`、`beiming/kernel/contracts/source/`、`beiming/kernel/contracts/meta/`、`beiming/calib/`（按整段目录匹配，`beiming/sources-notes/` 不算；路径原样比较，前导空格的顶层目录 ` beiming/sources/` 不算；`--null` 时 `\` 是文件名里的普通字符，根目录的 `beiming\sources\notes.txt` 不算，不带 `--null` 手工传 Windows 路径时才把 `\` 当分隔符）。差异用 `git diff -z --name-only --no-renames "$BASE_SHA...$HEAD_SHA"`：`-z` 配 `--null`，中文与制表符路径不会被 git 转义成引号串；三点差异看整个 PR，不只最后一个提交。只改 `beiming/api` 等其他目录、`docs/`、`site/` 的 PR 输出 `frame_sources_changed=false`，不排显卡队。
- **信任边界**：显卡任务与夜间重建跑在自托管机器上，只接同仓分支的 PR（`github.event.pull_request.head.repo.full_name == github.repository`）；fork 来的 PR 只跑 `filter`，显卡任务跳过，要跑由维护者把分支推到本仓库。
- **夜间**（schedule，北京时间 02:00；也可 workflow_dispatch / workflow_call）：`conformance-5090` → `nightly-rebuild`（夜间重建）。`nightly-rebuild` 的条件显式写 `!cancelled() && needs['conformance-5090'].result == 'success'`：不写状态函数会被套上隐式 `success()`，夜间链里祖先 `filter` 是 skipped，会把夜间重建连带跳过。夜间重建（`node tools/nightly/rebuild.mjs`）无条件真实执行，不再使用 `hashFiles` 假绿跳过：入口缺失、契约/评测不通过、无头浏览器不可用（exit 3）或重建哈希失配时直接以非零退出码失败。`workflow_call` 有输入 `mode`（默认 `nightly`）：调用方即使是 PR 也走夜间链，且调用方须显式授予只读 `permissions: { contents: read, actions: read }`（被调用工作流无法提升调用方令牌权限）；传 `mode: pr` 才走 `filter` 分支。从 PR 调用 `workflow_call` 时 `github.event_name` 也是 `pull_request`，所以另有内部布尔输入 `from_call`（默认 `true`，调用方不要传；直接由 `pull_request` 触发时没有 inputs，为假）区分两者，传 `mode: ''` 也走夜间链。
- **显卡任务跑什么**：先确认无头浏览器可用，再真起停一次 three 帧源（只有空的浏览器版本目录时第一步也会过，而 `render.test.mjs` 起不了帧源就 `t.skip`、整步照绿；两步任一不过都 exit 3），再跑一致性套件、校准检查和帧源实渲测试（`beiming/sources/three`、`beiming/sources/blender`、`beiming/host/page`）；three 实渲测试用 TAP 报告单独跑并落盘，再由 Node 读回核对：读不到文件、没有用例、汇总里跳过数非零或出现 `# SKIP` 都不过（exit 3；预检之后测试自己再起帧源仍可能起不来而 `t.skip`，`node --test` 照样退出 0；不用 `tee` / `grep`，缺命令或文件读不了时 `if grep` 会当成没有跳过放行；Blender 测试在没有 Blender 的机器上可以跳过，不查）；只读表的测试把 Three 的 `render()` 改坏也全绿，实渲测试会红。
- **显卡队**：运行器标签 `[self-hosted, linux, x64, rtx5090]`，`concurrency: gpu-5090` 串行、不取消进行中的任务。仓库变量 `BEIMING_5090_RUNNER` 设为 `true`（运行器注册好之后由维护者设置）之前，显卡任务一律跳过，不会卡在排队里。同组最多一个在跑、一个在排（pending），再来的会顶掉排着的那个，所以只有 `conformance-5090` 进这个组。

- **夜间治理采集与跨夜预算缓存**：`nightly-rebuild` 的 `prep` 步骤具备只读 `actions: read` 权限，启动即通过 `tools/nightly/ci-workflow.mjs resolve-window` 读取 GitHub 运行不可变的原始 `created_at` 锁定最近一个已结束的 UTC 日历日，写入 `out/nightly-date.txt` 并用于后续缓存键挑选与治理遥测。`nightly-rebuild` 具备独立串行并发组 `nightly-rebuild-${{ github.ref }}`（按完整引用隔离同名分支与标签，且不占 `gpu-5090`）与只读 `actions: read`，先按完整 `GITHUB_REF`（仅对 `refs/heads/*` 与 `refs/tags/*` 执行查询并逐项要求 `item.ref === fullRef`，PR `workflow_call` 下的 `refs/pull/*` 直接跳过缓存恢复与保存）从隔离前缀 `nightly-rebuild-state-v2-` 中挑选不晚于本次采集日的最新精确键恢复缓存，并在 `nightly` 步骤入口紧跟 `set -euo pipefail`（早于 `npm ci` 与所有缓存读写）逐字核对 `cache-matched-key == restore_key`（非精确前缀命中立即清除 `.nightly-state` 退出读写路径），再经 `ci-workflow.mjs preflight-git` 静默核验完整历史与 `--since-as-filter`（不透传 Git stderr），并显式传 `--date "$NIGHTLY_DATE" --governance` 采集该日窗全部非合并提交（报告通过 `governanceSources` 区分未接入、文件缺失、截至采集日无记录、历史行缺少通过题数与显式实测为零，文件与显式历史输入均按采集日截断）。产物落于 `out/nightly-rebuild/`（`report.json`、`report.md`、`board-controllability.json`、`controllability.jsonl`）随 `nightly-rebuild-report` 上传；跨夜预算状态通过独立的 `actions/cache/save`（保存键为 `nightly-rebuild-state-v2-${{ github.ref_name }}-${{ steps.prep.outputs.nightly_date }}-${{ github.run_id }}-${{ github.run_attempt }}`）经 `ci-workflow.mjs check-prev-cache / update-budget-cache` 共享同一份严格交叉自洽判定（限定 `exitCode ∈ {0, 1}`、先于帧数检查核对同层状态与生产截止时间下界、并在保存前完整枚举同 `GITHUB_REF` 远端缓存确认无更新采集日，分页超限时 fail-closed）。

```sh
git diff -z --name-only --no-renames origin/main...HEAD | node tests/ci/conformance-filter.mjs --null   # 本 PR 会不会排显卡队
node tools/nightly/ci-workflow.mjs resolve-window --out out/nightly-date.txt                       # 锁定最近一个已结束 UTC 日历日（跨午夜重现可加 --now <ISO> 或 --date <YYYY-MM-DD>）
node --input-type=module -e "const { startSource } = await import('./beiming/host/page/host.mjs'); const s = await startSource(); await s.stop();"   # 预检先确认帧源起得来；跑套件时再由 Node 核对 Three 的 TAP 报告 0 跳过
node --test 'beiming/kernel/conformance/*.test.mjs' 'beiming/calib/*.test.mjs' \
  'beiming/sources/blender/*.test.mjs' 'beiming/host/page/*.test.mjs'   # 显卡任务跑的套件（three 实渲测试单独跑，见下面几行）
# three 实渲测试：TAP 落盘后由 Node 读回核对，读不到、没有用例、有跳过都 exit 3；测试自己失败按它的退出码（与工作流同一段；包在子 shell 里，exit 不会关掉终端）
( TAP=/tmp/conformance-5090-three.tap; rc=0
  node --test --test-reporter=tap 'beiming/sources/three/*.test.mjs' > "$TAP" || rc=$?
  TAP="$TAP" node --input-type=module -e "import fs from 'node:fs'; const tap = fs.readFileSync(process.env.TAP, 'utf8'); process.stdout.write(tap); if (!/^# tests [1-9]/m.test(tap) || /^# skipped [1-9]/m.test(tap) || /# SKIP\b/.test(tap)) { console.error('::error::5090 上 three 实渲测试有被跳过或未产出有效 TAP，不能当绿灯'); process.exit(3); }" || exit $?
  test "$rc" -eq 0 || exit "$rc" )
NIGHTLY_DATE="$(node tools/nightly/ci-workflow.mjs resolve-window --out out/nightly-date.txt >/dev/null && node tools/nightly/ci-workflow.mjs read-date --file out/nightly-date.txt)"
node tools/nightly/rebuild.mjs --run-pipeline --backend linux-vulkan-5090 --date "$NIGHTLY_DATE" --governance --out out/nightly-rebuild            # 夜间重建：按锁定日期执行加锁探针重建与治理遥测（上游考试作业已拆，不再传 --stage-results；显式传入不存在的 --stage-results 一律 fail-closed 退出 2）
```

## 金标准首次采集

smoke-render 在 SwiftShader 下的平台键是 `linux-swiftshader`（本机用 SwiftShader 模拟时是 `<系统>-swiftshader`）。比对工具与清单格式归 `tools/baseline/`、`docs/style-baselines/POLICY.md`（基线工作包）。`tests/golden/linux-swiftshader/manifest.json` 已审批入库，CI 默认执行比对；其他尚未建基线的平台在 `--golden auto` 下会直接跳过采集（避免每次空耗 3–4 分钟只采不比）。需要为新平台首次采集候选时，可按环境二选一：

- **远程 / CI 采集**：在目标环境显式运行 `node tests/ci/smoke-render.mjs --only golden --golden capture --platform <平台键>`（CI 冒烟若产出 `out/ci/smoke/golden-capture/` 会随 `golden-capture-linux-swiftshader` 上传），再用 `gh run download <运行编号> -n <工件名> -D .` 在仓库根目录解开，文件会落在 `tests/golden/<平台键>/`。
- **本机直接采集**：在目标平台运行 `node tools/baseline/golden.mjs capture --set <集合> --platform <平台键>`，工具会在 `tests/golden/<平台键>/manifest.json` 写出待审批候选，并在截帧目录生成包含全部帧的审批总览 `contact.png`。

审批与提交步骤：

1. 审批人核对 `contact.png`（全部候选帧总览，及冒烟 `contact.jpg` / 原帧），确认画面正常：采集到的就是以后的基准，画面不对时不要提交。
2. 审批人运行 `node tools/baseline/golden.mjs approve --platform <平台键> --set <集合> --by <审批人> --reason <理由> [--commit <提交>]`，将候选转正并追加审批记录。
3. 只提交清单与审批记录：`git add tests/golden/<平台键>/manifest.json tests/golden/approvals.jsonl`。帧图按 POLICY.md 放 Release 或 LFS，不进 git。
4. 之后的 CI 都会比对。像素有变化时退出码为 4：如果是有意改动，按 POLICY.md 走基线更新，在同一个 PR 里更新清单，并在 `changelog.d/` 写明改了哪些画面。

## 发布

1. 先跑 `node tests/ci/changelog.mjs collect`，把 `changelog.d/` 的片段并进 CHANGELOG.md 的 `[Unreleased]`（`--dry-run` 先预览）。再把 `[Unreleased]` 的条目移到新的 `## [X.Y.Z] - YYYY-MM-DD` 下，文末补上比较链接。同时把 `package.json` 的 version 改成 `X.Y.Z`（注册文件由集成负责人改）。合入 main。
2. 在 main 的这个提交上打标签并推送：`git tag vX.Y.Z && git push origin vX.Y.Z`。
3. `release.yml` 依次运行：
   - 核对标签是不是语义化版本、在不在 main 上、是否与 package.json 一致、CHANGELOG 有没有对应段落；
   - 跑整套 CI，静帧按 1920x1040 出；
   - 建草稿 Release：正文取自 CHANGELOG 的对应段落，有 `docs/rights/RELEASE-FOOTER.md` 时把它附在末尾作署名区块；附件是接触印与静帧压缩包。
4. 维护者在 Releases 页核对说明与附件后，点「发布」。发布是公开、不可撤回的动作，流水线不会自动完成。

`node tests/ci/changelog.mjs notes vX.Y.Z --package package.json` 可以在本机预览说明，并检查版本号是否对得上；`notes --unreleased` 预览还没发布的部分（含片段）。

v1.0 标签停在首个提交，GitHub 上的 Latest 仍指向它。要替换，在当前 main 打新版本标签，并发布对应的 Release。这一步是公开动作，需要维护者确认后执行。

## lint（只报告）

- eslint：配置是仓库根的 `eslint.config.js`（扁平配置），需要开发依赖 eslint 10.13.0、@eslint/js 10.0.1、globals 17.13.0。按目录区分浏览器端与 Node 端，会把回调交给 `page.evaluate` 的 Node 脚本同时给两种全局变量。
- ruff：配置是 `ruff.toml`，只开 E9 与 F 两组真错误。版本按哈希固定在 `tests/ci/requirements-lint.txt`。
- 2026-11-10 实测（eslint 10.13.0、ruff 0.17.2）：eslint 共 153 个文件，8 个错误、23 个警告。按规则分：no-unused-vars 23、no-useless-assignment 5、no-control-regex 2、preserve-caught-error 1；按目录分：src/ 22、engine/ 3、site/ 3、tools/ 2、routes/ 1。ruff 1 条告警：`routes/a-webgl/template/sound.py:18` 的 F401。这些都在别的工作包的存量代码里；本目录与 `tools/run-tests.mjs`、`tools/check-all.mjs`、`eslint.config.js` 为 0。存量告警由各自的属主逐步清理，不为了过 lint 去改别人的文件。

## 输出约定

退出码按统一约定：

| 码 | 含义 |
|---|---|
| 0 | 通过 |
| 1 | 失败 |
| 2 | 用法错误 |
| 3 | 环境或依赖缺失 |
| 4 | 契约或验收不通过：没发现测试、金标准不一致、更新日志不合规 |
| 124 | 超时，已结束整棵进程树 |
| 130 / 143 | 收到 SIGINT / SIGTERM，已清理 |

`--json` 时，stdout 只有一个对象 `{ok, exitCode, command, error: {code, message, hint} | null, outputs, runJson, warnings, …}`，各命令另带自己的字段：run-tests 带 `summary`、`suites`，check-all 带 `steps`，smoke-render 带 `phases`。供人看的进度一律写到 stderr。`--report <文件>` 把同一个对象另存一份，CI 会把它上传为工件。

在 GitHub Actions 里（`GITHUB_ACTIONS=true`），失败的测试与检查会写成注解，汇总表写进 job summary。

## 已知问题与隔离项

| 现象 | 影响 | 负责的工作包 | 处理与解除条件 |
|---|---|---|---|
| `engine/look/gpu.test.mjs` 的「R35 墨线：宽线…」在 SwiftShader 下要 60 秒以上（3840×2080 再 2 倍超采样），超过测试里 `page.goto` 的 30 秒默认时限 | render (tests-rest) 一路的全部测试一步 | 引擎九层（engine/look） | ci.yml 里用 `--skip-grep "R35 墨线：宽线"` 隔离。测试按软件渲染缩小尺寸或放宽时限后，删掉这个参数。GPU 上照常运行 |
