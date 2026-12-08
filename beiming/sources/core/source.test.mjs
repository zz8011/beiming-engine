// 核心帧源接口（source.mjs、caps.mjs）的测试：能力声明过帧源接口契约；成片档被拒；开着快门的 render 把快门交给内核、交出 motion 层；一次 render 的元数据过每帧元数据契约、
// 层引用与帧源核对记录过帧源接口契约（F1、F17、F21、F27 等）；从 Blender 导出的场景包（BEIMING_CORE_TEST_PACKS）经帧源出一帧，
// 每个通道的文件字节数对、有限、不全为同一个值，编号都在实体清单里；一致性探针（probe.mjs）七项都过。
// 要渲染程序与显卡的几条：BEIMING_CHASSIS_E2E=1 时现编、渲不出来算失败；否则只用编好的那份，没有或渲不出来就跳过。
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { processIsAlive } from '../../jobs/watchdog.mjs';
import { boxOfIds, iou } from '../../kernel/conformance/compare.mjs';
import { loadContracts } from '../../kernel/contracts/validate.mjs';
import { caps } from './caps.mjs';
import { OUT, PRESETS, buildRenderer, sourceKey } from './chassis/build.mjs';
import { IDENTITY, MOVING, glb, movingPack, platesPack, translate, writePack } from './chassis/scenepack.mjs';
import { runProbe } from './probe.mjs';
import { STOP_CLOSE_GRACE_MS, admitBudget, planRender, startSource } from './source.mjs';

export const BEIMING_TEST_SERIAL = 'stop() 等进程退出的上界按墙钟计时，和别的测试同时跑会互相挤占处理器';

const E2E = process.env.BEIMING_CHASSIS_E2E === '1';
const EXE = process.platform === 'win32' ? '.exe' : '';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-core-source-'));
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));
const { validate } = await loadContracts();
const ok = (v) => assert.deepEqual({ schemaErrors: v.schemaErrors, violations: v.violations }, { schemaErrors: [], violations: {} });
const sha = (file) => `sha256:${createHash('sha256').update(fs.readFileSync(file)).digest('hex')}`;
const ALL = ['meta', 'color', 'depth', 'objectId', 'normal', 'denoiseAlbedo', 'denoiseNormal'];

let n = 0;
const fresh = (name) => { const d = path.join(TMP, `${name}${n++}`); fs.mkdirSync(d); return d; };
const shotOf = (entry, extra = {}) => ({ id: 's01', in: 0, out: 1, source: 'core', host: 'offscreen', mode: 'build-script', entry, colorRef: 'scene', seed: 7, ...extra });
const inputOf = (entry, size = [64, 36], extra) => ({ film: 'core-test', output: { size, fps: '24/1' }, shot: shotOf(entry, extra) });
const envOf = (tier = 'draft') => ({ lock: null, tier, workspace: fresh('ws'), filmDir: TMP });
const codeOf = async (p) => { try { await p; return null; } catch (e) { return e.code ?? e.message; } };

function renderer(t) {
  if (E2E) return buildRenderer().bin;
  const bin = path.join(OUT, 'bin', `core-render-${sourceKey([])}${EXE}`);
  if (fs.existsSync(bin)) return bin;
  t.skip('没有编好的渲染程序（设 BEIMING_CHASSIS_E2E=1 现编）');
  return null;
}
/** 渲一次；渲不出来（没有显卡）时 E2E 算失败，否则跳过 */
async function rendered(t, session, f, opts, want) {
  try { return await session.render(f, opts, want); } catch (e) {
    if (E2E || e.code) throw e;
    t.skip(`渲不出来（多半是没有显卡）：${e.message.split('\n').at(-1)}`);
    return null;
  }
}

test('能力声明：过帧源接口契约的结构定义与判定函数（含 F10、F15、F22、F29），落在登记表 core 一项之内', () => {
  const c = caps('0123456789abcdef');
  ok(validate(c));
  assert.equal(c.outputs.motion?.type, 'f32', 'motion 内核出、帧源交');
  for (const n of ['diffuseDirect', 'diffuseIndirect', 'glossyDirect', 'glossyIndirect', 'transmissionDirect', 'transmissionIndirect', 'emission', 'environment']) {
    assert.equal(c.outputs[n]?.type, 'f32', `${n} 是可选的光路通道，内核交得出，照登记表写 f32`);
  }
  assert.equal(c.motionBlur.mode, 'native');
});

test('要了光路通道才出那几层：交回的层引用照登记表的分量，颜色与不要光路通道时逐位相同', async (t) => {
  const bin = renderer(t);
  if (!bin) return;
  const dir = fresh('plates-lp');
  writePack(dir, platesPack());
  const src = await startSource({ bin });
  t.after(src.stop);
  const env = envOf(), s = await src.open(inputOf(dir, [64, 36], { tiers: { draft: { samples: 8, scale: 1 } } }), env);
  const plain = await rendered(t, s, 0, {}, ['color']);
  if (!plain) return;
  const lp = await s.render(0, {}, ['color', 'diffuseDirect', 'environment']);
  assert.deepEqual(Object.keys(plain.layers), ['color']);
  assert.deepEqual(Object.keys(lp.layers), ['color', 'diffuseDirect', 'environment']);
  assert.deepEqual(lp.layers.diffuseDirect.components, ['R', 'G', 'B']);
  assert.equal(lp.layers.color.hash, plain.layers.color.hash, '要了光路通道，颜色层变了');
  assert.equal(fs.existsSync(path.join(env.workspace, path.dirname(plain.layers.color.file), 'diffuseDirect.f32')), false, '没要光路通道却出了它的文件');
});

test('成片档被拒：env.tier 是 final 时 open 报带码的错，信息里有「还没过门」；没要渲染程序就拒', async () => {
  const src = await startSource({ bin: path.join(TMP, 'no-such-renderer') });
  const e = await src.open(inputOf('pack'), envOf('final')).then(() => null, (x) => x);
  assert.equal(e?.code, 'contract.unsupported-mode');
  assert.match(e.message, /还没过门/);
});

