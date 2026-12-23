#!/usr/bin/env node
// 北冥引擎 · 离屏出片 · 命令行：在 Node + Dawn 里渲作品模块（视频 render、无损静帧 stills、契约只读探测 probe）。
//   node engine/offscreen/cli.mjs render <作品.mjs> --out <文件.mp4> --frames a:b [--size 1920x1080] [--fps 24] [--inflight 3]
//                                       [--mode pro|fast] [--encoder <名字>] [--crf 14] [--preset medium] [--cq 7] [--query k=v&…] [--json]
//   node engine/offscreen/cli.mjs stills <作品.mjs> --out <目录> --frames 0,48,96|a:b[:step] [--size 1920x1080] [--fps 24] [--inflight 3] [--query k=v&…] [--json]
//   node engine/offscreen/cli.mjs probe  <作品.mjs> [--size 1920x1080] [--fps 24] [--query k=v&…] [--json]
//   node engine/offscreen/cli.mjs profile <作品.mjs> --frames 0,48,96|a:b[:step] [--size 1920x1080] [--fps 24] [--mode pro|fast] [--encoder <名字>] [--pix-fmt rgba|yuv420p] [--query k=v&…] [--json]
//   node engine/offscreen/cli.mjs daemon  [--socket <路径>] [--idle-timeout 600] [--max-cached-works 4] [--action start|status|stop] [--json]
// 退出码：0 · 1 渲染或编码失败 · 2 用法错误 · 3 缺可选依赖（webgpu）· 4 契约或成片帧数不符 · 5 资源忙。
// 计时用 process.hrtime（这个文件在确定性扫描的范围里，渲染路径之外也不用 performance.now）。
// render / stills 的 --usage <文件>：显卡秒计量文件（口径与计量器在 engine/render/lib/usage.mjs，这一个进程算一路），停止与定稿见 coldRun。
// 父进程经 IPC 发 { type: 'stop' } 时按 SIGTERM 收尾（Windows 上没有能让对方收尾的信号）。
import fs from 'node:fs';
import process from 'node:process';
import path from 'node:path';
import { CliError, defineCommand, isMain, runCli, usageError } from '../../core/foundation/cli.mjs';
import { checkUsageTargetSafety, createGpuMeter, resolveCanonicalPath, writeUsageFile, writeUsageReceipt } from '../render/lib/usage.mjs';
import { loadGpu, loadWorkModule, toOffscreenCliError } from './load.mjs';
import { createHost } from '../../core/backends/webgpu/host.mjs';
import { AMF_MASTER_QP, ENCODER_CHOICES, MASTER_CQ, MODES, startEncodeProbe } from './encode.mjs';
import { isPathWithin, parseFrameList, parseFrameRange, parseSize, resolveWork, resolveWorkRoot } from './args.mjs';
import { parseBatchJobs, runBatch } from './batch.mjs';
import { createDaemonServer, defaultSocketPath, executeOffscreenJob, resolveDaemonTarget, sendDaemonRequest } from './daemon.mjs';

export { isPathWithin, parseFrameList, parseSize, resolveWork, resolveWorkRoot };

// --socket：命名管道原样用，文件路径按当前目录解析
const socketArg = (s, cwd = process.cwd()) => (s.startsWith('\\\\.\\pipe\\') ? s : path.resolve(cwd, s));

const pathKey = p => (process.platform === 'win32' || process.platform === 'darwin' ? p.toLowerCase() : p);
const isAncestorOrSame = (a, b) => a === b || b.startsWith(a.endsWith(path.sep) ? a : `${a}${path.sep}`);

function assertUsagePathSafe(usageFile, a, opts, cwd) {
  if (!usageFile) return;
  const safety = checkUsageTargetSafety(usageFile);
  if (!safety.ok) {
    throw usageError('usage-path-conflict', `--usage 路径不安全（${safety.reason}）：${opts.usage}`, '计量文件只能新建独立 JSON 路径，或覆盖已核验的引擎计量 JSON 记录');
  }
  const usageCanon = safety.canon;
  const usageKey = pathKey(usageCanon);
  const conflicts = [];
  const add = (label, target, { rejectIfAncestor = false } = {}) => {
    if (!target) return;
    const canon = resolveCanonicalPath(target);
    conflicts.push({ label, key: pathKey(canon), rejectIfAncestor });
  };
  if (a.sub === 'render' || a.sub === 'stills') {
    add('输入作品文件', a.file);
    add(a.sub === 'render' ? '输出视频（--out）' : '输出目录（--out）', a.out, { rejectIfAncestor: true });
    if (a.sub === 'render') {
      const stem = path.basename(a.out, path.extname(a.out));
      add('输出视频暂存文件', path.join(path.dirname(a.out), `.${stem}.partial.mp4`));
    } else if (Array.isArray(a.frameList)) {
      for (const f of a.frameList) {
        const base = `f${String(f).padStart(6, '0')}.png`;
        add(`静帧输出 ${base}`, path.join(a.out, base));
        add(`静帧暂存 .${base}.partial`, path.join(a.out, `.${base}.partial`));
      }
    }
    if (opts['events-out']) add('事件输出（--events-out）', path.resolve(cwd, opts['events-out']));
  } else if (a.sub === 'batch') {
    if (a.manifestFile) add('批量清单文件', a.manifestFile);
    for (const j of a.jobs || []) {
      add(`作业 ${j.id} 输入作品`, j.file);
      add(`作业 ${j.id} 输出`, j.out, { rejectIfAncestor: true });
      if (j.mode === 'stills' && Array.isArray(j.frameList)) {
        for (const f of j.frameList) {
          add(`作业 ${j.id} 静帧 f${String(f).padStart(6, '0')}.png`, path.join(j.out, `f${String(f).padStart(6, '0')}.png`));
        }
      }
    }
  }
  for (const c of conflicts) {
    if (usageKey === c.key || (c.rejectIfAncestor && isAncestorOrSame(usageKey, c.key))) {
      throw usageError('usage-path-conflict', `--usage 路径与${c.label}冲突：${opts.usage}`, '计量文件必须使用独立的 JSON 路径，不得与源码、清单或任何输出路径重叠');
    }
  }
}

