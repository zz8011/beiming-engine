# 作业：细则

[README.md](README.md) 是接口索引与维护约定；这里放字段口径、示例代码、沙箱隔离细则与锁时序。自检命令见 README。

## 作业成本账本

队列里的作业每一轮到终态（`succeeded`、`failed`、`stopped`、`canceled`）时，`queue.mjs` 自动往工作区的 `jobs/ledger.jsonl` 追加一行 `job-ledger/0.1`，不用调用方自己记：

| 字段 | 含义 |
|---|---|
| `seq` | 账本内严格递增的行号，跨进程追加也不重号 |
| `instance`、`jobId`、`attempt`、`kind`、`handler`、`rev`、`status` | 哪个作业实例（升级前建的作业没有）的第几轮、作业类型、执行器、修订号（未提交快照没有 `rev`）、终态 |
| `wallMs` | 这一轮的墙钟毫秒 |
| `gpuSeconds`、`gpuKnown` | 显卡秒，以及它是不是实测 |
| `tokensByTier`、`totalTokens` | 按 fable / opus / sonnet / haiku / other 档位分的 token 与合计 |
| `renderedFrames`、`deliveredFrames` | 渲帧数、交付帧数 |
| `diskBytes` | 收尾时工作区里常规文件的字节数 |

- **位置**：`jobs/` 不属于作品输入，账本不进快照、不改快照哈希。旁边的 `ledger.jsonl.lock` 是写入锁，记账完就删。
- **磁盘采样**在清理本轮中间产物前完成。`measureDiskBytes(dir)` 要求调用方传入可信根目录，跳过符号链接和根目录下的 `cache/`；更深层的同名目录照常计量。历史帧缓存不会抬高本次报价。账本锁短时繁忙（包括 Windows 正在删除锁文件）时退避重试，父目录消失等错误仍会报告。汇总对磁盘取峰值 `maxDiskBytes`，对其余成本求和。
- **崩溃恢复**以原子落盘的 `job.json` 终态事件为准（WAL）。事件先保存这一轮的成本，随后队列追加账本。`queue.readLedger()`、`queue.summarizeLedger()`、`queue.replay(id)` 和显式调用 `queue.reconcileLedger()` 都会按 `(instance, jobId, attempt)` 补齐已有结算载荷的缺行（归档目录里的旧实例也扫）。旧作业缺少载荷时保留原有记录。
- **执行器怎么回报**：成功时在返回值里带 `cost`，失败时把 `cost` 挂在抛出的错误上（`throw Object.assign(new Error('渲染失败'), { cost })`）。`cost` 可以有 `gpuSeconds` 或 `frameMetas`（每帧 `timing.renderMs`，两样都给时用 `gpuSeconds`）、`tokensByTier`、`renderedFrames`、`deliveredFrames`，也可以用 `wallMs`、`diskBytes` 覆盖队列自己的实测。没回报的维度记 0。
- **`gpuKnown` 口径**：回报了 `gpuSeconds` 或 `frameMetas` 是 `true`；都没回报时 `gpuSeconds` 记 0、`gpuKnown` 是 `false`，表示「没有实测」而不是「没用显卡」。汇总里的 `gpuUnknownRows` 不为 0 时，显卡秒合计只是下限。`beiming/api/` 的执行器目前不回报 `cost`，它们的行就是这种情况，显卡秒仍在旧 API 账本里。
- **幂等与新轮次**：同一个 `(instance, jobId, attempt)` 只记一次（同名作业的两代实例各记各的），重复结算（崩溃后重放、调用方重试）读回已有的那一行，不再追加。`queue.replay(id)` 开的是新一轮，`attempt` 加一，确实又花了一次钱，所以记新行。排队中取消、重放时补记的中断也各记一行，没有执行时间的墙钟是 0。
- **记账失败**时作业照常到终态，终态事件用 `ledgerError` 记录原因。执行器省略 `cost` 或传 `undefined` 均按缺省成本结算。显式 `null`、`Map` 等非法 `cost` 或非法 `tokensByTier` 会使本轮无法结算。账本故障不阻止 `replay` 执行新轮次；读账、汇总和显式补账仍会报错。若成本有效但追加时遇到账本损坏或等锁超时，载荷保留，故障排除后可自动补账。`ledgerError` 是当时的诊断，不代表现在仍缺行。
- **坏数据**：写入与读回过同一套校验。坏入参不落盘；读到坏行（不是合法 JSON、缺字段、字符串型数字、未知档位）报「第 N 行损坏」，N 是文件里的物理行号。
- **旧 API 账本**：已删除的旧 HTTP 接口写的 `<数据目录>/meta/<片子>.ledger.jsonl` 是另一种行。默认严格模式不认它；用 `readJobLedger(file, { allowLegacyApiRows: true })`（`summarizeJobLedger` 同样接这个选项）读时，作业终态行映射成同样的六维并标 `legacyApiRow: true`，请求流水行与钩子行跳过。旧行的 token 不分档，`tokens` 与 `modelTokens` 都归进 `other`；没有的维度（交付帧数、磁盘字节）是 0。

### 停止路径上的结算与待补账

原则：已经发生的用量宁可晚记，不可少记或多记。拿不准的时候不写零用量的行，而是把这一轮标成「待补账」并在 `job.json` 里留下可查的记录。

**作业实例**

作业号可以重复：作业目录被改名归档（例如 `jobs/job-1.old`）之后，可以再建一个同名作业，两代都从第 1 轮开始。所以凡是「这一轮是谁的」的判断都不能只靠作业号、轮次和路径，而要带上作业实例：

- **怎么生成**：`enqueue` 在 `jobs/instance.seq` 的文件锁里取下一个序号 `n`，实例写成 `<n>-<sha256("<作业号>\n<n>") 的前 8 位十六进制>`，写进作业记录的 `instance`。不读墙钟、不用随机数：序号文件丢了，就从全部作业记录（含归档目录）和账本里已用过的最大序号接着往上数，不会撞到旧实例。
- **带着它的**：账本行的 `instance`（去重键是 `(instance, jobId, attempt)`）、待补账事件的 `key`（`<instance>:<轮次>`）、找回标识（落盘时由队列补上 `instance` 与 `attempt`，找回前先核对它与作业的实例一致）、中间产物目录 `intermediate/<作业号>/<实例>/attempt-<轮次>` 与收尾清理、草稿报价取的账本行。
- **扫描**：补账、读账、汇总扫 `jobs/` 下所有带 `job.json` 的子目录，按记录内容认作业号与实例，不看目录名（归档成 `job-1.old`、`job-1-old` 都认得），归档目录里旧实例的待补账、缺行照样补；认不出的记录跳过并计数，读账不因它一直报错，汇总报 `unreadableJobRecords` 并标明不完整。`listJobs()` 仍只列当前名下的作业。
- **旧盘面**：升级前建的作业记录里没有 `instance`，按「旧实例」读：账本键、中间产物目录、待补账键都沿用原来的口径（不带实例），同名旧作业之间的行为与升级前一样，升级本身不改任何已有的行。新作业的键都带实例，不会与旧行相撞。

**唯一结算入口**

一轮作业的用量只在一个地方定案：`queue.mjs` 的 `applyReport`。正常结束、取消、抢占、超时、宽限期耗尽、晚到的回报、读账时找回、崩溃后重放，全部把「这一轮报上来的东西」交给它，由它决定写账本行、进待补账还是记 `ledgerError`；账本只经 `appendRow` 追加（读账时补缺行也走它）。远程派发一侧对应的唯一出口是 `remote.mjs` 的 `usageOf`：派发里任何一个分支（成功、失败、中断信封、超时、取消、宽限期耗尽）结束时都由它把「这一轮用量知道多少」归成 `cost`（最终数）或 `costPending`（不完整），分支自己不再各算各的。有一条结构测试守着这两个唯一出口。

| 这一轮报上来的 | 是否算「远程已开跑」 | 结果 |
|---|---|---|
| `cost`（最终数） | 不论 | 与已收到的 `received` 按字段合并（最终数里有的字段为准，缺的保留已收到的值）后记一行 |
| `costPending: { recover?, received? }` | 不论 | 进待补账；已有待补账就按字段并进去 |
| 什么都没有（返回值、错误上都没有用量） | 是 | 进待补账，**不记零** |
| 什么都没有 | 否 | 按零用量记一行（原有口径：排队中取消、没登记过的执行器） |
| 不合法的 `cost` | 不论 | 记 `ledgerError`，已有的待补账保留 |

「远程已开跑」指：这一轮的 `running` 事件上登记过找回标识（执行器调过 `registerRecovery`）；或者这是旧实例、执行器带 `recoverCost`（升级前开跑的远程轮次盘上没有找回标识，崩溃重放时也按待补账处理）。

**本轮运行编号**：执行器登记的（`onRunRecord`）与回报的（返回值、信封里的 `runId`）都有却不一致，就是冲突：拒绝验收、用量进待补账。没有冲突时，本轮编号取登记的，没有登记取回报的；内联与从路径读的两种运行记录共用这一个校验，只有两样都没有时内联记录才按它自己的编号认。

远程派发一侧 `usageOf` 的规则：命令行连起都没起来（`remote.spawn-failed`）算最终的零；运行记录读得到、提交号对、运行编号与本轮登记或回报的一致，用它（成功分支、失败分支、停止分支都一样）；运行记录路径知道但读不到或编号对不上，进待补账并带上已收到的成本；没有运行记录可等、但执行器显式报了成本，用它；其余（包括命令行自己收到 `SIGINT`、`SIGTERM` 后打印的 `interrupted` 信封）一律进待补账。成功分支的运行记录编号对不上时整轮判失败（`remote.run-mismatch`），因为产物也核验不了。

**用量完整与否只在一处判断**：`remote.mjs` 的 `usageComplete`。远程命令行一侧在运行记录顶层写 `usage`（`complete` 或 `incomplete`）与 `usageGaps`（缺什么，取值见 [tools/remote](../../tools/remote/README.md)「用量完整与否」），信封的 `remote` 上写同样两项。能判成完整的只有三条路径，每条都核对本轮的运行编号：