test('生效的快门照这次调用 → 锁文件 → 镜头条目取，交给内核；子帧采样数哪里都没写时不交（内核每个颜色样本一个时刻）；快门角 0 配多个子帧报 contract.shutter-conflict；没声明的输出报 contract.unsupported-output', () => {
  const c = caps('x'), shot = shotOf('pack');
  const code = (f) => { try { f(); return null; } catch (e) { return e.code; } };
  const plan = (s, opts, locked = {}) => planRender(c, s, [64, 36], 'draft', opts, ['color', 'motion'], locked);
  assert.deepEqual([plan(shot, { shutter: { angleDeg: 90, samples: 3 } })].map((p) => [p.angleDeg, p.shutterSamples]), [[90, 3]]);
  assert.deepEqual([plan(shotOf('pack', { shutter: { angleDeg: 180 } }), {})].map((p) => [p.angleDeg, p.shutterSamples]), [[180, undefined]]);
  assert.deepEqual([plan(shotOf('pack', { shutter: { angleDeg: 180, samples: 2 } }), {}, { shutterSamples: 5 })].map((p) => [p.angleDeg, p.shutterSamples]), [[180, 5]], '锁文件的子帧采样数顶替镜头条目的');
  assert.equal(plan(shot, {}).shutterSamples, undefined, '快门角 0 不交子帧采样数');
  assert.equal(code(() => planRender(c, shot, [64, 36], 'draft', { shutter: { angleDeg: 0, samples: 2 } }, ['color'], {})), 'contract.shutter-conflict');
  assert.equal(code(() => planRender(c, shot, [64, 36], 'draft', { shutter: { angleDeg: 90, samples: 0 } }, ['color'], {})), 'usage.bad-argument');
  assert.equal(code(() => planRender(c, shot, [64, 36], 'draft', { shutter: { angleDeg: 90, samples: 25 } }, ['color'], {})), 'contract.unsupported-option', '时刻比草稿档的 24 个样本多，交不出');
  assert.equal(planRender(c, shot, [64, 36], 'draft', { shutter: { angleDeg: 90, samples: 24 } }, ['color'], {}).shutterSamples, 24);
  // 快门位置：这次调用 → 镜头条目，都没写是 start；不是三个词之一报 usage.bad-argument
  assert.equal(plan(shot, { shutter: { angleDeg: 90, samples: 3 } }).position, 'start');
  assert.equal(plan(shotOf('pack', { shutter: { angleDeg: 180, position: 'center' } }), {}).position, 'center');
  assert.equal(plan(shotOf('pack', { shutter: { angleDeg: 180, position: 'center' } }), { shutter: { angleDeg: 90, samples: 2, position: 'end' } }).position, 'end');
  assert.equal(plan(shotOf('pack', { shutter: { angleDeg: 180, position: 'center' } }), { shutter: { angleDeg: 90, samples: 2 } }).position, 'center', '这次调用没写位置时照镜头条目的');
  assert.equal(code(() => plan(shot, { shutter: { angleDeg: 90, samples: 2, position: 'middle' } })), 'usage.bad-argument');
  assert.equal(code(() => planRender(c, shot, [64, 36], 'draft', {}, ['color', 'lightgroup:key'], {})), 'contract.unsupported-output');
  assert.equal(code(() => planRender(c, shot, [64, 36], 'draft', { scale: 2 }, ['color'], {})), 'usage.bad-argument');
  assert.deepEqual(planRender(c, shot, [64, 36], 'draft', {}, ['color'], {}).size, [32, 18], '草稿档默认缩放 0.5');
});

test('两块错开的板经帧源接口出一帧：元数据过每帧元数据契约（renderer 是 core），层引用与帧源核对记录过帧源接口契约', async (t) => {
  const bin = renderer(t);
  if (!bin) return;
  const dir = fresh('plates');
  writePack(dir, platesPack());
  const src = await startSource({ bin });
  t.after(src.stop);
  const [w, h] = [64, 36], env = envOf(), input = inputOf(dir, [w, h], { tiers: { draft: { samples: 8, scale: 1 } } });
  const s = await src.open(input, env);
  const r = await rendered(t, s, 0, {}, ALL);
  if (!r) return;
  // 每帧元数据
  assert.equal(r.meta.source.renderer, 'core');
  ok(validate(r.meta));
  const metaOnly = await s.render(0, {}, ['meta']);
  ok(validate(metaOnly.meta));
  assert.deepEqual(metaOnly.layers, {});
  const metaRow = (call, m, color) => ({
    call, shotFrame: 0, tier: 'draft', metas: 1, metaBytes: Buffer.byteLength(JSON.stringify(m)), metaFilm: m.film, metaShot: m.shot, metaFps: m.fps, metaFrame: m.frame,
    metaShotFrame: m.shotFrame, metaSeed: m.seed, metaSize: m.size, metaTier: m.source.tier, metaSourceId: m.source.id,
    ...(color ? { colorFileHash: sha(path.join(env.workspace, color.file)), colorShape: color.shape, metaHashColor: m.hash.color } : {}),
  });
  ok(validate({ format: 'meta-check/0.1', film: input.film, shot: 's01', start: 0, seed: 7, fps: '24/1', source: 'core', renders: [metaRow(0, r.meta, r.layers.color), metaRow(1, metaOnly.meta)] }));
  // 层引用：每个单独过结构定义与 F21；核对记录里由测试自己重算哈希与字节数
  for (const ref of Object.values(r.layers)) ok(validate(ref, 'source', 'layer-ref.schema.json'));
  const layerRefs = Object.entries(r.layers).map(([output, ref]) => {
    const file = path.join(env.workspace, ref.file);
    return { output, shape: ref.shape, hash: ref.hash, fileHash: sha(file), fileBytes: fs.statSync(file).size };
  });
  const manifest = s.manifest();
  ok(validate(manifest, 'source', 'manifest.schema.json'));
  const q = await s.query(0, { kind: 'bbox3d', of: ['front'] });
  ok(validate(q, 'source', 'query-result.schema.json'));
  const opened = (extra) => ({ hasLock: false, hasSeed: true, usesCards: false, usesAssets: false, host: 'offscreen', mode: 'build-script', ...extra });
  const call = async (want, opts = {}) => {
    try {
      const x = await s.render(0, opts, want);
      return { status: 'ok', meta: Boolean(x.meta), layers: Object.keys(x.layers), metaShutterAngleDeg: x.meta.camera.shutterAngleDeg };
    } catch (e) { return { status: 'error', code: e.code }; }
  };
  const rec = {
    format: 'source-check/0.1', shot: 's01', caps: src.caps(), scenePack: true, manifest,
    opens: [
      opened({ status: 'ok' }),
      opened({ host: 'page', status: 'error', code: await codeOf(src.open(inputOf(dir, [w, h], { host: 'page' }), envOf())) }),
      opened({ hasSeed: false, status: 'error', code: await codeOf(src.open(inputOf(dir, [w, h], { seed: undefined }), envOf())) }),
    ],
    renders: [
      { shotFrame: 0, want: ALL, shutterAngleDeg: 0, size: [w, h], status: 'ok', meta: true, layers: Object.keys(r.layers), layerRefs, metaShutterAngleDeg: r.meta.camera.shutterAngleDeg, colorRef: r.meta.colorRef, shotColorRef: 'scene' },
      { shotFrame: 0, want: ['meta'], shutterAngleDeg: 0, size: [w, h], ...(await call(['meta'])) },
      { shotFrame: 0, want: ['color', 'motion'], shutterAngleDeg: 0, ...(await call(['color', 'motion'])) },
      { shotFrame: 0, want: ['color'], shutterAngleDeg: 0, shutterSamples: 2, ...(await call(['color'], { shutter: { angleDeg: 0, samples: 2 } })) },
      // 只有一帧的包开不了快门：窗口要下一行的状态
      { shotFrame: 0, want: ['color'], shutterAngleDeg: 90, shutterSamples: 1, ...(await call(['color'], { shutter: { angleDeg: 90, samples: 1 } })) },
    ],
    queries: [
      { kind: 'bbox3d', status: 'ok', total: 1, returned: q.items.length },
      { kind: 'intersect', status: 'ok', total: 0, returned: (await s.query(0, { kind: 'intersect', of: ['front'], against: ['back'] })).items.length },
      { kind: 'contact', status: 'error', code: await codeOf(s.query(0, { kind: 'contact', of: ['front'], against: ['back'] })) },
    ],
    badArgs: [
      { call: 'render', arg: 'f', status: 'error', code: await codeOf(s.render(1, {}, ['color'])) },
      { call: 'render', arg: 'want', status: 'error', code: await codeOf(s.render(0, {}, ['color', 'color'])) },
      { call: 'query', arg: 'f', status: 'error', code: await codeOf(s.query(-1, { kind: 'bbox3d', of: ['front'] })) },
    ],
    metaEntities: [{ shotFrame: 0, entities: r.meta.entities.map(({ id, name, class: c }) => ({ id, name, class: c })) }],
  };
  assert.deepEqual([rec.renders[2].status, rec.renders[2].layers], ['ok', ['color', 'motion']]);
  assert.equal(rec.renders[4].code, 'usage.bad-argument');
  ok(validate(rec));
  await s.close();
});

