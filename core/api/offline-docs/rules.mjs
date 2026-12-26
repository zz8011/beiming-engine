// 北冥引擎 · 随包离线文档的真源：Agent-First 编码硬规、三条防静默铁律、Contact Sheet 看片 SOP、单符号 spec。
// 总条数 <= 15 由 tests/tools/mcp-offline.test.mjs 自动断言，加一条就得并掉一条。
// sites 是铁律在公仓的落点（文件 或 文件#函数），防静默扫描按它逐个核对，改落点只改这里。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

const rule = (id, title, body) => Object.freeze({ id, title, body });

/** Agent-First 编码硬规。 */
export const CODING_RULES = Object.freeze([
  rule('R01', '先复用再动手（五级复用）', '按序找：语言内置与标准库 → 本仓已有模块 → 仓内工具 tools/ → 已装的第三方包 → 最后才自己写。动手前先 spec <符号>、docs find <关键词>。'),
  rule('R02', '禁单调用方封装', '只有一个调用方的函数不抽出来；就地写，等第二个调用方真出现再提。'),
  rule('R03', '三个变体即表驱动', '同一段逻辑出现 3 个及以上变体时，改成一张数据表加一个执行器，不再复制第 4 份。'),
  rule('R04', '落盘一律原子写', '写文件走 core/foundation/atomic-fs.mjs（临时文件加原子 rename）；不留半截文件，不用裸 rename / rm。'),
  rule('R05', '文本改动用唯一命中的补丁', '改已有文本用 [old, new] 且每条在原文恰好出现 1 次（applyAtomicEdits）；命中 0 次或多于 1 次整批拒绝，不整文件覆写。'),
  rule('R06', '一次过检即停', '该项检查通过就停手，不为「再稳一点」重复改写；每改一处，只重跑该处的负测。'),
  rule('R07', '失败必须出声', '子进程、着色器 pass、采样任一环失败都要变成非零退出或报错；不空吞异常，不让下游拿到看似成功的空结果。'),
  rule('R08', '先写必红负测', '新能力至少带一条「改前红、改后绿」的负测，覆盖不存在、越界、重复三类输入。'),
  rule('R09', '公开契约只增不改义', '动词、schema、错误码只做加法；要改语义就升版本并同步 skills 的版本锚。'),
  rule('R10', '回包有预算', '回给 agent 的内容按 token 预算裁剪（索引不超过 1,200 tokens），连续同类条目折叠（foldCopies），预览图限宽（SHOW_WIDTH），不整库 dump。'),
  rule('R11', '供应商逻辑只住适配层', 'Blender、Three.js、FFmpeg 这类外部工具特有的参数和坑，只写在对它们的适配模块里，不渗进业务核心。'),
]);

/** 三条防静默铁律：违反后不报错、只出坏结果，所以必须写成扫描。 */
export const IRON_RULES = Object.freeze([
  Object.freeze({ ...rule('I01', 'Three.js 全屏后处理必须 frustumCulled = false', '全屏三角形和面片的包围体落在视锥外或是退化的，默认的视锥剔除会把整个 pass 画掉：不报错，只是黑帧或没有后处理。建完全屏网格立刻写 mesh.frustumCulled = false。'), sites: Object.freeze(['engine/look/pass.js#createFullscreen', 'routes/a-webgl/template/world.js']) }),
  Object.freeze({ ...rule('I02', 'Blender 脚本必带 --python-exit-code 1', '默认情况下 Blender 脚本抛了异常进程仍返回 0，调用方会把失败当成功。参数数组里 --python 或 -P 必须和 --python-exit-code、1 同时出现，调用方再按非零退出报错。'), sites: Object.freeze(['tools/dcc/sync.mjs', 'tools/blender-farm/cli.mjs', 'tools/blender-farm/plan.mjs', 'core/backends/blender/bake.mjs', 'core/media/color/bake-agx.mjs']) }),
  Object.freeze({ ...rule('I03', '音视频各算整数帧数与采样数，不让 muxer 截断', 'N_FRAMES = round(DUR × FPS)，N_SAMPLES = round(DUR × SR)：时长换成整数时四舍五入，音视频两轨各自算完再封装；靠封装器截断或补齐会产生半帧漂移。采样点一律用 frameToSampleIndex(frame, fps, sampleRate)。'), sites: Object.freeze(['core/kernel/time.mjs#frameToSampleIndex', 'packages/audio/timeline.mjs#filmSampleCount']) }),
]);