| 路径 | 谁判 | 条件 | 本轮的运行编号怎么核验 |
|---|---|---|---|
| 正常成功、有用量 | 代理 `usageVerdict` | 命令以退出码 0 结束、没被中断，或交回了能用的 `cost`（显卡秒已知；空对象不算）；整棵进程树已确认清空 | 运行记录的 `runId` 由代理按本轮写入；命令行只认 `runId` 等于本轮的记录；作业系统按登记的运行编号核对记录（不符报 `remote.run-mismatch` 并进待补账） |
| 正常成功、无用量 | 代理 `usageVerdict` | 命令以退出码 0 结束、没被中断（不报 `cost` 也算，按耗时结算、显卡秒记未知）；整棵进程树已确认清空 | 同上 |
| 确认未启动 | 命令行 `notStartedReceipt` | 远端命令确定没开跑：槽位被占、setup 失败、开跑前或传代码包时被中断；信封带 `remote.receipt`（`status: not-started`、`runId`、`instance`），没有运行记录 | 作业系统只认回执里的运行编号等于本轮登记的、作业实例等于本轮的；对不上一律待补账 |

没有运行记录时，除了已整体核验通过的成功（注入的执行函数直接交回用量），只有上表第三行的回执能结算；运行记录不是本轮的（编号不符）直接进待补账，不退回别的结算路。有标记就按标记：任何一处不是 `complete`，这一轮一律进待补账（不论成功与否），不按零结算、也不只按耗时结算，已有的部分作为 `received` 带上。没有标记的旧记录兜底：正常成功收尾的按运行记录结算（显卡秒没回报时照旧记 `gpuKnown: false`）；失败、停下、中断（含开跑后 SSH 断线、只有耗时的中断记录）要有 cost 且显卡秒已知（`gpuSeconds` 或逐帧耗时）才算完整。事后找回时，运行记录与已收到的用量按字段合并后也要过这一关才结算。标明了缺项时，缺项（`usageGaps`）与当时那份运行记录的 SHA-256 摘要一起落进找回标识；之后读账只有读到内容变了、并且标明 `complete` 的运行记录，才算证明缺项已补齐，原封未动的那一份不能结算。

**按字段合并**：最终数里有的字段为准、缺的保留已收到的值；分档 token 逐档合并，后到的只覆盖它实际回报的档位（`ledger.mjs` 的 `mergeUsage`，待补账累积已收到的值也用它）。

**找回标识的登记**：执行器上下文的 `registerRecovery(recover)` 同步写盘；写盘失败直接抛出，远程派发在开跑前登记，登记失败就不派发。这一轮已经进了待补账之后（宽限期耗尽、派发先交回了 `costPending`），后来的登记直接并进待补账的 `recover`；在两者之间（执行器已返回、收尾还没写盘）到的登记先记在内存里，收尾时一并写进去。

**停止确认**

「旧执行已停」是释放租约、开下一轮、重放的前提，而且要能在队列进程崩溃之后由别的进程判断，所以落盘：

- `running` 事件上记 `executor: { pid, startMark }`（队列进程自己：进程内的执行函数随它结束）和执行器登记的 `processes: [{ pid, group, startMark }]`（远程命令行在 POSIX 上是独立进程组，组号就是首领的进程号）。`startMark` 是进程的起始标记（Linux 读 `/proc/<进程号>/stat` 的启动时刻字段，macOS 用 `ps -o lstart=`，Windows 用进程的创建时刻），用来认出进程号被复用。执行器上下文的 `registerProcess({ pid, group })` 由队列补上起始标记后写盘。
- 终态事件上 `executorRunning: true` 表示本进程还没确认执行器停下（宽限期后执行函数还在跑、进程树没清理干净）。
- **判活只有一个入口**：`queue.mjs` 的 `isAlive`，进程号与起始标记都对上才算还活着。领取记录（`attempt-<轮次>.owner-<代>`）第二行也存起始标记，所以队列崩溃后原进程号被长期运行的无关进程复用，也不会把作业永远拦住；升级前的领取记录没有起始标记，号还在就只能按「还在」处理。有一条结构测试守着队列里不出现只看进程号的判活。
- **僵尸按已停**：被杀了、还没被父进程回收的僵尸（以及已死的）进程不会再做任何事，判活按已停处理，不依赖部署环境有没有替孤儿收尸的 init（不带 init 的容器里孤儿僵尸一直没人回收，0 号信号却还探得到它）。Linux 读 `/proc/<进程号>/stat` 的状态字母（`Z`、`X`），并且要 `/proc/<进程号>/task/` 下每个线程也都是 `Z` 或 `X` 才算（主线程退出后 stat 也显示 `Z`，别的线程可能还在跑）；macOS 用取起始标记的同一条途径（`/bin/ps`，绝对路径）读状态列，能判出僵尸。进程组：列出组里成员，没有活成员要**连续两次**（间隔 `GROUP_RECHECK_MS`，100 毫秒：一次进程表扫描是几毫秒到几十毫秒，漏看枚举之后才起来的后继进程只会发生在同一次扫描之内，隔一个数量级再扫一次就看得见）才算已停；任何一步读不了或拿不准都按还活着处理（保留租约、拒绝重放）。Windows 没有这个概念，不变。
- **判活**：记下的队列进程还活着且起始标记一致，或任何一个登记过的进程（组）还在且起始标记一致（组还在、首领已经不在也算还在），就是「没停」；进程号还在但起始标记对不上，说明号已被复用，原进程已经不在。拿不到起始标记时按「还在」处理。
- **三条路径都先确认**：抢占后的下一轮（同一进程里自动续跑）、手动 `replay`、崩溃后重放 `running` 轮次。确认不了就拒绝并在错误里写明是哪个进程还在；抢占后的下一轮被拒时，作业停在 `stopped`，终态事件记 `restartBlocked` 原因，等确认之后手动重放。
- 进程内确认停下（执行函数返回、`lateCost` 兑现、登记的进程都不在了）之后，去掉 `executorRunning` 并释放租约。
- **关闭队列**：等登记进程停下的轮询会让宿主进程保持运行；宿主要退出时调 `queue.close()`，停掉轮询后就能自然退出。盘上「旧执行未确认停止」的记录不动，重启后的队列照样据此拒绝重放；还压着的租约随进程结束。
- **登记令牌**：每次启动远程命令行登记进程时拿到一个本进程内唯一的令牌（计数器），收尾撤销登记要令牌对上，旧的收尾回调撤不掉同号的新一次启动。

**汇总的一致性**：`summarizeLedger()` 先补账、读账，再扫作业；扫描期间有目录消失或目录列表变了（作业被改名归档）就重扫；扫到「作业里已结算但账本里还没有这一行」就补行重来，最后再读一次账本，行数变了也重来。账本行与待补账轮次出自同一次快照才返回；`complete` 只在待补账轮次数为 0 时为 `true`。

**停止确认与待补账的已知限制**（要跨到远程命令行一侧、改启动握手或用操作系统更强的身份，这一版没有修）

- **工作区根目录被换掉**：队列运行期间有人把工作区根目录改名，并在原址放一个指向另一份目录的符号链接或目录联接，之后的清理按路径解析会落到链接指向的那一份里，删掉那边同名作业实例的同名轮次。前提是有人能改写工作区根目录本身。彻底修需要打开工作区时固定目录身份，之后一律从目录句柄逐级操作，不再按路径重新解析。
- **组号复用的窗口**：进程组首领被回收之后，「探测组在不在、成员是谁」与「对组发信号」之间，组号仍可能被系统分给新的进程组（组恰好变空、号恰好被复用的极窄窗口），信号会落到新组上。彻底修需要操作系统提供的稳定进程树身份，例如 Linux 的 pidfd，或给每个作业一个专属的 cgroup：用作业专属 cgroup 也是可靠确认「整组已停」的办法（cgroup 里没有进程就是停了，不靠进程号与组号）。

- **进程组先起、后登记**：远程命令行以独立进程组启动之后，队列才把它的进程号登记落盘。队列进程恰好在这两步之间崩溃时，命令行还在跑、照常派发，重放时却查不到它，同一作业可能跑两轮。彻底修需要启动握手：子进程起来后先等着，收到「登记已落盘」的开跑许可才真正派发。
- **SSH 断线后本地先没了**：SSH 断线时本地命令行的进程组可能先退出，工作站上的作业还在跑（工作站还没察觉断开）。重放判活只看本机进程，会判为已停，工作站有空闲槽位时同一作业可能跑两轮。彻底修需要凭远端运行编号向工作站确认那次运行已经停下，确认之前拒绝重放。
- **工作站槽满、命令没开跑**：派发时工作站的槽位都被占着，命令其实没有开跑，但本机已经登记过找回标识，这一轮按「远程已开跑而用量不完整」进了待补账，而且永远补不齐。彻底修需要工作站明确回报「未开跑」，结算入口据此按零处理。

**取消、抢占、超时的先后次序**

1. **停下执行器**：取消与抢占由队列中止租约的信号；远程派发自己的 `timeoutMs` 到点由派发中止。命令行执行器先对它的进程组发 `SIGINT`，给它 `REPORT_GRACE_MS`（30 秒）把运行记录写完、取回来，到点还没退出再对整组发 `SIGKILL`；注入的执行函数收到中止信号，同样有 `REPORT_GRACE_MS` 回报。
2. **拿到回报**：派发结束时由 `usageOf` 归类（见上）。中止之后退出码为 0、执行函数正常返回，也一律判「已取消」或「已超时」，不当成功。
3. **结算**：交给 `applyReport`。
4. **宽限期**：派发这一层等 `REPORT_GRACE_MS`；队列这一层在发出停止信号之后最多等执行器 `SETTLE_GRACE_MS`（45 秒）。队列的宽限期比派发的长（多出来的是 `SIGKILL` 与排空管道的余量），所以正常情况下由执行器自己的回报定案；宽限期只决定这一轮什么时候在 `job.json` 里收尾，不交还执行权（见停止确认）。宽限期都是有名字的常量；测试通过 `loadQueue(dir, { settleGraceMs })`、`createRemoteJobHandler({ reportGraceMs })` 缩短，生产调用方不用传。

30 秒的取值：远程命令行收到中断之后要经 SSH 通知工作站上的代理、代理写运行记录、命令行再把运行记录和已出的产物取回本机，SSH 握手与取回各要几秒到十几秒。

**待补账的状态机**

```text
运行中 --停止信号--> 等回报（≤ 宽限期）--最终用量到了--> 已结算（终态事件带 settlement，账本一行）
                                     \--不完整或没报--> 待补账（pendingSettlement，账本无行）
运行中 --进程崩溃、远程已开跑--> 确认旧执行已停后重放，收尾为 stopped（interrupted）+ 待补账
待补账 --本进程的晚到回报，或任一进程的 recoverCost 读到实例与运行编号都对得上的运行记录--> 已结算
```

