// 绘制页面（无头浏览器）：读模型和处理器替身一致、显卡画面几何和光线求交一致、整条命令端到端
// （出贴图和投射质检记录、记录交给机器 QA 判通过、模型里的外链贴图不发请求、读不出的模型判不合格）。
// 没有可用的无头浏览器时整组跳过（判据和测试编排用的是同一个）；有浏览器却起不来算失败，不跳过。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { meshBounds } from '../../engine/form/bvh.js';
import { packGlb, parseGlb } from '../../engine/native/bridge/quantize.mjs';
import { buildAtlasGuide } from '../../engine/paint/atlas-project.js';
import { launchBrowser, resolveAngle } from '../../engine/render/lib/gpu.mjs';
import { createServer } from '../../engine/render/lib/server.mjs';
import { planObjectViews } from '../../engine/stage/view-plan.js';
import { runCli } from '../../core/foundation/cli.mjs';
import { decodePng } from '../../core/foundation/png.mjs';
import { command } from '../../tools/paint/cli.mjs';
import { proceduralPaint } from '../../tools/paint/lib/provider.mjs';
import { browserOk } from '../ci/browser.mjs';
import { cubeGlb, cubeMesh } from './fixtures/cube.mjs';
import { cpuScreens } from './fixtures/screens.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const TYPES = { Float64Array, Float32Array, Uint32Array, Uint16Array, Uint8Array };
const unpack = obj => Object.fromEntries(Object.entries(obj).map(([key, value]) => [key,
  value?.base64 === undefined ? value : new TYPES[value.type](new Uint8Array(Buffer.from(value.base64, 'base64')).buffer)]));

// 改一份立方体的 glTF 描述再打包回去
function cubeGlbWith(edit) {
  const { json, bin } = parseGlb(cubeGlb());
  edit(json);
  return packGlb(json, bin);
}

// 整条命令在进程内跑一遍。传给命令的环境里去掉会让它去问别处的变量；渲染槽位目录是从进程环境读的，临时指到自己的目录，
// 这台机器正有别的渲染占着槽位时也不受影响。
async function runCommand(t, glb, extra = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paint-e2e-'));
  const savedSlots = process.env.BEIMING_SLOT_DIR;
  process.env.BEIMING_SLOT_DIR = path.join(dir, 'slots');
  t.after(() => {
    if (savedSlots === undefined) delete process.env.BEIMING_SLOT_DIR; else process.env.BEIMING_SLOT_DIR = savedSlots;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const model = path.join(dir, 'model.glb'), out = path.join(dir, 'run');
  fs.writeFileSync(model, glb);
  let stdout = '', stderr = '';
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('BEIMING_PAINT_') && key !== 'COMFY_URL'));
  const io = {
    stdout: new Writable({ write(chunk, enc, done) { stdout += chunk; done(); } }),
    stderr: new Writable({ write(chunk, enc, done) { stderr += chunk; done(); } }),
    env, signals: false, setExitCode: false,
  };
  const code = await runCli(command, [model, '--backend', 'procedural', '--views', '8', '--view-size', '64', '--atlas-size', '64',
    '--seed', '1', '--gpu', 'any', '--out', out, '--json', ...extra], io);
  return { code, envelope: JSON.parse(stdout), stderr, out };
}

