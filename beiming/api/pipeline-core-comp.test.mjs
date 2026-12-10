// W2-A（PERF-02 + PERF-03）：pipeline.mjs 的 EXR 读写与颜色、辅助层解交错直接切入 core/comp。
// 颜色层与辅助层走 deinterleaveSoA（WASM SIMD128 单遍 SoA 转置）、零拷贝视图；frameExr 默认 RAW（compression 0），可传 2 写 ZIPS；
// 默认转换 convertShot 单帧原子直写、多帧走 createExrWriter 的 worker_threads 块写器，任一步出错或中止都不留 seq/。
// 这里逐位核对与旧标量公式一致（0 ULP），并经 renderPlan 真跑多帧转换（含 FFmpeg 出预览 PNG）与各种失败、中止边界。
// 没装 FFmpeg 的机器（如 Windows CI 分片）：多帧转换照契约报 env.ffmpeg-missing 且零残留，RAW EXR 改由写线程与单帧直路直接写出再逐位核对，不跳过。
// convertShot 另经 DI 钩子（createWriter、runFfmpeg、ffmpegBin）无条件真跑端到端接线，并确定性地核对取消、错码与 close 不掩盖主异常（不设墙钟断言）。
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readExr } from '../../core/comp/exr.mjs';
import { createExrWriter, writeExrFile } from '../../core/comp/exr-worker.mjs';
import { tools as compTools } from '../comp/index.mjs';
import { createExecutorRegistry } from '../sources/index.mjs';
import * as pipeline from './pipeline.mjs';

const PIPELINE_SRC = readFileSync(fileURLToPath(new URL('./pipeline.mjs', import.meta.url)), 'utf8');
const coded = (code) => (e) => e?.code === code && !(e instanceof TypeError) && !(e instanceof RangeError);
const OK_STOP = { ok: true, complete: true, timedOut: false, errors: [] };
const PAPER = [0.91, 0.84, 0.7];
/** 和 convertShot 同源的 FFmpeg（尊重 FFMPEG 环境变量）能不能跑起来 */
const hasFfmpeg = spawnSync(compTools().ffmpeg, ['-version'], { windowsHide: true, stdio: 'ignore' }).status === 0;

let root;
before(() => { root = mkdtempSync(join(tmpdir(), 'beiming-pipeline-core-comp-')); });
after(() => { rmSync(root, { recursive: true, force: true }); });

/** 可复现的伪随机 f32：颜色每 4 个里第 4 个是 [0, 1] 的 alpha，其余是 [-0.5, 1.5) 的场景线性值 */
function randomFloats(count, seed, { alphaEvery = 0 } = {}) {
  const out = new Float32Array(count);
  let s = seed >>> 0;
  for (let i = 0; i < count; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    const u = s / 4294967296;
    out[i] = alphaEvery && i % alphaEvery === alphaEvery - 1 ? u : u * 2 - 0.5;
  }
  return out;
}
const bitsOf = (a) => new Uint32Array(a.buffer, a.byteOffset, a.length);
const bytesOf = (a) => Buffer.from(a.buffer, a.byteOffset, a.byteLength);
const sameBits = (actual, expected, what) => {
  assert.equal(actual.length, expected.length, `${what} 长度`);
  assert.equal(Buffer.compare(bytesOf(bitsOf(actual)), bytesOf(bitsOf(expected))), 0, `${what} 逐位一致（0 ULP）`);
};

/** 旧 planar() 的标量公式：R、G、B、A 平面；给了纸底时 f + (1 - a) * p，alpha 置 1 */
function refColor(f, n, paper = null) {
  const R = new Float32Array(n), G = new Float32Array(n), B = new Float32Array(n), A = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    if (paper) {
      const inv = 1 - f[i * 4 + 3];
      R[i] = f[i * 4] + inv * paper[0]; G[i] = f[i * 4 + 1] + inv * paper[1]; B[i] = f[i * 4 + 2] + inv * paper[2]; A[i] = 1;
    } else {
      R[i] = f[i * 4]; G[i] = f[i * 4 + 1]; B[i] = f[i * 4 + 2]; A[i] = f[i * 4 + 3];
    }
  }
  return { R, G, B, A };
}
/** 旧 auxChannels 的写法（每个分量一次 filter 闭包），只当参考答案用 */
const refAux = (data, comps, name) => Object.fromEntries(comps.map((c, at) => [`${name}.${c}`, comps.length === 1 ? data : data.filter((_, i) => i % comps.length === at)]));

