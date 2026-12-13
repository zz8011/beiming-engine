// 执行器注册表接进出片管线（Phase 3a · PR-3）：作业代码不再静态导入任何一个帧源；注册表里只登记了一个外部帧源插件的进程外驱动，
// 照样经 sourcePool → renderPlan 出帧、走帧缓存、干净地 stop；没登记的帧源名在协议边界上报 contract.unknown-source。
// 进程外部分只起 process.execPath（参考实现 sources/ipc-demo-plugin.mjs），不依赖 FFmpeg、浏览器、Blender；临时路径比较用 realpathSync.native。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { computeFrameCacheKey, openShotCache } from '../jobs/index.mjs';
import { CAPS, EXECUTOR_DIGEST, NAME, planRender } from '../sources/ipc-demo-plugin.mjs';
import { createBuiltinRegistry, createExecutorRegistry, createIpcSourceDriver } from '../sources/index.mjs';
import { readExr } from '../../core/comp/exr.mjs';
import * as pipeline from './pipeline.mjs';

const PLUGIN = realpathSync.native(fileURLToPath(new URL('../sources/ipc-demo-plugin.mjs', import.meta.url)));
const PIPELINE_SRC = readFileSync(fileURLToPath(new URL('./pipeline.mjs', import.meta.url)), 'utf8');
const SIZE = [96, 54];
const CAS = `cas://sha256/${'a'.repeat(64)}`;
const PAYLOAD = `sha256:${'b'.repeat(64)}`;
const coded = (code) => (e) => e?.code === code && !(e instanceof TypeError) && !(e instanceof RangeError) && !(e instanceof SyntaxError);
const real = (p) => realpathSync.native(p);
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
/** 把一层 u32 读成数组：readFileSync 给的 Buffer 可能落在共享内存池里（Node 24.22 起 64 KiB 以内的文件都是），不是从 ArrayBuffer 起点开始的，先拷一份再当数组看 */
const u32Of = (file) => new Uint32Array(Uint8Array.from(readFileSync(file)).buffer);

let root;
before(() => { root = mkdtempSync(join(tmpdir(), 'beiming-registry-pipeline-')); });
after(() => { rmSync(root, { recursive: true, force: true }); });

/** 只登记了外部帧源插件 ext.full-demo 的注册表：驱动起 process.execPath 跑参考插件 */
const demoRegistry = () => {
  const registry = createExecutorRegistry();
  registry.register(createIpcSourceDriver({ name: NAME, command: process.execPath, args: [PLUGIN, '--serve'], caps: CAPS, planRender }));
  return registry;
};

const extShot = { id: 's01', in: 0, out: 4, source: NAME, host: 'process', mode: 'native-code', colorRef: 'scene', seed: 7, params: { piece: 'demo_piece' } };
const filmOf = (shots, extra = {}) => ({ format: 'film/3.0', id: 'f_registry_pipeline', output: { size: SIZE, fps: '24/1', frames: shots.at(-1).out }, assets: { demo_piece: 'asset:demo@1' }, shots, ...extra });
const lockOf = (ids) => ({ format: 'lock/1.0', machine: { class: 'workstation', driver: 'test-driver' }, assets: {}, cards: {}, seeds: Object.fromEntries(ids.map((id) => [id, 7])), shots: Object.fromEntries(ids.map((id) => [id, { shutterSamples: 1 }])), sources: {} });
/** 不转 EXR、PNG（那一步要 FFmpeg）：只记录交进来的帧 */
const recordingConvert = () => {
  const calls = [];
  const convert = async (records, shot, opts) => { calls.push({ frames: records.map((r) => r.frame), shot: shot.id, dir: opts.dir }); };
  return { calls, convert };
};

