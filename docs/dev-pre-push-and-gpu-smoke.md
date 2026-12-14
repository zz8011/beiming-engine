# 推送前硬包与真 GPU 30 秒冒烟

> 读者：提交改动并推送的开发者与 agent｜状态：工程规范｜适用范围：本仓库全部分支

轨道策略只有一份：`.orca/track-policy.json`（统一派单器读它）。它把改动按 **Blast Radius** 分成三档——Track 1 小改动（≤5 个文件、≤250 行、≤3 个新 import，不做多候选扇出）、Track 2 只读 / 测试扇出（≤3 个候选、只展开一层）、Track 3 疑难（≤3 个候选、48 小时封顶）。命中红线正则或语义触发器的改动不按 Track 1 走。

## 1. 推送前：硬包（Fail-Closed）

推送前跑 `npm run check:pre-push`。下面几条检查并行跑，任一条不过、或总耗时超过预算，都退出 4，不做「大概是」的兜底：

| # | 检查 | 命令 | 分母怎么读 |
|---|---|---|---|
| 1 | 架构守卫 | `node beiming/kernel/guard.mjs` | 末行「扫描 N 个文件，发现 M 个问题」，M 必须是 0 |
| 2 | CI 分流单测 | `node --test tests/ci/ci-plan.test.mjs tests/ci/shards.test.mjs` | `pass / fail / skipped`，fail 与 skipped 必须是 0 |
| 3 | 合规扫描 | `node tools/compliance/scan.mjs --staged`，暂存区与待推送提交各扫一遍 | 末行结论，阻断 0、提示 0 |
| 4 | 静态检查 | 对待检的 `.mjs` 跑 `eslint`（没有待检 `.mjs` 时不跑；有待检 `.mjs` 却找不到 `eslint` 时判失败，不静默放行） | 退出码 0 |
| 5 | 版本与插件清单 | `node tools/sync-agent-versions.mjs --check` | 退出码 0：四家插件清单与技能的版本等于 `package.json`，清单里的 MCP 连接只有 `beiming mcp connect`；版本漂移用 `--write` 同步 |
| 6 | 发行包清单 | `node tools/pack-files.mjs --check` | 退出码 0：`package.json` 的 `files` 等于「随处可用」命令的引用闭包加 `tools/pack-files.extra.json` 的名单；不一致时跑 `node tools/pack-files.mjs` 更新后一起提交 |
| 7 | 轨道策略 | `validateTrackPolicy()` | 0 条错误；策略文件合法、四项硬证据（`allowed_kinds`）互不重复，且 `.orca/bot-tools.json` 不存在 |

**待检文件**是暂存区（`git diff --cached --name-only -z --diff-filter=ACMR`）与待推送提交（`git diff --name-only -z --diff-filter=ACMR <基点>...HEAD`）的去重并集，按 `\0` 分隔，中文与空格文件名不受影响。基点自动取上游 `@{u}`，没有上游时取 `origin/main`，都没有时只看暂存区。所以提交之后、推送之前（暂存区已空）合规扫描与 eslint 查的是将要推送的那批文件，不会空检 0 个文件。对待推送提交，硬包在系统临时目录里造一个一次性的 git 目录（`HEAD` 指向基点、索引读入当前 `HEAD` 的树、对象库借用本仓库），让 `--staged` 正好扫到 `<基点>...HEAD` 的内容；不碰工作区与真正的暂存区，跑完即删。

**预算与快轨线**：硬超时默认 `15000`ms（`--budget-ms <毫秒>` 可调），4 核宿主机也跑得完 1,635 个文件的架构守卫、CI 分流单测、合规扫描与 eslint。子进程到预算还没结束，就连同整棵进程树（含孙进程）一起终止并判失败；总耗时超预算同样退出 4。`3000`ms 只是快轨软告警线：总耗时超过它时记 `slowWarning`（stderr 一条警告，`--json` 信封的 `warnings` 与 `data.slowWarning`），各步耗时照常打印，不影响退出码。要恢复 3 秒硬线，写 `npm run check:pre-push -- --budget-ms 3000`。

`tools/pre-push-check.mjs` 是纯 Node、零第三方依赖，不 `import` `beiming/` 里的任何模块。退出码：0 全部通过；2 用法错误；4 有检查未通过、子进程超预算被终止，或总耗时超预算。

## 2. 推送后：触发独立审阅

推送并开 PR 之后，第一条评论发 `@codex review`。审阅方是 **Anti-Groupthink Judge**：只看策略里 `blind_judge_envelope` 允许的四项硬证据（命令退出码、测试计数、diff 统计、日志摘录），不看作者自评与叙述。

## 3. 远程编译之后的真卡 30 秒冒烟

远程编译通过不等于目标显卡上能跑：着色器绑定表（SBT）与扩展越界只在目标卡的运行时暴露。改动涉及着色器或 GPU 后端时，远程编译出二进制后必须送到目标真 GPU 主机上跑 30 秒二进制冒烟，NVIDIA 驱动、Metal、RADV 三类后端各自至少覆盖一台；冒烟用 `flock` 独占锁串行化，同一台机器同一时刻只有一个冒烟进程：

```sh
flock -w 600 .cache/gpu-smoke.lock <30 秒冒烟命令>
```

冒烟命令本身由各后端的运维脚本提供，本页不写主机名、地址与凭据（Clean-Room）。
