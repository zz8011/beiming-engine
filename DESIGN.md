# DESIGN.md: 北冥引擎前端界面总索引契约 (zz8011/beiming-engine)

> Entity: org:wonderx
> Last Updated: 2026-12-16
> Repository: `zz8011/beiming-engine` (Entity A 前端/工作台与作品站独立视觉契约索引)

## 1. Repository UI Inventory & Design Read (Three Dials)

本仓 (`zz8011/beiming-engine`) 仅服务于主体 A (`org:wonderx`) 的两套独立前端界面, 各自拥有独立的 `DESIGN.md` 与色板/版式体系, 互不混用:

| Surface | Path & Contract | Design Read | `DESIGN_VARIANCE` | `MOTION_INTENSITY` | `VISUAL_DENSITY` | Color Mode Policy |
|---|---|---|---|---|---|---|
| 北冥工作台 (Beiming Workbench) | [core/api/workbench/DESIGN.md](core/api/workbench/DESIGN.md) | 零框架、零彩度暗色工程台面, 服务本地审片与参数试渲 | `2` | `3` | `8` | Dark-only (`color-scheme: dark`), 纯中性灰 + 3 个语义色 |
| 北冥作品站 (Beiming Showcase Site) | [site/DESIGN.md](site/DESIGN.md) | 黄昏 -> 纸上 -> 入夜的一页式滚动叙事作品站, 服务访客与展示 | `7` | `8` | `4` | 随滚动切换 `[data-theme]` (`dusk` -> `paper` -> `night`), 无手工开关 |

## 2. Colors (Zero Pure `#000`/`#fff` Baseline)

- **统一底线**: 全仓两套界面的设计令牌均以 OKLCH 为主 (见 `core/api/workbench/styles.css` 与 `site/css/tokens.css`), 严禁在设计契约中推荐纯 `#000` 或纯 `#fff`。
- **各自独立**: 工作台采用无彩度中性灰 (`chroma = 0`) + `--ok`/`--warn`/`--bad` 三语义色; 作品站采用带紫调的暖纸与夜色令牌 (`--paper`/`--ink`/`--night`/`--mist`) 与单一窗灯金强调色 (`--lamp`, 面积 `<= 10%`), 二者不可互相覆盖。

## 3. Typography (Max 3 Families per Surface)

- 每个独立前端界面最多使用 3 套字体族, 严禁额外引入无规范的第三方字体:
  - 工作台: 系统 `--sans` / `--mono` (`tabular-nums slashed-zero`) / `--serif` (仅顶栏字标)
  - 作品站: `Ma Shan Zheng` (子集化毛笔展示字) / 系统中文 `--sans` / `Barlow` (数字与西文小标签)
- 全仓中文界面严禁使用斜体, 严禁在文案与文档中引入 U+2014 em dash 破折号 (替代方案统一为逗号、冒号、句号或 `·`)。

## 4. Layout & Surface Isolation Boundaries

- 工作台聚焦高精度双画框 + 时间条 + 修改单联动, 桌面端锁高 `100dvh`, 移动端 `<= 860px` / `<= 720px` 切换为流式操作流。
- 作品站采用 12 栏非对称编辑式版面与接触印样平铺画廊, 禁用 SaaS 通用均等卡片网格。
- 任何新增或改版前端页面必须先归属到上述对应子目录契约, 或在获得主人明确需求后为新应用单建独立 `DESIGN.md`。

## 5. Motion & Reduced-Motion Baseline

- 两套界面均使用明确定义的时长与缓动曲线 (工作台 `120ms`/`220ms` 交互过渡 + `cubic-bezier(0.2, 0, 0, 1)`; 作品站 `160ms`/`280ms` + GSAP `expo.out` / `power4.out`), 禁用 `bounce` / `elastic` 与 `transition: all`。
- 必须完整实现 `@media (prefers-reduced-motion: reduce)` 降级路径, 保障无障碍与低算力设备可阅读、可交互。

## 6. Do's and Don'ts (Entity Isolation & Global Redlines)

### Do
- 修改任一前端界面前, 先读取对应的专属契约 (`core/api/workbench/DESIGN.md` 或 `site/DESIGN.md`) 与源码令牌文件。
- 保持移动端与桌面端语义层级清晰、键盘可达 (`:focus-visible` 描边清晰)、关键操作标签明确 (动词 + 宾语)。
- 所有前端产物与测试路径严格遵守仓库守卫 (`npm run check:pre-push` 与 `node tools/repo-check.mjs`)。

### Don't
- **严禁与主体 B 混同 (物理隔离红线)**: 本仓 `DESIGN.md` 体系仅限主体 A (`org:wonderx`) 仓库内部前端使用, 严禁将主体 B 的视觉风格、业务词汇或配置文件混入本仓, 也严禁将本仓风格强加给主体 B。
- **严禁把单一项目风格写死为全局铁律**: 禁止将工作台的暗色零彩度工程风写死为作品站或其它项目的强制规则, 反之亦然。
- **严禁新建 `.orca/bot-tools.json`**: 统一派单与轨道门禁仅读取 `.orca/track-policy.json`, 任何情况不得生成或提交 `.orca/bot-tools.json` (`tools/pre-push-check.mjs` 硬拦截)。
- **严禁引入反模式**: 禁止推荐纯 `#000`/`#fff`, 禁止使用 U+2014 破折号, 禁止玻璃拟态卡片堆叠、渐变标题字、无依据大数字 KPI 网格。

## 7. Verification Gate (Required Before Merge)

全仓所有涉及前端界面的 PR 合并前, 必须统一满足以下 4 项硬门禁:

1. **Preflight Check**: 对变更前端目录试跑 `node ~/.agents/skills/design-taste/scripts/preflight.mjs` (若目标环境已安装该脚本), 确保 `HARD` 违规为 `0`; 同时通过仓库门禁 `npm run check:pre-push` (exit 0)。
2. **Visual Evidence**: 采集 `desktop:1280x800,mobile:390x844` 双视口渲染截图并核验布局与对比度无回归。
3. **Zero Browser Runtime Errors**: 浏览器实测 `console.error = 0`、`pageerror = 0`、网络资源 `404 = 0`。
4. **Zero Mobile Horizontal Overflow**: 移动端 `390x844` 视口横向溢出为 `0` (`scrollWidth <= innerWidth`), 无截断、遮挡或不可点控件。