test('pipeline.mjs 零静态导入 ../sources/{three,blender,core}/* 与 startSource：帧源只经 sources/index.mjs 的注册表取', () => {
  const specifiers = [
    ...[...PIPELINE_SRC.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s*['"]([^'"]+)['"]/gm)].map((m) => m[1]),
    ...[...PIPELINE_SRC.matchAll(/^\s*import\s*['"]([^'"]+)['"]/gm)].map((m) => m[1]),
  ];
  assert.ok(specifiers.length > 10, '解析出了 import 语句');
  assert.ok(specifiers.includes('../sources/index.mjs'), '帧源只从出口模块拿');
  assert.deepEqual(specifiers.filter((s) => s.startsWith('../sources/')), ['../sources/index.mjs']);
  assert.deepEqual(specifiers.filter((s) => /\/sources\/(three|blender|core)(\/|\.)/.test(s)), [], '不直接导入任何一个帧源');
  assert.equal(/\bstartSource\b/.test(PIPELINE_SRC), false, '不再把帧源的 startSource 拿进作业代码');
  assert.equal(/\bimport\s*\(\s*['"]\.\.\/sources\//.test(PIPELINE_SRC), false, '也不动态导入帧源');
  // 出口模块给的就是注册表的接口
  const registry = createBuiltinRegistry();
  assert.deepEqual(registry.list().map((d) => d.name).sort(), ['blender', 'core', 'three']);
});

test('注册表里只有 ext.full-demo：sourcePool → renderPlan 出帧、元数据落盘，二次经帧缓存全命中，stop 后 activeCount 为 0 且结果如实', { timeout: 120000 }, async (t) => {
  const dir = join(root, 'ext-only');
  const filmDir = join(dir, 'film');
  mkdirSync(join(filmDir, 'shots'), { recursive: true });
  const film = filmOf([extShot]);
  const lock = lockOf(['s01']);
  const cache = openShotCache(join(dir, 'deliver', '.shot-cache'));

  // 缓存键：执行器摘要进第 5 项，档位与采样照能力声明
  const inputs = pipeline.buildShotCacheInputs({ film, lock, shot: extShot, filmDir, tier: 'final', registry: demoRegistry() });
  assert.equal(inputs.runtimeEnv.executorDigest, EXECUTOR_DIGEST);
  assert.equal(Object.keys(inputs.runtimeEnv).length, 6);
  assert.equal(inputs.determinism, 'hash-same-machine');
  assert.equal(inputs.samples, 1);
  assert.deepEqual(inputs.layers, ['color', 'objectId']);

  const pool = pipeline.sourcePool({ registry: demoRegistry() });
  t.after(() => pool.stop());
  assert.equal(pool.activeCount(), 0);
  const convert = recordingConvert();
  const plan = [{ shot: extShot, frames: [0, 1, 2, 3] }];
  const outDir = join(dir, 'job-1');
  // registry 省略时用 pool.registry
  const cold = await pipeline.renderPlan({ film, lock, filmDir, tier: 'final', plan, outDir, pool, cache, convert: convert.convert });
  assert.deepEqual([cold.renderedFrames, cold.cachedFrames], [4, 0]);
  assert.equal(pool.activeCount(), 1, '按名字起了一个进程外插件');
  assert.equal(pool.renders.s01, 4);
  assert.deepEqual(cold.shots, [{ shot: 's01', renderedFrames: 4, cachedFrames: 0 }]);
  assert.deepEqual(convert.calls.map((c) => c.frames), [[0, 1, 2, 3]], '转码那一步照常拿到渲好的帧');
  assert.equal(cold.versions.s01.hit, false);
  for (const rec of cold.records) {
    assert.equal(rec.shot, 's01');
    assert.equal(rec.cached, undefined);
    assert.equal(real(rec.color), real(join(outDir, 's01', 'layers', `f${String(rec.frame).padStart(4, '0')}`, 'color.f32')));
    assert.equal(real(rec.objectId), real(join(outDir, 's01', 'layers', `f${String(rec.frame).padStart(4, '0')}`, 'objectId.u32')));
    assert.deepEqual(Object.keys(rec.files), ['objectId.u32'], '终渲档没点名别的层，就只有编号层');
    const color = readFileSync(rec.color), ids = readFileSync(rec.objectId);
    assert.equal(color.byteLength, SIZE[0] * SIZE[1] * 16);
    assert.equal(ids.byteLength, SIZE[0] * SIZE[1] * 4);
    assert.equal(rec.meta.hash.color, `sha256:${sha256(color)}`, '元数据的颜色摘要对得上落盘的层');
    assert.equal(rec.meta.source.id, NAME);
    assert.equal(rec.meta.source.tier, 'final');
    assert.deepEqual([rec.meta.frame, rec.meta.shotFrame, rec.meta.size], [rec.frame, rec.frame, SIZE]);
    assert.deepEqual(JSON.parse(readFileSync(rec.metaPath, 'utf8')), rec.meta, '元数据文件就是记录里的元数据');
  }
  // 第 3 帧立方体在正中（参考实现沿 X 轴每帧走 0.4 米、第 7 帧回到起点）：编号层的中心像素是它的编号
  const ids0 = u32Of(cold.records[3].objectId);
  assert.equal(ids0[Math.floor(SIZE[1] / 2) * SIZE[0] + Math.floor(SIZE[0] / 2)], 1);
  const ids1 = u32Of(cold.records[0].objectId);
  assert.notEqual(ids1[Math.floor(SIZE[1] / 2) * SIZE[0] + Math.floor(SIZE[0] / 2)], 1, '第 0 帧立方体还在左边，中心不是它：帧与帧真的不一样');

  // 二次渲染：换了注册表实例、换了个池，同一个执行器摘要 → 全部命中，不起插件
  const hotPool = pipeline.sourcePool({ registry: demoRegistry() });
  t.after(() => hotPool.stop());
  const hotConvert = recordingConvert();
  const hot = await pipeline.renderPlan({ film, lock, filmDir, tier: 'final', plan, outDir: join(dir, 'job-2'), pool: hotPool, cache, convert: hotConvert.convert });
  assert.deepEqual([hot.renderedFrames, hot.cachedFrames], [0, 4]);
  assert.equal(hotPool.activeCount(), 0, '全命中不起帧源');
  assert.deepEqual(hotConvert.calls.map((c) => c.frames), [[0, 1, 2, 3]]);
  assert.equal(hot.versions.s01.hit, true);
  assert.equal(hot.versions.s01.entry.key, cold.versions.s01.entry.key);
  assert.ok(hot.records.every((r) => r.cached === true));
  assert.equal(sha256(readFileSync(hot.records[2].color)), sha256(readFileSync(cold.records[2].color)), '还原的层和真渲的逐字节一样');

  // stop：进程退出、槽清空、幂等
  assert.deepEqual(await pool.stop(), { ok: true, complete: true, timedOut: false, errors: [] });
  assert.equal(pool.activeCount(), 0);
  assert.deepEqual(await pool.stop(), { ok: true, complete: true, timedOut: false, errors: [] }, 'stop 幂等');
  assert.deepEqual(await hotPool.stop(), { ok: true, complete: true, timedOut: false, errors: [] });
  await assert.rejects(pool.get(NAME), coded('signal.sigterm'), '停了的池不再起帧源');
});

test('推理锁与负摘要经 renderPlan 进缓存键：作业级与镜头级都认，换一把锁、换负摘要都不命中旧帧', { timeout: 120000 }, async (t) => {
  const dir = join(root, 'locks');
  const film = filmOf([extShot]);
  const lock = lockOf(['s01']);
  const cache = openShotCache(join(dir, 'cache'));
  const pool = pipeline.sourcePool({ registry: demoRegistry() });
  t.after(() => pool.stop());
  const { convert } = recordingConvert();
  const plan = [{ shot: extShot, frames: [0, 1] }];
  const run = (extra) => pipeline.renderPlan({ film, lock, filmDir: dir, tier: 'final', plan: structuredClone(plan), outDir: join(dir, 'out'), pool, cache, convert, ...extra });

  const none = await run({});
  const locked = await run({ inferLocks: [CAS], payloadDigest: PAYLOAD });
  assert.deepEqual([none.renderedFrames, locked.renderedFrames], [2, 2], '键不同，带锁的那一轮不命中');
  assert.notEqual(locked.versions.s01.entry.key, none.versions.s01.entry.key);
  const lockedAgain = await run({ plan: [{ shot: extShot, frames: [0, 1], inferLocks: [CAS], payloadDigest: PAYLOAD }] });
  assert.deepEqual([lockedAgain.renderedFrames, lockedAgain.cachedFrames], [0, 2], '镜头级的锁与作业级的同一组：命中');
  const otherLock = await run({ inferLocks: [CAS, `cas://sha256/${'c'.repeat(64)}`] });
  assert.equal(otherLock.renderedFrames, 2, '多一把锁不命中');
  const otherPayload = await run({ inferLocks: [CAS], payloadDigest: `sha256:${'d'.repeat(64)}` });
  assert.equal(otherPayload.renderedFrames, 2, '换负摘要不命中');
  // 镜头条目自己带的锁（程序化传入，片子描述契约不收这个键）：生效的就是这一组，和作业级带同一组的是同一版——命中；条目里原样的写法不进键
  const shotLock = await run({ plan: [{ shot: { ...extShot, inferLocks: [CAS], payloadDigest: PAYLOAD }, frames: [0, 1] }] });
  assert.deepEqual([shotLock.renderedFrames, shotLock.cachedFrames], [0, 2], '镜头条目带的锁和作业级同一组：同一版，命中');
  const other = `cas://sha256/${'c'.repeat(64)}`;
  const overridden = await run({ inferLocks: [CAS], payloadDigest: PAYLOAD, plan: [{ shot: { ...extShot, inferLocks: [other] }, frames: [0, 1] }] });
  assert.deepEqual([overridden.renderedFrames, overridden.cachedFrames], [0, 2], '条目里的锁被作业级的盖掉：生效的是作业级那一组，还是那一版');
  // 条目带的是另一把锁、作业级不带：生效的就是条目里那一把，和别的都不是一版；同一版再来命中
  const shotOther = await run({ plan: [{ shot: { ...extShot, inferLocks: [other], payloadDigest: PAYLOAD }, frames: [0, 1] }] });
  assert.equal(shotOther.renderedFrames, 2, '镜头条目带了另一把锁：不命中');
  const shotOtherAgain = await run({ plan: [{ shot: { ...extShot, inferLocks: [other], payloadDigest: PAYLOAD }, frames: [0, 1] }] });
  assert.deepEqual([shotOtherAgain.renderedFrames, shotOtherAgain.cachedFrames], [0, 2], '同一个生效的锁再来命中');
  assert.equal(pool.renders.s01, 10);
  assert.deepEqual(await pool.stop(), { ok: true, complete: true, timedOut: false, errors: [] });
});

test('没登记的帧源名：get、算键、renderPlan 都报 contract.unknown-source（不是裸 TypeError），池保持干净', { timeout: 60000 }, async (t) => {
  const registry = demoRegistry();
  const pool = pipeline.sourcePool({ registry });
  t.after(() => pool.stop());
  await assert.rejects(pool.get('ext.nope'), coded('contract.unknown-source'));
  await assert.rejects(pool.get('three'), coded('contract.unknown-source'), '这个注册表里没有内建帧源');
  assert.equal(pool.activeCount(), 0);
  const builtinPool = pipeline.sourcePool();
  await assert.rejects(builtinPool.get(NAME), coded('contract.unknown-source'), '内建注册表里没有登记外部帧源插件');
  assert.deepEqual(await builtinPool.stop(), { ok: true, complete: true, timedOut: false, errors: [] });

  const filmDir = join(root, 'unknown', 'film');
  mkdirSync(join(filmDir, 'shots'), { recursive: true });
  writeFileSync(join(filmDir, 'shots', 's01.js'), 'value = 1\n');
  const shot = { ...extShot, source: 'ext.nope', entry: 'shots/s01.js' };
  const film = filmOf([shot]);
  const lock = lockOf(['s01']);
  const recorded = recordingConvert();
  for (const cache of [undefined, openShotCache(join(root, 'unknown', 'cache'))]) {
    await assert.rejects(
      pipeline.renderPlan({ film, lock, filmDir, tier: 'draft', plan: [{ shot, frames: [0, 1] }], outDir: join(root, 'unknown', 'out'), pool, cache, convert: recorded.convert }),
      coded('contract.unknown-source'),
    );
    assert.equal(pool.activeCount(), 0, '没起任何进程');
    assert.deepEqual(recorded.calls, [], '一帧都没渲，不进转码');
  }
  assert.throws(() => pipeline.buildShotCacheInputs({ film, lock, shot, filmDir, tier: 'draft', registry }), coded('contract.unknown-source'));
  assert.throws(() => pipeline.buildShotCacheInputs({ film, lock, shot, filmDir, tier: 'draft' }), coded('contract.unknown-source'));
  // L1 的镜头源码表：没登记的帧源不读它的入口文件（这个镜头真要出帧时才报），D17 自己报 ext 镜头不得有 entry
  assert.deepEqual(pipeline.shotSources(film, filmDir, { registry }), {});
  assert.deepEqual(pipeline.shotSources(film, filmDir), {});
  const l1 = pipeline.layerL1(film, filmDir, 'r1', { basePredicates: [] });
  assert.ok(l1.diagnostics.some((d) => d.at === 'shots/s01/entry' && /不得有 entry/.test(d.message)), JSON.stringify(l1.diagnostics));
  assert.deepEqual(await pool.stop(), { ok: true, complete: true, timedOut: false, errors: [] });
});

test('内建帧源的缓存键不变：three、blender 镜头的 runtimeEnv 仍是五个键，core 带执行器摘要', () => {
  const registry = createBuiltinRegistry();
  const shots = [
    { id: 'a', in: 0, out: 2, source: 'three', host: 'page', mode: 'cards-data', colorRef: 'display' },
    { id: 'b', in: 2, out: 4, source: 'three', host: 'page', mode: 'cards-data', colorRef: 'scene', renderer: { source: 'blender', host: 'cycles', mode: 'build-script', entry: 'shots/b.py' } },
    { id: 'c', in: 4, out: 6, source: 'three', host: 'page', mode: 'cards-data', colorRef: 'display', renderer: { source: 'core', host: 'offscreen', mode: 'build-script', entry: 'shots/c.js' } },
  ];
  const film = filmOf(shots);
  const lock = { ...lockOf(['a', 'b', 'c']), sources: { three: { host: 'page', version: '0.187.0', image: `sha256:${'1'.repeat(64)}` } } };
  const keys = shots.map((shot) => pipeline.buildShotCacheInputs({ film, lock, shot, filmDir: join(root, 'builtin'), tier: 'draft', registry }));
  assert.deepEqual(keys.map((k) => k.runtimeEnv.source), ['three:page', 'blender:none', 'core:none'], '按实际帧源（renderer 优先）算');
  assert.deepEqual(keys[0].runtimeEnv, keys[0].runtimeEnv, '稳定');
  for (const k of keys.slice(0, 2)) {
    assert.equal(Object.keys(k.runtimeEnv).length, 5, 'three、blender 不带执行器摘要');
    assert.equal(k.runtimeEnv.executorDigest, undefined);
  }
  assert.deepEqual(Object.keys(keys[2].runtimeEnv).sort(), ['browserBuild', 'driver', 'executorDigest', 'gpuBackend', 'runtimeVersion', 'source']);
  assert.equal(keys[2].runtimeEnv.executorDigest, registry.get('core').caps().executorDigest);
  assert.equal(keys[0].inferLocks, undefined, '没带锁、负摘要时不出这两个键');
  assert.equal(keys[0].payloadDigest, undefined);
  // 不给 registry 与给内建的算出来一样
  assert.equal(pipeline.buildShotCacheInputs({ film, lock, shot: shots[2], filmDir: join(root, 'builtin'), tier: 'draft' }).runtimeEnv.executorDigest, keys[2].runtimeEnv.executorDigest);
});

const OK_STOP = { ok: true, complete: true, timedOut: false, errors: [] };
/** 只登记一个假驱动的注册表：start 交回 { stop }（get 只包一层计数，不会去调 open） */
const mockRegistry = (name, { start, caps = () => ({ id: name }), ...extra } = {}) => {
  const registry = createExecutorRegistry();
  registry.register({ name, pool: 'graphics', lanes: ['batch-spot'], caps, planRender: () => ({}), start: async () => start(), ...extra });
  return registry;
};
/** 由缓存键输入算出第 0 帧的帧缓存键（renderSpec 照出片链路的口径补齐） */
const keyOf = (inputs) => computeFrameCacheKey({
  shot: inputs.shot, events: inputs.events, film: inputs.film, loadedFiles: inputs.loadedFiles, tracksHash: inputs.tracksHash, cards: inputs.cards, runtimeEnv: inputs.runtimeEnv,
  renderSpec: { tier: 'final', samples: inputs.samples, size: SIZE, frame: 0, subs: [0], layers: inputs.layers },
  ...(inputs.inferLocks !== undefined && { inferLocks: inputs.inferLocks }),
  ...(inputs.payloadDigest !== undefined && { payloadDigest: inputs.payloadDigest }),
}).key;

test('sourcePool 只起服务 batch-spot 通道的驱动：不服务的报 contract.unsupported-mode，池保持干净', { timeout: 60000 }, async (t) => {
  const registry = createExecutorRegistry();
  registry.register(createIpcSourceDriver({ name: NAME, command: process.execPath, args: [PLUGIN, '--serve'], caps: CAPS, planRender, lanes: ['interactive-warm'] }));
  const pool = pipeline.sourcePool({ registry });
  t.after(() => pool.stop());
  await assert.rejects(pool.get(NAME), coded('contract.unsupported-mode'));
  assert.equal(pool.activeCount(), 0);
  assert.deepEqual(await pool.stop(), OK_STOP);
});

test('sourcePool.stop() 如实汇总每个帧源的结果：没清尽的留在槽里供下次补扫，清尽之后幂等', { timeout: 60000 }, async (t) => {
  const calls = [];
  const reports = [{ ok: false, complete: false, timedOut: true, errors: ['source-stop-descendants'] }, OK_STOP];
  const registry = mockRegistry('ext.a', { start: () => ({ stop: async () => { calls.push('a'); return reports.shift(); } }) });
  registry.register({ name: 'ext.b', pool: 'graphics', lanes: ['batch-spot'], caps: () => ({ id: 'ext.b' }), planRender: () => ({}), start: async () => ({ stop: async () => { calls.push('b'); } }) });
  const pool = pipeline.sourcePool({ registry });
  t.after(() => pool.stop());
  await pool.get('ext.a');
  await pool.get('ext.b');
  assert.equal(pool.activeCount(), 2);
  const first = await pool.stop();
  assert.deepEqual(first, { ok: false, complete: false, timedOut: true, errors: ['source-stop-descendants'] }, '驱动如实报了没清尽：不能吞成成功');
  assert.deepEqual(calls.sort(), ['a', 'b'], '两个帧源都停过');
  assert.equal(pool.activeCount(), 1, '没清尽的那个留在槽里，等下一次 stop() 补扫');
  await assert.rejects(pool.get('ext.a'), coded('signal.sigterm'), '停了的池不再起帧源');
  const second = await pool.stop();
  assert.deepEqual(second, OK_STOP, '补扫清尽之后如实报清尽');
  assert.deepEqual(calls.filter((c) => c === 'a').length, 2, '没清尽的那个又停了一遍');
  assert.equal(calls.filter((c) => c === 'b').length, 1, '已经清尽的那个不再停');
  assert.equal(pool.activeCount(), 0);
  assert.deepEqual(await pool.stop(), OK_STOP, '清尽之后幂等');
  assert.equal(calls.length, 3, '幂等的那次不再调驱动的 stop');
});

test('sourcePool.stop() 同一轮并发调用共享同一次执行：驱动的 stop 只调一次，三次拿到同一个结果', { timeout: 60000 }, async () => {
  let calls = 0;
  const pool = pipeline.sourcePool({ registry: mockRegistry('ext.slow', { start: () => ({ stop: async () => { calls += 1; await new Promise((resolve) => { setTimeout(resolve, 50); }); return OK_STOP; } }) }) });
  await pool.get('ext.slow');
  const [a, b, c] = await Promise.all([pool.stop(), pool.stop(), pool.stop()]);
  assert.equal(calls, 1, '同一轮并发只停一遍');
  assert.ok(a === b && b === c, '共享同一次执行的结果');
  assert.deepEqual(a, OK_STOP);
  assert.equal(pool.activeCount(), 0);
});

test('sourcePool.stop() 期间才起完的帧源照样被停掉：第一次没清尽就留在槽里，下一次 stop() 再停一遍直到清尽', { timeout: 60000 }, async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const reports = [{ ok: false, complete: false, timedOut: true, errors: ['source-stop-descendants'] }, OK_STOP];
  let stops = 0;
  const pool = pipeline.sourcePool({ registry: mockRegistry('ext.late', { start: async () => {
    await gate;
    return { stop: async () => { stops += 1; return reports.shift(); } };
  } }) });
  const pending = pool.get('ext.late');
  const stopping = pool.stop();
  release();
  await assert.rejects(pending, coded('signal.sigterm'));
  assert.deepEqual(await stopping, { ok: false, complete: false, timedOut: true, errors: ['source-stop-descendants'] }, '迟到的清理没清尽：如实报');
  assert.equal(stops, 1);
  assert.equal(pool.activeCount(), 1, '没清尽的迟到句柄留在槽里，等下一次 stop() 补扫');
  assert.deepEqual(await pool.stop(), OK_STOP, '补扫清尽之后如实报清尽');
  assert.equal(stops, 2, '没清尽的那个又停了一遍');
  assert.equal(pool.activeCount(), 0);
  assert.deepEqual(await pool.stop(), OK_STOP, '清尽之后幂等');
  assert.equal(stops, 2, '幂等的那次不再调驱动的 stop');
});

test('sourcePool.stop() 等不到迟到的启动就超时：那一轮如实报没等到，迟到起完的帧源自己停一次，没清尽的留给下一次 stop()', { timeout: 60000 }, async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const reports = [{ ok: false, complete: false, timedOut: true, errors: ['source-stop-descendants'] }, OK_STOP];
  let stops = 0;
  const pool = pipeline.sourcePool({ registry: mockRegistry('ext.later', { start: async () => {
    await gate;
    return { stop: async () => { stops += 1; return reports.shift(); } };
  } }) });
  const pending = pool.get('ext.later');
  assert.deepEqual(await pool.stop({ timeoutMs: 50 }), { ok: false, complete: false, timedOut: true, errors: ['source-start-timeout'] }, '没等到启动：如实报');
  assert.equal(stops, 0, '还没起完，没有可停的');
  release();
  await assert.rejects(pending, coded('signal.sigterm'));
  assert.equal(stops, 1, '没有进行中的那一轮：迟到起完的帧源自己停了一次');
  assert.equal(pool.activeCount(), 1, '没清尽的留在槽里');
  assert.deepEqual(await pool.stop(), OK_STOP, '补扫清尽之后如实报清尽');
  assert.equal(stops, 2);
  assert.equal(pool.activeCount(), 0);
});

