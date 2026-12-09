// 核心帧源对上层的接口（帧源接口契约 3.2 的 caps、open 与会话的 manifest、render、query、close）。宿主是 node 这一侧：
// 同一个 core-render serve 按请求从场景包出层；元数据（相机、实体的包围盒与深度范围、场景查询）在这里
// 直接读场景包算，不问渲染器。镜头条目是 build-script 模式，entry 指向场景包（目录或它的 pack.json，相对片子描述所在的目录）。
// 只进看板、不出成片：env.tier 是 final 时 open 报错。装载之前的判定（宿主、作者模式、锁、卡、资产、叠加层）和场景查询的写法
// 与 three 帧源共用 ../three/plan.mjs；元数据的算式与页面宿主共用 ../../host/page/measure.js。
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { copyFile, link, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { clearTimeout, setTimeout } from 'node:timers';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { answerQuery, clipStats, lumaStats, measureEntity } from '../../host/page/measure.js';
import { createJobWatchdog, killProcessTree, processIsAlive } from '../../jobs/watchdog.mjs';
import { renderingOf } from '../../kernel/eval/input.mjs';
import { SourceError, declared, planFrame, planOpen, planQuery } from '../three/plan.mjs';
import { HOST, LIGHT_PATHS, caps } from './caps.mjs';
import { OUT, PRESETS, buildRenderer, sourceKey } from './chassis/build.mjs';
import { intersectQuery, meshOf } from './intersect.mjs';

export { SourceError };
const { structuredClone } = globalThis;
const ENV_KEYS = ['lock', 'tier', 'workspace', 'filmDir'];
export const NOT_YET = '核心帧源还没过门：只进看板、不出成片';
/** 内核出的层文件（render-pack --passes 的文件名与分量，见 path/README.md「读场景包」）。光路通道只在要了其中一个时才出
 *  （render-pack 加 --light-paths） */
const LAYERS = {
  ...Object.fromEntries(LIGHT_PATHS.map((n) => [n, [`${n}.f32`, ['R', 'G', 'B']]])),
  color: ['color.f32', ['R', 'G', 'B', 'A']],
  depth: ['depth.f32', ['Z']],
  objectId: ['objectId.u32', ['id']],
  normal: ['normal.f32', ['X', 'Y', 'Z']],
  denoiseAlbedo: ['denoiseAlbedo.f32', ['R', 'G', 'B']],
  denoiseNormal: ['denoiseNormal.f32', ['X', 'Y', 'Z']],
  motion: ['motion.f32', ['X', 'Y']],
};
const bad = (message) => new SourceError('usage.bad-argument', message);
const show = (v) => { try { return JSON.stringify(v) ?? String(v); } catch { return String(v); } };
const record = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const pad = (n, width) => String(n).padStart(width, '0');
const sha256 = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

/** 编好的渲染程序：环境变量 BEIMING_CORE_RENDER，再没有就取 chassis/build.mjs 按这份内核源码编好的那份；都没有报 env.missing-tool，不现编 */
export function findRenderer() {
  if (process.env.BEIMING_CORE_RENDER) return process.env.BEIMING_CORE_RENDER;
  const bin = join(OUT, 'bin', `core-render-${sourceKey()}${process.platform === 'win32' ? '.exe' : ''}`);
  if (existsSync(bin)) return bin;
  throw new SourceError('env.missing-tool', `没有编好的渲染程序 core-render（${basename(bin)}）：先用 chassis/build.mjs 的 buildRenderer 编一份（要 cargo），或设 BEIMING_CORE_RENDER 指向编好的程序`);
}

/** core-render 交回的错误信封 {code,at,message}（命令行 stderr 最后一行、serve 应答的 error）：报同一个码的 SourceError，信息里带上出错的位置 */
export const packError = (e) => new SourceError(e.code, `场景包 ${e.at}：${e.message}`);
function rendererEnv() {
  const { THREERT_SEED: _s, THREERT_HWRT: _h, ...env } = process.env;
  return env;
}
/** core-render 退出码不是 0：stderr 最后一行是 {"error":{code,at,message}} 就报那个码，否则原样报错 */
function failure(stderr, cmd, code) {
  const lines = stderr.trim().split('\n');
  let e;
  try { e = JSON.parse(lines.at(-1)).error; } catch { /* 不是带码的错 */ }
  return e?.code ? packError(e) : new Error(`core-render ${cmd} 退出码 ${code}：${lines.slice(-5).join('\n')}`);
}

const budgetError = (e) => Object.assign(new SourceError('timeout.budget', 'timeout.budget：核心作业用完了声明的墙钟预算 maxWallMs'), { killed: e?.killed ?? [], survivors: e?.survivors ?? [] });

/** stop() 等进程退出最多这么久（毫秒）：到点还没等到 close（后代还攥着输出管道），就收掉管道、放开进程句柄，不让宿主挂着 */
export const STOP_CLOSE_GRACE_MS = 5000;

/** 看门狗从进程启动管到退出，握手、两次请求之间的空闲都算进同一个作业的墙钟预算。
 *  北冥：帧源只交场景包，常驻进程一律以 `--pack-only` 起（纯数据模式）：游戏作业与别的 op 由 core-render 答 contract.pack-only-violation，
 *  渲染进程照常活着（`request` 里带码的应答不 stop()），后面的场景包作业不受影响。 */
function serve(bin, deadline, graceMs = STOP_CLOSE_GRACE_MS) {
  const left = deadline === undefined ? undefined : Math.ceil(deadline - performance.now());
  if (left <= 0) throw budgetError();
  const watchdog = createJobWatchdog({ quotas: left === undefined ? {} : { frameTimeoutMs: Math.min(2 ** 31 - 1, left) } });
  let child;
  try {
    child = watchdog.spawnManaged(bin, ['serve', '--pack-only', '--presets', PRESETS], { stdio: 'pipe', env: rendererEnv() });
  } catch (e) { watchdog.close(); throw e; }

  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  let stderr = '', closed = false, ready = false, id = 0;
  child.stderr.setEncoding('utf8').on('data', (s) => { stderr = (stderr + s).slice(-4096); });
  // 写管道先报 EPIPE 时也等退出诊断；作业错误则由 stdout 的那一行交回。
  child.stdin.on('error', () => {});
  const processGroup = process.platform !== 'win32';
  const killTree = () => killProcessTree(child.pid, { processGroup });
  const gone = new Promise((resolve, reject) => {
    child.once('exit', () => {
      // 组长崩溃时孙进程可能还持有管道，先收掉它才能等到 close。
      if (!watchdog.violation && processGroup && processIsAlive(child.pid, { processGroup })) {
        try { killTree(); } catch (e) {
          reject(e);
          child.stdout.destroy();
          child.stderr.destroy();
        }
      }
    });
    child.once('close', (code, signal) => {
      closed = true;
      resolve(failure(stderr, 'serve', code ?? signal));
    });
  });
  // 有些命令行调用方只关会话。空闲的管道允许宿主正常退出，EOF 会结束 serve；在途请求由 guard 保活。
  child.unref();
  for (const pipe of child.stdio) pipe.unref();
  const lifetime = left === undefined ? gone : watchdog.runFrame(0, () => gone);
  lifetime.catch(() => {}).finally(() => watchdog.close());

  const read = async () => {
    const line = await lines.next();
    if (line.done) throw await gone;
    return JSON.parse(line.value);
  };
  const stop = async () => {
    if (!closed) {
      if (!watchdog.violation && child.exitCode === null && child.signalCode === null) {
        killTree();
        watchdog.close(); // 主动停止已发出，等退出期间不再触发墙钟超时。
      }
      child.ref();
      // 等退出这一段，三根管道也要撑住事件循环：退出事件一到进程句柄就关了，管道要到对端全关才到 EOF，常晚几拍。
      // close 之后句柄都没了，不用再 unref。
      for (const pipe of child.stdio) pipe.ref();
      // 等退出有上限：到点管道还没关（别的进程接着占着）就收掉管道、放开进程句柄，宿主照常退出；之后 close 真到了 closed 照样置上
      let timer;
      try {
        const waited = await Promise.race([gone.then(() => true), new Promise((resolve) => { timer = setTimeout(() => resolve(false), graceMs); })]);
        if (waited) return;
      } finally {
        clearTimeout(timer);
      }
      for (const pipe of child.stdio) pipe.destroy();
      child.unref();
    }
  };
  return {
    get exited() { return closed || child.exitCode !== null || child.signalCode !== null; },
    stop,
    async request(body) {
      let reply;
      try {
        reply = await watchdog.guard(async () => {
          if (!ready) {
            if ((await read()).ready !== true) throw new Error('core-render serve 握手失败');
            ready = true;
          }
          child.stdin.write(JSON.stringify({ ...body, id: ++id }) + '\n');
          const msg = await read();
          if (msg.id !== id || typeof msg.ok !== 'boolean') throw new Error('core-render serve 的应答序号或格式错了');
          return msg;
        });
      } catch (e) {
        await stop();
        throw e.code === 'timeout.frame' ? budgetError(e) : e;
      }
      if (!reply.ok) throw reply.error?.code ? packError(reply.error) : new Error(reply.error);
      return reply;
    },
  };
}

/** 帧源之外直接要渲染程序的（考题的标准答案、宿主判分）：起一个常驻的 core-render serve（--pack-only），交回 { request(作业), stop() }。
 *  request 发一条作业（如 render-pack 请求，带 pack、frame、spp、width、height、seed、denoise、out、passes?、lightPaths?）、等它的应答 */
export const serveRenderer = (bin = findRenderer()) => serve(bin, undefined);

// ------------------------------------------------------------------------------------------------ 读场景包（只读元数据要的几样）

/** 二进制表按 f32 或 u32 读成数组（带 byteOffset） */
const table = (dir, file) => {
  const b = readFileSync(join(dir, file));
  return file.endsWith('.u32') ? new Uint32Array(b.buffer, b.byteOffset, b.byteLength / 4) : new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4);
};

