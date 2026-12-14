# 北冥核心引擎重构开发规范（BM-SPEC-2026-CORE-02 · 开源核技术版 · rev 2026-12-06.2）

> **适用范围**：本规范仅约束当前独立实验重构仓（分支 `exp/arch-refactor`，基线 `b0f03ae6`，MIT 开源核）的架构重构、算法优化、插件扩展接口、可靠性工程与测试门禁。

## 0. 执行总则、口径修订与红线

1. **只读禁动区**：严禁修改 `cases/vendor/`、`cases/source/`、`films/beiming-10s/src/`、`LICENSES/`、`THIRD-PARTY.md`、`.claude/`、`.githooks/`。
2. **许可隔离（D21）**：开源主干保持纯 MIT；基于上游 FSL-1.1-ALv2 的 B 路线运行时留在仓内 `packages/raea/`，仓外构建、编译产物不入库，许可与署名按 D21 与 `docs/rights/fsl-boundary.md` 执行。
3. **D16 / D19 实验分支口径修订与 WebGPU 平滑切换硬闸门**：
   - 本重构分支（`exp/arch-refactor`）经负责人 2026-12-06 审定，修订 D16（过渡期 `three` 宿主锁定 `page`）与 D19（拆仓延后至硬表面双盲接管后）的推进顺序，仅作用于重构分支、不触碰原主干。
   - **WebGPU 扶正前置硬闸门**：将 `page`（Playwright）降级为 `optionalDependencies` 之前，`core/backends/webgpu/`（Node + Dawn）必须先补齐 AOV 辅助层（`depth` / `normal` / `objectId`）与 `sceneQuery` 能力，并通过 **Linux / macOS / Windows+AMD 三端烟测 + 与 `page` 双宿主像素对拍（PSNR ≥ 50 dB 且单通道差 > 5/255 占比 ≤ 0.1%）**。未过该闸门前，`page` 宿主保持全功能可用，严禁提前拆残导致图文排版与既有片型断档。
4. **既有协议与错误码兼容硬约束**：
   - 在外部下游消费者完成新 SPI 迁移前，必须保留 `pull-lease/0.1` 协议兼容适配器与 `auth.policy-denied` 错误码登记，严禁无过渡破坏。
   - 新旧错误码提供稳定双向兼容映射表（见 §2.3）；`JobStore` 与 `PackProvider` 均支持通过薄适配层桥接既有作业粒度存储与既有资产目录，不得强制下游推倒重写。
5. **新旧目录零二次搬家原则**：
   - 自 Phase 1 起，所有新实现与算法重构直接落在目标 5 层 DAG 目录（`core/foundation/`、`core/kernel/`、`core/backends/`、`core/comp/`、`core/jobs/`、`core/api/`、`packages/audio/`）；原 `beiming/*` 对应入口改为薄 re-export / 兼容适配器，避免 Phase 1 改旧路径、Phase 3 再搬家返工。
6. **工程与切片纪律**：
   - 不隐藏失败、不加重试掩盖竞态、不放宽超时、不跳过检查、不写空 `catch`。
   - 4 个 Phase 严格串行；同一 Phase 内按互不重叠的目录边界拆分为 `≤ 1,000 LOC` 独立切片并行执行（严禁多 worker 同时写同一文件），每切片与每 Phase 结束须经锁 SHA 独立只读审查 + 全 Gate 实测达标才进入下一阶段。
   - 按文件名暂存（禁用 `git add -A` / `git add .`），提交前跑 `npm run comp:scan -- --staged`；每完成一个 Phase 必须输出实跑命令、原始实测数字与退出码。

---

## 1. 目标架构：5 层严格有向无环图（DAG，核心生产代码 ≤ 50,000 行）

1. **`core/foundation/`（仅 Node 标准库）**：
   - `atomic-fs.mjs`（唯一随机后缀原子写 `open('wx') + fsync + rename`）
   - `logger.mjs`（≤ 120 行零依赖 NDJSON 结构化日志器）
   - `config.mjs`（收拢全仓 63 个 `process.env.*`，启动期一次性解析校验并冻结）
   - `repro.mjs`（P0 崩溃一键复现包生成器 `runs/<runId>/repro/`）
   - `proc.mjs`（异步子进程树管理，单调时钟超时、信号级联清理与防僵尸）
   - `sqlite-runtime.mjs`（`node:sqlite` 统一封装与 Node 版本门禁：确保在目标运行版本下零 `ExperimentalWarning` 污染 CLI/MCP 的 stdout/stderr）
