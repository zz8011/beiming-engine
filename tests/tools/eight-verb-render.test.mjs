// 八动词渲染装配的测试：作品模块路径限定、没接通的动作、以及（有显卡和 ffmpeg 时）经 MCP 与经命令行真出片的逐帧对比。
// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createV4McpServer } from '../../core/api/mcp.mjs';
import { connectSingletonDaemon } from '../../core/api/mcp-connect.mjs';
import { probeOffscreenGpu } from '../../core/backends/webgpu/host.mjs';
import { decodePng } from '../../beiming/observe/sheet.mjs';
import { resolveFilmModule } from '../../beiming/api/film-module.mjs';
import { createV4Runtime } from '../../beiming/api/render-runtime.mjs';

const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { windowsHide: true }).error?.code !== 'ENOENT';
const ENTRY = fileURLToPath(new URL('../../beiming/api/render-cli.mjs', import.meta.url));
const BEIMING = fileURLToPath(new URL('../../tools/cli.mjs', import.meta.url));
const MODULE = `export async function build({ THREE, width, height, renderer }) {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x10233f);
  const camera = new THREE.PerspectiveCamera(40, width / height, 0.1, 50);
  camera.position.set(0, 0, 4);
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(1.4, 1.4, 1.4), new THREE.MeshBasicNodeMaterial({ color: 0xff7a1a }));
  scene.add(mesh);
  return { render(f) { mesh.rotation.set(f * 0.11, f * 0.17, 0); renderer.render(scene, camera); } };
}
`;
const SHOT = { id: 's01', in: 0, out: 12, backend: 'beiming-webgpu', module: 's01.mjs', colorRef: 'srgb' };
const SPEC = { irVersion: '1.0', seed: 0, output: { size: [320, 180], fps: '24/1', frames: 12 }, shots: [SHOT] };

async function workspace(t) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-v4-runtime-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const mcp = createV4McpServer({ dataDir, ...createV4Runtime() });
  let id = 0;
  const call = async (name, args) => JSON.parse((await mcp.handleMessage({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } })).result.content[0].text);
  // 八动词的影片文档带 cards 字段（工作台会写空数组），这里照样带上。
  const opened = await call('compile', { op: 'open', id: 'demo', spec: { ...SPEC, shots: [{ ...SHOT, cards: [] }] } });
  assert.equal(opened.rev, 1, JSON.stringify(opened));
  return { dataDir, filmDir: path.join(dataDir, 'films', 'demo'), mcp, call };
}

const listFiles = async (dir) => (await fs.readdir(dir, { recursive: true })).sort();

test('beiming capabilities 与 MCP capabilities 工具给同一份数据（两种视图）；人读版列出后端可用状态；参数写错退出 2', async (t) => {
  const { dataDir, call } = await workspace(t);
  // 命令行启动时读数据目录的 plugins.json：指到临时目录，不读使用者自己的 ~/.beiming。
  const env = { ...process.env, BEIMING_HOME: dataDir };
  for (const view of ['full', 'router']) {
    const r = spawnSync(process.execPath, [BEIMING, 'capabilities', '--json', '--view', view], { env, encoding: 'utf8', timeout: 60_000, windowsHide: true });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), await call('capabilities', { view }));
  }
  const human = spawnSync(process.execPath, [BEIMING, 'capabilities'], { env, encoding: 'utf8', timeout: 60_000, windowsHide: true });
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /可用 +beiming-webgpu/);
  const bad = spawnSync(process.execPath, [BEIMING, 'capabilities', '--view', 'all'], { env, encoding: 'utf8', timeout: 60_000, windowsHide: true });
  assert.equal(bad.status, 2);
});