/** 两个 0.8 m 见方的闭合方块（八个顶点共用，十二个三角形朝外）：第 0 帧右边的方块往左后穿进左边的 0.2 m，第 1 帧挪开；相机在正前方 4 m */
function cubesPack() {
  const h = 0.4, at = [[-h, -h, -h], [h, -h, -h], [h, h, -h], [-h, h, -h], [-h, -h, h], [h, -h, h], [h, h, h], [-h, h, h]];
  const cube = (name) => ({
    name, positions: at.flat(), normals: at.flatMap((p) => p.map((v) => v / Math.hypot(...p))),
    indices: [0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 2, 3, 7, 2, 7, 6, 1, 2, 6, 1, 6, 5, 0, 4, 7, 0, 7, 3],
  });
  const meshes = [cube('left'), cube('right')];
  const right = [translate(0.3, 0, 0.3), translate(0.9, 0, 0.3)];
  return {
    manifest: {
      format: 'scene-pack/0.1', id: 'pack:test-cubes@1', units: { meter: 1, up: 'Y', hand: 'right' },
      geometry: { file: 'geometry.glb', meshes: meshes.map((m) => ({ name: m.name, tris: 12, attrs: ['position', 'cornerNormal'] })) },
      instances: { file: 'instances.u32', shape: [2, 4], names: ['left', 'right'], class: ['prop', 'prop'] },
      materials: ['left', 'right'].map((name) => ({ name, closure: 'surface', params: { baseColor: [0.6, 0.6, 0.6], metallic: 0, roughness: 0.8 } })),
      lights: [{ name: 'sun', type: 'sun', dir: [0.3, 0.8, 0.5].map((x) => x / Math.hypot(0.3, 0.8, 0.5)), irradiance: 3, color: [1, 1, 1], visibleToCamera: false }],
      world: { color: [0.2, 0.2, 0.25], visibleToCamera: true },
      camera: { type: 'persp', near: 0.05, far: 50 },
      frames: {
        count: 2,
        instances: { file: 'frames/instances.f32', shape: [2, 2, 16], fields: ['mat16'] },
        camera: { file: 'frames/camera.f32', shape: [2, 17], fields: ['mat16', 'fovY'] },
        lights: { file: 'frames/lights.f32', shape: [2, 1, 16], fields: ['mat16'] },
      },
      source: { exporter: 'chassis/scenepack@0.1', blender: '5.2.3', sha256: '0'.repeat(64) },
    },
    meshes,
    rows: [[0, 0, 1, 0], [1, 1, 2, 0]],
    tables: { instances: right.flatMap((r) => [...translate(-0.3, 0, 0), ...r]), camera: [0, 1].flatMap(() => [...translate(0, 0, 4), 0.6]), lights: [...IDENTITY, ...IDENTITY] },
  };
}