2. **`core/kernel/`（0 外部依赖纯函数，仅依赖 `core/foundation`）**：
   - `schema.mjs`（~150 行 Single-Source Schema DSL：运行时强校验 + Levenshtein 拼写纠错 + JSON Patch `fix` + `.toJsonSchema()` 导出 + 命名空间 `extensions` 透传）
   - `film-ir.mjs`（`FilmIR v1` 编译器：整数帧、`BigInt` 有理数 FPS、相对事件展开、内容哈希锁、动态 `RenderBackend` 注册表校验）
   - `time.mjs` / `rng.mjs` / `interp.mjs`（确定性时间线、末帧连续快门/插值、隔离命名随机流）
   - `spi.mjs`（三大通用插件扩展接口：`PackProvider`、`JobStore / ClusterExecutor`、`RenderBackend` 与兼容适配器基元）
3. **`core/backends/`（统一 `FramePacket` 内存帧流）**：
   - `webgpu/`（主线默认：Node + Dawn 离屏零 Base64 直出 `ArrayBuffer`，补齐 `depth/normal/objectId` 与 `sceneQuery`，过三端对拍硬闸门后正式降级 `page`）
   - `blender/`（锁定 Blender 5.2.3 LTS 常驻进程桥，遵守 D15）
   - `page/`（过 WebGPU 硬闸门后降级为 `optionalDependencies` 可选后端，专司 DOM/CSS 排版场景按需加载 `playwright-core`，改二进制帧流去 Base64）
   - `pathtrace/`（对接 Rust `core-render` 场景包二进制协议；Phase 4 后拆分为独立可选后端子仓）
4. **`packages/audio/`（抽离复用 `engine/audio/` 基础层，删除 JS 重写音频）**：
   - 统一音频管线 + 内存单遍 ITU-R BS.1770-4 K-weighting + 4× 多相 FIR 真峰值闭式母带（48 kHz 立体声 PCM 流）。
5. **`core/comp/`、`core/jobs/`、`core/api/`**：
   - `core/comp/`：预烘焙 LUT1D/3D 色彩变换、线性浮点预乘叠加、单进程 FFmpeg `rawvideo + PCM` 零落盘流式封装、box 头跳跃 `isFaststart`、`inspect` 硬验收与逐帧 `diff`。
   - `core/jobs/`：默认单机 `node:sqlite` WAL `JobStore`（带单调 `epoch` 围栏，支持 Job + Shard 双层模型与既有作业存储薄适配）+ `LocalExecutor`。
   - `core/api/`：同构 5 动词 SDK / CLI / 5-Tool stdio MCP（`compile / preview / render / inspect / diff`）+ 5 要素自解释报错 + 新旧错误码映射 + 可选薄 HTTP 网关（保留 `pull-lease/0.1` 与 `auth.policy-denied` 兼容层）。

---

## 2. 核心契约与三大通用插件 SPI