test('作品模块只能在影片目录之内：越界、符号链接逃逸、缺文件都拒绝', async (t) => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-v4-module-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const filmDir = path.join(base, 'films', 'demo');
  await fs.mkdir(filmDir, { recursive: true });
  await fs.writeFile(path.join(filmDir, 's01.mjs'), 'export const v = 1;\n');
  await fs.writeFile(path.join(base, 'outside.mjs'), 'export const v = 0;\n');

  const first = await resolveFilmModule(filmDir, 's01.mjs');
  assert.match(first, /^file:.*\/s01\.mjs\?v=[0-9a-f]{16}$/);
  await fs.writeFile(path.join(filmDir, 's01.mjs'), 'export const v = 2;\n');
  assert.notEqual(await resolveFilmModule(filmDir, 's01.mjs'), first, '文件内容变了，地址上的版本号要跟着变');

  const refused = { code: 'INVALID_ARGUMENT' };
  await assert.rejects(resolveFilmModule(filmDir, '../../outside.mjs'), refused);
  await assert.rejects(resolveFilmModule(filmDir, path.join(base, 'outside.mjs')), refused);
  await assert.rejects(resolveFilmModule(filmDir, '.'), refused);
  await assert.rejects(resolveFilmModule(null, 's01.mjs'), refused);
  await assert.rejects(resolveFilmModule(filmDir, 'nope.mjs'), (err) => err.code === 'INVALID_ARGUMENT' && /films\/demo\//.test(err.message));
  await fs.writeFile(path.join(filmDir, '..a.mjs'), 'export const v = 3;\n');
  assert.match(await resolveFilmModule(filmDir, '..a.mjs'), /\.\.a\.mjs\?v=/, '名字以两个点开头的文件在影片目录里，不算越界');
  const linked = await fs.symlink(path.join(base, 'outside.mjs'), path.join(filmDir, 'link.mjs')).then(() => true, () => false);
  if (linked) await assert.rejects(resolveFilmModule(filmDir, 'link.mjs'), refused); // Windows 无权限建符号链接时这一条不测
});

test('镜头的后端名写错：给的修法和最小示例都指向这里登记了的后端，照改再交能通过', async (t) => {
  const { call } = await workspace(t);
  const bad = await call('compile', { op: 'open', id: 'wrong-backend', spec: { ...SPEC, shots: [{ ...SHOT, backend: 'nope', cards: [] }] } });
  const err = bad.compile?.error ?? bad.error;
  assert.ok(err, JSON.stringify(bad));
  assert.deepEqual(err.fix, [{ op: 'replace', path: '/shots/0/backend', value: 'beiming-webgpu' }]);
  assert.deepEqual(err.minimalExample.shots.map((s) => s.backend), ['beiming-webgpu']);
  const fixed = await call('compile', { op: 'open', id: 'right-backend', spec: { ...SPEC, shots: [{ ...SHOT, backend: err.fix[0].value, cards: [] }] } });
  assert.equal(fixed.compile?.ok ?? fixed.ok, true, JSON.stringify(fixed));
  // 压根没写后端、或写的不是字符串，也给这里登记了的后端（通用默认值 page 这里没登记，照改过不了）
  for (const [n, backend] of [undefined, 7].entries()) {
    const shot = { ...SHOT, cards: [] };
    if (backend === undefined) delete shot.backend; else shot.backend = backend;
    const noBackend = await call('compile', { op: 'open', id: `no-backend-${n}`, spec: { ...SPEC, shots: [shot] } });
    const fix = (noBackend.compile?.error ?? noBackend.error)?.fix;
    assert.equal(fix?.length, 1, JSON.stringify(noBackend));
    assert.deepEqual({ path: fix[0].path, value: fix[0].value }, { path: '/shots/0/backend', value: 'beiming-webgpu' });
  }
  const viaExample = await call('compile', { op: 'open', id: 'from-example', spec: err.minimalExample });
  assert.equal(viaExample.compile?.ok ?? viaExample.ok, true, JSON.stringify(viaExample));
});