test('没给注册表的 sourcePool 各用各的内建注册表：一个池里登记、注销进程外帧源，别的池看不见', { timeout: 60000 }, async (t) => {
  const poolA = pipeline.sourcePool();
  const poolB = pipeline.sourcePool();
  t.after(() => poolA.stop());
  t.after(() => poolB.stop());
  const names = (pool) => pool.registry.list().map((d) => d.name).sort();
  assert.deepEqual([names(poolA), names(poolB)], [['blender', 'core', 'three'], ['blender', 'core', 'three']], '两个池都是内建的三个帧源');
  const driver = () => createIpcSourceDriver({ name: NAME, command: process.execPath, args: [PLUGIN, '--serve'], caps: CAPS, planRender });
  poolA.registry.register(driver());
  assert.equal(poolA.registry.resolveForShot({ source: NAME }, { lane: 'batch-spot' }).driver.name, NAME);
  assert.throws(() => poolB.registry.resolveForShot({ source: NAME }, { lane: 'batch-spot' }), coded('contract.unknown-source'), '池 A 登记的帧源，池 B 查不到（没起任何进程）');
  assert.equal(poolB.activeCount() + poolA.activeCount(), 0);
  // 池 B 自己登记同一个帧源；池 A 注销自己那一份，池 B 的不受影响
  poolB.registry.register(driver());
  poolA.registry.unregister(NAME);
  assert.throws(() => poolA.registry.resolveForShot({ source: NAME }, { lane: 'batch-spot' }), coded('contract.unknown-source'));
  assert.equal(poolB.registry.resolveForShot({ source: NAME }, { lane: 'batch-spot' }).driver.name, NAME, '池 A 注销之后池 B 照样查得到');
  assert.deepEqual([names(poolA), names(poolB)], [['blender', 'core', 'three'], ['blender', 'core', NAME, 'three']], '登记表各是各的');
  assert.deepEqual([await poolA.stop(), await poolB.stop()], [OK_STOP, OK_STOP]);
});

