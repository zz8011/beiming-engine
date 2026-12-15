# DESIGN.md: 北冥工作台 (Beiming Workbench)

> Entity: org:wonderx
> Last Updated: 2026-12-16
> Scope: `core/api/workbench/` (`index.html`, `styles.css`, `styles-review.css`, `app.mjs` 及各 Surface 视图模块)

## 1. Design Read & Dials (from design-taste)

- **Design Read**: 面向导演与制片本地审片、试渲调参的零框架、零彩度暗色工程台面: 左右双画框实时对齐已出帧与试渲帧, 下方以整片时间条与修改单承接帧级反馈, 界面本身不带色相以免干扰画面色彩判断。
- **DESIGN_VARIANCE**: `2` (低方差功能布局: 桌面端 `> 860px` 采用固定双栏画框 + 跨栏时间条/修改单/事件日志的 7 行网格, 通过 `--under-h` 锁定参数区高度防止换帧跳动; `#surface-frames[data-empty]` 时试渲画框自动撑满 `1 / -1`。)
- **MOTION_INTENSITY**: `3` (克制的功能反馈动效: `120ms` / `220ms` / `420ms` 统一减速曲线 `cubic-bezier(0.2, 0, 0, 1)`, 仅用于状态切换、局部淡入与空态/有帧态切换时的 `flip()` 位移, 并严格响应 `prefers-reduced-motion: reduce`。)
- **VISUAL_DENSITY**: `8` (高密度工程工作台: `13px/1.4` 基准字号, `10px–13px` 等宽等宽数字读数即控件, 桌面控件高 `22px–28px`, 窄屏 `<= 860px` / `<= 720px` 自动放大至 `36px–44px` 触控区。)
- **Color Mode Policy**: Dark-only (`<meta name="color-scheme" content="dark">` 与 `:root { color-scheme: dark; }` 双重锁定)。不提供浅色主题切换, 确保中性灰台面不对审片画面产生环境色偏。

---

## 2. Colors (Prefer OKLCH; Zero Pure `#000`/`#fff`)

所有界面颜色集中定义在 `core/api/workbench/styles.css` `:root`, 全部采用无彩度 (`chroma = 0`) 的 OKLCH 中性灰阶与 3 个功能语义色:

### Canvas & Surfaces
| Token | Value (OKLCH) | Role |
|---|---|---|
| `--stage` | `oklch(0.105 0 0)` | 画面视口底 (`.wb-stage`)、时间条轨道底 (`.wb-reel`)、输入框内底 (`.wb-ann-input`, `.wb-rev-json`) |
| `--frame` | `oklch(0.165 0 0)` | 页面画布 (`body`)、移动端吸顶顶栏 (`.wb-top`)、日志区 (`#surface-events`)、导入抽屉 (`.wb-rev-import`) |
| `--panel` | `oklch(0.195 0 0)` | 交互面板 (`.wb-under`, `#surface-review`)、停机横幅 (`.wb-down`)、审批条 (`.wb-approvals`)、浮层气泡 (`.wb-ann-composer`, `.wb-ann-pop`) |
| `--lift` | `oklch(0.24 0 0)` | 悬停抬升态 (`.wb-thumb:hover`, `.wb-rev-item:hover`, `.wb-ann-chip[data-on]`, `.wb-reorder-chip[data-drop]`) |

### Ink & Contrast (>= 4.5:1 body / >= 3:1 large)
| Token | Value (OKLCH) | Role |
|---|---|---|
| `--fg-1` | `oklch(0.975 0 0)` | 主标题 (`.wb-film`)、当前选中项、实心主按钮底色、焦点外描边 |
| `--fg-2` | `oklch(0.87 0 0)` | 正文默认值 (`body`)、参数输入值、次级按钮文字 |
| `--fg-3` | `oklch(0.72 0 0)` | 次要标签 (`.wb-mark`, `.wb-rev`, `.wb-link`)、日志正文、静默按钮 |
| `--fg-4` | `oklch(0.61 0 0)` | 暗色元信息 (`.wb-at`, `.wb-lane-head`, `.wb-rev-coord`) |
| `--fg-5` | `oklch(0.44 0 0)` | 占位符、禁用态文字、分隔符、未激活时间条帧号 |
| `--on-primary` | `oklch(0.13 0 0)` | 实心主按钮 (`.wb-btn-primary`) 与 `--warn` 激活标记上的深色前景色 |