const LAYERS = { depth: ['f32', ['Z']], objectId: ['u32', ['id']], motion: ['f32', ['X', 'Y']], normal: ['f32', ['X', 'Y', 'Z']], 'lightgroup:key': ['f32', ['R', 'G', 'B']] };
/** 在 dir 里写一帧：颜色层加上 LAYERS 里点名的辅助层，交 { rec, color, layers }（layers 是参考用的交错数据） */
function writeFrame(dir, w, h, seed, names = Object.keys(LAYERS)) {
  mkdirSync(dir, { recursive: true });
  const n = w * h, color = randomFloats(n * 4, seed, { alphaEvery: 4 }), files = {}, layers = {};
  writeFileSync(join(dir, 'color.f32'), bytesOf(color));
  names.forEach((name, k) => {
    const [type, comps] = LAYERS[name];
    const data = type === 'u32' ? Uint32Array.from({ length: n * comps.length }, (_, i) => (i * 2654435761 + seed + k) >>> 0) : randomFloats(n * comps.length, seed * 31 + k + 1);
    const file = `${name.replaceAll(':', '-')}.${type}`;
    writeFileSync(join(dir, file), bytesOf(data));
    files[file] = join(dir, file);
    layers[name] = data;
  });
  return { rec: { frame: seed, color: join(dir, 'color.f32'), files }, color, layers };
}
const expectedChannels = (color, layers, n, paper) => ({
  ...refColor(color, n, paper),
  ...Object.assign({}, ...Object.entries(layers).map(([name, data]) => refAux(data, LAYERS[name][1], name))),
});

test('frameExr：颜色（有无纸底）与 1、2、3 路辅助层经 readExr 解回，和旧标量公式逐位一致', () => {
  const [w, h] = [161, 109]; // 17549 像素：跨过 WASM 16384 像素的分块，又不是 16 的倍数，尾巴也走到
  const n = w * h;
  const { rec, color, layers } = writeFrame(join(root, 'bitexact'), w, h, 11);
  for (const paperLinear of [null, PAPER]) {
    const decoded = readExr(pipeline.frameExr(rec, { width: w, height: h, paperLinear, embed: Object.keys(LAYERS) }));
    const want = expectedChannels(color, layers, n, paperLinear);
    assert.deepEqual(Object.keys(decoded.channels).sort(), Object.keys(want).sort(), '通道名照契约原样写（lightgroup:key.R …）');
    assert.equal(decoded.channels['objectId.id'] instanceof Uint32Array, true, '编号层是 u32');
    for (const [name, plane] of Object.entries(want)) sameBits(decoded.channels[name], plane, `${paperLinear ? '叠纸底' : '不叠'} ${name}`);
  }
  // 1 路的层（depth、objectId）直赋零拷贝，2、3 路走 SoA 转置；和逐帧的 auxChannels 结果同样逐位一致
  const aux = pipeline.auxChannels(rec, ['depth', 'objectId', 'motion', 'normal', 'lightgroup:key'], n);
  assert.equal(aux['objectId.id'] instanceof Uint32Array, true);
  assert.equal(aux['depth.Z'] instanceof Float32Array, true);
  for (const [name, data] of Object.entries(layers)) for (const [ch, plane] of Object.entries(refAux(data, LAYERS[name][1], name))) sameBits(aux[ch], plane, `auxChannels ${ch}`);
});

test('frameExr 默认写 RAW（compression 0），显式 compression: 2 写 ZIPS；两种都往返无损', () => {
  const [w, h] = [64, 40];
  const { rec, color, layers } = writeFrame(join(root, 'raw-zips'), w, h, 5, ['normal', 'motion']);
  const raw = pipeline.frameExr(rec, { width: w, height: h, embed: ['normal', 'motion'] });
  const zips = pipeline.frameExr(rec, { width: w, height: h, embed: ['normal', 'motion'], compression: 2 });
  const [r, z] = [readExr(raw), readExr(zips)];
  assert.equal(r.compression, 0, '默认 RAW');
  assert.equal(z.compression, 2, '显式 ZIPS');
  assert.deepEqual([r.width, r.height, z.width, z.height], [w, h, w, h]);
  // RAW 的大小是定数：每行 8 字节行头 + 宽 × 4 × 通道数，另加每行 8 字节偏移表
  const rowBytes = w * 4 * 9;
  assert.ok(raw.length > h * (16 + rowBytes), 'RAW 文件 = 头 + 偏移表 + 定长扫描线');
  const want = expectedChannels(color, layers, w * h, null);
  for (const [name, plane] of Object.entries(want)) {
    sameBits(r.channels[name], plane, `RAW ${name}`);
    sameBits(z.channels[name], plane, `ZIPS ${name}`);
  }
  assert.throws(() => pipeline.frameExr(rec, { width: w, height: h, compression: 3 }), /不支持的压缩方式/);
});

