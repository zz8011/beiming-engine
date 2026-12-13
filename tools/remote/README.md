# tools/remote · 控制机与工作站

> 读者｜要让另一台机器（通常是 Windows RTX 工作站）按指定提交出片的人与 agent　状态｜生效；本机目录传输（`--transport local`）在 macOS 上端到端实测过（远端建环境、自检、按提交渲静帧并取回，取回的静帧与本地渲染逐字节相同），ssh 传输与 Windows 远端待在工作站上实测　依据｜加固计划 GAP-09；退出码与 `--json` 信封遵守仓库统一约定

控制机上一条命令：把指定提交发到工作站 → 在那里建独立工作树、拿整机锁、按该提交的锁文件建环境 → 运行命令（日志实时转回）→ 取回产物并逐个核对 sha256 → 清理。工作站只需要 OpenSSH 服务、git 和 Node 22 以上，其余由 `beiming setup` 按该提交建好。

## 命令

```bash
node tools/remote/cli.mjs machines                                   # 列出机器档案
node tools/remote/cli.mjs check   rtx                                # 连得上吗、远端 Node / git / 显卡
node tools/remote/cli.mjs setup   rtx [--commit <提交>]              # 按该提交的锁文件在远端建环境
node tools/remote/cli.mjs doctor  rtx [--route a] [--gpu required]   # 远端环境自检，报告随运行记录取回
node tools/remote/cli.mjs render  rtx films/<名> [--commit <提交>] [--profile <档位>]
node tools/remote/cli.mjs run     rtx [--fetch <路径或模式>]… -- <远端命令…>
node tools/remote/cli.mjs compare <左运行记录.json> <右运行记录.json>
node tools/remote/cli.mjs cleanup rtx [--run <run-id>] [--all]
```

| 选项 | 作用 |
|---|---|
| `--commit <提交>` | 在远端运行哪个提交，默认 `HEAD`。工作区有未提交的改动时拒绝（远端只能拿到已提交的内容），确实只想用已提交版本时加 `--allow-dirty` |
| `--no-setup` | 不在远端跑 setup（提交早于环境工具时用，环境靠机器档案的 `env`） |
| `--wait <秒>` | 槽位被占时排队等待；默认不等，直接退出 5 |
| `--keep` | 保留远端工作树，排查问题用；之后 `cleanup` |
| `--fetch <路径或模式>` | 额外取回的文件，可写目录、`out/*.mp4`、`out/**/report.json`；命令的 `--json` 信封里列出的 `outputs` 会自动取回 |
| `--dest <目录>` | 产物放在本地哪里。`render` 默认按原路径放回仓库（`films/<名>/out/…`）；`run` 默认 `out/remote/<机器>/<run-id>/` |
| `--ssh <目标> --shell posix\|powershell --root <远端目录> --transport ssh\|local` | 不用档案，临时给出一台机器（机器名写 `adhoc`） |
| `--json` | stdout 只输出一个对象（统一信封）；日志走 stderr |

`render` 在远端运行 `node tools/film/cli.mjs build films/<名> --json`，所以要求该提交里有统一出片命令；没有时退出 3，可以改用 `run … -- <出片命令>` 加 `--fetch`。

退出码：远端命令的退出码原样返回；0 成功；2 用法错误；3 连不上、远端缺工具或缺环境；5 远端槽位被占；1 传输或哈希核对失败；130 / 143 中断（远端随即停止并清理）。

## 双机交付清单

让两台机器用同一完整 Git 提交和同一命令各运行一次。作业把交付物写到固定的工作树相对路径，通过 C2 信封的 `outputs` 声明产物，或用 `--fetch` 取回。用两次命令的 `runJson` 对照：

```sh
node tools/remote/cli.mjs compare out/remote/mac/<run-id>.json out/remote/linux/<run-id>.json --json
```