/** GLB 的 JSON 块，和二进制块在文件里的起点 */
function readGlb(file) {
  const b = readFileSync(file), jsonLen = b.readUInt32LE(12);
  return { b, json: JSON.parse(b.toString('utf8', 20, 20 + jsonLen)), bin: 20 + jsonLen + 8 };
}

/**
 * 清单里每个网格（names 照清单的次序）在 GLB 里的顶点位置（全部图元的 POSITION 摊平成 [x, y, z, …]）。和内核一样按名字找网格，
 * 不按 GLB 里的次序。内核读过、校验过这个文件（名字正好对上一个网格），这里不再查
 */
function meshPositions(file, names) {
  const { b, json, bin } = readGlb(file);
  return names.map((name) => json.meshes.find((m) => m.name === name).primitives.flatMap((p) => {
    const acc = json.accessors[p.attributes.POSITION], view = json.bufferViews[acc.bufferView];
    const start = bin + (view.byteOffset ?? 0) + (acc.byteOffset ?? 0), stride = view.byteStride ?? 12;
    return Array.from({ length: acc.count * 3 }, (_, i) => b.readFloatLE(start + Math.floor(i / 3) * stride + (i % 3) * 4));
  }));
}

const INDEX_TYPES = { 5121: [1, 'readUInt8'], 5123: [2, 'readUInt16LE'], 5125: [4, 'readUInt32LE'] };