test('两个 sourcePool 并发用同一个驱动：停掉一个池不影响另一个池正在用的插件进程', { timeout: 60000 }, async (t) => {
  const registry = demoRegistry();
  const poolA = pipeline.sourcePool({ registry });
  const poolB = pipeline.sourcePool({ registry });
  t.after(() => poolA.stop());
  t.after(() => poolB.stop());
  const a = await poolA.get(NAME);
  const b = await poolB.get(NAME);
  assert.deepEqual([poolA.activeCount(), poolB.activeCount()], [1, 1], '两个池各起各的插件进程');
  const env = { tier: 'final', workspace: mkdtempSync(join(root, 'two-pools-')) };
  const input = { film: 'f_registry_pipeline', output: { size: SIZE, fps: '24/1' }, shot: { ...extShot, out: 1 } };
  const session = await b.open(input, env);
  assert.deepEqual(await poolA.stop(), OK_STOP);
  assert.equal(poolA.activeCount(), 0);
  await assert.rejects(a.open(input, env), coded('failure.source-worker'), '停了的池的句柄不再发请求');
  const frame = await session.render(0, {}, ['color', 'meta']);
  assert.deepEqual([frame.meta.shotFrame, frame.meta.source.id], [0, NAME], '另一个池的会话照常出帧');
  assert.equal(frame.layers.color.file, 'f0000/color.f32');
  await session.close();
  assert.deepEqual(await poolB.stop(), OK_STOP);
  assert.equal(poolB.activeCount(), 0);
});

test('自定义驱动显式给的执行器摘要进缓存键：换一版执行器就不命中旧帧；能力声明里的摘要优先', () => {
  const d1 = `sha256:${'1'.repeat(64)}`, d2 = `sha256:${'2'.repeat(64)}`;
  const shot = { ...extShot, source: 'ext.custom' };
  const film = filmOf([shot]);
  const lock = lockOf(['s01']);
  const inputsOf = (extra, capsDigest) => pipeline.buildShotCacheInputs({
    film, lock, shot, filmDir: join(root, 'custom'), tier: 'final',
    registry: mockRegistry('ext.custom', { start: () => ({}), caps: () => ({ id: 'ext.custom', determinism: 'hash-same-machine', final: { samples: 1 }, ...(capsDigest && { executorDigest: capsDigest }) }), ...extra }),
  });
  assert.equal(inputsOf({ executorDigest: d1 }).runtimeEnv.executorDigest, d1, '驱动自己写了静态摘要的进键');
  assert.equal(inputsOf({ executorDigest: d2 }).runtimeEnv.executorDigest, d2);
  assert.notEqual(keyOf(inputsOf({ executorDigest: d1 })), keyOf(inputsOf({ executorDigest: d2 })), '换一版执行器：键不同');
  assert.equal(keyOf(inputsOf({ executorDigest: d1 })), keyOf(inputsOf({ executorDigest: d1 })), '同一版执行器：键相同');
  assert.equal(inputsOf({ executorDigest: d1 }, d2).runtimeEnv.executorDigest, d2, '能力声明里的摘要优先于驱动的静态元数据');
  assert.equal(inputsOf({ executorDigest: d1 }, d2).runtimeEnv.executorDigest, inputsOf({}, d2).runtimeEnv.executorDigest, '此时静态的那个不进键');
  const none = inputsOf({});
  assert.equal(none.runtimeEnv.executorDigest, undefined, '两样都没有：不带执行器摘要，键和以前一样');
  assert.deepEqual(Object.keys(none.runtimeEnv), ['source', 'runtimeVersion', 'browserBuild', 'gpuBackend', 'driver']);
  // 内建的三个不受影响：three、blender 的 runtimeEnv 仍是五项，core 带的是它能力声明里的摘要
  const builtin = createBuiltinRegistry();
  const three = pipeline.buildShotCacheInputs({ film: filmOf([{ ...shot, source: 'three', renderer: undefined }]), lock, shot: { ...shot, source: 'three', renderer: undefined }, filmDir: join(root, 'builtin'), tier: 'final', registry: builtin });
  assert.equal(three.runtimeEnv.executorDigest, undefined);
  assert.equal(Object.keys(three.runtimeEnv).length, 5);
});