/** 校验参数（只读文件系统，不执行作品）；返回解析好的值，有问题抛用法错误 */
export function resolveArgs({ sub, work, extra = [] }, opts, cwd = process.cwd(), env = process.env) {
  if (sub === 'pool-ipc') {
    throw usageError('bad-value', 'pool-ipc 必须作为首个子命令调用，且仅支持 --film-root、--out-root、--encoder', '用法：node engine/offscreen/cli.mjs pool-ipc [--film-root <作品根目录>] [--out-root <输出根目录>] [--encoder <名字>]');
  }
  if (!['render', 'stills', 'probe', 'profile', 'batch', 'daemon'].includes(sub)) throw usageError('bad-subcommand', `未知子命令 ${sub}`, '可用：render、stills、probe、profile、batch、daemon、pool-ipc');
  if (sub === 'daemon') {
    const items = [work, ...extra].filter(Boolean);
    if (items.length) throw usageError('extra-argument', `daemon 不接受多余位置参数：${items.map(x => `「${x}」`).join(' ')}`, '用法：node engine/offscreen/cli.mjs daemon [--socket <路径>] [--work-root <目录>] [--idle-timeout 600] [--max-cached-works 4] [--action start|status|stop]');
    const action = opts.action || 'start';
    if (!['start', 'status', 'stop'].includes(action)) throw usageError('bad-value', `--action 只能是 start、status 或 stop，收到「${action}」`, null);
    const idleTimeout = opts['idle-timeout'] ?? 600;
    if (!(idleTimeout >= 0)) throw usageError('bad-value', `--idle-timeout 要 ≥ 0，收到 ${idleTimeout}`, '0 表示永不超时');
    const maxCachedWorks = opts['max-cached-works'] ?? 4;
    if (!(maxCachedWorks >= 0)) throw usageError('bad-value', `--max-cached-works 要 ≥ 0，收到 ${maxCachedWorks}`, null);
    const socket = opts.socket ? socketArg(opts.socket, cwd) : defaultSocketPath();
    const hasWorkRootFlag = opts['work-root'] !== undefined && opts['work-root'] !== null;
    const workRoot = action === 'start' || hasWorkRootFlag
      ? resolveWorkRoot(opts['work-root'], { env, cwd })
      : null;
    return { sub: 'daemon', action, socket, idleTimeout, maxCachedWorks, workRoot };
  }
  const workRoot = resolveWorkRoot(opts['work-root'], { env, cwd });
  if (sub === 'batch') {
    const items = [work, ...extra].filter(Boolean);
    if (!items.length) throw usageError('missing-work', 'batch 需要 <清单.json> 或至少一个 <作品.mjs>', '例如 offscreen batch jobs.json，或 offscreen batch a.mjs b.mjs --out-dir out/batch --frames 0:48');
    const defaults = {
      size: opts.size, fps: opts.fps, inflight: opts.inflight, query: opts.query,
      frames: opts.frames, encoder: opts.encoder, encodeMode: opts.mode, pixFmt: opts['pix-fmt'], crf: opts.crf, cq: opts.cq, qp: opts.qp, preset: opts.preset,
      noCache: Boolean(opts['no-cache']),
    };
    if (items.length === 1 && items[0].toLowerCase().endsWith('.json')) {
      const mf = path.resolve(cwd, items[0]);
      if (!fs.existsSync(mf)) throw usageError('manifest-not-found', `找不到批量清单：${items[0]}`, null);
      let raw;
      try { raw = JSON.parse(fs.readFileSync(mf, 'utf8')); }
      catch (e) { throw usageError('bad-manifest', `批量清单不是合法 JSON：${e.message}`, null); }
      return { sub: 'batch', manifestFile: mf, workRoot, jobs: parseBatchJobs(raw, { cwd, manifestDir: path.dirname(mf), defaults, workRoot }) };
    }
    if (!opts['out-dir']) throw usageError('missing-out', '多作品直接调用 batch 需要 --out-dir <输出目录>', '或把每项的 out 写进清单 JSON');
    const outDir = path.resolve(cwd, opts['out-dir']);
    const stems = items.map(w => {
      const base = path.basename(w, path.extname(w));
      return base === 'offscreen' ? path.basename(path.dirname(path.resolve(cwd, w))) || base : base;
    });
    const counts = new Map();
    for (const s of stems) counts.set(s, (counts.get(s) || 0) + 1);
    const seq = new Map();
    const specs = items.map((w, idx) => {
      const s = stems[idx];
      const n = (seq.get(s) || 0) + 1;
      seq.set(s, n);
      const name = counts.get(s) > 1 ? `${s}-${n}` : s;
      return { id: name, mode: 'render', work: w, out: path.join(outDir, `${name}.mp4`) };
    });
    return { sub: 'batch', workRoot, jobs: parseBatchJobs(specs, { cwd, defaults, workRoot }) };
  }
  if (extra.length) throw usageError('extra-argument', `多余的参数：${extra.map(x => `「${x}」`).join(' ')}`, `用法：node engine/offscreen/cli.mjs ${sub} <作品.mjs> [选项]`);
  if (!work) throw usageError('missing-work', `${sub} 需要 <作品.mjs>`, '例如 tests/offscreen/fixtures/demo-ink.mjs');
  const [width, height] = parseSize(opts.size);
  if (!(opts.fps >= 1)) throw usageError('bad-value', `--fps 要 ≥ 1，收到 ${opts.fps}`, null);
  if (!(opts.inflight >= 1)) throw usageError('bad-value', `--inflight 要 ≥ 1，收到 ${opts.inflight}`, null);
  const file = resolveWork(work, cwd, { workRoot, env });
  if (sub === 'probe') return { sub, file, workRoot, width, height, fps: opts.fps, inflight: opts.inflight };
  if (sub === 'profile') {
    if (!opts.frames) throw usageError('missing-frames', 'profile 需要 --frames <帧列表或区间>', '例如 --frames 0,48,96（不同镜头各取几帧）');
    return { sub, file, workRoot, frameList: parseFrameList(opts.frames), width, height, fps: opts.fps };
  }
  if (!opts.out) throw usageError('missing-out', `${sub} 需要 --out ${sub === 'render' ? '<文件.mp4>' : '<目录>'}`, null);
  const out = path.resolve(cwd, opts.out);
  if (sub === 'stills') {
    if (!opts.frames) throw usageError('missing-frames', 'stills 需要 --frames <帧列表或区间>', '例如 --frames 0,48,96');
    return { sub, file, workRoot, out, frameList: parseFrameList(opts.frames), width, height, fps: opts.fps, inflight: opts.inflight };
  }
  if (!opts.frames) throw usageError('missing-frames', 'render 需要 --frames a:b（含 a 不含 b 的整数帧号）', '例如 --frames 0:96');
  const [from, to] = parseFrameRange(opts.frames);
  return { sub, file, workRoot, out, from, to, width, height, fps: opts.fps, inflight: opts.inflight };
}