/**
 * 穿插查询要的拓扑（同 positions 的次序）：每个网格的三角形，局部坐标逐位相同的顶点焊成一个（法线、贴图坐标拆开的顶点不算缝），
 * 静止姿态下面积为 0 的三角形不要；closed 是每条边正好被两个三角形共用（Blender 帧源 query.py 的口径）。只在问穿插时读
 */
function meshTopology(file, names, positions) {
  const { b, json, bin } = readGlb(file);
  return names.map((name, k) => {
    const corners = [];
    let base = 0;
    for (const p of json.meshes.find((m) => m.name === name).primitives) {
      const count = json.accessors[p.attributes.POSITION].count;
      if (p.indices === undefined) for (let i = 0; i < count; i++) corners.push(base + i);
      else {
        const acc = json.accessors[p.indices], view = json.bufferViews[acc.bufferView], [size, read] = INDEX_TYPES[acc.componentType];
        const start = bin + (view.byteOffset ?? 0) + (acc.byteOffset ?? 0), stride = view.byteStride ?? size;
        for (let i = 0; i < acc.count; i++) corners.push(base + b[read](start + i * stride));
      }
      base += count;
    }
    // shortcut: 只焊逐位相同的顶点：导出时差一个末位的接缝会被当成开口（closed 为 false），这个网格就不当穿插的受者、穿插少报；导出器出这种缝时改成按容差焊
    const v = positions[k], first = new Map(), weld = new Int32Array(v.length / 3);
    for (let i = 0; i < weld.length; i++) {
      const key = `${v[i * 3]},${v[i * 3 + 1]},${v[i * 3 + 2]}`;
      if (!first.has(key)) first.set(key, i);
      weld[i] = first.get(key);
    }
    const at = (i) => [v[i * 3], v[i * 3 + 1], v[i * 3 + 2]], faces = [], uses = new Map();
    for (let t = 0; t + 2 < corners.length; t += 3) {
      const f = [weld[corners[t]], weld[corners[t + 1]], weld[corners[t + 2]]];
      const [p, q, r] = f.map(at), e1 = [q[0] - p[0], q[1] - p[1], q[2] - p[2]], e2 = [r[0] - p[0], r[1] - p[1], r[2] - p[2]];
      if (e1[1] * e2[2] - e1[2] * e2[1] === 0 && e1[2] * e2[0] - e1[0] * e2[2] === 0 && e1[0] * e2[1] - e1[1] * e2[0] === 0) continue;
      faces.push(f);
      for (const [x, y] of [[f[0], f[1]], [f[1], f[2]], [f[2], f[0]]]) { const key = x < y ? `${x},${y}` : `${y},${x}`; uses.set(key, (uses.get(key) ?? 0) + 1); }
    }
    return { faces, closed: faces.length > 0 && [...uses.values()].every((n) => n === 2) };
  });
}

/** 场景包目录：entry 是目录，或者目录里的 pack.json */
export const packDir = (filmDir, entry) => {
  const p = resolve(filmDir, entry);
  return basename(p) === 'pack.json' ? dirname(p) : p;
};

/** 读进场景包里元数据要的几样：清单、实例表、每帧的实例矩阵与相机行、每个网格的顶点，带变形表的网格另有它（场景包契约 5.13） */
function loadPack(dir) {
  const m = JSON.parse(readFileSync(join(dir, 'pack.json'), 'utf8'));
  const rows = table(dir, m.instances.file);
  const cam = m.frames.camera;
  // 相机表每行的列：mat16 占 16 个数，别的各占 1 个
  const col = {}; let w = 0;
  for (const f of cam.fields) { col[f] = w; w += f === 'mat16' ? 16 : 1; }
  return {
    m,
    rows: Array.from({ length: m.instances.shape[0] }, (_, i) => ({ mesh: rows[i * 4], entity: rows[i * 4 + 2], name: m.instances.names[i], class: m.instances.class[i] })),
    instances: table(dir, m.frames.instances.file),
    camera: table(dir, cam.file), camCols: col, camWidth: w,
    meshes: meshPositions(join(dir, m.geometry.file), m.geometry.meshes.map((g) => g.name)),
    deform: m.geometry.meshes.map((g) => g.deform && table(dir, g.deform.file)),
    topology: null,
    geometryFile: join(dir, m.geometry.file),
  };
}

