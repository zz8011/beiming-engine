// 北冥引擎 · 分块逐帧渲染（video.mjs 与 shots.mjs 共用）：把帧区间 [a, b) 切成固定的块，几个浏览器从同一个队列取块，
// 每块一个 FFmpeg（截图经管道进去，只做一次色彩换算，编成一段或几段 H.264），块写完先核对帧数再原子改名。
//
// 块的边界只由帧区间与帧率决定（planChunks），与 --workers 无关：同一个区间不管开几路，切出来的块一样，成片逐字节一样；
// 中途停下后（--resume）已写完的块原样复用，补渲剩下的块，结果与一次跑完相同。块的旁注（<块>.mp4.json）记着这次的参数键
// 与页面加载过的每个本地文件的内容哈希：参数键不同、或其中任何一个文件后来变了，这一块就重渲，绝不把新旧画面拼在一起。
//   planChunks(a, b, { chunk, fps })   chunk='auto'：块长 = clamp(ceil(总帧 / 8), 1 秒, 10 秒)，再均分；或给定帧数
//   renderRange(o)                     渲染并返回 { files: { 输出类别: [块文件…] }, hashes, deps, info, contract, warnings, stats }
// 每帧：render(t)（t = 帧号 / fps）→ 截图（png：CDP 无损；jpeg：q95，只用于 --fast 预览）→ sha256 前 16 位记进 hashes →
// 喂给 FFmpeg。一块的帧喂完后，等 FFmpeg 编完、核对帧数、改名放到后台，同一路先去渲下一块（每路最多一块在后台收尾；
// 输入与参数不变，码流逐字节不变）。任何一块出错（render 抛错、页面报错、上下文丢失、FFmpeg 退出，含后台收尾时）立即中止所有块，
// 杀掉 FFmpeg，删掉半成品；每路关浏览器之前先等自己的后台收尾结束。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { openFilm, renderFrame, finalFaultCheck, guardFilmOp, ROOT } from '../page.mjs';
import { RenderError } from './errors.mjs';
import { FFMPEG, probe, streamSignature, must, attachFfmpegStderr } from './ffmpeg.mjs';
import { sha256, sha256File } from './record.mjs';
import { captureGpuFrame, createAdaptiveShutterStats, exposureTimes, rawYuvInputArgs, shotLock } from './yuv.mjs';
import { telemetrySize, telemetryOutputArgs, createVisualCollector } from './visual-telemetry.mjs';
import { beginPageQaFrame, samplePageQaFrame, endPageQaFrame, finishPageQaChunk, mergePageQaChunks } from './page-qa.mjs';
import { meterPatchChecks } from './patch-check.mjs';

export const shouldSpoolChunkInput = (platform = process.platform) => platform === 'win32';
export const CHUNK_CLOSE_GRACE_MS = 5000;

/**
 * 估算 Windows 临时文件缓冲（spoolInput）模式下的峰值并发临时盘占用（字节）。
 * 每路 worker 最多同时有 2 个分块的缓冲文件在盘上：当前正在逐帧写入的块 + 上一块仍在后台 FFmpeg 编码收尾的 tail 块；
 * 并发块总数不超过总分块数 chunks.length。按最大分块帧数取前 concurrentChunks 块求和（保守上界，避免 ENOSPC）。
 */
export function estimateSpoolPeakBytes({ chunks, lanes, intermediate, w, h, bytesPerSpoolFrame = null, spoolInput = shouldSpoolChunkInput() } = {}) {
  if (!spoolInput || !Array.isArray(chunks) || chunks.length === 0) return 0;
  const activeLanes = Math.max(1, Math.min(Number(lanes) || 1, chunks.length));
  const concurrentChunks = Math.min(chunks.length, activeLanes * 2);
  const peakFrames = chunks
    .map(([a, b]) => Math.max(0, b - a))
    .sort((x, y) => y - x)
    .slice(0, concurrentChunks)
    .reduce((sum, n) => sum + n, 0);
  const frameBytes = intermediate === 'yuv420'
    ? (w * h * 3) / 2
    : (Number.isFinite(bytesPerSpoolFrame) && bytesPerSpoolFrame > 0 ? bytesPerSpoolFrame : 0);
  return Math.ceil(peakFrames * frameBytes);
}

