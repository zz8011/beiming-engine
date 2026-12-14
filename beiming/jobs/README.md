# 作业

管理作业调度、缓存、资产库和账本。

通过契约接收协议组件的作业请求、交接作业输入与产物。

业务契约：[片子描述](../kernel/contracts/film/CONTRACT.md)（作业输入）、[锁文件](../kernel/contracts/lock/CONTRACT.md)（种子、版本与哈希，缓存与复跑按它对齐）。

通用约定见[契约目录](../kernel/contracts/)、[契约写法约定](../kernel/contracts/CONVENTIONS.md)和[目录归属契约](../kernel/contracts/ownership/CONTRACT.md)。

字段口径、示例代码与锁时序见 [DETAILS.md](DETAILS.md)。

## 接口索引

统一出口是 `index.mjs`。

| 模块 | 导出 | 用途 |
|---|---|---|
| `workspace.mjs` | `openWorkspace` | 修订提交、内容寻址快照、中间产物回收 |
| `scheduler.mjs` | `Scheduler` | 显存预算调度与抢占（[道](DETAILS.md#调度器的道)） |
| `queue.mjs` | `loadQueue`、`replayJob` | 持久化作业队列，到终态自动记账 |
| `ledger.mjs` | `appendJobLedger`、`readJobLedger`、`normalizeLedgerEntry`、`summarizeJobLedger`、`quoteFromDraft`、`measureDiskBytes` | 六维成本账本与草稿报价 |
| `cache.mjs` | `computeFrameCacheKey`、`canonicalJson`、`openShotCache`、`renderShotsWithCache`、`checkCacheSeams` | 镜头帧缓存（A16） |
| `sandbox.mjs` | `runInWorkspaceSandbox`、`enforceAuthorMode`、`WarmProcessPool` 等 | 工作区沙箱（A13） |
| `watchdog.mjs` | `runWithWatchdog`、`createJobWatchdog`、`killProcessTree` 等 | 看门狗（A14） |
| `remote.mjs` | `planRemoteDispatch`、`verifyRemoteArtifacts`、`dispatchRemoteJob`、`createRemoteJobHandler` | 多机远程派发（A18） |
| `sandbox-redteam.mjs` | `runSandboxRedTeam`、`formatRedTeamReport`（不经 `index.mjs`） | 红队实测 |

## 作业成本账本

作业每一轮到终态，队列往工作区的 `jobs/ledger.jsonl` 追加一行 `job-ledger/0.1`：墙钟、显卡秒（`gpuKnown` 标明是不是实测）、分档 token、渲帧数、交付帧数、磁盘字节。同一个作业实例的同一轮只记一次，`replay` 记新行。账本不进快照。记账失败不扣住作业，原因写在终态事件的 `ledgerError`。执行器用返回值或错误上的 `cost` 回报成本。停下之后报不上来的轮次先标待补账，到了补记一次（[细则](DETAILS.md#停止路径上的结算与待补账)）。

## 镜头帧缓存（A16）

每帧 sha256 键按 04 §10 六项计算（本镜头规范化 JSON、实际加载文件哈希、`tracks` 哈希、所用卡三段版本与实现哈希、帧源/运行时/显卡驱动、档位/采样/尺寸/局部帧号/`sub`），缺项或类型不对直接抛错。

- `openShotCache(dir)` 返回 `{ root, get, put, invalidateShot, prune }`。文件头与颜色层原子替换，读回各验 sha256，坏帧按未命中。
- `renderShotsWithCache`：命中不调 `renderFrame`，交付前查 `run.ok` 且只用 `colorSha256` 一致的读回字节；`checkCacheSeams` 在 `tolerance` 档查写入轮次交界尖峰；重复性与重建测试每次用独立空缓存目录。
- 维护约定：① 命中读取不要求写权限，`get` 不进锁；② 拿不到 `.cache.lock` 不发布也不删除（超时 `ETIMEDOUT`）；③ 锁与暂存目录按 UUID 凭据认主回收，细则见 [DETAILS.md](DETAILS.md)。

## 工作区沙箱（A13）

`runInWorkspaceSandbox` 先过 U8 守卫（`mode: 'cards-data'`、无 `entry`、安全相对路径），再以无网络、根只读、非 root、白名单环境变量运行，只挂本工作区与只读引擎目录，超时或退出后回收后代进程。后端只认 `oci`、`darwin-seatbelt`、`portable`（需 `allowDegraded: true`）。红队：`node beiming/jobs/sandbox-redteam.mjs`，全拦才 exit 0。

## 配额看门狗（A14）

`runWithWatchdog` 拿调度器租约跑任务，越线强杀受管进程树再还租约：单帧超时、着色器挂起或 GPU 丢失、显存超限、工作区磁盘超限（不跟符号链接）。出帧放在受管子进程里。错误码、配额键与探针见 [DETAILS.md](DETAILS.md)。

## 多机远程派发（A18）

`remote.mjs` 不导入 `beiming/` 之外的模块，由调用方注入 `runner` 或显式 `cliPath`：`planRemoteDispatch` 校验机器标识、40 位提交号、命令 argv 与安全相对路径并生成无 shell 参数；`verifyRemoteArtifacts` 经 `lstat`、`realpathSync` 与 `O_NOFOLLOW` 重算磁盘 SHA-256；`dispatchRemoteJob` 与 `createRemoteJobHandler` 接入 `loadQueue`，失败或验签不通过均判作业失败并把远端成本记入 `ledger.jsonl`；超时与取消清理整棵进程树。细则见 [DETAILS.md](DETAILS.md#多机远程派发a18)。

## 自检

从仓库根目录运行：

```sh
node --test "beiming/jobs/*.test.mjs"       # 全部
node --test beiming/jobs/remote.test.mjs    # 单跑一份：jobs、ledger、cache、sandbox、watchdog、remote
```

这里是作业层的缓存核。
