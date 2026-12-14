// 北冥引擎 · 资产桥：按面积加权的平面误差选择半边折叠，在线程中生成并检查独立的 GLB。
//   lodName(to, k)：由原文件名和从 1 起的级别得到简化文件名。
//   lodFaces(lod)、lodNote(lod)：简化前后的网格面数与目标，和没减到目标时的一句说明。
//   buildLod(bytes, ratio)：输入 GLB 字节和目标面数比例，返回 { glb, report }。
//   processOne(bytes, { ratio, quantize, validate })：返回检查过的 { glb, triangles, lod }。
//   runBatch(tasks, { jobs, timeoutMs })：返回 Promise，包含按任务顺序排列的成功值或错误。
//   command：批量读写 GLB 的命令声明，供 runCli 调用。
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { realpathSync } from 'node:fs';
import { mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises';
import { basename, relative, resolve, sep, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { parseGlb, packGlb, checkInput, readAccessor, rebuild, QUANT_EXT, quantizeGlb } from './quantize.mjs';
import { validateGLBBuffer } from './validate.mjs';
import { EXIT, fail, bind, exitWith, log, onCleanup, offCleanup } from '../cli.mjs';
import { defineCommand, runCli, isMain } from '../../../core/foundation/cli.mjs';

export const lodName = (to, k) => to.replace(/\.glb$/i, '.lod' + k + '.glb');
// 简化前后的面数与目标，按网格数据算（同一网格被多个节点引用只算一次，所以和按场景算的 triangles 可以不同）。
export const lodFaces = lod => ({ before: lod.trianglesBefore, target: lod.groups.reduce((sum, g) => sum + g.target, 0), after: lod.trianglesAfter });
// 没减到目标时给人看的一句说明：硬边、接缝和边界上的顶点不参与折叠。
export function lodNote(lod) {
  const { before, target, after } = lodFaces(lod);
  return after > target ? `（网格面数 ${before} 减到 ${after}，目标 ${target}；硬边、接缝和边界上的面减不下去）` : '';
}
const ascending = (a, b) => a - b;
const widths = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const components = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };
const less = (a, b) => a[0] < b[0] || (a[0] === b[0] && (a[1] < b[1] || (a[1] === b[1] && a[2] < b[2])));

function push(heap, entry) {
  let i = heap.length;
  heap.push(entry);
  while (i > 0) {
    const parent = Math.floor((i - 1) / 2);
    if (!less(entry, heap[parent])) break;
    heap[i] = heap[parent];
    i = parent;
  }
  heap[i] = entry;
}

function pop(heap) {
  const top = heap[0], last = heap.pop();
  if (heap.length) {
    let i = 0;
    while (2 * i + 1 < heap.length) {
      let child = 2 * i + 1;
      if (child + 1 < heap.length && less(heap[child + 1], heap[child])) child++;
      if (!less(heap[child], last)) break;
      heap[i] = heap[child];
      i = child;
    }
    heap[i] = last;
  }
  return top;
}

function decimate(P, tris, triPrim, target) {
  const V = P.length / 3, T = triPrim.length;
  const faces = Array.from({ length: V }, () => []), rings = new Array(V);
  const locked = new Uint8Array(V), dead = new Uint8Array(T);
  const firstPrim = new Int32Array(V).fill(-1), counts = [];
  const Q = new Float64Array(10 * V), normals = new Float64Array(4 * T);
  const edges = new Map();
  let remaining = T;

  function normal(a, b, c, out, i) {
    a *= 3; b *= 3; c *= 3;
    const ux = P[b] - P[a], uy = P[b+1] - P[a+1], uz = P[b+2] - P[a+2];
    const vx = P[c] - P[a], vy = P[c+1] - P[a+1], vz = P[c+2] - P[a+2];
    out[i] = uy*vz - uz*vy;
    out[i+1] = uz*vx - ux*vz;
    out[i+2] = ux*vy - uy*vx;
    out[i+3] = Math.hypot(out[i], out[i+1], out[i+2]);
  }
  for (let t = 0; t < T; t++) {
    const i = 3*t, a = tris[i], b = tris[i+1], c = tris[i+2], p = triPrim[t];
    counts[p] = (counts[p] ?? 0) + 1;
    if (a === b || b === c || c === a) locked[a] = locked[b] = locked[c] = 1;
    for (let k = 0; k < 3; k++) {
      const v = tris[i+k], w = tris[i+(k+1)%3];
      if (firstPrim[v] < 0) firstPrim[v] = p;
      if (firstPrim[v] !== p) locked[v] = 1;
      if (faces[v].at(-1) !== t) faces[v].push(t);
      if (v !== w) {
        const key = Math.min(v,w) + ':' + Math.max(v,w);
        edges.set(key, (edges.get(key) ?? 0) + 1);
      }
    }
    const j = t*4;
    normal(a, b, c, normals, j);
    const len = normals[j+3];
    if (!len) continue;
    const x = normals[j]/len, y = normals[j+1]/len, z = normals[j+2]/len;
    const d = -(x*P[3*a] + y*P[3*a+1] + z*P[3*a+2]);
    const plane = [x*x, x*y, x*z, x*d, y*y, y*z, y*d, z*z, z*d, d*d];
    for (let k = 0; k < 10; k++) {
      const q = plane[k] * (len / 2);
      Q[10*a+k] += q; Q[10*b+k] += q; Q[10*c+k] += q;
    }
  }
  for (const [key, count] of edges) if (count !== 2) {
    const [a,b] = key.split(':');
    locked[a] = locked[b] = 1;
  }
  edges.clear();
  const used = Array.from(faces.keys()).filter(i => faces[i].length);
  used.sort((a,b) => P[3*a]-P[3*b] || P[3*a+1]-P[3*b+1] || P[3*a+2]-P[3*b+2] || a-b);
  for (let i = 1; i < used.length; i++) {
    const a = used[i-1], b = used[i];
    if (P[3*a] === P[3*b] && P[3*a+1] === P[3*b+1] && P[3*a+2] === P[3*b+2]) locked[a] = locked[b] = 1;
  }

  function ring(v) {
    if (rings[v]) return rings[v];
    const set = new Set();
    for (const t of faces[v]) for (let k = 0; k < 3; k++) set.add(tris[3*t+k]);
    set.delete(v);
    return rings[v] = [...set].sort(ascending);
  }
  const sum = new Float64Array(10), trialNormal = new Float64Array(4);
  function cost(u, v) {
    for (let k = 0; k < 10; k++) sum[k] = Q[10*u+k] + Q[10*v+k];
    const x = P[3*v], y = P[3*v+1], z = P[3*v+2];
    return sum[0]*x*x + 2*sum[1]*x*y + 2*sum[2]*x*z + 2*sum[3]*x +
      sum[4]*y*y + 2*sum[5]*y*z + 2*sum[6]*y + sum[7]*z*z + 2*sum[8]*z + sum[9];
  }
  function legal(u, v) {
    let common = 0, first = -1, second = -1, firstGroup = -1;
    for (const t of faces[u]) {
      const i = 3*t, a = tris[i], b = tris[i+1], c = tris[i+2];
      if (a === v || b === v || c === v) {
        const p = triPrim[t], third = a !== u && a !== v ? a : b !== u && b !== v ? b : c;
        if (++common > 2 || counts[p] <= (p === firstGroup ? 2 : 1)) return false;
        if (common === 1) { first = third; firstGroup = p; } else second = third;
      } else {
        normal(a === u ? v : a, b === u ? v : b, c === u ? v : c, trialNormal, 0);
        const j = 4*t, dot = normals[j]*trialNormal[0] + normals[j+1]*trialNormal[1] + normals[j+2]*trialNormal[2];
        if (!(dot > 0.2 * normals[j+3] * trialNormal[3])) return false;
      }
    }
    if (common !== 2 || first === second) return false;
    const ru = ring(u), rv = ring(v);
    for (let i = 0, j = 0; i < ru.length && j < rv.length;) {
      if (ru[i] < rv[j]) i++;
      else if (rv[j] < ru[i]) j++;
      else {
        if (ru[i] !== first && ru[i] !== second) return false;
        i++; j++;
      }
    }
    return true;
  }
  const heap = [], stamp = new Uint32Array(V);
  function best(u) {
    let min = Infinity, dest = -1;
    for (const v of ring(u)) {
      const value = cost(u, v);
      if (value < min && legal(u, v)) { min = value; dest = v; }
    }
    return dest < 0 ? null : [min, u, dest, stamp[u]];
  }
  for (let u = 0; u < V; u++) if (faces[u].length && !locked[u]) {
    const entry = best(u);
    if (entry) push(heap, entry);
  }
  while (remaining > target && heap.length) {
    const [value,u,v,version] = pop(heap);
    if (!faces[u].length || stamp[u] !== version) continue;
    const entry = best(u);
    if (!entry || entry[0] !== value || entry[2] !== v) {
      stamp[u]++;
      if (entry) { entry[3] = stamp[u]; push(heap, entry); }
      continue;
    }
    for (let k = 0; k < 10; k++) Q[10*v+k] += Q[10*u+k];
    // 只有原来与 u 相邻的顶点会失去 u 或多出 v，它们之中也包括 v。
    for (const w of ring(u)) rings[w] = null;
    for (const t of faces[u]) {
      const i = 3*t;
      if (tris[i] === v || tris[i+1] === v || tris[i+2] === v) {
        dead[t] = 1; remaining--; counts[triPrim[t]]--;
        for (let k = 0; k < 3; k++) {
          const w = tris[i+k];
          if (w !== u) faces[w].splice(faces[w].indexOf(t), 1);
        }
      } else {
        for (let k = 0; k < 3; k++) if (tris[i+k] === u) tris[i+k] = v;
        normal(tris[i], tris[i+1], tris[i+2], normals, 4*t);
        faces[v].push(t);
      }
    }
    faces[v].sort(ascending);
    faces[u].length = 0;
    rings[u] = null;
    for (const w of [v, ...ring(v)]) if (!locked[w] && faces[w].length) {
      stamp[w]++;
      const next = best(w);
      if (next) push(heap, next);
    }
  }
  const keep = [];
  for (let t = 0; t < T; t++) if (!dead[t]) keep.push(t);
  return { tris, keep };
}

function compactAttribute(json, bin, id, vertices, vertexCount) {
  const a = json.accessors[id], values = readAccessor(json, bin, id);
  if (a.count !== vertexCount) throw new RangeError('属性访问器的顶点数不一致');
  const n = components[a.type], width = n * widths[a.componentType], byteStride = 4*Math.ceil(width/4);
  const count = vertices.length, bytes = Buffer.alloc(count * byteStride), view = json.bufferViews?.[a.bufferView];
  const start = (view?.byteOffset ?? 0) + (a.byteOffset ?? 0);
  const accessor = { componentType: a.componentType, count, type: a.type, ...(a.normalized && { normalized: true }) };
  if (a.min && a.max) {
    accessor.min = Array(n).fill(count ? Infinity : 0);
    accessor.max = Array(n).fill(count ? -Infinity : 0);
  }
  vertices.forEach((v, i) => {
    if (view) {
      const offset = start + v*(view.byteStride ?? width);
      bin.copy(bytes, i*byteStride, offset, offset+width);
    }
    if (accessor.min) for (let k = 0; k < n; k++) {
      accessor.min[k] = Math.min(accessor.min[k], values[v*n+k]);
      accessor.max[k] = Math.max(accessor.max[k], values[v*n+k]);
    }
  });
  return { accessor, bytes, byteStride, target: 34962 };
}

function simplifyGroup(json, bin, group, ratio, fresh) {
  const P = readAccessor(json, bin, group[0].attributes.POSITION), vertexCount = P.length / 3;
  const indexArrays = group.map(p => {
    const a = json.accessors[p.indices];
    if (a?.type !== 'SCALAR' || ![5121,5123,5125].includes(a.componentType) || a.count % 3) throw new RangeError('三角面索引格式不合法');
    const indices = readAccessor(json, bin, p.indices);
    if (indices.some(v => v >= vertexCount)) throw new RangeError('三角面索引越界');
    return indices;
  });
  const before = indexArrays.reduce((sum, a) => sum + a.length/3, 0), target = Math.round(before * ratio);
  const tris = new Uint32Array(3*before), triPrim = new Uint32Array(before);
  let offset = 0;
  indexArrays.forEach((indices, i) => {
    tris.set(indices, offset);
    triPrim.fill(i, offset/3, (offset + indices.length)/3);
    offset += indices.length;
  });
  const { keep } = decimate(P, tris, triPrim, target);
  const byPrim = group.map(() => []), used = new Set();
  for (const t of keep) for (let k = 0; k < 3; k++) {
    const v = tris[3*t+k];
    used.add(v);
    byPrim[triPrim[t]].push(v);
  }
  const vertices = [...used].sort(ascending), remap = new Uint32Array(vertexCount), attributes = new Map();
  vertices.forEach((v,i) => { remap[v] = i; });
  const add = entry => json.accessors.length + fresh.push(entry) - 1;
  group.forEach((p,i) => {
    for (const attrs of [p.attributes, ...(p.targets ?? [])]) for (const [key,id] of Object.entries(attrs)) {
      if (!attributes.has(id)) attributes.set(id, add(compactAttribute(json, bin, id, vertices, vertexCount)));
      attrs[key] = attributes.get(id);
    }
    const { componentType } = json.accessors[p.indices], width = widths[componentType], indices = byPrim[i];
    const bytes = Buffer.alloc(indices.length * width);
    indices.forEach((v,j) => bytes.writeUIntLE(remap[v], j*width, width));
    p.indices = add({ accessor: { componentType, count: indices.length, type: 'SCALAR' }, bytes, target: 34963 });
  });
  return { before, target, after: keep.length };
}

export function buildLod(bytes, ratio) {
  if (!Number.isFinite(ratio) || ratio <= 0 || ratio >= 1) throw new RangeError('简化比例要在 0 和 1 之间（不含两端）：' + ratio);
  const parsed = parseGlb(bytes);
  checkInput(parsed.json);
  const json = structuredClone(parsed.json), groups = new Map(), fresh = [];
  const pairs = attrs => Object.entries(attrs).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0);
  for (const mesh of json.meshes ?? []) for (const p of mesh.primitives) {
    const a = json.accessors?.[p.attributes?.POSITION];
    if ((p.mode ?? 4) !== 4 || p.indices === undefined || a?.componentType !== 5126 || a.type !== 'VEC3') continue;
    const key = JSON.stringify([pairs(p.attributes), (p.targets ?? []).map(pairs)]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
  }
  const report = { ratio, trianglesBefore: 0, trianglesAfter: 0, groups: [] };
  for (const group of groups.values()) {
    const summary = simplifyGroup(json, parsed.bin, group, ratio, fresh);
    report.groups.push(summary);
    report.trianglesBefore += summary.before;
    report.trianglesAfter += summary.after;
  }
  const packed = rebuild(json, parsed.bin, fresh);
  return { glb: packGlb(json, packed.bin), report };
}

export function processOne(bytes, { ratio = null, quantize = false, validate = {} } = {}) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('GLB 要是 Uint8Array');
  let glb, lod = null, locked;
  if (ratio !== null) ({ glb, report: lod } = buildLod(bytes, ratio));
  else glb = Buffer.from(bytes);
  if (quantize) ({ glb, report: { locked } } = quantizeGlb(glb));
  try {
    const expect = quantize ? { ...validate, allowExtensions: [...(validate.allowExtensions ?? []), QUANT_EXT] } : validate;
    return { glb, triangles: validateGLBBuffer(glb, expect).sceneTriangles, lod, ...(quantize && { locked }) };
  } catch (e) { throw new RangeError('产物结构检查不通过：' + e.message, { cause: e }); }
}