export const command = defineCommand({
  name: 'offscreen',
  summary: '离屏出片：在 Node + Dawn 里渲作品模块，不经过浏览器（视频 render、静帧 stills、探测 probe、GPU 分段计时 profile、单卡并发 batch、常驻守护进程 daemon）',
  usage: [
    `node engine/offscreen/cli.mjs render <作品.mjs> --out <文件.mp4> --frames a:b [--size WxH] [--fps 24] [--inflight 3] [--mode pro|fast] [--encoder ${ENCODER_CHOICES.join('|')}] [--pix-fmt rgba|yuv420p] [--no-cache] [--crf 14] [--preset medium] [--cq 7] [--qp 12] [--query k=v&…] [--usage <文件>] [--daemon off|auto|on|<socket>] [--json]`,
    'node engine/offscreen/cli.mjs stills <作品.mjs> --out <目录> --frames 0,48,96|a:b[:step] [--size WxH] [--fps 24] [--inflight 3] [--query k=v&…] [--usage <文件>] [--daemon off|auto|on|<socket>] [--json]',
    'node engine/offscreen/cli.mjs probe  <作品.mjs> [--size WxH] [--fps 24] [--query k=v&…] [--daemon off|auto|on|<socket>] [--json]',
    `node engine/offscreen/cli.mjs profile <作品.mjs> --frames 0,48,96|a:b[:step] [--size WxH] [--fps 24] [--mode pro|fast] [--encoder ${ENCODER_CHOICES.join('|')}] [--pix-fmt rgba|yuv420p] [--crf 14] [--preset medium] [--cq 7] [--qp 12] [--query k=v&…] [--daemon off|auto|on|<socket>] [--json]`,
    'node engine/offscreen/cli.mjs batch  <清单.json | 作品.mjs…> [--out-dir <目录>] [--concurrency 4] [--max-encoders 4] [--fail-fast] [--no-cache] [--usage <文件>] [--json]',
    'node engine/offscreen/cli.mjs daemon [--socket <路径>] [--work-root <目录>] [--idle-timeout 600] [--max-cached-works 4] [--action start|status|stop] [--json]',
    `node engine/offscreen/cli.mjs pool-ipc [--film-root <作品根目录>] [--out-root <输出根目录>] [--encoder ${ENCODER_CHOICES.join('|')}]`,
  ],
  description: [
    '  offscreen render <作品.mjs>：逐帧流水线渲染并经 FFmpeg 编成有限范围 BT.709 的 H.264',
    '  offscreen stills <作品.mjs>：按帧号列表输出无损 PNG（f000048.png），不依赖 FFmpeg',
    '  offscreen probe  <作品.mjs>：只读校验作品 build(ctx) 契约与 GPU 适配器，不渲帧、不写盘',
    '  offscreen profile <作品.mjs>：GPU 时间戳把每帧切成主场景、墨线各遍、雾、辉光、调色、Kuwahara、纸纹、合成等段，报各段中位数与占比；先把这些帧整遍渲一次预热，这段计时不含读回。接着逐帧串行量出片链：渲染、读回、管道写入加 FFmpeg 收帧、编码器本身（编码参数同 render 的 --mode/--encoder/--pix-fmt），报每帧各段与「读回 + 管道写入加收帧」的占比，要 ≥ 2 帧；不写盘',
    '  offscreen batch  <清单.json | 作品.mjs…>：单进程共用一个 GPUDevice 并发调度多作业（含编码限流与故障隔离）',
    '  offscreen daemon：启动或管理常驻渲染守护进程（本机 IPC：类 Unix 为私有 0700 目录里的 0600 socket，Windows 为命名管道且只有系统默认访问控制；复用 GPUDevice 与作品缓存，客户端用 --daemon 显式接入；改了 engine/ 要重启守护进程）',
    '  offscreen pool-ipc：标准输入输出每行一个 JSON，支持 ping、render_frame、render_shard 和 shutdown。作品根目录默认为仓库 films，外部作品只指定可信目录。分段自动探测 NVENC、AMF、VAAPI、VideoToolbox，缺卡时使用 libx264。',
    '  需要可选依赖 webgpu（仓库里 npm install --include=optional --ignore-scripts；从 npm 装的重装 beiming-engine-server，不要加 --omit=optional）',
  ],
  positionals: [
    { name: 'sub', label: '<render|stills|probe|profile|batch|daemon|pool-ipc>', describe: '子命令', required: true },
    { name: 'work', label: '<作品.mjs | 清单.json>', describe: '作品模块（须位于受控根目录内，默认包根目录）或批量清单', required: false },
    { name: 'extra', label: '[更多作品…]', describe: 'batch 模式下直接列出多个作品模块', required: false, variadic: true },
  ],
  options: {
    'work-root': { type: 'string', arg: '<目录>', describe: '受控作品根目录（默认包根目录；也可设 BEIMING_OFFSCREEN_WORK_ROOT 或 BEIMING_FILMS_ROOT；优先级：--work-root > BEIMING_OFFSCREEN_WORK_ROOT > BEIMING_FILMS_ROOT > 包根目录）' },
    out: { type: 'string', arg: '<路径>', describe: 'render 输出文件（.mp4）或 stills 输出目录' },
    'out-dir': { type: 'string', arg: '<目录>', describe: 'batch 多作品模式下的输出目录' },
    'events-out': { type: 'string', arg: '<目录>', describe: 'probe 时把模块导出的 EV / TIMELINE 写成 events.json 与 timeline.json' },
    frames: { type: 'string', arg: '<帧>', describe: 'render/batch 用 a:b；stills、profile 用 0,48,96 或 a:b[:step]' },
    size: { type: 'string', arg: '<WxH>', default: '1920x1080', describe: '画幅（偶数，默认 1920x1080）' },
    fps: { type: 'integer', default: 24, arg: '<n>', describe: '帧率（默认 24）' },
    inflight: { type: 'integer', default: 3, arg: '<n>', describe: '同时在途的读回帧数（默认 3；不改变成片）' },
    concurrency: { type: 'integer', default: 4, arg: '<n>', describe: 'batch 同时并发的渲染作业数（默认 4，共用一个 GPUDevice）' },
    'max-encoders': { type: 'integer', default: 4, arg: '<n>', describe: 'batch 同时打开的 FFmpeg / NVENC 编码会话上限（默认 4）' },
    'fail-fast': { type: 'boolean', describe: 'batch 遇到首个失败作业后不再启动后续作业' },
    mode: { type: 'string', default: 'pro', choices: MODES, arg: '<档>', describe: '离屏母版编码档（默认 pro）：pro 为 x264 High + rgba 读回，终渲交付、跨机器确定；fast 按平台试编 NVENC、AMF、VAAPI 或 VideoToolbox，不可用或小画幅时退回 pro' },
    encoder: { type: 'string', default: 'auto', choices: ENCODER_CHOICES, arg: '<名字>', describe: '编码器（默认 auto 跟随 --mode，显式硬件编码器缺卡时不回退，由 FFmpeg 报错）' },
    'pix-fmt': { type: 'string', choices: ['rgba', 'yuv420p'], arg: '<格式>', describe: '读回与管道像素格式（不写则跟随 --mode：pro 为 rgba，与合入前相同；fast 为 yuv420p，GPU 侧打包免 CPU swscale）' },
    'no-cache': { type: 'boolean', describe: '禁用作品 stateKey(f) 帧复用缓存（强制逐帧重渲，便于与默认缓存做逐字节对拍；不影响守护进程作品池）' },
    'frame-hashes': { type: 'string', default: 'auto', choices: ['auto', 'on', 'off'], arg: '<模式>', describe: '逐帧 sha256（默认 auto：--json 时 on，人读模式 off；on 总是计算，off 返回 frameHashes=null）' },
    crf: { type: 'integer', default: 14, arg: '<n>', describe: 'x264 crf（默认 14，与页面渲染器相同）' },
    cq: { type: 'integer', default: MASTER_CQ, arg: '<n>', describe: `nvenc 恒定质量 cq（默认 ${MASTER_CQ}，Fast 档；数字小画质高；勿用 6，真实画面外的纯噪声在 cq 6 出过坏流）` },
    qp: { type: 'integer', default: AMF_MASTER_QP, min: 0, max: 51, arg: '<n>', describe: `amf 恒定质量 cqp 量化值（默认 ${AMF_MASTER_QP}，Fast 档，范围 0..51；数字小画质高）` },
    query: { type: 'string', default: '', arg: '<k=v&…>', describe: '交给作品 build 的查询串（同页面的 location.search，不带 ?；出片链的 --query 与预演的 previs=1 原样转来）' },
    preset: { type: 'string', default: 'medium', choices: ['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow', 'slower', 'veryslow'], arg: '<名字>', describe: 'x264 preset（默认 medium）' },
    gop: { type: 'integer', min: 1, arg: '<n>', describe: '关键帧间隔（-g）；只在切片分发（offscreen:farm）统一各片编码时显式给出，缺省用编码器默认' },
    timescale: { type: 'integer', min: 1, arg: '<n>', describe: 'MP4 视频轨时间基刻度（-video_track_timescale）；切片分发统一各片时间基用，缺省用混流器默认' },
    usage: { type: 'string', arg: '<文件>', describe: 'render / stills / batch 的显卡秒计量文件（口径见 engine/render/README.md「显卡秒的口径」，出片编排读它）：先写占位，收到停止写快照（final 为 false），收尾做完写定稿（final 为 true）；接入守护进程时定稿标 unmetered、不带显卡秒' },
    daemon: { type: 'string', arg: '<目标>', describe: '常驻守护进程接入（默认 off；可选 off、auto、on 或 socket 路径；未传时读取 BEIMING_OFFSCREEN_DAEMON）' },
    socket: { type: 'string', arg: '<路径>', describe: 'daemon 监听或连接的本机 IPC 路径（默认 $XDG_RUNTIME_DIR/beiming-offscreen.sock，否则 <临时目录>/beiming-offscreen-<uid>/daemon.sock；父目录须本人所有且 0700）；render/stills/probe/profile 上要与 --daemon on|auto 一起用' },
    'idle-timeout': { type: 'number', default: 600, arg: '<秒>', describe: 'daemon 空闲自动退出时长（秒，默认 600；0 表示不超时）' },
    'max-cached-works': { type: 'integer', default: 4, arg: '<n>', describe: 'daemon LRU 缓存的作品实例上限（默认 4）' },
    action: { type: 'string', default: 'start', choices: ['start', 'status', 'stop'], arg: '<动作>', describe: 'daemon 子命令动作：start（启动前台守护进程）、status（查统计）、stop（优雅停止）' },
  },
  exitCodes: { 0: '成功', 1: '渲染或编码失败', 2: '用法错误', 3: '缺可选依赖或守护进程不可用', 4: '契约或成片帧数不符', 5: '资源忙' },
  examples: [
    'node engine/offscreen/cli.mjs render tests/offscreen/fixtures/demo-ink.mjs --out out/offscreen/ink.mp4 --frames 0:96',
    'node engine/offscreen/cli.mjs stills tests/offscreen/fixtures/demo-ink.mjs --out out/offscreen/stills --frames 0,48,95',
    'node engine/offscreen/cli.mjs probe  tests/offscreen/fixtures/demo-ink.mjs',
    'node engine/offscreen/cli.mjs profile films/chendu/offscreen.mjs --frames 0,48,96 --size 3840x2160',
    'node engine/offscreen/cli.mjs batch  films/chendu/offscreen.mjs tests/offscreen/fixtures/demo-ink.mjs --out-dir out/batch --frames 0:48 --mode fast',
    'node engine/offscreen/cli.mjs daemon --idle-timeout 600 --max-cached-works 4',
  ],
  async run(ctx) {
    const a = resolveArgs(ctx.args, ctx.opts, process.cwd(), ctx.env);
    const t0 = process.hrtime.bigint();

    if (a.sub === 'daemon') {
      if (a.action === 'status') {
        const res = await sendDaemonRequest(a.socket, 'stats', {}, { timeoutMs: 5000 });
        if (!res.ok) return { exitCode: res.exitCode ?? 1, error: res.error, data: res.data ?? null, outputs: [] };
        const d = res.data;
        ctx.out(`离屏守护进程运行中 ${d.socket}  pid=${d.pid}  已运行 ${d.uptimeSeconds}s  缓存 ${d.cachedWorks}/${d.maxCachedWorks}（命中 ${d.cacheHits} / 未中 ${d.cacheMisses}）  已完成 ${d.jobsCompleted} 作业`);
        return { data: d, outputs: [] };
      }
      if (a.action === 'stop') {
        const res = await sendDaemonRequest(a.socket, 'shutdown', {}, { timeoutMs: 5000 });
        if (!res.ok) return { exitCode: res.exitCode ?? 1, error: res.error, data: res.data ?? null, outputs: [] };
        ctx.out(`已请求停止离屏守护进程 ${a.socket}`);
        return { data: res.data, outputs: [] };
      }
      const srv = await createDaemonServer({
        socketPath: a.socket,
        idleTimeoutSec: a.idleTimeout,
        maxCachedWorks: a.maxCachedWorks,
        workRoot: a.workRoot,
        onLog: msg => ctx.log.info(msg),
      });
      const undo = ctx.onCleanup(() => srv.close());
      ctx.log.info(`离屏守护进程已就绪 ${srv.socketPath}（pid=${process.pid}，idle=${a.idleTimeout}s，cache=${a.maxCachedWorks}）`);
      try {
        await srv.closed;
      } finally {
        undo();
      }
      const d = srv.stats();
      ctx.out(`离屏守护进程已退出 ${d.socket}  共完成 ${d.jobsCompleted} 作业`);
      return { data: d, outputs: [] };
    }

    const hashMode = ctx.opts['frame-hashes'];
    const hashFrames = hashMode === 'on' || (hashMode === 'auto' && ctx.json);
    const cwd = process.cwd();
    const isMetered = a.sub === 'render' || a.sub === 'stills' || a.sub === 'batch';
    const usageFile = ctx.opts.usage ? path.resolve(cwd, ctx.opts.usage) : null;
    if (usageFile && !isMetered) throw usageError('bad-value', `--usage 只用于 render、stills 与 batch（收到 ${a.sub}）`, null);
    assertUsagePathSafe(usageFile, a, ctx.opts, cwd);

    if (a.sub === 'batch') {
      return runBatchCli({ ctx, a, hashFrames, usageFile });
    }

    const jobParams = {
      file: a.file,
      width: a.width,
      height: a.height,
      fps: a.fps,
      inflight: a.inflight,
      query: ctx.opts.query,
      hashFrames,
      ...(a.out ? { out: a.out } : {}),
      ...(a.frameList ? { frameList: a.frameList } : {}),
      ...(a.sub === 'render' || a.sub === 'profile' ? {
        mode: ctx.opts.mode, encoder: ctx.opts.encoder,
        pixFmt: ctx.opts['pix-fmt'], crf: ctx.opts.crf, cq: ctx.opts.cq, qp: ctx.opts.qp, preset: ctx.opts.preset,
      } : {}),
      ...(a.sub === 'render' ? {
        from: a.from, to: a.to, gop: ctx.opts.gop, timescale: ctx.opts.timescale, noCache: Boolean(ctx.opts['no-cache']),
      } : {}),
      ...(ctx.opts['events-out'] ? { eventsOut: path.resolve(ctx.opts['events-out']) } : {}),
    };

    const sockOpt = ctx.opts.socket ? socketArg(ctx.opts.socket, cwd) : null;
    const daemonTarget = resolveDaemonTarget(ctx.opts.daemon, { socket: sockOpt, cwd });
    if (sockOpt && daemonTarget.mode === 'off') {
      throw usageError('socket-without-daemon', `--socket ${sockOpt} 只在接入守护进程时有用，当前 --daemon 为 off`, '加 --daemon on（连不上就失败）或 --daemon auto（连不上退回冷启动）');
    }
    // 显卡秒计量文件（--usage，口径见 engine/render/README.md「显卡秒的口径」）：先写一份占位（final 为 false）
    const isRender = a.sub === 'render' || a.sub === 'stills';
    const gpuMeter = createGpuMeter();
    const writeUsage = usage => {
      if (!usageFile) return;
      try { writeUsageFile(usageFile, { schemaVersion: 1, command: `offscreen ${a.sub}`, usage }); } catch { /* 写不了：读的一方拿不到定稿，按不完整处理 */ }
    };
    const emitReceipt = (extra = {}) => {
      if (!isRender) return;
      writeUsageReceipt({ command: `offscreen ${a.sub}`, ...extra });
    };
    writeUsage(gpuMeter.usage());
    emitReceipt({ final: false });
    if (daemonTarget.mode !== 'off') {
      // 守护进程里渲的帧本进程量不到，也确认不了它停没停：定稿标 unmetered、不带显卡秒（出片编排与远程代理据此报不完整）
      const unmetered = () => {
        if (!isRender) return;
        writeUsage({ gpuSeconds: null, renderedFrames: null, final: true, unmetered: 'offscreen-daemon' });
        emitReceipt({ final: true, costGap: 'offscreen-daemon' });
      };
      const withGap = d => (isRender ? { ...(d && typeof d === 'object' ? d : {}), costGap: 'offscreen-daemon' } : d ?? null);
      const onDaemonIpc = m => { if (m?.type === 'stop') process.emit('SIGTERM', 'SIGTERM'); };
      if (process.send) { process.on('message', onDaemonIpc); process.channel?.unref(); }
      const undoDaemonSig = ctx.onCleanup(() => {
        if (!isRender) return;
        ctx.setSignalData({ costGap: 'offscreen-daemon' });
        emitReceipt({ final: true, costGap: 'offscreen-daemon' });
      });
      try {
        const res = await sendDaemonRequest(daemonTarget.socket, a.sub, jobParams);
        undoDaemonSig();
        if (process.send) process.removeListener('message', onDaemonIpc);
        unmetered();
        for (const w of res.warnings || []) ctx.warn(w.code, w.message, w.hint ?? null);
        if (!res.ok) {
          return { exitCode: res.exitCode ?? 1, error: res.error, data: withGap(res.data), outputs: res.outputs ?? [] };
        }
        for (const line of res.humanLines || []) ctx.out(line);
        return { data: withGap(res.data), outputs: res.outputs ?? [] };
      } catch (e) {
        undoDaemonSig();
        if (process.send) process.removeListener('message', onDaemonIpc);
        if (daemonTarget.mode === 'auto' && e?.daemonConnectError) {
          ctx.log.info(`未连上常驻守护进程（${daemonTarget.socket}），自动回退冷启动`);
        } else {
          unmetered();
          throw e;
        }
      }
    }

    return coldRun({ ctx, a, jobParams, t0, gpuMeter, writeUsage, emitReceipt, isRender });
  },
});

