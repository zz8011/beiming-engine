// 绘制流程（不碰浏览器的那部分）：处理器画面几何替身 + 程序化后端，在纯 Node 里跑完整条流程。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { meshBounds } from '../../engine/form/bvh.js';
import { buildAtlasGuide } from '../../engine/paint/atlas-project.js';
import { CliError, sha256 } from '../../core/foundation/cli.mjs';
import { decodePng } from '../../core/foundation/png.mjs';
import { estimatePaintMemory, runPaint } from '../../tools/paint/cli.mjs';
import { checkProvenance } from '../../tools/paint/lib/provenance.mjs';
import { createProvider, proceduralPaint } from '../../tools/paint/lib/provider.mjs';
import { openSession, sessionDone } from '../../tools/paint/lib/session.mjs';
import { cubeMesh } from './fixtures/cube.mjs';
import { cpuScreens } from './fixtures/screens.mjs';

const inputs = { mesh: 'cube', backend: 'procedural', workflow: null, prompt: '', negative: '', seed: 1, views: 8, viewSize: 64, atlasSize: 64 };
const createdAt = '2026-12-07T00:00:00.000Z';
const mesh = cubeMesh();

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paint-pipeline-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function open(t, dir) {
  const session = openSession(dir, { inputs, mesh: { file: 'cube.glb', bytes: 0 }, createdAt });
  t.after(() => session.release());
  return session;
}

async function paintOnce(t, dir, { provider = createProvider({ backend: 'procedural' }), model = mesh, signal, memoryLimit } = {}) {
  const session = open(t, dir);
  const r = await runPaint({ mesh: model, renderScreen: cpuScreens(model), provider, session, signal, memoryLimit });
  return { session, r };
}

const read = (dir, name) => fs.readFileSync(path.join(dir, name));

test('完整跑一遍：8 个视角都画、覆盖率够、产物和溯源齐全', async t => {
  const dir = tempDir(t);
  const { session, r } = await paintOnce(t, dir);
  assert.equal(r.views, 8);
  assert.equal(r.painted, 8);
  assert.equal(r.reused, 0);
  assert.equal(r.aigc, false);
  assert.ok(r.coverage >= 0.95, `覆盖率 ${r.coverage}`);
  assert.deepEqual(session.data.plan.waves, [[0], [1], [2], [3], [4], [5], [6], [7]]);
  assert.deepEqual(session.data.plan.parent, [-1, 0, 1, 2, 0, 1, 4, 6]);
  assert.deepEqual(r.outputs.map(o => o.path), ['atlas.png', 'provenance.json', 'projection.json']);
  assert.deepEqual(checkProvenance(JSON.parse(read(dir, 'provenance.json'))), []);
  assert.equal(session.data.partial, false);
  assert.ok(!fs.existsSync(path.join(dir, 'views', 'atlas.png')));
});