test('颜色层 Buffer 不在 4 字节边界上也安全；保留 contract.bad-value 错误码（缺层、不在登记表、层大小不对、颜色层太短）', () => {
  const [w, h] = [33, 17], n = w * h;
  const color = randomFloats(n * 4, 3, { alphaEvery: 4 });
  const backing = Buffer.alloc(n * 16 + 3);
  const odd = backing.subarray(1, 1 + n * 16);
  odd.set(bytesOf(color));
  assert.notEqual(odd.byteOffset % 4, 0, '模拟没对齐的切片');
  for (const paper of [null, PAPER]) {
    const got = pipeline.colorChannels(odd, w, h, paper), want = refColor(color, n, paper);
    for (const c of ['R', 'G', 'B', 'A']) sameBits(got[c], want[c], `未对齐 ${c}`);
  }
  // 对齐的零拷贝视图：就地叠纸底只改解出来的平面，不动输入
  const aligned = Buffer.from(bytesOf(color));
  const before = Buffer.from(aligned);
  const got = pipeline.colorChannels(aligned, w, h, PAPER);
  assert.equal(Buffer.compare(aligned, before), 0, '输入颜色层不被改写');
  sameBits(got.A, new Float32Array(n).fill(1), '叠纸底后 alpha 为 1');
  assert.throws(() => pipeline.colorChannels(odd.subarray(0, n * 16 - 4), w, h), coded('contract.bad-value'), '颜色层太短');
  // 默认 delivery.layers 为空：不碰 rec.files，整段 O(1) 交空对象
  assert.deepEqual(pipeline.auxChannels({ frame: 0 }, [], n), {});

  const dir = join(root, 'bad-layers');
  mkdirSync(dir, { recursive: true });
  const colorFile = join(dir, 'color.f32');
  writeFileSync(colorFile, bytesOf(color));
  assert.throws(() => pipeline.frameExr({ frame: 0, color: colorFile, files: {} }, { width: w, height: h, embed: ['depth'] }), coded('contract.bad-value'), '缺层');
  const bogus = join(dir, 'bogus.f32');
  writeFileSync(bogus, Buffer.alloc(n * 4));
  assert.throws(() => pipeline.frameExr({ frame: 0, color: colorFile, files: { 'bogus.f32': bogus } }, { width: w, height: h, embed: ['bogus'] }), coded('contract.bad-value'), '不在登记表');
  const short = join(dir, 'normal.f32');
  writeFileSync(short, Buffer.alloc(n * 8));
  assert.throws(() => pipeline.frameExr({ frame: 0, color: colorFile, files: { 'normal.f32': short } }, { width: w, height: h, embed: ['normal'] }), coded('contract.bad-value'), '层大小不对');
  const shortColor = join(dir, 'short-color.f32');
  writeFileSync(shortColor, Buffer.alloc(n * 16 - 16));
  assert.throws(() => pipeline.frameExr({ frame: 0, color: shortColor, files: {} }, { width: w, height: h }), coded('contract.bad-value'), '颜色层太短');
});

test('颜色层、辅助层超长（整像素、整分量倍数）也报 contract.bad-value：层大小必须严格相等', () => {
  const [w, h] = [33, 17], n = w * h, dir = join(root, 'long-layers');
  const { rec } = writeFrame(dir, w, h, 21, ['normal', 'depth']);
  const longColor = Buffer.concat([readFileSync(rec.color), Buffer.alloc(16)]);
  assert.equal(longColor.byteLength, n * 16 + 16);
  for (const paper of [null, PAPER]) assert.throws(() => pipeline.colorChannels(longColor, w, h, paper), coded('contract.bad-value'), '颜色层多一个像素');
  const longColorFile = join(dir, 'long-color.f32');
  writeFileSync(longColorFile, longColor);
  assert.throws(() => pipeline.frameExr({ ...rec, color: longColorFile }, { width: w, height: h }), coded('contract.bad-value'), 'frameExr 颜色层超长');
  // normal 多 12 字节恰好是 3 个 f32 的整数倍（SoA 转置不会拦），depth 多 4 字节走单分量直赋：只有严格的大小比较能拦住
  for (const [name, extra] of [['normal', 12], ['depth', 4]]) {
    const file = join(dir, `long-${name}.f32`);
    writeFileSync(file, Buffer.concat([readFileSync(rec.files[`${name}.f32`]), Buffer.alloc(extra)]));
    const longRec = { ...rec, files: { ...rec.files, [`${name}.f32`]: file } };
    assert.throws(() => pipeline.auxChannels(longRec, [name], n), coded('contract.bad-value'), `auxChannels ${name} 超长`);
    assert.throws(() => pipeline.frameExr(longRec, { width: w, height: h, embed: [name] }), coded('contract.bad-value'), `frameExr ${name} 超长`);
  }
  // 大小刚好的同一帧照常写出
  assert.equal(readExr(pipeline.frameExr(rec, { width: w, height: h, embed: ['normal', 'depth'] })).width, w);
});

/* ---------------- 默认转换 convertShot：经 renderPlan 真跑多帧 ---------------- */