test('绘制页面', { skip: !browserOk && '没有可用的无头浏览器（beiming setup）' }, async t => {
  const browser = await launchBrowser({ angle: resolveAngle().angle });
  const server = createServer({ root: ROOT });
  const { url } = await server.listen(0);
  t.after(async () => { await browser.close().catch(() => {}); await server.close(); });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(String(error.message ?? error)));
  await page.goto(url + 'tools/paint/page.html');
  await page.waitForFunction(() => globalThis.READY === true);
  const mesh = cubeMesh();

  await t.test('读模型：三角形、部件号、贴图坐标与夹具一致', async () => {
    const loaded = unpack(await page.evaluate(b64 => globalThis.paintLoad(b64), cubeGlb().toString('base64')));
    assert.deepEqual(errors, []);
    assert.equal(loaded.tris.length / 3, 12);
    assert.deepEqual(Array.from(loaded.triPart), [0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5]);
    assert.equal(loaded.partNames.length, 6);
    assert.deepEqual(Array.from(loaded.tris), Array.from(mesh.tris));
    assert.ok(loaded.uvs instanceof Float32Array);
    assert.deepEqual(Array.from(loaded.uvs), Array.from(mesh.uvs));
    assert.equal(loaded.verts.length, mesh.verts.length);
    for (let i = 0; i < mesh.verts.length; i++) assert.ok(Math.abs(loaded.verts[i] - mesh.verts[i]) <= 1e-6, `顶点分量 ${i}`);
  });

  await t.test('画面几何：显卡和光线求交逐像素一致', async () => {
    const view = planObjectViews(mesh, { imageSize: 64, atlasSide: 64, viewCap: 8 }).views[0];
    const w = 64, h = Math.max(1, Math.round(w / view.aspect));
    const plain = { position: Array.from(view.position), dir: Array.from(view.dir), tanHalf: view.tanHalf, aspect: view.aspect, near: view.near, far: view.far };
    const gpu = unpack(await page.evaluate(a => globalThis.paintScreen(a.view, a.w, a.h), { view: plain, w, h }));
    const cpu = await cpuScreens(mesh)(plain, w, h);
    assert.deepEqual(errors, []);
    let differ = 0, worst = 0, surface = 0;
    for (let i = 0; i < w * h; i++) {
      if (gpu.label[i] !== cpu.label[i]) { differ++; continue; }
      if (!cpu.label[i]) continue;
      surface++;
      worst = Math.max(worst, Math.abs(gpu.dist[i] - cpu.dist[i]));
    }
    assert.ok(surface > 0.1 * w * h, `表面像素 ${surface}`);
    assert.ok(differ <= 0.02 * w * h, `部件号不同的像素 ${differ}`);
    assert.ok(worst <= 0.01, `距离差 ${worst}`);
  });

  await t.test('整条命令端到端：程序化后端出贴图和投射质检记录', async t2 => {
    const { code, envelope, stderr, out } = await runCommand(t2, cubeGlb());
    assert.equal(code, 0, stderr);
    const { data } = envelope;
    assert.ok(data.coverage >= 0.95, `覆盖率 ${data.coverage}`);
    const guide = buildAtlasGuide(mesh, { size: 64 }).pages[0];
    const truth = proceduralPaint(guide, { seed: 1, cell: meshBounds(mesh).diag / 128 });
    const atlas = decodePng(fs.readFileSync(path.join(out, 'atlas.png')));
    let sum = 0, count = 0;
    for (let p = 0; p < guide.label.length; p++) {
      if (!guide.label[p]) continue;
      count++;
      for (let c = 0; c < 3; c++) sum += Math.abs(atlas.data[4 * p + c] - truth[4 * p + c]);
    }
    assert.ok(sum / (3 * count) < 8, `平均误差 ${sum / (3 * count)}`);
    assert.deepEqual(envelope.outputs.map(o => o.kind), ['texture', 'provenance', 'qa']);
    assert.equal(data.projection.verdict, 'pass');
    assert.equal(data.projection.decision, 'accept');
    const record = JSON.parse(fs.readFileSync(path.join(out, 'projection.json'), 'utf8'));
    assert.equal(record.gate.views.length, data.views);
    assert.equal(record.critic.metrics.coverage, data.coverage);
    assert.ok(!envelope.warnings.some(w => w.code === 'paint.projection'), JSON.stringify(envelope.warnings));
    // 写出的记录原样交给机器 QA：读得进去、四项都判了、两个硬门通过。
    // 多视角复核是软项：64 像素的画面上能互相对上的采样偏少，记「注意」，128 像素起通过，这里不钉它。
    const qa = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'qa', 'cli.mjs'), 'projection', '--projection', path.join(out, 'projection.json'),
      '--out', path.join(path.dirname(out), 'qa'), '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 120_000 });
    assert.equal(qa.status, 0, qa.stderr || qa.stdout);
    const judged = Object.fromEntries(JSON.parse(qa.stdout).result.checks.map(c => [c.id, c.status]));
    assert.deepEqual(Object.keys(judged), ['projection.bleed', 'projection.seam', 'projection.coverage', 'projection.fidelity']);
    assert.equal(judged['projection.bleed'], 'pass');
    assert.equal(judged['projection.coverage'], 'pass');
  });

  await t.test('模型里写了外链贴图：一个请求都不发出去，照常画完', async t2 => {
    let hits = 0;
    const beacon = http.createServer((req, res) => { hits++; res.end(); });
    await new Promise(resolve => beacon.listen(0, '127.0.0.1', resolve));
    t2.after(() => new Promise(resolve => beacon.close(resolve)));
    const glb = cubeGlbWith(json => {
      json.images = [{ uri: `http://127.0.0.1:${beacon.address().port}/tex.png` }];
      json.textures = [{ source: 0 }];
      json.materials = [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }];
      for (const primitive of json.meshes[0].primitives) primitive.material = 0;
    });
    const { code, envelope, stderr } = await runCommand(t2, glb);
    assert.equal(code, 0, stderr);
    assert.equal(envelope.data.painted, 8);
    assert.equal(hits, 0);
  });

  await t.test('文件头合规、内容读不出的模型：模型不合格，退出码 4', async t2 => {
    const glb = cubeGlbWith(json => { json.meshes[0].primitives[0].attributes.POSITION = 99; });
    const { code, envelope } = await runCommand(t2, glb);
    assert.equal(code, 4, JSON.stringify(envelope.error));
    assert.equal(envelope.error.code, 'contract.paint-mesh');
    assert.match(envelope.error.message, /读不出来/);
  });
});