两边须是不同主机上的成功运行，取回清单须完整且非空。比较时逐件重算本地产物的 SHA-256 和字节数。默认在各记录旁的 `<run-id>/` 目录读取产物。用过 `run --dest`、`render` 默认原路径取回，或归档到其他位置时，用 `--left-root <目录>` 和 `--right-root <目录>` 指定对应的产物根目录。

- `--mode strict` 是默认规则。交付物的相对路径、类型、字节数和 SHA-256 均须相同。
- `--mode inventory` 核对相对路径和 C2 声明的产物类型。报告列出两边的 SHA-256、字节数和内容不同项。
- `--mode tolerance` 在保持同提交、同命令、异主机、清单一致与双边磁盘 SHA-256 验签的基础上，对字节不同的媒体产物按容差验收：
  - 视频（`.mp4`、`.mov`、`.mkv`、`.webm`）：用 `ffprobe` 核对视频编码、分辨率、帧率、帧数、像素格式、色彩标签（若存在）、音轨规格及音频有无，核对时长差 `<= --max-duration-diff`（默认 `0.05` 秒），再用 `ffmpeg` 测视频平均 PSNR `>= --min-psnr`（默认 `40` dB，支持 `inf`）；双方均有音轨时用 `ebur128` 测积分响度差 `<= --max-lufs-diff`（默认 `0.5` LUFS）与真峰值差 `<= --max-peak-diff`（默认 `0.5` dB）。
  - 音频（`.wav`、`.flac`、`.aac`、`.m4a`）：核对编码、采样率、声道数、时长差与 `ebur128` 积分响度及真峰值容差。
  - 图像（`.png`、`.jpg`、`.jpeg`、`.webp`）：核对宽高与 PSNR `>= --min-psnr`。
  - 非媒体文件（`.json`、`.txt` 等）：默认仍须逐字节一致（否则报 `non-media-diff` 并退出 4），仅接口层显式传入 `allowDiffPaths` 时豁免。

```sh
node tools/remote/cli.mjs compare out/remote/mac/<run-id>.json out/remote/linux/<run-id>.json --mode tolerance --min-psnr 40 --max-lufs-diff 0.5 --max-peak-diff 0.5 --max-duration-diff 0.05 --json
```

符合所选规则时退出 0，记录或产物核对失败、清单不符、严格模式下字节不同或容差超限均退出 4。容差模式缺少 `ffmpeg` / `ffprobe` 退出 3，用法错误退出 2。比较离线进行，摘要只包含平台、架构、传输类型、运行号与量化指标，不回显主机名、机器档案名、本机路径或原始命令参数。

## 机器档案

放在仓库外：`BEIMING_MACHINES` 指定的文件；未设时 `$XDG_CONFIG_HOME/beiming/machines.json`；再未设时 `~/.config/beiming/machines.json`。主机名、账号、盘符只写在这里，不进仓库。

```json
{
  "machines": {
    "rtx": {
      "ssh": "<用户>@<主机，或本机 ssh 配置里的 Host 别名>",
      "shell": "powershell",
      "root": "<盘符>:/beiming-remote",
      "node": "node",
      "git": "git",
      "env": { "BEIMING_ANGLE": "vulkan" },
      "slots": 1
    },
    "linux-gpu": { "ssh": "<用户>@<主机>", "shell": "posix", "root": "/srv/beiming-remote", "env": { "BEIMING_ANGLE": "vulkan" } }
  }
}
```

| 字段 | 说明 |
|---|---|
| `transport` | `ssh`（默认）或 `local`（同一台机器上的另一个目录，测试与单机用） |
| `ssh` | ssh 目标。只支持密钥登录（`BatchMode=yes`），不会弹出密码提示 |
| `sshOptions` | 可选，原样加在 ssh / scp 前面，例如 `["-p", "2222"]` |
| `shell` | 远端的登录环境：`powershell`（Windows）或 `posix`（macOS / Linux）。Windows 上命令用 `powershell -EncodedCommand` 传过去，OpenSSH 的默认 shell 是 cmd 还是 PowerShell 都能用 |
| `root` | 远端工作根目录，只能用 ASCII 字母、数字与 `_ : / \ . -`，不能有空格或中文。缓存仓库、运行目录、锁、共享的 Python 环境都在这里 |
| `node`、`git` | 远端命令名或完整路径。非交互 ssh 会话的 PATH 常常比桌面终端短，找不到时写完整路径 |
| `env` | 远端运行时附加的环境变量（例如 `BEIMING_ANGLE`） |
| `slots` | 这台机器同时允许几个远程任务，默认 1 |