### 2.1 `FilmIR v1`（含可扩展后端与命名空间逃生槽）
```ts
export interface FilmIR {
  irVersion: "1.0";
  id?: string;
  seed: number; // uint32 [0, 4294967295]
  output: {
    size: [number, number];       // 正偶数像素，如 [1920, 1080]
    fps: `${number}/${number}`;   // 正整数有理数，如 "24/1", "30000/1001"
    frames: number;               // 正整数
    colorSpace?: "bt709";
  };
  shots: Array<{
    id: string;                   // ^[a-z][a-z0-9_-]*$
    in: number;                   // 整数帧，从 0 连续衔接无空洞
    out: number;                  // 开区间，out > in
    backend: string;              // 内置 "webgpu" | "blender" | "pathtrace" | "page"，运行时按已注册 RenderBackend 表校验，禁止写死枚举
    module: string;               // 镜头代码或扩展包入口
    packs?: Array<{
      ref: `${string}@${number}`;
      as: string;
      digest?: `sha256:${string}`; // 可选内容哈希锁定
      params?: Record<string, unknown>;
      extensions?: Record<string, Record<string, unknown>>; // 按命名空间透传的外部扩展元数据
    }>;
    colorRef: "linear" | "srgb";
    shutter?: { angleDeg: number; samples: number; position?: "start" | "center" | "end" };
    params?: Record<string, unknown>;
    overlay?: { module: string; params?: Record<string, unknown>; opacity?: number };
    seed?: number;
    extensions?: Record<string, Record<string, unknown>>;
  }>;
  events?: Array<{
    id: string;
    at: number | string;          // 整数帧 或 "cut(N) [+-] K" / "event(id) [+-] K"
    sub?: number;                 // [0, 1)
    audio?: { sfx?: string; file?: string; sync?: "onset" | "pcenter"; gainDb?: number };
    data?: Record<string, unknown>;
  }>;
  audio?: {
    mode: "none" | "auto" | "script" | "track";
    loudness?: number;            // 默认 -14 LUFS
    truePeak?: number;            // 默认 -1.0 dBTP
    script?: string;
    tracks?: Array<{ path: string; atFrame?: number; gainDb?: number; bus?: string }>;
    lockFile?: string;
  };
  delivery?: {
    master?: boolean;             // 默认 true (h264 CRF 14 BT.709 limited)
    web?: boolean;                // 默认 false (faststart)
    contact?: boolean;            // 默认 false
    aov?: Array<"depth" | "normal" | "objectId" | "motion">; // 默认 []
    exr?: boolean;                // 默认 false（按需）
  };
  extensions?: Record<string, Record<string, unknown>>; // 顶层命名空间扩展槽（严格 UNKNOWN_FIELD 校验仅放行已声明键与命名空间 extensions）
}
```

### 2.2 三大通用扩展插槽（`core/kernel/spi.mjs`）
```ts
// 1. 参数与扩展包供应接口（内置 5-10 个 MIT 基础积木，支持外部可选参数包按协议挂载或薄适配既有资产目录）
export interface PackProvider {
  readonly id: string;
  search(query: { domain?: string; intent?: string; backend?: string; minGrade?: "L1" | "L2"; limit?: number }): Promise<PackSummary[]>;
  resolve(ref: `${string}@${number}`, ctx: { backend: string; overrides?: Record<string, unknown>; authHeader?: string; expectedDigest?: `sha256:${string}` }): Promise<ResolvedPack>;
  lockDigest(ref: `${string}@${number}`): Promise<`sha256:${string}`>;
}

// 2. 统一内存帧流（零 Base64、零强制落盘、按需 AOV）
export interface FramePacket {
  frame: number;
  width: number;
  height: number;
  colorSpace: "linear-rec709" | "srgb";
  format: "rgba16f" | "rgba8" | "gbrpf32le";
  pixels: Uint8Array | Uint16Array | Float32Array;
  aux?: Map<string, Float32Array | Uint32Array>;
  telemetry?: { entities?: unknown[]; texts?: unknown[]; luma?: unknown };
}

export interface RenderBackend {
  readonly id: string;            // 匹配 FilmIR.shots[].backend 的唯一注册 ID
  readonly deviceClass: "gpu" | "cpu";
  readonly capabilities?: { aov?: string[]; sceneQuery?: string[] };
  open(shotPlan: CompiledShotPlan, signal: AbortSignal): Promise<{
    renderFrame(frame: number, opts: { aov: string[] }): Promise<FramePacket>;
    inspectFrame?(frame: number): Promise<unknown>;
    queryScene?(frame: number, query: unknown): Promise<unknown>;
    close(): Promise<void>;
  }>;
}

// 3. 作业存储与执行器插槽（默认单机 node:sqlite WAL + LocalExecutor；Job + Shard 双层模型，支持薄适配既有作业粒度存储）
export interface JobStore {
  enqueue(job: NewJob): Promise<{ jobId: string; shardIds: string[] }>;
  claim(workerId: string, caps: { deviceClass: "gpu" | "cpu"; backends: string[] }, leaseTtlMs: number): Promise<ClaimedShard | null>;
  heartbeat(shardId: string, epoch: number, extendMs: number, progress?: unknown): Promise<void>;
  finish(shardId: string, epoch: number, outcome: ShardOutcome): Promise<void>; // 过期 epoch 必抛 409 CONFLICT_LEASE_STALE（兼容映射 busy.lease-fenced）
}

export interface ClusterExecutor {
  readonly mode: "local" | "cluster";
  execute(plan: CompiledPlan, opts: { outDir: string; signal: AbortSignal; onProgress?: (ev: unknown) => void }): Promise<RenderExecutionResult>;
}
```