### Single Accent Policy (< 80% Saturation) & Borders / Semantic
- **Accent Policy**: 本工作台刻意不设品牌彩色强调色 (`界面不带颜色`), 主操作 `.wb-btn-primary` 使用高对比无彩度 `--fg-1` 填充搭配 `--on-primary` 文字, 避免与画面内色彩竞争。
- **Borders**: `--line: oklch(0.275 0 0)` (结构分割线与控件描边)、`--line-soft: oklch(0.225 0 0)` (参数行分割与禁用态描边)、画框边缘微弱描边 `box-shadow: 0 0 0 1px oklch(1 0 0 / 0.07)`。
- **Semantic (only 3 hues)**:
  - `--ok`: `oklch(0.80 0.16 150)` (连接正常状态点、修改单正常反馈)
  - `--warn`: `oklch(0.83 0.15 85)` (重连中/断线预警、画面批注图钉与框选、时间条标记与裁剪手柄、待保存排序)
  - `--bad`: `oklch(0.74 0.17 27)` (后台停机、试渲/提交/导入报错、剪除区间 `color-mix(in srgb, var(--bad) 22%, transparent)`)

### Current Baseline vs Target Contract
- **当前基线事实**: `core/api/workbench/styles.css` 在需要 `mix-blend-mode: difference` 做像素反相的寻像器/卷帘线/播放头处仍保留了字面量 `#fff` (`.wb-wipe-line` L123、`.wb-bbox` L124、`.wb-crosshair` L174、`.wb-aim`/`--ring`/`--ping` L186-189、`.wb-reel-head`/`.wb-reel-ghost` L234-236)。
- **目标契约**: 任何新表面、文字、边框与普通控件严禁使用纯 `#000` 或 `#fff`, 一律使用 `--stage` / `--frame` / `--panel` / `--fg-1` 等 OKLCH 令牌; 上述反相叠层仅作 `mix-blend-mode: difference` 已知基线例外记录, 后续评估替换为近白或保留隔离注释。同时需定期复核 `--fg-4` (`0.61`) 在 `--panel` (`0.195`) 上的承载信息对比度是否满足 >= 4.5:1。

---

## 3. Typography (Max 3 Families)

仅使用系统内置字体栈 (共 3 个族, 零外部字体网络请求, 保证离线本地可用):

| Role | Token & Stack | Usage |
|---|---|---|
| Body / UI | `--sans`: `-apple-system, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Microsoft YaHei", "Noto Sans CJK SC", system-ui, sans-serif` | 全局 `body` 基准 `13px/1.4`, 动作/批注/修改单/日志 `12px`, 辅助标签与切换按钮 `11px` |
| Mono / Data | `--mono`: `ui-monospace, "SF Mono", "Cascadia Mono", "JetBrains Mono", Menlo, Consolas, "Noto Sans Mono CJK SC", monospace` | 配合 `font-variant-numeric: tabular-nums slashed-zero`: 帧号、版本号、镜头选择、时间条刻度、参数表、报错原文 (`10px–13px`) |
| Display (Wordmark only) | `--serif`: `"Songti SC", "STSong", "Source Han Serif SC", "Noto Serif CJK SC", serif` | 仅用于顶栏品牌字标 `.wb-mark` (`14px`, `letter-spacing: 0.28em`, "北冥") |