const SIZE = [48, 30];
const shotOf = (extra = {}) => ({ id: 's01', in: 0, out: 5, source: 'ext.cc', host: 'process', mode: 'native-code', colorRef: 'display', seed: 7, params: { piece: 'demo_piece' }, ...extra });
const filmOf = (shot, extra = {}) => ({ format: 'film/3.0', id: 'f_pipeline_core_comp', output: { size: SIZE, fps: '24/1', frames: shot.out }, assets: { demo_piece: 'asset:demo@1' }, shots: [shot], ...extra });
const lockOf = () => ({ format: 'lock/1.0', machine: { class: 'workstation', driver: 'test-driver' }, assets: {}, cards: {}, seeds: { s01: 7 }, shots: { s01: { shutterSamples: 1 } }, sources: {} });
/** 假帧源：每帧写颜色、编号、depth、motion 层；shortColorAt 那一帧的颜色层少 16 字节（转换时才发现） */
function ccRegistry({ shortColorAt = -1 } = {}) {
  const registry = createExecutorRegistry();
  const frames = new Map();
  registry.register({
    name: 'ext.cc', pool: 'graphics', lanes: ['batch-spot'], caps: () => ({ id: 'ext.cc', final: { samples: 1 } }), planRender: () => ({ size: SIZE }),
    start: async () => ({
      open: async (input, env) => ({
        render: async (frame) => {
          const [w, h] = SIZE, n = w * h, tag = `f${String(frame).padStart(4, '0')}`;
          const color = randomFloats(n * 4, 100 + frame, { alphaEvery: 4 }), depth = randomFloats(n, 200 + frame), motion = randomFloats(n * 2, 300 + frame);
          mkdirSync(join(env.workspace, tag), { recursive: true });
          writeFileSync(join(env.workspace, tag, 'color.f32'), frame === shortColorAt ? bytesOf(color).subarray(16) : bytesOf(color));
          writeFileSync(join(env.workspace, tag, 'ids.u32'), Buffer.alloc(n * 4));
          writeFileSync(join(env.workspace, tag, 'z.f32'), bytesOf(depth));
          writeFileSync(join(env.workspace, tag, 'mv.f32'), bytesOf(motion));
          frames.set(frame, { color, depth, motion });
          return {
            meta: { format: 'meta/0.1', shot: input.shot.id, frame, shotFrame: frame, size: [w, h], source: { id: 'ext.cc', tier: 'final' } },
            layers: { color: { file: `${tag}/color.f32`, shape: [h, w, 4] }, objectId: { file: `${tag}/ids.u32`, shape: [h, w, 1] }, depth: { file: `${tag}/z.f32`, shape: [h, w, 1] }, motion: { file: `${tag}/mv.f32`, shape: [h, w, 2] } },
          };
        },
        close: async () => {},
      }),
      stop: async () => OK_STOP,
    }),
  });
  return { registry, frames };
}
/** 跑一遍 renderPlan（默认转换 convertShot），交 { result | error, shotDir } */
async function runPlan(t, name, { frames = [0, 1, 2, 3, 4], shot = shotOf(), registryOpts, signal, lutPath } = {}) {
  const dir = join(root, name), filmDir = join(dir, 'film'), outDir = join(dir, 'job');
  mkdirSync(join(filmDir, 'shots'), { recursive: true });
  const { registry, frames: rendered } = ccRegistry(registryOpts);
  const pool = pipeline.sourcePool({ registry });
  t.after(() => pool.stop());
  const film = filmOf(shot, { delivery: { layers: ['depth', 'motion'] } });
  let result, error;
  try {
    result = await pipeline.renderPlan({ film, lock: lockOf(), filmDir, tier: 'final', plan: [{ shot, frames }], outDir, pool, signal, lutPath });
  } catch (e) { error = e; }
  assert.deepEqual(await pool.stop(), OK_STOP);
  return { result, error, rendered, shotDir: join(outDir, shot.id) };
}
const exrFiles = (shotDir) => (existsSync(join(shotDir, 'exr')) ? readdirSync(join(shotDir, 'exr')) : []);

/* ---------------- convertShot 直接调用：DI 钩子（createWriter、runFfmpeg、ffmpegBin），不看 FFmpeg 装没装 ---------------- */

const CONVERT_SHOT = { id: 's01', in: 10, colorRef: 'display' };
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const pad4 = (i) => String(i).padStart(4, '0');
/** 在 root/name/src 下写 count 帧（颜色 + depth + motion），交 { dir, records, frames }；badColorAt 那一帧的颜色层少 16 字节 */
function convertFixture(name, count, { badColorAt = -1 } = {}) {
  const [w, h] = SIZE, dir = join(root, name), frames = [];
  const records = Array.from({ length: count }, (_, i) => {
    const f = writeFrame(join(dir, 'src', `f${i}`), w, h, 400 + i, ['depth', 'motion']);
    if (i === badColorAt) writeFileSync(f.rec.color, Buffer.alloc(w * h * 16 - 16));
    frames.push(f);
    return { ...f.rec, frame: CONVERT_SHOT.in + i, shape: [h, w, 4] };
  });
  return { dir, records, frames };
}
/** 记账的假写线程：onWrite(path, spec, 第几次) 交 write 的结果，onClose() 交 close 的结果 */
function stubWriter({ onWrite = () => Promise.resolve({ bytes: 1, ms: 0 }), onClose = () => Promise.resolve() } = {}) {
  const calls = { created: [], writes: [], closes: 0 };
  const createWriter = (opts) => {
    calls.created.push(opts);
    return { write: (path, spec) => { calls.writes.push(path); return onWrite(path, spec, calls.writes.length); }, close: () => { calls.closes++; return onClose(); } };
  };
  return { calls, createWriter };
}
/** 走不到 FFmpeg 的用例：记下有没有被调用 */
function noFfmpeg() {
  const calls = [];
  return { calls, runFfmpeg: async (...args) => { calls.push(args); } };
}
const leftovers = (dir) => ({ seq: existsSync(join(dir, 'seq')), exr: exrFiles(dir) });