/** 包一层缓存，记下作废了哪些镜头版本（openShotCache 交回的对象是冻结的：拷一份，只换 invalidateShot） */
const recordingCache = (dir) => {
  const real = openShotCache(dir);
  const invalidated = [];
  return { invalidated, cache: { ...real, invalidateShot: (entry) => { invalidated.push(entry); return real.invalidateShot(entry); } } };
};

test('L2 重建缓存键用池里的注册表：登记在 pool.registry 的外部帧源插件，包围盒没过要作废这一版时查得到驱动', { timeout: 60000 }, async (t) => {
  const dir = join(root, 'l2-registry');
  const filmDir = join(dir, 'film');
  mkdirSync(join(filmDir, 'shots'), { recursive: true });
  // 只给 cache、不给 versions 的核验：每个镜头都真跑；这个镜头只有一帧，纯函数门跳过，包围盒没有样本（records 空）→ 作废当前键
  const shot = { ...extShot, out: 1 };
  const film = filmOf([shot]);
  const lock = lockOf(['s01']);
  const { cache, invalidated } = recordingCache(join(dir, 'deliver', '.shot-cache'));
  const pool = pipeline.sourcePool({ registry: demoRegistry() });
  t.after(() => pool.stop());
  const l2 = await pipeline.layerL2({ film, lock, filmDir, shots: film.shots, records: [], pool, scratch: join(dir, 'l2'), cache });
  assert.equal(l2.ok, false, '没有样本：包围盒核对不过');
  assert.deepEqual(l2.gates.map((g) => [g.shot, g.status]), [['s01', 'skipped']], '只有一帧：纯函数门跳过');
  assert.ok(l2.diagnostics.some((d) => /包围盒核对没过/.test(d.message)), JSON.stringify(l2.diagnostics));
  assert.deepEqual(invalidated.map((e) => [e.shotId, e.tier]), [['s01', 'final']], '作废了这一版终渲档的帧');
  // 单独给的 registry 优先于池里的：池里只有内建帧源也查得到这个插件
  const builtinPool = pipeline.sourcePool();
  t.after(() => builtinPool.stop());
  const explicit = await pipeline.layerL2({ film, lock, filmDir, shots: film.shots, records: [], pool: builtinPool, scratch: join(dir, 'l2'), cache, registry: demoRegistry() });
  assert.equal(explicit.ok, false, '没有样本：包围盒核对不过');
  assert.deepEqual(invalidated.map((e) => [e.shotId, e.tier]), [['s01', 'final'], ['s01', 'final']], '单独给 registry 也作废了这一版终渲档的帧');
  // 内建注册表里没有这个插件：不带 pool 时照样报 contract.unknown-source（不是裸 TypeError）
  await assert.rejects(pipeline.layerL2({ film, lock, filmDir, shots: film.shots, records: [], scratch: join(dir, 'l2'), cache }), coded('contract.unknown-source'));
});

test('L2 纯函数门没过要作废这一版：登记在 pool.registry 的外部帧源插件，核验交回诊断而不是报 contract.unknown-source 中止', { timeout: 60000 }, async (t) => {
  const dir = join(root, 'l2-gate');
  const filmDir = join(dir, 'film');
  mkdirSync(join(filmDir, 'shots'), { recursive: true });
  // 每开一次会话，颜色层都不一样的假帧源：顺序、乱序、单独三种出帧次序对不上，纯函数门必不过
  let opens = 0;
  const registry = mockRegistry('ext.flaky', {
    caps: () => ({ id: 'ext.flaky', determinism: 'hash-same-machine', final: { samples: 1 } }),
    start: () => ({
      open: async (input, env) => {
        const n = ++opens;
        return {
          render: async (frame) => {
            mkdirSync(env.workspace, { recursive: true });
            writeFileSync(join(env.workspace, 'c.f32'), new Float32Array([n, frame, 0, 0]));
            return { layers: { color: { file: 'c.f32' } } };
          },
          close: async () => {},
        };
      },
      stop: async () => OK_STOP,
    }),
  });
  const shot = { ...extShot, source: 'ext.flaky' };
  const film = filmOf([shot]);
  const lock = lockOf(['s01']);
  const { cache, invalidated } = recordingCache(join(dir, 'deliver', '.shot-cache'));
  const pool = pipeline.sourcePool({ registry });
  t.after(() => pool.stop());
  const l2 = await pipeline.layerL2({ film, lock, filmDir, shots: film.shots, records: [], pool, scratch: join(dir, 'l2'), cache });
  assert.deepEqual(l2.gates.map((g) => [g.shot, g.status, g.ok]), [['s01', 'fail', false]], '纯函数门没过');
  assert.ok(l2.diagnostics.some((d) => /纯函数门没过/.test(d.message)), JSON.stringify(l2.diagnostics));
  assert.deepEqual(invalidated.map((e) => [e.shotId, e.tier]), [['s01', 'final']], '没过门的这一版当场作废');
  assert.deepEqual(await pool.stop(), OK_STOP);
});

// 推理锁、负摘要进缓存键，却只有 renderPlan 的调用方知道：单独核验（只给 cache、不给 versions）重建缓存键时手里没有它们，重建出来的是不带的那一版
for (const [slug, what, context] of [['locks', '推理锁', { inferLocks: [CAS] }], ['payload', '负摘要', { payloadDigest: PAYLOAD }]]) {
  test(`单独核验的纯函数门没过：带${what}出的那一版照记录自带的 cacheEntry 作废，下一次带同一份${what}不再命中`, { timeout: 120000 }, async (t) => {
    const dir = join(root, `l2-locked-${slug}`);
    const filmDir = join(dir, 'film');
    mkdirSync(join(filmDir, 'shots'), { recursive: true });
    // 参考插件的包围盒在 96×54 上和独立核出的对不上 L2 的门槛，这一条照成片尺寸出图
    const film = filmOf([extShot], { output: { size: [640, 360], fps: '24/1', frames: extShot.out } }), lock = lockOf(['s01']);
    const { cache, invalidated } = recordingCache(join(dir, 'deliver', '.shot-cache'));
    // 参考插件带着这份上下文出两帧：进帧缓存的键带着它，记录自带的版本键也是它
    const render = (withContext = true) => {
      const pool = pipeline.sourcePool({ registry: demoRegistry() });
      t.after(() => pool.stop());
      return pipeline.renderPlan({ film, lock, filmDir, tier: 'final', plan: [{ shot: extShot, frames: [0, 1] }], outDir: join(dir, 'out'), pool, cache, ...recordingConvert(), ...(withContext ? context : {}) });
    };
    const first = await render();
    assert.equal(first.renderedFrames, 2);
    const keyedKey = first.records[0].cacheEntry.shotKey;
    assert.equal(keyedKey, first.versions.s01.entry.shotKey, `记录带的版本键就是带${what}的那一版`);
    // 不带再出一遍：这一版的键单独核验重建得出来
    const plain = await render(false);
    assert.equal(plain.renderedFrames, 2);
    const plainKey = plain.versions.s01.entry.shotKey;
    assert.notEqual(plainKey, keyedKey);
    // 每开一次会话颜色层都不一样的假帧源：纯函数门必不过。只给 cache、不给 versions（核验作业的接法）
    let opens = 0;
    const flaky = mockRegistry(NAME, {
      start: () => ({
        open: async (input, env) => ({
          render: async (frame) => {
            mkdirSync(env.workspace, { recursive: true });
            writeFileSync(join(env.workspace, 'c.f32'), new Float32Array([++opens, frame, 0, 0]));
            return { layers: { color: { file: 'c.f32' } } };
          },
          close: async () => {},
        }),
        stop: async () => OK_STOP,
      }),
    });
    const pool = pipeline.sourcePool({ registry: flaky });
    t.after(() => pool.stop());
    const l2 = await pipeline.layerL2({ film, lock, filmDir, shots: film.shots, records: first.records, pool, scratch: join(dir, 'l2'), cache, registry: demoRegistry() });
    assert.deepEqual([l2.ok, l2.bbox.ok, l2.gates.map((g) => [g.shot, g.ok])], [false, true, [['s01', false]]], '纯函数门没过、包围盒过了');
    assert.ok(invalidated.some((e) => e.shotId === 's01' && e.tier === 'final' && e.shotKey === keyedKey), `带${what}那一版照记录自带的 cacheEntry 作废：${JSON.stringify(invalidated)}`);
    assert.ok(invalidated.some((e) => e.shotId === 's01' && e.tier === 'final' && e.shotKey === plainKey), '重建得出来的那一版照旧作废');
    // 带同一份上下文再出帧：没过门的那一版没留在缓存里
    const second = await render();
    assert.deepEqual([second.renderedFrames, second.cachedFrames], [2, 0], '整版重渲');
    const plainAgain = await render(false);
    assert.deepEqual([plainAgain.renderedFrames, plainAgain.cachedFrames], [2, 0], '不带的那一版也照旧整版重渲');
  });
}

