# B 路线的外置网格整备工具（cond）使用边界

读者｜用 `engine/native/cond-cli.mjs`、在 `film.json` 里写 `native.models[].condition`、跑 `npm run eval:stress -- --cond-pipe` 的人与 agent，以及写对外材料的人　状态｜实验（2026-12-07）　依据｜决定 D03、D04 的同一口径；issue #517 第 5 节

**一句话**：`cond` 调用的是一个第三方的命令行网格整备工具，许可是它自带的「beiming-hull Source Available License」，**不是 MIT，也不是 Apache**。我们只把它当外部命令行工具，在自己的机器上调用；仓库里不放它的任何源码、二进制与 `.wasm`。

## 上游与固定版本

| 项 | 值 |
|---|---|
| 上游 | beiming-hullyeah（工具自报的名字）；没有公开发行页，源码由使用方自行取得 |
| 许可 | beiming-hull Source Available License（标识 `LicenseRef-beiming-hull`）；原文以工具源码所附的 `LICENSE` 为准 |
| 实际运行的版本 | `0.4.0`（来源提交 `edf53bb`） |
| 工具在哪 | 不随本仓库分发；每台机器从取得许可的源码自行构建，用环境变量 `BNE_COND_BIN` 指向可执行文件 |
| 锁定记录 | [engine/native/cond-cli.lock.json](../../engine/native/cond-cli.lock.json)（版本、来源提交、实测到哪一步） |

## 允许（我们正在做的）

- 在自己的机器与工作站上调用它整备自己的模型：`npm run b:cond -- run <输入> --out <输出.glb> --pipe '<管线代码>'`，或在 `film.json` 的外部模型条目上写 `condition`，由 `npm run b:prepare` 在拷进 `media/` 之前调用；也可以用 `npm run eval:stress -- --count <个数> --cond-pipe '<管线代码>'` 让同一批生成的网格各过一遍工具，和纯 JS 整备链对照（只在本机跑、结果只记错误码）。
- 交付成片：交付物是用整备后的模型渲染出来的影片文件；所用模型各自保留原来的条款。
- 读公开的算法论文后自己实现同类功能，按 MIT 发布（不看它的源码）。

## 不允许

- 把它的源码（`.rs`、`Cargo.toml`、`Cargo.lock`）或文档原文复制、改写进本仓库。许可第 2 条要求它的源码保持原许可、不得改用与之冲突的许可标识；本仓库没有单独声明的文件一律按 MIT 标注（`REUSE.toml` 的兜底条目），它的文件放进来就会被标成 MIT。仓库的合规扫描（`comp.fsl-boundary`）按文件类型拦没有登记过的 `.rs`、`Cargo.toml`、`Cargo.lock`，文件名带上游名的由 `core.upstream-names` 拦；改写进别的语言的代码和文档原文它们认不出，靠人守。
- 把它的二进制或 `.wasm` 放进仓库，或随仓库分发（这一条没有自动检查，靠人守）。
- 用上游项目名给我方的文件、目录、命令、环境变量命名（D04）；我方一律叫 cond。

## 适配器替你守住的几件事

- **版本核对**：`BNE_COND_BIN` 报的版本与锁文件不同就拒绝运行（退出码 3）；确认过新版本后可用 `BNE_ALLOW_VERSION` 临时放行。自行构建的可执行文件哈希随工具链变化，所以锁里不记哈希，只记版本与来源提交。核对版本要先运行它的 `--version`，这一步防的是拿错版本，不防被换过的程序：`BNE_COND_BIN` 只能指向你自己构建、信得过的那一份。
- **断言没过不留半成品**：工具在严格模式下断言没过会回滚并以它自己的退出码 3 结束。适配器把它改报成退出码 4（本仓库的 3 专指「缺外部环境」），不写输出文件，并把没通过的那一版的指标放进 `--json` 结果的 `data.candidate`，方便看差在哪。
- **输出先检查再落位**：工具的输出先写进输出目录下本次运行自己新建的临时目录（名字以 `.cond-` 开头），通过 GLB 结构检查后才改名成目标文件；不管成不成，结束时只删这个临时目录，目录里别的文件一概不碰，目标位置在检查通过前保持原样。
- **不原地覆盖源文件**：输出和输入是同一个文件时直接拒绝（退出码 2），包括经目录链接绕到同一个文件的写法；`film.json` 里把 `from` 写成 `media/` 下与 `to` 同名的文件就属于这种情况。
- **量化输出默认关**：只有显式加 `--allow-quantized`（或 `condition.allowQuantized: true`）才让工具输出带 `KHR_mesh_quantization` 的 GLB；其他情况下 GLB 检查照旧拒收任何必需扩展，条目的 `validate` 里另写扩展名单也不算数。下游渲染器是否认这种 GLB 要先在实机上确认。

## 要留意的

- 升级版本前先重读新版本的 `LICENSE`，同一提交里更新锁文件与本页。
- 条款里没有单列的情形按最保守的理解处理：不做。本页是我们的理解，不是法律意见。
- 工具的批处理子命令对单个文件是直接写出、不经临时文件的，适配器没有接它；要批量处理就逐个文件调用 `run`。
- 进程被强行杀掉（比如 Windows 上出片被取消时整组结束进程）来不及清理，输出目录里会留下一个 `.cond-` 开头的临时目录，可以直接删。
- `npm run film -- build` 的素材准备缓存认工具文件本身：换了 `BNE_COND_BIN` 指向的可执行文件，用了 `condition` 的作品会重新整备。

相关：[rt-boundary.md](rt-boundary.md)（B 路线光追外部后端的边界）、[fsl-boundary.md](fsl-boundary.md)、[授权登记](register.md) 的 R20、[THIRD-PARTY.md](../../THIRD-PARTY.md) 第 1 节。