### 2.3 Agent-First 5 动词 API、5 要素自解释报错与兼容错误码映射
SDK（`import { compile, preview, render, inspect, diff } from 'beiming'`）、CLI（`beiming <verb>`）、stdio MCP（`beiming mcp`）完全同构，本地默认零鉴权：
- `compile(spec)`：纯内存校验 + 展开帧/事件/音频采样点计划 + 哈希锁（SLO `< 5 ms`）。
- `preview(planOrSpec, { frames?, scale? })`：亚秒抽帧返回图像 + 空间包围盒/文字框/曝光元数据（SLO `4 帧 ≤ 1.0 s`）。
- `render(planOrSpec, { out, delivery? })`：零落盘流式出片 + 自动 `inspect` 报告（SLO `10s 1080p 2D/光栅 3–8 s`）。
- `inspect(target, { spec?, checks? })`：规格、响度（LUFS/dBTP）、黑帧/冻结帧、切点、拍点 ms 误差、确定性哈希（SLO `< 500 ms`）。
- `diff(runA, runB)`：参数 diff + 变化帧区间 + 逐帧 PSNR/SSIM + 音频波形最大差（SLO `< 1.0 s`）。

**错误对象强制 5 要素**（严禁把 500 标成 `usage.bad-argument`、严禁把一切鉴权错标成 `auth.base-readonly`、严禁截断成 `fail(code, code)`）：
```json
{
  "ok": false,
  "runId": "run_01jf8k",
  "errors": [{
    "code": "UNKNOWN_FIELD",
    "legacyCode": "usage.bad-argument",
    "path": "/output/framerate",
    "received": 24,
    "expected": "仅允许字段: size, fps, frames, colorSpace",
    "didYouMean": "fps",
    "fix": [
      { "op": "remove", "path": "/output/framerate" },
      { "op": "add", "path": "/output/fps", "value": "24/1" }
    ],
    "minimalExample": { "output": { "size": [1920, 1080], "fps": "24/1", "frames": 120 } }
  }]
}
```
错误码严格分离与过渡兼容映射（导出 `mapLegacyErrorCode` / `mapCanonicalErrorCode`）：
| 规范错误码 | HTTP / Exit | 兼容映射的既有错误码 |
|---|---|---|
| `INVALID_*` / `UNKNOWN_FIELD` | `400 / 2` | `usage.bad-argument` / `contract.bad-value` |
| `AUTH_MISSING` / `AUTH_INVALID_TOKEN` / `AUTH_SCOPE_DENIED` | `401,403 / 4` | `auth.policy-denied`（原样保留登记） |
| `ENV_*` | `503 / 3` | `env.*` |
| `VERIFY_*` | `422 / 4` | `contract.asset-digest-mismatch` / `verify.*` |
| `CONFLICT_REV` / `CONFLICT_LEASE_STALE` | `409 / 5` | `busy.lease-fenced` / `contract.asset-conflict` |
| `TIMEOUT_LEASE_EXPIRED` / `TIMEOUT_*` | `504 / 124` | `busy.lease-expired` |
| `INTERNAL_BUG` | `500 / 1` | 绝不降格映射为 `usage.bad-argument` |

---

## 3. 100× 零缓存算法与数据结构优化任务（严禁加机、严禁套缓存）

> 所有重构实现直落 `core/*` 目标目录，原 `beiming/*` 入口改薄转发以保持过渡兼容。