if (!isMainThread && workerData?.role === 'beiming-batch') {
  parentPort.on('message', ({ index, task }) => {
    try {
      parentPort.postMessage({ index, ok: true, value: processOne(task.bytes, task) });
    } catch (e) {
      const exitCode = e instanceof RangeError || e instanceof TypeError ? EXIT.CONTRACT : e.exitCode ?? EXIT.FAIL;
      parentPort.postMessage({ index, ok: false, error: { message: e.message, exitCode } });
    }
  });
}

export async function runBatch(tasks, { jobs = 1, timeoutMs = 600000 } = {}) {
  if (!Number.isInteger(jobs) || jobs < 1 || jobs > 16) throw new RangeError('jobs 要是 1～16 的整数：' + jobs);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RangeError('超时毫秒数要是正有限数');
  if (!Array.isArray(tasks)) throw new TypeError('任务要是数组');
  if (!tasks.length) return [];
  const workers = [], results = new Array(tasks.length);
  const terminate = onCleanup(() => Promise.all(workers.map(w => w.terminate())));
  let next = 0, completed = 0, timer;
  try {
    return await new Promise((done, reject) => {
      // 定时器的延时用有符号 32 位毫秒数；更长的整批时限分段计时。
      function arm(ms) {
        const step = Math.min(ms, 0x7fffffff);
        timer = setTimeout(() => {
          if (ms > step) arm(ms-step);
          else reject(fail(EXIT.TIMEOUT, 'timeout', `批处理超过 ${Math.round(timeoutMs/1000)} 秒未完成，已终止`));
        }, step);
      }
      arm(timeoutMs);
      const abnormal = reason => reject(fail(EXIT.FAIL, 'worker', '批处理工作线程异常退出：' + reason));
      function dispatch(w) {
        while (next < tasks.length) {
          const index = next++;
          try { w.postMessage({ index, task: tasks[index] }); return; }
          catch (e) {
            if (e.name !== 'DataCloneError') { abnormal(e.message); return; }
            results[index] = { ok: false, error: { message: '任务数据不能传给工作线程', exitCode: EXIT.CONTRACT } };
            completed++;
          }
        }
        if (completed === tasks.length) done(results);
      }
      for (let i = 0; i < Math.min(jobs, tasks.length); i++) {
        const w = new Worker(new URL(import.meta.url), { workerData: { role: 'beiming-batch' } });
        workers.push(w);
        w.on('error', e => abnormal(e.message));
        w.on('exit', code => { if (code !== 0) abnormal(code); });
        w.on('message', ({ index, ok, value, error }) => {
          if (ok) {
            const b = value.glb;
            results[index] = { ok, value: { ...value, glb: Buffer.from(b.buffer, b.byteOffset, b.byteLength) } };
          } else results[index] = { ok, error };
          completed++;
          dispatch(w);
        });
        dispatch(w);
      }
    });
  } finally {
    clearTimeout(timer);
    try { await terminate(); } finally { offCleanup(terminate); }
  }
}

