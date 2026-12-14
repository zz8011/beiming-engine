// 绘制命令（进程内用 runCli 跑，读 --json 信封）：选项与环境变量的校验、坏模型、只检查、探活、已完成、共享显卡只问本机与同目录占用。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { runCli, sha256 } from '../../core/foundation/cli.mjs';
import { command, runPaint } from '../../tools/paint/cli.mjs';
import { createProvider } from '../../tools/paint/lib/provider.mjs';
import { openSession, sessionKey } from '../../tools/paint/lib/session.mjs';
import { cubeGlb, cubeMesh } from './fixtures/cube.mjs';
import { cpuScreens } from './fixtures/screens.mjs';

const glb = cubeGlb();
const WORKFLOW = { 1: { class_type: 'LoadImage', inputs: { image: '{{image}}' } }, 2: { class_type: 'Text', inputs: { text: '{{prompt}}' } } };

function sink() {
  let text = '';
  return { stream: new Writable({ write(chunk, enc, done) { text += chunk; done(); } }), get text() { return text; } };
}

function cleanEnv(extra = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('BEIMING_PAINT_') && key !== 'COMFY_URL' && key !== 'SOURCE_DATE_EPOCH') env[key] = value;
  }
  return { ...env, ...extra };
}

// 一个只数请求的本机服务：断言「没人来问」用
async function beacon(t) {
  let hits = 0;
  const server = http.createServer((req, res) => { hits++; res.end('{}'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { port: server.address().port, get hits() { return hits; } };
}

async function closedPort() {
  const server = http.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

// 浏览器路径和渲染槽位目录是从进程环境读的（不走传给命令的环境）：测试里临时改、测完还原
function setProcessEnv(t, name, value) {
  const saved = process.env[name];
  process.env[name] = value;
  t.after(() => { if (saved === undefined) delete process.env[name]; else process.env[name] = saved; });
}

// 让浏览器一定起不来：只测到起浏览器之前的步骤
const noBrowser = (t, dir) => setProcessEnv(t, 'BEIMING_CHROME', path.join(dir, 'no-such-browser'));

async function paint(argv, extra) {
  const out = sink(), err = sink();
  const code = await runCli(command, [...argv, '--json'], { stdout: out.stream, stderr: err.stream, env: cleanEnv(extra), signals: false, setExitCode: false });
  return { code, envelope: JSON.parse(out.text), stderr: err.text };
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paint-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function files(t) {
  const dir = tempDir(t);
  const model = path.join(dir, 'cube.glb'), flow = path.join(dir, 'flow.json'), bad = path.join(dir, 'bad.json');
  fs.writeFileSync(model, glb);
  fs.writeFileSync(flow, JSON.stringify(WORKFLOW));
  fs.writeFileSync(bad, '{ 不是 JSON');
  return { dir, model, flow, bad };
}

const defaults = { mesh: sha256(glb), backend: 'procedural', workflow: null, prompt: '', negative: '', seed: 0, views: 12, viewSize: 1024, atlasSize: 1024 };

test('没给模型或模型不存在：退出码 2', async t => {
  const { dir } = files(t);
  assert.equal((await paint([])).code, 2);
  const r = await paint([path.join(dir, 'missing.glb'), '--backend', 'procedural']);
  assert.equal(r.code, 2);
  assert.equal(r.envelope.error.code, 'usage.paint-mesh');
});

test('模型不是 glTF 二进制或里面没有网格：退出码 4，只检查时也报，不留任何文件', async t => {
  const { dir } = files(t);
  const junk = path.join(dir, 'junk.glb'), empty = path.join(dir, 'empty.glb'), out = path.join(dir, 'run');
  fs.writeFileSync(junk, '这不是模型');
  const json = Buffer.from(JSON.stringify({ asset: { version: '2.0' }, meshes: [] }).padEnd(48));
  const head = Buffer.alloc(20);
  head.write('glTF', 0, 'latin1');
  head.writeUInt32LE(2, 4);
  head.writeUInt32LE(20 + json.length, 8);
  head.writeUInt32LE(json.length, 12);
  head.write('JSON', 16, 'latin1');
  fs.writeFileSync(empty, Buffer.concat([head, json]));
  for (const [file, want] of [[junk, /不是合法的 glTF 2 二进制文件/], [empty, /没有网格/]]) {
    for (const extra of [[], ['--dry-run']]) {
      const r = await paint([file, '--backend', 'procedural', '--out', out, ...extra]);
      assert.equal(r.code, 4, file);
      assert.equal(r.envelope.error.code, 'contract.paint-mesh');
      assert.match(r.envelope.error.message, want);
    }
  }
  assert.equal(fs.existsSync(out), false);
});

test('不认识的后端：选项和环境变量都退出 2，消息写明环境变量名', async t => {
  const { model } = files(t);
  assert.equal((await paint([model, '--backend', 'cloud'])).code, 2);
  const r = await paint([model], { BEIMING_PAINT_BACKEND: 'cloud' });
  assert.equal(r.code, 2);
  assert.match(r.envelope.error.message, /BEIMING_PAINT_BACKEND/);
});

test('本机出图服务地址只收回环地址字面量：选项和 COMFY_URL 都查', async t => {
  const { model, flow } = files(t);
  assert.equal((await paint([model, '--local-url', 'http://localhost:8188', '--workflow', flow])).code, 2);
  const r = await paint([model, '--workflow', flow], { COMFY_URL: 'http://203.0.113.5:8188' });
  assert.equal(r.code, 2);
  assert.match(r.envelope.error.message, /COMFY_URL/);
});

test('工作流：没给退出 3，不是 JSON 退出 4', async t => {
  const { model, bad } = files(t);
  const missing = await paint([model, '--backend', 'comfyui']);
  assert.equal(missing.code, 3);
  assert.equal(missing.envelope.error.code, 'env.paint-workflow');
  const broken = await paint([model, '--backend', 'comfyui', '--workflow', bad]);
  assert.equal(broken.code, 4);
  assert.equal(broken.envelope.error.code, 'contract.paint-workflow');
});

test('数值超出范围：退出码 2', async t => {
  const { model } = files(t);
  for (const extra of [['--timeout-ms', '999'], ['--atlas-size', '5000'], ['--seed', '-1'], ['--max-calls', '65'], ['--max-calls', '-1']]) {
    assert.equal((await paint([model, '--backend', 'procedural', ...extra])).code, 2, extra.join(' '));
  }
  const r = await paint([model, '--backend', 'procedural'], { BEIMING_PAINT_TIMEOUT_MS: '12x' });
  assert.equal(r.code, 2);
  assert.match(r.envelope.error.message, /BEIMING_PAINT_TIMEOUT_MS/);
});

test('只检查：算出会话标识和输出目录，不建目录', async t => {
  const { model } = files(t);
  const r = await paint([model, '--dry-run', '--backend', 'procedural']);
  assert.equal(r.code, 0);
  const { data } = r.envelope;
  assert.match(data.session, /^[0-9a-f]{16}$/);
  assert.equal(data.session, sessionKey(defaults));
  assert.ok(data.out.endsWith(path.join('out', 'paint', data.session)), data.out);
  assert.equal(data.aigc, false);
  assert.equal(data.recorded, 0);
  assert.equal(data.done, false);
  assert.equal(data.unitUsd, 0);
  assert.equal(data.views, 12);
  assert.equal(data.timeoutMs, 600000);
  assert.equal(fs.existsSync(data.out), false);
});

test('会话标识不含服务地址，换种子就换会话', async t => {
  const { model, flow } = files(t);
  const base = [model, '--dry-run', '--backend', 'comfyui', '--workflow', flow];
  const a = await paint([...base, '--local-url', 'http://127.0.0.1:8188']);
  const b = await paint([...base, '--local-url', 'http://127.0.0.1:9199']);
  const c = await paint([...base, '--local-url', 'http://127.0.0.1:8188', '--seed', '2']);
  assert.equal(a.code, 0);
  assert.equal(a.envelope.data.aigc, true);
  assert.equal(a.envelope.data.session, b.envelope.data.session);
  assert.notEqual(c.envelope.data.session, a.envelope.data.session);
});

test('本机出图服务没开：退出码 3，探活在开会话之前', async t => {
  const { dir, model, flow } = files(t);
  const port = await closedPort();
  const out = path.join(dir, 'run');
  const r = await paint([model, '--backend', 'comfyui', '--local-url', `http://127.0.0.1:${port}`, '--workflow', flow, '--out', out]);
  assert.equal(r.code, 3);
  assert.equal(r.envelope.error.code, 'env.paint-local-down');
  assert.equal(fs.existsSync(path.join(out, 'paint-run.json')), false);
});

test('已完成的不起浏览器：直接交回已有产物', async t => {
  const { dir, model } = files(t);
  const out = path.join(dir, 'done');
  const inputs = { ...defaults, seed: 1, views: 8, viewSize: 64, atlasSize: 64 };
  const session = openSession(out, { inputs, mesh: { file: 'cube.glb', bytes: glb.length }, createdAt: '2026-12-07T00:00:00.000Z' });
  try {
    const mesh = cubeMesh();
    await runPaint({ mesh, renderScreen: cpuScreens(mesh), provider: createProvider({ backend: 'procedural' }), session });
  } finally {
    session.release();
  }
  noBrowser(t, dir);
  const r = await paint([model, '--backend', 'procedural', '--out', out, '--views', '8', '--view-size', '64', '--atlas-size', '64', '--seed', '1']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.envelope.data.painted, 0);
  assert.equal(r.envelope.outputs.length, 3);
  assert.deepEqual(r.envelope.outputs.map(o => o.kind), ['texture', 'provenance', 'qa']);
});

test('出图张数上限：到了上限就停、已画的留着，再跑接着画；出图失败的那次也记进累计次数', async t => {
  const { dir } = files(t);
  const inputs = { ...defaults, seed: 1, views: 8, viewSize: 64, atlasSize: 64 };
  const open = () => openSession(path.join(dir, 'capped'), { inputs, mesh: { file: 'cube.glb', bytes: glb.length }, createdAt: '2026-12-07T00:00:00.000Z' });
  const mesh = cubeMesh(), base = createProvider({ backend: 'procedural' });
  let session = open();
  try {
    await assert.rejects(runPaint({ mesh, renderScreen: cpuScreens(mesh), provider: base, session, maxCalls: 2 }),
      e => e.code === 'contract.paint-max-calls' && e.exitCode === 4);
    assert.equal(Object.keys(session.data.views).length, 2);
    assert.equal(session.data.calls, 2);
    // 上限是 0：一张都不出，累计次数不动
    await assert.rejects(runPaint({ mesh, renderScreen: cpuScreens(mesh), provider: base, session, maxCalls: 0 }), e => e.code === 'contract.paint-max-calls');
    assert.equal(session.data.calls, 2);
    // 出图报错：请求已经发出去了，照样记一次
    const broken = { ...base, paint() { throw new Error('出图坏了'); } };
    await assert.rejects(runPaint({ mesh, renderScreen: cpuScreens(mesh), provider: broken, session }), /出图坏了/);
    assert.equal(Object.keys(session.data.views).length, 2);
    assert.equal(session.data.calls, 3);
  } finally {
    session.release();
  }
  session = open();
  try {
    const total = session.data.plan.views.length;
    const r = await runPaint({ mesh, renderScreen: cpuScreens(mesh), provider: base, session, maxCalls: total - 2 });
    assert.equal(r.calls, total - 2);
    assert.equal(r.painted, total - 2);
    assert.equal(session.data.calls, total + 1);
  } finally {
    session.release();
  }
});

test('只检查：已画的只数图还在的视角；删了视角图就不算做完，也不写盘', async t => {
  const { dir, model } = files(t);
  const out = path.join(dir, 'dry');
  const inputs = { ...defaults, seed: 1, views: 8, viewSize: 64, atlasSize: 64 };
  const session = openSession(out, { inputs, mesh: { file: 'cube.glb', bytes: glb.length }, createdAt: '2026-12-07T00:00:00.000Z' });
  let total;
  try {
    const mesh = cubeMesh();
    total = (await runPaint({ mesh, renderScreen: cpuScreens(mesh), provider: createProvider({ backend: 'procedural' }), session })).views;
  } finally {
    session.release();
  }
  const argv = [model, '--dry-run', '--backend', 'procedural', '--out', out, '--views', '8', '--view-size', '64', '--atlas-size', '64', '--seed', '1'];
  const done = (await paint(argv)).envelope.data;
  assert.deepEqual([done.recorded, done.done], [total, true]);
  fs.rmSync(path.join(out, 'views', '0.png'));
  const record = fs.readFileSync(path.join(out, 'paint-run.json'), 'utf8');
  const missing = (await paint(argv)).envelope.data;
  assert.deepEqual([missing.recorded, missing.done], [total - 1, false]);
  // 图被换成别的内容也一样
  fs.writeFileSync(path.join(out, 'views', '1.png'), 'x');
  assert.equal((await paint(argv)).envelope.data.recorded, total - 2);
  assert.equal(fs.readFileSync(path.join(out, 'paint-run.json'), 'utf8'), record);
});

test('用本机出图服务画完的再跑：服务关着也直接交回；产物被动过要接着画时才去探活', async t => {
  const { dir, model, flow } = files(t);
  const out = path.join(dir, 'done');
  const inputs = { ...defaults, backend: 'comfyui', workflow: sha256(fs.readFileSync(flow, 'utf8')), seed: 1, views: 8, viewSize: 64, atlasSize: 64 };
  const session = openSession(out, { inputs, mesh: { file: 'cube.glb', bytes: glb.length }, createdAt: '2026-12-07T00:00:00.000Z' });
  try {
    const mesh = cubeMesh();
    // 出图用程序化的替身，只把后端名换成本机出图服务：这条测的是命令怎么对待「已做完」，不是出图
    const provider = { ...createProvider({ backend: 'procedural' }), backend: 'comfyui', aigc: true };
    await runPaint({ mesh, renderScreen: cpuScreens(mesh), provider, session, workflow: WORKFLOW });
  } finally {
    session.release();
  }
  noBrowser(t, dir);
  const argv = [model, '--backend', 'comfyui', '--workflow', flow, '--local-url', `http://127.0.0.1:${await closedPort()}`,
    '--out', out, '--views', '8', '--view-size', '64', '--atlas-size', '64', '--seed', '1'];
  const done = await paint(argv);
  assert.equal(done.code, 0, done.stderr);
  assert.equal(done.envelope.data.painted, 0);
  assert.equal(done.envelope.outputs.length, 3);
  fs.appendFileSync(path.join(out, 'atlas.png'), 'x');
  const broken = await paint(argv);
  assert.equal(broken.code, 3);
  assert.equal(broken.envelope.error.code, 'env.paint-local-down');
});

test('查共享显卡只问本机：没走本机出图服务时，COMFY_URL 不是回环地址字面量就不用它', async t => {
  const { dir, model } = files(t);
  const asked = await beacon(t);
  noBrowser(t, dir);
  setProcessEnv(t, 'BEIMING_SLOT_DIR', path.join(dir, 'slots'));   // 这台机器正有别的渲染占着槽位时也不受影响
  // localhost 是主机名，不算回环地址字面量：旧写法会照着它去问
  const r = await paint([model, '--backend', 'procedural', '--views', '8', '--view-size', '64', '--atlas-size', '64', '--out', path.join(dir, 'run')],
    { COMFY_URL: `http://localhost:${asked.port}` });
  assert.notEqual(r.code, 0);
  assert.ok(r.envelope.warnings.some(w => w.code === 'paint.comfy-url-ignored'), JSON.stringify(r.envelope.warnings));
  assert.equal(asked.hits, 0);
});

test('同目录有人在跑：退出码 5', async t => {
  const { dir, model } = files(t);
  const out = path.join(dir, 'busy');
  const session = openSession(out, { inputs: defaults, mesh: { file: 'cube.glb', bytes: glb.length }, createdAt: '2026-12-07T00:00:00.000Z' });
  t.after(() => session.release());
  const r = await paint([model, '--backend', 'procedural', '--out', out]);
  assert.equal(r.code, 5);
});