| 任务 ID | 现状锚点与实测基线 | 必须实施的算法/数据结构改造 | 验收红线 |
|---|---|---|---|
| **PERF-01** | `beiming/comp/stitch.mjs:33-55,183-193` + `beiming/api/pipeline.mjs:435` + `beiming/comp/deliver.mjs:390`<br>基线：**`468.2 ms/帧`**（`xstack` 翻倍画布 + 双重 FFmpeg `geq` CPU 表达式解释器，且预览与终渲各跑一遍） | 1. 源端按目标 `output.size` 直出，删除 `xstack + geq` 浮点缩放；<br>2. 预烘焙 4096 点 `shaper.cube`（1D LUT）和 sRGB 1D LUT，以 `lut1d + lut3d`（或 GPU shader pass）取代 `geq`；<br>3. 预览与终渲复用同一流，禁止跑两遍。 | **`≤ 3.5 ms/帧`**（≥ 130×） |
| **PERF-02** | `beiming/api/pipeline.mjs:347`<br>基线：**`585.7 ms/帧`**（`Float32Array.filter((_, i) => i % S === at)`，1080p×3 通道 = 1,866 万次闭包） | 改为单遍线性步长写入 `for (let i = 0, j = 0; i < n; i++, j += stride)` 直接填 SoA `Float32Array`；且默认 `delivery.aov = []` 时完全跳过。 | **`≤ 12 ms/帧`**（默认 **`0 ms`**） |
| **PERF-03** | `beiming/verify/exr/exr.mjs:36-46,89-96` + `beiming/api/pipeline.mjs:357,433`<br>基线：**`208.6 ms/帧`**（单线程逐扫描线 1,080 次 `deflateSync` 写盘再让 FFmpeg 解压） | 主出片链路**零中间 EXR 落盘**：`FramePacket.pixels` 直接流式写入长驻 FFmpeg `stdin`（`-f rawvideo`）；仅当 `delivery.exr === true` 时在 `worker_threads` 块写 EXR。 | 主链路 **`0 ms/帧`**；EXR RAW **`≤ 20 ms/帧`** |
| **PERF-04** | `beiming/host/page/runtime.js:26-32` + `beiming/host/page/host.mjs:216,229` + `beiming/host/offscreen/host.mjs`<br>基线：**`52.7 ms/帧`**（55.4 MB → 73.8 MB Base64 过 CDP JSON） | 1. 在 `core/backends/webgpu/` 交付 Node + Dawn WebGPU `getMappedRange()` 直接出 `TypedArray`（补齐 AOV 与 `sceneQuery` 并过三端像素对拍闸门）；<br>2. 在 `core/backends/page/`（薄兼容 `beiming/host/page/`）改为二进制 WebSocket 帧流，彻底删除 Base64。 | **`≤ 1.5 ms/帧`**（≥ 35×） |
| **PERF-05** | `beiming/comp/mixed.mjs:45-56`<br>基线：**`71.8 ms/帧`**（循环每帧 `spawnSync` 启新 FFmpeg 压单张 PNG） | 在 `core/comp/` 线性浮点内存直接执行预乘 Alpha-Over（同时修复 Gamma 2.2 暗边），或单条长驻 `rawvideo` 管道合并。 | **`≤ 1.5 ms/帧`**（≥ 45×） |
| **PERF-06** | `beiming/comp/audio.mjs:478-559`<br>基线：**`591.2 ms`**（3 轮；最坏 133 次同步 FFmpeg 耗时 **12 s**） | 在 `packages/audio/` 内存实现完整 **ITU-R BS.1770-4**（双二阶 IIR K-weighting + 400ms/75% 重叠门限积分）+ 4× 多相 FIR 真峰值检测 + 闭式增益 + 单遍前瞻软限幅，直接输出 48 kHz PCM 流。 | 10s 立体声 **`≤ 25 ms`**（+ ebur128 交叉复核误差 ≤ 0.2 LU） |
| **PERF-07** | `beiming/comp/deliver.mjs:432`<br>基线：同一行连续两次 `readFileSync(web.mp4)` 读两整遍文件 | `fs.openSync + readSync` 顺序跳跃读取顶层 MP4 box 的 8/16 字节头判定 `moov` 在 `mdat` 之前。 | **`≤ 0.2 ms`**（O(1) 内存） |

