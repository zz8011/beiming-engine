#!/usr/bin/env node
// 北冥仓库 · 无 GPU 冒烟出片（CI 的 smoke-render job；本机也能跑）：用小尺寸把四条路线的模版与《北冥》真实走一遍出片链路，
// 检查帧数、尺寸、音轨、画面不是黑屏 / 纯色，拼一张接触印，再交给 P08 的金标准工具比对（清单缺失时默认跳过采集，显式传 --golden capture 才采集）。
//   node tests/ci/smoke-render.mjs                          全部阶段（a c b b-render d-render beiming golden）
//   node tests/ci/smoke-render.mjs --only beiming,golden    只跑其中几段
//   node tests/ci/smoke-render.mjs --plan                   只打印每段要跑的命令，不执行
// 软件渲染：CI 上设 BEIMING_ANGLE=swiftshader（Linux 无显卡）；macOS 本机同样用 BEIMING_ANGLE=swiftshader 模拟。
//
// 阶段：
//   a        new-film a → 字体子集 → film build --size 384x216（统一出片入口）→ 核对成片与联系表
//   c        new-film c → film build --size 320x180（统一出片入口：事件 → 混音 → 拍点 → 逐帧 → 封装 → 海报）→ 核对成片与海报
//   b        new-film b → engine/native/prepare.mjs（资产桥导出 GLB、底板、声音；不需要原生运行时）→ 声明的素材齐全、
//            prepared.json 的哈希与文件一致；再准备一遍，两次产物逐字节相同（资产桥的确定性）
//   b-render 只在设了 R3D_BIN（由 node engine/native/runtime.mjs build 从仓内 packages/r3d 构建）时运行：film build 按模版原尺寸出片并核对（B 没有小画幅工作版）；没设就跳过
//   d-render 只在本机安装了 D 路线光追运行时缓存（或设了 BEIMING_PT_BIN）且 GPU 探测可用时运行：new-film d → film build --size 384x216 → 核对成片与中段静帧；无运行时或无 GPU 时跳过
//   beiming  《北冥》1.5 / 4.0 / 7.6 秒与 lab 自测页 look 的静帧（默认 384x208）→ 不是黑屏、不是纯色
//   golden   tools/baseline/golden.mjs（P08）：tests/golden/<平台键>/manifest.json 在就 compare，缺失时默认跳过（显式传 --golden capture 才采集并把结果放进 --out）
//   最后总会把本次的静帧拼成 <out>/contact.jpg（只用来看一眼，不参与判定）。
// 成片核对（a、c、b-render、d-render）：尺寸、帧数 = round(dur × fps)、帧率、H.264 yuv420p、BT.709 有限范围且标注完整、AAC 48 kHz 立体声、
//   积分响度 −14 ± 1 LUFS、真峰值 ≤ −1.0 dBTP（D07）、中段一帧不是黑屏或纯色。这些是冒烟级的规格核对，完整的机器 QA 门见 tools/qa（P07）。
// 平台键：默认 <系统>-swiftshader（BEIMING_ANGLE=swiftshader 时；CI 上是 linux-swiftshader）。不是软件渲染时不做金标准比对，
//   除非用 --golden compare / capture 并用 --platform 指明平台键。
// 软件渲染放行：设了 BEIMING_ANGLE=swiftshader 时，子进程环境里加 BEIMING_GPU=software-ok（渲染器 v2 要求显式允许软件渲染；
//   旧渲染器忽略这个变量）。
// 临时作品建在 films/ci-smoke-<路线>-<随机>/（页面服务只认仓库内的目录），结束、出错或被中断时都会删掉；--keep 保留。
// 产物都复制到 --out（默认 out/ci/smoke/），report.json 用附录 C2 信封。
//
// 退出码：0 全部通过（golden 清单缺失跳过或显式 --golden capture 采集也算通过，采集结果写进 warnings）；1 出片或核对失败；2 用法错误；3 缺浏览器、FFmpeg、sh、Python 依赖；
//   4 金标准比对不一致；124 某一步超时；130 / 143 被中断（已清理临时作品与子进程）。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
  ROOT, EXIT, CliError, parseArgs, envelope, writeReport, isMain, run, onSignals, resolvePython, pythonEnv, probeCapability,
  inActions, annotate, stepSummary, mdCell, table, fmtSec,
} from '../../tools/run-tests.mjs';
import { writeBrief } from '../film/helpers.mjs';

export const PHASES = ['a', 'c', 'b', 'b-render', 'd-render', 'beiming', 'golden'];
export const DEFAULT_PARALLEL = 2;
export const DEFAULT_GOLDEN_JOBS = 2;
export const MAX_GOLDEN_JOBS = 16;
const PHASE_WEIGHT = { golden: 6, a: 5, c: 4, beiming: 3, b: 2, 'b-render': 2, 'd-render': 1 };
const NEEDS = {   // 每段要的能力（预检；缺了 exit 3）
  a: ['browser', 'ffmpeg', 'sh', 'python', 'python:numpy+scipy+soundfile'],
  c: ['browser', 'ffmpeg', 'sh', 'python', 'python:numpy+scipy+soundfile'],
  b: ['browser', 'python', 'python:numpy+soundfile'],
  'b-render': ['ffmpeg', 'sh', 'python', 'python:numpy+soundfile'],
  'd-render': ['ffmpeg', 'python', 'python:numpy+scipy+soundfile'],
  beiming: ['browser', 'ffmpeg'],
  golden: [],
};
const TILE = [384, 208];   // 接触印每格的尺寸（与静帧尺寸无关）
const SPEC = {
  only: { type: 'list' }, skip: { type: 'list' }, out: { type: 'string' }, python: { type: 'string' }, root: { type: 'string' },
  'size-a': { type: 'string' }, 'size-c': { type: 'string' }, 'size-d': { type: 'string' }, 'size-beiming': { type: 'string' },
  golden: { type: 'string' }, platform: { type: 'string' }, 'golden-set': { type: 'list' }, 'golden-jobs': { type: 'int' },
  keep: { type: 'bool' }, plan: { type: 'bool' }, json: { type: 'bool' }, report: { type: 'string' }, timeout: { type: 'int' },
  parallel: { type: 'int', short: 'j' }, help: { type: 'bool', short: 'h' },
};
export const HELP = `北冥仓库 · 无 GPU 冒烟出片（CI smoke-render）

用法：node tests/ci/smoke-render.mjs [参数]

  --only <阶段,…> / --skip <阶段,…>   阶段：${PHASES.join('、')}
  --out <目录>            产物与报告目录（默认 out/ci/smoke）
  --parallel, -j [N]      并发阶段数（默认 ${DEFAULT_PARALLEL}；传 1 退回串行；b 始终先于 b-render，输出按规范阶段序）
  --size-a <WxH>          A 模版出片尺寸（默认 384x216，16:9；A 模版按 16:9 构图）
  --size-c <WxH>          C 模版出片尺寸（默认 320x180）
  --size-d <WxH>          D 模版出片尺寸（默认 384x216，16:9）
  --size-beiming <WxH>    《北冥》静帧尺寸（默认 384x208）
  --golden <模式>         auto（默认：有清单就比对，缺失时跳过采集）、compare、capture、off
  --platform <平台键>     金标准平台键（默认 <系统>-swiftshader，CI 上是 linux-swiftshader；不是软件渲染时没有默认值）
  --golden-set <名,…>     金标准集合（默认：软件渲染 ci，见 docs/style-baselines/POLICY.md 第 8 节；用 --platform 指明 GPU 平台时 beiming-core,lab）
  --golden-jobs <n>       金标准截帧并发页面数（1..${MAX_GOLDEN_JOBS} 的整数，默认 ${DEFAULT_GOLDEN_JOBS}；透传给 tools/baseline/golden.mjs --jobs）
  --python <解释器>       Python（默认依次找 BEIMING_PYTHON、BEIMING_PY、PYTHON、.venv、python3、python、py -3.12、py -3）
  --timeout <秒>          每一步的时限（默认 600）
  --keep                  保留 films/ 下的临时作品（排查用）
  --plan                  只打印每段要跑的命令，不执行、不建任何文件
  --json / --report <文件> 附录 C2 信封（stdout 只有 JSON / 另写一份文件）
  -h, --help              显示本说明

环境：CI 上设 BEIMING_ANGLE=swiftshader；需要 playwright-core 的 chromium-headless-shell、FFmpeg（ffmpeg + ffprobe）、POSIX sh、
      装了 requirements 的 Python。b-render 另要 R3D_BIN（没有就跳过）；d-render 另要光追运行时缓存或 BEIMING_PT_BIN 及可用 GPU（没有就跳过）。
退出码：0 通过；1 失败；2 用法错误；3 环境缺失；4 金标准不一致；124 超时；130/143 被中断`;

