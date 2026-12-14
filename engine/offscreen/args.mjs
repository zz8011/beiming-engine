// 北冥引擎 · 离屏出片 · 参数解析与路径校验（不依赖 cli.mjs 或 batch.mjs）：
//   parseFrameList(spec)       静帧列表（支持 0,48,96 与 a:b[:step] 混写，按出现顺序去重）
//   parseFrameRange(spec)      渲染帧区间 a:b → [from, to]（安全非负整数且止 > 起）
//   parseSize(size)            画幅 WxH → [w, h]（≥ 16 的安全偶整数，yuv420p 的要求）
//   resolveWork(work, cwd)     作品模块的真实路径（解析符号链接，限定在仓库内且必须是文件；只读，不执行作品）
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { usageError } from '../../core/foundation/cli.mjs';

const ROOT = fs.realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'));

/** 解析静帧列表（支持 0,48,96 与 a:b[:step] 混写，按出现顺序去重） */
export function parseFrameList(spec) {
  const raw = String(spec ?? '').trim();
  if (!raw) throw usageError('missing-frames', 'stills 需要 --frames <帧列表或区间>', '例如 --frames 0,48,96 或 --frames 0:24');
  const seen = new Set(), out = [];
  for (const tok of raw.split(',')) {
    const s = tok.trim();
    if (/^\d+$/.test(s)) {
      const f = +s;
      if (!Number.isSafeInteger(f)) throw usageError('bad-value', `--frames 帧号超出安全整数范围：收到「${s}」`, '例如 --frames 0,48,96');
      if (!seen.has(f)) { seen.add(f); out.push(f); }
      continue;
    }
    const rm = /^(\d+):(\d+)(?::(\d+))?$/.exec(s);
    if (rm) {
      const a = +rm[1], b = +rm[2], step = rm[3] ? +rm[3] : 1;
      if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || !Number.isSafeInteger(step)) {
        throw usageError('bad-value', `--frames 区间数值超出安全整数范围：收到「${s}」`, '例如 --frames 0:24 或 0:96:24');
      }
      if (b <= a || step < 1) throw usageError('bad-value', `--frames 区间要满足 止 > 起 且步长 ≥ 1，收到「${s}」`, '例如 --frames 0:24 或 0:96:24');
      for (let f = a; f < b; f += step) if (!seen.has(f)) { seen.add(f); out.push(f); }
      continue;
    }
    throw usageError('bad-value', `--frames 格式不合法：收到「${raw}」`, '例如 --frames 0,48,96 或 --frames 0:24');
  }
  if (!out.length) throw usageError('bad-value', `--frames 为空：收到「${raw}」`, '例如 --frames 0,48,96');
  return out;
}

/** 解析渲染帧区间 a:b → [from, to]（安全非负整数且止 > 起） */
export function parseFrameRange(spec, { label = '--frames', hint = '例如 --frames 0:96' } = {}) {
  const raw = String(spec ?? '').trim();
  if (!raw) throw usageError('missing-frames', `${label} 需要 a:b（含起不含止的整数帧号）`, hint);
  const fm = /^(\d+):(\d+)$/.exec(raw);
  if (!fm) throw usageError('bad-value', `${label} 要写成 a:b，且止必须大于起，收到「${String(spec)}」`, hint);
  const from = +fm[1], to = +fm[2];
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to)) {
    throw usageError('bad-value', `${label} 区间数值超出安全整数范围：收到「${String(spec)}」`, hint);
  }
  if (to <= from) throw usageError('bad-value', `${label} 要写成 a:b，且止必须大于起，收到「${String(spec)}」`, hint);
  return [from, to];
}

/** 作品模块的真实路径（解析符号链接）；空路径 → usage.missing-work，不存在 → usage.work-not-found，不在仓库里 → usage.work-outside-repo，非文件 → usage.bad-value。只读，不执行作品 */
export function resolveWork(work, cwd = process.cwd()) {
  if (typeof work !== 'string' || !work.trim()) {
    throw usageError('missing-work', '缺少作品模块路径', '路径相对当前目录；演示作品是 tests/offscreen/fixtures/demo-ink.mjs');
  }
  let file;
  try { file = fs.realpathSync(path.resolve(cwd, work)); } catch { throw usageError('work-not-found', `找不到作品模块：${work}`, '路径相对当前目录；演示作品是 tests/offscreen/fixtures/demo-ink.mjs'); }
  const rel = path.relative(ROOT, file);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw usageError('work-outside-repo', `作品模块不在仓库里：${file}（解析符号链接之后）`, '离屏出片只执行仓库里的作品；把它放进 films/<名字>/');
  }
  if (!fs.statSync(file).isFile()) {
    throw usageError('bad-value', `作品模块路径不是文件：${work}`, '请指定作品模块文件，例如 tests/offscreen/fixtures/demo-ink.mjs');
  }
  return file;
}

/** --size WxH → [w, h]：都是 ≥ 16 的安全偶整数（yuv420p 的要求），否则 usage.bad-value */
export function parseSize(size) {
  const sm = typeof size === 'string' ? /^(\d+)x(\d+)$/.exec(size) : null;
  const w = sm ? +sm[1] : NaN;
  const h = sm ? +sm[2] : NaN;
  if (!sm || !Number.isSafeInteger(w) || !Number.isSafeInteger(h) || w % 2 || h % 2 || w < 16 || h < 16) {
    throw usageError('bad-value', `--size 要写成 WxH，宽高都是 ≥ 16 的偶数（yuv420p 的要求），收到「${String(size)}」`, '例如 --size 1920x1080');
  }
  return [w, h];
}