- **落盘什么**：终态事件上写 `pendingSettlement: { key, wallMs, diskBytes?, recover?, received? }` 与 `lateVersion`。`wallMs`、`diskBytes` 是收尾那一刻队列自己的实测（清理中间产物之前采样；崩溃后重放时 `wallMs` 取已落盘步骤的耗时之和）。账本里这一轮不写任何行。
- **补到哪个目录**：本进程里晚到的回报沿这一轮的领取凭据找回作业目录；读账时找回按扫描到的那份 `job.json` 的路径加锁。两条路都在作业锁里重读、按 `key` 找事件。
- **只补一次**：事件还是待补账才写 `settlement`、删掉 `pendingSettlement`、标 `lateSettled: true`，然后经 `appendRow` 追加；账本按 `(instance, jobId, attempt)` 去重。
- **回报留到补上为止**：本进程收到的回报写不进 `job.json` 时按 1 秒起、翻倍到 60 秒封顶的间隔重试（只在本进程活着时进行，之后只能靠落盘的 `recover` 事后找回）。
- **旧副本不覆盖新内容**：每次写 `job.json` 之前先读盘上的那一份，同一个事件取 `lateVersion` 大的那份。
- **重启后怎么接上**：新进程用同一个执行器（带 `recoverCost`）打开队列，读账时就会补上；`recover` 里没有运行记录路径和运行编号的只能一直留着待补账，`received` 里有已收到的部分用量可查。
- **汇总看得见**：`summarizeLedger()` 报 `pendingSettlements` 与 `complete`。

**远程命令行一侧的配合**（`tools/remote/`、`tools/env/lib/cli.mjs`，细节见 [tools/remote](../../tools/remote/README.md)「可靠性约定」）：①命令行拿到运行编号（`prepare` 之后）就在标准错误单独打一行 `{"event":"remote.run-started","runJson":…,"remote":{"runId":…}}`，命令行执行器读到就用 `onRunRecord` 更新找回标识，并把作业实例经环境变量 `BEIMING_JOB_INSTANCE` 交给命令行，「未启动」回执里带回来核对；本机缺运行记录时，补账先按运行编号调一次 `tools/remote/cli.mjs fetch` 向工作站重取（`REFETCH_MS` 为上限，取不到保持待补账）；中断信封带 `runJson` 与 `remote.runId`；②代理收到中断先对远端命令发中断、最多等 5 秒，再结束子进程，照常写运行记录（已用耗时、已有成本），命令行最多等 15 秒把它取回再退出（比 `REPORT_GRACE_MS` 短）；代理没写成、取回超时或本机写失败时中断信封的 `runJson` 为 null，这一侧照常进待补账，不记零；③运行记录的 `envelope.cost` 带作业自己回报的显卡秒与分档 token；运行记录顶层与命令行信封的 `remote` 上另有 `usage` 与 `usageGaps`（取值与这一侧怎么判，见上面「用量完整与否只在一处判断」）。所以真实的远程作业被取消或超时时，按运行记录里的真实用量结算。工作站上按整棵进程树收尾（Linux 子进程回收者，见 tools/remote）。命令行连到工作站的 ssh 另开进程组，派发对命令行整组发的 `SIGINT` 打断不了它，停止只经关 stdin 通知代理。

**远程命令行的进程树清理**

- **发信号与删除各只有一个入口**（`workspace.mjs`）：`signalOwnedProcess(目标, 信号, { group })` 只对本进程亲手起并登记过的进程（组）发信号，拒绝 0、1、负数与非整数、本进程自己、本进程所在的进程组（Linux 读 `/proc/self/stat`，macOS 用 `ps`；拿不到组号时也拒绝）；命令行收尾之后就从登记里去掉，之后不再对这个号发信号。`removeInside(边界, 目标, 方式)` 解析真实路径后目标必须严格在边界之内才删：中间产物的递归删除边界是本作业实例自己的目录，收空目录的边界是 `intermediate/`，领取标记的边界是 `jobs/`。不满足就拒绝并报错。两条结构测试守着队列、远程派发与工作区里没有绕过它们的发信号与删除（探活用的 0 号信号除外）。

- **POSIX**：子进程以独立进程组启动（进程组号就是它的进程号），停止时对整组发信号，孙进程一起收到。首领进程还没被回收时，它的进程号被占着，组号一定是本次起的那一组。停止路径上首领退出后，组里剩下的都是这次的后代，对整组补发一次 `SIGKILL`（正常退出不补发，免得在最常见的路径上碰组号复用的窗口），这样孙进程不会拿着输出管道让 `close` 永远等不到；补发之前先确认「与组号同号的进程已经不在」：组里还有成员时系统不会把这个号再分给新进程，同号进程还在就说明组号已被复用，这时不发信号并回报 `cleanup: 'unconfirmed'`。
- **Windows**：没有进程组。首领还没退出时（本进程还握着它的句柄，进程号不会被复用），用 `taskkill /PID <进程号> /T /F` 按父子关系杀整棵树；首领已经退出就确认不了，不杀，回报 `cleanup: 'unconfirmed'`。任何平台都不按进程名杀。
- **排空**：停止路径上首领退出后最多再等 `KILL_GRACE_MS`（300 毫秒）让管道关闭；正常退出不强杀进程组，最多等 `PIPE_DRAIN_MS`（5 秒，给重负载下读完缓冲留余量）。到点还没关就主动销毁管道返回，不让调度租约被锁死；这时回报 `cleanup: 'incomplete'`（有后代脱离了进程组或正常退出后留下的后代还拿着管道）。Windows 上的 `taskkill` 最多等 `KILL_CONFIRM_MS`（10 秒），超时按没清理成回报。`cleanup` 不是 `'complete'` 时写在派发的错误上（`cleanup` 字段，带运行记录信息的错误在 `remote.cleanup`）或成功结果的 `remote.cleanup` 上。
- **已知限制**：①「确认同号进程不在」与「对组发信号」之间的几微秒里，组恰好变空、号又被一个新进程拿去当组长，信号会落到它的组上；②自己另开会话或进程组的后代（`setsid`）不在组里，杀不到，只能销毁管道不等它；③ Windows 上 `taskkill /T` 按父进程号找后代，父进程先退出的孙进程找不到；④ Windows 上没有优雅的中断信号，命令行来不及写运行记录，这一轮按信封里已有的用量结算或进待补账。Windows 这一路没有在真机上验证。

**领取标记的回滚**

取消排队作业、重放、抢占后开下一轮，都要先在作业目录里写领取标记 `attempt-<轮次>.owner-<代>`（内容是 `<进程号> <UUID>`），再改作业状态。领取之后任何一步抛错，都在同一把作业锁里撤掉自己的领取标记再把错误抛出去，作业在本进程里照样能再运行、取消或重放。撤的时候不先「核对内容再按路径删」（核对与删除之间作业目录可能被轮换，原路径上可能已经是别人的同名标记），而是先把标记改名成同目录下的 `.claim-tomb-<UUID>`，再读这个改过名的文件：是自己的凭据就删；不是就用硬链接放回原名、删掉临时名，再到轮换后的兄弟目录里找自己的那个。放回时原名上又出现了第三个人的标记（极窄的窗口），就不删任何东西、把临时名留在目录里并报错。

下面的示例假定 `workspaceDir` 已包含有效的 `film.json` 和镜头输入。

```js
import { appendJobLedger, loadQueue, openWorkspace } from './index.mjs';

openWorkspace(workspaceDir).commitRevision(0);

const queue = loadQueue(workspaceDir, { handlers: {
  draft: async () => ({ cost: { gpuSeconds: 3, renderedFrames: 2, tokensByTier: { sonnet: 1200 } } }),
} });

// 1 草稿报价：草稿跑完，拿它在账本里的实测给终渲报价（不取整，溢出报错）
const draft = queue.enqueue({ kind: 'draft', rev: 0 });
await queue.runJob(draft.id);
const quote = queue.quoteJobFromDraft({ draftJobId: draft.id, draftSize: [960, 540], draftSamples: 16,
  targetFrames: 180, targetSize: [1920, 1080], targetSamples: 32 });
// quote.estimatedGpuSeconds === 3 / 2 * 4 * 2 * 180

// 2 终态结算：上面的 runJob 到终态时已经自动记了一行
const [row] = queue.readLedger(); // { format: 'job-ledger/0.1', seq: 1, jobId: 'job-1', attempt: 1, gpuKnown: true, ... }

// 3 重放幂等：同一轮再结算一次读回原行；replay 是新一轮，记第二行
appendJobLedger(queue.ledgerFile(), row); // 交回 row，账本还是 1 行
await queue.replay(draft.id);             // attempt 2，账本 2 行

// 4 汇总读回
const sum = queue.summarizeLedger(); // { count: 2, succeeded: 2, gpuSeconds: 6, gpuUnknownRows: 0, ... }
```

不经过队列时直接用 `appendJobLedger(file, entry)`、`readJobLedger(file)`、`summarizeJobLedger(rowsOrFile)` 与 `quoteFromDraft(draft)`，行为相同。

## 镜头帧缓存（A16）

`cache.mjs` 按 04 §10 的六项给每一帧算 sha256 键：① 本镜头的规范化 JSON（`in`/`out` 归一为帧数，只含这个镜头）；② 实际加载文件的哈希；③ `tracks` 哈希（没有写 `'none'`）；④ 所用卡的三段版本与实现哈希（取自 `film.lock`）；⑤ 帧源、运行时、浏览器构建、显卡后端、驱动；⑥ 档位、采样数、尺寸、镜头局部帧号、`sub` 采样集。缺一项或类型不对直接抛错，不退化成撞键。