const sha256 = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
// lstatSync 判定路径条目是否存在：悬空符号链接也视为「存在」（交下游 fail-closed，不静默当成缺失）
const pathPresent = p => { try { fs.lstatSync(p); return true; } catch (e) { return e.code !== 'ENOENT'; } };
const sizeOf = (s, name) => {
  const m = /^(\d+)x(\d+)$/.exec(s || '');
  if (!m || +m[1] % 2 || +m[2] % 2 || +m[1] < 16 || +m[2] < 16) throw new CliError(EXIT.USAGE, 'usage.bad-value', `--${name} 要写成 WxH（偶数、≥16），现在是「${s}」`);
  return [+m[1], +m[2]];
};

// ffprobe → { video: {width,height,frames,fps,pixFmt}, audio: {sampleRate,channels} | null }
export function probeMedia(file) {
  const r = spawnSync('ffprobe', ['-v', 'error', '-count_frames', '-show_entries',
    'stream=codec_type,codec_name,profile,width,height,r_frame_rate,nb_read_frames,pix_fmt,color_range,color_space,color_primaries,color_transfer,sample_rate,channels',
    '-of', 'json', file], { encoding: 'utf8', timeout: 120000 });
  if (r.status !== 0) throw new Error(`ffprobe 读不了 ${file}：${(r.stderr || '').trim().split('\n').pop()}`);
  const streams = JSON.parse(r.stdout).streams || [];
  const v = streams.find(s => s.codec_type === 'video'), a = streams.find(s => s.codec_type === 'audio');
  const [n, d] = (v?.r_frame_rate || '0/1').split('/').map(Number);
  return {
    video: v ? {
      codec: v.codec_name, profile: v.profile, width: v.width, height: v.height, frames: +v.nb_read_frames, fps: d ? n / d : 0, pixFmt: v.pix_fmt,
      color: { range: v.color_range || null, space: v.color_space || null, primaries: v.color_primaries || null, transfer: v.color_transfer || null },
    } : null,
    audio: a ? { codec: a.codec_name, sampleRate: +a.sample_rate, channels: a.channels } : null,
  };
}
// 有限范围 BT.709，四项标注齐全（D07；62ad28e 起整条出片链路都这样写）
export const isBt709Tv = c => !!c && c.range === 'tv' && c.space === 'bt709' && c.primaries === 'bt709' && c.transfer === 'bt709';
// 画面统计（一张图，或视频里的第 n 帧）：YMIN / YLOW / YAVG / YHIGH / YMAX
function lumaStats(file, frame = null) {
  const vf = (frame == null ? '' : `select=eq(n\\,${frame}),`) + 'signalstats,metadata=print:file=-';
  const r = spawnSync('ffmpeg', ['-hide_banner', '-v', 'error', '-i', file, '-vf', vf, '-frames:v', '1', '-f', 'null', '-'], { encoding: 'utf8', timeout: 120000 });
  const get = k => { const m = new RegExp(`signalstats\\.${k}=([\\d.]+)`).exec(r.stdout); return m ? +m[1] : null; };
  return { ymin: get('YMIN'), ylow: get('YLOW'), yavg: get('YAVG'), yhigh: get('YHIGH'), ymax: get('YMAX') };
}
// 不是黑屏（最亮处 ≥ 32）也不是纯色（10%–90% 分位的亮度差 ≥ 6）
export const notBlank = s => s.ymax != null && s.ymax >= 32 && s.yhigh - s.ylow >= 6;
function loudness(file) {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', file, '-vn', '-af', 'ebur128=peak=true:framelog=quiet', '-f', 'null', '-'], { encoding: 'utf8', timeout: 120000 });
  const txt = r.stderr || '';
  const i = /I:\s+(-?[\d.]+) LUFS/.exec(txt.slice(txt.lastIndexOf('Summary:'))), p = /Peak:\s+(-?[\d.]+|-inf) dBFS/.exec(txt.slice(txt.lastIndexOf('Summary:')));
  return { lufs: i ? +i[1] : null, truePeak: p && p[1] !== '-inf' ? +p[1] : null };
}

const VALUE_FLAGS = new Set(
  Object.entries(SPEC)
    .filter(([, s]) => s.type !== 'bool')
    .flatMap(([k, s]) => (s.short ? [`--${k}`, `-${s.short}`] : [`--${k}`])),
);

// 无值 --parallel / -j 自动补默认并发数（追踪带值选项避免把其值误判为独立 flag；-- 之后不展开；负整数等非法值留给 parseArgs 报 usage 错误）
export function normalizeParallelArgv(argv) {
  const out = [];
  let expectsValue = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (expectsValue) {
      out.push(arg);
      expectsValue = false;
      continue;
    }
    if (arg === '--') { out.push(...argv.slice(i)); break; }
    out.push(arg);
    if (arg === '--parallel' || arg === '-j') {
      const next = argv[i + 1];
      if (next === undefined || next === '--' || next.startsWith('--') || /^-[a-zA-Z]$/.test(next)) {
        out.push(String(DEFAULT_PARALLEL));
      } else {
        expectsValue = true;
      }
      continue;
    }
    if (VALUE_FLAGS.has(arg)) expectsValue = true;
  }
  return out;
}

// 构造调度单元：b 与 b-render 同在时编成同一串行链（严格保 b -> b-render），其余阶段各自独立；
// 并发 > 1 时按预估重量降序排入队列（LPT），降低尾部阻塞；并发 = 1 保持规范顺序
export function buildExecutionUnits(ids, { parallel = DEFAULT_PARALLEL } = {}) {
  const hasB = ids.includes('b');
  const hasBRender = ids.includes('b-render');
  const units = [];
  for (const id of ids) {
    if (id === 'b' && hasBRender) units.push(['b', 'b-render']);
    else if (id === 'b-render' && hasB) continue;
    else units.push([id]);
  }
  if (parallel <= 1) return units;
  const order = new Map(PHASES.map((p, i) => [p, i]));
  const weightOf = unit => unit.reduce((sum, id) => sum + (PHASE_WEIGHT[id] ?? 1), 0);
  return [...units].sort((u1, u2) => weightOf(u2) - weightOf(u1) || (order.get(u1[0]) ?? 99) - (order.get(u2[0]) ?? 99));
}

// 固定并发泳道调度器：按 buildExecutionUnits 并发跑独立单元，单阶段抛错/失败隔离不中断其他阶段，返回严格按 ids 规范序排列的结果
export async function runPhaseSchedule(ids, runPhase, { parallel = DEFAULT_PARALLEL } = {}) {
  const units = buildExecutionUnits(ids, { parallel });
  const results = new Map();
  const errors = new Map();
  let cursor = 0;
  const workerCount = Math.min(Math.max(1, parallel), units.length);
  const runUnit = async unit => {
    for (const id of unit) {
      try {
        results.set(id, await runPhase(id));
      } catch (err) {
        errors.set(id, err);
      }
    }
  };
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (cursor < units.length) {
      const unit = units[cursor++];
      await runUnit(unit);
    }
  }));
  if (errors.size) {
    const firstId = ids.find(id => errors.has(id));
    throw errors.get(firstId);
  }
  return ids.map(id => results.get(id));
}