### Explicit Bans
- 严禁引入第 4 套字体或加载远程 Webfont。
- 中文严禁使用斜体 (`italic`); 强调仅通过 `--fg-1` 亮度与 `font-weight: 600` 表达。
- 所有帧号、参数数值、版本号、时间戳、批注坐标严禁使用比例数字, 必须保持 `tabular-nums slashed-zero` 防抖动。
- 新建文本元素避免低于 `11px` (当前基线仅 `.wb-reel-shots`、`.wb-reel-cell`、`.wb-thumb small`、`.wb-ann-idx`、`.wb-trim-badge` 为 `10px`)。

---

## 4. Layout, Spacing & Depth

### Layout Structure
- **Desktop (`> 860px`)**: `body` 为 `100dvh` 锁高视口 (`grid-template-rows: auto minmax(0, 1fr); overflow: hidden`), `.wb` 为双栏 7 行网格 (`grid-template-columns: minmax(0, 1fr) minmax(0, 1fr)`, `grid-template-rows: auto auto minmax(clamp(280px, 34vh, 380px), 1fr) auto var(--under-h, max-content) max-content auto`)。`#surface-frames` 与 `#surface-probe` 使用 `display: contents` 使左右画面与下方操作栏严格行对齐。
- **Breakpoints**:
  - `@media (max-width: 860px)` (`styles.css`): 切换为纵向自然流 (`body` `overflow: auto`), `.wb-top` 吸顶, 画面宽度按 `min(100cqw, calc(60dvh * var(--ar, 1.7778)))` 封顶, 触控按钮与参数行放大。
  - `@media (max-width: 720px)` (`styles-review.css`): 修改单、批注输入条、剪辑工具栏改为自动换行与全宽输入框 (`min-height: 36px`), 防止横向溢出。

### Spacing Scale (4px / 8px Discipline)
- **Current Baseline vs Target Contract**:
  - 当前真实代码常见数值为紧凑工程步进: 顶栏/轨道/面板内边距水平 `14px`, 舞台内边距 `30px 30px 34px` (窄屏 `38px 14px 46px`), 参数网格间距 `14px 28px`, 控件间距 `4px / 6px / 7px / 8px / 10px / 12px` (存在非 4px 倍数历史值)。
  - 目标契约: 新增面板或重构间距时严格对齐 4px/8px 网格 (`4px, 8px, 12px, 16px, 24px, 32px`), 既有数值未经视觉回归验收不得擅改。

### Border Radius Scale
- `0px`: 读数型与输入型控件 (`.wb-ch`, `.wb-frame-no`, `.wb-input`, `.wb-thumb`, `.wb-ann-input`, `.wb-rev-import-text`, `.wb-rev-json`, `.wb-edit-note-input`)
- `2px`: 标准按钮与状态胶囊 (`.wb-btn`, `.wb-ann-chip`, `.wb-edit-reorder-tog`)
- `50%`: 状态圆点、画框批注点、寻像器瞄准圈、时间条标记点 (`.wb-dot`, `.wb-ann-pin`, `.wb-ann-draft-pin`, `.wb-aim-ring`, `.wb-ping`, `.wb-reel-mark`)

### Explicit `z-index` Scale
- **Current Baseline vs Target Contract**: 当前 CSS 直接使用整数层深 (`2` 吸顶顶栏/激活标记/时间条叠加层, `3` 播放头/幽灵指针/裁剪层, `4` `.wb-ann-layer`, `5` `.wb-trim-badge`, `6` `.wb-ann-composer` / `.wb-ann-pop`), 尚未抽为 `--z-*` 变量。
- **目标契约**: 保持 `0` 到 `6` 的克制层级, 严禁出现 `99` / `999` / `9999` 魔法数; 后续若整理令牌, 应统一映射为 `--z-base: 0`, `--z-overlay: 2`, `--z-playhead: 3`, `--z-ann-layer: 4`, `--z-badge: 5`, `--z-popover: 6`。