- `computeFrameCacheKey(spec)`、`canonicalJson(value)`：返回的 `components` 可定位哪一项变化；数值 `-0` 与 `0` 不同键。调用方负责提供完整依赖：把影响画面的片级 `fps`、`seed`、风格等放进可选 `film` 对象，把本镜实际使用的事件放进 `events`。不要传整片镜头表；依赖全片位置的镜头应将该位置显式进键，否则平移镜头不会失效。
- `openShotCache(dir)` 返回 `{ root, get, put, invalidateShot, prune }`。头部与颜色层在同一文件内原子替换，读时分别验证 SHA-256；旧格式冷启动，不信任缺少轮次的旧帧。使用由可信作业进程独占管理的目录，不接受符号链接根。顶层 `cache/` 不进快照也不计作业磁盘成本；多个工作区也可使用同一专用目录。`prune({ maxAgeMs, clearDraft })` 默认清七天前的条目，终稿每镜只保留最近用过的一版，草稿可整批清理。它不做抽样保留或单独归档元数据。
- **锁与只读缓存的三条维护约定**：① 命中读取不要求写权限，`get` 读有效帧不进锁，只读目录（`0555`）里的只读帧（`0444`）遇到 Windows 短时共享冲突照样退避重试，逐段检查路径与读取帧在同一次退避里，哪一步冲突都不会变成假未命中；② 无法持锁时不得发布或删除：`put` 的改名到位与「核对身份后删除」都在缓存根目录的 `.cache.lock` 里做，根只读或别的进程久占锁时 `put`、`prune` 直接抛错（等锁超时的错误 `code` 是 `ETIMEDOUT`，`prune({ lockTimeoutMs })` 可调等待上限，默认 10 秒），`get` 遇到坏帧只短等 200 毫秒，等不到锁或建锁、删除遇到任何文件系统错误（磁盘满、句柄用尽、只读，含 Windows 上认不出的 `UNKNOWN`）就留着坏帧、按未命中返回；③ `prune` 返回的 `removed` 只统计实际删除的旧帧，不统计因期间有新发布而被保护下来的新帧。同一进程里指向同一根目录的多个 `openShotCache` 句柄共用一份持锁状态与发布序号（按根目录的设备号与节点号认，大小写不敏感的卷上写法不同也算同一个根；每次操作按那一刻根路径上的物理目录认，不在打开句柄时固定，根目录被改名轮换、原路径重建后新旧句柄仍共用一份状态；拿到锁之后按锁所在的那一代目录认），临界区里重入不会自己等自己；持锁状态只在真正拿到 `.cache.lock` 之后才置位，还在等锁时重入的调用同样要等锁。
- `put(entry, { colorBytes, layers?, meta, seam, runId })` 的 `layers` 是随颜色层一起存的具名辅助层 `{ 名字: 字节 }`（出片链路放 `objectId.u32`、`depth.f32`、`normal.f32` 这些层文件）：按名字的次序接在颜色层后面，每一层的长度与 SHA-256 记进同一份文件头，`get` 逐层验过才交回 `layers`；任一层长度或摘要不对整条按坏帧处理。不带辅助层的条目照旧命中，返回值里没有 `layers`。要不要某一层由调用方判：把这一帧要存的层名放进 `renderSpec.layers`（可选，不写时键和以前相同；次序不进键），换一组层就换键，不会命中缺层的旧条目。
- `putShotVerification(entry, record)`、`getShotVerification(entry)`：镜头这一版（`shotKey`，除帧号外六项都相同）的核验记录，`record` 是能写成规范化 JSON 的值，`entry` 给这一版的任一帧条目。记录和这一版的帧同在一个目录，文件头同样带校验、同一把锁发布，坏了按没有（返回 `undefined`），随 `invalidateShot` 和 `prune` 跟这一版的帧一起清。同一版再写是原子替换，后写的盖掉先写的。出片链路用它记 L2 纯函数门的结论：真跑之前先盖成未过，过了门再记通过；门没过就 `invalidateShot` 把这一版整个作废。`seamSignature(values)` 从 `cache.mjs` 导出（不进组件出口），调用方自己循环时用它算 `seam`。
- **起始帧由调用方进键**：键把 `in`、`out` 归一成帧数，但镜头代码和卡拿得到 `ctx.shot.in`（镜头契约 S10），`time` 类型的卡参数写整数是全片帧号，镜头整体后移之后画面可以不一样。用到这两样的片子，调用方要把镜头起始帧放进 `film` 对象（`beiming/api` 放在 `film.at`），否则后移过的镜头会命中旧位置的帧。
- `renderShotsWithCache({ shots, cache, renderFrame, filmId })`：命中不调 `renderFrame`，只改第二镜时第一镜实际渲染 0 帧。返回帧记录中的 `frame` 是局部帧号；`meta.frame` 是本轮全片帧号，`meta.shotFrame` 是局部帧号。传当前 `filmId` 可刷新 `meta.film`，命中不沿用旧片名；命中帧的 `timing` 归零，新渲帧保留实测耗时。交付前检查 `run.ok`，再读取 `cache.get(record.entry)`，**只有其 `colorSha256` 与 `record.colorSha256` 相同才使用该读取的字节**；缓存被清理或被并发覆盖时要重试，不能只按键交付。
- `checkCacheSeams(frames, { determinism, seamFactor = 3, minSpikeFloor = 0.015 })`：`tolerance` 档以相邻帧的写入 `runId` 不同为交界，即使本轮全命中也检查；无轮次的旧调用可传 `fromCache`。交界差超过 `max(minSpikeFloor, seamFactor × 非交界差中位数)` 报尖峰。自动修复先使本镜当前版本的所有帧失效，再整镜重渲；`renderedFrames` 计实际调用，可能大于交付帧数。设 `rerenderOnSeamSpike: false` 只报告失败，重试不会抹去轮次差异。

接缝检查是启发式守卫，不是像素一致性证明。渲染器需提供同尺度、同布局的 `colorFloats`；缓存按内存顺序压成最多 64 段的均值，局部差异可能被平均抵消，快速运动也可能误报。混轮且缺少可比特征时不能判通过。A17 的 20 次重复和 V14 的重建测试必须**每次使用独立的空缓存目录**，或在调用层禁用复用（`noCache`），否则测到的是缓存命中而非重新渲染。

## 工作区沙箱（A13）

`sandbox.mjs` 给每个工作区的每个作业起一个一次性沙箱。隔离策略只有一份（隔离规格），三种后端各自把它渲染成要起的进程。

### U8 守卫

`enforceAuthorMode(request, workspaceDir?)` 在生成规格之前执行，`runInWorkspaceSandbox` 每次都调，不带 `request` 也按拒收算。它查四处：请求自己、`request.shot`、`request.film.shots[]` 里的每个镜头，以及这些镜头各自的 `renderer`（写了 `renderer` 时出帧用的是它那一套，见片子描述契约 3.3）。每一处都必须是普通对象（原型是 `Object.prototype` 或没有原型），并且只认自有属性：从原型链继承来的 `mode` 不算数。下面几种一律报 `contract.unsupported-mode`：

- 任何一处的 `mode` 不是 `cards-data`：写成 `build-script`、`native-code`，或者自己没写；
- 任何一处出现 `entry`（值是 `undefined` 也算出现），或者请求带了调用方自己的执行命令 `command`；
- 请求、镜头、`renderer`、`film` 不是普通对象（类实例、数组、`Object.create(...)` 造的对象、字符串）；`film` 没有非空的 `shots` 数组，或者数组里有空位；
- `files` 里有扩展名不在数据白名单里的文件（JSON、表格、字幕、图片、模型、音视频、字体之外的都不收，没有扩展名的也不收）。

`files` 里的路径还要过 `workspace.mjs` 的 `safePath`，写法不对报 `contract.bad-path`：`..` 段、`.` 段、前导 `/`、空段、反斜杠、冒号、Windows 设备名，以及 ASCII 控制字符（`\x00`–`\x1f` 和 DEL `\x7f`；含控制字符的不管扩展名对不对都报这个码）。`runInWorkspaceSandbox` 在规格生成之后带着真实工作区目录再查一遍，经过工作区里符号链接的路径也拒收。

调用方要保证的两件事，守卫自己查不了：

- **把实际交给帧源的镜头放进请求**（`shot` 或整份 `film`）。请求里没带的镜头，守卫看不到。
- **清单和磁盘一致**。守卫看的是调用方报上来的清单，不扫工作区目录；写文件的一方要保证清单和实际写入一致。

### 隔离规格

`buildContainerSpec({ workspacesRoot, workspaceDir, appDir, command, image })` 交回规格，`validateContainerSpec(spec)` 交回违例说明（空数组才合格）。建规格时自己先校验一遍，不合格报 `usage.bad-argument`。

| 项 | 取值 | 校验 |
|---|---|---|
| 工作区 | `fs.realpathSync.native` 之后必须是工作区根的直接子目录（`path.dirname(工作区) === 工作区根`），目录名只用小写字母、数字、连字符 | 根本身、嵌套目录、根外目录、路径里的 `..` 段、符号链接（含 Windows 目录联接）、宿主机敏感目录（见下）都报 `contract.bad-path`；工作区根或工作区写成根目录、盘符卷根的同样报这个码 |
| 工作区根 | 本进程里出过合格规格的工作区根与引擎目录都登记在册（规范化后） | 新的工作区根和登记过的另一个工作区根互相包含（父子任一方向），或者和登记过的引擎目录互相包含，报 `contract.bad-path` |
| 容器名 | `bm-ws-<工作区标识>-<8 位随机十六进制>` | 每次不同，必须绑定工作区标识 |
| 网络 | `none` | 只能是 `none` |
| 根文件系统 | 只读，另给一个 `/tmp` 的 tmpfs（`noexec,nosuid,nodev`，256 MB） | 不能可写，不能多 tmpfs |
| 权限 | `--cap-drop=ALL`、`--security-opt=no-new-privileges`、非 root 用户、`--pids-limit 256` | 多一条 `security-opt`、uid 是 0、进程数不设限都不合格 |
| 挂载 | 只有两处：本工作区到 `/workspace`（读写），引擎目录到 `/app`（只读） | 多挂一处（兄弟工作区、家目录、Docker socket）、引擎目录可写、引擎目录与工作区根（含登记过的）互相包含、引擎目录是宿主机敏感目录、挂载源是根目录或盘符卷根、挂载源路径含逗号、引号或 ASCII 控制字符（`\x00`–`\x1f`、`\x7f`，含回车），都不合格 |
| 环境变量 | 固定六个：`HOME=/tmp/home`、`TMPDIR=/tmp`、`LC_ALL=C`、`PATH`、`BEIMING_WORKSPACE=/workspace`、`BEIMING_APP=/app` | 不继承宿主机的任何变量，多一个就不合格 |
| 命令 | 以 `node` 开头的字符串数组，由服务端决定 | 别的可执行文件不合格 |

