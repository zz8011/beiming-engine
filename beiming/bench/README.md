# beiming/bench：回归场景入口

本目录在 P2-S4b 之后只保留最小回归入口：

- `index.mjs`：跑全部回归场景的最小 runner。
- `scenarios/index.mjs`：10 个高信号回归场景（4 公开 + 6 探针）的注册表。
- `seeds/ccore-concepts/`：上游 CCORE 概念种子表与许可文件，按 MIT 保留。
- [takeover/hard-surface/README.md](takeover/hard-surface/README.md)：硬表面核心接管正式记录与公开摘要（`record.json`、`summary.json`，2026-12-08 起 28 天并行对照期至 2027-01-05）。

出题、看板、考试、发布等链路已整体拆除；需要新场景时先扩 `beiming/calib/`，再在这里注册。

运行：

```sh
node beiming/bench/index.mjs
node --test beiming/bench/**/*.test.mjs
```

场景与检查器定义见 [`beiming/calib/README.md`](../calib/README.md)。