## 工作站的一次性准备（Windows）

在工作站上以管理员身份打开 PowerShell：

```powershell
Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0
Start-Service sshd
Set-Service -Name sshd -StartupType Automatic
winget install --id OpenJS.NodeJS.LTS -e
winget install --id Git.Git -e
```

然后把控制机的公钥（例如控制机家目录下 `.ssh/id_ed25519.pub` 的内容）加到工作站上该账号用户目录下的 `.ssh\authorized_keys`；管理员账号要加到 `C:\ProgramData\ssh\administrators_authorized_keys`。回到控制机确认：

```bash
ssh -o BatchMode=yes <用户>@<主机> node --version
node tools/remote/cli.mjs check rtx
```

FFmpeg、uv、显卡驱动按 [RTX 工作站](../../docs/RTX工作站.md)第 1 节装好；Python 不用装，setup 会用 uv 取 3.12。

## 工作站上的布局

```
<root>/
  repo.git/                缓存的裸仓库，按提交保存 refs/beiming/<sha>。第一次收完整历史（2026-11 约 180 MiB），之后只收增量
  runs/<run-id>/           每次运行一个独立工作树，结束后删除（--keep 时保留）
  runs/<run-id>.json       远端的运行记录
  locks/slot-<n>.json      整机槽位锁（持有者进程已不在时自动接管）
  deps/venv-<锁文件哈希>/   按 requirements.lock 的哈希共享的 Python 环境
  bin/agent-<哈希>.mjs      控制机每次上传的远端 agent（只用 Node 内置模块与 git）
```

run-id 形如 `20261110-153012-<短提交>-<随机>`。长期不用的运行目录：`node tools/remote/cli.mjs cleanup rtx` 删除 7 天以前的、没有被锁住的；`--all` 删除全部没被锁住的。

## 可靠性约定