const PHASE_IO = new WeakMap();
class Phase {
  constructor(id, title, { buffered = false } = {}) {
    Object.assign(this, { id, title, status: 'not-run', durationMs: 0, reason: null, checks: [], outputs: [], details: {} });
    PHASE_IO.set(this, { buffered, logs: [] });
  }
  get buffered() { return !!PHASE_IO.get(this)?.buffered; }
  log(text) {
    const io = PHASE_IO.get(this);
    if (io?.buffered) io.logs.push(text);
    else process.stderr.write(text);
  }
  flushLogs() {
    const io = PHASE_IO.get(this);
    if (!io?.buffered) return;
    if (inActions()) process.stdout.write(`::group::smoke ${this.id} · ${this.title}\n`);
    process.stderr.write(`\n▶ ${this.id} · ${this.title}\n`);
    if (io.logs.length) process.stderr.write(io.logs.join(''));
    if (inActions()) process.stdout.write('::endgroup::\n');
    io.logs.length = 0;
  }
  check(name, ok, value, expected) { this.checks.push({ name, ok: !!ok, value, expected }); this.log(`  ${ok ? '✓' : '✗'} ${name}：${typeof value === 'object' ? JSON.stringify(value) : value}${ok ? '' : `（应为 ${expected}）`}\n`); return ok; }
}

export async function main(argv = process.argv.slice(2)) {
  let opts;
  const warnings = [];
  const phases = [];
  const created = [];   // 本次建的临时作品目录（结束时删）
  const finish = (exitCode, extra = {}, error = null) => {
    const env = envelope({ exitCode, command: 'smoke-render', error, warnings, ...extra });
    if (opts?.json) process.stdout.write(JSON.stringify(env, null, 2) + '\n');
    writeReport(opts?.report, env);
    if (error) process.stderr.write(`${error.message}${error.hint ? `\n${error.hint}` : ''}\n`);
    return exitCode;
  };
  let ctx;
  try {
    opts = parseArgs(normalizeParallelArgv(argv), SPEC);
    if (opts.help) { process.stdout.write(HELP + '\n'); return EXIT.OK; }
    for (const n of [...opts.only, ...opts.skip]) if (!PHASES.includes(n)) throw new CliError(EXIT.USAGE, 'usage.bad-value', `不认识的阶段「${n}」`, `可用：${PHASES.join('、')}`);
    const golden = opts.golden || 'auto';
    if (!['auto', 'compare', 'capture', 'off'].includes(golden)) throw new CliError(EXIT.USAGE, 'usage.bad-value', `--golden 只能是 auto、compare、capture、off，现在是「${golden}」`);
    if (opts['golden-jobs'] != null && opts['golden-jobs'] > MAX_GOLDEN_JOBS) throw new CliError(EXIT.USAGE, 'usage.bad-value', `--golden-jobs 不能超过 ${MAX_GOLDEN_JOBS}（需与 tools/baseline/golden.mjs --jobs 的 1..${MAX_GOLDEN_JOBS} 约束一致），现在是「${opts['golden-jobs']}」`);
    if (opts.root && !fs.existsSync(path.resolve(opts.root))) throw new CliError(EXIT.USAGE, 'usage.bad-value', `--root 指向的目录不存在：${opts.root}`);
    const root = opts.root ? fs.realpathSync(path.resolve(opts.root)) : ROOT;   // 真实路径：被调用的工具按真实路径判断自己是不是入口
    const software = (process.env.BEIMING_ANGLE || '').toLowerCase() === 'swiftshader';
    const osKey = process.platform === 'win32' ? 'win' : process.platform;
    if (['compare', 'capture'].includes(golden) && !opts.platform && !software) throw new CliError(EXIT.USAGE, 'usage.bad-value', `--golden ${golden} 在非软件渲染下要用 --platform 指明平台键（例如 darwin-metal）`);
    ctx = {
      root, opts, golden, warnings, created,
      out: path.resolve(opts.out || path.join(root, 'out/ci/smoke')),
      sizeA: sizeOf(opts['size-a'] || '384x216', 'size-a'), sizeC: sizeOf(opts['size-c'] || '320x180', 'size-c'),
      sizeD: sizeOf(opts['size-d'] || '384x216', 'size-d'),
      sizeB: sizeOf(opts['size-beiming'] || '384x208', 'size-beiming'),
      platform: opts.platform || (software ? `${osKey}-swiftshader` : null), sets: opts['golden-set'].length ? opts['golden-set'] : software ? ['ci'] : ['beiming-core', 'lab'],
      goldenJobs: opts['golden-jobs'] ?? DEFAULT_GOLDEN_JOBS,
      timeoutMs: 1000 * (opts.timeout || 600), parallel: opts.parallel ?? DEFAULT_PARALLEL, tag: crypto.randomBytes(3).toString('hex'),
      // 渲染器 v2（P04）默认拒绝软件渲染；CI 本来就只有软件渲染，显式放行（旧渲染器不认这个变量，没有影响）
      childEnv: software && !process.env.BEIMING_GPU ? { BEIMING_GPU: 'software-ok' } : {},
    };
  } catch (e) {
    if (!(e instanceof CliError)) throw e;
    opts = opts || { json: argv.includes('--json') };
    return finish(e.exitCode, {}, e);
  }
  const ids = PHASES.filter(p => (!opts.only.length || opts.only.includes(p)) && !opts.skip.includes(p) && !(p === 'golden' && ctx.golden === 'off'));

  if (opts.plan) {
    const o = opts.json ? process.stderr : process.stdout;
    for (const id of ids) o.write(`[${id}]\n${planOf(id, ctx).map(l => `  ${l}`).join('\n')}\n`);
    return finish(EXIT.OK, { parallel: ctx.parallel, goldenJobs: ctx.goldenJobs, phases: ids.map(id => ({ id, status: 'planned', commands: planOf(id, ctx) })) });
  }

  // 预检：缺能力直接 exit 3，列出哪一段要什么
  const capCtx = { root: ctx.root, python: () => (ctx.py === undefined ? (ctx.py = resolvePython(ctx.root, opts.python)) : ctx.py) };
  const missing = [];
  for (const id of ids) for (const cap of NEEDS[id]) { const r = probeCapability(cap, capCtx); if (!r.ok) missing.push(`${id} 需要 ${cap}：${r.detail}`); }
  if (missing.length) {
    const e = new CliError(EXIT.ENV, 'ENV_MISSING', `冒烟出片的环境不全：\n  ${[...new Set(missing)].join('\n  ')}`,
      '装好后重跑（npx playwright-core install chromium-headless-shell；FFmpeg ≥ 7；pip install -r requirements.txt），或用 --only / --skip 只跑具备条件的阶段');
    return finish(e.exitCode, {}, e);
  }
  if (!process.env.BEIMING_ANGLE) warnings.push('没有设 BEIMING_ANGLE：本机会用默认 GPU 后端；要模拟 CI 设 BEIMING_ANGLE=swiftshader');
  ctx.pyExe = ids.some(id => NEEDS[id].includes('python')) ? pyExecutable(ctx.py) : null;
  fs.mkdirSync(ctx.out, { recursive: true });

  const filmsDir = path.join(ctx.root, 'films'), hadFilms = fs.existsSync(filmsDir);
  const cleanup = () => {
    if (opts.keep) return;
    for (const d of created) fs.rmSync(d, { recursive: true, force: true });
    if (!hadFilms) { try { fs.rmdirSync(filmsDir); } catch { /* 不空或不存在 */ } }   // films/ 是本次建的就一并删掉
  };
  onSignals(code => {
    cleanup();
    const e = new CliError(code, 'INTERRUPTED', `收到 ${code === EXIT.SIGINT ? 'SIGINT' : 'SIGTERM'}，已结束子进程并删除临时作品`);
    finish(code, { phases }, e);
  });

  let exitCode = EXIT.OK, error = null;
  try {
    const units = buildExecutionUnits(ids, { parallel: ctx.parallel });
    const buffered = Math.min(ctx.parallel, units.length) > 1;
    const phaseById = new Map(ids.map(id => [id, new Phase(id, TITLES[id], { buffered })]));
    phases.push(...phaseById.values());
    await runPhaseSchedule(ids, async id => {
      const ph = phaseById.get(id);
      if (!buffered) {
        process.stderr.write(`\n▶ ${id} · ${ph.title}\n`);
        if (inActions()) process.stdout.write(`::group::smoke ${id} · ${ph.title}\n`);
      }
      const t0 = Date.now();
      try {
        await RUNNERS[id](ph, ctx);
        if (ph.status === 'not-run') ph.status = ph.checks.every(c => c.ok) ? 'pass' : 'fail';
        if (ph.status === 'fail' && !ph.reason) ph.reason = ph.checks.filter(c => !c.ok).map(c => c.name).join('、');
      } catch (e) {
        ph.status = e.timedOut ? 'timeout' : 'fail';
        ph.exitCode = e.exitCode ?? (e.timedOut ? EXIT.TIMEOUT : EXIT.FAIL);
        ph.reason = e.message;
        ph.log(`  ✗ ${e.message}\n`);
      } finally {
        ph.durationMs = Date.now() - t0;
        if (buffered) ph.flushLogs();
        else if (inActions()) process.stdout.write('::endgroup::\n');
      }
      return ph;
    }, { parallel: ctx.parallel });
    const sheet = contactSheet(phases, ctx);
    if (sheet) phases.push(sheet);
  } finally {
    cleanup();
  }

  const bad = phases.filter(p => ['fail', 'timeout'].includes(p.status));
  if (bad.length) {
    const codes = bad.map(p => p.exitCode ?? (p.status === 'timeout' ? EXIT.TIMEOUT : EXIT.FAIL));
    exitCode = [EXIT.ENV, EXIT.TIMEOUT, EXIT.BUSY, EXIT.CONTRACT].find(c => codes.includes(c)) ?? EXIT.FAIL;
    error = new CliError(exitCode, exitCode === EXIT.CONTRACT ? 'GOLDEN_MISMATCH' : 'SMOKE_FAILED', `${bad.map(p => `${p.id}（${p.reason}）`).join('；')}`,
      '看上面 ✗ 的核对项；产物在 ' + path.relative(process.cwd(), ctx.out) + '，加 --keep 可保留临时作品排查');
  }
  for (const p of phases) if (p.status === 'warn') warnings.push(`${p.id}：${p.reason}`);
  const outputs = phases.flatMap(p => p.outputs);
  printHuman(phases);
  reportActions(phases);
  return finish(exitCode, { parallel: ctx.parallel, goldenJobs: ctx.goldenJobs, outputs, phases }, error);
}

