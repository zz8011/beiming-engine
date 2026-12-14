// 北冥仓库 · 显卡秒的唯一口径（定义与说明见 engine/render/README.md「显卡秒的口径」）。
//
// 显卡秒 = 每一路每一帧「出帧」的耗时之和：从页面质检的本帧初始化做完、开始渲这一帧起，到这一帧的像素读回主机内存那一刻止，
// 单调时钟计；中途的页面质检采样扣掉。多路并行渲染时各路分别计、直接相加（4 路同时各渲 1 秒记 4 显卡秒）。
// 被中断或失败时，每一路正在渲的那一帧也算到停止那一刻；renderedFrames 只数读回完成的帧。
// 不算：浏览器启动与页面加载、复用的块与缓存命中的帧、读回之后的检查与哈希、送编码器与编码、拼接、混音、封装。
//
// 接口：
//   createGpuMeter()            → 计量器：
//     begin(路)                   这一路开始渲一帧
//     pause(路) / resume(路)      这一路暂停 / 继续计时（中途的页面质检采样、补丁守卫读记录）；可以嵌套，最外层 resume 才继续
//     end(路)                     这一路这一帧的像素读回完成：计入耗时，renderedFrames 加一
//     stop()                      停止：每一路正在渲的帧算到此刻，之后的事件一律不记（渲染器收到停止、任一路单帧超时或渲染失败时同步调）
//     enqueue(路) / readback(路)  流水线读回的一路（离屏渲染器：渲完一帧不等读回就渲下一帧，同一路同时有几帧在途）：
//                                 enqueue 一帧开始渲，readback 一帧像素读回（renderedFrames 加一）。这一路「有帧在途」的时间只算一次，
//                                 在途帧重叠的部分不重复计（同一个设备队列，不是几路并行）；在途帧数回到 0 的空档（等编码器、写盘）不算
//     usage({ final })            → { gpuSeconds, renderedFrames, final }：运行记录 usage 与信封 cost 的形状（秒保留三位小数）；
//                                   没停时正在渲的帧算到此刻。final 只在渲染器收尾写定稿记录时为 true
//   frameClock()                → 单调时钟读数（毫秒）
//   writeUsageFile(file, body)  → 独占临时文件（wx）写完再改名（读的一方只会看到完整的一份）：离屏渲染器的 --usage 计量文件用它
//   USAGE_RECEIPT_ENV           → 远程派发传入的独立定长计量回执路径环境变量（BEIMING_USAGE_RECEIPT）
//   writeUsageReceipt(body)     → 把本轮最终（或未定稿占位）用量 / 缺口 / 分批核实证据写入独立定长回执，不依赖 stdout 尾部缓冲

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const frameClock = () => performance.now();
export const USAGE_RECEIPT_ENV = 'BEIMING_USAGE_RECEIPT';

const DISALLOWED_USAGE_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.rs', '.wgsl', '.wesl', '.glsl',
  '.sh', '.bash', '.zsh', '.ps1', '.bat', '.cmd', '.html', '.htm', '.css', '.md', '.txt',
  '.mp4', '.mov', '.mkv', '.webm', '.avi', '.wav', '.flac', '.mp3', '.aac', '.ogg',
  '.png', '.jpg', '.jpeg', '.webp', '.exr', '.gif', '.svg',
  '.ttf', '.otf', '.woff', '.woff2', '.stl', '.glb', '.gltf', '.blend',
  '.zip', '.tar', '.gz', '.7z', '.lock', '.toml', '.yaml', '.yml',
]);
const EXISTING_USAGE_MAX_BYTES = 2 << 20;

export function resolveCanonicalPath(p, depth = 0) {
  const abs = path.resolve(p);
  if (depth > 32) return abs;
  const parts = [];
  let cur = abs;
  for (;;) {
    try {
      const real = fs.realpathSync(cur);
      return parts.length ? path.join(real, ...parts.reverse()) : real;
    } catch (e) {
      if (e?.code !== 'ENOENT' && e?.code !== 'ENOTDIR') return abs;
      const lst = fs.lstatSync(cur, { throwIfNoEntry: false });
      if (lst?.isSymbolicLink()) {
        const target = path.resolve(path.dirname(cur), fs.readlinkSync(cur));
        return resolveCanonicalPath(parts.length ? path.join(target, ...parts.reverse()) : target, depth + 1);
      }
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      parts.push(path.basename(cur));
      cur = parent;
    }
  }
}

export function isVerifiedUsageRecord(j) {
  if (!j || typeof j !== 'object' || Array.isArray(j)) return false;
  if (j.schemaVersion !== 1 || typeof j.command !== 'string' || !j.command.trim()) return false;
  if (j.usage && typeof j.usage === 'object' && !Array.isArray(j.usage) && typeof j.usage.final === 'boolean') return true;
  if (j.metered === true && typeof j.final === 'boolean') return true;
  return false;
}