- **按提交运行**：远端只拿到已提交的内容，并且检出的是确切的提交号，不是分支名；运行记录写明提交号与机器指纹（主机名、系统、CPU、内存、Node、git、显卡与驱动）。
- **取回即核对**：每个文件取回后重算 sha256，与远端记录的值不同就删掉本地副本并退出 1；本地已有同名但内容不同的文件不覆盖。
- **中断即清理，用量不丢**：控制机退出、按 Ctrl+C 或 ssh 断开时，远端 agent 发现 stdin 被关闭，POSIX 上先对远端命令的进程组发中断、Windows 上对 Node 直连渲染器先经 IPC 发 `{ type: 'stop' }`，最多等 5 秒让它写出 `BEIMING_USAGE_RECEIPT` 与带用量的信封，超时仍未退出再结束整棵子进程树（Windows 走 `taskkill /T /F`）；照常写运行记录（已用耗时、回执与命令信封里的 `cost`），删除本次工作树、释放锁，退出 130。控制机最多等 agent 15 秒，把运行记录写到本机，中断信封带 `runJson` 与 `remote.runId`；没拿到运行记录（agent 没写成、超时、本机写失败）时 `runJson` 为 null，错误说明写明这一轮用量未知。
- **开跑即告知**：拿到运行编号后立即在 stderr 单独打一行 JSON `{"event":"remote.run-started","runJson":"out/remote/<机器>/<run-id>.json","remote":{"runId":…,"machine":…}}`，调用方据此在中途就知道去哪找运行记录。
- **用量与产物清单独立回执**：远端代理为每次运行在工作树之外分配独立用量回执 `runs/<run-id>.usage.json`（`BEIMING_USAGE_RECEIPT`）与独立产物清单 `runs/<run-id>.outputs.json`（`BEIMING_OUTPUTS_MANIFEST`），两者均不落在工作树内，既不触发工作树修改检查，也不会随清理工作树丢失。渲染器与出片编排收尾时通过独占临时文件（`wx`）原子写入定稿回执（含 `cost`、`costGap`、`partialCost` 与截断上限内的 `usageRecords`），命令行库同步原子写出完整 `outputs` 清单。对于所有已知渲染入口（含 `package.json` 全部出帧/出片脚本与各路线直连入口），代理与 `record` 补账升级均强制要求有效定稿独立回执——即使退出码 0 且 stdout 带 `data.cost`，缺回执或未定稿也一律标 `incomplete`（`receipt-missing` / `receipt-not-final`）进待补账，仅将 stdout 证据保留进 `partialCost` 供复核；作业系统进待补账时也会把 `partialCost` / `usageRecords` 保留进 `pendingSettlement.recover`，确保工作树删掉后核账证据不丢且核账只结算一次。当标准输出超过 1 MiB 被截断时记 `stdoutTruncated: true`：只要独立产物清单有效仍完整取回并逐项核对 sha256；若既无完整信封又缺有效独立产物清单，记 `outputsUnverifiable: true`，控制机绝不把空清单当成已取回，直接返回取回失败并**保留远端工作树**。本轮的绑定靠每次独立的工作树、独立回执文件和独立的输出管道。
- **用量完整与否**：运行记录顶层和命令行信封的 `remote` 里都有 `usage`（`complete` / `incomplete`）与 `usageGaps`。能判成完整的只有下表三条路径，其余一律 `incomplete`：

| 路径 | 谁判 | 条件 | 本轮的运行编号怎么核验 |
|---|---|---|---|
| 正常成功、有用量 | 代理 `usageVerdict` | 已知渲染入口必须有有效定稿独立回执（非渲染命令可回退完整信封）交回能用的 `cost`（显卡秒已知；空对象不算），且无 `costGap`；整棵进程树已确认清空 | 运行记录的 `runId` 由代理按本轮写入；命令行只认 `runId` 等于本轮的记录；作业系统按登记的运行编号核对记录（不符报 `remote.run-mismatch` 并进待补账） |
| 正常成功、无用量 | 代理 `usageVerdict` | 非渲染命令以退出码 0 结束、没被中断、stdout 未截断且没有声明 `costGap`（按耗时结算、显卡秒记未知）；已知渲染命令若缺少有效定稿回执则不得走此路径；整棵进程树已确认清空 | 同上 |
| 确认未启动 | 命令行 `notStartedReceipt` | 远端命令确定没开跑：槽位被占、setup 失败、开跑前或传代码包时被中断；信封带 `remote.receipt`（`status: not-started`、`runId`、`instance`），没有运行记录 | 作业系统只认回执里的运行编号等于本轮登记的、作业实例等于本轮的；对不上一律待补账 |

  `usageGaps` 的取值：`no-cost`（没交回能用的用量）加上退出的情形 `interrupted`、`exit-nonzero`、`exit-signal`、`exit-unknown`（Windows 没有信号终止，进程被强制结束时是普通的非零退出码，记成 `exit-nonzero`）、证据缺口 `envelope-truncated`（stdout 超过 1 MiB 截断且无有效回执）、`receipt-missing` / `receipt-not-final`（渲染命令缺有效定稿回执）或命令显式声明的缺口 `cost-gap:<原因>`（即使退出码 0 也标 `incomplete`、进待补账）；清理的情形 `cleanup-tree-alive`（正常结束后还有后代在跑）、`cleanup-incomplete`（强杀后没清空）、`cleanup-unconfirmed`（确认不了）、`cleanup-untracked`（这个平台确认不了整棵树）；信封里另有 `no-run-record`（没拿到运行记录）。并发调用 `fetch` / `record` 刷新同一运行记录时，远端代理按 `run-id` 加独占锁并用 `wx` 临时文件原子改名，锁超时未持锁时严禁无锁写回（仅只读返回最新记录），且已为 `complete` 的记录不会被旧快照回退覆盖。