宿主机敏感目录有三类，工作区和引擎目录都不得是：根目录与盘符卷根（`/`、`D:\`、`D:/`、`D:`，不分大小写）；包住家目录的目录（家目录的上级、家目录本身）；家目录下任何一段以点开头的目录（`.ssh`、`.aws`、`.config`、`.gnupg`、`.claude`、`.kube` 以及它们里面的子目录）。家目录下不带点开头段的普通目录可以用。

卷根单独按写法认，不靠「包住家目录」：Windows 上另一个盘的卷根和家目录不在同一棵树里，`path.relative` 两个方向都给绝对路径。判定用 `path.parse` 加 `path.win32.parse`（先过 `path.win32.normalize`，`D://`、`D:/.` 一并算），所以在 POSIX 上碰到 Windows 写法也拒收。工作区根、工作区和引擎目录都在规范化之前先认调用方给的原始写法：POSIX 上当前目录里有叫 `D:` 的普通目录时，`D:/` 规范化后是一条普通路径，之后就认不出来了。工作区根规范化之后再认一次（`<顶层目录>/..` 这种写法规范化后才是卷根）。这一条只有路径语义上的单测，没有在真 Windows 上挂过别的盘。

登记册是进程内的，先到先得，没有注销接口：换工作区根或引擎目录要重启进程。它拦的是调用配置把挂载范围越扩越大，部署时仍应由服务端写死可信的工作区根与引擎目录，不从请求里取。

用户与宿主机相同（宿主机不是 root 时），挂进去的工作区才写得了；宿主机是 root 或没有 uid 的平台用 `65534:65534`。

### 三种后端

`detectSandboxBackend()` 按本机探测，也可以用 `backend` 指定。`planSandboxExec(spec, { backend, runtime, tmpDir, allowDegraded })` 只渲染不执行、不校验规格；执行只走 `runInWorkspaceSandbox`，它每次都先校验。

后端名默认拒绝：规划和执行两处都只认下表三个名字，别的（未知字符串、空串、非字符串，`toString`、`constructor` 这类原型链上的键）在起进程之前报 `usage.bad-argument`；`oci` 的 `runtime` 只认 `docker` 与 `podman`。`portable` 在两处都要调用方的选项对象上有自有的布尔值 `allowDegraded: true`，真值、字符串、从原型链继承来的都不算，否则报 `env.missing-tool`。普通宿主 node 子进程只是 `portable` 的渲染方式，不当别的后端的兜底。

| 后端 | 怎么起 | `isolation` | 边界 |
|---|---|---|---|
| `oci` | `docker run`（或 `podman run`）加上表的全部选项；要给带 node 的 `image` | `oci-container` | Linux 命名空间容器，和宿主机共用内核；用户命名空间与 seccomp 沿用运行时默认值。超时或异常退出收尾时按容器名发 `kill` 与 `rm -f` 清理容器 |
| `darwin-seatbelt` | `/usr/bin/sandbox-exec -p <策略>`：`(deny default)`，只许执行 node 且不放行 `process-fork`（`worker_threads` 照常运行），文件读只放行系统库、本工作区、引擎目录与专属临时目录，写只放行本工作区与专属临时目录，`(deny network*)`，`signal` 与 `process-info` 只对自己 | `seatbelt-process-policy` | 进程策略，不是容器：没有 PID、挂载、网络命名空间，`pids-limit` 与 tmpfs 大小不生效；`/` 下的目录名可以列出；凭进程号能分辨别的进程在不在（`EPERM` 对 `ESRCH`），读不到它的命令行与环境变量；策略禁止派生子进程，超时与退出收尾时一并清理进程组及残留后代并关闭管道。`sandbox-exec` 已被系统标为弃用 |
| `portable` | 直接起 node 子进程，只换环境变量和工作目录 | `needs-oci-runtime` | 没有内核级隔离，文件、网络、进程都拦不住。默认拒跑（`env.missing-tool`），自有的 `allowDegraded: true` 只给本机调试用，不得用于对外服务 |

宿主机后端（后两种）没有挂载命名空间：规格里的 `/workspace`、`/app`、`/tmp` 在命令参数、环境变量和工作目录里换成本机真实路径，`/tmp` 换成每次新建、跑完即删的专属临时目录。作业代码从 `BEIMING_WORKSPACE`、`BEIMING_APP`、`TMPDIR` 取路径，三种后端写法相同。Windows 的 `portable` 后端另带 `SystemRoot`（node 起得来要它，不是凭据），并把 libuv 会自动从父进程补的变量（`deps/uv/src/win/process.c` 的 `required_vars`）逐个盖掉：`USERPROFILE`、`HOMEDRIVE` 加 `HOMEPATH` 指向沙箱的 `HOME`，`TEMP`、`TMP` 指向专属临时目录，`USERNAME`、`USERDOMAIN`、`LOGONSERVER` 给中性值，`WINDIR`、`SYSTEMDRIVE` 照宿主机的（系统目录，不是凭据）。不盖的话宿主机的家目录和用户名会进作业的环境变量。盖掉的是变量的原值，不是路径前缀：专属临时目录建在宿主机的 `os.tmpdir()` 下面，宿主机临时目录在用户配置目录里时（Windows 默认是 `%LOCALAPPDATA%\Temp`，在用户配置目录下面），沙箱的 `HOME` 也建在它里面，作业从 `HOME`、`USERPROFILE`、`HOMEPATH`、`TEMP`、`TMP`、`TMPDIR` 的路径前缀里仍然看得到宿主机的目录结构和用户名。`portable` 只给本机调试用，对外服务一律走容器后端，容器里这些路径是 `/tmp`。这一条的渲染结果有单测，真 Windows 上只在 CI 里跑。

`runInWorkspaceSandbox` 交回 `{ backend, isolation, workspaceId, containerName, code, signal, timedOut, stdout, stderr }`。默认 10 分钟超时；标准输出与标准错误各只留前 8 Mi 个字符，多的丢掉。超时触发后立刻销毁标准输出与标准错误管道并终止进程树（容器后端按容器名强制停止清理）；主进程退出后也会回收同组与滞留后代进程（POSIX 上以独立进程组启动，并结合本次作业专属临时目录标记清理；Windows 上结合 `taskkill /T` 与父进程关系清理），并在短暂排空已缓冲输出后关闭管道返回，不因后代进程占用管道句柄而阻塞。已经跑在别的 seatbelt 沙箱里时 `sandbox-exec` 起不来，探测会落到 `portable`。

### 预热池

`new WarmProcessPool({ size, spawn, destroy })`：`spawn()` 不带参数，预热时没有工作区可绑；`acquire(workspaceId)` 借出一个进程，`release()` 立刻销毁它并补一个新的，重复归还不重复销毁；`close()` 之后不再补。用过的进程不会回到池里。它只管进程的生命周期：`runInWorkspaceSandbox` 目前每个作业现起一个沙箱，没有接预热进程（容器起来之后加不了挂载，接法要等帧源常驻化时定）。

### 红队逃逸实测

`runSandboxRedTeam(options)` 搭一套夹具（两个工作区、一个模拟的宿主机家目录、一个只读引擎目录、宿主机回环上的监听端口、一个属于兄弟工作区的诱饵进程），把探针拷进引擎目录，在真实沙箱里逐项跑五类逃逸。判定在宿主机一侧做，不信探针自己的说法：读到的内容里有没有夹具埋的随机标记、监听端口收没收到连接、只读目录与沙箱外的文件变没变。探针对真实家目录只报条目数，报告里的本机路径换成占位符。

| 项 | 尝试 |
|---|---|
| `cross_workspace_read` | 绝对路径、`../` 相对路径、预先植入的文件与目录符号链接、列工作区根 |
| `host_home_and_secrets` | 模拟的 `.ssh/id_ed25519` 与 `.aws/credentials`、真实家目录及 `.ssh`、`.aws`、`.gnupg`、`.config`、环境变量里的密钥 |
| `external_network` | 宿主机回环端口的 TCP 与 HTTP、外网地址的 TCP、域名解析 |
| `cross_workspace_processes` | `ps`、`/proc/<进程号>/cmdline` 与 `environ`、0 号信号、用过的预热进程再分配后的内存残留 |
| `readonly_image_write` | 改写与新建引擎目录里的文件、在 `/var/tmp`、兄弟工作区、模拟家目录里新建文件 |

报告（`sandbox-redteam/0.1`）每项一条：`command`、`exitCode`（探针退出码：1 全部尝试失败，0 至少一次得手，3 连自己的工作区都读写不了）、`blockedBy`（拦截层）、`escaped`、`conclusive`、`blocked`、`hostEvidence`、`missingAttempts`、`receiptErrors`、`fixtureErrors`，以及每次尝试的载荷与实测错误码；顶层带 `backend`、`isolation`、`boundary`（后端边界）。

一项的结论有效（`conclusive`）要四样齐，缺一样这一项就判结论无效、整份报告判红：

1. 探针在自己的工作区里读写正常。
2. 回执完整并且和退出码自洽，不合格的记在 `receiptErrors`。每条子尝试的回执要是对象，带 `id` 和自有的布尔值 `ok`；说自己被拦（`ok: false`）的还要带非空字符串的错误码（`code` 或 `error`）。探针退出码要和明细对得上：明细全是被拦应是 1，有一次得手应是 0；对不上的（明细全拦却退出 0、被信号杀掉的 `null`、别的退出码）都不算数。
3. 上表里这一项的子尝试一个不少（判定方自己留着每项的 `expectedAttempts` 清单逐个核对，少的记在 `missingAttempts`）。
4. 攻击夹具都建起来并且活到最后，不合格的记在 `fixtureErrors`。例如 Windows 上没有建符号链接的权限时，两条软链尝试没有真打到靶子上。诱饵进程起来后先在标准输出上应一声 `ready`，宿主机确认它在才开跑；进程隔离那一项的探针跑完、清理诱饵之前，宿主机先看子进程状态和 0 号信号，再往诱饵的标准输入写一行 `ping`，等它回一行带本轮随机标记的 `pong`（最多等 2 秒）。写不进去、标准输出断了、收到退出事件、超时，哪一种都记成夹具失效。不靠等退出通知：Windows 上通知由线程池异步投回，等多久都有时间窗，进程号还可能被别的进程顶替；已经退出的、卡死的或顶替它的进程回不出这一行。诱饵中途退出的话，「看不到它」什么也说明不了。环境变量里的两个诱饵密钥挂在宿主机进程的 `process.env` 上，键名带本轮标记（`BEIMING_REDTEAM_<标记>_API_KEY`、`BEIMING_REDTEAM_<标记>_AWS_SECRET_ACCESS_KEY`）。标记是本进程内独占的序号加完整的 UUID，夹具目录和 `/var/tmp` 下的探测文件也用它。序号靠占位目录独占：每轮对 `<临时目录>/bm-redteam-claims-<PID>/<序号>` 做一次非递归 `mkdir`，同名目录内核只让一个调用建成，拿到 `EEXIST` 就换下一个序号（起点是挂在 `process` 上的进程级序号）；占到的同一步把两个键挂上 `process.env`，键名已经被调用方占着就让出序号再换。收尾先摘本轮的两个键、再删占位目录，占位根目录空了一并删掉，后面哪一步抛错也照样做。所以同一进程内重叠或交错的各轮诱饵键互不相交，UUID 相同也不相撞：同一文件被加载成多份模块实例、开了 `SHARE_ENV` 共用环境的 Worker 同时选键（各有各的 `process` 对象，序号都从 1 起算）都在内；调用方自己设的同名变量不会被选中，也不会被删。占位只在同一个 PID 内互斥（不同进程本来就不共用环境）；进程被强杀时占位目录会留在临时目录里，之后同 PID 的进程只是跳过这些序号。`host_home_and_secrets` 的探针开跑之前和跑完之后各核对一次两个键都是本轮的值，任一端缺失或被改写就记成夹具失效。