const TITLES = { a: 'A 模版出片', c: 'C 模版出片', b: 'B 模版素材准备（资产桥）', 'b-render': 'B 模版出片（需原生运行时）', 'd-render': 'D 模版出片（需光追运行时与 GPU）', beiming: '《北冥》与 lab 静帧', golden: '金标准（P08）', contact: '接触印' };

// 命令一览（--plan 与报告共用）
function planOf(id, ctx) {
  const r = p => path.relative(ctx.root, p).split(path.sep).join('/');
  const film = route => `films/ci-smoke-${route}-${ctx.tag}`;
  switch (id) {
    case 'a': return [`node tools/new-film.mjs a ${film('a').slice(6)} --title 冒烟试映`, `node tools/fonts/subset.mjs ${film('a')}`, `node tools/film/cli.mjs build ${film('a')} --size ${ctx.sizeA.join('x')} --gpu software-ok`, `核对 ${film('a')}/out/<run-id>/master.mp4 与 contact.jpg`];
    case 'c': return [`node tools/new-film.mjs c ${film('c').slice(6)} --title 冒烟试映`, `node tools/film/cli.mjs build ${film('c')} --size ${ctx.sizeC.join('x')} --gpu software-ok`, `核对 ${film('c')}/out/<run-id>/master.mp4 与 poster.jpg`];
    case 'b': return [`node tools/new-film.mjs b ${film('b').slice(6)} --title 冒烟试映`, `PYTHON=<python> node engine/native/prepare.mjs ${film('b')}`,
      `核对 ${film('b')}/media/ 的素材与 prepared.json，再准备一遍比对哈希`];
    case 'b-render': return process.env.R3D_BIN
      ? [`R3D_BIN=${process.env.R3D_BIN} node tools/film/cli.mjs build ${film('b')} --gpu software-ok`, '核对成片规格']
      : ['跳过：没有设 R3D_BIN（需先运行 node engine/native/runtime.mjs build 从仓内源码构建）'];
    case 'd-render':
      if ((process.env.BEIMING_ANGLE || '').toLowerCase() === 'swiftshader' && !process.env.BEIMING_PT_BIN) {
        return ['跳过：软件渲染模式（BEIMING_ANGLE=swiftshader）且未设 BEIMING_PT_BIN'];
      }
      return process.env.BEIMING_PT_BIN
        ? [`BEIMING_PT_BIN=${process.env.BEIMING_PT_BIN} node tools/new-film.mjs d ${film('d').slice(6)} --title 冒烟试映`,
          `BEIMING_PT_BIN=${process.env.BEIMING_PT_BIN} node tools/film/cli.mjs build ${film('d')} --size ${ctx.sizeD.join('x')}`,
          '核对成片规格与中段静帧']
        : [`若有光追运行时缓存与可用 GPU：node tools/new-film.mjs d ${film('d').slice(6)} --title 冒烟试映`,
          `node tools/film/cli.mjs build ${film('d')} --size ${ctx.sizeD.join('x')}；无运行时或无 GPU 时自动跳过`];
    case 'beiming': return [`node engine/render/still.mjs . 1.5 4.0 7.6 --size ${ctx.sizeB.join('x')} --out ${r(path.join(ctx.out, 'beiming'))}`,
      `node engine/render/still.mjs . 1.0 --query test=look --size ${ctx.sizeB.join('x')} --out ${r(path.join(ctx.out, 'lab'))} --prefix look_`];
    case 'golden': {
      if (!ctx.platform) {
        return ['跳过：不是软件渲染（BEIMING_ANGLE≠swiftshader）且没有 --platform；本机 GPU 的金标准用 node tools/baseline/golden.mjs 自己比对'];
      }
      const manifestRel = `tests/golden/${ctx.platform}/manifest.json`;
      const setsArg = ctx.sets.map(s => `--set ${s}`).join(' ');
      const jobsArg = `--jobs ${ctx.goldenJobs}`;
      if (ctx.golden === 'capture') {
        return [`node tools/baseline/golden.mjs capture ${setsArg} --platform ${ctx.platform} ${jobsArg} → 复制到 ${r(path.join(ctx.out, 'golden-capture'))}`];
      }
      if (ctx.golden === 'compare') {
        return [`node tools/baseline/golden.mjs compare ${setsArg} --platform ${ctx.platform} ${jobsArg}（要求存在 ${manifestRel}）`];
      }
      return pathPresent(path.join(ctx.root, manifestRel))
        ? [`${manifestRel} 存在：node tools/baseline/golden.mjs compare ${setsArg} --platform ${ctx.platform} ${jobsArg}`]
        : [`跳过：缺少 ${manifestRel}（不再自动采集；首次采集请显式传 --golden capture）`];
    }
    default: return [];
  }
}