async function runBatchCli({ ctx, a, hashFrames, usageFile }) {
  const writeUsage = usage => {
    if (!usageFile) return;
    try { writeUsageFile(usageFile, { schemaVersion: 1, command: 'offscreen batch', usage }); } catch { /* 尽力 */ }
  };
  const emitReceipt = (extra = {}) => writeUsageReceipt({ command: 'offscreen batch', ...extra });
  const meterController = { freeze: () => {}, usage: ({ final = false } = {}) => ({ gpuSeconds: 0, renderedFrames: 0, final }) };
  let stopped = false, batchJob = null;
  const ac = new AbortController();
  writeUsage({ gpuSeconds: 0, renderedFrames: 0, final: false });
  emitReceipt({ final: false });
  const freeze = reason => {
    if (stopped) return;
    stopped = true;
    meterController.freeze();
    writeUsage(meterController.usage({ final: false }));
    ac.abort(reason);
  };
  const onSigint = () => freeze(new CliError('signal.sigint', '收到 SIGINT，已停止并清理', { hint: null }));
  const onSigterm = () => freeze(new CliError('signal.sigterm', '收到 SIGTERM，已停止并清理', { hint: null }));
  process.prependOnceListener('SIGINT', onSigint);
  process.prependOnceListener('SIGTERM', onSigterm);
  const onIpc = m => { if (m?.type === 'stop') process.emit('SIGTERM', 'SIGTERM'); };
  if (process.send) { process.on('message', onIpc); process.channel?.unref(); }
  const settled = () => (batchJob ? batchJob.then(r => ({ ok: Boolean(r?.cleanupOk !== false) }), () => ({ ok: false })) : Promise.resolve({ ok: true }));
  const within = (p, ms) => Promise.race([p, new Promise(r => setTimeout(() => r(null), ms).unref())]);
  const undoFinal = ctx.onCleanup(async () => {
    freeze();
    const res = await within(settled(), 4000);
    if (res?.ok) {
      const u = meterController.usage({ final: true });
      if (!u.unmetered) {
        writeUsage(u);
        const cost = { gpuSeconds: u.gpuSeconds, renderedFrames: u.renderedFrames };
        ctx.setSignalData({ cost });
        emitReceipt({ final: true, cost });
        return;
      }
      writeUsage(u);
      ctx.setSignalData({ costGap: u.unmetered, ...(u.verified && { partialCost: u.verified }) });
      emitReceipt({ final: true, costGap: u.unmetered, ...(u.verified && { partialCost: u.verified }) });
      return;
    }
    const partial = (() => {
      const u = meterController.usage({ final: true });
      return !u.unmetered ? { gpuSeconds: u.gpuSeconds, renderedFrames: u.renderedFrames } : (u.verified ?? null);
    })();
    writeUsage({ gpuSeconds: null, renderedFrames: null, final: true, unmetered: 'cleanup-failed', ...(partial && { verified: partial }) });
    ctx.setSignalData({ costGap: 'cleanup-failed', ...(partial && { partialCost: partial }) });
    emitReceipt({ final: true, costGap: 'cleanup-failed', ...(partial && { partialCost: partial }) });
  });
  try {
    const gpu = await loadGpu();
    batchJob = runBatch(a.jobs, {
      gpu,
      concurrency: ctx.opts.concurrency,
      maxEncoders: ctx.opts['max-encoders'],
      failFast: !!ctx.opts['fail-fast'],
      frameHashes: hashFrames,
      signal: ac.signal,
      meterController,
      onCleanup: fn => ctx.onCleanup(fn),
      onJobDone: r => ctx.log.info(`作业 ${r.id}：${r.ok ? `完成（${r.frames} 帧，${r.seconds}s）` : `失败（${r.error.message}）`}`),
    });
    const res = await batchJob;
    if (!stopped) {
      undoFinal();
      if (res.cost) {
        writeUsage(res.usage);
        emitReceipt({ final: true, cost: res.cost });
      } else {
        const gap = res.costGap || 'cleanup-failed';
        const partial = res.partialCost ?? res.usage?.verified ?? null;
        writeUsage({ gpuSeconds: null, renderedFrames: null, final: true, unmetered: gap, ...(partial && { verified: partial }) });
        emitReceipt({ final: true, costGap: gap, ...(partial && { partialCost: partial }) });
      }
    }
    const software = /swiftshader|llvmpipe|lavapipe|microsoft basic render|\bwarp\b/i.test(`${res.adapter.vendor} ${res.adapter.description}`);
    if (software) ctx.warn('env.software-gpu', `Dawn 落在软件适配器上（${res.adapter.vendor} ${res.adapter.description}），会很慢`, '检查 NVIDIA 驱动与 Vulkan ICD');
    ctx.out(`批量完成 ${res.succeeded}/${res.total} 个作业（共 ${res.totalFrames} 帧，${res.seconds}s，总吞吐 ${res.totalFps} 帧/秒）`);
    if (!res.ok) {
      const firstErr = res.results.find(r => !r.ok)?.error;
      const exitCode = String(firstErr?.code || '').startsWith('contract.') ? 4 : 1;
      return {
        exitCode,
        error: { code: firstErr?.code || 'failure.batch', message: `${res.failed}/${res.total} 个作业失败（首个：${firstErr?.message}）`, hint: '查看 data.results 里每个失败作业的 error' },
        data: res,
        outputs: res.outputs,
      };
    }
    return { data: res, outputs: res.outputs };
  } catch (e) {
    if (stopped) throw e;
    meterController.freeze();
    undoFinal();
    const u = meterController.usage({ final: true });
    const costData = u.unmetered ? { costGap: u.unmetered } : { cost: { gpuSeconds: u.gpuSeconds, renderedFrames: u.renderedFrames } };
    writeUsage(u);
    emitReceipt({ final: true, ...costData });
    if (e instanceof CliError) {
      return { exitCode: e.exitCode, error: e, data: { ...(e.data && typeof e.data === 'object' ? e.data : {}), ...costData }, outputs: [] };
    }
    const err = new CliError('failure.internal', `内部错误：${e?.message ?? e}`, {
      hint: ctx.env?.BEIMING_DEBUG ? null : '设环境变量 BEIMING_DEBUG=1 重跑可看到堆栈；仍出错请把命令与输出一起报告',
    });
    if (ctx.env?.BEIMING_DEBUG && e?.stack) process.stderr.write(`${e.stack}\n`);
    return { exitCode: err.exitCode, error: err, data: costData, outputs: [] };
  } finally {
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
    if (process.send) process.removeListener('message', onIpc);
  }
}