test('convertShot 端到端接线（无条件真跑，不要 FFmpeg）：5 帧与 1 帧可写 RAW 或 ZIPS EXR、叠纸底与辅助层逐位一致，发布后 seq/ 清空、零 .tmp', { timeout: 120000 }, async () => {
  const n = SIZE[0] * SIZE[1];
  for (const [count, compression] of [[5, undefined], [1, undefined], [5, 2], [1, 2]]) {
    const { dir, records, frames } = convertFixture(`convert-e2e-${count}-${compression}`, count), seq = join(dir, 'seq'), seen = [];
    const runFfmpeg = async (bin, args, opts) => {
      seen.push(bin);
      assert.equal(bin, 'stub-ffmpeg', '用注入的 FFmpeg 路径');
      assert.equal(args[args.indexOf('-i') + 1], join(seq, '%04d.exr'));
      assert.equal(args[args.indexOf('-framerate') + 1], '24/1');
      assert.equal(args.at(-1), join(seq, '%04d.png'));
      assert.equal(opts.what, '预览 PNG');
      assert.ok(opts.timeoutMs > 0);
      assert.deepEqual(readdirSync(seq).sort(), records.map((_, i) => `${pad4(i)}.exr`), 'seq/ 里只有发布好的帧，零 .tmp');
      records.forEach((_, i) => {
        const decoded = readExr(readFileSync(join(seq, `${pad4(i)}.exr`))), want = expectedChannels(frames[i].color, frames[i].layers, n, PAPER);
        assert.equal(decoded.compression, compression ?? 0);
        assert.deepEqual([decoded.width, decoded.height], SIZE);
        assert.deepEqual(Object.keys(decoded.channels).sort(), Object.keys(want).sort());
        for (const [ch, plane] of Object.entries(want)) sameBits(decoded.channels[ch], plane, `${count} 帧中第 ${i} 帧 ${ch}`);
        writeFileSync(join(seq, `${pad4(i)}.png`), PNG_SIG);
      });
    };
    await pipeline.convertShot(records, CONVERT_SHOT, { dir, fps: '24/1', exrCompression: compression, lutPath: undefined, paperLinear: PAPER, embed: ['depth', 'motion'], ffmpegBin: 'stub-ffmpeg', runFfmpeg });
    assert.deepEqual(seen, ['stub-ffmpeg'], 'FFmpeg 只调一次');
    records.forEach((r, i) => {
      assert.equal(r.exr, join(dir, 'exr', `l${pad4(r.frame - CONVERT_SHOT.in)}.exr`));
      assert.equal(r.png, join(dir, 'png', `f${pad4(r.frame)}.png`));
      sameBits(readExr(readFileSync(r.exr)).channels.A, new Float32Array(n).fill(1), `发布后第 ${i} 帧叠纸底 A=1`);
      assert.equal(Buffer.compare(readFileSync(r.png), PNG_SIG), 0);
    });
    assert.deepEqual(leftovers(dir), { seq: false, exr: records.map((_, i) => `l${pad4(i)}.exr`) }, 'seq/ 不存在、exr/ 零 .tmp');
  }
});

test('convertShot 多帧：首帧颜色层大小不对同步报 contract.bad-value，同一拍停派，写线程 write 零调用', async () => {
  const { dir, records } = convertFixture('convert-bad-first', 5, { badColorAt: 0 }), w = stubWriter(), ff = noFfmpeg();
  await assert.rejects(pipeline.convertShot(records, CONVERT_SHOT, { dir, fps: '24/1', ffmpegBin: 'stub-ffmpeg', runFfmpeg: ff.runFfmpeg, createWriter: w.createWriter }), coded('contract.bad-value'));
  assert.equal(w.calls.created.length, 1);
  assert.equal(w.calls.writes.length, 0, '其余槽没有先读帧、派帧');
  assert.equal(w.calls.closes, 1, '写线程照样关');
  assert.equal(ff.calls.length, 0);
  assert.deepEqual(leftovers(dir), { seq: false, exr: [] });
});

