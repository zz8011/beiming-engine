# beiming/：契约制片子系统

本目录维护契约制片系统与旧入口薄兼容适配层，与仓库新的 `core/` 5 层严格 DAG 核心引擎（`foundation` → `kernel` → `backends` → `comp`/`jobs` → `api`，规范见[核心引擎重构规范](../docs/specs/2026-12-06-core-refactor-spec.md)）协同并存；既有路线作品与工具仍从原有入口运行。

## 目录

| 目录 | 管什么 |
|---|---|
| [kernel](kernel/README.md) | 契约、时间线、事件、随机流、插值 |
| [sources](sources/README.md)、[host](host/README.md) | 帧源与宿主 |
| [comp](comp/README.md)、[observe](observe/README.md)、[verify](verify/README.md) | 合成、感知、验收 |
| [cards](cards/README.md) | 技术卡（含 `asset.forma`） |
| [calib](calib/README.md)、[bench](bench/README.md) | 校准场景与回归入口 |
| [api](api/README.md)、[jobs](jobs/README.md)、[infer](infer/README.md) | 八动词的渲染接线与插件登记、作业、异步推理 |

一级组件（共 12 个）由[目录归属表](kernel/contracts/ownership/ownership.json)登记。每个组件的 `README.md` 随实现更新，入口预算为 1500 token，按 UTF-8 字节数除以 3.5 向上取整。CI 通过 `npm run check` 执行这项检查，本地可单跑 `npm run check:repo -- --only core.component-docs`。

当前进展与边界：硬表面片型已于 2026-12-08 批准默认切至核心帧源（28 天并行对照期至 2027-01-05，见[硬表面核心接管](bench/takeover/hard-surface/README.md)）。仓内几何内核 `packages/forma/` 通过资产卡 [asset.forma](cards/asset/forma/card.json) 接入本系统；B 路线仓内原生运行时源码位于 `packages/raea/`，与 `beiming/` 保持独立边界。作业存储与协议层通过 `core/jobs/legacy-adapter.mjs` 与 `core/api/http-compat.mjs` 向 `core/` 5 层 DAG 提供兼容衔接。

## 三条依赖规则

1. `kernel` 不依赖任何帧源和渲染库。
2. 新旧目录之间默认禁止互相引用：[依赖检查](kernel/guard.mjs)仅按决定 D23（[docs/DECISIONS.md#D23](../docs/DECISIONS.md#D23)）放行旧目录静态引用 `core/foundation/`、`core/verify/`、`core/backends/webgpu/` 三个叶子目录（及受审静态边界）；`core/` 与 `beiming/` 不得引用旧目录，默认与拆仓模式均零豁免拦截。
3. 跨组件只通过契约说话。要别的组件改东西，提变更单，不直接改。

CI 执行 `node beiming/kernel/guard.mjs`。拆仓验收用 `node beiming/kernel/guard.mjs --standalone`，逐条报告仍需迁移的引用。