test('投射质检记录：每个视角一条、干净的输入判通过、补洞填上的纹素不算已绘制', async t => {
  const dir = tempDir(t);
  const { r } = await paintOnce(t, dir);
  const record = JSON.parse(read(dir, 'projection.json'));
  assert.equal(record.version, 1);
  // 漏投一个视角，这里就少一条
  assert.deepEqual(record.gate.views.map(v => v.view), [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(record.gate.decision, 'accept');
  assert.deepEqual(record.gate.outlierViews, []);
  for (const v of record.gate.views) {
    assert.equal(v.decision, 'accept', `视角 ${v.view}`);
    assert.ok(v.observed > 1000 && v.carved <= v.observed, `视角 ${v.view} 观测 ${v.observed}、溢色 ${v.carved}`);
  }
  assert.equal(record.critic.verdict, 'pass');
  assert.deepEqual(r.projection, { decision: 'accept', score: record.critic.score, verdict: 'pass' });
  // 贴图上的洞会被补上；已绘制比例只数真被某个视角看到的纹素，和命令报的覆盖率是同一个数（小于 1）
  assert.equal(record.critic.metrics.coverage, r.coverage);
  assert.ok(r.coverage < 1);
  assert.ok(record.critic.metrics.seamEdges > 0 && Number.isFinite(record.critic.metrics.seamContrast));
  assert.ok(record.validation.support > 0 && record.validation.support <= 1, `复核覆盖 ${record.validation.support}`);
  assert.ok(record.validation.mae >= 0 && record.validation.mae < 8, `复核色差 ${record.validation.mae}`);
});

test('放行判定：一个视角画坏了，判为离群并降权，坏颜色不进贴图，结论写进记录', async t => {
  const dir = tempDir(t);
  const base = createProvider({ backend: 'procedural' });
  const spoiled = { ...base, paint(input, signal) {
    const r = base.paint(input, signal);
    if (input.viewId === 3) for (let i = 0; i < r.rgba.length; i += 4) if (r.rgba[i + 3]) r.rgba.set([255, 0, 255], i);
    return r;
  } };
  const { r } = await paintOnce(t, dir, { provider: spoiled });
  const record = JSON.parse(read(dir, 'projection.json'));
  assert.deepEqual(record.gate.outlierViews, [3]);
  // 命令不重画：离群直接交给人，不标「重画」
  assert.equal(record.gate.decision, 'escalate');
  assert.deepEqual(record.gate.views.map(v => v.decision), ['accept', 'accept', 'accept', 'escalate', 'accept', 'accept', 'accept', 'accept']);
  assert.equal(record.critic.verdict, 'needs-repair');
  assert.equal(r.projection.decision, 'escalate');
  assert.equal(r.projection.verdict, 'needs-repair');
  const guide = buildAtlasGuide(mesh, { size: 64 }).pages[0];
  const atlas = decodePng(read(dir, 'atlas.png'));
  let magenta = 0;
  for (let p = 0; p < guide.label.length; p++) {
    if (guide.label[p] && atlas.data[4 * p] > 200 && atlas.data[4 * p + 1] < 80 && atlas.data[4 * p + 2] > 200) magenta++;
  }
  assert.equal(magenta, 0);
});

test('参考图：有父视角的视角拿到的是父视角刚画好的那张图，没有父视角的不带', async t => {
  const dir = tempDir(t);
  const base = createProvider({ backend: 'procedural' });
  const refs = new Map(), made = new Map();
  const spy = { ...base, paint(input, signal) {
    refs.set(input.viewId, input.ref);
    const r = base.paint(input, signal);
    made.set(input.viewId, { width: input.screen.width, height: input.screen.height, rgba: Buffer.from(r.rgba) });
    return r;
  } };
  const { session } = await paintOnce(t, dir, { provider: spy });
  const { parent } = session.data.plan;
  assert.ok(parent.some(p => p >= 0) && parent.some(p => p < 0));
  for (let v = 0; v < parent.length; v++) {
    const ref = refs.get(v);
    if (parent[v] < 0) { assert.equal(ref, null, `视角 ${v}`); continue; }
    const want = made.get(parent[v]);
    assert.equal(ref.width, want.width, `视角 ${v}`);
    assert.equal(ref.height, want.height, `视角 ${v}`);
    assert.ok(Buffer.from(ref.rgba).equals(want.rgba), `视角 ${v} 的参考图不是视角 ${parent[v]} 的图`);
  }
});

test('内存不够：出第一张图之前就按用法错误停下，不记规划、不出图', async t => {
  const dir = tempDir(t);
  const base = createProvider({ backend: 'procedural' });
  let calls = 0;
  const counted = { ...base, paint(input, signal) { calls++; return base.paint(input, signal); } };
  const session = open(t, dir);
  const error = await runPaint({ mesh, renderScreen: cpuScreens(mesh), provider: counted, session, memoryLimit: 1 }).then(() => null, e => e);
  assert.ok(error instanceof CliError);
  assert.equal(error.code, 'usage.paint-memory');
  assert.equal(error.exitCode, 2);
  assert.match(error.message, /8 个视角/);
  assert.equal(calls, 0);
  assert.equal(session.data.plan, null);
  assert.deepEqual(Object.keys(session.data.views), []);
  // 上限够用时照常画完
  session.release();
  const { r } = await paintOnce(t, dir, { memoryLimit: estimatePaintMemory({ views: 8, atlasSize: 64, viewPixels: 8 * 64 * 64 }) });
  assert.equal(r.painted, 8);
});

// 实测：真命令（程序化后端、无头浏览器、立方体）在一台苹果芯片的机器上的峰值常驻内存，[贴图边长, 画面宽, 视角数, 字节]。
// 估算要盖住每一组实测，又不能宽到两倍以上（不然正常参数也会被拒）。改系数时重测并更新这张表。
const MEASURED = [
  [512, 512, 8, 658948096], [1024, 512, 8, 1212858368], [1024, 1024, 4, 1257340928], [1024, 1024, 8, 1658650624],
  [2048, 1024, 4, 3066920960], [2048, 1024, 8, 3984506880], [2048, 2048, 4, 4234149888], [4096, 1024, 4, 8903458816],
];
test('内存估算：盖住每一组实测峰值，又不超过它的两倍；视角、贴图、画面越大估得越多', () => {
  assert.ok(MEASURED.length >= 6);
  for (const [atlasSize, viewSize, views, rss] of MEASURED) {
    const need = estimatePaintMemory({ views, atlasSize, viewPixels: views * viewSize * viewSize });
    assert.ok(need >= rss, `${atlasSize}/${viewSize}/${views}：估 ${need}，实测 ${rss}`);
    assert.ok(need <= 2 * rss, `${atlasSize}/${viewSize}/${views}：估 ${need}，实测 ${rss}`);
  }
  const at = (views, atlasSize, viewSize) => estimatePaintMemory({ views, atlasSize, viewPixels: views * viewSize * viewSize });
  assert.ok(at(9, 1024, 1024) > at(8, 1024, 1024));
  assert.ok(at(8, 2048, 1024) > at(8, 1024, 1024));
  assert.ok(at(8, 1024, 2048) > at(8, 1024, 1024));
});

test('同机两次逐字节相同', async t => {
  const a = tempDir(t), b = tempDir(t);
  await paintOnce(t, a);
  await paintOnce(t, b);
  for (const name of ['atlas.png', 'provenance.json', 'projection.json']) assert.equal(sha256(read(a, name)), sha256(read(b, name)), name);
});

test('断了再续：只补没画的视角，结果和一次跑完相同', async t => {
  const whole = tempDir(t), dir = tempDir(t);
  await paintOnce(t, whole);
  const base = createProvider({ backend: 'procedural' });
  let calls = 0;
  const broken = { ...base, paint(input, signal) {
    if (++calls === 4) throw new Error('出图服务断了');
    return base.paint(input, signal);
  } };
  const first = open(t, dir);
  await assert.rejects(runPaint({ mesh, renderScreen: cpuScreens(mesh), provider: broken, session: first }), /出图服务断了/);
  first.release();
  let again = 0;
  const counted = { ...base, paint(input, signal) { again++; return base.paint(input, signal); } };
  const { r } = await paintOnce(t, dir, { provider: counted });
  assert.equal(again, 5);
  assert.equal(r.painted, 5);
  assert.equal(r.reused, 3);
  assert.equal(sha256(read(dir, 'atlas.png')), sha256(read(whole, 'atlas.png')));
});

test('投得准、行序对：贴图和按引导直接算的真值一致，上下翻转后明显对不上', async t => {
  const dir = tempDir(t);
  await paintOnce(t, dir);
  const guide = buildAtlasGuide(mesh, { size: 64 }).pages[0];
  const truth = proceduralPaint(guide, { seed: 1, cell: meshBounds(mesh).diag / 128 });
  const atlas = decodePng(read(dir, 'atlas.png'));
  const { width, height } = guide;
  let sum = 0, flipped = 0, count = 0, holes = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      if (!guide.label[p]) continue;
      const q = (height - 1 - y) * width + x;
      count++;
      if (atlas.data[4 * p + 3] !== 255) holes++;
      for (let c = 0; c < 3; c++) {
        sum += Math.abs(atlas.data[4 * p + c] - truth[4 * p + c]);
        flipped += Math.abs(atlas.data[4 * q + c] - truth[4 * p + c]);
      }
    }
  }
  const mean = sum / (3 * count), meanFlipped = flipped / (3 * count);
  assert.ok(mean < 8, `平均误差 ${mean}`);
  assert.equal(holes, 0);
  assert.ok(meanFlipped > 15, `翻转后平均误差 ${meanFlipped}`);
});

test('已完成的会话重开后判为做完', async t => {
  const dir = tempDir(t);
  const { session } = await paintOnce(t, dir);
  session.release();
  assert.equal(sessionDone(open(t, dir)), true);
});

test('没有贴图坐标：contract.paint-uv，退出码 4', async t => {
  const dir = tempDir(t);
  const { uvs, ...bare } = cubeMesh();
  const error = await paintOnce(t, dir, { model: bare }).then(() => null, e => e);
  assert.ok(error instanceof CliError);
  assert.equal(error.code, 'contract.paint-uv');
  assert.equal(error.exitCode, 4);
});

test('中止：抛出 signal.reason，一个视角都不记', async t => {
  const dir = tempDir(t);
  const controller = new AbortController();
  const reason = new Error('停下');
  controller.abort(reason);
  const session = open(t, dir);
  await assert.rejects(runPaint({ mesh, renderScreen: cpuScreens(mesh), provider: createProvider({ backend: 'procedural' }), session, signal: controller.signal }),
    error => error === reason);
  assert.deepEqual(Object.keys(session.data.views), []);
});