/** Contact Sheet 单轮看片 SOP：一轮只看一张联系表。 */
export const CONTACT_SHEET_SOP = Object.freeze({
  id: 'sop:contact-sheet',
  title: 'Contact Sheet 单轮看片 SOP（3×2 / 4×2）',
  steps: Object.freeze([
    '选格：审单个短镜头或一张关键帧用 3×2（6 格），审一段节奏用 4×2（8 格）；一轮只看一张，不翻全片序列帧。',
    '取帧：每个镜头等距取格，首格是镜头首帧、末格是尾帧（第 N_FRAMES - 1 帧），格数等于行 × 列。',
    '生成：beiming film build 落 out/contact_sheet.jpg；手工拼用 tools/contact_sheet.py <输出.jpg> <帧…> --cols 3 或 4 --w 480。',
    '回传：预览宽度不超过 SHOW_WIDTH（512px），超出由 fitPreview 等比缩小，磁盘上的原图不动。',
    '判读顺序：空帧或黑场 → 主体是否在画面里（pass 没被剔掉）→ 色彩与曝光 → 文字安全区；只有某格异常才放大那一格的单帧。',
    '收尾：把异常格号写进 QA 记录，一轮只下一次结论，通过即停。',
  ]),
});

/** 单符号 spec：按（符号, 类别, 签名, 落点文件, 所属硬规）一行一条；symbol 是检索键。 */
const spec = (symbol, kind, signature, ref, rule) => Object.freeze({ symbol, kind, signature, ref, rule });

export const SYMBOL_SPECS = Object.freeze([
  spec('frustumCulled', 'three', 'mesh.frustumCulled = false', 'engine/look/pass.js', 'I01'),
  spec('--python-exit-code', 'blender', "['--python-exit-code', '1', '--python', script, '--', args]", 'tools/dcc/sync.mjs', 'I02'),
  spec('N_FRAMES', 'formula', 'N_FRAMES = round(DUR * FPS)', 'core/kernel/time.mjs', 'I03'),
  spec('N_SAMPLES', 'formula', 'N_SAMPLES = round(DUR * SR)', 'packages/audio/timeline.mjs', 'I03'),
  spec('frameToSampleIndex', 'function', 'frameToSampleIndex(frame, fps, sampleRate = 48000, rounding = "round") → 采样点序号', 'core/kernel/time.mjs', 'I03'),
  spec('filmSampleCount', 'function', 'filmSampleCount(frames, fps, sampleRate = 48000) → 全片采样点数', 'packages/audio/timeline.mjs', 'I03'),
  spec('atomicWriteFile', 'function', 'atomicWriteFile(targetPath, data, opts) → Promise；临时文件加原子 rename', 'core/foundation/atomic-fs.mjs', 'R04'),
  spec('applyAtomicEdits', 'function', 'applyAtomicEdits(text, edits: [old, new][]) → 新文本；每条 count === 1，否则整批抛错', 'core/api/mcp-offline/edits.mjs', 'R05'),
  spec('foldCopies', 'function', 'foldCopies(items) → 折叠后的数组；连续 3 个及以上同前缀同状态的编号节点折成 id 首..尾', 'core/api/mcp-offline/compact.mjs', 'R10'),
  spec('SHOW_WIDTH', 'constant', 'SHOW_WIDTH = 512；IMAGE_BYTES = 700_000 兜底，超出继续减半，到底仍超则拒收', 'core/api/mcp-offline/compact.mjs', 'R10'),
  spec('contact_sheet', 'sop', 'beiming film build → out/contact_sheet.jpg', 'tools/contact_sheet.py', 'sop:contact-sheet'),
]);

/** 全部硬规（编码硬规 + 铁律）。 */
export const HARD_RULES = Object.freeze([...CODING_RULES, ...IRON_RULES]);

export const DOCS_INDEX_VERSION = 'docs/1.0';