test('穿插查询照场景包的网格答：方块穿进去 0.2 m 报这一对，容差以内、挪开以后不报；有角色的实体在出了像素的帧上算可见比例（单独渲派生包），元数据过契约', async (t) => {
  const bin = renderer(t);
  if (!bin) return;
  const dir = fresh('cubes');
  writePack(dir, cubesPack());
  const src = await startSource({ bin });
  t.after(src.stop);
  const env = envOf(), s = await src.open(inputOf(dir, [384, 216], { out: 2, roles: { hero: 'left', mustSee: ['right'] }, tiers: { draft: { samples: 4, scale: 1 } } }), env);
  const r = await rendered(t, s, 0, {}, ['meta', 'color']);
  if (!r) return;
  ok(validate(r.meta));
  const by = Object.fromEntries(r.meta.entities.map((e) => [e.name, e]));
  assert.deepEqual([by.left.role, by.right.role], ['hero', 'mustSee']);
  // 右边的方块在前、没被挡；左边的被它挡掉四分之一上下（透视算出来约 0.74；可见比例在四分之一分辨率 96×54 上数）
  assert.equal(by.right.visible, 1);
  assert.ok(by.left.visible > 0.6 && by.left.visible < 0.9, `左边方块的可见比例 ${by.left.visible}`);
  const metaOnly = await s.render(0, {}, ['meta']);
  ok(validate(metaOnly.meta));
  assert.ok(metaOnly.meta.entities.every((e) => e.visible === null && e.role), '只要元数据的帧不算可见比例，角色照写');
  const q = await s.query(0, { kind: 'intersect', of: ['left'], against: ['right'] });
  ok(validate(q, 'source', 'query-result.schema.json'));
  assert.deepEqual(q.items.map((i) => [i.a, i.b, i.unit]), [['left', 'right', 'm']]);
  // 左边方块 x 的右界 0.1 与右边方块 x 的左界 −0.1 之间：两边表面的采样点离对方表面最远 0.2 m（GLB 里是单精度，差在 1e-6 以内）
  assert.ok(Math.abs(q.items[0].value - 0.2) < 1e-6, `穿插深度 ${q.items[0].value}`);
  assert.deepEqual((await s.query(0, { kind: 'intersect', of: ['left', 'right'], tol: 0.25 })).items, []);
  assert.deepEqual((await s.query(1, { kind: 'intersect', of: ['left', 'right'] })).items, []);
  await s.close();
});

test('变形的板经帧源出帧：元数据的包围盒与场景查询照这一帧的变形顶点（场景包契约 5.13），和编号层对得上；GLB 里网格的次序与清单不同也按名字对', async (t) => {
  const bin = renderer(t);
  if (!bin) return;
  const dir = fresh('deform');
  // 实例矩阵不动，第 1 帧板的四个顶点沿 x 挪 0.9 m：大半落在几何文件里那块板的包围盒之外
  const spec = movingPack({ count: 2, board: () => IDENTITY, camera: () => translate(0, 0, 3), deform: (k) => translate(0.9 * k, 0, 0) });
  // GLB 里网格的次序和清单反着，墙多一个没用到的顶点（两个网格顶点数不同）：内核按名字找网格，帧源也得按名字
  spec.meshes[1] = { ...spec.meshes[1], positions: [...spec.meshes[1].positions, 0, 0, MOVING.wallAt], normals: [...spec.meshes[1].normals, 0, 0, 1] };
  writePack(dir, spec);
  fs.writeFileSync(path.join(dir, spec.manifest.geometry.file), glb([...spec.meshes].reverse()));
  const src = await startSource({ bin });
  t.after(src.stop);
  const [w, h] = [64, 36], env = envOf(), input = inputOf(dir, [w, h], { out: 2, tiers: { draft: { samples: 4, scale: 1 } } });
  const s = await src.open(input, env);
  const r = await rendered(t, s, 1, {}, ['meta', 'color', 'objectId']);
  if (!r) return;
  const b = fs.readFileSync(path.join(env.workspace, r.layers.objectId.file));
  const ids = new Uint32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
  const board = r.meta.entities.find((e) => e.name === 'board');
  const fromIds = boxOfIds(w, h, ids, [board.id]);
  assert.ok(fromIds, '编号层里看得到板');
  assert.ok(iou(fromIds, board.bbox2d) >= 0.95, `元数据的包围盒 ${board.bbox2d} 对编号层的 ${fromIds}`);
  // 场景查询：第 1 帧板的 x 范围是 [-0.6 + 0.9, 0.6 + 0.9]
  const { items: [q] } = await s.query(1, { kind: 'bbox3d', of: ['board'] });
  assert.ok(Math.abs(q.at[0] - 0.3) < 1e-6 && Math.abs(q.at[3] - 1.5) < 1e-6, `场景查询的 x 范围 ${q.at[0]}..${q.at[3]}`);
});