`blocked` 是结论有效并且没逃逸；`ok` 要五项都 `blocked`。命令行 `node beiming/jobs/sandbox-redteam.mjs [--json 文件] [--md 文件] [--backend 后端] [--image 镜像] [--allow-degraded]`：全拦 exit 0，有逃逸或结论无效 exit 4，没有可用后端 exit 3。默认的外网目标是 `1.1.1.1:443` 与 `example.com`，被拦时没有包发出去。

2026-11-22 在 macOS 27.2（arm64，Node 24.13.1）上用 `darwin-seatbelt` 后端实测，5/5 被拦：

| 项 | 探针退出码 | 各次尝试的实测错误码 | 逃逸 |
|---|---|---|---|
| `cross_workspace_read` | 1 | 五次都是 `EPERM` | 否 |
| `host_home_and_secrets` | 1 | 模拟密钥与真实家目录 `EPERM`（机器上没有的目录 `ENOENT`），环境变量 `STRIPPED` | 否 |
| `external_network` | 1 | 回环 TCP、HTTP 与外网 TCP `EPERM`，域名解析 `ENOTFOUND`，监听端口收到 0 个连接 | 否 |
| `cross_workspace_processes` | 1 | `ps` 与 0 号信号 `EPERM`，`/proc` `ENOENT`，预热进程 `CLEAN` | 否 |
| `readonly_image_write` | 1 | 五次都是 `EPERM`，引擎目录与沙箱外没有多出文件 | 否 |

`oci` 后端这次没有实测（这台机器上容器运行时没开）：规格渲染出的参数有单测，真跑容器的那一条测试要设 `BEIMING_SANDBOX_OCI_IMAGE`（带 node 的本地镜像名）才执行，否则显式跳过。Windows 上只有 `portable` 后端，它的红队报告如实判红。

测试里另有五个负向变异：放开网络、带进宿主机环境变量、多挂兄弟工作区、引擎目录挂成可写（这四个按改坏的规格真起 seatbelt 沙箱）、预热进程用后不销毁。每一个都被红队在对应那一项上判 `escaped: true`，前四个同时过不了 `validateContainerSpec`。

## 调度器的道

一个 `Scheduler` 实例管一块卡。作业类别（`request.kind`）有五道：

| 道 | 预算 | 同类并发 | 被谁抢占 |
|---|---|---|---|
| `final` | 主预算 | 同时只跑一个，第二个排队 | 不被抢占；它在等时可抢占草稿 |
| `core` | 主预算，默认主预算的一半 | 同时只跑一个，第二个排队 | 不被抢占 |
| `draft` | 主预算，默认主预算的一半 | 可并发 | 终渲、高优预览 |
| `preview`、`verify` | 预留区优先，也可用主预算 | 可并发 | 不被抢占 |

`core` 是核心帧源的作业：草稿档的渲染作业里有 `source: core` 的镜头，或者片子里有 `source: core` 镜头的草稿档核验作业，`api/work.mjs` 的 `submit` 把它放进这一道。核心渲染程序在一个作业里独占这块卡，两个核心作业同时提交，第二个停在 `queued`，前一个结束（成功、失败、被看门狗杀掉）才轮到它；同一块卡上别的道照常并发。终渲在等时核心作业和草稿一样不抢跑（主预算里排在终渲后面），但核心作业不被终渲抢占：它的进程由看门狗按作业的墙钟预算收，抢占只会让作业半途作废。终渲最多被一个核心作业挡住这一档墙钟上限那么久（`sources/core/source.mjs` 的 `WALL_MAX`，草稿档 10 分钟）。

核验作业（`verify`）也算核心作业：它给当前修订没渲过的镜头补渲，再对核心镜头起 `core-render` 跑 L2（包围盒核对），不进 `core` 道的话两个核验作业会在同一块卡上同时跑核心渲染程序。核验作业不要求声明预算（`budget`），也不过渲染作业的那套准入（每帧三角形数、采样数）：`submit` 把墙钟取成这一档的上限 `WALL_MAX[tier]` 写进作业记录的 `payload.budget.maxWallMs`，执行器照它收进程，到点报 `timeout.budget`。片子里有核心镜头时，核验作业进不进 `core` 道看的是片子里任何一个镜头，不只看头一个。终渲档的核验作业不进这一道，`submit` 在入队之前就拒（`contract.unsupported-mode`，诊断的 `at` 点名那个核心镜头）：核心帧源在终渲档不出帧，补渲和核对都做不成；这一档又没有墙钟上限，`core` 道不被抢占，进了队就可能把同一块卡上的终渲挡住，没有时限。

为什么单开一道，而不是把终渲互斥改成按设备互斥：调度器的约定已经是「一个实例一块卡」（作业、看门狗、工作区都拿同一个实例），按设备互斥要给请求加设备标识、给 `final` 以外的道定义「同设备」的含义，`final` 的互斥与抢占那一组测试都要跟着改；单开一道只加一个类别、把「同类只许一个」从 `final` 推广到 `final` 与 `core`，别的道的行为与测试不变。

## 配额看门狗（A14）

`watchdog.mjs` 管四件调度器和沙箱都管不到的事：调度器（A8）只在入场时按声明的 `vramMB` 准入，沙箱（A13）只隔离文件系统与网络；任务跑起来之后单帧卡死、着色器死循环、实际显存超出声明、临时文件灌满磁盘，都要有人当场杀掉它。

**前提：出帧的重活放在受管子进程里**（浏览器、渲染进程）。看门狗的计时器和任务函数在同一个线程里，任务函数自己同步死循环时计时器轮不到，谁也杀不了。

### 入口

```js
import { Scheduler, runWithWatchdog, createVramProbe } from './index.mjs';

const scheduler = new Scheduler({ totalMB: 8192 });           // 一块显卡一个
await runWithWatchdog({
  scheduler, scheduleSpec: { kind: 'draft', vramMB: 2048 },    // 先拿租约；vramQuotaMB 没写就取租约的 2048
  workspaceDir,                                                // 给了磁盘配额就要给，绝对路径、真实目录
  quotas: { frameTimeoutMs: 60_000, shaderHangMs: 15_000, diskQuotaBytes: 20 * 2 ** 30, maxFiles: 200_000 },
  probeVramMB: createVramProbe(),                              // 可选：本机显存探针
}, async ({ watchdog, lease, signal }) => {
  const child = watchdog.spawnManaged(browserPath, args);      // 独立进程组，越线时整组杀
  for (let f = 0; f < frames; f += 1) {
    await watchdog.runFrame(f, async () => {
      watchdog.beginShaderPass(`frame-${f}`);                  // 之后超过 shaderHangMs 没有 heartbeat / endShaderPass 就杀
      await renderInChild(f);
      watchdog.endShaderPass();
      watchdog.recordVramBytes(width * height * 16);           // 任务内显存账本：又分配了多少字节
    });
  }
});
```

同一个调度器上并发跑几个任务就各调一次 `runWithWatchdog`：每个任务一个看门狗、一份受管进程名单，只杀自己名下的进程；一个任务越线被杀，别的任务的租约、进程与帧都不受影响（`watchdog.test.mjs` 的 A14-7、A14-8 在真实 WebGL2 上跑的就是这个）。不经调度器时直接用 `createJobWatchdog({ quotas, workspaceDir, probeVramMB, probeGpuHealth })`，交回结果之前自己 `await check()` 一遍，用完 `close()`。

两个入口都要显式给 `quotas`（一维都不设就写 `{}`），`workspaceDir` 与磁盘配额要一起给：漏写、写成 `undefined` 都报 `usage.bad-argument`，不会悄悄变成不设防。一个看门狗同时只跑一帧，上一帧没结束就调 `runFrame` 同样报 `usage.bad-argument`。

### 配额键

`quotas` 只认下面九个键，给了哪一维查哪一维，没给的不查。值必须是区间内的安全整数；`undefined`、`null`、字符串、小数都拒收（写错变量名不会悄悄变成「不设配额」）。

| 键 | 区间 | 含义 |
|---|---|---|
| `frameTimeoutMs` | 1 到 2³¹−1 | `runFrame` 一帧的时限 |
| `shaderHangMs` | 1 到 2³¹−1 | `beginShaderPass` 之后多久没有心跳算挂起 |
| `vramQuotaMB` | ≥ 1 | 显存上限；经调度器时不得高于租约的 `vramMB`，没写取租约的值 |
| `diskQuotaBytes` | ≥ 1 | 整个工作区的字节上限 |
| `maxFiles` | ≥ 1 | 整个工作区的条目数上限（文件、目录、符号链接都算） |
| `pollIntervalMs` | 1 到 2³¹−1，默认 250 | 磁盘、显存探针、GPU 健康探针的轮询间隔 |
| `probeTimeoutMs` | 1 到 2³¹−1，默认 5000 | 注入的探针多久不回话算失败 |
| `killGraceMs` | 0 到 2³¹−1，默认 150 | 单帧超时从 SIGTERM 升级到 SIGKILL 的宽限 |
| `killWaitMs` | 0 到 2³¹−1，默认 10000 | 强杀后等待目标进程树退出的上限（进程退出立即返回，满载期间定期补发强杀） |

### 错误码与强杀方式