**综合验收红线**：1080p 24fps 单帧非渲染纯管线开销从 `~1,387 ms/帧` 压至 **`≤ 15 ms/帧`**。

---

## 4. P0 可靠性清零、5 大事故拦截用例与混沌压测

### 4.1 必修的 6 类现行静默失败/竞态漏洞
1. **REL-01（固定 `.tmp` 竞态）**：修复 `beiming/api/store.mjs:22`、`work.mjs:255`、`runtime.mjs:364`、`cli-shell.mjs:108`；全部切到 `core/foundation/atomic-fs.mjs`，并在 `guard.mjs` 禁止硬编码 `${file}.tmp`。
2. **REL-02（`Atomics.wait` 冻死主线程）**：删除 `beiming/api/auth.mjs:62-88` 的自旋文件锁，迁入 `core/foundation/sqlite-runtime.mjs` 提供的 `node:sqlite` WAL 事务。
3. **REL-03（135 处空 `catch {}` 与静默丢账）**：修复 `beiming/jobs/queue.mjs:160`、`beiming/api/pipeline.mjs:460`、`beiming/api/server.mjs:770`、`beiming/api/shutdown.mjs:95` 等；开启 ESLint `no-empty` 强阻断。
4. **REL-04（500 改码且零日志）**：修复 `beiming/api/server.mjs:704-737`，未捕获异常强制映射 `INTERNAL_BUG`（500）、写带完整堆栈与 `runId` 的 NDJSON 日志并落 `repro/`。
5. **REL-05（远端协议脆解析与缺围栏）**：替换 `beiming/jobs/remote.mjs:476-494` 倒序扫 `{`，改用结构化结果文件或长度前缀帧；所有提交强制核验单调 `epoch`，过时必回 `409 CONFLICT_LEASE_STALE`（兼容映射 `busy.lease-fenced`）。
6. **REL-06（Rust 生产 `.unwrap()`）**：清除 `beiming/sources/core/path/src/gpu.rs:729,2053` 等非测试 `.unwrap()`，改 `Result<_, CoreError>`。

### 4.2 5 大“线上偷偷算错”事故拦截用例（`tests/invariants/`，硬门）
1. **`INV-01`（末帧快门冻结 & 负子帧舍入越界）**：修 `core/kernel/{interp,time}.mjs`（并由 `beiming/kernel/eval/{interp,time}.mjs` 薄转发，支持 `shotFrames + 1` 边界样本或末帧线性速度外推；统一 `normalizeFrameSub(f, sub)`）。断言：匀速运动闭式 vs 轨道在末帧 `sub=0.25` 差 `< 1e-5`；对 `-Number.EPSILON/4` 归一化恒满足 `0 <= sub' < 1`。
2. **`INV-02`（线性光预乘合成 & 非有限像素 Fail-Fast）**：修 `core/comp/`（兼容转发 `beiming/comp/{mixed,stitch}.mjs`）。断言：注入 `NaN`/`Infinity` 必抛 `VERIFY_PIXEL_NON_FINITE`；极小 `alpha=1e-4` 解预乘无白边；线性 `0.5` 白叠纯黑输出 sRGB 码值严格为 **`188 ± 1`**。
3. **`INV-03`（非整帧率音画漂移 & 极端音频母带）**：修 `packages/audio/`（兼容转发 `beiming/comp/audio.mjs`），采样点改全局 `BigInt` 换算。断言：30 分钟 10 镜头 `24000/1001` 与 `30000/1001` 总误差 **`< 1 sample`**；`pcenter` 越界第 0 帧必产显式诊断；0.2s 短瞬态/直流/静音不爆增益且真峰值 `≤ targetTruePeak`。
4. **`INV-04`（种子防撞零 & 乱序分片像素比特确定性）**：修 `core/comp/` 噪点种子为 `1 + (seed % 2147483646)`。断言：顺序渲 `[0..23]` vs 乱序分片 `[23, 0, 12, 5]` 对应帧原始像素 **SHA-256 逐字节相等**；种子 `0 / 2147483647 / 4294967295` 噪点哈希互异且可复现。
5. **`INV-05`（并发乐观锁 & 过期租约防脑裂）**：20 并发协程抢写 `rev` + 写账本 + 迟到过期 `epoch` 调 `finish()`，断言 `rev` 严格单调、账本零丢失零损坏、过期租约 100% 返 `409 CONFLICT_LEASE_STALE`。