- **按整棵进程树收尾**：Linux 上远端命令跑在一个子进程回收者小壳里（工作站上的 `python3` 标准库调 `prctl(PR_SET_CHILD_SUBREAPER)`）：命令的后代不论另开进程组还是另开会话，首领退出后都挂到小壳下，小壳按 `/proc` 的父子关系从自己往下数整棵树，树空了才退出。中断时先对进程组发中断，宽限期满请小壳强杀整棵树；正常结束时不强杀，等 1 秒，还有后代在跑就记 `cleanup-tree-alive`，槽位的持有者换成小壳，后代都退出、小壳退出后槽位才放（这期间 `remote cleanup` 也不删它的工作树）。僵尸不算活着（不带 init 的容器里退出的小壳会一直留着僵尸）。没有 `python3`、`prctl` 不可用、macOS 与 Windows 上只能盯首领的进程组，用量一律标不完整（`cleanup-untracked`）。用量结算目前只在 Linux 工作站上能做到完整，其它平台的远程作业会一直停在待补账，这是有意的。只按本次起的进程、进程组或经确认归属的后代发信号，不按名字找进程。
- **断线不丢记录**：控制机被强杀、日志管道断开时，agent 停止转发日志但不退出，照常写运行记录、完成清理；本机记录已写好（产物已核对、正在等远端清理）时被中断，只补 `controllerInterrupted`，先独占写临时文件再改名，不截断交付清单。远端命令已经跑完、还没轮到清理就被中断时：按目标根目录下的完整相对路径逐项核对，产物全部取回并核对通过了，控制机限时（8 秒）补做远端清理；还有没取回的产物就整个保留这次的运行目录（信封 `remote.kept: true`），之后 `node tools/remote/cli.mjs fetch <机器> --run <run-id>` 取回、核对，再 `cleanup`。产物没取全或核对不过时，正常结束也不清远端。
- **取回不留半个文件**：每个产物先在目标目录下独占建一个带随机后缀的临时文件（`wx`），下到这里、sha256 核对通过才改名成正式文件名；核对不过、传输失败或中途被中断，只删本次建的临时文件，不碰目录里已有的同名 `.part` 文件。本机缺运行记录、记录不完整或产物缺失时，`node tools/remote/cli.mjs fetch <机器> --run <run-id>` 先把从工作站取到的用量记录原子写盘（作业系统补账时会自动调一次，哪怕后续产物传输失败或超时也能结算），再取回产物并补写核验清单；远端工作树已清理且本机缺件时保留用量记录，仅把本轮核对通过且实际存在的文件列入 `outputs` 并返回非 0 退出码。
- **不留后门**：远端不常驻任何服务，不开端口；agent 每次随命令上传、按内容哈希命名。
- **参数不经 shell 拼接**：所有参数先编码成 base64url 的 JSON 令牌再传给远端 agent，令牌里只有 `[A-Za-z0-9_-]`，任何 shell 都不会改写它。

## 本机试跑

不需要第二台机器，用 `local` 传输在本机另一个目录里走一遍全流程：

```bash
node tools/remote/cli.mjs run adhoc --transport local --root "$HOME/beiming-remote-test" --no-setup --fetch out/hello.txt -- node -e "require('fs').mkdirSync('out',{recursive:true});require('fs').writeFileSync('out/hello.txt','hi')"
```

```powershell
node tools/remote/cli.mjs run adhoc --transport local --root "$HOME/beiming-remote-test" --no-setup --fetch out/hello.txt -- node -e "require('fs').mkdirSync('out',{recursive:true});require('fs').writeFileSync('out/hello.txt','hi')"
```

取回的文件在 `out/remote/adhoc/<run-id>/out/hello.txt`，运行记录在 `out/remote/adhoc/<run-id>.json`。