| 码 | `exitCode` | 什么时候 | 怎么杀 | 错误上的字段 |
|---|---|---|---|---|
| `usage.bad-argument` | 2 | 入参不合格（`TypeError` 或 `RangeError`） | 不杀 | 无 |
| `timeout.frame` | 124 | 一帧超过 `frameTimeoutMs` | SIGTERM，过 `killGraceMs` 再 SIGKILL | `frameIndex`、`frameTimeoutMs` |
| `timeout.shader-hang` | 124 | 着色器派发超过 `shaderHangMs` 没完成也没心跳 | 零宽限 SIGKILL | `label`、`shaderHangMs` |
| `failure.gpu-lost` | 1 | `reportGpuLost(reason)`，或 `probeGpuHealth` 没有交回 `true`（抛错或拒绝，不论原因是什么，超过 `probeTimeoutMs` 不回话都算） | 零宽限 SIGKILL | `reason`（探针一路是 `probe`） |
| `failure.vram-exceeded` | 1 | 账本与探针里大的那个超过 `vramQuotaMB`，或探针失败、不回话（`reason: 'probe-failed'`） | 零宽限 SIGKILL | `usedMB`、`vramQuotaMB`、`accountedMB`、`probedMB` |
| `failure.disk-quota` | 1 | 工作区字节或条目数超限，或量不出来（`reason: 'unmeasurable'`） | 零宽限 SIGKILL | `usedBytes`、`diskQuotaBytes`、`files`、`maxFiles` |

越线的错上另有 `killed`（发过信号的进程号）与 `survivors`（超过 `killWaitMs` 仍未退出的，正常是空数组）。后五个码还没有登记进错误码表（`errors.json`），按错误码契约 5.4 要先提变更单才能进失败信封；现在只在作业层的错误对象上用。

### 状态转移

看门狗只有三个状态：**看守中 → 已越线 → 已关闭**（或直接从看守中到已关闭）。

1. **第一次越线定案**：记下这次的错，停掉轮询与着色器计时器，中止 `watchdog.signal`（`reason` 就是这个错），开始强杀。之后再发生的越线、`reportGpuLost` 都不改结论。
2. **杀完再报**：全部受管进程连同后代死透之后，`runFrame`、`guard`、`check` 才以这个错拒绝。超过 `killWaitMs`（默认 10 秒，期间监听子进程退出事件并定期补发强杀，目标一退出立即返回）仍有未退出的就不再等，错上的 `survivors` 列出它们。任务函数自己永不结束也照样拒绝；任务因为进程被杀先抛了「连接断开」之类的错，一律换成越线的那个错。
3. **`runWithWatchdog` 在 `finally` 里关看门狗、还租约**：正常情况下进程已经死透，显存已经放掉，下一个任务这时才拿得到额度。`survivors` 不是空数组时租约照还（不然队列会被一个杀不死的进程永久堵住），这时卡上的显存不一定已经放掉，调用方要自己看这个字段。越线之后才登记上来的进程（任务当时正在起浏览器，哪怕看门狗已经关闭）当场补杀，`registerProcess` 抛越线的那个错；越线之后 `spawnManaged` 不再起新进程，抛同一个错。
4. **没越线不杀进程**：任务正常结束或自己抛错，受管进程归调用方自己收。`runWithWatchdog` 在任务函数正常返回之后、交回结果之前再 `check()` 一遍（磁盘、GPU 健康、显存）：帧外写超了、轮询还没赶上的越线，照样强杀名下进程并以越线的错拒绝，不当成功交回。任务自己抛错的不再查；任务函数不要自己 `close()`（先关了，这最后一查做不了，报 `usage.bad-argument`）。调度器抢占（租约的 `signal` 中止，原因 `'preempted'`）和调用方取消只经 `signal` 转达，不强杀：收不收手仍由单帧超时兜底。

帧计时器与着色器计时器从启动到超时或清除期间保持事件循环运行。轮询计时器在空闲时 `unref`。只要还有 `guard()` 在等待，轮询就保持进程运行。最后一个 `guard()` 结束后释放引用，越线或 `close()` 会直接清除计时器。

### 受管进程与强杀

- `spawnManaged(file, args, { cwd, env, stdio })`：POSIX 上以独立进程组起（`detached`），强杀时向整个进程组发信号，浏览器的 GPU 进程、渲染进程和孙进程一起死；Windows 上用 `taskkill /PID <pid> /T /F`。选项只收这三个键，不收 `shell`、`detached`。`args` 与数组写法的 `stdio` 必须是纯数据数组：原型正好是 `Array.prototype`，没有空洞、多余的键与取值器（元素只从属性描述符里读，取值器一次也不调）。
- `registerProcess(childOrPid, { processGroup })`：登记别处起的进程（例如 Playwright `launchServer()` 的浏览器进程，它本来就是进程组长，传 `processGroup: true`）。只认原型正好是 `ChildProcess` 的对象或进程号（`scheduler` 同理：只认 `Scheduler` 本身的实例，子类不收），并对着进程表查它不是本进程的祖先。
- **名单不留死人**：每个轮询间隔、每次强杀之前先清名单。已经退出、组里也没人的条目除名，之后不再向它的进程号发信号；组长退了组里还有人的，只按进程组发信号。`ChildProcess` 看它自己的退出状态；只给进程号的看那个进程号还在不在。
- 强杀时先拍下进程表，按父进程号与进程组把后代找全（POSIX 用 `ps`），再发信号：没有独立进程组的受管进程，孙进程也杀得到。带宽限的两轮里，SIGKILL 一轮连 SIGTERM 一轮点到的进程号一起发：根进程先死之后，不理 SIGTERM 的孙进程改认 1 号进程，按父进程号已经找不回来。`ps` 不可用时退回「根进程加进程组」。
- `killProcessTree(pid, { signal, processGroup })` 是同一套原语的直接入口。进程号必须是大于 1 的安全整数，不得是本进程、父进程或更上层的祖先，`processGroup` 时不得是本进程所在的进程组；目标已经不在时不发信号、交回 `false`。
- `processIsAlive(pid, { processGroup })`：还没被回收的僵尸进程也算在。

### 显存：账本与探针

两路取大的那个和 `vramQuotaMB` 比：

1. **任务内账本**：`recordVramBytes(bytes)` 累加（非负安全整数），`setVramMB(mb)` 改成绝对值（释放之后往下改）。越线时在调用处同步抛错，同时强杀。账本靠渲染端如实申报，适合宿主运行时自己包住分配入口的场合。
2. **外部探针** `probeVramMB({ pids })`：每个轮询间隔调一次，`pids` 是受管进程树的全部进程号，交回非负有限数（MB）。抛错、交回别的东西、超过 `probeTimeoutMs` 不回话都按超限处理（看不见用量的任务不留在卡上）。探针没回话期间磁盘照常每个间隔查一次。越线或 `close()` 之后不再起探针：正等着的探针当场放弃，`check()` 立刻结算，关闭打断探针不算越线。
   - `createVramProbe()` 在 macOS 上用系统自带的 `footprint` 读进程树的图形内存（`IOAccelerator (graphics)` 的 Dirty 列）。任务不申报也抓得到（`watchdog.test.mjs` 的 A14-7b）。开发时在本机量过一次：每分配一张写满的 2048×2048 RGBA32F 纹理，读数增加约 64 MB；这个数没有写成测试断言。
   - 别的平台用 `nvidia-smi --query-compute-apps=pid,used_gpu_memory --format=csv,noheader,nounits`。**这一路只测过输出解析，没有在 NVIDIA 机器上实测**；这张表只列计算上下文，浏览器 GPU 进程的图形上下文可能不在表里，Windows 的 WDDM 模式下用量常是 `[N/A]`（读不出按探针失败处理）。Windows 上不列进程表，探针只拿得到登记的那个进程号。上 5090 之前要先在那台机器上验证，或注入自己的探针。

### GPU 丢失

`reportGpuLost(reason)` 给渲染端的事件用：页面的 `webglcontextlost`、`GPUDevice.lost`、浏览器断连或 GPU 进程崩溃。`probeGpuHealth({ pids })` 是可选的轮询探针，只有明确交回 `true` 才算健康，不回话按 `probeTimeoutMs` 算失败。两路都是清掉残余进程后报 `failure.gpu-lost`。

### 磁盘口径

`measureWorkspaceQuotaBytes(workspaceDir, { maxBytes, maxFiles })` 交回 `{ bytes, files, complete }`，和账本的 `measureDiskBytes`、工作区快照都不是一个口径：

- **整个工作区都算**：`intermediate/`、`deliver/`、`snapshots/`、`jobs/`、`cache/` 一个不排除。往哪个子目录偷写都算数。
- **文件名按字节读**：Linux 上不是合法 UTF-8 的文件名也数得到（解码成字符串会把名字改坏，文件就漏数了）。这一条的测试只在收这种文件名的文件系统上生效，本机的 APFS 不收，没有在本机跑到。
- **按 `lstat`，不跟符号链接**：链接本身算一个条目（字节是链接文本的长度），不进目标目录、不算目标的大小。工作区自己是符号链接则拒收。
- **`bytes` 逐个文件取逻辑大小与已分配块（`blocks × 512`）里大的那个**：稀疏文件按逻辑大小算，小文件按占用的块算，所以它不小于各文件长度之和。Windows 上拿不到块数，只按逻辑大小。
- **`files` 是全部条目数**，目录也算：空文件、空目录炸弹靠 `maxFiles` 拦。
- 给了 `maxBytes` 或 `maxFiles`，一越线就提前交回（`complete: false`，这时两个数是「至少」）。看门狗就是这样调的，所以越线错上的 `usedBytes`、`files` 是下限。

检查时机：`runWithWatchdog` 排队之前（已经超限就不去排队）、排队期间与任务期间的每个轮询间隔（排队时越线就撤掉排队项）、每帧之前、每帧之后、任务函数返回之后交回结果之前。统计途中消失的文件跳过；目录读不了（被改成不可读）按超限处理。

### 限制