test('convertShot 多帧：第 1 帧交给写线程时中止，不再派第 2 帧，交中止原因', async () => {
  const { dir, records } = convertFixture('convert-abort', 5), ctl = new AbortController(), ff = noFfmpeg();
  const reason = Object.assign(new Error('第 1 帧后中止'), { code: 'signal.sigterm' });
  const w = stubWriter({ onWrite: (path, spec, k) => { if (k === 1) ctl.abort(reason); return Promise.resolve({ bytes: 1, ms: 0 }); } });
  const err = await pipeline.convertShot(records, CONVERT_SHOT, { dir, fps: '24/1', signal: ctl.signal, ffmpegBin: 'stub-ffmpeg', runFfmpeg: ff.runFfmpeg, createWriter: w.createWriter }).then(() => null, (e) => e);
  assert.equal(err, reason);
  assert.equal(w.calls.writes.length, 1, '中止后写线程 write 一次也不再调');
  assert.ok(w.calls.writes.length < records.length);
  assert.equal(w.calls.closes, 1);
  assert.equal(ff.calls.length, 0);
  assert.deepEqual(leftovers(dir), { seq: false, exr: [] });
});

test('convertShot 多帧：writer.close() 出错不掩盖 write 的原错误；只有 close 出错时如实抛出且 seq/ 清空', async () => {
  const ff = noFfmpeg(), closeFailed = () => Promise.reject(new Error('close failed'));
  const enospc = Object.assign(new Error('磁盘满了'), { code: 'ENOSPC' });
  const a = convertFixture('convert-enospc', 5), wa = stubWriter({ onWrite: () => Promise.reject(enospc), onClose: closeFailed });
  const errA = await pipeline.convertShot(a.records, CONVERT_SHOT, { dir: a.dir, fps: '24/1', ffmpegBin: 'stub-ffmpeg', runFfmpeg: ff.runFfmpeg, createWriter: wa.createWriter }).then(() => null, (e) => e);
  assert.equal(errA, enospc, 'write 的 ENOSPC 原样传出');
  assert.equal(errA.code, 'ENOSPC');
  assert.equal(wa.calls.closes, 1);
  assert.deepEqual(leftovers(a.dir), { seq: false, exr: [] });

  const b = convertFixture('convert-close-only', 5), wb = stubWriter({ onClose: closeFailed });
  await assert.rejects(pipeline.convertShot(b.records, CONVERT_SHOT, { dir: b.dir, fps: '24/1', ffmpegBin: 'stub-ffmpeg', runFfmpeg: ff.runFfmpeg, createWriter: wb.createWriter }), /^Error: close failed$/);
  assert.equal(wb.calls.writes.length, b.records.length, '全部帧都交了');
  assert.equal(ff.calls.length, 0, 'close 失败不再走 FFmpeg');
  assert.deepEqual(leftovers(b.dir), { seq: false, exr: [] });
});

/** 没有 FFmpeg 时：renderPlan 照契约报 env.ffmpeg-missing、零残留；RAW EXR 由 createExrWriter（多帧）与 writeExrFile（单帧）直接写出，读回逐位核对 */
async function checkWithoutFfmpeg(t) {
  for (const [name, opts] of [['multi-ok', {}], ['single-ok', { frames: [2] }]]) {
    const { result, error, shotDir } = await runPlan(t, name, opts);
    assert.equal(result, undefined, `${name} 缺 FFmpeg 不交结果`);
    assert.ok(coded('env.ffmpeg-missing')(error), String(error?.stack ?? error));
    assert.equal(existsSync(join(shotDir, 'seq')), false, `${name} 缺 FFmpeg 时 seq/ 清干净`);
    assert.deepEqual(exrFiles(shotDir), [], `${name} 缺 FFmpeg 时不发布残帧`);
  }
  const [w, h] = SIZE, n = w * h, dir = join(root, 'no-ffmpeg-writer'), out = join(dir, 'exr');
  mkdirSync(out, { recursive: true });
  const job = (tag, seed) => {
    const { rec, color, layers } = writeFrame(join(dir, tag), w, h, seed, ['depth', 'motion']);
    const channels = { ...pipeline.colorChannels(readFileSync(rec.color), w, h), ...pipeline.auxChannels(rec, ['depth', 'motion'], n) };
    return { path: join(out, `${tag}.exr`), spec: { width: w, height: h, channels, compression: 0 }, want: expectedChannels(color, layers, n, null) };
  };
  const jobs = [0, 1, 2, 3, 4].map((i) => job(`l${String(i).padStart(4, '0')}`, 100 + i));
  const writer = createExrWriter({ workers: 2 });
  try {
    const written = await Promise.all(jobs.map((j) => writer.write(j.path, j.spec)));
    for (const r of written) assert.ok(r.bytes > 0, '写线程交回字节数');
  } finally { await writer.close(); }
  const single = job('single', 102);
  assert.ok(writeExrFile(single.path, single.spec) > 0, '单帧直路交回字节数');
  for (const j of [...jobs, single]) {
    const decoded = readExr(readFileSync(j.path));
    assert.equal(decoded.compression, 0, `${j.path} 是 RAW`);
    assert.deepEqual([decoded.width, decoded.height], [w, h]);
    assert.deepEqual(Object.keys(decoded.channels).sort(), Object.keys(j.want).sort());
    for (const [name, plane] of Object.entries(j.want)) sameBits(decoded.channels[name], plane, `${j.path} ${name}`);
  }
  assert.deepEqual(readdirSync(out).sort(), ['l0000.exr', 'l0001.exr', 'l0002.exr', 'l0003.exr', 'l0004.exr', 'single.exr'], '没有残留的 .tmp');
}

