# tools/lookdev-spectral

零外费 LookDev 提速闭环：**CC0-1.0 四栏许可 Fail-Closed 审计** + **合焦前景 Crop 高频频谱偏差诊断（DoF 保护）**。纯 Node、离线、确定性，不联网、不调付费 API。

```bash
node tools/lookdev-spectral/cli.mjs --audit records.json --root <目录> [--json]
node tools/lookdev-spectral/cli.mjs --evaluate input.json --root <目录> [--out report.json] [--json]
node --test tools/lookdev-spectral/test/*.test.mjs
```

退出码：0 通过；2 用法错误；4 闸门不通过（许可、必过栏、非法 Crop、路径逃逸）。

## 许可审计（`license-audit.mjs` / `pbr-index.mjs`）

每条记录必须带 `code_license`、`asset_or_weights_license`、`dep_model_licenses`、`geo_restrictions` 四栏。空 / null / 未知一律拒收；命中黑名单（含 `non-commercial`、`research-only`、`gpl-3.0`、`agpl` 等）硬拦截；`pbr-asset` 的资产许可只认 `CC0-1.0`，工具的 `code_license` 只认 `MIT` / `Apache-2.0` / `BSD-3-Clause`（`CC0-1.0` 不算工具代码许可）；声明了地域限制的拒收；0 条记录判不通过。`pbr-index.mjs` 在审计通过后按类别、平均色 / 亮度、高频纹理描述子（`hf`，0..1）确定性排名取 Top-K，整张索引只要有一条违规就拒绝检索。

## 频谱评估（`spectral.mjs`）

`hfEnergyDevPct` = 渲染与参考在**显式合焦 Crop**上、径向频率 > 0.25 周期/像素的功率占比的相对偏差（汉宁窗 + 2D FFT）；同时给出 Laplacian 方差比。`focusCrop` 全部分量 ≤ 1 按归一化坐标，否则按像素。

- 缺 `focusCrop`、越界、零面积、NaN 拒收。
- 微距镜头（`camera.macroDofRequired: true`）下 `camera.useDof: false` 或 `disableDofForSpectral: true` 直接拒收；非微距关景深则 `dofPreserved=false`。
- 报告里 `mustPass`（`endToEndSec <= 120`、`|hfEnergyDevPct| < 25`、`licenseAuditPassed`、`dofPreserved`、`allPassed`）与 `referenceOnly`（如 `criticScore`）是互斥的顶层字段，参考栏不参与 `allPassed`。缺任何必过栏输入（含 0 条许可记录、参考图 Crop 无高频能量）都拒收。
- `suggestion` 按偏差符号给出有界（单步 ±0.35）的 Bump / Displacement / Roughness / UV-Scale 微调。

## 路径安全

输入、PNG、输出路径必须解析（`realpath`）到 `--root` 之内：拒绝 `..` 段、绝对路径越界与符号链接逃逸，输出目标是符号链接时拒绝写入。PNG 与 JSON 用同步读写，句柄随调用释放。