### 4.3 混沌压测套件（`tests/chaos/`）
- **`CHAOS-01`**：20 并发风暴 + 磁盘权限故障。
- **`CHAOS-02`**：极端输入 Fuzzer（`frames=0/1/1000000`、奇数分辨率、中文/空格路径、截断/非 48kHz WAV、事件引用环）。
- **`CHAOS-03`**：渲染 50% 帧时向 FFmpeg/Blender 发 `SIGKILL` 验证零僵尸与零半写产物；对网络 transport 注入 `ECONNRESET`/429/502/半包验证幂等重试与干净失败。

---

## 5. P0 日志与一键复现规范

- **日志器（`core/foundation/logger.mjs`, ≤ 120 行）**：零依赖 NDJSON，必填 `{ ts, level, runId, filmId, stage, shotId, frame, seed, durationMs, code }`；仅状态边界与慢帧（`> 200ms`）打点。
- **内外分离脱敏**：废除 `beiming/api/work.mjs:120-138` 抹除服务端日志堆栈/路径/哈希并截断 240 字的逻辑；对外只脱敏凭据，服务端日志完整保留堆栈、相对路径、哈希、子进程完整 `argv` + `exitCode`/`signal` + 末 4KB `stderr`。
- **一键复现包（`runs/<runId>/repro/`）**：任何 P0 异常自动写入 `ir.json`、`lock.json`、`env.json`、`trace.ndjson`、`stderr.tail` 与可执行 `repro.sh`。

---

## 6. 代码瘦身、扩展包解耦、依赖剥离与 CI 门禁

1. **外部可选扩展包解耦**：将重量级领域先验数据（`beiming/cards/priors-data/` 212,695 行）与领域配方包剥离出核心代码仓，通过 `PackProvider` SPI 外部加载；本仓仅保留 `PackRuntime` + 扫参框架 + 5–10 个 MIT 基础示例积木。
2. **清理纯冗余代码（净减 > 500,000 行）**：
   - `beiming/kernel/contracts/` 461 反例 + 114 示例 JSON（改 Schema DSL Property Fuzzer）
   - `beiming/bench/` + `calib/` 阶梯考题帝国（收敛为 10 个高信号回归场景）
   - `beiming/comp/{audio,foley,script-audio}.mjs`、`beiming/sources/legacy-page/`、`beiming/crew/`、`craft-*` 伪卡、生产目录内 60 个 `chassis/level*` 夹具、322 个 `changelog.d/` 碎片（合并入 `CHANGELOG.md`）
   - 旧链平行冗余目录（保留 `engine/audio/` 抽离基础层与只读基准 `films/beiming-10s/src/`；B 路线留在仓内，见 D21）
3. **依赖剥离与运行时版本口径**：
   - **Node**：`engines.node` 明确与 `node:sqlite` 无警告稳定运行口径对齐（升级至 `>=24` 或在 Node 22.x 上经 `core/foundation/sqlite-runtime.mjs` + CLI 入口统一屏蔽 `ExperimentalWarning`，确保 `--json` 与 stdio MCP 零污染）；移除 `gsap`（移回 `site/`）、`yaml`、`ajv`（修复生产崩并改零依赖 DSL）、`vite`/`vite-plugin-singlefile`；合并 `three@0.170` + `three-webgpu@0.187` 为单一锁定版本；**过 WebGPU 三端对拍硬闸门后**再将 `playwright-core` 降为 `optionalDependencies`。
   - **Python**：移除 `numba`（改 `numpy` 向量化）；核心音频包剥离 `pillow`。
   - **Rust（`beiming/sources/core/path/Cargo.toml`）**：移除默认 feature `script-runtime`（使默认构建为纯数据模式，不链 `rquickjs` 与生产 `base64`），移除生产侧不再需要的 `web-time`；**保留 `[dev-dependencies]` 中 `src/files.rs` 单测所需的 `base64`**；`Cargo-oidn23.lock` 在确认弃用 OIDN 2.3 构建链后再移除并同步清理 `chassis/build.mjs` 引用。