### Cards Discipline
- 禁用圆角阴影卡片与装饰性分隔框: `.wb-card-group` 是无边框、无背景的 `<fieldset>`, 仅靠 `legend` 标题与 `1px solid var(--line-soft)` 上边框分割 `.wb-param-row`, 网格采用 `repeat(auto-fill, minmax(232px, 1fr))`。

---

## 5. Motion & Interaction States

### Easing & Duration (<= 300ms for Interactive Transitions)
- CSS (`styles.css`) 与 JS (`dom.mjs`) 共享同一套常数:
  - `--t1: 120ms` (`T_FAST`): 悬停、按下、输入聚焦描边、时间条帧高亮
  - `--t2: 220ms` (`T_BASE`): 压暗遮罩 (`.wb-veil`)、淡入 (`wb-fade`)、状态点色变、脏标线、进度条推进
  - `--t3: 420ms` (`T_MOMENT`): 仅用于非频繁布局切换 (`flip()` 位置过渡、空态到有帧态淡入、后台停机画面压暗)
  - `--ease: cubic-bezier(0.2, 0, 0, 1)` (`EASE`)
- **Explicit Bans**:
  - 严禁使用 `transition: all`, 所有过渡必须显式列举属性 (`color`, `background-color`, `border-color`, `opacity`, `transform`)。
  - **Current Baseline vs Target Contract on `scale(0)`**: 当前代码在按钮按下使用 `transform: scale(0.97)`, 在细线指示器使用单轴 `scaleX(0)` (`.wb-thumb::after`, `.wb-prog > i`) 与 `scaleY(0)` (`.wb-param-row::before`)。任何容器、浮层、弹窗或卡片严禁使用 `scale(0)` 进出场动画; 新增交互过渡时长必须 `<= 300ms`。

### `prefers-reduced-motion: reduce`
- `styles.css` 与 `styles-review.css` 均内置 `@media (prefers-reduced-motion: reduce)` 强制 `animation: none !important; transition: none !important;` 并隐藏 `.wb-scan`; `dom.mjs` 的 `play()` 主动检测 `matchMedia('(prefers-reduced-motion: reduce)')?.matches` 并跳过 Web Animations API 动画。

### 8 Required Component States
1. **Default (Rest)**: `--panel` / `--frame` 底色, `--line` 1px 边框, `--fg-2` / `--fg-3` 文字。
2. **Hover**: `.wb-thumb` / `.wb-rev-item` 切换至 `--lift` 底色; `.wb-btn` / `.wb-ann-chip` 边框亮至 `--fg-3`, 文字升至 `--fg-1`; `.wb-input` 显示 `--line` 边框; `.wb-frame-no` 出现 `--fg-5` 底线。
3. **Active / Pressed**: `.wb-btn:active` 触发 `scale(0.97)`; `.wb-thumb:active` 底色为 `--line`; `[aria-pressed="true"]` / `[data-on]` / `[data-active]` 以 `--fg-1` 下划线或高亮边框标识。
4. **Focus-visible**: 全局 `:focus-visible { outline: 1px solid var(--fg-1); outline-offset: 1px; }`; 文本与数字输入框聚焦时边框亮至 `--fg-1` (窄屏 `.wb-frame-no:focus` 改用底部 `1px` 线性渐变以免撑高布局)。
5. **Disabled / Inert**: `:disabled` 使用 `--line-soft` 边框、`--fg-5` 文字、`cursor: default` 并取消缩放; 后台停机 (`[data-down]`) 时 `top-bar.mjs` 通过 `inert` 冻结画框准星/时间条/按钮并设 `.wb-form input` 为 `readOnly`, 同时保留 `#surface-review` 与 `.wb-ann-layer` 完整可读写与可复制能力。
6. **Loading / Busy**: `.wb-view[data-busy]` (超过 `BUSY_NOTICE_MS = 250ms` 触发) 开启 `0.5` 不透明度 `.wb-veil` 与底部 1px `.wb-scan` 往复扫描; `.wb-dot[data-s="busy"]` 执行 `wb-breathe` 呼吸; `.wb-reel-cell[data-stale]` 将旧版本缩略图降至 `opacity: 0.3`。
7. **Empty**: `#surface-frames[data-empty]` 隐藏帧区让试渲占满整宽; `.wb-under:empty` 自动去掉上边框 (当同排另一侧非空时通过 `:has()` 补齐分割线); `.wb-rev-empty` 展示空修改单引导; `.wb-at:empty` 等读数容器自动 `display: none`。
8. **Error / Conflict**: `.wb-probe-error`、`.wb-conflict`、`.wb-rev-error`、`.wb-approval-fail`、`.wb-raw` 一律以 `--mono` 等宽字体与 `--bad` 语义红原样呈现并开启 `user-select: text` 便于复制; 非法输入带 `[data-invalid]` 红色描边; 断连超过 `DOWN_AFTER_MISSES = 3` 次展示 `#wb-down` (`role="alert"`)。