test('多帧镜头：默认转换经 worker_threads 写 RAW EXR、FFmpeg 出预览 PNG，逐帧逐位对得上，seq/ 清干净', { timeout: 120000 }, async (t) => {
  if (!hasFfmpeg) return checkWithoutFfmpeg(t);
  const { result, error, rendered, shotDir } = await runPlan(t, 'multi-ok');
  assert.equal(error, undefined, String(error?.stack ?? error));
  const n = SIZE[0] * SIZE[1];
  assert.equal(result.records.length, 5);
  for (const rec of result.records) {
    const decoded = readExr(readFileSync(rec.exr));
    assert.equal(decoded.compression, 0, '转换写的是 RAW');
    const { color, depth, motion } = rendered.get(rec.frame);
    const want = { ...refColor(color, n), 'depth.Z': depth, ...refAux(motion, ['X', 'Y'], 'motion') };
    assert.deepEqual(Object.keys(decoded.channels).sort(), Object.keys(want).sort());
    for (const [name, plane] of Object.entries(want)) sameBits(decoded.channels[name], plane, `帧 ${rec.frame} ${name}`);
    assert.equal(readFileSync(rec.png).subarray(1, 4).toString('latin1'), 'PNG', '预览 PNG 出来了');
  }
  assert.equal(existsSync(join(shotDir, 'seq')), false, 'seq/ 清干净');
  assert.deepEqual(exrFiles(shotDir).sort(), ['l0000.exr', 'l0001.exr', 'l0002.exr', 'l0003.exr', 'l0004.exr'], '没有残留的 .tmp');

  // 单帧镜头不起 worker，直接原子写，结果同样逐位一致
  const one = await runPlan(t, 'single-ok', { frames: [2] });
  assert.equal(one.error, undefined, String(one.error?.stack ?? one.error));
  const decoded = readExr(readFileSync(one.result.records[0].exr));
  sameBits(decoded.channels.R, refColor(one.rendered.get(2).color, n).R, '单帧 R');
  assert.equal(existsSync(join(one.shotDir, 'seq')), false);

  // 真实 FFmpeg 直接跑多帧 convertShot（叠纸底 + depth、motion）：预览 PNG 合法，EXR 的 A=1、RGB 与叠纸底公式逐位一致
  const fx = convertFixture('real-ffmpeg-paper', 3);
  await pipeline.convertShot(fx.records, CONVERT_SHOT, { dir: fx.dir, fps: '24/1', paperLinear: PAPER, embed: ['depth', 'motion'] });
  fx.records.forEach((r, i) => {
    const got = readExr(readFileSync(r.exr)), want = expectedChannels(fx.frames[i].color, fx.frames[i].layers, n, PAPER);
    assert.deepEqual(Object.keys(got.channels).sort(), Object.keys(want).sort());
    for (const [name, plane] of Object.entries(want)) sameBits(got.channels[name], plane, `真 FFmpeg 帧 ${r.frame} ${name}`);
    assert.equal(r.png, join(fx.dir, 'png', `f${pad4(r.frame)}.png`));
    assert.equal(Buffer.compare(readFileSync(r.png).subarray(0, 8), PNG_SIG), 0, '真 FFmpeg 出了合法 PNG');
  });
  assert.equal(existsSync(join(fx.dir, 'seq')), false);
  assert.deepEqual(readdirSync(join(fx.dir, 'exr')).sort(), ['l0000.exr', 'l0001.exr', 'l0002.exr']);
});

test('多帧镜头转换中途失败（某帧颜色层太短、查找表不存在）：报原错误码，seq/ 与 exr/ 零残留', { timeout: 120000 }, async (t) => {
  const bad = await runPlan(t, 'multi-bad-color', { registryOpts: { shortColorAt: 3 } });
  assert.ok(coded('contract.bad-value')(bad.error), String(bad.error?.stack ?? bad.error));
  assert.equal(existsSync(join(bad.shotDir, 'seq')), false, '出错后 seq/ 清干净');
  assert.deepEqual(exrFiles(bad.shotDir), [], '没发布半成品 EXR');

  // 全部 EXR 都写进 seq/ 之后，在拼 FFmpeg 滤镜那一步失败：同样清干净
  const lut = await runPlan(t, 'multi-bad-lut', { shot: shotOf({ colorRef: 'scene' }), lutPath: join(root, 'no-such.cube') });
  assert.ok(lut.error, '查找表不存在要报错');
  assert.equal(existsSync(join(lut.shotDir, 'seq')), false, 'FFmpeg 之前失败也清干净');
  assert.deepEqual(exrFiles(lut.shotDir), []);
});