// 冷启动：本进程开 GPU、渲、编码。显卡秒按同一口径计（engine/render/lib/usage.mjs），这一个进程是一路：
//   · 收到停止（SIGINT / SIGTERM，或父进程经 IPC 发 { type: 'stop' }，按 SIGTERM 处理）：同步冻结计量、写快照（final 为 false），
//     渲染循环不再发起新帧；命令行库随后按登记的倒序执行清理（停编码器、释放 GPU），
//   · 最后一个清理确认渲染作业已结束（编码器已退出）、GPU 宿主已释放，才写定稿（final: true）并在信号信封与独立回执带出 cost；
//     确认不了（超时、释放失败）就不写定稿、信号信封与回执标 cleanup-failed。成功与普通失败时同样先释放宿主再写定稿。
async function coldRun({ ctx, a, jobParams, t0, gpuMeter, writeUsage, emitReceipt, isRender }) {
  let stopped = false, host = null, hostClosed = null, job = null, probe = null;
  const ac = new AbortController();
  const freeze = reason => {
    if (stopped) return;
    stopped = true;
    gpuMeter.stop();
    writeUsage(gpuMeter.usage());
    ac.abort(reason);
  };
  const onSigint = () => freeze(new CliError('signal.sigint', '收到 SIGINT，已停止并清理', { hint: null }));
  const onSigterm = () => freeze(new CliError('signal.sigterm', '收到 SIGTERM，已停止并清理', { hint: null }));
  // 先于命令行库的信号处理执行（它随后执行清理并退出）；只听一次，第二次信号照默认动作立即结束
  process.prependOnceListener('SIGINT', onSigint);
  process.prependOnceListener('SIGTERM', onSigterm);
  const onIpc = m => { if (m?.type === 'stop') process.emit('SIGTERM', 'SIGTERM'); };
  if (process.send) { process.on('message', onIpc); process.channel?.unref(); }
  const closeHost = () => (hostClosed ??= (host ? Promise.resolve().then(() => host.dispose()) : Promise.resolve()).then(() => true, () => false));
  const jobSettled = () => (job ? job.then(() => true, () => true) : Promise.resolve(true));   // 作业结束（失败时编码器已确认退出）
  const within = (p, ms) => Promise.race([p, new Promise(r => setTimeout(() => r(null), ms).unref())]);
  // 第一个登记、最后一个执行：出错或被中断时，别的清理都做完了才轮到它
  const undoFinal = ctx.onCleanup(async () => {
    freeze();   // 出错时多半已在失败那一刻冻结；这里只兜底
    await probe?.close();
    const ok = await within(Promise.all([jobSettled(), closeHost()]), 4000);
    if (!isRender) return;
    if (ok?.[0] === true && ok?.[1] === true) {
      const u = gpuMeter.usage({ final: true });
      writeUsage(u);
      const cost = { gpuSeconds: u.gpuSeconds, renderedFrames: u.renderedFrames };
      ctx.setSignalData({ cost });
      emitReceipt({ final: true, cost });
    } else {
      const u = gpuMeter.usage({ final: true });
      const partial = { gpuSeconds: u.gpuSeconds, renderedFrames: u.renderedFrames };
      writeUsage({ gpuSeconds: null, renderedFrames: null, final: true, unmetered: 'cleanup-failed', verified: partial });
      ctx.setSignalData({ costGap: 'cleanup-failed', partialCost: partial });
      emitReceipt({ final: true, costGap: 'cleanup-failed', partialCost: partial });
    }
  });
  try {
    const gpu = await loadGpu();
    probe = a.sub === 'render' ? startEncodeProbe({
      mode: ctx.opts.mode, encoder: ctx.opts.encoder, pixFmt: ctx.opts['pix-fmt'],
      width: a.width, height: a.height, signal: ac.signal,
    }) : null;
    const encodePending = probe?.pending;
    host = await createHost({ gpu, width: a.width, height: a.height, fps: a.fps, query: ctx.opts.query, loadModule: gpu?.loadModule ?? loadWorkModule });
    const info = host.device.adapterInfo ?? {};
    const adapter = { vendor: info.vendor ?? null, architecture: info.architecture ?? null, description: info.description ?? null };
    const software = /swiftshader|llvmpipe|lavapipe|microsoft basic render|\bwarp\b/i.test(`${adapter.vendor} ${adapter.description}`);
    // 被中断时先等渲染作业停下（不再有在途读回）再释放宿主
    const undoHost = ctx.onCleanup(() => within(jobSettled(), 3000).then(closeHost));
    let res;
    try {
      const [work] = a.sub === 'render'
        ? [await (await Promise.all([host.load(a.file), encodePending]))[0]]
        : [await host.load(a.file)];
      if (ac.signal.aborted) throw ac.signal.reason;
      job = executeOffscreenJob({
        method: a.sub,
        params: jobParams,
        host,
        work,
        adapter,
        software,
        t0,
        encodePending,
        onCleanup: fn => ctx.onCleanup(fn),
        onLog: msg => ctx.log.info(msg),
        gpuMeter: isRender ? gpuMeter : null,
        signal: ac.signal,
      });
      res = await job;
    } finally {
      undoHost();
      await closeHost();
    }
    for (const w of res.warnings) ctx.warn(w.code, w.message, w.hint ?? null);
    for (const line of res.humanLines) ctx.out(line);
    // 成功：渲染作业已结束、宿主已释放，写定稿并在信封 data 与独立回执带 cost；收尾中途又收到停止的交给清理写
    let data = res.data;
    if (isRender && !stopped) {
      const hostOk = await closeHost();
      undoFinal();
      if (hostOk) {
        const u = gpuMeter.usage({ final: true });
        writeUsage(u);
        const cost = { gpuSeconds: u.gpuSeconds, renderedFrames: u.renderedFrames };
        data = { ...data, cost };
        emitReceipt({ final: true, cost });
      } else {
        const u = gpuMeter.usage({ final: true });
        const partial = { gpuSeconds: u.gpuSeconds, renderedFrames: u.renderedFrames };
        writeUsage({ gpuSeconds: null, renderedFrames: null, final: true, unmetered: 'cleanup-failed', verified: partial });
        data = { ...data, costGap: 'cleanup-failed', partialCost: partial };
        emitReceipt({ final: true, costGap: 'cleanup-failed', partialCost: partial });
      }
    }
    return { data, outputs: res.outputs };
  } catch (rawErr) {
    const e = toOffscreenCliError(rawErr);
    if (stopped) return;
    if (!isRender) throw e;
    gpuMeter.stop();
    const hostOk = await closeHost();
    if (stopped) return;
    undoFinal();
    let costData;
    if (hostOk) {
      const u = gpuMeter.usage({ final: true });
      writeUsage(u);
      costData = { cost: { gpuSeconds: u.gpuSeconds, renderedFrames: u.renderedFrames } };
    } else {
      const u = gpuMeter.usage({ final: true });
      const partial = { gpuSeconds: u.gpuSeconds, renderedFrames: u.renderedFrames };
      writeUsage({ gpuSeconds: null, renderedFrames: null, final: true, unmetered: 'cleanup-failed', verified: partial });
      costData = { costGap: 'cleanup-failed', partialCost: partial };
    }
    emitReceipt({ final: true, ...costData });
    if (e instanceof CliError) {
      return { exitCode: e.exitCode, error: e, data: { ...(e.data && typeof e.data === 'object' ? e.data : {}), ...costData }, outputs: [] };
    }
    const err = new CliError('failure.internal', `内部错误：${e?.message ?? e}`, {
      hint: ctx.env?.BEIMING_DEBUG ? null : '设环境变量 BEIMING_DEBUG=1 重跑可看到堆栈；仍出错请把命令与输出一起报告',
    });
    if (ctx.env?.BEIMING_DEBUG && e?.stack) process.stderr.write(`${e.stack}\n`);
    return { exitCode: err.exitCode, error: err, data: costData, outputs: [] };
  } finally {
    await probe?.close();
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
    if (process.send) process.removeListener('message', onIpc);
  }
}

if (isMain(import.meta.url)) {
  if (process.argv[2] === 'pool-ipc') {
    const poolArgs = process.argv.slice(3);
    const dd = poolArgs.indexOf('--');
    const beforeDd = dd >= 0 ? poolArgs.slice(0, dd) : poolArgs;
    if (beforeDd.includes('--help') || beforeDd.includes('-h')) {
      runCli(command);
    } else {
      const { runPoolIpc } = await import('./pool-ipc.mjs');
      try { await runPoolIpc(poolArgs); }
      catch (error) {
        process.stderr.write(`${error.message}\n`);
        process.exitCode = error instanceof CliError
          ? error.exitCode
          : (String(error?.code || '').startsWith('ERR_PARSE_ARGS_') ? 2 : 1);
      }
    }
  } else runCli(command);
}