test('没放作品模块时试渲与出片明确报错并指出该放哪；没接通的动作在建作业之前拒绝', async (t) => {
  const { filmDir, mcp, call } = await workspace(t);
  const probe = await call('probe', { filmId: 'demo', shotId: 's01' });
  assert.equal(probe.error.code, 'INVALID_ARGUMENT');
  assert.match(probe.error.message, /films\/demo\//);
  const render = await call('run', { filmId: 'demo', action: 'render' });
  assert.equal(render.error.code, 'INVALID_ARGUMENT');
  for (const action of ['verify', 'deliver', 'review', 'delegate', 'fabricate', 'audio-resolve', 'harvest']) {
    const body = await call('run', { filmId: 'demo', action });
    assert.equal(body.error.code, 'ENV_BACKEND_MISSING', action);
    assert.match(body.error.message, /目前接通的只有 render/);
  }
  const jobs = [...mcp.controlPlane.jobs.values()];
  assert.deepEqual(jobs.map((job) => [job.action, job.status]), [['render', 'failed']], '只有真去渲的那一次留下作业记录');
  assert.deepEqual((await call('inspect', { filmId: 'demo', kind: 'ledger' })).ledger, { probes: 0, commits: 0, runs: 1 });
  assert.deepEqual(await listFiles(filmDir), ['events.ndjson', 'film.json'], '失败的出片不留成品目录');
});

test('出片时音轨只许读影片目录之内的文件：目录外的绝对路径、.. 穿越都在开渲之前拒绝', async (t) => {
  const { dataDir, mcp, call } = await workspace(t);
  const secret = path.join(dataDir, 'secret.wav');
  await fs.writeFile(secret, 'RIFF');
  for (const [i, trackPath] of [secret, '../../secret.wav'].entries()) {
    const id = `aud${i}`;
    const opened = await call('compile', { op: 'open', id, spec: { ...SPEC, shots: [{ ...SHOT, cards: [] }], audio: { mode: 'track', tracks: [{ path: trackPath }] } } });
    assert.equal(opened.rev, 1, JSON.stringify(opened));
    await fs.writeFile(path.join(dataDir, 'films', id, 's01.mjs'), MODULE);
    const render = await call('run', { filmId: id, action: 'render' });
    assert.equal(render.error?.code, 'PERMISSION_DENIED', `${trackPath}: ${JSON.stringify(render)}`);
    assert.ok(!(await listFiles(path.join(dataDir, 'films', id))).some((name) => name.startsWith('artifacts')), '被拒绝的出片不留成品目录');
  }
  assert.deepEqual([...mcp.controlPlane.jobs.values()].map((job) => job.status), ['failed', 'failed']);
});

test('实跑：经 MCP 试渲出真图、出片出真帧，逐帧哈希与命令行直接出片一致', async (t) => {
  const gpu = await probeOffscreenGpu();
  if (!gpu.available) return t.skip(`Dawn WebGPU 不可用：${gpu.reason}`);
  if (!hasFfmpeg) return t.skip('缺少 ffmpeg');
  const { dataDir, filmDir, call } = await workspace(t);
  await fs.writeFile(path.join(filmDir, 's01.mjs'), MODULE);

  const before = await listFiles(filmDir);
  const probe = await call('probe', { filmId: 'demo', shotId: 's01', frame: 6, maxWidth: 160 });
  assert.equal(probe.ok, true, JSON.stringify(probe.error));
  assert.deepEqual([probe.preview.width, probe.preview.height, probe.preview.flat], [160, 90, false]);
  const png = decodePng(Buffer.from(probe.preview.dataUrl.split(',')[1], 'base64'));
  assert.deepEqual([png.width, png.height], [160, 90]);
  const odd = await call('probe', { filmId: 'demo', shotId: 's01', frame: 0, maxWidth: 333 });
  assert.deepEqual([odd.preview.width, odd.preview.height], [320, 180], '请求比原片宽时不放大');
  const narrow = await call('probe', { filmId: 'demo', shotId: 's01', frame: 0, maxWidth: 101 });
  assert.deepEqual([narrow.preview.width, narrow.preview.height], [100, 56], '宽取不超过请求的偶数，高按比例');
  assert.equal((await call('probe', { filmId: 'demo', shotId: 's01', frame: 12 })).error.code, 'INVALID_ARGUMENT', '帧号超出镜头范围');
  assert.deepEqual(await listFiles(filmDir), before, '试渲不写盘');
  assert.equal((await call('compile', { op: 'read', filmId: 'demo' })).rev, 1, '试渲不涨版本号');

  const run = await call('run', { filmId: 'demo', action: 'render' });
  assert.equal(run.status, 'succeeded', JSON.stringify(run.error));
  const artifacts = path.join(filmDir, 'artifacts', run.jobId);
  const { frames } = JSON.parse(await fs.readFile(path.join(artifacts, 'frames.json'), 'utf8'));
  assert.equal(frames.length, 12);
  assert.equal(new Set(frames).size, 12, '方块在转，每一帧都不同');
  assert.equal((await fs.readFile(path.join(artifacts, 'master.mp4'))).subarray(4, 8).toString('latin1'), 'ftyp');
  assert.equal(run.result.master, `/v1/films/demo/artifacts/${run.jobId}/master.mp4`);
  assert.equal((await call('job', { jobId: run.jobId })).job.status, 'succeeded');
  assert.deepEqual([run.result.distinctFrames, run.result.longestStill, run.result.masterBytes > 1000], [12, 1, true], '成片的量测随结果一起返回');

  // 查看指标带着成片的量测；重启（同一数据目录另起一个服务）后，作业和指标都还在。
  const reborn = createV4McpServer({ dataDir, ...createV4Runtime() });
  const again = async (name, args) => JSON.parse((await reborn.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).result.content[0].text);
  for (const ask of [call, again]) {
    const metrics = await ask('inspect', { filmId: 'demo', kind: 'metrics' });
    assert.deepEqual([metrics.render.jobId, metrics.render.current, metrics.render.frames, metrics.render.distinctFrames], [run.jobId, true, 12, 12]);
    assert.equal((await ask('job', { jobId: run.jobId })).job.result.frameDigest, run.result.frameDigest);
  }

  // 同一份文档不经八动词、直接走命令行出片：逐帧哈希必须一样（也顺带证明两次渲染结果稳定）。
  // 文档原样带着八动词那边的空 cards：两个入口收的是同一份文档。
  await fs.writeFile(path.join(filmDir, 'spec.json'), JSON.stringify({ ...SPEC, shots: [{ ...SHOT, cards: [] }] }));
  const cli = spawnSync(process.execPath, [ENTRY, 'render', '--input', path.join(filmDir, 'spec.json'), '--out', path.join(dataDir, 'cli.mp4'), '--json'], { env: { ...process.env, BEIMING_HOME: dataDir }, encoding: 'utf8', windowsHide: true });
  assert.equal(cli.status, 0, cli.stderr || cli.stdout);
  assert.deepEqual(JSON.parse(cli.stdout).frames.map((frame) => frame.sha256), frames);
});

test('说明文档里的最小作品模块照抄能出图：beiming/api/RENDER.md 与公开技能 mcp.md 是同一段', async (t) => {
  const pick = async (file) => /```js\n([\s\S]*?)\n\s*```/.exec(await fs.readFile(new URL(file, import.meta.url), 'utf8'))?.[1].replace(/^ {3}/gm, '');
  const fromRender = await pick('../../beiming/api/RENDER.md');
  assert.match(fromRender ?? '', /export async function build\(/);
  assert.equal(await pick('../../skills/beiming-film/references/mcp.md'), fromRender, '两处的示例要一样');
  const gpu = await probeOffscreenGpu();
  if (!gpu.available) return t.skip(`Dawn WebGPU 不可用：${gpu.reason}`);
  const { filmDir, call } = await workspace(t);
  await fs.writeFile(path.join(filmDir, 's01.mjs'), `${fromRender}\n`);
  const probe = await call('probe', { filmId: 'demo', shotId: 's01', frame: 6 });
  assert.equal(probe.ok, true, JSON.stringify(probe.error));
  assert.equal(probe.preview.flat, false, '照抄示例要画得出东西');
});

test('P1-5: 含空 cards: [] 的同份影片走八动词与直连 render-cli（compile/inspect）均成功且 lockHash 一致，非空 cards 两端同拒', async (t) => {
  const { dataDir, filmDir, call } = await workspace(t);
  const docWithEmptyCards = { ...SPEC, id: 'cards-empty', shots: [{ ...SHOT, cards: [] }] };
  const opened = await call('compile', { op: 'open', id: 'cards-empty', spec: docWithEmptyCards });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.match(opened.lockHash ?? '', /^sha256:/);

  const specPath = path.join(filmDir, 'cards-empty.json');
  await fs.writeFile(specPath, JSON.stringify(docWithEmptyCards));
  const env = { ...process.env, BEIMING_HOME: dataDir };

  const compiled = spawnSync(process.execPath, [ENTRY, 'compile', '--input', specPath, '--json'], { env, encoding: 'utf8', windowsHide: true });
  assert.equal(compiled.status, 0, compiled.stderr || compiled.stdout);
  assert.equal(JSON.parse(compiled.stdout).lockHash, opened.lockHash, '直连 render-cli 与八动词的 lockHash 必须一致');

  const inspectInput = path.join(filmDir, 'inspect-cards-empty.json');
  await fs.writeFile(inspectInput, JSON.stringify({ target: { frames: [] }, spec: docWithEmptyCards }));
  const inspected = spawnSync(process.execPath, [ENTRY, 'inspect', '--input', inspectInput, '--json'], { env, encoding: 'utf8', windowsHide: true });
  assert.equal(inspected.status, 0, inspected.stderr || inspected.stdout);
  assert.equal(JSON.parse(inspected.stdout).ok, true);

  // 非空 cards 两端均明确报 CAPABILITY_UNSUPPORTED
  const nonEmptyPath = path.join(filmDir, 'cards-nonempty.json');
  await fs.writeFile(nonEmptyPath, JSON.stringify({ ...SPEC, id: 'cards-nonempty', shots: [{ ...SHOT, cards: [{ use: 'demo/card' }] }] }));
  const badCli = spawnSync(process.execPath, [ENTRY, 'compile', '--input', nonEmptyPath, '--json'], { env, encoding: 'utf8', windowsHide: true });
  assert.notEqual(badCli.status, 0);
  assert.equal(JSON.parse(badCli.stdout).errors[0].code, 'CAPABILITY_UNSUPPORTED');
});

test('P1-6 双进程: 同 dataDir 先起普通 daemon，再由 render-cli mcp connect 连接不误复用且不报 ENV_BACKEND_MISSING', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-p1-6-dual-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));

  // 进程 1：未装配渲染的普通守护进程占用 dataDir
  const plain = await connectSingletonDaemon({ homeDir: dataDir, serverOpts: { logSink: { write() {} } } });
  try {
    // 进程 2：真实启动 render-cli.mjs mcp connect --data-dir <dataDir>
    const child = spawn(process.execPath, [ENTRY, 'mcp', 'connect', '--data-dir', dataDir], {
      env: { ...process.env, BEIMING_HOME: dataDir },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });

    const responses = new Map();
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        const waiter = responses.get(msg.id);
        if (waiter) { responses.delete(msg.id); waiter(msg); }
      }
    });
    const rpc = (id, method, params) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`RPC ${id} (${method}) timeout; stderr=${stderr}`)), 15_000);
      responses.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

    try {
      const init = await rpc(1, 'initialize', {});
      assert.equal(init.result.serverInfo.name, 'beiming-v4');
      const opened = await rpc(2, 'tools/call', { name: 'compile', arguments: { op: 'open', id: 'dual', spec: { ...SPEC, shots: [{ ...SHOT, cards: [] }] } } });
      assert.equal(JSON.parse(opened.result.content[0].text).ok, true);
      const probed = await rpc(3, 'tools/call', { name: 'probe', arguments: { filmId: 'dual', shotId: 's01', frame: 0 } });
      const body = JSON.parse(probed.result.content[0].text);
      // 真实进入 probeRenderer 后因未放 s01.mjs 报 INVALID_ARGUMENT，绝不报 ENV_BACKEND_MISSING
      assert.notEqual(body.error?.code, 'ENV_BACKEND_MISSING', `误复用了普通 daemon：${JSON.stringify(body)}`);
      assert.equal(body.error?.code, 'INVALID_ARGUMENT', JSON.stringify(body));
      assert.match(body.error?.message ?? '', /films\/dual\//);
    } finally {
      child.stdin.end();
      const killTimer = setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL'); }, 3000);
      killTimer.unref?.();
      await new Promise((resolve) => (child.exitCode !== null ? resolve() : child.once('exit', resolve)));
      clearTimeout(killTimer);
    }
    assert.equal(child.exitCode, 0, stderr);

    // 原普通 daemon 仍健在且 daemon.json 未被破坏
    const state = JSON.parse(await fs.readFile(path.join(dataDir, 'daemon.json'), 'utf8'));
    assert.equal(state.url, plain.url);
    assert.equal(state.refCount, 1);
    assert.equal((await fetch(`${plain.url}/v1/health`)).ok, true);
  } finally {
    await plain.disconnect();
  }
});
