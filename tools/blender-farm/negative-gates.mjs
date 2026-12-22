// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// 7 类 Fail-Closed 负样本校验门禁（纯 Node，零外部依赖，O_NOFOLLOW 防逃逸，OpenEXR 3.4）。
import fs from 'node:fs';
import path from 'node:path';
import { which } from '../env/lib/proc.mjs';
export const NEGATIVE_GATE_CLASSES = Object.freeze([
  'missing_artifact_or_frame', 'all_tests_skipped_or_zero_samples', 'missing_runtime_or_gpu',
  'stale_residue', 'reference_only_missing_must_pass', 'corrupt_or_illegal_exr', 'mid_run_nonzero_exit',
]);
export const DEFAULT_ALLOWED_GPU_BACKENDS = Object.freeze(new Set(['OPTIX', 'CUDA', 'HIP', 'METAL', 'ONEAPI']));
export const DEFAULT_ALLOWED_MUST_PASS_METRICS = Object.freeze(new Set([
  'wall_clock_sec', 'render_wall_sec', 'tail_latency_sec', 'psnr_db', 'ssim', 'temporal_flicker', 'dis_flicker',
  'hf_spectral_dev_pct', 'frame_count', 'negative_gates_passed', 'license_audit_passed', 'dof_preserved',
  'external_cost_usd',
]));
const EXR_MAGIC = Buffer.from([0x76, 0x2f, 0x31, 0x01]);
const CODECS = {
  0: ['NONE', 1], 1: ['RLE', 1], 2: ['ZIPS', 1], 3: ['ZIP', 16], 4: ['PIZ', 32], 5: ['PXR24', 16],
  6: ['B44', 32], 7: ['B44A', 32], 8: ['DWAA', 32], 9: ['DWAB', 256], 10: ['HTJ2K256', 256], 11: ['HTJ2K32', 32],
};
const BAD_FLAGS = [[0x200, 'tiled'], [0x800, 'deep'], [0x1000, 'multipart']];
const LOSSY = new Set(['PXR24', 'B44', 'B44A', 'DWAA', 'DWAB']);
const FORBIDDEN_GPU = Object.freeze(new Set([
  'CPU', 'SOFTWARE', 'LLVMPIPE', 'NONE', 'NULL', 'N/A', 'UNKNOWN', 'UNDEFINED', 'DISABLED',
]));
const RESIDUE_EXTS = new Set(['.exr', '.mp4', '.tmp', '.ckpt', '.state', '.lock', '.json']);
const META_EXTS = new Set(['.json', '.ckpt', '.state']);
const SYS_LINKS = new Set(['/tmp', '/var', '/etc', '/home', '/var/run']);
const BLENDED = new Set([
  'totalScore', 'total_score', 'combinedScore', 'combined_score',
  'blendedScore', 'blended_score', 'overallScore', 'overall_score',
]);
const OPS = Object.freeze(Object.assign(Object.create(null), {
  '>=': (a, b) => a >= b, '<=': (a, b) => a <= b, '>': (a, b) => a > b, '<': (a, b) => a < b,
}));
const NOFOLLOW = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const asObj = v => (isObj(v) ? v : {});
const isTok = v => typeof v === 'string' && v.length > 0 && !/[/\\\0]/.test(v);
const norm = p => (process.platform === 'win32' ? p.toLowerCase() : p);
const normBackend = b => (typeof b === 'string' ? b.trim().toUpperCase() : '');
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const fail = (gate, reason, details = {}, exitCode = 4) => (
  { ok: false, gate, exitCode, code: `gate.${gate}`, reason, details }
);
const pass = (gate, details = {}) => ({ ok: true, gate, exitCode: 0, code: null, reason: 'OK', details });
const relParts = (base, target) => {
  const rel = path.relative(norm(base), norm(target));
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return path.relative(base, target).split(path.sep).filter(Boolean);
};
/** 路径安全收敛（兼容 `/tmp -> /private/tmp` 软链根，逐段 lstat 禁逃逸）。 */
export function resolveWithinRoot(rootDir, targetPath, { forbidLeafSymlink = true } = {}) {
  const err = (p, reason) => ({ ok: false, path: p, reason });
  if (typeof targetPath !== 'string' || !targetPath || targetPath.includes('\0')) {
    return err(`${targetPath}`, 'bad-path');
  }
  if (!rootDir) {
    const p = path.resolve(targetPath);
    let cur = p;
    try {
      while (cur) {
        const sym = fs.lstatSync(cur).isSymbolicLink();
        if (sym && (cur === p ? forbidLeafSymlink : !SYS_LINKS.has(cur))) return err(cur, 'symlink-detected');
        const parent = path.dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
      return { ok: true, path: p, rootReal: null };
    } catch (e) { return err(cur, e.code === 'ENOENT' ? 'missing-file' : 'lstat-failed'); }
  }
  if (typeof rootDir !== 'string' || rootDir.includes('\0')) return err(targetPath, 'bad-root');
  const rootAbs = path.resolve(rootDir);
  let rootReal;
  try {
    rootReal = fs.realpathSync(rootAbs);
    if (!fs.statSync(rootReal).isDirectory()) return err(rootAbs, 'root-not-dir');
  } catch { return err(rootAbs, 'missing-root'); }
  const targetAbs = path.isAbsolute(targetPath) ? path.resolve(targetPath) : path.resolve(rootReal, targetPath);
  const parts = relParts(rootReal, targetAbs) ?? relParts(rootAbs, targetAbs);
  if (parts === null) return err(targetAbs, 'path-escape');
  let cur = rootReal;
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]);
    let st;
    try { st = fs.lstatSync(cur); } catch (e) {
      if (e.code === 'ENOENT') break;
      return err(cur, 'lstat-failed');
    }
    if (st.isSymbolicLink() && (i < parts.length - 1 || forbidLeafSymlink)) return err(cur, 'symlink-detected');
  }
  const resolved = path.join(rootReal, ...parts);
  if (!forbidLeafSymlink) {
    try {
      if (relParts(rootReal, fs.realpathSync(resolved)) === null) return err(resolved, 'escape');
    } catch { return err(resolved, 'missing-file'); }
  }
  return { ok: true, path: resolved, rootReal };
}
function withOpened(filePath, rootDir, fn, fsImpl = fs) {
  const safe = resolveWithinRoot(rootDir, filePath, { forbidLeafSymlink: true });
  if (!safe.ok) return { ok: false, reason: safe.reason };
  let fd = null;
  try {
    fd = fsImpl.openSync(safe.path, NOFOLLOW);
    const stat = fsImpl.fstatSync(fd);
    return stat.isFile() ? fn(fd, stat) : { ok: false, reason: 'not-regular-file' };
  } catch (e) {
    return { ok: false, reason: e.code === 'ELOOP' ? 'symlink-detected' : e.code === 'ENOENT' ? 'missing' : 'io-err' };
  } finally { if (fd !== null) fsImpl.closeSync(fd); }
}
export function checkMissingArtifactOrFrame(opts) {
  const { rootDir, expectedFrom = 0, expectedTo = 0, frames = [], mp4Path, fsImpl = fs } = asObj(opts);
  const gate = 'missing_artifact_or_frame';
  if (!Number.isSafeInteger(expectedFrom) || !Number.isSafeInteger(expectedTo) || expectedTo <= expectedFrom) {
    return fail(gate, `非法帧区间 [${expectedFrom}, ${expectedTo})`);
  }
  if (!Array.isArray(frames) || !frames.length) return fail(gate, 'frames 必须为非空数组');
  const seen = new Set();
  for (const f of frames) {
    if (!Number.isSafeInteger(f) || f < expectedFrom || f >= expectedTo) return fail(gate, `非法帧 ${f}`);
    if (seen.has(f)) return fail(gate, `重复帧 ${f}`, { frame: f });
    seen.add(f);
  }
  const span = expectedTo - expectedFrom;
  if (!Number.isSafeInteger(span) || seen.size !== span) return fail(gate, '缺帧或帧区间溢出');
  if (typeof mp4Path !== 'string' || !mp4Path) return fail(gate, '缺少最终 MP4 路径');
  const r = withOpened(mp4Path, rootDir, (fd, stat) => (
    stat.size > 0 && fsImpl.readSync(fd, Buffer.allocUnsafe(1), 0, 1, 0) === 1
      ? { ok: true, size: stat.size } : { ok: false, reason: stat.size <= 0 ? 'empty-mp4' : 'unreadable-mp4' }
  ), fsImpl);
  return r.ok ? pass(gate, { frameCount: span, mp4Bytes: r.size }) : fail(gate, r.reason, r);
}
export function checkZeroOrSkippedSamples(opts) {
  const { totalSamples = 0, passed = 0, skipped = 0, failed = 0 } = asObj(opts);
  const gate = 'all_tests_skipped_or_zero_samples';
  if ([totalSamples, passed, skipped, failed].some(n => !Number.isSafeInteger(n) || n < 0)) {
    return fail(gate, '样本计数器非法');
  }
  if (totalSamples <= 0 || passed <= 0 || skipped >= totalSamples || failed !== 0) {
    return fail(gate, '零样本、全跳过或存在失败', { totalSamples, passed, skipped, failed });
  }
  return passed + skipped + failed === totalSamples ? pass(gate, { totalSamples, passed }) : fail(gate, '计数不守恒');
}
export function checkMissingRuntimeOrGpu(opts) {
  const { requiredTools = ['blender', 'ffmpeg'], gpuBackends = [], probeTool = which } = asObj(opts);
  const gate = 'missing_runtime_or_gpu';
  if (!Array.isArray(requiredTools) || !requiredTools.length) return fail(gate, 'requiredTools 非法');
  const okTool = t => {
    try {
      return typeof t === 'string' && Boolean(t.trim()) && Boolean(probeTool(t.trim()));
    } catch {
      return false;
    }
  };
  const missing = requiredTools.filter(t => !okTool(t));
  if (missing.length) return fail(gate, `缺少工具：${missing.join(', ')}`, { missing });
  const { allowedGpuBackends } = asObj(opts);
  const raw = allowedGpuBackends === undefined ? DEFAULT_ALLOWED_GPU_BACKENDS
    : Array.isArray(allowedGpuBackends) || allowedGpuBackends instanceof Set ? allowedGpuBackends : null;
  const list = raw ? Array.from(raw, normBackend) : [];
  if (!list.length || list.some(b => !b || FORBIDDEN_GPU.has(b))) return fail(gate, 'allowedGpuBackends 非法');
  const allow = new Set(list);
  if (!Array.isArray(gpuBackends) || !gpuBackends.length) return fail(gate, 'gpuBackends 非法');
  const valid = Array.from(gpuBackends, normBackend);
  if (valid.some(b => !b || FORBIDDEN_GPU.has(b) || !allow.has(b))) return fail(gate, '无有效 GPU 后端');
  return pass(gate, { gpuBackends: valid });
}
export function checkStaleResidue(opts) {
  const { dir, rootDir, expectedRunId, expectedFingerprint = null, fsImpl = fs } = asObj(opts);
  const gate = 'stale_residue';
  const hasFp = expectedFingerprint !== null && expectedFingerprint !== undefined;
  if (!isTok(expectedRunId) || (hasFp && !isTok(expectedFingerprint))) return fail(gate, 'runId 或指纹非法');
  const safeDir = resolveWithinRoot(rootDir, dir, { forbidLeafSymlink: true });
  if (!safeDir.ok) return fail(gate, `目录不可用：${safeDir.reason}`, { reason: safeDir.reason });
  const [idRe, fpRe] = [esc(expectedRunId), hasFp ? esc(expectedFingerprint) : ''];
  const dataRe = hasFp
    ? new RegExp(`^${idRe}_${fpRe}(?:_(?:f\\d+|final|checkpoint|state))?\\.[a-zA-Z0-9]+$`)
    : new RegExp(`^(?:${idRe}|${idRe}_(?:f\\d+|final|checkpoint|state|manifest|meta|summary))\\.[a-zA-Z0-9]+$`);
  const metaRe = hasFp
    ? new RegExp(`^${idRe}(?:_${fpRe})?(?:_(?:checkpoint|state|manifest|meta|summary))?\\.[a-zA-Z0-9]+$`) : dataRe;
  const bad = [];
  const checkMeta = full => withOpened(full, safeDir.rootReal ?? safeDir.path, fd => {
    try {
      const j = JSON.parse(fsImpl.readFileSync(fd, 'utf8'));
      if (!isObj(j)) return { ok: false, reason: 'invalid-meta-json' };
      if (hasFp && j.fingerprint !== expectedFingerprint) return { ok: false, reason: 'fp-mismatch' };
      return j.runId === expectedRunId ? { ok: true } : { ok: false, reason: 'runid-mismatch' };
    } catch { return { ok: false, reason: 'invalid-meta-json' }; }
  }, fsImpl);
  const walk = cur => {
    for (const ent of fsImpl.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      const ext = path.extname(ent.name).toLowerCase();
      if (ent.isSymbolicLink()) bad.push({ file: ent.name, reason: 'symlink' });
      else if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && RESIDUE_EXTS.has(ext)) {
        const isMeta = META_EXTS.has(ext);
        if (!(isMeta ? metaRe : dataRe).test(ent.name)) bad.push({ file: ent.name, reason: 'name-mismatch' });
        else if (isMeta) {
          const chk = checkMeta(full);
          if (!chk.ok) bad.push({ file: ent.name, reason: chk.reason });
        }
      }
    }
  };
  try {
    walk(safeDir.path);
  } catch (e) {
    return fail(gate, `残留扫描失败：${e.code ?? e.message}`);
  }
  return bad.length ? fail(gate, `检测到 ${bad.length} 个残留`, { bad }) : pass(gate, { expectedRunId });
}
export function checkMustPassPresent(rubric, opts) {
  const { allowedMetrics = DEFAULT_ALLOWED_MUST_PASS_METRICS } = asObj(opts);
  const gate = 'reference_only_missing_must_pass';
  if (typeof allowedMetrics?.has !== 'function') return fail(gate, 'allowedMetrics 非法');
  const hasBlend = o => Object.keys(o).find(k => BLENDED.has(k));
  if (!isObj(rubric) || hasBlend(rubric)) return fail(gate, 'rubric 非法或含混算总分键');
  const raw = rubric.mustPass;
  const rows = Array.isArray(raw)
    ? raw.map(v => [isObj(v) ? v.metric : null, v])
    : isObj(raw) ? Object.entries(raw) : [];
  if (!rows.length) return fail(gate, 'mustPass 必须非空');
  for (const [m, s] of rows) {
    if (typeof m !== 'string' || !allowedMetrics.has(m)) return fail(gate, `指标不在白名单：${m}`);
    if (typeof s === 'boolean') {
      if (!s) return fail(gate, `布尔指标未通过：${m}`);
      continue;
    }
    if (!isObj(s) || hasBlend(s)) return fail(gate, `指标非法或含混算键：${m}`);
    if ('lane' in s && s.lane !== 'must_pass') return fail(gate, `lane 非法：${m}`);
    const [hasP, hasN] = ['passed' in s, 'actual' in s || 'threshold' in s];
    if (!hasP && !hasN) return fail(gate, `缺少判定值：${m}`);
    if (hasP && s.passed !== true) return fail(gate, `布尔判定未通过：${m}`);
    const op = s.op ?? '>=';
    const numOk = typeof s.actual === 'number' && typeof s.threshold === 'number'
      && Number.isFinite(s.actual) && Number.isFinite(s.threshold)
      && typeof op === 'string' && Object.hasOwn(OPS, op);
    if (hasN && (!numOk || !OPS[op](s.actual, s.threshold))) return fail(gate, `指标未达标：${m}`, { op });
  }
  return pass(gate, { count: rows.length });
}
function parseChlist(pl) {
  const [channels, seen] = [[], new Set()];
  for (let c = 0; c < pl.length;) {
    const e = pl.indexOf(0, c);
    if (e < 0) return { ok: false, reason: 'truncated-chlist' };
    if (e === c) break;
    if (e + 17 > pl.length) return { ok: false, reason: 'truncated-channel-entry' };
    const ch = pl.subarray(c, e).toString('utf8');
    if (seen.has(ch)) return { ok: false, reason: `duplicate-channel:${ch}` };
    seen.add(ch);
    channels.push(ch);
    c = e + 17;
  }
  return { ok: true, channels };
}
const hasChannels = (chs, req) => {
  const set = new Set(chs);
  if (req.every(r => set.has(r))) return true;
  const layers = new Set(chs.filter(n => n.lastIndexOf('.') > 0).map(n => n.slice(0, n.lastIndexOf('.'))));
  return [...layers].some(l => req.every(r => set.has(`${l}.${r}`)));
};
export function inspectExrBuffer(buf, { requiredChannels = ['R', 'G', 'B'], forbidLossy = true } = {}) {
  const err = (reason, extra = {}) => ({ ok: false, reason, ...extra });
  const badReq = !Array.isArray(requiredChannels) || !requiredChannels.length
    || requiredChannels.some(c => typeof c !== 'string' || !c);
  if (badReq) return err('invalid-required-channels');
  if (!Buffer.isBuffer(buf) || buf.length < 16 || !buf.subarray(0, 4).equals(EXR_MAGIC)) return err('bad-magic');
  const ver = buf.readUInt32LE(4);
  if ((ver & 0xff) !== 2) return err('unsupported-version');
  const flagErr = BAD_FLAGS.find(([b]) => ver & b);
  if (flagErr || (ver & ~0x4ff)) return err(flagErr ? `unsupported-${flagErr[1]}` : 'unsupported-flags');
  const cstr = p => {
    const e = buf.indexOf(0, p);
    return e < 0 ? null : { s: buf.subarray(p, e).toString('latin1'), n: e + 1 };
  };
  let [pos, dw, codec, lpc, ended, channels] = [8, null, null, 0, false, []];
  const attrs = new Set();
  while (pos < buf.length) {
    const name = cstr(pos);
    if (!name) return err('truncated-attr-name');
    pos = name.n;
    if (!name.s) {
      ended = true;
      break;
    }
    if (attrs.has(name.s)) return err(`duplicate-attr:${name.s}`);
    attrs.add(name.s);
    const type = cstr(pos);
    if (!type || type.n + 4 > buf.length) return err('truncated-attr-header');
    const size = buf.readInt32LE(type.n);
    pos = type.n + 4;
    if (size < 0 || pos + size > buf.length) return err('truncated-attr-payload');
    const pl = buf.subarray(pos, pos + size);
    pos += size;
    if (name.s === 'dataWindow') {
      const box = size === 16 && type.s === 'box2i' ? [0, 4, 8, 12].map(o => pl.readInt32LE(o)) : [1, 1, 0, 0];
      const [x0, y0, x1, y1] = box;
      if (x1 < x0 || y1 < y0) return err('invalid-dataWindow');
      dw = { y0, width: x1 - x0 + 1, height: y1 - y0 + 1 };
    } else if (name.s === 'compression') {
      const entry = type.s === 'compression' && size === 1 ? CODECS[pl[0]] : null;
      if (!entry) return err('invalid-or-unknown-codec');
      [codec, lpc] = entry;
    } else if (name.s === 'channels' && type.s === 'chlist') {
      const parsed = parseChlist(pl);
      if (!parsed.ok) return parsed;
      channels = parsed.channels;
    }
  }
  if (!ended || !dw || !codec) return err('incomplete-header');
  if (forbidLossy !== false && LOSSY.has(codec)) return err(`forbidden-lossy-codec:${codec}`);
  if (!hasChannels(channels, requiredChannels)) return err('missing-channels');
  const chunkCount = Math.ceil(dw.height / lpc);
  const tableEnd = pos + chunkCount * 8;
  if (tableEnd > buf.length) return err('truncated-offset-table');
  for (let i = 0; i < chunkCount; i++) {
    const offBig = buf.readBigUInt64LE(pos + i * 8);
    if (offBig < BigInt(tableEnd) || offBig + 8n > BigInt(buf.length)) return err('offset-oob', { i });
    const off = Number(offBig);
    const [y, packed] = [buf.readInt32LE(off), buf.readInt32LE(off + 4)];
    if (y !== dw.y0 + i * lpc || packed <= 0 || off + 8 + packed > buf.length) return err('bad-chunk', { i });
  }
  return { ok: true, width: dw.width, height: dw.height, codec, chunkCount, channels };
}
export function checkCorruptOrIllegalExr(opts) {
  const { filePath, buffer, rootDir, requiredChannels = ['R', 'G', 'B'], forbidLossy = true } = asObj(opts);
  const gate = 'corrupt_or_illegal_exr';
  const inspect = b => {
    const res = inspectExrBuffer(b, { requiredChannels, forbidLossy });
    return res.ok ? pass(gate, res) : fail(gate, `EXR 校验失败：${res.reason}`, res);
  };
  if (buffer !== undefined && !filePath) return inspect(buffer);
  const r = withOpened(filePath, rootDir, (fd, stat) => {
    if (stat.size < 16 || stat.size > 64 * 1024 * 1024) return { ok: false, reason: 'bad-exr-size' };
    const buf = Buffer.allocUnsafe(stat.size);
    return { ok: true, buf: buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, 0)) };
  });
  return r.ok ? inspect(r.buf) : fail(gate, `EXR 不可读取：${r.reason}`, { reason: r.reason });
}
export function checkMidRunExit(opts) {
  const { exitCode, signal = null, timedOut = false, completed = true, stage = 'render' } = asObj(opts);
  const gate = 'mid_run_nonzero_exit';
  if (timedOut === true) return fail(gate, `${stage} 超时`, { stage }, 124);
  if (signal !== null && signal !== undefined && signal !== '') return fail(gate, `${stage} 信号`, { signal }, 1);
  if (completed !== true) return fail(gate, `${stage} 未完成`, { stage });
  return Number.isInteger(exitCode) && exitCode === 0 ? pass(gate, { stage }) : fail(gate, `${stage} 非0`, {}, 1);
}
export function evaluateNegativeGates(input) {
  const cfg = asObj(input);
  const results = [
    checkMissingArtifactOrFrame(cfg.artifact), checkZeroOrSkippedSamples(cfg.samples),
    checkMissingRuntimeOrGpu(cfg.runtime), checkStaleResidue(cfg.residue),
    checkMustPassPresent(cfg.rubric, cfg.rubricOptions), checkCorruptOrIllegalExr(cfg.exr),
    checkMidRunExit(cfg.process),
  ];
  const first = results.find(r => !r.ok) ?? null;
  const failed = results.filter(r => !r.ok).length;
  return {
    ok: failed === 0 && results.length === 7, exitCode: first ? first.exitCode : 0,
    code: first ? first.code : null, reason: first ? first.reason : 'OK',
    details: { denominator: results.length, passed: results.length - failed, failed, results },
  };
}