// 守卫计量文件目标路径：只允许新建非源码/非媒体路径，或覆盖经校验确认为本引擎计量 JSON 记录的现有常规文件
export function checkUsageTargetSafety(file) {
  const canon = resolveCanonicalPath(file);
  const rawExt = path.extname(file).toLowerCase();
  const canonExt = path.extname(canon).toLowerCase();
  if (DISALLOWED_USAGE_EXTS.has(rawExt) || DISALLOWED_USAGE_EXTS.has(canonExt)) {
    return { ok: false, canon, reason: `禁止向源码或媒体文件扩展名写入计量记录（${canonExt || rawExt}）` };
  }
  const st = fs.statSync(canon, { throwIfNoEntry: false });
  if (st) {
    if (!st.isFile()) return { ok: false, canon, reason: '目标路径已存在且不是常规文件' };
    if (st.size > EXISTING_USAGE_MAX_BYTES) return { ok: false, canon, reason: '目标文件过大，不是已核验的计量记录，拒绝覆盖' };
    let parsed = null;
    try { parsed = JSON.parse(fs.readFileSync(canon, 'utf8')); } catch { /* 下面拒绝 */ }
    if (!isVerifiedUsageRecord(parsed)) {
      return { ok: false, canon, reason: '目标路径已存在且不是已核验的引擎计量 JSON 记录，拒绝覆盖' };
    }
  }
  return { ok: true, canon, reason: null };
}

export function writeUsageFile(file, body) {
  const safety = checkUsageTargetSafety(file);
  if (!safety.ok) throw new Error(`拒绝写入计量文件 ${file}：${safety.reason}`);
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  let tmp = null, fd = null;
  for (let i = 0; i < 16; i++) {
    const cand = `${file}.${process.pid}-${randomBytes(6).toString('hex')}.tmp`;
    try { fd = fs.openSync(cand, 'wx'); tmp = cand; break; } catch (e) { if (e?.code !== 'EEXIST') throw e; }
  }
  if (!tmp) throw new Error(`无法独占创建计量临时文件：${dir}`);
  try {
    fs.writeFileSync(fd, JSON.stringify(body, null, 2) + '\n');
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, file);
  } catch (e) {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* 已关 */ } }
    try { fs.rmSync(tmp, { force: true }); } catch { /* 尽力 */ }
    throw e;
  }
}

export function compactUsageRecords(records, limit = 128) {
  if (!Array.isArray(records) || records.length === 0) return [];
  if (records.length <= limit) return records;
  const head = Math.floor((limit - 1) / 2);
  const tail = limit - 1 - head;
  const mid = records.slice(head, records.length - tail);
  let omittedFinal = 0, omittedGap = 0, omittedMs = 0, omittedFrames = 0;
  for (const r of mid) {
    if (r?.status === 'final') {
      omittedFinal += 1;
      if (Number.isFinite(r.gpuSeconds)) omittedMs += Math.round(r.gpuSeconds * 1000);
      if (Number.isSafeInteger(r.renderedFrames)) omittedFrames += r.renderedFrames;
    } else {
      omittedGap += 1;
    }
  }
  return [
    ...records.slice(0, head),
    { summarized: true, omittedCount: mid.length, omittedFinal, omittedGap, gpuSeconds: +(omittedMs / 1000).toFixed(3), renderedFrames: omittedFrames },
    ...records.slice(records.length - tail),
  ];
}

export function writeUsageReceipt(body, { file = process.env[USAGE_RECEIPT_ENV] } = {}) {
  if (typeof file !== 'string' || !file.trim()) return false;
  const payload = {
    schemaVersion: 1,
    command: String(body?.command || 'render'),
    metered: true,
    final: Boolean(body?.final),
    ...(body?.cost && { cost: body.cost }),
    ...(body?.costGap && { costGap: body.costGap }),
    ...(body?.partialCost && { partialCost: body.partialCost }),
    ...(Array.isArray(body?.usageRecords) && body.usageRecords.length > 0 && { usageRecords: compactUsageRecords(body.usageRecords) }),
  };
  try {
    writeUsageFile(file, payload);
    return true;
  } catch {
    return false;
  }
}

export function createGpuMeter() {
  let ms = 0, frames = 0, stopped = false;
  const open = new Map();   // 路 → { acc, since, depth, inflight }：已累计的毫秒、正在计时的起点（暂停时为 null）、暂停的层数（质检采样里套着补丁检查）、流水线在途帧数
  const elapsed = (o, at) => o.acc + (o.since === null ? 0 : at - o.since);
  return {
    begin(lane) { if (!stopped) open.set(lane, { acc: 0, since: frameClock(), depth: 0, inflight: 1 }); },
    enqueue(lane) {
      if (stopped) return;
      const o = open.get(lane);
      if (o) o.inflight += 1;
      else open.set(lane, { acc: 0, since: frameClock(), depth: 0, inflight: 1 });
    },
    readback(lane) {
      const o = open.get(lane);
      if (stopped || !o) return;
      frames += 1;
      if (--o.inflight > 0) return;
      ms += elapsed(o, frameClock());
      open.delete(lane);
    },
    pause(lane) {
      const o = open.get(lane);
      if (stopped || !o) return;
      if (o.depth++ === 0) { o.acc += frameClock() - o.since; o.since = null; }
    },
    resume(lane) {
      const o = open.get(lane);
      if (stopped || !o || o.depth === 0) return;
      if (--o.depth === 0) o.since = frameClock();
    },
    end(lane) {
      const o = open.get(lane);
      if (stopped || !o) return;
      ms += elapsed(o, frameClock());
      frames += 1;
      open.delete(lane);
    },
    stop() {
      if (stopped) return;
      const at = frameClock();
      for (const o of open.values()) ms += elapsed(o, at);
      open.clear();
      stopped = true;
    },
    usage({ final = false } = {}) {
      const at = frameClock();
      let total = ms;
      for (const o of open.values()) total += elapsed(o, at);
      return { gpuSeconds: +(total / 1000).toFixed(3), renderedFrames: frames, final };
    },
  };
}