const det3 = (a) => a[0] * (a[5] * a[10] - a[9] * a[6]) - a[4] * (a[1] * a[10] - a[9] * a[2]) + a[8] * (a[1] * a[6] - a[5] * a[2]);
const apply = (a, x, y, z) => [a[0] * x + a[4] * y + a[8] * z + a[12], a[1] * x + a[5] * y + a[9] * z + a[13], a[2] * x + a[6] * y + a[10] * z + a[14]];

/** 第 k 帧实例表第 i 行画出来的顶点（世界坐标）；照内核的规矩，左上 3×3 行列式为 0 的行这一帧不画，交回 null。
 *  带变形表的网格取表里第 k 帧的位置（每个顶点 6 个数，前 3 个是位置） */
function rowPoints(pack, k, i) {
  const n = pack.rows.length, r = pack.rows[i];
  const a = Array.from(pack.instances.subarray((k * n + i) * 16, (k * n + i + 1) * 16));
  if (Math.abs(det3(a)) <= 1e-30) return null;
  const v = pack.meshes[r.mesh], d = pack.deform[r.mesh], count = v.length / 3, out = [];
  for (let j = 0; j < count; j++) {
    const [x, y, z] = d ? d.subarray((k * count + j) * 6, (k * count + j) * 6 + 3) : v.slice(j * 3, j * 3 + 3);
    out.push(apply(a, x, y, z));
  }
  return out;
}

/** 第 k 帧每个实体画出来的顶点（世界坐标）：{ 实体名: { id, class, points } }，这一帧不画的实体没有这一项 */
function entityPoints(pack, k) {
  const out = {};
  pack.rows.forEach((r, i) => {
    const points = rowPoints(pack, k, i);
    if (!points) return;
    const e = (out[r.name] ??= { id: r.entity, class: r.class, points: [] });
    for (const p of points) e.points.push(p);
  });
  return out;
}

/** 第 k 帧这几个实体的网格实例（世界坐标，实例表一行一个），穿插查询用：{ 实体名: [网格] } */
function entityMeshes(pack, k, names) {
  pack.topology ??= meshTopology(pack.geometryFile, pack.m.geometry.meshes.map((g) => g.name), pack.meshes);
  const out = {};
  pack.rows.forEach((r, i) => {
    if (!names.has(r.name)) return;
    const points = rowPoints(pack, k, i), { faces, closed } = pack.topology[r.mesh];
    if (points && faces.length) (out[r.name] ??= []).push(meshOf(points, faces, closed));
  });
  return out;
}

/**
 * 派生场景包：每帧实例表（有子帧状态表时连它）里 keep(实例名) 不成立的行，左上 3×3 九个数写 0，这些行就不画（场景包契约 5.4）；
 * 别的文件照原样放过去（硬链接，链不了就复制）。out 是新目录。可见比例的单独渲、同框混合题去掉一方的复渲都用它
 */
export async function derivePack(dir, out, keep) {
  const m = JSON.parse(await readFile(join(dir, 'pack.json'), 'utf8'));
  const names = m.instances.names, tables = [m.frames.instances.file, m.frames.shutter?.instances?.file].filter(Boolean);
  for (const rel of readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => relative(dir, join(e.parentPath ?? e.path, e.name)))) {
    const to = join(out, rel);
    await mkdir(dirname(to), { recursive: true });
    if (!tables.some((t) => join(t) === rel)) {
      await link(join(dir, rel), to).catch(() => copyFile(join(dir, rel), to));
      continue;
    }
    const b = await readFile(join(dir, rel)), rows = new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4);
    for (let c = 0; c < rows.length / 16; c++) if (!keep(names[c % names.length])) for (const j of [0, 1, 2, 4, 5, 6, 8, 9, 10]) rows[c * 16 + j] = 0;
    await writeFile(to, b);
  }
  return out;
}

/** 第 k 帧的相机：元数据的 camera（不含快门角）与 view（相机到世界的逆）、proj */
function cameraAt(pack, k, size) {
  const row = pack.camera.subarray(k * pack.camWidth, (k + 1) * pack.camWidth), c = pack.camCols;
  const world = Array.from(row.subarray(c.mat16, c.mat16 + 16));
  const fov = row[c.fovY], { near, far, sensorHeight } = pack.m.camera;
  const t = 1 / Math.tan(fov / 2);
  const proj = [t * size[1] / size[0], 0, 0, 0, 0, t, 0, 0, 0, 0, -(far + near) / (far - near), -1, 0, 0, (-2 * far * near) / (far - near), 0];
  // shortcut: 相机矩阵当刚体求逆（转置旋转、反推平移）；场景包的相机要带缩放时换成一般的 4×4 求逆
  const r = (i, j) => world[j * 4 + i];
  const p = [world[12], world[13], world[14]];
  const view = [r(0, 0), r(0, 1), r(0, 2), 0, r(1, 0), r(1, 1), r(1, 2), 0, r(2, 0), r(2, 1), r(2, 2), 0, 0, 0, 0, 1];
  for (let i = 0; i < 3; i++) view[12 + i] = -(r(0, i) * p[0] + r(1, i) * p[1] + r(2, i) * p[2]);
  const dof = c.focusDist !== undefined ? { focusDist: row[c.focusDist], fstop: row[c.fstop], sensorHeightM: sensorHeight } : {};
  return { camera: { world, proj, fovYDeg: (fov * 180) / Math.PI, near, far, ...dof }, view, proj };
}