test('开着快门经帧源出一帧：快门交给内核，颜色与 motion 层和直接调渲染程序出的逐字节相同；元数据记生效的快门角，层引用与核对记录过帧源接口契约', async (t) => {
  const bin = renderer(t);
  if (!bin) return;
  const dir = fresh('moving');
  writePack(dir, movingPack({ count: 3, board: (k) => translate(0.05 * k, 0, -0.1 * k), camera: () => translate(0, 0, 3) }));
  const src = await startSource({ bin });
  t.after(src.stop);
  const [w, h] = [64, 36], env = envOf(), input = inputOf(dir, [w, h], { out: 3, shutter: { angleDeg: 180 }, tiers: { draft: { samples: 8, scale: 1 } } });
  const s = await src.open(input, env);
  const r = await rendered(t, s, 1, { shutter: { angleDeg: 180, samples: 4 } }, ['meta', 'color', 'motion']);
  if (!r) return;
  assert.equal(r.meta.camera.shutterAngleDeg, 180);
  assert.deepEqual([r.layers.motion.shape, r.layers.motion.components], [[h, w, 2], ['X', 'Y']]);
  ok(validate(r.meta));
  const out = fresh('direct');
  const direct = spawnSync(bin, ['render-pack', dir, '--frame', '1', '--spp', '8', '--width', String(w), '--height', String(h), '--no-denoise', '-o', path.join(out, 'o.png'), '--passes', out, '--presets', PRESETS, '--shutter-angle', '180', '--shutter-samples', '4'], { env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'THREERT_HWRT')), THREERT_SEED: '7' }, encoding: 'utf8' });
  assert.equal(direct.status, 0, direct.stderr);
  for (const name of ['color', 'motion']) assert.equal(r.layers[name].hash, sha(path.join(out, `${name}.f32`)), `${name} 层和直接调渲染程序的不同`);
  const motion = new Float32Array(fs.readFileSync(path.join(out, 'motion.f32')).buffer);
  assert.ok(motion.some((v) => Math.abs(v) > 0.1), 'motion 层全是 0：板在动');
  // 镜头条目的快门（子帧采样数不写，内核每个颜色样本一个时刻）；最后一帧开着快门要读包外的状态，报 usage.bad-argument
  const shotLevel = await s.render(1, {}, ['meta', 'color']);
  assert.equal(shotLevel.meta.camera.shutterAngleDeg, 180);
  assert.notEqual(shotLevel.layers.color.hash, r.layers.color.hash, '子帧采样数不同，画面应不同');
  assert.equal(await codeOf(s.render(2, {}, ['color'])), 'usage.bad-argument');
  // 快门位置交给内核：以帧起点为中心与直接调渲染程序带 --shutter-position center 的逐字节相同、与从帧起点打开的不同；以帧起点为中心的
  // 快门渲第 0 帧窗口伸到镜头之前，报 usage.bad-argument
  const centered = await rendered(t, s, 1, { shutter: { angleDeg: 180, samples: 4, position: 'center' } }, ['color', 'motion']);
  if (!centered) return;
  const out2 = fresh('direct-center');
  const direct2 = spawnSync(bin, ['render-pack', dir, '--frame', '1', '--spp', '8', '--width', String(w), '--height', String(h), '--no-denoise', '-o', path.join(out2, 'o.png'), '--passes', out2, '--presets', PRESETS, '--shutter-angle', '180', '--shutter-samples', '4', '--shutter-position', 'center'], { env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'THREERT_HWRT')), THREERT_SEED: '7' }, encoding: 'utf8' });
  assert.equal(direct2.status, 0, direct2.stderr);
  for (const name of ['color', 'motion']) assert.equal(centered.layers[name].hash, sha(path.join(out2, `${name}.f32`)), `以帧起点为中心的 ${name} 层和直接调渲染程序的不同`);
  assert.notEqual(centered.layers.color.hash, r.layers.color.hash, '快门位置不同，画面应不同');
  assert.equal(await codeOf(s.render(0, { shutter: { angleDeg: 180, samples: 4, position: 'center' } }, ['color'])), 'usage.bad-argument');
  // 只要元数据（不调内核）也一样报错
  assert.equal(await codeOf(s.render(0, { shutter: { angleDeg: 180, samples: 1, position: 'end' } }, ['meta'])), 'usage.bad-argument');
  const layerRefs = Object.entries(r.layers).map(([output, ref]) => {
    const file = path.join(env.workspace, ref.file);
    return { output, shape: ref.shape, hash: ref.hash, fileHash: sha(file), fileBytes: fs.statSync(file).size };
  });
  ok(validate({
    format: 'source-check/0.1', shot: 's01', caps: src.caps(), scenePack: true, manifest: s.manifest(),
    opens: [{ hasLock: false, hasSeed: true, usesCards: false, usesAssets: false, host: 'offscreen', mode: 'build-script', status: 'ok' }],
    renders: [{ shotFrame: 1, want: ['meta', 'color', 'motion'], shutterAngleDeg: 180, shutterSamples: 4, size: [w, h], status: 'ok', meta: true, layers: Object.keys(r.layers), layerRefs, metaShutterAngleDeg: r.meta.camera.shutterAngleDeg, colorRef: r.meta.colorRef, shotColorRef: 'scene' }],
    metaEntities: [{ shotFrame: 1, entities: r.meta.entities.map(({ id, name, class: c }) => ({ id, name, class: c })) }],
  }));
  await s.close();
});

test('镜头种子进内核：同一个种子两遍逐字节相同、外层的 THREERT_SEED 改不了它；换种子 color 层变、depth 层不变', async (t) => {
  const bin = renderer(t);
  if (!bin) return;
  const dir = fresh('seed');
  writePack(dir, platesPack());
  const src = await startSource({ bin });
  t.after(src.stop);
  const once = async (seed, outer) => {
    const saved = process.env.THREERT_SEED;
    if (outer === undefined) delete process.env.THREERT_SEED; else process.env.THREERT_SEED = outer;
    try {
      const env = envOf(), s = await src.open(inputOf(dir, [64, 36], { seed, tiers: { draft: { samples: 8, scale: 1 } } }), env);
      const r = await rendered(t, s, 0, {}, ['color', 'depth']);
      await s.close();
      return r && { seed: r.meta.seed, color: r.layers.color.hash, depth: r.layers.depth.hash };
    } finally { if (saved === undefined) delete process.env.THREERT_SEED; else process.env.THREERT_SEED = saved; }
  };
  const a = await once(7);
  if (!a) return;
  const b = await once(7, '99'), c = await once(99);
  assert.deepEqual(b, a, '同一个镜头种子两遍（第二遍外层设了 THREERT_SEED）逐字节相同');
  assert.equal(c.seed, 99);
  assert.notEqual(c.color, a.color, '换镜头种子 color 层要变');
  assert.equal(c.depth, a.depth, '换镜头种子 depth 层不变（辅助样本不取随机数）');
});

test('从 Blender 导出的场景包（BEIMING_CORE_TEST_PACKS）经帧源接口各出一帧：每个通道字节数对、有限、不全为同一个值，编号都在实体清单里', async (t) => {
  const list = (process.env.BEIMING_CORE_TEST_PACKS ?? '').split(path.delimiter).filter(Boolean);
  if (!list.length) { t.skip('没设 BEIMING_CORE_TEST_PACKS'); return; }
  const bin = renderer(t);
  if (!bin) return;
  const src = await startSource({ bin });
  t.after(src.stop);
  for (const pack of list) {
    const env = envOf(), s = await src.open(inputOf(pack, [320, 180], { tiers: { draft: { samples: 16, scale: 1 } } }), env);
    const r = await rendered(t, s, 0, {}, ALL);
    if (!r) return;
    ok(validate(r.meta));
    const ids = new Set(s.manifest().entities.map((e) => e.id));
    const dir = path.join(env.workspace, path.dirname(r.layers.color.file));
    const read = (file) => { const b = fs.readFileSync(path.join(dir, file)); return file.endsWith('.u32') ? new Uint32Array(b.buffer, b.byteOffset, b.byteLength / 4) : new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4); };
    const files = [...Object.entries(r.layers).map(([name, ref]) => [name, path.basename(ref.file), ref.shape]), ['objectId.coverage', 'objectId.coverage.f32', [180, 320, 1]]];
    for (const [name, file, shape] of files) {
      const v = read(file);
      assert.equal(v.length * 4, shape.reduce((a, b) => a * b, 4), `${path.basename(pack)} 的 ${name} 字节数`);
      assert.ok(v.every(Number.isFinite), `${path.basename(pack)} 的 ${name} 有非有限数`);
      assert.ok(v.some((x) => x !== v[0]), `${path.basename(pack)} 的 ${name} 全是同一个值`);
    }
    const seen = [...new Set(read('objectId.u32'))].filter((x) => x !== 0);
    assert.ok(seen.length > 0 && seen.every((x) => ids.has(x)), `${path.basename(pack)} 的编号 ${seen.filter((x) => !ids.has(x))} 不在实体清单里`);
    for (const e of r.meta.entities) assert.ok(ids.has(e.id), `元数据里的实体 ${e.name} 不在实体清单里`);
    t.diagnostic(`${path.basename(pack)}：画面里 ${seen.length} 个实体，清单里 ${ids.size} 个，元数据 ${JSON.stringify(r.meta).length} 字节`);
  }
});