---

## 6. Do's and Don'ts (Project-Specific Anti-Slop)

### Do
- 动作文案采用简洁「动词 + 宾语」或明确指令 (如 `试渲`、`提交`、`放弃`、`替换导入`、`合并导入`、`查看 JSON`、`清空`、`删除条目`)。
- 窄屏触控目标对齐 `>= 44px` 标准: **Current Baseline vs Target Contract** 当前 `<= 860px` 已将 `.wb-approval` 行高与 `.wb-reel-play` 设为 `44px` / `40px`, `.wb-btn` 设为 `40px`, `.wb-btn-s` / `.wb-thumb` / `.wb-ann-tog` 设为 `36px`; 后续迭代应在不破坏紧凑横排的前提下把移动端核心触控区向 `>= 44px` 收敛。
- 保持 `setChildren()` DOM 原位复用, 绝不在轮询重绘时销毁重挂焦点元素或打断输入法组字。
- 报错、冲突提示与修改单备注始终保留 `user-select: text`。

### Don't
- 严禁在文案、注释与契约中使用 U+2014 全角破折号或双连字符破折号, 改用逗号、冒号、句号或中圆点 `·`。
- 严禁使用渐变文字 (`background-clip: text`)、玻璃拟态 (`backdrop-filter`)、阴影悬浮卡片、卡片左侧粗彩条或均等三栏 KPI 大数字卡。
- 严禁在界面中加入品牌装饰彩、霓虹发光或高饱和度色块 (`界面不带颜色`)。
- 严禁使用 `transition: all` 或容器级 `scale(0)` 弹出动效, 严禁把纯 `#000`/`#fff` 作为表面或文本推荐令牌。
- **全局隔离禁令**: 严禁把北冥工作台的「暗色零彩度工程风」写死为本仓 `site/` 或其它仓库/主体 B 项目的全局铁律。

---

## 7. Verification Gate (Required Before Merge)

所有涉及 `core/api/workbench/` 的前端改动合并前必须全部通过以下 4 项门禁:

1. **Static Design Preflight**: 运行 `node ~/.agents/skills/design-taste/scripts/preflight.mjs` (若目标环境存在该脚本) 检查 `core/api/workbench/`, 要求 `HARD` 违规为 `0`; 同时通过 `npm run check:pre-push` 与 `node --test core/api/workbench/*.test.mjs`。
2. **Visual Evidence**: 使用 `visual-evidence` 采集 `desktop:1280x800,mobile:390x844` 双视口实机截图, 人工/多模态核验双画框对齐、时间条与修改单无遮挡重叠。
3. **Browser Runtime Cleanliness**: 浏览器端实测 `console.error = 0`、`pageerror = 0`、静态资源与接口请求 `404 = 0`。
4. **Mobile Overflow & Touch Check**: `390x844` 移动端视口横向溢出为 `0` (`scrollWidth <= innerWidth`), 修改单与批注浮层不截断、不超出屏幕边界。
