#!/usr/bin/env node
// 北冥仓库 · 多视角投射算法计时与对拍：在固定合成场景上计时放行判定、综合打分、多视角复核，
// 可选地和另一份仓库的同名算法交错计时，并逐元素比对输出（按数值比：不区分正负零，也不区分数组类型）。
//   node tools/eval/bench-kernels.mjs [--size 128] [--reps 5] [--baseline <目录>] [--json]
// 导出：command（命令声明）、diff(a, b)（第一处不同的路径或 null）、digest(value)（规范 JSON 的 sha256）、scenes(size)（合成场景）。
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CliError, defineCommand, isMain, runCli, usageError } from '../../core/foundation/cli.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const FILES = ['engine/look/proj-gate.js', 'engine/look/proj-critic.js', 'engine/look/proj-validate.js'];

// ── 合成场景（与 tests/engine/look-proj-*.test.mjs 里的同名造型函数一致）──
function plane(W, H, { pitch = 0.02, split = Infinity } = {}) {
  const n = W * H, pos = new Float32Array(3 * n), nrm = new Float32Array(3 * n), label = new Uint32Array(n);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    pos[3 * i] = x * pitch; pos[3 * i + 2] = y * pitch; nrm[3 * i + 1] = 1;
    label[i] = x >= split ? 2 : 1;
  }
  return { width: W, height: H, pos, nrm, label };
}
function view(guide, eye, { color, offset = 0 }) {
  const { width: W, height: H, label } = guide, n = W * H;
  const rgba = new Float32Array(4 * n), trust = new Float32Array(n), interior = new Float32Array(n);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    if (!label[i]) continue;
    for (let c = 0; c < 3; c++) rgba[4 * i + c] = color(x, y, c) + offset;
    rgba[4 * i + 3] = 1; trust[i] = 1; interior[i] = 1;
  }
  return { rgba, trust, interior };
}
const E8 = [[0.47, 1.6, 0.47], [1.67, 1.2, 0.47], [-0.73, 1.2, 0.47], [0.47, 1.2, 1.67], [0.47, 1.2, -0.73], [1.32, 1.2, 1.32], [-0.38, 1.2, -0.38], [1.32, 1.2, -0.38]];
const smooth = (x, y, c) => 0.3 + 0.006 * x + 0.004 * y + 0.05 * c;
const cam = e => {
  const d = [0.47 - e[0], -e[1], 0.47 - e[2]], l = Math.sqrt(d[0] ** 2 + d[1] ** 2 + d[2] ** 2);
  return { position: e, dir: d.map(x => x / l), tanHalf: 0.5, height: 256 };
};
const col = (x, y, c) => 0.3 + 0.2 * x + 0.1 * y + 0.1 * c + 0.05 * ((Math.floor(x * 20) + Math.floor(y * 20)) & 1);
function frame(W, H, eye, tanHalf) {
  const n = W * H, aspect = W / H, f = 1 / tanHalf, near = 0.1, far = 100;
  const fr = { width: W, height: H, color: new Float32Array(4 * n), pos: new Float32Array(3 * n), dist: new Float32Array(n),
    nrm: new Float32Array(3 * n), label: new Uint32Array(n), eye: [...eye], viewProj: new Float64Array(16) };
  const M = fr.viewProj, p0 = f / aspect, p2 = (far + near) / (near - far), p3 = 2 * far * near / (near - far);
  M[0] = p0; M[5] = f; M[10] = p2; M[11] = -1; M[12] = -p0 * eye[0]; M[13] = -f * eye[1]; M[14] = p2 * -eye[2] + p3; M[15] = eye[2];
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
    const nx = ((i + 0.5) / W) * 2 - 1, ny = 1 - ((j + 0.5) / H) * 2;
    const x = eye[0] + nx * tanHalf * aspect * eye[2], y = eye[1] + ny * tanHalf * eye[2];
    if (Math.abs(x) > 1 || Math.abs(y) > 1) continue;
    const p = j * W + i, l = x < 0 ? 1 : 2;
    fr.label[p] = l; fr.pos.set([x, y, 0], 3 * p); fr.nrm.set([0, 0, 1], 3 * p);
    fr.dist[p] = Math.hypot(x - eye[0], y - eye[1], eye[2]);
    for (let c = 0; c < 3; c++) fr.color[4 * p + c] = col(x, y, c);
    fr.color[4 * p + 3] = 1;
  }
  return fr;
}