// ------------------------------------------------------------------------------------------------ 一次 render 的计划

/**
 * 交不出的请求报带码的错：要的输出没声明 → contract.unsupported-output；快门参数出值域（含快门位置不是 start、center、end）→ usage.bad-argument；
 * 快门角 0 配多个子帧 → contract.shutter-conflict；子帧采样数比每像素采样数多 → contract.unsupported-option；采样数、缩放出值域 → usage.bad-argument。
 * 取值次序：这次调用 → 锁文件 → 镜头条目 → 能力声明。
 * 子帧采样数（快门窗口里取几个时刻）哪里都没写时不定：内核每个颜色样本取一个时刻（原生运动模糊，同 Cycles 逐样本取时刻），shutterSamples 不出现。
 */
export function planRender(c, shot, size, tier, opts, want, locked) {
  if (!Array.isArray(want) || want.some((n) => typeof n !== 'string') || new Set(want).size !== want.length) throw bad('want 必须是不重复的输出名数组');
  const missing = want.filter((n) => n !== 'meta' && !declared(c, n));
  if (missing.length) throw new SourceError('contract.unsupported-output', `核心帧源交不出：${missing.join('、')}`);
  if (!record(opts ?? {}) || (opts?.shutter !== undefined && !record(opts.shutter))) throw bad('opts 和 opts.shutter 必须是对象');
  const o = opts ?? {}, mine = o.shutter ?? {}, theirs = record(shot.shutter) ? shot.shutter : {};
  const angleDeg = mine.angleDeg ?? theirs.angleDeg ?? 0;
  const shutterSamples = mine.samples ?? locked.shutterSamples ?? theirs.samples;
  // 快门位置（时间键契约 5.5、帧源接口契约 5.9）：这次调用 → 镜头条目，都没写是从帧起点打开
  const position = mine.position ?? theirs.position ?? 'start';
  if (!['start', 'center', 'end'].includes(position)) throw bad(`快门位置必须是 start、center、end 之一，给的是 ${show(position)}`);
  if (typeof angleDeg !== 'number' || !(angleDeg >= 0 && angleDeg <= 360)) throw bad(`快门角必须在 [0, 360] 度，给的是 ${show(angleDeg)}`);
  if (shutterSamples !== undefined && (!Number.isInteger(shutterSamples) || shutterSamples < 1)) throw bad(`子帧采样数必须是不小于 1 的整数，给的是 ${show(shutterSamples)}`);
  if (angleDeg === 0 && shutterSamples > 1) throw new SourceError('contract.shutter-conflict', `快门角是 0，子帧采样数却是 ${shutterSamples}`);
  const preset = record(shot.tiers?.[tier]) ? shot.tiers[tier] : {};
  const scale = o.scale ?? preset.scale ?? c[tier].scale;
  const samples = o.samples ?? preset.samples ?? c[tier].samples;
  if (typeof scale !== 'number' || !(scale > 0 && scale <= 1)) throw bad(`scale 必须在 (0, 1]，给的是 ${show(scale)}`);
  if (!Number.isInteger(samples) || samples < 1 || samples > 2 ** 32 - 1) throw bad(`每像素采样数必须是不小于 1 的整数，给的是 ${show(samples)}`);
  // 内核每个时刻至少渲一个颜色样本，时刻比样本多就交不出这个子帧采样数：照 F18 的口径报错，不换一个数出帧
  if (angleDeg > 0 && shutterSamples > samples) throw new SourceError('contract.unsupported-option', `子帧采样数 ${shutterSamples} 比每像素采样数 ${samples} 多，内核每个时刻至少要一个颜色样本`);
  return {
    angleDeg,
    position,
    ...(angleDeg > 0 && shutterSamples !== undefined ? { shutterSamples } : {}),
    samples,
    size: [Math.max(1, Math.round(size[0] * scale)), Math.max(1, Math.round(size[1] * scale))],
    // 没要颜色层就是「只要元数据」：不出像素
    layers: want.includes('color') ? want.filter((n) => n !== 'meta') : [],
  };
}

// ------------------------------------------------------------------------------------------------ 作业准入

/** 每档每像素采样数的上限：草稿档不超过终稿档的默认采样数（终稿档在 open 时就拒，不进准入） */
export const SPP_MAX = { draft: caps('').final.samples };
/** 每档墙钟预算 maxWallMs 的上限。核心作业不被终渲抢占（jobs/DETAILS「调度器的道」），这个数就是同一块卡上的终渲最多被一个核心作业
 *  挡住多久：草稿档 10 分钟。看板一次只出少量帧，一个作业渲不完就拆成几个，在 core 道里排队，终渲在两个作业之间插得进去 */
export const WALL_MAX = { draft: 10 * 60 * 1000 };
/** 一次准入里全部 pack-info 加起来的时限。准入在 HTTP 处理里同步跑（submit 是同步的），这个数就是一次提交最多把服务端挡住多久；
 *  pack-info 只读场景包的清单与网格计数、不碰显卡，两块板的小包几毫秒，留足大包的余量又不让挂住的程序拖住服务端：5 秒 */