// tools/env/py.mjs 是个 Node 包装：shell 脚本与 build.mjs 要的是解释器本身的路径
function pyExecutable(py) {
  const r = spawnSync(py.cmd, [...py.pre, '-c', 'import sys; print(sys.executable)'], { encoding: 'utf8', env: pythonEnv(), timeout: 30000 });
  const exe = (r.stdout || '').trim().split(/\r?\n/).pop();
  if (r.status !== 0 || !exe) throw new CliError(EXIT.ENV, 'PYTHON_MISSING', `取不到 Python 解释器路径（${py.label}）`);
  return exe;
}

// 从子命令的输出里挑出最能说明原因的一行：先找中文的失败描述（各工具第一次报错时写的就是根因），
// 再找 XxxError（跳过 execFileSync 的「Command failed」包装），都没有就取最后三行
export function explainFailure(text) {
  const lines = String(text).split(/\r?\n/).map(l => l.trim()).filter(Boolean)
    .filter(l => !/^at\s|^Node\.js v\d|^\^+$|^[{}()[\]]+$|^(code|status|signal|output|pid|stdout|stderr|errno|syscall|path|spawnargs):/.test(l));
  return lines.find(l => /(失败|出错|错误|缺少|超时|不一致|不存在|找不到|拒绝|不合法)/.test(l))
    || lines.find(l => /\b\w*Error\b/.test(l) && !/Command failed/.test(l))
    || lines.slice(-3).join(' / ');
}

async function step(ph, ctx, label, cmd, args, env = {}) {
  ph.log(`  $ ${[cmd === process.execPath ? 'node' : cmd, ...args].join(' ')}\n`);
  const stream = ph.buffered ? 'capture' : 'pipe';
  const r = await run(cmd, args, { cwd: ctx.root, env: { ...pythonEnv(), ...ctx.childEnv, ...env }, timeoutMs: ctx.timeoutMs, stdout: stream, stderr: stream });
  if (ph.buffered) {
    if (r.stdout) ph.log(r.stdout);
    if (r.stderr) ph.log(r.stderr);
  }
  if (r.timedOut) throw Object.assign(new Error(`${label} 超过 ${ctx.timeoutMs / 1000} 秒，已结束`), { timedOut: true, exitCode: EXIT.TIMEOUT });
  if (r.error) throw new Error(`${label} 启动失败：${r.error.message}`);
  if (r.code !== 0) throw new Error(`${label} 退出码 ${r.code}：${explainFailure(r.stdout + '\n' + r.stderr)}`);
  return r;
}

async function newFilm(ph, ctx, route) {
  const name = `ci-smoke-${route}-${ctx.tag}`;
  const dir = path.join(ctx.root, 'films', name);
  if (fs.existsSync(dir)) throw new CliError(EXIT.BUSY, 'BUSY', `films/${name} 已存在（另一个冒烟在跑？）`);
  ctx.created.push(dir);
  await step(ph, ctx, 'new-film', process.execPath, [path.join(ctx.root, 'tools/new-film.mjs'), route, name, '--title', '冒烟试映']);
  ph.check('new-film 建出作品目录', fs.existsSync(path.join(dir, 'film.json')), `films/${name}`, '存在 film.json');
  writeBrief(dir);   // 需求和镜头说明写好才出得了片
  return { name, route, dir, rel: `films/${name}`, film: JSON.parse(fs.readFileSync(path.join(dir, 'film.json'), 'utf8')) };
}

// 三条路线都走统一出片入口（tools/film/cli.mjs build）：A、C 用 --size 出小尺寸工作版（不跑交付 QA，规格由下面的 checkFilm 核对）；
// B 的画幅只来自 film.json（调用方已改小），不传 --size。--gpu software-ok 允许 CI 的 SwiftShader；
// 成片在运行目录 <作品>/out/<run-id>/master.mp4（out/latest 指向它）
async function filmBuild(ph, ctx, f, w, h, env = {}) {
  const size = f.route === 'b' ? [] : ['--size', `${w}x${h}`];
  await step(ph, ctx, `${f.route.toUpperCase()} 出片（film build${size.length ? ` --size ${w}x${h}` : ''}）`, process.execPath,
    [path.join(ctx.root, 'tools/film/cli.mjs'), 'build', f.dir, ...size, '--gpu', 'software-ok'], { PYTHON: ctx.pyExe, ...env });
  let runId = null;
  try { runId = fs.readFileSync(path.join(f.dir, 'out', 'latest'), 'utf8').trim(); } catch { /* 下面判 */ }
  const runDir = runId ? path.join(f.dir, 'out', runId) : null;
  const mp4 = runDir ? path.join(runDir, 'master.mp4') : null;
  const ok = ph.check('成片存在', !!mp4 && fs.existsSync(mp4), mp4 ? path.relative(ctx.root, mp4).split(path.sep).join('/') : `${f.rel}/out/latest 没写`, '存在');
  return ok ? { runDir, mp4 } : null;
}

function keep(ph, ctx, src, dstRel, kind) {
  const dst = path.join(ctx.out, dstRel);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  ph.outputs.push({ path: path.relative(ctx.root, dst).split(path.sep).join('/'), sha256: sha256(dst), kind });
  return dst;
}

function checkFilm(ph, file, { w, h, frames, fps, audio = true }) {
  const m = probeMedia(file);
  ph.details.media = m;
  const v = m.video, c = v?.color;
  ph.check('画面尺寸', v && v.width === w && v.height === h, v ? `${v.width}x${v.height}` : '无画面', `${w}x${h}`);
  ph.check('帧数', v && v.frames === frames, v?.frames, frames);
  ph.check('帧率', v && Math.abs(v.fps - fps) < 1e-6, v?.fps, fps);
  ph.check('编码 H.264 yuv420p', v && v.codec === 'h264' && v.pixFmt === 'yuv420p', v ? `${v.codec} ${v.pixFmt}` : '无画面', 'h264 yuv420p');
  ph.check('色彩：BT.709 有限范围，标注齐全', isBt709Tv(c), c ? `${c.range}/${c.space}/${c.primaries}/${c.transfer}` : '无', 'tv/bt709/bt709/bt709');
  if (audio) {
    ph.check('音轨 AAC 48 kHz 立体声', m.audio && m.audio.codec === 'aac' && m.audio.sampleRate === 48000 && m.audio.channels === 2,
      m.audio ? `${m.audio.codec} ${m.audio.sampleRate} Hz × ${m.audio.channels}` : '无音轨', 'aac 48000 Hz × 2');
    const l = loudness(file);
    ph.details.loudness = l;
    ph.check('积分响度 −14 ± 1 LUFS', l.lufs != null && Math.abs(l.lufs + 14) <= 1, l.lufs == null ? '测不出' : `${l.lufs} LUFS`, '−15 … −13 LUFS');
    ph.check('真峰值 ≤ −1.0 dBTP', l.truePeak != null && l.truePeak <= -1.0, l.truePeak == null ? '测不出' : `${l.truePeak} dBTP`, '≤ −1.0 dBTP');
  }
  const mid = Math.floor(frames / 2), s = lumaStats(file, mid);
  ph.details.midFrame = { frame: mid, ...s };
  ph.check(`第 ${mid} 帧不是黑屏或纯色`, notBlank(s), `YMAX ${s.ymax}，YLOW–YHIGH ${s.ylow}–${s.yhigh}`, 'YMAX ≥ 32 且 YHIGH − YLOW ≥ 6');
}