4. **真护栏与 CI 门禁**：
   - 升级 `guard.mjs`：组件级真 DAG 校验（覆盖 `core/*` 与过渡期 `beiming/*`）+ 封死 `tools/nightly/{rebuild,published}.mjs` 19 处 `loadRepoModule` 动态跨壁绕过 + `--release-oss` 发布边界扫描 + 单文件 ≤ 600 行 ratchet + 禁止业务代码直读 `process.env`；淘汰 `size-budget.json`。
   - `.github/workflows/ci.yml` 增加 Rust `cargo check --all-targets` + `cargo test --lib` 强阻断。
   - `eslint.config.js` / `ruff.toml` 启用改动文件强阻断；修平 `film-fonts.mjs` 与 `engine/production/film.js` 冲突并清零 `check:repo` 53 条告警。

---

## 7. 4 阶段执行与强制验收 Gate

> 每个 Phase 内部按目录边界拆成 `≤ 1,000 LOC` 重轨切片并行推进，单切片锁 SHA 独审通过后再汇总验收 Phase Gate。

| Phase | 核心改动（新实现直落 `core/*` + 旧路径薄转发） | 强制准出 Gate（全部必须 exit 0） |
|---|---|---|
| **Phase 1 · 止血 + 100× 提速 + 真 DAG + 5 大事故单测** | `core/foundation/`、`core/comp/`、`core/kernel/{interp,time}.mjs`、`core/backends/{webgpu,page}/`、`packages/audio/`、`PERF-01~07`、`REL-01~06`（含 `beiming/host/{page,offscreen}/` 与 `beiming/api/shutdown.mjs`）、`guard.mjs` 真 DAG + `--release-oss`、Rust CI、`check:repo` 清零、`INV-01~05` | 1080p 纯管线 `≤ 15 ms/帧`；10s 音频 `≤ 25 ms`；`INV-01~05` 全绿；WebGPU 补齐 AOV/`sceneQuery` 并过三端/像素对拍闸门；`guard.mjs` 0 环 0 绕过；`cargo check/test` 过；`check:repo` 0 错 0 警 |
| **Phase 2 · 瘦身 50 万+ 行 + 依赖剥离** | `core/kernel/schema.mjs`、外部参数包目录剥离、清理纯废料与非必要依赖（含 Rust 默认 `script-runtime` 去链）、合并 `changelog.d/`、统一 Three 版本、过闸门后 `playwright-core` 降 `optionalDependencies` | 核心生产代码 `≤ 50,000 行`；`npm ci --omit=dev` 运行 `compile` 零缺包且零 `ExperimentalWarning` 污染；`guard --release-oss` + `npm test` + `npm run check` 全绿；`pull-lease/0.1`、`auth.policy-denied` 及错误码映射兼容不破 |
| **Phase 3 · 5 动词 Agent API + 三大 SPI + SQLite WAL + 混沌压测** | `core/kernel/{film-ir,spi}.mjs`、`core/jobs/sqlite-store.mjs`、`core/api/`（5 动词 SDK/CLI/MCP + 5 要素报错 + 错误码双向映射）、`tests/chaos/` | 4 帧 `preview ≤ 1.0 s`；20 组盲调错误 1 轮自修率 100%；20 并发与故障注入全绿；P0 自动产可执行 `repro.sh`；`FilmIR` 动态后端注册与 `extensions` 透传验证全绿 |
| **Phase 4 · 端到端标杆成片验证 + 拆仓收尾** | 产出第 1 部 `film-verified` 音画同步标杆短片、乱序分片 SHA-256 验证、独立拆分 Rust `core-render`（B 路线留在仓内，见 D21）、更新 `AGENTS.md` | `inspect` 全绿（`-14 LUFS ± 1`、`≤ -1.0 dBTP`、0 黑帧、拍点误差 `< 1 sample`）；乱序分片像素 SHA-256 100% 一致；`guard --release-oss` + `comp:scan --staged` 全绿 |