const root = fileURLToPath(new URL('../../../', import.meta.url));
async function fileId(path) {
  const { dev, ino } = await stat(path, { bigint: true });
  return dev + ':' + ino;
}
async function writeProduct(path, glb) {
  const part = path + '.part';
  let file;
  try { file = await open(part, 'wx'); }
  catch (e) { if (e.code === 'EEXIST') e.message = `临时文件已存在：${part}（可能是上次中断留下的，确认没用后自己删掉再重跑）`; throw e; }
  const clean = onCleanup(() => rm(part, { force: true }));
  try {
    try { await file.writeFile(glb); } finally { await file.close(); }
    await rename(part, path);
  } catch (e) { await clean(); throw e; }
  finally { offCleanup(clean); }
}

export const command = defineCommand({
  name: 'native:batch',
  summary: '批量简化、量化并检查 GLB，按输入顺序汇总结果',
  usage: ["node engine/native/bridge/batch.mjs <in.glb…> --out-dir <目录> [--lods 0.5,0.25] [--quantize] [--jobs <1-16>] [--expect '<JSON>'] [--timeout <秒>] [--json]"],
  positionals: [{ name: 'inputs', label: '<in.glb…>', variadic: true, describe: '一个或多个输入 GLB' }],
  options: {
    'out-dir': { type: 'string', arg: '<目录>', describe: '产物目录' },
    lods: { type: 'list', arg: '<比例,…>', describe: '从大到小的面数比例，逗号分隔' },
    quantize: { type: 'boolean', describe: '量化静态网格的顶点' },
    jobs: { type: 'integer', arg: '<1-16>', min: 1, max: 16, describe: '并行线程数（默认 1）' },
    expect: { type: 'string', arg: '<JSON>', describe: '结构检查期望对象' },
    timeout: { type: 'number', arg: '<秒>', min: 1, default: 600, describe: '整批超时秒数（默认 600）' },
  },
  exitCodes: { 0: '成功', 1: '执行失败', 2: '用法错误', 4: '产物不合格', 124: '超时', 130: '中断' },
  async run(ctx) {
    bind(ctx);
    const { inputs } = ctx.args, opts = ctx.opts, dir = opts['out-dir'];
    if (!inputs.length) throw fail(EXIT.USAGE, 'missing-argument', '要给输入 GLB');
    if (!dir) throw fail(EXIT.USAGE, 'missing-option', '要给 --out-dir');
    const lods = opts.lods.flatMap(list => list.split(',').map(Number));
    if (lods.length > 4 || lods.some((x,i) => !(x > 0 && x < 1 && (!i || x < lods[i-1])))) {
      throw fail(EXIT.USAGE, 'bad-value', '--lods 要是 1～4 个从大到小、都在 0 和 1 之间的比例');
    }
    let validate = {};
    if (opts.expect !== null) {
      try { validate = JSON.parse(opts.expect); } catch { validate = null; }
      if (!validate || typeof validate !== 'object' || Array.isArray(validate)) throw fail(EXIT.USAGE, 'bad-value', '--expect 要是 JSON 对象');
    }
    const tasks = [], rows = [], names = new Set(), inputFiles = new Set();
    for (const input of inputs) {
      if (!/\.glb$/i.test(input)) throw fail(EXIT.USAGE, 'bad-value', '输入文件要以 .glb 结尾：' + input);
      let bytes;
      try { bytes = await readFile(input); inputFiles.add(await fileId(input)); }
      catch { throw fail(EXIT.USAGE, 'no-file', '读不到输入：' + input); }
      const base = basename(input).replace(/\.glb$/i, '.glb');
      for (const [k, ratio] of [null, ...lods].entries()) {
        const output = k ? lodName(base, k) : base;
        if (names.has(output.toLowerCase())) throw fail(EXIT.USAGE, 'duplicate-name', '产物名重复：' + output);
        names.add(output.toLowerCase());
        rows.push({ input, output, ratio });
        tasks.push({ bytes, ratio, quantize: opts.quantize, validate });
      }
    }
    await mkdir(dir, { recursive: true });
    // 按文件系统解析：链接后的 .. 要回到链接目标的上级，和 mkdir 落到同一个目录
    const out = realpathSync.native(dir);
    for (const { output } of rows) {
      let id;
      try { id = await fileId(resolve(out, output)); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      if (inputFiles.has(id)) throw fail(EXIT.USAGE, 'same-file', '产物与输入同路径：' + output);
    }
    const batch = await runBatch(tasks, { jobs: opts.jobs ?? 1, timeoutMs: 1000*opts.timeout });
    const outputs = [], results = [];
    for (const [i, result] of batch.entries()) {
      const row = rows[i], path = resolve(out, row.output);
      let error = result.error;
      if (result.ok) {
        const { glb, triangles, lod, locked } = result.value;
        try {
          await writeProduct(path, glb);
          const sha256 = createHash('sha256').update(glb).digest('hex'), rel = relative(root, path);
          outputs.push({ path: rel.startsWith('..' + sep) || isAbsolute(rel) ? basename(path) : rel.split(sep).join('/'), sha256, kind: 'glb' });
          results.push({ ...row, ok: true, triangles, ...(lod && { faces: lodFaces(lod) }), ...(locked && { locked }), bytes: glb.length, sha256 });
          log(`${row.output}：${triangles} 三角面` + (lod ? lodNote(lod) : ''));
          continue;
        } catch (e) { error = { exitCode: EXIT.FAIL, message: '写入产物失败：' + e.message }; }
      }
      results.push({ ...row, ok: false, exitCode: error.exitCode, error: error.message });
      log(`${row.output}：失败（${error.message}）`);
    }
    const failures = results.filter(r => !r.ok);
    if (!failures.length) return { data: { results }, outputs };
    const first = failures[0], exitCode = first.exitCode;
    return { exitCode, error: fail(exitCode, 'task', `${failures.length} 个任务失败；第一个：${first.output}：${first.error}`), data: { results }, outputs };
  },
});
if (isMainThread && isMain(import.meta.url)) await exitWith(runCli(command));