export function scenes(size) {
  const q = Math.round(0.75 * size), k = 48 / size;
  const guide = plane(size, size, { pitch: 0.96 / size, split: q });
  const color = (x, y, c) => smooth(x * k, y * k, c);
  const views = E8.map((eye, v) => view(guide, eye, { color, offset: v === 5 ? 0.3 : 0 }));
  const frames = [
    frame(size, q, [0, 0, 3], 0.4), frame(q, size, [0.3, 0.1, 2.5], 0.45), frame(size, size, [-0.2, 0, 2.8], 0.4),
  ];
  return { guide, views, frames, eyes: E8, cams: E8.map(cam) };
}

// ── 规范 JSON 与比对 ──
const isList = v => Array.isArray(v) || ArrayBuffer.isView(v);
// 规范 JSON：类型化数组当普通数组写，对象键按字典序，其余照 JSON.stringify（NaN 写成 null，值为 undefined 的键不写）。
// 边长 1024 时输出有几千万个数，整份放不进一个字符串：分段喂给哈希，摘要与一次写出整份的相同。
// 摘要只供快速比对：规范 JSON 不区分的差别（NaN 与 null、值为 undefined 的键与没有这个键）它看不出来，是否相同以 diff 为准。
export function digest(value) {
  const hash = createHash('sha256');
  (function put(v) {
    if (ArrayBuffer.isView(v)) {
      hash.update('[');
      for (let i = 0; i < v.length; i += 65536) hash.update((i ? ',' : '') + JSON.stringify(Array.from(v.subarray(i, i + 65536))).slice(1, -1));
      hash.update(']');
    } else if (Array.isArray(v)) {
      hash.update('[');
      for (let i = 0; i < v.length; i++) { if (i) hash.update(','); put(v[i]); }
      hash.update(']');
    } else if (v && typeof v === 'object') {
      hash.update('{');
      Object.keys(v).filter(key => v[key] !== undefined).sort().forEach((key, i) => {
        hash.update((i ? ',' : '') + JSON.stringify(key) + ':');
        put(v[key]);
      });
      hash.update('}');
    } else hash.update(JSON.stringify(v) ?? 'null');
  })(value);
  return hash.digest('hex');
}

export function diff(a, b, path = '') {
  if (isList(a) && isList(b)) {
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const x = a[i], y = b[i];
      if (i < a.length && i < b.length && (x === y || (x !== x && y !== y))) continue; // 相同的数不用拼路径（上亿个元素时省掉字符串）
      const at = `${path}[${i}]`;
      if (i >= a.length || i >= b.length) return at;
      const d = diff(x, y, at);
      if (d !== null) return d;
    }
    return null;
  }
  const objA = a !== null && typeof a === 'object', objB = b !== null && typeof b === 'object';
  if (objA && objB && !isList(a) && !isList(b)) {
    for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
      const at = path ? `${path}.${key}` : key;
      if (!Object.hasOwn(a, key) || !Object.hasOwn(b, key)) return at;
      const d = diff(a[key], b[key], at);
      if (d !== null) return d;
    }
    return null;
  }
  if (objA || objB) return path;
  return Object.is(a, b) || a === b ? null : path;
}