test('镜头条目和 renderer 里带的推理锁次序不影响缓存键：同一组锁的两种写法是同一版', () => {
  const registry = demoRegistry();
  const lock = lockOf(['s01']);
  const filmDir = join(root, 'order');
  const inputsOf = (patch, extra = {}) => pipeline.buildShotCacheInputs({ film: filmOf([{ ...extShot, ...patch }]), lock, shot: { ...extShot, ...patch }, filmDir, tier: 'final', registry, ...extra });
  const other = `cas://sha256/${'c'.repeat(64)}`;
  assert.equal(keyOf(inputsOf({ inferLocks: [CAS, other] })), keyOf(inputsOf({ inferLocks: [other, CAS] })), '镜头条目里的锁反序：同一个键');
  assert.notEqual(keyOf(inputsOf({ inferLocks: [CAS, other] })), keyOf(inputsOf({ inferLocks: [CAS] })), '少一把锁：键不同');
  const rendererOf = (inferLocks) => ({ renderer: { source: NAME, host: 'process', mode: 'native-code', inferLocks } });
  assert.equal(keyOf(inputsOf(rendererOf([CAS, other]))), keyOf(inputsOf(rendererOf([other, CAS]))), 'renderer 里的锁反序：同一个键');
  // 显式传的那一组本来就在键里排过序
  assert.equal(keyOf(inputsOf({}, { inferLocks: [CAS, other] })), keyOf(inputsOf({}, { inferLocks: [other, CAS] })));
});

test('缓存键只收生效的推理锁与负载摘要：条目里写 [] 和不写、写在条目或 renderer 里又被显式参数盖掉，都是同一个键', () => {
  const registry = demoRegistry();
  const lock = lockOf(['s01']);
  const filmDir = join(root, 'effective-locks');
  const inputsOf = (patch, extra = {}) => pipeline.buildShotCacheInputs({ film: filmOf([{ ...extShot, ...patch }]), lock, shot: { ...extShot, ...patch }, filmDir, tier: 'final', registry, ...extra });
  const otherLock = `cas://sha256/${'c'.repeat(64)}`;
  const otherPayload = `sha256:${'d'.repeat(64)}`;
  const rendererOf = (patch) => ({ renderer: { source: NAME, host: 'process', mode: 'native-code', ...patch } });
  // 写 [] 和不写是同一个键：生效的推理锁都是「没有」
  assert.equal(keyOf(inputsOf({ inferLocks: [] })), keyOf(inputsOf({})), '镜头条目里 inferLocks: [] 等于不写');
  assert.equal(keyOf(inputsOf(rendererOf({ inferLocks: [] }))), keyOf(inputsOf(rendererOf({}))), 'renderer 里 inferLocks: [] 等于不写');
  // 条目里写的那一份被显式参数盖掉：生效的是显式那一份，条目里原来写什么不影响键
  assert.equal(keyOf(inputsOf({ inferLocks: [otherLock] }, { inferLocks: [CAS] })), keyOf(inputsOf({}, { inferLocks: [CAS] })), '条目里的锁被作业级的盖掉');
  assert.equal(keyOf(inputsOf(rendererOf({ inferLocks: [otherLock] }), { inferLocks: [CAS] })), keyOf(inputsOf(rendererOf({}), { inferLocks: [CAS] })), 'renderer 里的锁被作业级的盖掉');
  // 负摘要同理
  assert.equal(keyOf(inputsOf({ payloadDigest: PAYLOAD })), keyOf(inputsOf({}, { payloadDigest: PAYLOAD })), '写在条目里的负摘要和作业级的同一份：同一个键');
  assert.equal(keyOf(inputsOf({ payloadDigest: otherPayload }, { payloadDigest: PAYLOAD })), keyOf(inputsOf({}, { payloadDigest: PAYLOAD })), '条目里的负摘要被作业级的盖掉');
  assert.equal(keyOf(inputsOf(rendererOf({ payloadDigest: otherPayload }), { payloadDigest: PAYLOAD })), keyOf(inputsOf(rendererOf({}), { payloadDigest: PAYLOAD })), 'renderer 里的负摘要被作业级的盖掉');
  // 生效值不同的照旧是不同的键
  assert.notEqual(keyOf(inputsOf({ inferLocks: [CAS] })), keyOf(inputsOf({})), '条目里带了锁、没有显式参数：生效的就是它，和不带锁不是一版');
  assert.notEqual(keyOf(inputsOf({ inferLocks: [CAS] })), keyOf(inputsOf({ inferLocks: [otherLock] })), '换一把锁不是一版');
  assert.notEqual(keyOf(inputsOf({ payloadDigest: PAYLOAD })), keyOf(inputsOf({})), '换了负摘要不是一版');
});

/** 外部插件可以交任意工作区相对路径的层文件（source/CONTRACT.md §3.3）：这里全用子目录里的自定义名字 */
const oddRegistry = () => mockRegistry('ext.odd', {
  caps: () => ({ id: 'ext.odd', determinism: 'hash-same-machine', final: { samples: 1 } }),
  planRender: () => ({ size: SIZE }),
  start: () => ({
    open: async (input, env) => ({
      render: async (frame) => {
        const [w, h] = input.output.size;
        const color = Buffer.alloc(w * h * 16);
        color.writeFloatLE(frame + 1, 0);
        const ids = Buffer.alloc(w * h * 4);
        ids.writeUInt32LE(frame + 1, 0);
        const depth = Buffer.alloc(w * h * 4);
        depth.writeFloatLE(0.5 + frame, 0);
        mkdirSync(join(env.workspace, `f${String(frame).padStart(4, '0')}`, 'c'), { recursive: true });
        mkdirSync(join(env.workspace, `f${String(frame).padStart(4, '0')}`, 'sub'), { recursive: true });
        const frameDir = join(env.workspace, `f${String(frame).padStart(4, '0')}`);
        writeFileSync(join(frameDir, 'c', 'px.bin'), color);
        writeFileSync(join(frameDir, 'sub', 'ids.bin'), ids);
        writeFileSync(join(frameDir, 'sub', 'z.bin'), depth);
        return {
          meta: { format: 'meta/0.1', shot: input.shot.id, frame, shotFrame: frame, size: [w, h], source: { id: 'ext.odd', tier: 'final' }, hash: { color: `sha256:${sha256(color)}` } },
          layers: { color: { file: `f${String(frame).padStart(4, '0')}/c/px.bin`, shape: [h, w, 4] }, objectId: { file: `f${String(frame).padStart(4, '0')}/sub/ids.bin`, shape: [h, w, 1] }, depth: { file: `f${String(frame).padStart(4, '0')}/sub/z.bin`, shape: [h, w, 1] } },
        };
      },
      close: async () => {},
    }),
    stop: async () => OK_STOP,
  }),
});