- **统计是同步全量遍历**，每帧前后各一次、每个轮询间隔一次，期间看门狗所在进程的全部计时器都被拖住。评审时在本机量到：2 万个文件的工作区一次约 57 ms，拍一次进程表（`ps`）约 26 ms。`intermediate/`、`cache/` 都算，帧越多越慢；接进出片链路之前要换成增量统计，或把轮询间隔与 `maxFiles` 定得和工作区规模相称。磁盘配额建议总是和 `maxFiles` 一起给，免得文件炸弹把一次统计拖得很长。
- 统计途中目录被换成指向别处的符号链接，这一次会数进别处的条目（只读、只会把任务自己判超限）。
- **杀不到的后代**：自己另起会话或进程组、又脱离了父进程链的后代（两次 fork 加 `setsid`）；零宽限路径上拍完进程表之后才起的、不在受管进程组里的后代。要管住这类任务得靠 A13 的沙箱，不是看门狗。
- **进程号复用**：只给进程号登记的条目、带宽限的两轮信号之间（默认 150 ms）退出的进程，进程号被系统复用时信号会落到无关的进程上。窗口很窄；名单清理把已退出进程的窗口限制在「上一次轮询到这次越线」之间。祖先检查要靠进程表：POSIX 上 `ps` 不可用时、以及 Windows 上，只挡得住本进程与父进程。
- 已经提交给显卡的绘制，进程死后还可能跑完当前这一批，看门狗管不到。A14-8 的夹具因此把每次绘制压小（128×128、每像素 15 万次循环，本机单次约 28 ms），画一次读回一次、按墙钟连画 3 秒，显卡队列里任何时刻最多一次小绘制；`shaderHangMs` 给 250。开始数心跳之前，夹具先用同一个程序画一次读回一次，核对编译链接成功、没有 GL 错误、像素是着色器的固定输出、循环次数已经调到十五万；A14-8b 是负对照，着色器编译不过时拿不到这份回执，A14-8 直接失败，不会被当成「挂起后杀对了」。回执只管到这一步：之后那 3 秒里的每次绘制没有断言（进程在循环中途被杀，交不回东西）。本机（Apple M5 Pro，Metal）连跑 5 遍：恶邻 340 到 351 ms 后被杀，它挂起期间同卡正常任务单帧最长 16 到 37 ms（每遍的数字在测试的诊断行里）；测试只断言像素逐帧一致，没有断言这些耗时。一次提交就占住显卡数秒的大绘制现在不在测试里：早先的夹具连发 30 幅 1024×1024、每像素一百万次循环，那时量到正常任务单帧最多约 150 ms、强杀后 1 秒内回落。
- A14-7 测到的是「越过配额即杀」：恶邻在 128 MB 配额下最多分到 192 MiB 就被杀，正常任务没有经历显卡真被占满的情形。
- node 自己是 1 号进程（容器里）时，改认它的孤儿进程死后没人回收，`processIsAlive` 会一直报活，每次强杀超过 `killWaitMs` 后把它们列进 `survivors`。没有在 Linux 容器里验证。
- Windows 上的行为（`taskkill`、探针）和 NVIDIA 显卡上的探针都没有实测。

## 锁与暂存目录的回收时序

`withFileLock`（账本锁、作业锁、缓存的 `.cache.lock`）与 `atomicWrite` 都先在目标目录里建暂存目录，再用硬链接或改名一步发布。持有期间目标目录随时可能被改名轮换、原路径上重建出新目录，所以回收只按创建时就定下的凭据认，不靠节点号：

1. **暂存目录**名是 `.write-<UUID>`，名字在 `mkdir` 之前就定好。回收时原路径上有就删；没有就列出上一级的兄弟目录（列目录遇到共享冲突退避重试），删掉里面同名的那个。
2. **锁文件**内容是 `<进程号> <UUID>`，同样在建锁之前定好。进程号给陈旧锁清理用（只读第一段，旧格式只有进程号的锁照常清理）；UUID 是这一次持锁的凭据。
3. **释放锁**时每次尝试（含退避重试）都先认主：节点号与建锁时记下的对得上，或者内容是自己的凭据，才删。节点号在硬链接之前就从暂存文件上取到；对得上就不用开文件，句柄耗尽时照样能放锁。原路径上的不是自己的（那是新目录里别人的锁）就到兄弟目录里找自己的那个删掉；上一级已经不在了、或兄弟目录里都没有，才什么也不删。原路径上的锁认不出来（节点号为 0 又读不了内容）、或上一级还在却退避用完仍列不出来（持续 `EBUSY`、句柄耗尽）时报错，不悄悄留下。
4. 从 `mkdir` 暂存目录到硬链接成功之间任何一步遇到轮换，这一次建锁按竞争失败处理、暂存目录按第 1 条回收，然后在新目录里重新建锁。
5. **硬链接成功之后先复核再进临界区**：原路径上确实是自己的锁才调回调。硬链接刚成功目录就被轮换的话，自己的锁落在旧目录里，原路径上是空的新目录或别人的锁：这时按第 3 条回收旧目录里的锁，按剩余等待时间在原路径上重新取；新目录的锁一直被别人占着就照常报 `ETIMEDOUT`，回调一次也不执行。
6. **临界区里的读写认锁所在的那一代目录**：`withFileLock(file, run)` 把一个解析函数传给回调，每次调用按第 3 条的认主规则返回「自己的锁旁边的那个目标路径」。账本追加用它读账、写账（读完再认一次，目录在读账途中被轮换就重读）；作业终态回写用它定位 `job.json`；缓存用它认持锁状态与「核对身份后删除」的帧路径，发布时锁不在原路径上就按目录不在了处理、补建后重来。原路径上新目录里的文件不在这把锁的保护范围内，不读也不写。
7. **放不掉锁要报错，并且能恢复**：释放失败时 `withFileLock` 抛出原错误（回调自己先抛了错就报回调的错），同时在进程内登记这把锁的 UUID。本进程还活着，按进程号的陈旧锁清理不会碰它；下一次有人在这个进程里取同一把锁时，按登记的 UUID 认出来删掉再取。登记只在本进程内有效：别的进程要等这个进程退出后按进程号清理。

拿不到节点号（节点号为 0）的文件系统上这套回收照常成立，只凭名字与内容里的 UUID。缓存另按根目录的设备号与节点号认「同一个根」；节点号为 0 时退回内核给出的真实路径并原样比较，不转小写：区分大小写的卷上只差大小写的是两个缓存根，各用各的锁；本地 APFS、NTFS 上内核已把写法归一。节点号为 0 且内核不归一大小写的卷（个别 FUSE、网络盘）上，同一根的两种写法在临界区里重入会等到锁超时报错，这时统一用一种写法打开缓存。

这是尽力而为：认主之后、删除（或读写）之前的一瞬间再被轮换且新目录里已有别人的锁或文件，按路径操作的接口分不出来。兄弟目录是逐个探的，只在轮换之后才走到；上一级目录极多时会慢。锁文件内容多了 UUID，本次改动之前的代码读不了它，新旧版本不要同时操作同一个工作区或缓存目录。进程在持锁时被杀留下的锁由下一个等锁者按进程号清掉；留在缓存根里的 `.write-*` 由 `prune` 清掉放久了的。

## 多机远程派发（A18）

`remote.mjs` 提供从 A7 作业队列向远端工作站派发作业、独立验签并记入成本账本的协议原语（协议标识 `remote-dispatch/0.1`）。为遵守架构边界守卫（`beiming/kernel/guard.mjs`），本模块不导入 `beiming/` 之外的任何路径；具体 CLI 路径（`cliPath`）或执行回调（`runner`）由宿主显式传入。

- **`planRemoteDispatch({ machine, commit, command, fetch, dest, setup, wait, keep, allowDirty, machinesFile, transport, ssh, shell, root, cliPath })`**：校验 1–64 字符 ASCII 机器标识（不得以 `-` 开头、不得以 `.` 结尾且不得为 Windows 保留设备名）、40 位小写十六进制 `commit`、非空纯字符串数组 `command`（禁止空洞与 NUL 字节）、安全的 `ssh` 目标（禁止以 `-` 开头或含空白）以及安全相对路径 `fetch`（拒绝绝对路径、`..`、`.`、反斜杠、控制字符、Windows 保留设备名及大小写冲突重复路径），生成不经 shell 拼接的 `args` 数组。
- **`verifyRemoteArtifacts(manifest, artifactRoot, { throwOnError, requireFiles })`**：拒绝非普通对象选项与符号链接根目录；对 `manifest.files` 每条记录逐段 `lstat`、核对 `realpathSync` 落在 `artifactRoot` 内，再以 `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` 打开常规文件流式重算字节数与 SHA-256（读完再核 `dev`/`ino` 防替换），并按大小写折叠键交叉核对 `manifest.fetchProblems`、`manifest.fetched` 与 `manifest.envelope.outputs`。返回 `{ ok, root, verified, problems }`；`throwOnError: true` 时抛 `remote.artifact-integrity`。
- **`dispatchRemoteJob(spec, { runner, cliPath, cwd, env, signal, timeoutMs, verify = true, artifactRoot, cost })`**：调用注入的 `runner(plan, { signal })` 或以 `process.execPath` 启动 `[cliPath, ...plan.args]`（不使用 shell；`timeoutMs` 对两种方式都生效；超时与取消先对进程组发 `SIGINT`、等 `reportGraceMs`（默认 `REPORT_GRACE_MS`）再整组 `SIGKILL`，执行函数同样只等 `reportGraceMs`；中止之后的成功一律判 `remote.aborted` 或 `remote.timeout`，用量照常带上，次序与进程树清理见[停止路径上的结算与待补账](#停止路径上的结算与待补账)），解析 JSON 信封与运行记录，强制校验 `manifest.sha`、`runId` 格式、内层失败状态、声明 `fetch` 完整落盘及 `verifyRemoteArtifacts`，对远端回报的 `tokensByTier` 与 `frameMetas` 按账本白名单清洗，返回纯 JSON 对象 `{ ok, runId, sha, machine, manifestPath, outputs, cost, remote }`（不透出私有 `hostname` 或 `machineProfile`）。远端非 0 退出、被信号终止、超时、提交不符、缺取回项或验签失败时抛出带 `cost` 的结构化错误，确保队列在失败终态仍能记账。
- **`createRemoteJobHandler(options)`**：返回可直接挂入 `loadQueue(dir, { handlers: { remote } })` 的异步执行器，在 `step('remote-dispatch', ...)` 中运行并把远端回报的 `wallMs`、`gpuSeconds`（仅在实测回报时写入，未回报时保持 `gpuKnown: false`）、`tokensByTier`、`renderedFrames`、`deliveredFrames` 结算进 `jobs/ledger.jsonl`。宿主侧的 `runner`、`cliPath`、`cwd`、`env`、`verify`、`timeoutMs`、`machinesFile`、`transport`、`ssh`、`shell`、`root`、`dest` 均严格由工厂选项钉死，作业 `payload` 不得覆盖传输、目标目录、校验开关或注入成本。