export const ADMIT_MS = 5000;
const BUDGET_KEYS = { maxTriangles: Number.MAX_SAFE_INTEGER, spp: 2 ** 32 - 1, maxWallMs: 2 ** 31 - 1 };

/**
 * 核心作业的准入，入队之前判。budget 是作业声明的 { maxTriangles, spp, maxWallMs }，三项都是正整数（maxWallMs 不超过 2³¹−1）：
 * 缺一项、多一项或值不对报 usage.budget-required。之后报 contract.over-budget 的四种：声明的 spp、maxWallMs 超过这一档的上限（SPP_MAX、WALL_MAX）；
 * 镜头生效的采样数（planRender 的取值次序，这次调用不给 opts）超过声明的 spp；场景包在要渲的帧上画出来的三角形数
 * （core-render pack-info 每帧一行统计里的 triangles，每个包起一次进程）超过 maxTriangles；全部 pack-info 加起来超过 ADMIT_MS 也报这个码。
 * shots 是 [{ shot: 镜头条目, frames: [镜头局部帧号] }]，场景包相对 filmDir；bin 不给时用 findRenderer()（没有报 env.missing-tool）。
 * 交回 { triangles: 各帧里最多的那一帧的三角形数, samples: 生效采样数里最大的 }。
 */
export function admitBudget({ budget, tier, filmDir, shots, bin }) {
  if (!record(budget) || Object.keys(budget).some((k) => !Object.hasOwn(BUDGET_KEYS, k))
    || Object.entries(BUDGET_KEYS).some(([k, max]) => !Number.isSafeInteger(budget[k]) || budget[k] < 1 || budget[k] > max)) {
    throw new SourceError('usage.budget-required', `核心作业要声明预算 budget：{ maxTriangles, spp, maxWallMs } 三项正整数，给的是 ${show(budget)}`);
  }
  const over = (message) => new SourceError('contract.over-budget', message);
  const limit = SPP_MAX[tier];
  if (limit === undefined) throw new SourceError('contract.unsupported-mode', `${NOT_YET}（这次的档位是 ${show(tier)}）`);
  if (budget.spp > limit) throw over(`声明的每像素采样数 ${budget.spp} 超过 ${tier} 档的上限 ${limit}`);
  if (budget.maxWallMs > WALL_MAX[tier]) throw over(`声明的墙钟预算 ${budget.maxWallMs} ms 超过 ${tier} 档的上限 ${WALL_MAX[tier]} ms`);
  const c = caps('');
  let triangles = 0, samples = 0;
  const until = performance.now() + ADMIT_MS;
  const packs = new Map();
  for (const { shot, frames } of shots) {
    const { samples: n } = planRender(c, shot, [1, 1], tier, {}, ['color'], {});
    if (n > budget.spp) throw over(`镜头 ${shot.id} 的每像素采样数是 ${n}，超过声明的 ${budget.spp}`);
    samples = Math.max(samples, n);
    const dir = packDir(filmDir, renderingOf(shot).entry);
    if (!packs.has(dir)) packs.set(dir, new Map());
    const byFrame = packs.get(dir);
    for (const f of frames) if (!byFrame.has(f)) byFrame.set(f, shot.id);
  }
  for (const [dir, byFrame] of packs) {
    const frames = [...byFrame.keys()];
    if (!frames.length) continue;
    bin ??= findRenderer();
    const left = Math.ceil(until - performance.now());
    const r = left > 0 ? spawnSync(bin, ['pack-info', dir, '--frames', frames.join(','), '--presets', PRESETS], {
      stdio: ['ignore', 'pipe', 'pipe'], env: rendererEnv(), encoding: 'utf8', timeout: left, killSignal: 'SIGKILL',
      maxBuffer: Math.min(2 ** 30, frames.length * 2 ** 20),
    }) : null;
    if (!r || r.error?.code === 'ETIMEDOUT' || performance.now() >= until) throw over(`准入的 ${ADMIT_MS} ms 里数不完要渲的帧的三角形（镜头 ${byFrame.get(frames[0])}）：少渲几帧，或把场景包拆小`);
    if (r.error) throw r.error.code === 'ENOENT' ? new SourceError('env.missing-tool', `起不了渲染程序 ${basename(bin)}`) : r.error;
    if (r.status !== 0) throw failure(r.stderr, 'pack-info', r.status ?? r.signal);
    const rows = r.stdout.trim().split('\n');
    if (rows.length !== frames.length) throw new Error('core-render pack-info 交回的帧数与请求不同');
    for (const [i, line] of rows.entries()) {
      const { triangles: n } = JSON.parse(line), f = frames[i];
      if (!Number.isSafeInteger(n) || n < 0) throw new Error('core-render pack-info 交回的三角形数无效');
      if (n > budget.maxTriangles) throw over(`镜头 ${byFrame.get(f)} 第 ${f} 帧场景包画出来 ${n} 个三角形，超过声明的 ${budget.maxTriangles}`);
      triangles = Math.max(triangles, n);
    }
    if (performance.now() >= until) throw over(`准入的 ${ADMIT_MS} ms 里数不完要渲的帧的三角形`);
  }
  return { triangles, samples };
}

// ------------------------------------------------------------------------------------------------ 帧源