test('外部插件交自定义文件名的层：files 按通道名登记成规范名，转换、写帧缓存、二次命中还原全链路通', { timeout: 120000 }, async (t) => {
  const dir = join(root, 'odd-names');
  const filmDir = join(dir, 'film');
  mkdirSync(join(filmDir, 'shots'), { recursive: true });
  const shot = { ...extShot, source: 'ext.odd' };
  const film = filmOf([shot], { delivery: { layers: ['depth'] } });
  const lock = lockOf(['s01']);
  const cache = openShotCache(join(dir, 'deliver', '.shot-cache'));
  const plan = [{ shot, frames: [0, 1] }];
  // 转码只留写 EXR 的那一步（默认转换 convertShot 写的就是 frameExr；出预览 PNG 的那一步要 FFmpeg，不碰层，这里不跑）：
  // 和层文件的登记一样只认规范名：depth.f32、objectId.u32
  const exrs = new Map();
  const convert = async (records, _shot, opts) => {
    for (const rec of records) {
      assert.deepEqual(Object.keys(rec.files).sort(), ['depth.f32', 'objectId.u32'], '层文件按通道名登记');
      assert.equal(readFileSync(rec.files['depth.f32']).byteLength, SIZE[0] * SIZE[1] * 4);
      assert.equal(readFileSync(rec.files['objectId.u32']).byteLength, SIZE[0] * SIZE[1] * 4);
      exrs.set(rec, pipeline.frameExr(rec, { width: SIZE[0], height: SIZE[1], embed: opts.embed }));
    }
  };

  const pool = pipeline.sourcePool({ registry: oddRegistry() });
  t.after(() => pool.stop());
  const outDir = join(dir, 'job-1');
  const cold = await pipeline.renderPlan({ film, lock, filmDir, tier: 'final', plan, outDir, pool, cache, convert });
  assert.deepEqual([cold.renderedFrames, cold.cachedFrames], [2, 0]);
  for (const rec of cold.records) {
    const frameDir = join(outDir, 's01', 'layers', `f${String(rec.frame).padStart(4, '0')}`);
    assert.equal(real(rec.files['depth.f32']), real(join(frameDir, 'sub', 'z.bin')), '规范名指向插件自己交的那个文件');
    assert.equal(real(rec.files['objectId.u32']), real(join(frameDir, 'sub', 'ids.bin')));
    assert.equal(real(rec.color), real(join(frameDir, 'c', 'px.bin')));
    const channels = readExr(exrs.get(rec)).channels;
    assert.deepEqual(Object.keys(channels).sort(), ['A', 'B', 'G', 'R', 'depth.Z'], '默认转换把点名的 depth 层写进 EXR');
    assert.equal(channels['depth.Z'][0], Math.fround(0.5 + rec.frame), 'EXR 里的 depth.Z 就是插件那份 z.bin 里的数');
  }
  const coldDepth = cold.records.map((rec) => readFileSync(rec.files['depth.f32']));

  // 二次渲染：全命中，层按规范名还原
  const hotPool = pipeline.sourcePool({ registry: oddRegistry() });
  t.after(() => hotPool.stop());
  const outDir2 = join(dir, 'job-2');
  const hot = await pipeline.renderPlan({ film, lock, filmDir, tier: 'final', plan, outDir: outDir2, pool: hotPool, cache, convert });
  assert.deepEqual([hot.renderedFrames, hot.cachedFrames], [0, 2], '二次全部命中');
  assert.equal(hotPool.activeCount(), 0, '全命中不起帧源');
  assert.ok(hot.records.every((r) => r.cached === true));
  for (const [i, rec] of hot.records.entries()) {
    const sub = join(outDir2, 's01', 'layers', `cache-f${String(rec.frame).padStart(4, '0')}`);
    assert.equal(real(rec.files['depth.f32']), real(join(sub, 'depth.f32')));
    assert.equal(real(rec.files['objectId.u32']), real(join(sub, 'objectId.u32')));
    assert.equal(sha256(readFileSync(rec.files['depth.f32'])), sha256(coldDepth[i]), '还原的深度层和真渲的逐字节一样');
    assert.deepEqual(exrs.get(rec), exrs.get(cold.records[i]), '默认转换从还原的层写出的 EXR 和真渲那次逐字节相同');
  }
  assert.deepEqual(await pool.stop(), OK_STOP);
  assert.deepEqual(await hotPool.stop(), OK_STOP);
});

/** 交分灯组层和运动矢量的外部插件：层文件名是它自己定的（子目录里的 lamp.bin、mv.bin），层里的数每帧、每个分量都不一样 */
const litRegistry = () => mockRegistry('ext.lit', {
  caps: () => ({ id: 'ext.lit', determinism: 'hash-same-machine', final: { samples: 1 } }),
  planRender: () => ({ size: SIZE }),
  start: () => ({
    open: async (input, env) => ({
      render: async (frame) => {
        const [w, h] = input.output.size, n = w * h;
        const d = `f${String(frame).padStart(4, '0')}/sub`;
        const sub = join(env.workspace, d);
        mkdirSync(sub, { recursive: true });
        const color = Buffer.alloc(n * 16), ids = Buffer.alloc(n * 4), lamp = Buffer.alloc(n * 12), motion = Buffer.alloc(n * 8);
        color.writeFloatLE(frame + 1, 0);
        for (let i = 0; i < n; i++) {
          // lightgroup:key 的 R、G、B 和 motion 的 X、Y：带帧号和像素序号，几个分量各不相同
          lamp.writeFloatLE(frame + i / n, i * 12); lamp.writeFloatLE(i, i * 12 + 4); lamp.writeFloatLE(1 - frame, i * 12 + 8);
          motion.writeFloatLE(frame * 100 + i, i * 8); motion.writeFloatLE(-frame - i / n, i * 8 + 4);
        }
        const files = { color: ['px.bin', color], objectId: ['ids.bin', ids], 'lightgroup:key': ['lamp.bin', lamp], motion: ['mv.bin', motion] };
        for (const [, [name, bytes]] of Object.entries(files)) writeFileSync(join(sub, name), bytes);
        return {
          meta: { format: 'meta/0.1', shot: input.shot.id, frame, shotFrame: frame, size: [w, h], source: { id: 'ext.lit', tier: 'final' }, hash: { color: `sha256:${sha256(color)}` } },
          layers: {
            color: { file: `${d}/px.bin`, shape: [h, w, 4] }, objectId: { file: `${d}/ids.bin`, shape: [h, w, 1] },
            'lightgroup:key': { file: `${d}/lamp.bin`, shape: [h, w, 3] }, motion: { file: `${d}/mv.bin`, shape: [h, w, 2] },
          },
        };
      },
      close: async () => {},
    }),
    stop: async () => OK_STOP,
  }),
});
/** 点名的层的数：第 at 个像素在某一帧的 lightgroup:key.R/G/B、motion.X/Y（照插件写进层文件的算） */
const litPixel = (frame, at) => ({
  'lightgroup:key.R': frame + at / (SIZE[0] * SIZE[1]), 'lightgroup:key.G': at, 'lightgroup:key.B': 1 - frame,
  'motion.X': frame * 100 + at, 'motion.Y': -frame - at / (SIZE[0] * SIZE[1]),
});
/** 默认转换写出的这一帧的 EXR：通道名照契约写（分灯组带冒号），数就是层文件里那个帧、那个分量的 */
const checkLitExr = (rec, exrBytes) => {
  const channels = readExr(exrBytes).channels;
  assert.deepEqual(Object.keys(channels).sort(), ['A', 'B', 'G', 'R', 'lightgroup:key.B', 'lightgroup:key.G', 'lightgroup:key.R', 'motion.X', 'motion.Y'], 'EXR 里有点名的两层的每个分量');
  const at = Math.floor((SIZE[0] * SIZE[1]) / 3);
  for (const [name, value] of Object.entries(litPixel(rec.frame, at))) {
    assert.equal(channels[name].length, SIZE[0] * SIZE[1], `${name} 是一个平面`);
    assert.equal(channels[name][at], Math.fround(value), `${name} 第 ${at} 个像素是层文件里那个分量的数`);
  }
};