const RUNNERS = {
  async a(ph, ctx) {
    const f = await newFilm(ph, ctx, 'a');
    const [w, h] = ctx.sizeA;
    await step(ph, ctx, 'A 字体子集（tools/fonts/subset.mjs）', process.execPath, [path.join(ctx.root, 'tools/fonts/subset.mjs'), f.dir], { PYTHON: ctx.pyExe });
    const r = await filmBuild(ph, ctx, f, w, h);
    if (!r) return;
    const o = f.film.output || {};
    checkFilm(ph, r.mp4, { w, h, frames: o.frameCount, fps: o.fps });
    keep(ph, ctx, r.mp4, 'a/film.mp4', 'video');
    const contact = path.join(r.runDir, 'contact.jpg');
    if (ph.check('联系表存在', fs.existsSync(contact), path.relative(ctx.root, contact), '存在')) {
      const st = lumaStats(keep(ph, ctx, contact, 'a/contact.jpg', 'still'));
      ph.check('联系表不是黑屏或纯色', notBlank(st), `YMAX ${st.ymax}，YLOW–YHIGH ${st.ylow}–${st.yhigh}`, 'YMAX ≥ 32 且 YHIGH − YLOW ≥ 6');
    }
  },

  async c(ph, ctx) {
    const f = await newFilm(ph, ctx, 'c');
    const [w, h] = ctx.sizeC;
    const r = await filmBuild(ph, ctx, f, w, h);
    if (!r) return;
    const o = f.film.output || {};
    checkFilm(ph, r.mp4, { w, h, frames: o.frameCount, fps: o.fps });
    keep(ph, ctx, r.mp4, 'c/film.mp4', 'video');
    const poster = path.join(r.runDir, 'poster.jpg');
    if (ph.check('海报存在', fs.existsSync(poster), path.relative(ctx.root, poster), '存在')) {
      const st = lumaStats(keep(ph, ctx, poster, 'c/poster.jpg', 'still'));
      ph.check('海报不是黑屏或纯色', notBlank(st), `YMAX ${st.ymax}，YLOW–YHIGH ${st.ylow}–${st.yhigh}`, 'YMAX ≥ 32 且 YHIGH − YLOW ≥ 6');
    }
  },

  async b(ph, ctx) {
    const f = await newFilm(ph, ctx, 'b');
    const prepare = () => step(ph, ctx, 'B 素材准备（prepare.mjs）', process.execPath, [path.join(ctx.root, 'engine/native/prepare.mjs'), f.dir], { PYTHON: ctx.pyExe });
    await prepare();
    const media = path.join(f.dir, 'media'), manifest = path.join(media, 'prepared.json');
    if (!ph.check('prepared.json 存在', fs.existsSync(manifest), `${f.rel}/media/prepared.json`, '存在')) return;
    keep(ph, ctx, manifest, 'b/prepared.json', 'manifest');
    const snapshot = () => {
      const out = {};
      for (const x of fs.readdirSync(media).sort()) {
        const p = path.join(media, x);
        if (fs.statSync(p).isFile()) out[x] = { size: fs.statSync(p).size, sha256: sha256(p) };
      }
      return out;
    };
    const assets = snapshot();
    ph.details.assets = assets;
    const native = f.film.native || {};
    const want = [...(native.images || []).map(i => i.to), ...(native.models || []).map(m => m.to), ...(native.sequences || []).map(q => q.to), ...(native.audio?.out ? [native.audio.out] : [])];
    ph.check('film.json 声明的素材都已生成', want.length > 0 && want.every(x => assets[x]), want.filter(x => !assets[x]).join('、') || `${want.length} 个齐全`, '齐全');
    const glbs = Object.keys(assets).filter(x => x.endsWith('.glb'));
    ph.check('至少导出一个 GLB', glbs.length > 0, glbs.join('、') || '无', '≥ 1 个');
    for (const g of glbs) {
      const magic = fs.readFileSync(path.join(media, g)).subarray(0, 4).toString('latin1');
      ph.check(`${g} 是 glTF 二进制`, magic === 'glTF', magic, 'glTF');
    }
    let recorded = {};
    try { recorded = JSON.parse(fs.readFileSync(manifest, 'utf8')).assets || {}; } catch { /* 下一条核对会失败 */ }
    const wrong = want.filter(x => recorded[x] !== assets[x]?.sha256);
    ph.check('prepared.json 记录的哈希与文件一致', !wrong.length, wrong.join('、') || `${want.length} 个一致`, '全部一致');
    // 资产桥的确定性：同一份 film.json 再准备一遍，产物逐字节相同（B 路线的复现依据就是 prepared.json 里的哈希）
    await prepare();
    const again = snapshot();
    const changed = want.filter(x => again[x]?.sha256 !== assets[x]?.sha256);
    ph.check('再准备一遍，产物逐字节相同', !changed.length, changed.join('、') || `${want.length} 个相同`, '全部相同');
    ctx.bFilm = f;
  },

  // 只在本机已构建原生运行时（R3D_BIN）时跑：按模版原尺寸出片，按与 A、C 相同的规格核对。仓内 packages/r3d 编译产物不入库（D21），CI 上未设 R3D_BIN 时自动跳过。
  async 'b-render'(ph, ctx) {
    const bin = process.env.R3D_BIN;
    if (!bin || !fs.existsSync(bin)) {
      ph.status = 'skip';
      ph.reason = bin ? `R3D_BIN 指向的 ${bin} 不存在` : '没有设 R3D_BIN（需先运行 node engine/native/runtime.mjs build 从仓内源码构建）：B 路线只核对到素材准备';
      ph.log(`  · ${ph.reason}\n`);
      return;
    }
    let f = ctx.bFilm;
    if (!f) {
      f = await newFilm(ph, ctx, 'b');
      await step(ph, ctx, 'B 素材准备（prepare.mjs）', process.execPath, [path.join(ctx.root, 'engine/native/prepare.mjs'), f.dir], { PYTHON: ctx.pyExe });
    }
    // B 的画幅只来自 film.json，而 film.json 必须声明交付档位：没有合法的小画幅工作版，按模版原尺寸出（4.5 秒，GPU 上约 20 秒）
    const film = JSON.parse(fs.readFileSync(path.join(f.dir, 'film.json'), 'utf8'));
    const [w, h] = [film.output?.width ?? film.size[0], film.output?.height ?? film.size[1]];
    const r = await filmBuild(ph, ctx, f, w, h, { R3D_BIN: bin });
    if (!r) return;
    const o = film.output || {};
    const frames = o.frameCount ?? Math.round(film.dur * film.fps), fps = o.fps ?? film.fps;
    checkFilm(ph, r.mp4, { w, h, frames, fps });
    keep(ph, ctx, r.mp4, 'b/film.mp4', 'video');
    const mid = Math.floor(frames / 2), still = path.join(ctx.out, 'b', `mid_${mid}.jpg`);
    const x = spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', r.mp4, '-vf', `select=eq(n\\,${mid})`, '-frames:v', '1', '-q:v', '3', still]);
    if (x.status === 0 && fs.existsSync(still)) ph.outputs.push({ path: path.relative(ctx.root, still).split(path.sep).join('/'), sha256: sha256(still), kind: 'still' });
  },

  // 只在本机安装了 D 路线光追运行时缓存（或设了 BEIMING_PT_BIN）且 GPU 适配器探测可用时跑；GitHub Actions 无显卡 CI 自动跳过。
  async 'd-render'(ph, ctx) {
    if ((process.env.BEIMING_ANGLE || '').toLowerCase() === 'swiftshader' && !process.env.BEIMING_PT_BIN) {
      ph.status = 'skip';
      ph.reason = '软件渲染模式（BEIMING_ANGLE=swiftshader）且未设 BEIMING_PT_BIN：跳过 D 路线光追出片';
      ph.log(`  · ${ph.reason}\n`);
      return;
    }
    const rtModPath = path.join(ctx.root, 'engine/pathtrace/runtime.mjs');
    if (!fs.existsSync(rtModPath)) {
      ph.status = 'skip';
      ph.reason = 'engine/pathtrace/runtime.mjs 尚未合入：跳过 D 路线光追出片';
      ph.log(`  · ${ph.reason}\n`);
      return;
    }
    const { resolvePathtrace, probePathtraceGpu } = await import(pathToFileURL(rtModPath).href);
    let rt;
    try {
      rt = await resolvePathtrace({ env: process.env, cwd: ctx.root });
    } catch (e) {
      ph.status = 'skip';
      ph.reason = `${e.message || '未安装光追运行时缓存或未设 BEIMING_PT_BIN'}：跳过 D 路线光追出片`;
      ph.log(`  · ${ph.reason}\n`);
      return;
    }
    if (!fs.existsSync(rt.presetsDir) || !fs.existsSync(rt.sdkDir)) {
      ph.status = 'skip';
      ph.reason = '光追运行时缓存缺少配套 presets/ 或 sdk/ 目录：跳过 D 路线光追出片';
      ph.log(`  · ${ph.reason}\n`);
      return;
    }
    const gpu = probePathtraceGpu(rt.exe, { env: process.env });
    const softwareAdapter = /\b(llvmpipe|lavapipe|swiftshader|basic render driver|software|warp)\b/i.test(String(gpu?.adapter || '')) || gpu?.device_type === 'Cpu';
    if (!gpu?.ok || (softwareAdapter && !process.env.BEIMING_PT_BIN)) {
      ph.status = 'skip';
      ph.reason = !gpu?.ok
        ? `光追 GPU 适配器探测不可用（${gpu?.error || '无可用 GPU'}）：跳过 D 路线光追出片`
        : `仅探测到软件渲染适配器（${gpu.adapter}）且未显式设 BEIMING_PT_BIN：跳过 D 路线光追出片`;
      ph.log(`  · ${ph.reason}\n`);
      return;
    }
    ph.details.gpu = gpu;
    const f = await newFilm(ph, ctx, 'd');
    const [w, h] = ctx.sizeD;
    const r = await filmBuild(ph, ctx, f, w, h, { BEIMING_PT_BIN: rt.exe });
    if (!r) return;
    const o = f.film.output || {};
    const frames = o.frameCount ?? Math.round(f.film.dur * f.film.fps);
    const fps = o.fps ?? f.film.fps;
    checkFilm(ph, r.mp4, { w, h, frames, fps });
    keep(ph, ctx, r.mp4, 'd/film.mp4', 'video');
    const mid = Math.floor(frames / 2), still = path.join(ctx.out, 'd', `mid_${mid}.jpg`);
    const x = spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', r.mp4, '-vf', `select=eq(n\\,${mid})`, '-frames:v', '1', '-q:v', '3', still]);
    if (x.status === 0 && fs.existsSync(still)) {
      ph.outputs.push({ path: path.relative(ctx.root, still).split(path.sep).join('/'), sha256: sha256(still), kind: 'still' });
    }
    if (!ctx.opts.keep) fs.rmSync(f.dir, { recursive: true, force: true });
  },

  async beiming(ph, ctx) {
    const size = ctx.sizeB.join('x'), outB = path.join(ctx.out, 'beiming'), outL = path.join(ctx.out, 'lab');
    fs.rmSync(outB, { recursive: true, force: true }); fs.rmSync(outL, { recursive: true, force: true });
    const still = path.join(ctx.root, 'engine/render/still.mjs');
    await step(ph, ctx, '《北冥》静帧', process.execPath, [still, '.', '1.5', '4.0', '7.6', '--size', size, '--out', outB]);
    await step(ph, ctx, 'lab 自测页 look', process.execPath, [still, '.', '1.0', '--query', 'test=look', '--size', size, '--out', outL, '--prefix', 'look_']);
    for (const [dir, rel] of [[outB, 'beiming'], [outL, 'lab']]) {
      const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(x => x.endsWith('.jpg')).sort() : [];
      ph.check(`${rel} 静帧已生成`, files.length > 0, files.join('、') || '无', '≥ 1 张');
      for (const x of files) {
        const p = path.join(dir, x), st = lumaStats(p);
        ph.check(`${rel}/${x} 不是黑屏或纯色`, notBlank(st), `YMAX ${st.ymax}，YLOW–YHIGH ${st.ylow}–${st.yhigh}`, 'YMAX ≥ 32 且 YHIGH − YLOW ≥ 6');
        ph.outputs.push({ path: path.relative(ctx.root, p).split(path.sep).join('/'), sha256: sha256(p), kind: 'still' });
      }
    }
  },

  // P08 的金标准工具：只依赖 capture / compare 两个子命令、--set、--json 与附录 C1 退出码（不一致 → 4）
  async golden(ph, ctx) {
    const tool = path.join(ctx.root, 'tools/baseline/golden.mjs');
    if (!fs.existsSync(tool)) { ph.status = 'skip'; ph.reason = 'tools/baseline/golden.mjs 还没合入（P08），本次没有金标准比对'; ph.log(`  · ${ph.reason}\n`); return; }
    if (!ctx.platform) {
      ph.status = 'skip';
      ph.reason = '不是软件渲染（BEIMING_ANGLE≠swiftshader）：冒烟只比对 SwiftShader 金标准；本机 GPU 的金标准用 node tools/baseline/golden.mjs compare 自己比对';
      ph.log(`  · ${ph.reason}\n`);
      return;
    }
    const manifestRel = `tests/golden/${ctx.platform}/manifest.json`, manifest = path.join(ctx.root, manifestRel);
    const hasManifest = pathPresent(manifest);
    if (ctx.golden === 'auto' && !hasManifest) {
      ph.details.mode = 'skip'; ph.details.platform = ctx.platform; ph.details.sets = ctx.sets;
      ph.status = 'skip';
      ph.reason = `缺少 ${manifestRel}：跳过金标准采集（首次采集请显式传 --golden capture）`;
      ph.log(`  · ${ph.reason}\n`);
      return;
    }
    if (ctx.golden === 'compare' && !hasManifest) {
      ph.details.mode = 'compare'; ph.details.platform = ctx.platform; ph.details.sets = ctx.sets;
      throw new CliError(EXIT.CONTRACT, 'GOLDEN_MISSING', `没有 ${manifestRel}：先用 --golden capture 采集并按 tests/ci/README.md 审批提交`);
    }
    const help = spawnSync(process.execPath, [tool, '--help'], { cwd: ctx.root, encoding: 'utf8', timeout: 30000 });
    const platformArgs = /--platform\b/.test(help.stdout || '') ? ['--platform', ctx.platform] : [];
    // 软件渲染的单帧上限放宽：GitHub 的 2 核机器上 lab:kun 一类自测页截一帧要 30 秒以上（金标准工具默认 60 秒）
    if (ctx.platform.endsWith('-swiftshader') && /--frame-timeout\b/.test(help.stdout || '')) platformArgs.push('--frame-timeout', '180');
    if (/--jobs\b/.test(help.stdout || '')) platformArgs.push('--jobs', String(ctx.goldenJobs));
    else if (ctx.opts['golden-jobs'] != null) throw new CliError(EXIT.CONTRACT, 'GOLDEN_NO_JOBS', 'tools/baseline/golden.mjs 不支持 --jobs，无法应用 --golden-jobs');
    const sets = ctx.sets.flatMap(s => ['--set', s]);
    const mode = ctx.golden === 'auto' ? 'compare' : ctx.golden;
    ph.details.mode = mode; ph.details.platform = ctx.platform; ph.details.sets = ctx.sets;
    if (mode === 'compare') {
      ph.log(`  $ node tools/baseline/golden.mjs compare ${[...sets, ...platformArgs].join(' ')} --json\n`);
      const r = await run(process.execPath, [tool, 'compare', ...sets, ...platformArgs, '--json'], { cwd: ctx.root, env: { ...process.env, ...ctx.childEnv }, timeoutMs: ctx.timeoutMs, stdout: 'capture', stderr: ph.buffered ? 'capture' : 'pipe' });
      if (ph.buffered && r.stderr) ph.log(r.stderr);
      let j = null; try { j = JSON.parse(r.stdout); } catch { /* 按退出码判 */ }
      ph.details.result = j;
      if (r.timedOut) throw Object.assign(new Error('golden compare 超时'), { timedOut: true, exitCode: EXIT.TIMEOUT });
      if (r.code !== 0) {
        ph.status = 'fail'; ph.exitCode = [EXIT.CONTRACT, EXIT.ENV].includes(r.code) ? r.code : EXIT.FAIL;
        const mismatch = r.code === EXIT.CONTRACT && j?.error?.code === 'contract.golden-mismatch';
        const suffix = mismatch
          ? '（像素有变化：确认是有意改动后按 docs/style-baselines/POLICY.md 走基线更新）'
          : j?.error?.hint ? `（${j.error.hint}）` : '';
        ph.reason = `golden compare 退出码 ${r.code}${j?.error?.message ? `：${j.error.message}` : ''}${suffix}`;
        return;
      }
      ph.check(`与 ${manifestRel} 一致`, true, '0 差异', '0 差异');
      return;
    }
    // capture：把采集结果放进 --out/golden-capture/（保持仓库相对路径，下载后在仓库根目录解开即可）
    ph.log(`  $ node tools/baseline/golden.mjs capture ${[...sets, ...platformArgs].join(' ')} --json\n`);
    const before = fs.existsSync(path.dirname(manifest));
    const r = await run(process.execPath, [tool, 'capture', ...sets, ...platformArgs, '--json'], { cwd: ctx.root, env: { ...process.env, ...ctx.childEnv }, timeoutMs: ctx.timeoutMs, stdout: 'capture', stderr: ph.buffered ? 'capture' : 'pipe' });
    if (ph.buffered && r.stderr) ph.log(r.stderr);
    let j = null; try { j = JSON.parse(r.stdout); } catch { /* 兼容旧输出 */ }
    ph.details.result = j;
    if (r.timedOut) throw Object.assign(new Error('golden capture 超时'), { timedOut: true, exitCode: EXIT.TIMEOUT });
    if (r.code !== 0) throw new Error(`golden capture 退出码 ${r.code}：${(r.stderr || '').trim().split('\n').pop()}`);
    if (Array.isArray(j?.data) && j.data.length > 0 && j.data.every(x => x.candidate === false)) {
      const detail = Array.isArray(j.warnings) && j.warnings.length ? `（${j.warnings.join('；')}）` : '';
      ph.status = 'warn';
      ph.reason = `golden capture 未写出新的待审批候选${detail}；已有经审批基线的集合不会被覆盖，更新请按 docs/style-baselines/POLICY.md 使用 golden update`;
      return;
    }
    if (!ph.check(`采集写出了 ${manifestRel}`, fs.existsSync(manifest), fs.existsSync(manifest) ? '存在' : '不存在', `存在（平台键要等于 ${ctx.platform}）`)) return;
    const dst = path.join(ctx.out, 'golden-capture', 'tests/golden', ctx.platform);
    fs.cpSync(path.dirname(manifest), dst, { recursive: true });
    for (const x of walkFiles(dst)) ph.outputs.push({ path: path.relative(ctx.root, x).split(path.sep).join('/'), sha256: sha256(x), kind: x.endsWith('manifest.json') ? 'golden-manifest' : 'golden-frame' });
    if (!before && process.env.CI !== 'true') ctx.warnings.push(`本机采集写进了 tests/golden/${ctx.platform}/（未跟踪），确认无用后可删除`);
    ph.status = 'warn';
    ph.reason = `已显式采集 ${manifestRel}（本次只采集未比对）：下载工件 golden-capture，在仓库根目录解开并经 golden approve 转正后只提交 manifest.json（帧图按 docs/style-baselines/POLICY.md 放 Release 或 LFS）`;
  },
};
function walkFiles(d, out = []) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walkFiles(p, out); else out.push(p); } return out; }