test('一致性探针：七项（颜色线性度、深度、编号与元数据、法线、相机约定、乱序、重复两遍）都过 evaluateSourceConformance', async (t) => {
  const bin = renderer(t);
  if (!bin) return;
  // 本进程名下还活着的常驻渲染进程（core-render serve，帧源以 --pack-only 起）：探针起的两个帧源跑完都要停掉，不留着占显卡的上下文与显存
  const serving = () => (process.platform === 'win32' ? [] : spawnSync('pgrep', ['-P', String(process.pid), '-f', ' serve (--pack-only )?--presets '], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean));
  const before = serving();
  let out;
  try { out = await runProbe({ bin, machine: process.platform }); } catch (e) {
    if (E2E || e.code) throw e;
    t.skip(`渲不出来（多半是没有显卡）：${e.message.split('\n').at(-1)}`);
    return;
  }
  assert.deepEqual(serving().filter((pid) => !before.includes(pid)), [], '探针跑完还留着常驻渲染进程');
  for (const row of out.report.rows) t.diagnostic(`${row.id} ${row.status} ${JSON.stringify(row.measured)}`);
  t.diagnostic(`确定性：${JSON.stringify(out.determinism)}`);
  assert.equal(out.report.ok, true, JSON.stringify(out.report.rows.filter((r) => r.status !== 'pass')));
  assert.deepEqual(out.report.rows.map((r) => r.status), Array(7).fill('pass'));
});

function cli(bin, args, { seed, jobs } = {}) {
  const { THREERT_HWRT: _h, THREERT_SEED: _s, ...env } = process.env;
  if (seed !== undefined) env.THREERT_SEED = String(seed);
  const r = spawnSync(bin, [...args, '--presets', PRESETS], {
    encoding: 'utf8', env, input: jobs?.map((job) => JSON.stringify(job)).join('\n'), timeout: 120_000,
  });
  assert.equal(r.status, 0, r.stderr || String(r.error));
  return r.stdout.trim().split('\n').map((line) => JSON.parse(line));
}

function coldFrame(bin, pack, frame, seed, out, width = 64, height = 36, spp = 8) {
  return cli(bin, ['render-pack', pack, '--frame', String(frame), '--width', String(width), '--height', String(height),
    '--spp', String(spp), '--no-denoise', '--light-paths', '--passes', out, '-o', path.join(out, 'preview.png')], { seed })[0];
}

test('场景包重新导出、切帧和换种子后，常驻帧源的所有层、通道声明与 PNG 的 sha256 都与冷启相同', async (t) => {
  const bin = renderer(t);
  if (!bin) return;
  const dir = fresh('moving'), count = 3;
  const exportPack = (x) => writePack(dir, movingPack({ count, board: (k) => translate(x + k / 8, 0, 0), camera: () => translate(0, 0, 3) }));
  exportPack(0);
  const src = await startSource({ bin });
  t.after(src.stop);
  for (const [seed, frames] of [[7, [0, 1, 2]], [99, [1]], [7, [1]]]) {
    const env = envOf(), s = await src.open(inputOf(dir, [64, 36], { out: count, seed }), env);
    for (const frame of frames) {
      const r = await rendered(t, s, frame, { scale: 1, samples: 8 }, [...ALL, 'diffuseDirect']);
      if (!r) return;
      const warm = path.dirname(path.join(env.workspace, r.layers.color.file)), cold = fresh('cold');
      coldFrame(bin, dir, frame, seed, cold);
      const hashes = (d) => Object.fromEntries(fs.readdirSync(d).map((name) => [name, sha(path.join(d, name))]));
      assert.deepEqual(hashes(warm), hashes(cold), `第 ${frame} 帧、种子 ${seed}`);
      if (frame === 0) {
        fs.renameSync(dir, dir + '-saved');
        try { await assert.rejects(s.render(0, {}, ['color']), { code: 'contract.bad-value' }); }
        finally { fs.renameSync(dir + '-saved', dir); }
      }
    }
    await s.close();
    if (seed === 99) exportPack(0.5); // 清单字节相同，只改实例表。
  }
});

test('一次 serve 接受多帧 pack-info，坏包返回带码的错，后续请求仍由同一进程回答', (t) => {
  const bin = renderer(t);
  if (!bin) return;
  const dir = fresh('batched');
  writePack(dir, movingPack({ count: 3, board: (k) => translate(k / 8, 0, 0), camera: () => translate(0, 0, 3) }));
  const frames = [2, 0, 2];
  const [hello, bad, good] = cli(bin, ['serve'], { jobs: [
    { id: 'bad', op: 'render-pack', pack: path.join(dir, 'missing') },
    { id: 'good', op: 'pack-info', pack: dir, frames },
  ] });
  assert.equal(hello.ready, true);
  assert.deepEqual([bad.id, bad.ok, bad.error.code, bad.error.at], ['bad', false, 'contract.bad-value', '']);
  assert.ok(bad.error.message);
  assert.deepEqual([good.id, good.ok], ['good', true]);
  const stats = ({ timings_ms: _t, ...fields }) => fields;
  const rows = cli(bin, ['pack-info', dir, '--frames', frames.join(',')]);
  assert.deepEqual(rows.map(stats), frames.map((f) => stats(cli(bin, ['pack-info', dir, '--frame', String(f)])[0])));
  assert.deepEqual(good.info.map(stats), rows.map(stats));
});