// ── 算法表 ──
async function loadKernels(root, scene) {
  const [gateMod, criticMod, validateMod] = await Promise.all(FILES.map(f => import(pathToFileURL(join(root, f)).href)));
  const { guide, views, frames, eyes, cams } = scene;
  const gate = gateMod.gateProjection(views, eyes, guide); // 打分用的放行结果在计时外先算一次
  const criticInput = { views: gate.weighted, cams, guide, atlas: views[0].rgba, seams: { contrast: 1.2, edges: 50 }, gate };
  return [
    ['gate', () => gateMod.gateProjection(views, eyes, guide)],
    ['critic', () => criticMod.critiqueProjection(criticInput)],
    ['validate', () => validateMod.crossViewAgreement(frames)],
  ];
}

function timed(fn) {
  const t0 = process.hrtime.bigint();
  const out = fn();
  return { out, ms: Number(process.hrtime.bigint() - t0) / 1e6 };
}

export const command = defineCommand({
  name: 'bench-kernels',
  summary: '在固定合成场景上计时放行判定、综合打分、多视角复核，并可逐元素对拍另一份仓库',
  usage: ['node tools/eval/bench-kernels.mjs [--size <整数>] [--reps <整数>] [--baseline <目录>] [--json]'],
  exitCodes: { 0: '成功（给了对拍目录时三个算法的输出都相同）', 2: '用法错误', 4: '有算法的输出与对拍仓库不同' },
  options: {
    size: { type: 'integer', arg: '<整数>', default: 128, min: 16, max: 1024, describe: '贴图边长（16–1024）' },
    reps: { type: 'integer', arg: '<整数>', default: 5, min: 1, max: 50, describe: '计时轮数，取最快一轮（1–50）' },
    baseline: { type: 'string', arg: '<目录>', describe: '另一份仓库的根目录，交错计时并逐元素对拍输出' },
  },
  run: async ctx => {
    const { size, reps } = ctx.opts;
    const baseRoot = ctx.opts.baseline == null ? null : resolve(ctx.opts.baseline);
    if (baseRoot) for (const f of FILES) if (!existsSync(join(baseRoot, f))) throw usageError('bad-value', `对拍目录里缺 ${f}`, '给出另一份仓库的根目录');
    const mine = await loadKernels(ROOT, scenes(size));
    const theirs = baseRoot ? await loadKernels(baseRoot, scenes(size)) : null;
    const kernels = mine.map(([name]) => ({ name, bestMs: Infinity, out: null, baselineBestMs: Infinity, baselineOut: null }));
    for (let r = 0; r < reps; r++) {
      for (let k = 0; k < mine.length; k++) {
        const a = timed(mine[k][1]), row = kernels[k];
        row.bestMs = Math.min(row.bestMs, a.ms); row.out = a.out;
        if (!theirs) continue;
        const b = timed(theirs[k][1]);
        row.baselineBestMs = Math.min(row.baselineBestMs, b.ms); row.baselineOut = b.out;
      }
    }
    const result = kernels.map(({ name, bestMs, out, baselineBestMs, baselineOut }) => {
      const row = { name, bestMs, digest: digest(out) };
      if (!theirs) {
        ctx.log.info(`${name} 最快 ${bestMs.toFixed(3)} ms`);
        return row;
      }
      const where = diff(out, baselineOut);
      Object.assign(row, { baselineBestMs, baselineDigest: digest(baselineOut), identical: where === null });
      ctx.log.info(`${name} 最快 ${bestMs.toFixed(3)} ms（对拍 ${baselineBestMs.toFixed(3)} ms，${where === null ? '相同' : `不同于 ${where}`}）`);
      if (where !== null) row.where = where;
      return row;
    });
    const bad = result.find(row => row.identical === false);
    const data = { size, reps, kernels: result.map(({ where, ...row }) => row) };
    if (bad) {
      throw new CliError('contract.bench-diff', `${bad.name} 的输出与对拍仓库不同，第一处在 ${bad.where}`, { hint: '逐项比对两边该算法的改动', data });
    }
    return { data };
  },
});

if (isMain(import.meta.url)) runCli(command);