test('signal 预先中止或在派帧途中中止：转换停派新帧、交中止原因，seq/ 零残留', { timeout: 120000 }, async (t) => {
  const pre = new AbortController();
  pre.abort(Object.assign(new Error('预先中止'), { code: 'signal.sigterm' }));
  const early = await runPlan(t, 'abort-early', { signal: pre.signal });
  assert.equal(early.error, pre.signal.reason);
  assert.equal(existsSync(join(early.shotDir, 'seq')), false);

  // 中途中止：seq/ 建好以后（转换开始），第 2 次查 signal 时中止——第 0 帧已交给写线程，后面的帧不再派
  const mid = new AbortController(), reason = Object.assign(new Error('派帧途中中止'), { code: 'signal.sigterm' });
  const shotDir = join(root, 'abort-mid', 'job', 's01');
  const original = mid.signal.throwIfAborted.bind(mid.signal);
  let checksInConvert = 0;
  mid.signal.throwIfAborted = () => {
    if (existsSync(join(shotDir, 'seq')) && ++checksInConvert === 2) mid.abort(reason);
    original();
  };
  const aborted = await runPlan(t, 'abort-mid', { signal: mid.signal });
  assert.equal(aborted.error, reason, String(aborted.error?.stack ?? aborted.error));
  assert.equal(checksInConvert >= 2, true, '中止发生在转换里');
  assert.equal(existsSync(join(shotDir, 'seq')), false, '中止后 seq/ 清干净');
  assert.deepEqual(exrFiles(shotDir), []);
});

test('静态守卫：pipeline.mjs 直接导入 core/comp 的 exr、aux-channels、exr-worker，零 filter 闭包解交错残留', () => {
  const specifiers = [...PIPELINE_SRC.matchAll(/^\s*import\b[^;]*?\bfrom\s*['"]([^'"]+)['"]/gm)].map((m) => m[1]);
  for (const s of ['../../core/comp/exr.mjs', '../../core/comp/aux-channels.mjs', '../../core/comp/exr-worker.mjs']) assert.ok(specifiers.includes(s), `直接导入 ${s}`);
  assert.equal(specifiers.includes('../verify/exr/exr.mjs'), false, '不再经 verify/exr 的过渡转发');
  assert.equal(/\.filter\(\(_, i\) => i %/.test(PIPELINE_SRC), false, '零 data.filter((_, i) => i % S === at) 残留');
  assert.equal(/\bfunction planar\(/.test(PIPELINE_SRC), false, '旧的 planar() 已删');
  assert.match(PIPELINE_SRC, /createWriter = createExrWriter\b/, '默认写线程是 core/comp 的 createExrWriter');
  assert.match(PIPELINE_SRC, /createWriter\(\{ workers: workerCount \}\)/, '写线程的选项键是 workers');
  assert.match(PIPELINE_SRC, /finally \{ try \{ await writer\.close\(\); \}/, '写线程在 finally 里关，close 出错不掩盖主异常');
});

test('1920×1080 实测（只打印，不设时间断言）：auxChannels 3 路、frameExr RAW 的 ms/帧', (t) => {
  const [w, h] = [1920, 1080], n = w * h, dir = join(root, 'perf');
  const { rec, layers } = writeFrame(dir, w, h, 9, ['normal']);
  const time = (fn, runs) => {
    fn();
    const t0 = performance.now();
    let last;
    for (let i = 0; i < runs; i++) last = fn();
    return { ms: (performance.now() - t0) / runs, last };
  };
  const aux = time(() => pipeline.auxChannels(rec, ['normal'], n), 5);
  const legacy = time(() => refAux(layers.normal, ['X', 'Y', 'Z'], 'normal'), 2);
  for (const c of ['X', 'Y', 'Z']) sameBits(aux.last[`normal.${c}`], legacy.last[`normal.${c}`], `1080p normal.${c}`);
  const raw = time(() => pipeline.frameExr(rec, { width: w, height: h }), 3);
  const rawAux = time(() => pipeline.frameExr(rec, { width: w, height: h, embed: ['normal'] }), 3);
  const zips = time(() => pipeline.frameExr(rec, { width: w, height: h, compression: 2 }), 1);
  assert.equal(readExr(raw.last).compression, 0);
  const line = `1080p auxChannels 3-ch ${aux.ms.toFixed(1)} ms/frame（旧 filter 闭包参考 ${legacy.ms.toFixed(1)} ms）；frameExr RAW 颜色 ${raw.ms.toFixed(1)} ms/frame（${(raw.last.length / 1048576).toFixed(1)} MiB）；frameExr RAW 颜色+normal ${rawAux.ms.toFixed(1)} ms/frame；对照 ZIPS 颜色 ${zips.ms.toFixed(1)} ms/frame`;
  t.diagnostic(line);
});