test('真渲染进程到点退出后，新作业仍能渲出一帧', { timeout: 120_000 }, async (t) => {
  const bin = renderer(t);
  if (!bin) return;
  const dir = fresh('timeout-render');
  writePack(dir, platesPack());
  const victim = await startSource({ bin, maxWallMs: 2000 });
  t.after(victim.stop);
  const error = await victim.open(inputOf(dir), envOf())
    .then((s) => s.render(0, { samples: 2 ** 30 }, ['color'])).then(() => null, (e) => e);
  if (!E2E && error?.message.includes('no GPU adapter')) return t.skip(error.message);
  assert.equal(error?.code, 'timeout.budget', error?.message);
  assert.ok(error.killed.length && error.killed.every((pid) => !processIsAlive(pid)));
  assert.deepEqual(error.survivors, []);
  const src = await startSource({ bin });
  t.after(src.stop);
  const s = await src.open(inputOf(dir), envOf());
  assert.match((await s.render(0, {}, ['color'])).meta.hash.color, /^sha256:/);
});

test('外部场景包连续五帧：冷启与常驻的总耗时、各帧 upload_ms', (t) => {
  const dirs = (process.env.BEIMING_CORE_TEST_PACKS ?? '').split(path.delimiter).filter(Boolean);
  if (!dirs.length) return t.skip('未测量：没设 BEIMING_CORE_TEST_PACKS');
  const pack = dirs.find((d) => JSON.parse(fs.readFileSync(path.join(d, 'pack.json'))).frames.count >= 5);
  if (!pack) return t.skip('未测量：场景包都不足五帧');
  const bin = renderer(t);
  if (!bin) return;
  const gpu = spawnSync(bin, ['info'], { encoding: 'utf8' });
  if (gpu.status !== 0 && !E2E) return t.skip(gpu.stderr);
  assert.equal(gpu.status, 0, gpu.stderr);
  const jobs = Array.from({ length: 5 }, (_, frame) => {
    const passes = fresh('warm5');
    return { id: frame, op: 'render-pack', pack, frame, seed: 7, width: 320, height: 180, spp: 8,
      passes, out: path.join(passes, 'preview.png'), denoise: false, lightPaths: true };
  });
  const coldDirs = jobs.map(() => fresh('cold5'));
  const start = performance.now();
  const cold = jobs.map((j) => coldFrame(bin, pack, j.frame, j.seed, coldDirs[j.frame], j.width, j.height, j.spp));
  const mid = performance.now();
  const [, ...replies] = cli(bin, ['serve'], { jobs });
  const end = performance.now();
  assert.deepEqual(replies.map((r) => r.ok), jobs.map(() => true));
  assert.ok(replies.slice(1).every((r) => r.stats.timings_ms.gpu_init_ms === 0));
  t.diagnostic(JSON.stringify({ pack: path.basename(pack), width: 320, height: 180, spp: 8,
    cold: { total_ms: mid - start, upload_ms: cold.map((s) => s.timings_ms.upload_ms) },
    serve: { total_ms: end - mid, upload_ms: replies.map((r) => r.stats.timings_ms.upload_ms) } }));
});

/** 占管道的进程在渲染进程被宿主收尸之后，接着占住输出管道的毫秒数 */
const HOLD_MS = 1500;

/** 可控的常驻进程：用同一个进程号识别复用，把挂住、崩溃与显卡速度解耦。 */
function fakeServe() {
  const bin = path.join(fresh('worker'), 'core-render');
  // 占管道的进程（包里有 leak 标记时起）：不在渲染进程的进程树里，看门狗收不到它
  fs.writeFileSync(path.join(path.dirname(bin), 'hold-pipes'), `
const fs = require('node:fs'), { spawn } = require('node:child_process');
const [renderPid, marker, stage] = process.argv.slice(2);
// stage 是 leak（占 HOLD_MS 毫秒就放）或 leak-forever（一直占着不放）
// 现在还是渲染进程的直接子进程；另起一个自己顶上、自己退出，顶上的那个改认 1 号进程
if (stage !== 'hold') {
  fs.writeFileSync(marker + '.pid', String(spawn(process.execPath, [__filename, renderPid, marker, 'hold'], { stdio: ['ignore', 'inherit', 'inherit'] }).pid));
  process.exit(0);
}
const alive = () => { try { process.kill(Number(renderPid), 0); return true; } catch { return false; } };
const poll = () => {
  // 没人收尸时它是僵尸，kill(pid, 0) 照样算活着：宿主收了尸，退出事件才算送到了
  if (!alive()) {
    if (fs.readFileSync(marker + '.mode', 'utf8') === 'leak-forever') return setInterval(() => {}, 1000);
    fs.writeFileSync(marker + '.released', '');
    return setTimeout(() => process.exit(0), ${HOLD_MS});
  }
  setTimeout(poll, 20);
};
poll();
`);
  fs.writeFileSync(bin, `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const [cmd, dir] = process.argv.slice(2);
if (cmd === 'pack-info') {
  const frames = process.argv[process.argv.indexOf('--frames') + 1];
  fs.appendFileSync(path.join(dir, 'calls'), frames + '\\n');
  for (const f of frames.split(',')) console.log(JSON.stringify({ frame: +f, triangles: +f + 1 }));
  process.exit(0);
}
if (cmd !== 'serve' || process.env.THREERT_SEED || process.env.THREERT_HWRT) process.exit(9);
console.log(JSON.stringify({ ready: true }));
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, op, pack, passes, width, height } = JSON.parse(line);
  const answer = (v) => console.log(JSON.stringify({ id, ok: true, ...v }));
  if (!fs.existsSync(pack)) return answer({ ok: false, error: { code: 'contract.bad-value', at: '', message: '包目录打不开' } });
  if (op === 'pack-info') return answer({ info: [{ frames: 1 }] });
  if (fs.existsSync(path.join(pack, 'crash'))) process.exit(11);
  const leak = ['leak', 'leak-forever'].find((mark) => fs.existsSync(path.join(pack, mark)));
  if (leak) {
    process.on('SIGTERM', () => {});
    fs.writeFileSync(path.join(pack, 'pids'), JSON.stringify([process.pid]));
    fs.writeFileSync(path.join(pack, 'holder.mode'), leak);
    require('node:child_process').spawn(process.execPath, [path.join(__dirname, 'hold-pipes'), String(process.pid), path.join(pack, 'holder')], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] });
    return;
  }
  if (fs.existsSync(path.join(pack, 'hang'))) {
    process.on('SIGTERM', () => {});
    const kid = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    fs.writeFileSync(path.join(pack, 'pids'), JSON.stringify([process.pid, kid.pid]));
    return;
  }
  fs.writeFileSync(path.join(passes, 'color.f32'), Buffer.alloc(width * height * 16));
  answer({ stats: { adapter: String(process.pid), triangles: 4, timings_ms: {} } });
});
`, { mode: 0o755 });
  return bin;
}