test('分灯组、运动矢量这类 3.1 登记的层从外部插件交来：规范名不带冒号，默认转换写进 EXR，帧缓存二次命中还原', { timeout: 120000 }, async (t) => {
  const dir = join(root, 'odd-lightgroup');
  const filmDir = join(dir, 'film');
  mkdirSync(join(filmDir, 'shots'), { recursive: true });
  const shot = { ...extShot, source: 'ext.lit' };
  const film = filmOf([shot], { delivery: { layers: ['lightgroup:key', 'motion'] } });
  const lock = lockOf(['s01']);
  const cache = openShotCache(join(dir, 'deliver', '.shot-cache'));
  // 转码只留写 EXR 的那一步：默认转换 convertShot 写的就是 frameExr；出预览 PNG 的那一步要 FFmpeg，不碰层，这里不跑
  const convert = async (records, _shot, opts) => { for (const rec of records) rec.exrBytes = pipeline.frameExr(rec, { width: SIZE[0], height: SIZE[1], embed: opts.embed }); };
  const plan = [{ shot, frames: [0, 1] }];

  const pool = pipeline.sourcePool({ registry: litRegistry() });
  t.after(() => pool.stop());
  const outDir = join(dir, 'job-1');
  const cold = await pipeline.renderPlan({ film, lock, filmDir, tier: 'final', plan, outDir, pool, cache, convert });
  assert.deepEqual([cold.renderedFrames, cold.cachedFrames], [2, 0]);
  for (const rec of cold.records) {
    assert.deepEqual(Object.keys(rec.files).sort(), ['lightgroup-key.f32', 'motion.f32', 'objectId.u32'], '层文件按通道名登记，分灯组的冒号换成连字符');
    assert.ok(Object.keys(rec.files).every((name) => name === basename(name) && !name.includes(':')), '规范名是单段、不带冒号的文件名');
    // 规范名还原缓存时就是文件名：Windows 的文件名不收冒号，照 core-render write_passes 的写法换成连字符
    const sub = join(outDir, 's01', 'layers', `f${String(rec.frame).padStart(4, '0')}`, 'sub');
    assert.equal(real(rec.files['lightgroup-key.f32']), real(join(sub, 'lamp.bin')), '规范名指向插件自己交的那个文件');
    assert.equal(real(rec.files['motion.f32']), real(join(sub, 'mv.bin')));
    checkLitExr(rec, rec.exrBytes);
  }
  assert.deepEqual(await pool.stop(), OK_STOP);

  // 二次：全命中。还原的层按规范名落盘、和真渲的逐字节一样，默认转换从还原的层写出的 EXR 和真渲那次逐字节相同
  const hotPool = pipeline.sourcePool({ registry: litRegistry() });
  t.after(() => hotPool.stop());
  const outDir2 = join(dir, 'job-2');
  const hot = await pipeline.renderPlan({ film, lock, filmDir, tier: 'final', plan, outDir: outDir2, pool: hotPool, cache, convert });
  assert.deepEqual([hot.renderedFrames, hot.cachedFrames], [0, 2], '二次全部命中');
  assert.equal(hotPool.activeCount(), 0, '全命中不起帧源');
  for (const [i, rec] of hot.records.entries()) {
    assert.equal(rec.cached, true);
    const sub = join(outDir2, 's01', 'layers', `cache-f${String(rec.frame).padStart(4, '0')}`);
    assert.equal(real(rec.files['lightgroup-key.f32']), real(join(sub, 'lightgroup-key.f32')), '还原的层文件名就是规范名');
    assert.equal(real(rec.files['motion.f32']), real(join(sub, 'motion.f32')));
    for (const name of Object.keys(cold.records[i].files)) assert.equal(sha256(readFileSync(rec.files[name])), sha256(readFileSync(cold.records[i].files[name])), `${name} 还原的逐字节一样`);
    checkLitExr(rec, rec.exrBytes);
    assert.deepEqual(rec.exrBytes, cold.records[i].exrBytes, '默认转换从还原的层写出的 EXR 和真渲那次逐字节相同');
  }
  assert.deepEqual(await hotPool.stop(), OK_STOP);
});

test('默认转换点名了一帧没有的层、或者不在 3.1 登记表里的通道：报 contract.bad-value，不漏原生 TypeError', () => {
  const dir = join(root, 'exr-no-layer');
  mkdirSync(dir, { recursive: true });
  const color = join(dir, 'color.f32');
  writeFileSync(color, Buffer.alloc(SIZE[0] * SIZE[1] * 16));
  const [w, h] = SIZE;
  // 什么层都没有的一帧：点名的层取不到
  assert.throws(() => pipeline.frameExr({ frame: 0, color, files: {} }, { width: w, height: h, embed: ['depth'] }), coded('contract.bad-value'));
  // 不在登记表里的通道名：没有层布局可按
  const bogus = join(dir, 'bogus.f32');
  writeFileSync(bogus, Buffer.alloc(w * h * 4));
  assert.throws(() => pipeline.frameExr({ frame: 0, color, files: { 'bogus.f32': bogus } }, { width: w, height: h, embed: ['bogus'] }), coded('contract.bad-value'));
  // 层文件的大小和分量数对不上
  const short = join(dir, 'motion.f32');
  writeFileSync(short, Buffer.alloc(w * h * 4));
  assert.throws(() => pipeline.frameExr({ frame: 0, color, files: { 'motion.f32': short } }, { width: w, height: h, embed: ['motion'] }), coded('contract.bad-value'));
});

/** 编号层交了两个分量（id 加覆盖率）的假驱动：契约里带覆盖率的装法待定，出片链路和核验按每像素一个 u32 读编号 */
const wideIdRegistry = () => mockRegistry('ext.wide', {
  caps: () => ({ id: 'ext.wide', determinism: 'hash-same-machine', final: { samples: 1 } }),
  planRender: () => ({ size: SIZE }),
  start: () => ({
    open: async (input, env) => ({
      render: async (frame) => {
        const [w, h] = input.output.size, color = Buffer.alloc(w * h * 16), sub = `f${String(frame).padStart(4, '0')}`;
        mkdirSync(join(env.workspace, sub), { recursive: true });
        writeFileSync(join(env.workspace, sub, 'color.f32'), color);
        writeFileSync(join(env.workspace, sub, 'objectId.u32'), Buffer.alloc(w * h * 8));
        return {
          meta: { format: 'meta/0.1', shot: input.shot.id, frame, shotFrame: frame, size: [w, h], source: { id: 'ext.wide', tier: 'final' }, hash: { color: `sha256:${sha256(color)}` } },
          layers: { color: { file: `${sub}/color.f32`, shape: [h, w, 4] }, objectId: { file: `${sub}/objectId.u32`, shape: [h, w, 2], components: ['id', 'coverage'] } },
        };
      },
      close: async () => {},
    }),
    stop: async () => OK_STOP,
  }),
});

test('回包的编号层交了两个分量（id 加覆盖率）：出片链路报 contract.bad-value，不按每像素一个 u32 误读，不入帧缓存', { timeout: 60000 }, async (t) => {
  const dir = join(root, 'wide-ids');
  const filmDir = join(dir, 'film');
  mkdirSync(join(filmDir, 'shots'), { recursive: true });
  const shot = { ...extShot, source: 'ext.wide' };
  const film = filmOf([shot]);
  const cache = openShotCache(join(dir, 'deliver', '.shot-cache'));
  const pool = pipeline.sourcePool({ registry: wideIdRegistry() });
  t.after(() => pool.stop());
  const outDir = join(dir, 'job-1');
  const render = () => pipeline.renderPlan({ film, lock: lockOf(['s01']), filmDir, tier: 'final', plan: [{ shot, frames: [0] }], outDir, pool, cache, convert: recordingConvert().convert });
  const wide = (e) => coded('contract.bad-value')(e) && /编号层只带 id 一个分量/.test(e.message);
  await assert.rejects(render(), wide);
  // 没进缓存：同样的请求再来一次还是去问帧源，照样拒
  await assert.rejects(render(), wide);
  assert.equal(pool.renders.s01, 2);
  assert.deepEqual(readdirSync(join(outDir, 's01', 'layers')), ['f0000'], '只有帧源写的那一份层文件，没有从缓存还原的');
  assert.equal(pool.activeCount(), 1, '帧源还开着，池停的时候收掉');
  assert.deepEqual(await pool.stop(), OK_STOP);
  assert.equal(pool.activeCount(), 0);
});