// 把本次的静帧缩放到同一格子里拼成一张（不参与判定）
function contactSheet(phases, ctx) {
  const stills = phases.flatMap(p => p.outputs.filter(o => o.kind === 'still').map(o => path.join(ctx.root, o.path)));
  if (!stills.length || spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status !== 0) return null;
  const ph = new Phase('contact', TITLES.contact);
  const t0 = Date.now(), tmp = fs.mkdtempSync(path.join(ctx.out, '.tiles-'));
  try {
    const [W, H] = TILE;
    stills.forEach((s, i) => spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', s, '-vf', `scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=white`, path.join(tmp, `t_${String(i).padStart(3, '0')}.png`)]));
    const cols = Math.min(4, stills.length), rows = Math.ceil(stills.length / cols);
    const out = path.join(ctx.out, 'contact.jpg');
    const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-framerate', '1', '-i', path.join(tmp, 't_%03d.png'), '-vf', `tile=${cols}x${rows}:padding=4:margin=4:color=white`, '-frames:v', '1', '-q:v', '3', out]);
    if (r.status === 0 && fs.existsSync(out)) {
      ph.outputs.push({ path: path.relative(ctx.root, out).split(path.sep).join('/'), sha256: sha256(out), kind: 'contact-sheet' });
      fs.writeFileSync(path.join(ctx.out, 'contact.json'), JSON.stringify({ columns: cols, tiles: stills.map(s => path.relative(ctx.root, s).split(path.sep).join('/')) }, null, 2) + '\n');
      ph.status = 'pass'; ph.reason = `${stills.length} 张，${cols} 列`;
    } else { ph.status = 'warn'; ph.reason = '接触印没拼成（不影响判定）'; }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  ph.durationMs = Date.now() - t0;
  return ph;
}

const STATUS = { pass: '通过', fail: '失败', warn: '通过（有提示）', skip: '跳过', timeout: '超时', 'not-run': '未运行' };
function printHuman(phases) {
  const rows = phases.map(p => [p.id, p.title, STATUS[p.status] || p.status, `${p.checks.filter(c => c.ok).length}/${p.checks.length}`, p.durationMs ? fmtSec(p.durationMs) : '-', p.reason || '']);
  process.stderr.write(`\n冒烟出片汇总（tests/ci/smoke-render.mjs）\n${table(['阶段', '名称', '结果', '核对', '用时', '说明'], rows)}\n`);
}
function reportActions(phases) {
  if (!inActions()) return;
  for (const p of phases) {
    if (['fail', 'timeout'].includes(p.status)) annotate('error', p.reason || '失败', { title: `冒烟出片：${p.id} · ${p.title}` });
    else if (p.status === 'warn' || p.status === 'skip') annotate('notice', p.reason || '', { title: `冒烟出片：${p.id} · ${p.title}` });
  }
  stepSummary(['### 冒烟出片（smoke-render）', '', '| 阶段 | 名称 | 结果 | 核对 | 用时 | 说明 |', '|---|---|---|---|---|---|',
    ...phases.map(p => `| ${p.id} | ${mdCell(p.title)} | ${STATUS[p.status] || p.status} | ${p.checks.filter(c => c.ok).length}/${p.checks.length} | ${p.durationMs ? fmtSec(p.durationMs) : '-'} | ${mdCell(p.reason || '')} |`), ''].join('\n'));
}

if (isMain(import.meta.url)) process.exitCode = await main();