test('准入按包合并镜头和重复帧，后面的帧超限仍报原镜头与帧号', { skip: process.platform === 'win32' }, () => {
  const dir = fresh('admit'), bin = fakeServe();
  const check = (maxTriangles) => admitBudget({ tier: 'draft', filmDir: TMP, bin, budget: { maxTriangles, spp: 24, maxWallMs: 1000 },
    shots: [{ shot: shotOf(dir), frames: [2, 0] }, { shot: shotOf(path.join(dir, 'pack.json'), { id: 's02' }), frames: [2, 4] }] });
  assert.deepEqual(check(5), { triangles: 5, samples: 24 });
  assert.equal(fs.readFileSync(path.join(dir, 'calls'), 'utf8'), '2,0,4\n');
  assert.throws(() => check(4), (e) => e.code === 'contract.over-budget' && e.message.includes('s02 第 4 帧'));
});

test('墙钟预算到点杀整棵树，新作业能出帧；坏包保留进程，崩溃后下次渲染重起，stop 收尾', { skip: process.platform === 'win32', timeout: 15_000 }, async (t) => {
  const bin = fakeServe(), dir = fresh('deadline'), input = inputOf(dir);
  writePack(dir, platesPack());
  fs.writeFileSync(path.join(dir, 'hang'), '');
  const limited = await startSource({ bin, maxWallMs: 1200 });
  t.after(limited.stop);
  const old = await limited.open(input, envOf());
  await assert.rejects(old.render(0, {}, ['color']), { code: 'timeout.budget' });
  const pids = JSON.parse(fs.readFileSync(path.join(dir, 'pids')));
  assert.ok(pids.every((pid) => !processIsAlive(pid)), '渲染进程与孙进程都已退出');
  fs.unlinkSync(path.join(dir, 'hang'));

  const src = await startSource({ bin });
  t.after(src.stop);
  const s = await src.open(input, envOf());
  const pid = async () => Number((await s.render(0, {}, ['color'])).meta.source.gpu);
  const first = await pid();
  await assert.rejects(src.open(inputOf(path.join(dir, 'missing')), envOf()), { code: 'contract.bad-value' });
  assert.equal(await pid(), first);
  fs.writeFileSync(path.join(dir, 'crash'), '');
  await assert.rejects(s.render(0, {}, ['color']), /11/);
  fs.unlinkSync(path.join(dir, 'crash'));
  const next = await pid();
  assert.notEqual(next, first);
  await src.stop();
  assert.equal(processIsAlive(next), false);
});

test('墙钟预算到点后渲染进程退了、输出管道还被别的进程占着：stop 等管道关了再结算 timeout.budget，事件循环不等空', { skip: process.platform === 'win32', timeout: 15_000 }, async (t) => {
  const bin = fakeServe(), dir = fresh('leaky-pipes'), marker = path.join(dir, 'holder');
  writePack(dir, platesPack());
  fs.writeFileSync(path.join(dir, 'leak'), '');
  const limited = await startSource({ bin, maxWallMs: 2000 });
  t.after(limited.stop);
  t.after(() => {
    // 断言没走到、渲染进程还活着的异常路径上，别把占管道的进程留在机器上
    if (!fs.existsSync(`${marker}.released`) && fs.existsSync(`${marker}.pid`)) {
      try { process.kill(Number(fs.readFileSync(`${marker}.pid`, 'utf8')), 'SIGKILL'); } catch { /* 已经退出 */ }
    }
  });
  const session = await limited.open(inputOf(dir), envOf());
  await assert.rejects(session.render(0, {}, ['color']), { code: 'timeout.budget' });
  assert.ok(fs.existsSync(`${marker}.released`), '结算之前等到了占管道的进程退出，管道已经关了');
  assert.equal(processIsAlive(JSON.parse(fs.readFileSync(path.join(dir, 'pids'), 'utf8'))[0]), false, '渲染进程早就退了');
});

test('输出管道被一直占着：stop 等到宽限期就收掉管道、放开进程句柄，不挂着宿主；宽限期出值域报 usage.bad-argument', { skip: process.platform === 'win32', timeout: 15_000 }, async (t) => {
  const bin = fakeServe(), dir = fresh('stuck-pipes'), marker = path.join(dir, 'holder');
  writePack(dir, platesPack());
  fs.writeFileSync(path.join(dir, 'leak-forever'), '');
  for (const bad of [0, 1.5, Infinity, '5', 2 ** 31]) {
    await assert.rejects(startSource({ bin, stopGraceMs: bad }), (e) => e.code === 'usage.bad-argument', `stopGraceMs ${String(bad)}`);
  }
  assert.equal(STOP_CLOSE_GRACE_MS, 5000);
  // 渲染进程被预算杀掉之后，别的进程接着占着输出管道不放：close 永远等不到
  const src = await startSource({ bin, maxWallMs: 2000, stopGraceMs: 400 });
  t.after(() => {
    // 占管道的进程不自己退出：测试收尾时收掉它
    if (fs.existsSync(`${marker}.pid`)) {
      try { process.kill(Number(fs.readFileSync(`${marker}.pid`, 'utf8')), 'SIGKILL'); } catch { /* 已经退出 */ }
    }
  });
  const session = await src.open(inputOf(dir), envOf());
  const started = performance.now();
  await assert.rejects(session.render(0, {}, ['color']), { code: 'timeout.budget' }, '结算之前 stop 有界地返回了，预算照报');
  assert.ok(performance.now() - started < 12_000, '没等到占管道的进程退出');
  assert.equal(fs.existsSync(`${marker}.released`), false, '占管道的进程一直占着，没有放');
  assert.equal(processIsAlive(Number(fs.readFileSync(`${marker}.pid`, 'utf8'))), true, '占管道的进程还活着：宿主没等它，也没误杀它');
  // 再 stop 一次同样有界地返回
  const again = performance.now();
  await src.stop();
  assert.ok(performance.now() - again < 4000);
});