function raceTimeout(promise, ms, fallback = undefined) {
  let timer;
  const timeout = new Promise(r => { timer = setTimeout(() => r(fallback), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export function waitProcessExit(child, { closeGraceMs = CHUNK_CLOSE_GRACE_MS } = {}) {
  return new Promise(resolve => {
    let settled = false, timer = null;
    const done = r => {
      if (settled) return;
      settled = true;
      if (timer) { clearTimeout(timer); timer = null; }
      child.off('close', onClose);
      child.off('exit', onExit);
      resolve(r);
    };
    const onClose = (code, sig) => done({ code, sig });
    const onError = error => done({ error });
    const onExit = (code, sig) => {
      if (settled || timer) return;
      timer = setTimeout(() => {
        for (const s of [child.stdin, child.stdout, child.stderr]) {
          try { s?.destroy(); } catch { /* 通道已关 */ }
        }
        done({ code, sig });
      }, closeGraceMs);
    };
    child.once('close', onClose);
    child.once('exit', onExit);
    child.on('error', onError);
  });
}

const buildChunkInputArgs = ({ intermediate, w, h, fps, src }) => (intermediate === 'yuv420'
  ? ['-y', '-loglevel', 'error', ...rawYuvInputArgs(w, h, fps).slice(0, -1), src]
  : ['-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(fps), ...(intermediate === 'png' ? ['-c:v', 'png'] : ['-c:v', 'mjpeg']), '-i', src]);

async function writeSpoolFrame(ws, buf, getErr, signal) {
  if (getErr?.()) throw getErr();
  if (signal.aborted) throw signal.reason;
  if (ws.destroyed || !ws.writable) throw new Error('分块输入缓冲流已关闭');
  let onError, onAbort, onDrain;
  await new Promise((resolve, reject) => {
    onError = reject;
    onAbort = () => reject(signal.reason);
    ws.once('error', onError);
    signal.addEventListener('abort', onAbort, { once: true });
    if (ws.write(buf)) return resolve();
    onDrain = resolve;
    ws.once('drain', onDrain);
  }).finally(() => {
    if (onDrain) ws.off('drain', onDrain);
    ws.off('error', onError);
    signal.removeEventListener('abort', onAbort);
  });
}

async function closeSpool(ws, getErr, signal) {
  if (getErr()) throw getErr();
  if (signal.aborted) throw signal.reason;
  if (ws.closed) return;
  let onClose, onError, onAbort;
  await new Promise((resolve, reject) => {
    onClose = () => (getErr() ? reject(getErr()) : resolve());
    onError = reject;
    onAbort = () => reject(signal.reason);
    ws.once('close', onClose);
    ws.once('error', onError);
    signal.addEventListener('abort', onAbort, { once: true });
    ws.end();
  }).finally(() => {
    ws.off('close', onClose);
    ws.off('error', onError);
    signal.removeEventListener('abort', onAbort);
  });
}
const pad = n => String(n).padStart(6, '0');
export const chunkName = (kind, a, b) => `${kind}-${pad(a)}-${pad(b)}.mp4`;

/**
 * 整片的块：先按镜头边界切（film.json v2 的 shots），每个镜头再各自 planChunks；evaluation 为 sequential 的镜头（有状态、
 * 只能从头顺序渲）整段一块。只渲 [a, b) 的一部分时，与区间相交的部分照同样的规则切。没有镜头表时就是 planChunks(a, b)。
 * 这样 video.mjs 渲整片与 shots.mjs 逐镜头渲，块的边界完全相同。
 */
export function planFilmChunks(a, b, { shots = [], chunk = 'auto', fps = 24 } = {}) {
  const usable = shots.filter(s => Number.isInteger(s.in) && Number.isInteger(s.out)).sort((x, y) => x.in - y.in);
  if (!usable.length) return planChunks(a, b, { chunk, fps });
  const out = [];
  let cur = a;
  for (const s of usable) {
    if (s.in >= b) break;                                             // 区间之后的镜头：不再看（空隙也不能补到 b 之后）
    if (s.out <= cur) continue;                                       // 区间之前的镜头，或与上一个镜头完全重叠
    const lo = Math.max(cur, s.in), hi = Math.min(b, s.out);         // 与上一个镜头重叠的部分已经切过，不重复
    if (cur < lo) out.push(...planChunks(cur, lo, { chunk, fps }));   // 镜头表没覆盖的空隙
    if (hi > lo) {
      if (s.raw?.evaluation === 'sequential') {
        if (lo !== s.in) throw new RenderError('usage.sequential-partial', `镜头 ${s.id} 是 sequential（有状态），只能从它的第一帧 ${s.in} 开始渲`, { hint: `--frames 的起点改成 ${s.in}，或整镜渲 --shot ${s.id}` });
        out.push([lo, hi]);
      } else out.push(...planChunks(s.in, s.out, { chunk, fps }).map(([x, y]) => [Math.max(x, lo), Math.min(y, hi)]).filter(([x, y]) => y > x));
    }
    cur = Math.max(cur, hi);
  }
  if (cur < b) out.push(...planChunks(cur, b, { chunk, fps }));
  return out;
}

export function planChunks(a, b, { chunk = 'auto', fps = 24 } = {}) {
  const total = b - a;
  if (!(total > 0)) return [];
  const size = chunk === 'auto' ? Math.min(Math.max(Math.ceil(total / 8), Math.round(fps)), Math.round(fps * 10)) : chunk;
  const count = Math.max(1, Math.ceil(total / size));
  const out = [];
  for (let i = 0; i < count; i++) out.push([a + Math.round((i * total) / count), a + Math.round(((i + 1) * total) / count)]);
  return out.filter(([x, y]) => y > x);
}

const describeExit = r => (r.error ? `无法运行：${r.error.message}` : r.sig ? `被信号 ${r.sig} 终止` : `退出码 ${r.code}`);

// 把一帧写进 FFmpeg 的 stdin；管道满了就等 drain，同时盯着 FFmpeg 退出和中止信号，绝不无限等待
async function feed(ff, buf, exited, signal, where, ffStderr) {
  if (signal.aborted) throw signal.reason;
  const gone = async () => {
    const r = await raceTimeout(exited, 5000, { code: '未知' });
    const detail = ffStderr?.reportFailure();
    return new RenderError('failure.ffmpeg-exited', `FFmpeg 在${where}中途退出（${describeExit(r)}）${detail ? `：${detail}` : ''}`, {
      hint: 'FFmpeg 自己的报错见上面；常见原因：磁盘满、编码参数不被这个 FFmpeg 支持',
    });
  };
  if (ff.exitCode !== null || ff.signalCode !== null || ff.stdin.destroyed || !ff.stdin.writable) throw await gone();
  if (ff.stdin.write(buf)) return;
  if (signal.aborted) throw signal.reason;
  let onDrain, onAbort;
  const why = await Promise.race([
    new Promise(r => { onDrain = () => r('drain'); ff.stdin.once('drain', onDrain); }),
    new Promise(r => { onAbort = () => r('abort'); signal.addEventListener('abort', onAbort, { once: true }); }),
    exited.then(() => 'exit'),
  ]);
  ff.stdin.off('drain', onDrain); signal.removeEventListener('abort', onAbort);
  if (why === 'abort') throw signal.reason;
  if (why === 'exit') throw await gone();
}

/**
 * @param {object} o
 * @param {string} o.dir @param {string} o.query @param {number} o.w @param {number} o.h @param {number} o.fps
 * @param {Array<[number,number]>} o.chunks       planChunks 的结果
 * @param {number} o.workers
 * @param {'png'|'jpeg'} o.intermediate
 * @param {Array<{kind: string, vf: string, args: string[]}>} o.outputs   每块的输出（第一个是主输出）
 * @param {string} o.workDir                       块文件目录（调用方负责创建与清理）
 * @param {boolean} [o.reuse]                      已存在、帧数对、参数键相同、依赖文件都没变的块直接复用（--resume）
 * @param {string} [o.key]                         这次的参数键（写进块的旁注；复用时必须相同）
 * @param {object} o.openOptions                   openFilm 的选项
 * @param {object} [o.firstFilm]                   已打开的探测页，给第 0 路复用（省一次冷启动）
 * @param {AbortSignal} o.signal @param {Set} o.live  还没退出的子进程（调用方在 exit 钩子里杀）
 * @param {(e: {done:number, total:number, reused:number}) => void} [o.onProgress]
 * @param {object} [o.gpuMeter]  显卡秒计量器（lib/usage.mjs 的 createGpuMeter）：每一路开始渲一帧 begin、像素读回 end，补丁守卫读记录的那段扣掉；
 *                                任一路单帧超时、渲染失败或外面中止时这里同步 stop（先冻结计量再清理）
 */
export async function renderRange(o) {
  const {
    dir, w, h, fps, chunks, intermediate, outputs, workDir, reuse = false, key = null,
    openOptions, signal: outer, live, onProgress, settle = 'none', frameTimeoutMs, gpuMeter,
    samples = 1, shutter = 0.5, spoolInput = shouldSpoolChunkInput(), closeGraceMs = CHUNK_CLOSE_GRACE_MS,
    serializeOpen = shouldSpoolChunkInput(), openFilmFn = openFilm,
  } = o;
  const ac = new AbortController();
  // 任一路单帧超时、渲染失败或外面中止，都先走这里：同步冻结显卡秒计量（各路正在渲的帧算到此刻，之后读回的帧不再数），再去清理
  const abort = e => { if (!ac.signal.aborted) { gpuMeter?.stop(); ac.abort(e); } };
  const onOuter = () => abort(outer.reason);
  if (outer.aborted) throw outer.reason;
  const signal = ac.signal;
  const total = chunks.reduce((s, [a, b]) => s + (b - a), 0);
  const hashes = new Map();
  const deps = new Map();
  const external = new Set();
  const warnings = [];
  const perFrame = [];
  const shutterStats = samples > 1 ? createAdaptiveShutterStats() : null;
  let done = 0, rendered = 0, reused = 0, info = null, contract = null;
  const files = Object.fromEntries(outputs.map(x => [x.kind, chunks.map(([a, b]) => path.join(workDir, chunkName(x.kind, a, b)))]));
  // 浏览器可乱序完工；画面分析器只按母版帧序推进，静帧和闪帧不会在块边界断开。
  const qa = o.qaSpec, visual = qa && createVisualCollector(qa);
  const graySize = qa && telemetrySize(w, h, total);
  const gray = i => files[outputs[0].kind][i] + '.gray';
  const pageChunks = [], ready = new Set();
  let nextGray = 0, reading = Promise.resolve();
  function readyChunk(i, pageQa) {
    pageChunks[i] = pageQa;
    ready.add(i);
    reading = reading.then(async () => {
      while (ready.delete(nextGray)) {
        const j = nextGray++, [a, b] = chunks[j];
        await visual.readChunk(fs.createReadStream(gray(j), { signal }), b - a);
        if (!o.keepQaParts) fs.unlinkSync(gray(j));
      }
    });
    reading.catch(abort);
    return reading;
  }
  // 依赖文件的内容哈希：这一趟里每个文件只读一次（各路开好页面时先记下，读不到记 null）
  const memo = new Map();
  const hashOf = p => {
    if (!memo.has(p)) { let h = null; try { h = createHash('sha256').update(fs.readFileSync(path.join(ROOT, p))).digest('hex'); } catch { /* 缺失文件按 null 处理 */ } memo.set(p, h); }
    return memo.get(p);
  };
  const changed = d => Object.entries(d).find(([p, v]) => !Array.isArray(v) || hashOf(p) !== v[1])?.[0] ?? null;   // 第一个变了的文件

  // 复用：主输出与所有附加输出都在、帧数对、旁注里的参数键与这次相同，且渲它时加载过的文件一个都没变
  outer.addEventListener('abort', onOuter, { once: true });
  const todo = [];
  try {
    for (let i = 0; i < chunks.length && !signal.aborted; i++) {
      const [a, b] = chunks[i];
      if (reuse) {
        const videoFiles = outputs.map(x => files[x.kind][i]);
        const meta = await readMeta(videoFiles[0], qa && [...videoFiles, gray(i)], signal);
        const ok = meta && meta.a === a && meta.b === b && meta.key === key && Array.isArray(meta.hashes) && meta.deps && typeof meta.deps === 'object'
          && (!qa || (meta.pageQa && meta.hashes.length === b - a && meta.hashes.every(h => /^[0-9a-f]{64}$/.test(h))
            && fs.statSync(gray(i), { throwIfNoEntry: false })?.size === graySize.w * graySize.h * (b - a)))
          && videoFiles.every(file => fs.existsSync(file));
        const stale = ok ? changed(meta.deps) : null;
        if (stale) openOptions?.log?.info?.(`第 ${a}–${b - 1} 帧这一块渲好之后 ${stale} 变了：重渲`);
        if (ok && !stale && (await Promise.all(videoFiles.map(file => probe(file, { signal, live, closeGraceMs }).then(p => p.video?.frames === b - a).catch(() => false)))).every(Boolean)) {
          meta.hashes.forEach((h, k) => hashes.set(a + k, h));
          for (const [p, [s]] of Object.entries(meta.deps)) deps.set(p, s);
          if (qa) await readyChunk(i, meta.pageQa);
          reused++; done += b - a;
          continue;
        }
      }
      todo.push(i);
    }
    onProgress?.({ done, total, reused });
  } catch (e) {
    outer.removeEventListener('abort', onOuter);
    throw e;
  }

  let next = 0;
  const claim = () => (next < todo.length ? todo[next++] : null);
  const t0 = Date.now();

  async function renderChunk(film, i, k, revisit) {
    const [a, b] = chunks[i];
    const partial = outputs.map(x => files[x.kind][i].replace(/\.mp4$/, '.partial.mp4'));
    const spoolFile = spoolInput ? path.join(workDir, `.chunk-${pad(a)}-${pad(b)}-${process.pid}-${k}.in`) : null;
    const args = buildChunkInputArgs({ intermediate, w, h, fps, src: spoolFile ?? '-' });
    // 输出写绝对路径：命令行里看得出它属于哪部作品、哪次运行（P17 的 H7 据此认残留进程）；编码结果与写相对路径相同
    // Windows 上（shouldSpoolChunkInput）：Node 管道句柄默认可继承，后起的浏览器 / FFmpeg 会拷走 stdin 写端；
    // 实测 FFmpeg 8 即使带 -frames:v，libx264 lookahead 及 sch_stop() 仍会等 in#0 stdin EOF 才写 moov 退出，
    // 故落临时文件再以 stdin:'ignore' 编码；-frames:v 仍保留用于强约束块帧数，码流与管道直喂逐字节一致。
    if (outputs.length === 1) args.push('-vf', outputs[0].vf, ...outputs[0].args, '-frames:v', String(b - a), partial[0]);
    else {
      const labels = outputs.map((_, j) => `[o${j}]`);
      args.push('-filter_complex', `[0:v]split=${outputs.length}${outputs.map((_, j) => `[s${j}]`).join('')};` + outputs.map((x, j) => `[s${j}]${x.vf}${labels[j]}`).join(';'));
      outputs.forEach((x, j) => args.push('-map', labels[j], ...x.args, '-frames:v', String(b - a), partial[j]));
    }
    const tempGray = qa && gray(i) + '.partial';
    if (qa) args.push(...telemetryOutputArgs(qa, tempGray));
    let ws = null, wsError = null, ff = null, ffStderr = null, exited = null;
    const stop = () => {
      try { if (ff?.pid) ff.kill('SIGKILL'); } catch { /* 进程已退 */ }
      try { ff?.stdin?.destroy(); } catch { /* 通道已关 */ }
    };
    const spawnFf = () => {
      ff = spawn(FFMPEG(), args, { cwd: workDir, stdio: [spoolInput ? 'ignore' : 'pipe', 'ignore', 'pipe'], windowsHide: true });
      ffStderr = attachFfmpegStderr(ff, { log: openOptions?.log, signal });
      live.add(ff);
      exited = waitProcessExit(ff, { closeGraceMs });
      if (!spoolInput) ff.stdin.on('error', () => {});   // FFmpeg 中途退出时的 EPIPE：由 exited 报告
      signal.addEventListener('abort', stop, { once: true });
    };
    const waitSpawn = async () => {
      let onSpawn;
      try {
        return await Promise.race([new Promise(r => { onSpawn = () => r(null); ff.once('spawn', onSpawn); }), exited]);
      } finally {
        if (onSpawn) ff.off('spawn', onSpawn);
      }
    };
    const blockHashes = [], pageFrames = [], peaks = new Map();
    const useGpuCapture = intermediate === 'yuv420' || samples > 1;
    const cleanup = async () => {
      signal.removeEventListener('abort', stop);
      if (ws && !ws.closed) {
        const wsClosed = new Promise(r => ws.once('close', r));
        try { ws.destroy(); } catch { /* 通道已关 */ }
        await raceTimeout(wsClosed, 2000);
      }
      ws = null;
      if (ff) {
        if (ff.exitCode === null && ff.signalCode === null) stop();
        await raceTimeout(exited, 10000);
        try { ff.stdin?.destroy(); } catch { /* 通道已关 */ }
        try { ff.stderr?.destroy(); } catch { /* 通道已关 */ }
        live.delete(ff);
      }
      for (const p of [...partial, ...(qa ? [tempGray] : []), ...(spoolFile ? [spoolFile] : [])]) { try { fs.rmSync(p, { force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* 尽力清理半成品 */ } }
    };
    const finish = async meta => {
      if (signal.aborted) throw signal.reason;
      if (!ff) {
        spawnFf();
        const early = await waitSpawn();
        if (signal.aborted) throw signal.reason;
        if (early) throw new RenderError('env.ffmpeg-spawn', `FFmpeg 没能启动（${describeExit(early)}）`, { hint: '运行 ffmpeg -version 确认可用；或设 FFMPEG 为完整路径' });
      }
      let onAbort;
      const aborted = new Promise((_, reject) => {
        if (signal.aborted) reject(signal.reason);
        else { onAbort = () => reject(signal.reason); signal.addEventListener('abort', onAbort, { once: true }); }
      });
      aborted.catch(() => {});
      let r;
      try {
        r = await Promise.race([exited, aborted]);
      } finally {
        if (onAbort) signal.removeEventListener('abort', onAbort);
      }
      if (r.code !== 0) {
        const detail = ffStderr?.reportFailure();
        throw new RenderError('failure.ffmpeg', `FFmpeg 编码第 ${a}–${b - 1} 帧时${describeExit(r)}${detail ? `：${detail}` : ''}`, { hint: 'FFmpeg 自己的报错见上面' });
      }
      for (let j = 0; j < outputs.length; j++) {
        const n = (await probe(partial[j], { signal, live, closeGraceMs })).video?.frames;
        if (n !== b - a) throw new RenderError('contract.frame-count', `第 ${a}–${b - 1} 帧这一块编出来是 ${n} 帧，应为 ${b - a} 帧`, { hint: '编码器丢帧或重复帧：带上日志报告' });
      }
      const json = JSON.stringify(meta);
      const digest = qa && o.keepQaParts && await qaPartDigest(json, [...partial, tempGray], signal);
      for (let j = 0; j < outputs.length; j++) fs.renameSync(partial[j], files[outputs[j].kind][i]);
      if (qa) fs.renameSync(tempGray, gray(i));
      const metaFile = files[outputs[0].kind][i] + '.json';
      writeAtomic(metaFile, json);
      if (digest) writeAtomic(metaFile + '.sha256', digest);
      if (qa) await readyChunk(i, meta.pageQa);
    };
    let handedOff = false;
    try {
      if (spoolInput) {
        ws = fs.createWriteStream(spoolFile);
        ws.on('error', e => { wsError ??= e; });
      } else {
        spawnFf();
        const early = await waitSpawn();
        if (signal.aborted) throw signal.reason;
        if (early) throw new RenderError('env.ffmpeg-spawn', `FFmpeg 没能启动（${describeExit(early)}）`, { hint: '运行 ffmpeg -version 确认可用；或设 FFMPEG 为完整路径' });
      }
      for (let f = a; f < b; f++) {
        if (signal.aborted) throw signal.reason;
        const t = f / fps;
        const where = `第 ${k} 路第 ${f} 帧（t=${t.toFixed(4)}s）`;
        const f0 = Date.now();
        let img;
        const recordPage = async (onPng = null) => {
          gpuMeter?.pause(k);   // 页面质检采样不算显卡秒（读回之后才采的那次，这一路已经结算，暂停与继续都不起作用）
          try {
            pageFrames.push(await guardFilmOp(film, () => endPageQaFrame(film, { frame: f, fps, onPng, peaks }), {
              timeoutMs: frameTimeoutMs, signal, where, action: '页面质检采样', code: 'timeout.frame',
            }));
          } finally { gpuMeter?.resume(k); }
        };
        if (qa) {
          await guardFilmOp(film, async () => { await beginPageQaFrame(film); }, {
            timeoutMs: frameTimeoutMs, signal, where, action: '页面质检准备', code: 'timeout.frame',
          });
        }
        gpuMeter?.begin(k);                            // 出帧计时从质检初始化做完开始……
        const onReadback = () => gpuMeter?.end(k);     // ……到像素读回主机内存那一刻止（之后的检查不算）
        if (useGpuCapture) {
          img = await captureGpuFrame(film, t, {
            w, h, format: intermediate, samples, shutter, fps, dur: film.contract?.dur ?? Infinity,
            lock: shotLock({ frame: f, fps, pageFps: film.contract?.pageFps }),
            timeoutMs: frameTimeoutMs, settle, where, signal, afterFirstSample: qa && recordPage, onReadback,
            onShutterStats: shutterStats ? s => shutterStats.record(s) : null,
          });
        } else {
          await renderFrame(film, t, { timeoutMs: frameTimeoutMs, settle, where, signal });
          img = await guardFilmOp(film, () => film.capture(intermediate, undefined, onReadback), {
            timeoutMs: frameTimeoutMs, signal, where, action: '截图', code: 'timeout.frame',
          });
          film.check();
        }
        if (qa && samples === 1) await recordPage(intermediate === 'png' ? img : null);
        const digest = sha256(img), hsh = qa ? digest : digest.slice(0, 16);
        hashes.set(f, hsh); blockHashes.push(hsh);
        if (spoolInput) await writeSpoolFrame(ws, img, () => wsError, signal);
        else await feed(ff, img, exited, signal, where, ffStderr);
        perFrame.push(Date.now() - f0);
        done++; rendered++;
        onProgress?.({ done, total, reused });
      }
      if (spoolInput) {
        await closeSpool(ws, () => wsError, signal);
        ws = null;
      } else {
        ff.stdin.end();
      }
      // 帧都喂完了：等 FFmpeg 编完、核对帧数、改名交给返回的 done，worker 先去渲下一块（输入与参数不变，码流逐字节不变）
      const meta = { a, b, key, hashes: blockHashes, deps: Object.fromEntries([...film.requests].map(([p, s]) => [p, [s, hashOf(p)]])) };
      if (qa) {
        const chunkWhere = `第 ${k} 路第 ${a}–${b - 1} 帧`;
        const guardOp = (fn, action) => guardFilmOp(film, fn, { timeoutMs: frameTimeoutMs, signal, where: chunkWhere, action, code: 'timeout.frame' });
        meta.pageQa = await finishPageQaChunk(film, pageFrames, peaks, revisit, { ...qa.plates, signal, guardOp });
      }
      handedOff = true;
      return { done: finish(meta).finally(cleanup) };
    } catch (e) {
      abort(e);   // 先中止各路、冻结计量，再等 FFmpeg 清理（清理要等它退出，不能让别的路在这段时间里继续计费、多记完成帧）
      throw e;
    } finally {
      if (!handedOff) await cleanup();
    }
  }

  // Windows 上额外 worker 逐个冷启浏览器（第 0 路复用探测页立即开渲，不阻塞渲染），
  // 避免 3+ 个 Chromium 同时向 127.0.0.1 发起 ES 模块/字体/底板连接风暴与 SwiftShader 初始化峰值争用。
  let openGate = Promise.resolve();
  const openSerial = (fn, fatal = true) => {
    if (!serializeOpen) return fn();
    let release;
    const prev = openGate;
    openGate = new Promise(r => { release = r; });
    return prev.then(() => {
      if (signal.aborted) throw signal.reason;
      return fn();
    }).catch(e => {
      if (fatal) abort(e);   // 必须在 release() 唤醒下一路之前先置 signal.aborted，防止排队 worker 多起无用浏览器
      throw e;
    }).finally(() => release());
  };

  async function worker(k) {
    let film = k === 0 && o.firstFilm ? o.firstFilm : null;
    const history = [];
    // QA 回访页开在渲染页所属的同一浏览器里：全新页（全新 JS 上下文）保证 sequential 镜头的
    // 单向状态隔离与取证页的 times/reads 只含回访渲染（v11-contrast 契约），又不冷启浏览器进程——
    // Windows SwiftShader 满载 runner 上，渲完 100% 帧后冷启动浏览器与别路关浏览器竞态曾触发
    // timeout.page（item:2061，run 52367953438）。film 在回访被调用时必然存在（只从 renderChunk 进入）。
    // 带 ?notext=1 的那一页（extra）打不开，是对比度量不到，不是出片失败
    const openProbe = extra => openSerial(() => openFilmFn(dir, { ...openOptions, ...extra, handleSignals: false, signal, browser: film?.browser ?? null }), !extra);
    const replayOptions = { timeoutMs: frameTimeoutMs, settle, signal };
    async function replayFrame(probe, f, take, direct) {
      if (signal.aborted) throw signal.reason;
      const where = `第 ${k} 路重放第 ${f} 帧`;
      const times = exposureTimes(f / fps, samples, shutter, fps, probe.contract.dur);
      // 与母版采集同一种调用：超采样才带选镜依据
      const own = times.length > 1 ? { ...replayOptions, where, lock: shotLock({ frame: f, fps, pageFps: probe.contract?.pageFps }) } : { ...replayOptions, where };
      await guardFilmOp(probe, () => beginPageQaFrame(probe), { timeoutMs: frameTimeoutMs, signal, where, action: '页面质检重放准备', code: 'timeout.frame' });
      await renderFrame(probe, times[0], own);
      await guardFilmOp(probe, () => samplePageQaFrame(probe, f, fps), { timeoutMs: frameTimeoutMs, signal, where, action: '页面质检重放采样', code: 'timeout.frame' });
      if (take) await guardFilmOp(probe, () => take(probe), { timeoutMs: frameTimeoutMs, signal, where, action: '页面质检峰值截图', code: 'timeout.frame' });
      if (!direct) for (const t of times.slice(1)) await renderFrame(probe, t, own);
    }
    // 回访器：原样的一套、带 ?notext=1 的一套（量画进画面里的字用），各开各的页、各记各的进度，用到才开
    function revisiter(extra) {
      let sequentialFilm = null, seekFilm = null, cursor = 0, at = null;
      return {
        async seek(target, take) {
          if (signal.aborted) throw signal.reason;
          seekFilm ??= await openProbe(extra);
          await replayFrame(seekFilm, target, take, true);
        },
        async replay(target, take) {
          // 只追本路领取的分块，跳过缓存和其他路。整条曝光历史只向前走一遍；逐帧独立限时，不对整段历史设固定总上限。
          if (signal.aborted) throw signal.reason;
          sequentialFilm ??= await openProbe(extra);
          while (cursor < history.length) {
            if (signal.aborted) throw signal.reason;
            const [from, to] = history[cursor], f = at ?? from;
            at = f + 1 === to ? null : f + 1;
            if (at === null) cursor++;
            if (f > target) break;
            await replayFrame(sequentialFilm, f, f === target ? take : null, false);
            if (f === target) return;
          }
          throw new Error(`文字对比度目标帧 ${target} 不在本路尚未重放的帧内`);
        },
        close: () => Promise.all([sequentialFilm?.close(), seekFilm?.close()]),
      };
    }
    const plain = revisiter(), bare = revisiter({ query: [openOptions.query, 'notext=1'].filter(Boolean).join('&') });
    let bareError = null;   // 这一套出过一次错就不再试：每一块都等到超时太久
    const noText = (how, f, take) => { if (bareError) throw bareError; return bare[how](f, take).catch(e => { throw bareError = e; }); };
    let tail = null;   // 上一块的收尾：每路最多一块在后台收尾
    try {
      if (signal.aborted) throw signal.reason;
      if (claimPeek() === null && !film) return;   // 没活：不必开浏览器
      film ??= await openSerial(() => (claimPeek() === null ? null : openFilmFn(dir, { ...openOptions, handleSignals: false, signal })));
      if (!film) return;   // 排队等待期间剩余分块已被其他路领完，不再浪费启动浏览器
      // 计量边界：这一路页面上补丁守卫读记录的耗时从显卡秒里扣掉（守卫照常判补丁失败）
      if (gpuMeter) meterPatchChecks(film.page, { pause: () => gpuMeter.pause(k), resume: () => gpuMeter.resume(k) });
      for (const p of film.requests.keys()) hashOf(p);   // 页面刚就绪时的内容：渲染中途有人改文件，旁注也不会记成改后的
      info ??= film.info; contract ??= film.contract;
      for (let i = claim(); i !== null; i = claim()) {
        const [a, b] = chunks[i];
        if (qa) history.push([a, b]);
        const randomAccess = qa && o.shots?.some(s => s.in <= a && b <= s.out && ['absolute', 'baked'].includes(s.raw?.evaluation));
        const how = randomAccess ? 'seek' : 'replay';
        const { done: fin } = await renderChunk(film, i, k, async (f, take, notext) => (notext ? noText(how, f, take) : plain[how](f, take)));
        fin.catch(abort);   // 收尾出错立即中止所有块，不等下一次 await
        const prev = tail;
        tail = fin;
        if (prev) await prev;
      }
      if (tail) await tail;
      await finalFaultCheck(film, { timeoutMs: frameTimeoutMs, signal });
    } catch (e) {
      abort(e);
      throw e;
    } finally {
      if (tail) await tail.catch(() => {});   // 关浏览器、返回之前，后台收尾的 FFmpeg 与半成品都已清理
      await Promise.all([plain.close(), bare.close()]);
      if (film) {
        if (gpuMeter) meterPatchChecks(film.page, null);
        for (const [p, s] of film.requests) deps.set(p, s);
        for (const u of film.external) external.add(u);
        for (const w of film.warnings) warnings.push(w);
        await film.close();
      }
    }
  }
  const claimPeek = () => (next < todo.length ? todo[next] : null);

  try {
    const n = Math.max(1, Math.min(o.workers, todo.length || 1));
    await Promise.allSettled(Array.from({ length: n }, (_, k) => worker(k)));
    await reading;
    if (signal.aborted) throw signal.reason;
  } finally {
    outer.removeEventListener('abort', onOuter);
  }
  perFrame.sort((x, y) => x - y);
  const q = p => (perFrame.length ? perFrame[Math.min(perFrame.length - 1, Math.floor(p * perFrame.length))] : null);
  const fullHashes = Array.from({ length: total }, (_, i) => hashes.get(chunks[0][0] + i));
  return {
    qaRecords: qa && { telemetry: visual.finish(fullHashes), ...mergePageQaChunks(pageChunks, { width: w, height: h, fps, frameCount: total, firstFrame: chunks[0][0] }) },
    files, deps, info, contract, warnings, external: [...external],
    hashes: fullHashes.map(h => h?.slice(0, 16) ?? null),
    hashMap: hashes,
    stats: { renderedFrames: rendered, reusedChunks: reused, chunks: chunks.length,
      seconds: +((Date.now() - t0) / 1000).toFixed(2), perFrameMs: { p50: q(0.5), p95: q(0.95), max: perFrame.at(-1) ?? null },
      ...(shutterStats?.summary() ? { adaptiveShutter: shutterStats.summary() } : {}) },
  };
}

// 独立校验值把旁注原文、按输出顺序排列的视频和灰度文件绑在一起，即使整份旁注被换走也能核对。
async function qaPartDigest(json, parts, signal) {
  const hash = createHash('sha256').update(json);
  for (const file of parts) {
    signal.throwIfAborted();
    hash.update(await sha256File(file));
  }
  signal.throwIfAborted();
  return hash.digest('hex');
}

async function readMeta(file, qaParts, signal) {
  try {
    const metaFile = file + '.json', json = fs.readFileSync(metaFile, 'utf8');
    if (qaParts) {
      const expected = fs.readFileSync(metaFile + '.sha256', 'utf8');
      if (expected !== await qaPartDigest(json, qaParts, signal)) return null;
    }
    return JSON.parse(json);
  } catch { return null; } // 缺失、不可读或损坏的缓存交给渲染；worker 统一处理取消。
}

function writeAtomic(file, text) {
  const tmp = file + '.tmp';
  try {
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 尽力清理临时文件 */ }
    throw e;
  }
}

/**
 * 把几段同参数的 H.264 无损拼接（concat 复制，不重编码），核对帧数后原子改名；metadata 是附加的 -metadata 参数（AIGC 标识）。
 * 拼接前先核对每段的编码、像素格式、画幅、帧率、时间基与色彩标记都和第一段相同（不同就是 contract.concat-mismatch，退出码 4：
 * 拼出来的片子会在段落处花屏或变速）。
 * 拼接结果先写成目标目录里的 .<名>.partial-<pid>.mp4 再改名：--web、镜头缓存的 --out 可以在另一个卷上（另一个盘符、tmpfs），
 * 跨卷改名会 EXDEV。life（lib/command.mjs 的 Lifecycle）在时把半成品登记进收尾，收到信号也不留。
 */
export async function concatChunks(list, out, { expectFrames, signal, live, workDir, metadata = [], life, normalizePts = false, timescale = null, fps = null }) {
  if (normalizePts && !(Number.isInteger(timescale) && timescale > 0 && Number.isInteger(fps) && fps > 0 && timescale % fps === 0)) {
    throw new RenderError('usage.bad-value', '锁定拼接时间轴需要可被帧率整除的正整数时间基', { hint: '例如 12288 / 24 = 512' });
  }
  if (!list.length) throw new RenderError('contract.concat-empty', `没有可拼接的片段：${out}`, { hint: '帧区间是空的：检查 --frames / --shot' });
  const sig = await Promise.all(list.map(f => streamSignature(f, { signal, live })));
  for (let i = 1; i < sig.length; i++) {
    const diff = Object.keys(sig[0]).filter(k => sig[i][k] !== sig[0][k]);
    if (diff.length) {
      throw new RenderError('contract.concat-mismatch', `第 ${i + 1} 段（${path.basename(list[i])}）的 ${diff.map(k => `${k}=${sig[i][k]}`).join('、')} 与第一段（${diff.map(k => sig[0][k]).join('、')}）不同，不能直接拼接`, {
        hint: '片段来自不同参数的渲染：去掉 --resume 重渲，或给镜头缓存加 --force',
      });
    }
  }
  if (normalizePts && sig[0].timeBase !== `1/${timescale}`) {
    throw new RenderError('contract.concat-mismatch', `切片时间基 ${sig[0].timeBase} 与要求的 1/${timescale} 不同`, { hint: '用统一的 MP4 视频轨时间基重编各切片' });
  }
  const listFile = path.join(workDir, `concat-${process.pid}-${path.basename(out)}.txt`);
  fs.writeFileSync(listFile, list.map(f => `file '${path.relative(workDir, f).split(path.sep).join('/').replace(/'/g, "'\\''")}'`).join('\n') + '\n');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const partial = path.join(path.dirname(out), `.${path.basename(out, path.extname(out))}.partial-${process.pid}.mp4`);
  const undo = life?.defer(() => fs.rmSync(partial, { force: true }));
  const [tbN, tbD] = String(sig[0]?.timeBase || '1/12288').split('/').map(Number);
  const [frN, frD] = String(sig[0]?.rate || sig[0]?.rFrameRate || '24/1').split('/').map(Number);
  // 默认按既有流签名推导步长，锁定协议使用调用方约定的整数时间轴。
  const step = normalizePts ? timescale / fps
    : tbN > 0 && tbD > 0 && frN > 0 && frD > 0 ? Math.round((tbD * frD) / (tbN * frN)) : 0;
  const bsf = step > 0 ? ['-bsf:v', `setts=pts=round(PTS/${step})*${step}:dts=round(DTS/${step})*${step}:duration=${step}`] : [];
  const mux = normalizePts ? ['-video_track_timescale', String(timescale)] : [];
  try {
    await must(FFMPEG(), ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', ...bsf, ...mux, ...metadata, partial], '拼接', { cwd: workDir, signal, live });
    const p = await probe(partial, { signal, live });
    if (p.video?.frames !== expectFrames) throw new RenderError('contract.frame-count', `拼接后是 ${p.video?.frames} 帧，应为 ${expectFrames} 帧`, { hint: '块文件不完整或参数不一致：去掉 --resume 重渲' });
    fs.renameSync(partial, out);
    return p;
  } finally {
    fs.rmSync(listFile, { force: true });
    fs.rmSync(partial, { force: true });
    undo?.();
  }
}