/**
 * 起帧源。bin 是渲染程序 core-render（不给时取环境变量 BEIMING_CORE_RENDER，再没有就按 chassis/build.mjs 现编或取编好的那份）。
 * maxWallMs 是作业声明的墙钟预算：从起帧源算起，这个帧源起的每个 core-render 进程到点就被看门狗杀掉（timeout.budget）；不给不限时。
 * 返回 { caps, open, stop }；stop 强杀这个帧源还在跑的 core-render 进程树（作业取消、测试收尾时不留孤儿进程），
 * 等它退出最多 stopGraceMs 毫秒（缺省 STOP_CLOSE_GRACE_MS）：到点还有别的进程占着输出管道，就收掉管道返回，不挂着宿主。
 */
export async function startSource({ bin = process.env.BEIMING_CORE_RENDER, maxWallMs, stopGraceMs = STOP_CLOSE_GRACE_MS } = {}) {
  if (maxWallMs !== undefined && (!Number.isSafeInteger(maxWallMs) || maxWallMs < 1)) throw bad(`maxWallMs 必须是正整数，给的是 ${show(maxWallMs)}`);
  if (!Number.isSafeInteger(stopGraceMs) || stopGraceMs < 1 || stopGraceMs > 2 ** 31 - 1) throw bad(`stopGraceMs 必须是不超过 2³¹−1 的正整数，给的是 ${show(stopGraceMs)}`);
  const deadline = maxWallMs === undefined ? undefined : performance.now() + maxWallMs;
  if (!bin) {
    try { bin = buildRenderer().bin; } catch (e) { throw e.missing ? new SourceError('env.missing-tool', `编不出渲染程序 core-render：${e.message}`) : e; }
  }
  // shortcut: 版本是工作树里内核源码的摘要；bin 是从别处给的时它不一定就是这份源码编的
  const CAPS = caps(sourceKey());
  let worker, stopped = false, queue = Promise.resolve();
  function request(body) {
    const next = queue.then(() => {
      if (stopped) throw bad('帧源已经停止');
      if (!worker || worker.exited) worker = serve(bin, deadline, stopGraceMs);
      return worker.request(body);
    });
    queue = next.catch(() => {});
    return next;
  }

  async function open(input, env) {
    const missingEnv = ENV_KEYS.filter((k) => !record(env) || env[k] === undefined);
    if (!record(input) || !record(input.shot) || missingEnv.length) throw bad(`input、input.shot 必须是对象，env 要有 ${ENV_KEYS.join('、')}`);
    const locked = planOpen(CAPS, input, env);
    if (env.tier === 'final') throw new SourceError('contract.unsupported-mode', `${NOT_YET}（这次 env.tier 是 final）`);
    const { shot, output } = input, { entry } = renderingOf(shot);
    if (typeof entry !== 'string' || !entry) throw bad('build-script 模式的镜头要写 entry：场景包的目录或它的 pack.json');
    const dir = packDir(env.filmDir, entry);
    const { info: [info] } = await request({ op: 'pack-info', pack: dir, frames: [0] });
    const frames = shot.out - shot.in;
    if (frames > info.frames) throw bad(`场景包 ${info.id} 只有 ${info.frames} 帧，镜头要 ${frames} 帧`);
    const pack = loadPack(dir);
    const entities = [...new Map(pack.rows.map((r) => [r.entity, { id: r.entity, name: r.name, class: r.class }])).values()].sort((a, b) => a.id - b.id);
    const timeline = input.events?.events ?? [];
    const roleOf = (name) => (shot.roles?.hero === name ? 'hero' : shot.roles?.mustSee?.includes(name) ? 'mustSee' : null);
    // 实体名 → 只画它（和名下的实体）的派生包，可见比例的单独渲用；头一次要时才写
    const solos = new Map();
    let renders = 0, closed = false;
    const live = () => { if (closed) throw bad('会话已经关了'); };

    return {
      manifest: () => ({ frames, entities: entities.map((e) => ({ ...e })) }),

      /** 渲一帧：层写在 env.workspace 下的 r<会话内序号>-f<帧号>/，交回元数据和层引用；场景包第 f 帧就是镜头局部第 f 帧 */
      async render(f, opts, want) {
        live();
        planFrame(frames, f);
        const plan = planRender(CAPS, shot, output.size, env.tier, opts, want, locked);
        // 以帧起点为中心、在帧起点关上的快门在镜头第一帧伸到镜头之前（帧源接口契约 5.13）：只要元数据也报错，不挪回镜头之内
        if (f === 0 && plan.angleDeg > 0 && plan.position !== 'start') throw bad(`快门位置是 ${plan.position} 时第 0 帧的快门窗口伸到镜头之前`);
        const t0 = performance.now();
        const { camera, view, proj } = cameraAt(pack, f, plan.size);
        const ents = Object.entries(entityPoints(pack, f)).map(([name, e]) => {
          const g = measureEntity(view, proj, plan.size, e.points), role = roleOf(name);
          return { id: e.id, name, class: e.class, ...(role ? { role } : {}), bbox2d: g.bbox2d, bbox3d: g.bbox3d, visible: null, pxArea: g.pxArea, depth: g.depth };
        }).sort((a, b) => a.id - b.id);
        const stateMs = performance.now() - t0;
        const pixels = plan.layers.length > 0;
        let stats = null, layers = {}, hashColor = null, res = null;
        if (pixels) {
          const sub = `r${pad(renders++, 3)}-f${pad(f, 4)}`, out = join(resolve(env.workspace), sub);
          await mkdir(out, { recursive: true });
          const [w, h] = plan.size;
          ({ stats: res } = await request({
            op: 'render-pack', pack: dir, frame: f, spp: plan.samples, width: w, height: h, seed: locked.seed,
            denoise: false, out: join(out, 'preview.png'), passes: out, lightPaths: plan.layers.some((n) => LIGHT_PATHS.includes(n)),
            ...(plan.angleDeg > 0 ? { shutterAngle: plan.angleDeg, shutterSamples: plan.shutterSamples, ...(plan.position !== 'start' ? { shutterPosition: plan.position } : {}) } : {}),
          }));
          for (const name of plan.layers) {
            const [file, components] = LAYERS[name];
            layers[name] = { file: `${sub}/${file}`, shape: [h, w, components.length], components, hash: sha256(await readFile(join(out, file))) };
          }
          const bytes = await readFile(join(out, LAYERS.color[0]));
          const rgba = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
          hashColor = sha256(bytes);
          stats = { luma: lumaStats(rgba), ...(shot.colorRef === 'display' ? clipStats(rgba) : {}), noise: null, tris: res.triangles };
          // 可见比例（每帧元数据契约 5.3）：只在出了像素的帧上、只对有角色的实体算。合渲时它（和名下的实体）在编号层里占的像素数，
          // 除以只画它的派生包渲出来占的；两遍都是四分之一分辨率、每像素 1 个样本（编号层取辅助样本，不看采样数）。单独渲一个像素也不占记 0
          const roled = ents.filter((e) => e.role);
          if (roled.length) {
            const quarter = plan.size.map((n) => Math.max(1, Math.round(n / 4))), tmp = join(out, 'visible');
            await mkdir(tmp, { recursive: true });
            const idsOf = async (p) => {
              await request({ op: 'render-pack', pack: p, frame: f, spp: 1, width: quarter[0], height: quarter[1], seed: locked.seed, denoise: false, out: join(tmp, 'visible.png'), passes: tmp });
              const b = await readFile(join(tmp, LAYERS.objectId[0]));
              return new Uint32Array(b.buffer, b.byteOffset, b.byteLength / 4);
            };
            const count = (px, set) => { let n = 0; for (const v of px) if (set.has(v)) n++; return n; };
            const together = await idsOf(dir);
            for (const e of roled) {
              const own = (n) => n === e.name || n.startsWith(`${e.name}.`);
              if (!solos.has(e.name)) solos.set(e.name, await derivePack(dir, await mkdtemp(join(resolve(env.workspace), 'solo-')), own));
              const set = new Set(entities.filter((x) => own(x.name)).map((x) => x.id)), alone = count(await idsOf(solos.get(e.name)), set);
              e.visible = alone ? Math.min(1, count(together, set) / alone) : 0;
            }
          }
        }
        const t = res?.timings_ms ?? {};
        const meta = {
          format: 'meta/0.1',
          film: input.film,
          shot: shot.id,
          frame: shot.in + f,
          shotFrame: f,
          seed: locked.seed,
          fps: output.fps,
          size: plan.size,
          colorRef: shot.colorRef,
          units: { meter: 1, up: 'Y', hand: 'right' },
          camera: { ...camera, shutterAngleDeg: plan.angleDeg },
          entities: ents,
          lights: null,
          events: timeline.filter((e) => e.frame === shot.in + f).map((e) => ({ id: e.id, frame: e.frame })),
          texts: [],
          stats,
          source: {
            id: shot.source, renderer: CAPS.id, host: HOST, version: CAPS.version, tier: env.tier,
            ...(res ? { gpu: res.adapter, backend: res.backend, samples: plan.samples } : {}),
          },
          timing: { stateMs: stateMs + (t.pack_ms ?? 0), renderMs: t.trace_ms ?? 0, readbackMs: t.readback_ms ?? 0 },
          origin: { host: ['camera', 'entities', 'lights', 'stats', 'source', 'timing'], shot: [], kernel: ['events'] },
          hash: { color: hashColor },
        };
        return { meta, layers };
      },

      /** 场景查询在第 f 帧的状态上答，坐标是世界坐标、米，地面是 y = 0；答 bbox3d、belowGround（算式见 measure.js 的 answerQuery）和 intersect（见 intersect.mjs） */
      async query(f, q) {
        live();
        planFrame(frames, f);
        const { kind, of, against, tol } = planQuery(CAPS, q, entities.map((e) => e.name));
        if (kind === 'intersect') return intersectQuery(entityMeshes(pack, f, new Set([...of, ...(against ?? [])])), of, against, tol);
        const at = entityPoints(pack, f);
        // 这一帧不画的实体没有顶点，不进结果
        return answerQuery(kind, of.filter((n) => at[n]).map((n) => [n, at[n].points]), tol);
      },

      async close() { closed = true; },
    };
  }

  const stop = async () => {
    stopped = true;
    await worker?.stop();
    await queue;
  };
  return { caps: () => structuredClone(CAPS), open, stop };
}
