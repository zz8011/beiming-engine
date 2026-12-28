// 北冥引擎 · angelo-job/0.2 确定性契约单测：mock 进程冒充 Angelo 3.3.2 的启动器与无头入口，零真实模型、零 Blender、零下载。
// mock 的输出形状照实测抄：启动器打印多行 Blender 版本文本，无头会话先回一行 ready 再逐步回执，导出回执只有路径与字节数。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { CoreError } from '../../kernel/errors.mjs';
import { validatePluginManifest } from '../plugin-manifest.mjs';
import { createAngeloAdapter, resolveBundleLauncher } from './adapter.mjs';
import { ANGELO_ISOLATION, ASSET_REF, MAX_ASSET_BYTES, MAX_STEPS, inspectGlb, validateAngeloJobRequest, validateAngeloJobResponse, versionAccepted } from './contract.mjs';
import { createAngeloHandoff } from './handoff.mjs';

const step = (tool = 'angelo_scene_program', arguments_ = { mode: 'APPLY', operations: [] }) => ({ tool, arguments: arguments_ });
const REQUEST = Object.freeze({ format: 'angelo-job/0.2', kind: 'typed-session-glb', steps: [step()], output: { name: 'hero' }, budget: { timeoutMs: 60_000 } });
const META = Object.freeze({ angeloVersion: '3.3.2', blenderVersion: '5.3.1', unit: 'm', up: 'Y', bbox: { min: [0, 0, 0], max: [1, 1, 1] }, skeleton: { rigged: false, bones: 0 }, materials: 1 });
const SHA = 'a'.repeat(64);
const JOB = `${createHash('sha256').update(JSON.stringify(REQUEST)).digest('hex')}`;

/** 代码内拼最小合法 GLB：12 字节文件头加 JSON 块，约 400 字节，夹具不落盘入库。两个节点共用一个网格，第二个靠负缩放镜像。 */
function buildGlb(json = {
  asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0, 1] }],
  nodes: [{ mesh: 0, translation: [1, 0, 0] }, { mesh: 0, scale: [-1, 1, 1] }],
  meshes: [{ primitives: [{ attributes: { POSITION: 1 } }] }], accessors: [{}, { min: [0, 0, 0], max: [0.5, 1.5, 0.25] }],
  materials: [{}], skins: [{ joints: [0, 0, 0] }],
}) {
  const body = Buffer.from(JSON.stringify(json), 'utf8');
  const pad = (4 - (body.length % 4)) % 4;
  const head = Buffer.alloc(20);
  head.write('glTF', 0, 'ascii');
  head.writeUInt32LE(2, 4);
  head.writeUInt32LE(20 + body.length + pad, 8);
  head.writeUInt32LE(body.length + pad, 12);
  head.writeUInt32LE(0x4e4f534a, 16);
  return Buffer.concat([head, body, Buffer.alloc(pad, 0x20)]);
}
const GLB_HEX = buildGlb().toString('hex');
/** 一份其余部分都合法的 GLB，只由 corrupt 改坏指定的一处。 */
const brokenGlb = (corrupt) => { const bytes = buildGlb(); corrupt(bytes); return bytes.toString('hex'); };
const GLB_CHECKS = { meshes: 1, nodes: 2, materials: 1, skins: 1, bones: 3, bbox: { min: [-0.5, 0, 0], max: [1.5, 1.5, 0.25] } };

// mock 进程：行为读同目录 behavior.json，每次调用把收到的参数追加到 seen.jsonl 供断言。
const MOCK_SOURCE = String.raw`
import { appendFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
// 盘符路径只能经 fileURLToPath 取：URL 的 pathname 在 Windows 上是 /C:/…，读不到文件
const here = dirname(fileURLToPath(import.meta.url));
const b = existsSync(here + '/behavior.json') ? JSON.parse(readFileSync(here + '/behavior.json', 'utf8')) : {};
const arg = (flag) => process.argv[process.argv.indexOf(flag) + 1];
const note = (line) => appendFileSync(here + '/seen.jsonl', JSON.stringify(line) + '\n');
const session = process.argv.includes('--interactive');
if (process.argv.includes('--launcher')) {
  note({ op: 'version', argv: process.argv.slice(3), env: { path: process.env.PATH ?? null, home: process.env.HOME ?? null, systemRoot: process.env.SystemRoot ?? null, marker: process.env.ANGELO_TEST_HOST_SENTINEL ?? null, only: process.env.ANGELO_TEST_EXPLICIT ?? null } });
  if (b.versionText) process.stdout.write(b.versionText);
  else process.stdout.write('Blender 5.3.1\n\tbuild date: mock\n\tbuild hash: mock\n');
} else if (session) {
  const input = readFileSync(0, 'utf8');
  note({ op: 'session', argv: process.argv.slice(2), stdin: input, cwd: process.cwd() });
  if (b.hang) {
    if (b.hang === true) {
      process.stdout.write('MOCK_HANG_READY\n');
    } else {
      // 孙进程继承 stdout/stderr 后常驻：只有杀整棵进程树才能让它松开管道
      // 'grandchild-stubborn' 的孙进程忽略 SIGTERM：只有回收链补发 SIGKILL 之后它才会死；
      // 孙进程写完 pid 与就绪信号后再阻塞，确保超时触发前它已建好信号处理并写盘
      const script = [
        b.hang === 'grandchild-stubborn' ? "process.on('SIGTERM', () => {});" : '',
        "require('node:fs').writeFileSync(process.argv[1], String(process.pid));",
        "process.stdout.write('MOCK_HANG_READY\\n');",
        'setInterval(() => {}, 1000);',
      ].join('');
      spawn(process.execPath, ['-e', script, here + '/grandchild.pid'], { stdio: 'inherit' });
    }
    setInterval(() => {}, 1000);
  } else if (b.exit) { process.stderr.write(b.stderr ?? ''); process.exit(b.exit); }
  else if (b.sessionRaw) process.stdout.write(b.sessionRaw);
  else {
    const lines = input.split('\n').filter(Boolean);
    let out = b.readyFalse ? '{"ready":false}' : '{"ready":true}';
    for (let i = 0; i < lines.length - (b.dropLast ? 1 : 0); i++) out += '\n' + JSON.stringify(b.failAt === i ? { ok: false, error: b.error ?? 'boom' } : { ok: true, result: {} });
    process.stdout.write(out + '\n');
    writeFileSync(arg('--output'), 'blend');
  }
} else {
  note({ op: 'export', argv: process.argv.slice(2) });
  if (b.stdoutBytes) process.stdout.write(Buffer.alloc(b.stdoutBytes, 0x61));
  else if (b.exportRaw) process.stdout.write(b.exportRaw);
  else {
    const target = arg('--export-path');
    const bytes = Buffer.from(b.bytesHex ?? 'GLB_DEFAULT', 'hex');
    if (b.linkTarget) symlinkSync(b.linkTarget, target, 'junction');
    else if (b.stale) { /* 声称成功却什么都没写 */ }
    else if (b.makeDir) mkdirSync(target, { recursive: true });
    else if (!b.noWrite) writeFileSync(target, bytes);
    const ok = b.exportOk !== false;
    process.stdout.write(JSON.stringify({ ok, export_result: { ok, result: { exported_path: target, export_format: 'GLB', bytes: b.declaredBytes ?? bytes.length, written: b.written !== false } } }) + '\n');
  }
}
`.replace('GLB_DEFAULT', GLB_HEX);

const rejectsCode = (run, code, check = () => true) => assert.rejects(run, (err) => err instanceof CoreError && err.code === code && check(err), `期望 ${code}`);

/** 假的 Angelo 安装目录：启动器只是一个占位文件，发布清单在它旁边。spawnFn 把「运行启动器」改派给 mock。 */
async function setup(t, { noRoot = false, manifestVersion = '3.3.2', noManifest = false } = {}) {
  // tmpdir 可能是符号链接或 8.3 短路径（macOS 的 /var、Windows 的 RUNNER~1）：根一律取 realpath，
  // 子进程报回的 cwd 与适配器交回的资产路径才是同一个写法
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-angelo-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'assets');
  if (!noRoot) await fs.mkdir(root);
  const bundle = path.join(dir, 'bundle');
  await fs.mkdir(bundle);
  const launcher = path.join(bundle, 'angelo');
  await fs.writeFile(launcher, 'not executable: spawnFn reroutes it');
  const writeManifest = (value) => fs.writeFile(path.join(bundle, 'angelo-release-manifest.json'), JSON.stringify(value), 'utf8');
  if (!noManifest) await writeManifest({ format: 'angelo-release-manifest', version: manifestVersion });
  const mock = path.join(dir, 'mock-cli.mjs');
  await fs.writeFile(mock, MOCK_SOURCE, 'utf8');
  const behave = (behavior) => fs.writeFile(path.join(dir, 'behavior.json'), JSON.stringify(behavior), 'utf8');
  const seen = async () => (await fs.readFile(path.join(dir, 'seen.jsonl'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  // 启动器是占位文件：任何 spawnFn（注入的或默认的）都先经 reroute 把「运行启动器」改派给 mock
  const adapter = ({ spawnFn = spawn, ...options } = {}) => {
    const rerouted = (cmd, argv, opts) => spawnFn(cmd === launcher ? process.execPath : cmd, cmd === launcher ? [mock, '--launcher', ...argv] : argv, opts);
    return createAngeloAdapter({ command: process.execPath, args: [mock], assetRoot: root, angeloBin: launcher, ...options, spawnFn: rerouted });
  };
  return { dir, root, bundle, launcher, writeManifest, behave, seen, adapter };
}

test('angelo-job/0.2 request: exact-key schema fails closed on unknown/missing fields, unlisted tools, traversal names and bad ranges', () => {
  assert.deepEqual(validateAngeloJobRequest(structuredClone(REQUEST)), REQUEST);
  for (const [mutate, at] of [
    [(r) => { r.extra = 1; }, '/request/extra'],
    [(r) => { delete r.steps; }, '/request/steps'],
    [(r) => { r.format = 'angelo-job/0.1'; }, '/request/format'],
    [(r) => { r.kind = 'anime-character-glb'; }, '/request/kind'],
    [(r) => { r.steps = []; }, '/request/steps'],
    [(r) => { r.steps = Array.from({ length: MAX_STEPS + 1 }, () => step()); }, '/request/steps'],
    [(r) => { r.steps[0] = 'run it'; }, '/request/steps/0'],
    [(r) => { r.steps[0].tool = 'angelo_execute_python'; }, '/request/steps/0/tool'],
    [(r) => { r.steps[0].tool = 'blender_open_file'; }, '/request/steps/0/tool'],
    [(r) => { r.steps[0].arguments = []; }, '/request/steps/0/arguments'],
    [(r) => { r.steps[0].script = 'import bpy'; }, '/request/steps/0/script'],
    [(r) => { r.prompt = '蓝发少女'; }, '/request/prompt'],
    [(r) => { r.seed = 7; }, '/request/seed'],
    [(r) => { r.output.name = '../etc/passwd'; }, '/request/output/name'],
    [(r) => { r.output.name = 'Hero'; }, '/request/output/name'],
    [(r) => { r.output.bbox = { min: [0, 0, 0], max: [1, 1, 1] }; }, '/request/output/bbox'],
    [(r) => { r.budget.timeoutMs = 10; }, '/request/budget/timeoutMs'],
  ]) {
    const request = structuredClone(REQUEST);
    mutate(request);
    assert.throws(() => validateAngeloJobRequest(request), (err) => err.code === 'INVALID_ANGELO_CONTRACT' && err.path === at, at);
  }
});

test('version floor: same major.minor at or above the floor passes, every other line is refused', () => {
  for (const ok of ['5.3.1', '5.3.2', '5.3.10']) assert.equal(versionAccepted([5, 3, 1], ok), true, ok);
  for (const no of ['5.4.0', '5.2.9', '6.3.1', '3.3.2', '5.3', 'v5.3.1', 5.31, null]) assert.equal(versionAccepted([5, 3, 1], no), false, String(no));
});

test('happy path: probe, typed session and export via mock processes; the GLB this side verified becomes the ext.blender / beiming-page handoff', async (t) => {
  const { root, launcher, seen, adapter } = await setup(t);
  const run = await adapter().runJob(REQUEST);
  const calls = await seen();
  assert.deepEqual(calls.map((c) => c.op), ['version', 'session', 'export']);
  assert.deepEqual(calls[0].argv, ['--version']);
  const workspace = path.join(root, '.angelo-jobs', `${JOB}.work`);
  const headless = ['--no-agent', '--binary', await fs.realpath(launcher), '--workspace', workspace];
  assert.deepEqual(calls[1].argv, [...headless, '--interactive', '--output', path.join(workspace, 'scene.blend')]);
  assert.deepEqual(calls[1].stdin, `${JSON.stringify(REQUEST.steps[0])}\n`, '步骤按请求原样逐行送进标准输入');
  assert.equal(calls[1].cwd, root);
  assert.deepEqual(calls[2].argv, [...headless, '--file', path.join(workspace, 'scene.blend'), '--export-format', 'GLB', '--export-path', path.join(root, 'hero.glb')]);
  assert.deepEqual((await fs.readdir(path.join(root, '.angelo-jobs'))).sort(), [`${JOB}.job.json`, `${JOB}.work`], '规格文件按请求内容哈希命名，工作目录同哈希，重跑只覆盖同一份');
  assert.equal(await fs.readFile(path.join(root, '.angelo-jobs', `${JOB}.job.json`), 'utf8'), JSON.stringify(REQUEST));

  const handoff = createAngeloHandoff(run);
  assert.equal(handoff.format, 'angelo-handoff/0.1');
  assert.equal(handoff.source, 'ext.angelo');
  assert.equal(handoff.isolation, 'subprocess');
  assert.equal(handoff.assetRef, 'asset:angelo-hero@1');
  assert.match(handoff.assetRef, ASSET_REF);
  // 适配器交回的是 realpath：tmpdir 可能是 8.3 短路径（Windows 的 RUNNER~1）或 /var → /private/var 的符号链接，期望值同样取 realpath
  assert.deepEqual(handoff.assets, { 'asset:angelo-hero@1': await fs.realpath(path.join(root, 'hero.glb')) });
  // 摘要、字节数与结构都由本方读盘算出，不取信子进程的自报
  assert.equal(handoff.sha256, `sha256:${createHash('sha256').update(buildGlb()).digest('hex')}`);
  assert.equal(handoff.bytes, buildGlb().length);
  assert.deepEqual(handoff.checks, { skeleton: { rigged: true, bones: 3 }, materials: 1, bbox: GLB_CHECKS.bbox, glb: GLB_CHECKS });
  assert.deepEqual(handoff.meta, { angeloVersion: '3.3.2', blenderVersion: '5.3.1', unit: 'm', up: 'Y' });
  assert.deepEqual(handoff.sceneInput, { assets: { hero: 'asset:angelo-hero@1' } });
  assert.ok(Object.isFrozen(handoff) && Object.isFrozen(handoff.checks) && Object.isFrozen(handoff.assets));
  assert.equal(createAngeloHandoff(run, { alias: 'villain' }).assetRef, 'asset:angelo-villain@1');
});

test('a not-yet-existing assetRoot is created before anything is spawned, so the probe is not mistaken for a missing backend', async (t) => {
  const { root, launcher, seen, adapter } = await setup(t, { noRoot: true });
  assert.deepEqual(await adapter().probe(), { angeloVersion: '3.3.2', blenderVersion: '5.3.1', launcher: await fs.realpath(launcher) });
  assert.equal((await adapter().runJob(REQUEST)).asset.file, await fs.realpath(path.join(root, 'hero.glb')));
  assert.deepEqual((await seen()).map((c) => c.op), ['version', 'version', 'session', 'export']);
});

test('version probe: no Blender line, no manifest, or an out-of-range Angelo/Blender fails closed before any job is spawned', async (t) => {
  for (const [manifestVersion, versionText, removeManifest, code, at] of [
    ['2.4.0', undefined, false, 'ENV_BACKEND_UNAVAILABLE', '/probe/angeloVersion'],
    ['4.0.0', undefined, false, 'ENV_BACKEND_UNAVAILABLE', '/probe/angeloVersion'],
    ['3.3.2', undefined, true, 'ENV_BACKEND_UNAVAILABLE', '/angelo'],
    ['3.3.2', 'Blender 5.2.3 LTS\n', false, 'ENV_BACKEND_UNAVAILABLE', '/probe/blenderVersion'],
    ['3.3.2', 'Blender 5.4.0\n', false, 'ENV_BACKEND_UNAVAILABLE', '/probe/blenderVersion'],
    ['3.3.2', 'Angelo 3.3.2\n', false, 'INVALID_ANGELO_OUTPUT', '/probe/blenderVersion'],
  ]) {
    const { behave, seen, adapter } = await setup(t, { manifestVersion, noManifest: removeManifest });
    if (versionText !== undefined) await behave({ versionText });
    await rejectsCode(() => adapter().runJob(REQUEST), code, (err) => (code !== 'ENV_BACKEND_UNAVAILABLE' || (err.httpStatus === 503 && err.exitCode === 3)) && err.path === at, `${manifestVersion} ${versionText}`);
    assert.deepEqual((await seen()).map((c) => c.op), ['version'], '版本不符时不得起任何作业');
  }
});

/**
 * 挂起会话测试夹具：显式等待 `--interactive` 会话（及孙进程）写完 `seen.jsonl`/`grandchild.pid` 并吐出
 * `MOCK_HANG_READY\n` 握手信号后再触发超时回调，消除 Windows 冷启动慢与墙钟超时之间的竞态，
 * 同时不让前置 `--version` 探针因冷启动慢误超时。
 */
function createHungSessionAdapter(adapter, options = {}) {
  let resolveReady;
  const sessionReady = new Promise((resolve) => { resolveReady = resolve; });
  const cancelled = new Set();
  let nextId = 1;
  let inSession = false;
  const timers = {
    setTimeout(fn) {
      const id = nextId++;
      if (inSession) sessionReady.then(() => { if (!cancelled.has(id)) fn(); });
      return id;
    },
    clearTimeout(id) { cancelled.add(id); },
  };
  const spawnFn = (cmd, argv, opts) => {
    const child = spawn(cmd, argv, opts);
    if (argv.includes('--interactive')) {
      inSession = true;
      let buf = '';
      const onData = (chunk) => {
        buf += String(chunk);
        if (buf.includes('MOCK_HANG_READY\n')) {
          child.stdout?.off('data', onData);
          resolveReady();
        }
      };
      child.stdout?.on('data', onData);
    }
    return child;
  };
  return adapter({ ...options, spawnFn, timers });
}

test('timeout kills the hung session; nonzero exit surfaces code and stderr tail', async (t) => {
  const { behave, seen, adapter } = await setup(t);
  await behave({ hang: true });
  await rejectsCode(() => createHungSessionAdapter(adapter, { maxTimeoutMs: 400 }).runJob(REQUEST), 'TIMEOUT_ANGELO_JOB', (err) => err.httpStatus === 504 && err.exitCode === 124 && /400ms/.test(err.message));
  assert.deepEqual((await seen()).map((c) => c.op), ['version', 'session']);
  await behave({ exit: 7, stderr: 'x'.repeat(5000) + 'CUDA OOM' });
  await rejectsCode(() => adapter().runJob(REQUEST), 'ENV_ANGELO_FAILED', (err) => err.exitCode === 7 && err.httpStatus === 503 && err.stderrTail.length === 2000 && err.stderrTail.endsWith('CUDA OOM'));
});

test('default timers wire globalThis.setTimeout to abort a hung child without wall-clock startup race', async (t) => {
  const { adapter } = await setup(t);
  let killedSignal = null;
  const fakeChild = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null, signalCode: null,
    kill(signal) { killedSignal = signal; fakeChild.signalCode = signal; fakeChild.emit('exit', null, signal); return true; },
  });
  await rejectsCode(() => adapter({ maxTimeoutMs: 20, spawnFn: () => fakeChild }).runJob(REQUEST, { probeFirst: false }), 'TIMEOUT_ANGELO_JOB', (err) => /20ms/.test(err.message));
  assert.equal(killedSignal, 'SIGTERM');
});

/** /proc/<pid>/stat 的状态位；comm 可含空格与括号，故取最后一个 ')' 之后隔一位的字符。 */
const statState = (stat) => stat[stat.lastIndexOf(')') + 2] ?? null;
const procStateOf = (pid) => {
  try { return statState(fsSync.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return null; }
};
/** 存活判定：kill(pid, 0) 报 ESRCH 即已退出；僵尸（状态 Z）只剩待收尸的表项，同样视为已终止。 */
const alive = (pid) => {
  try { process.kill(pid, 0); } catch (err) { return err?.code === 'EPERM'; }
  return procStateOf(pid) !== 'Z';
};

test('timeout reaps the whole process tree: a grandchild holding the inherited pipes neither delays the error nor survives', async (t) => {
  const { dir, behave, seen, adapter } = await setup(t);
  await behave({ hang: 'grandchild' });
  let grandchildPid = 0;
  t.after(() => { if (grandchildPid && alive(grandchildPid)) process.kill(grandchildPid, 'SIGKILL'); });
  await rejectsCode(() => createHungSessionAdapter(adapter, { maxTimeoutMs: 600 }).runJob(REQUEST), 'TIMEOUT_ANGELO_JOB', (err) => /600ms/.test(err.message));
  assert.deepEqual((await seen()).map((c) => c.op), ['version', 'session']);
  grandchildPid = Number(await fs.readFile(path.join(dir, 'grandchild.pid'), 'utf8'));
  assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
  assert.equal(alive(grandchildPid), false, '孙进程必须随整棵进程树一起被回收');
});

test('a grandchild that ignores SIGTERM is already dead the moment the timeout error is returned', async (t) => {
  const { dir, behave, adapter } = await setup(t);
  await behave({ hang: 'grandchild-stubborn' });
  let grandchildPid = 0;
  // 只作断言失败时的兜底清理，不参与判定
  t.after(() => { if (grandchildPid && alive(grandchildPid)) process.kill(grandchildPid, 'SIGKILL'); });
  await rejectsCode(() => createHungSessionAdapter(adapter, { maxTimeoutMs: 600 }).runJob(REQUEST), 'TIMEOUT_ANGELO_JOB');
  grandchildPid = Number(await fs.readFile(path.join(dir, 'grandchild.pid'), 'utf8'));
  assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
  // 不轮询、不等待：回收必须在 reject 之前落定
  assert.equal(alive(grandchildPid), false, '拿到超时错误时孙进程必须已经终止');
});

test('a symlinked or junctioned .angelo-jobs pointing outside the asset root is refused and nothing is written there', async (t) => {
  const outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-angelo-outside-')));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  const { root, behave, seen, adapter } = await setup(t);
  // junction 在 Windows 上不需要管理员权限，POSIX 上按目录符号链接处理，两种宿主同一条路径
  for (const target of [outside, path.join(outside, 'not-created-yet')]) {
    await fs.rm(path.join(root, '.angelo-jobs'), { recursive: true, force: true });
    await fs.symlink(target, path.join(root, '.angelo-jobs'), 'junction');
    await rejectsCode(() => adapter().runJob(REQUEST, { probeFirst: false }), 'INVALID_ANGELO_JOB_DIR', (err) => err.path === '/angelo');
    assert.deepEqual(await fs.readdir(outside), [], '资产根外不得留下任何文件');
  }
  assert.equal(await fs.stat(path.join(outside, 'not-created-yet')).then(() => 'created', () => 'absent'), 'absent');
  assert.deepEqual(await seen(), [], '规格目录被拒后不得起任何子进程');

  // 目录是真的，规格文件本身被换成指向根外的符号链接：rename 只换目录项，不跟着链接往外写
  await fs.rm(path.join(root, '.angelo-jobs'), { force: true });
  await fs.mkdir(path.join(root, '.angelo-jobs'));
  await fs.symlink(path.join(outside, 'spec.job.json'), path.join(root, '.angelo-jobs', `${JOB}.job.json`), 'file');
  await behave({ bytesHex: GLB_HEX });
  await adapter().runJob(REQUEST, { probeFirst: false });
  assert.deepEqual(await fs.readdir(outside), [], '规格文件的符号链接不得把请求写根外');
  assert.equal(await fs.lstat(path.join(root, '.angelo-jobs', `${JOB}.job.json`)).then((st) => st.isSymbolicLink()), false, '规格文件应已被换成普通文件');
  // 跳过前置探针时，版本号在核对资产前补读一次，元数据里不留空
  assert.deepEqual((await seen()).map((c) => c.op), ['session', 'version', 'export']);

  // 工作目录同样只当不可信路径：mkdir recursive 对指向根外的链接静默成功，建完必须复核，被拒后不起任何子进程
  const work = (base) => path.join(base, '.angelo-jobs', `${JOB}.work`);
  const linked = await setup(t);
  await fs.mkdir(path.join(linked.root, '.angelo-jobs'));
  await fs.symlink(outside, work(linked.root), 'junction');
  await rejectsCode(() => linked.adapter().runJob(REQUEST, { probeFirst: false }), 'INVALID_ANGELO_JOB_DIR', (err) => err.path === '/angelo' && /工作目录/.test(err.message));
  assert.deepEqual(await fs.readdir(outside), [], '工作目录指向根外时不得往外写 scene.blend');
  assert.deepEqual(await linked.seen(), [], '工作目录被拒后不得起任何子进程');

  // 工作目录是真的，里面的 scene.blend 被换成指向根外文件的符号链接：文件链接沿用上面规格文件的写法
  const victim = path.join(outside, 'victim.blend');
  await fs.writeFile(victim, 'not this job');
  const inner = await setup(t);
  await fs.mkdir(work(inner.root), { recursive: true });
  await fs.symlink(victim, path.join(work(inner.root), 'scene.blend'), 'file');
  await rejectsCode(() => inner.adapter().runJob(REQUEST, { probeFirst: false }), 'INVALID_ANGELO_ASSET', (err) => err.path === '/angelo' && /scene\.blend/.test(err.message));
  assert.equal(await fs.readFile(victim, 'utf8'), 'not this job', 'scene.blend 的符号链接不得把会话内容写根外');
  assert.deepEqual(await inner.seen(), [], 'scene.blend 被拒后不得起任何子进程');
});

test('skipping the probe with an explicit command still hands both child processes the resolved launcher as --binary; a missing launcher is refused before anything is written', async (t) => {
  const { bundle, launcher, seen, adapter } = await setup(t);
  await adapter().runJob(REQUEST, { probeFirst: false });
  const real = await fs.realpath(launcher);
  for (const call of await seen()) {
    if (call.op === 'version') continue;
    assert.equal(call.argv[call.argv.indexOf('--binary') + 1], real, `${call.op} 的 --binary 须是启动器的真实路径`);
  }
  const missing = await setup(t);
  await rejectsCode(() => missing.adapter({ angeloBin: path.join(bundle, 'no-such-angelo') }).runJob(REQUEST, { probeFirst: false }), 'ENV_BACKEND_UNAVAILABLE');
  assert.deepEqual(await fs.readdir(missing.root), [], '启动器解析不了时不得建工作目录、不得写规格文件');
  assert.deepEqual(await missing.seen(), [], '不得起任何子进程');
});

test('malformed GLB JSON structures are refused as INVALID_ANGELO_ASSET, never as a bare TypeError', () => {
  const accessors = [{}, { min: [0, 0, 0], max: [1, 1, 1] }];
  const valid = { asset: { version: '2.0' }, nodes: [{ mesh: 0 }], meshes: [{ primitives: [{ attributes: { POSITION: 1 } }] }], accessors, skins: [{ joints: [0] }] };
  for (const malformed of [
    { meshes: {} }, { meshes: [null] }, { meshes: [{ primitives: [null] }] }, { meshes: [{ primitives: 'bad' }] },
    { skins: 'bad' }, { skins: [null] }, { skins: [{ joints: 5 }] },
    { nodes: {} }, { nodes: [null] }, { accessors: 'bad' }, { accessors: [null] },
  ]) {
    assert.throws(() => inspectGlb(buildGlb({ ...valid, ...malformed })), (err) => err instanceof CoreError && err.code === 'INVALID_ANGELO_ASSET' && err.path === '/asset/glb', JSON.stringify(malformed));
  }
  assert.equal(inspectGlb(buildGlb({ ...valid, skins: undefined })).bones, 0, '不带 skin 的资产照常通过');
});

test('a malformed GLB that Angelo did write is refused as INVALID_ANGELO_ASSET and removed from the asset root', async (t) => {
  for (const malformed of [{ meshes: [{ primitives: [null] }] }, { skins: 'bad' }]) {
    const { root, behave, adapter } = await setup(t);
    const json = { asset: { version: '2.0' }, nodes: [{ mesh: 0 }], meshes: [{ primitives: [{ attributes: { POSITION: 1 } }] }], accessors: [{}, { min: [0, 0, 0], max: [1, 1, 1] }], ...malformed };
    await behave({ bytesHex: buildGlb(json).toString('hex') });
    await rejectsCode(() => adapter().runJob(REQUEST), 'INVALID_ANGELO_ASSET', (err) => err.path === '/asset/glb', JSON.stringify(malformed));
    assert.deepEqual(await fs.readdir(root), ['.angelo-jobs'], JSON.stringify(malformed));
  }
});

test('malformed stdout, a session step that failed and a refused export each fail closed with a field path', async (t) => {
  for (const [behavior, code, at] of [
    [{ sessionRaw: '{"ready":' }, 'INVALID_ANGELO_OUTPUT', '/angelo'],
    [{ readyFalse: true }, 'INVALID_ANGELO_OUTPUT', '/angelo'],
    [{ failAt: 0, error: 'tool refused' }, 'ENV_ANGELO_FAILED', '/angelo/steps/0'],
    [{ dropLast: true }, 'ENV_ANGELO_FAILED', '/angelo/steps/0'],
    [{ exportRaw: '{"ok":' }, 'INVALID_ANGELO_OUTPUT', '/angelo'],
    [{ exportOk: false }, 'ENV_ANGELO_FAILED', '/angelo'],
    [{ written: false }, 'ENV_ANGELO_FAILED', '/angelo'],
    [{ declaredBytes: MAX_ASSET_BYTES + 1 }, 'INVALID_ANGELO_ASSET', '/angelo'],
  ]) {
    const { root, behave, adapter } = await setup(t);
    await behave({ bytesHex: GLB_HEX, ...behavior });
    await rejectsCode(() => adapter().runJob(REQUEST), code, (err) => err.path === at, JSON.stringify(behavior));
    // 这次导出落盘却没过核对的文件已被删掉：资产根里不留被拒的资产
    assert.deepEqual(await fs.readdir(root), ['.angelo-jobs'], JSON.stringify(behavior));
  }
  const { behave, adapter } = await setup(t);
  await behave({ stdoutBytes: 1024 * 1024 + 1 });
  await rejectsCode(() => adapter().runJob(REQUEST, { probeFirst: false }), 'INVALID_ANGELO_OUTPUT', (err) => err.path === '/angelo' && /1 MiB/.test(err.message));
});

test('asset whitelist and integrity: symlink escape, size/digest drift, stale or corrupt GLB never hand off', async (t) => {
  const outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-angelo-outside-')));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  await fs.writeFile(path.join(outside, 'model.glb'), buildGlb());
  const { root, behave, seen, adapter } = await setup(t);
  for (const [index, [behavior, code, check, label]] of [
    [{ bytesHex: GLB_HEX, linkTarget: outside }, 'INVALID_ANGELO_ASSET', (err) => /符号链接/.test(err.message), '导出目标是符号链接'],
    [{ noWrite: true }, 'INVALID_ANGELO_ASSET', () => true, '声称成功却无文件'],
    [{ makeDir: true, declaredBytes: 300 }, 'INVALID_ANGELO_OUTPUT', (err) => /不是普通文件/.test(err.message) && !/EISDIR/.test(err.message), '导出路径为同名目录'],
    [{ bytesHex: GLB_HEX, declaredBytes: 300 }, 'INVALID_ANGELO_ASSET', () => true, '大小与声明不符'],
    [{ bytesHex: '' }, 'INVALID_ANGELO_ASSET', (err) => err.path === '/asset/glb', '零字节'],
    [{ bytesHex: 'not-a-glb-at-all--pad!' }, 'INVALID_ANGELO_ASSET', (err) => err.path === '/asset/glb', '非 GLB'],
    [{ bytesHex: GLB_HEX.slice(0, 80) }, 'INVALID_ANGELO_ASSET', () => true, '截断'],
    [{ bytesHex: brokenGlb((bytes) => bytes.write('glTX', 0, 'ascii')) }, 'INVALID_ANGELO_ASSET', (err) => err.received === '魔数不是 glTF', '魔数错'],
    [{ bytesHex: brokenGlb((bytes) => bytes.writeUInt32LE(bytes.length + 4, 8)) }, 'INVALID_ANGELO_ASSET', (err) => err.received === '声明长度与文件不符', '声明长度不符'],
    [{ bytesHex: buildGlb({ asset: { version: '2.0' }, meshes: [], nodes: [{}] }).toString('hex') }, 'INVALID_ANGELO_ASSET', (err) => err.path === '/asset/glb', '无网格'],
    [{ bytesHex: buildGlb({ asset: { version: '2.0' }, meshes: [{ primitives: [{ attributes: {} }] }], nodes: [{ mesh: 0 }] }).toString('hex') }, 'INVALID_ANGELO_ASSET', (err) => err.received === '网格图元的 POSITION 访问器缺 min/max 包围盒', '图元没有顶点包围盒'],
  ].entries()) {
    await behave(behavior);
    // 每个用例用自己的资产名：被拒的同名目录留给上一例，不挡下一例的导出
    const run = await adapter().runJob({ ...REQUEST, output: { name: `m${index}` } }).then((value) => value, (error) => error);
    assert.ok(run instanceof CoreError && run.code === code && check(run), `${label}: ${run instanceof CoreError ? run.message : '错误放行'}`);
  }
  assert.deepEqual((await seen()).map((c) => c.op), Array.from({ length: 33 }, (_, i) => ['version', 'session', 'export'][i % 3]));
  // 资产根里留着上一次的合法 GLB，这次导出声称成功却没有覆盖它：旧文件不能冒充这次的结果
  await behave({ bytesHex: GLB_HEX });
  await adapter().runJob(REQUEST);
  const fresh = await fs.stat(path.join(root, 'hero.glb'));
  await behave({ stale: true });
  await rejectsCode(() => adapter().runJob(REQUEST), 'INVALID_ANGELO_ASSET', (err) => /没有覆盖/.test(err.message));
  assert.equal((await fs.stat(path.join(root, 'hero.glb'))).mtimeMs, fresh.mtimeMs, '没动过的旧文件要留着');
});

test('env inheritance: omitting env inherits host process.env and PATH lookup; explicit env isolates', async (t) => {
  const { seen, adapter } = await setup(t);
  const prev = process.env.ANGELO_TEST_HOST_SENTINEL;
  process.env.ANGELO_TEST_HOST_SENTINEL = 'host-visible';
  t.after(() => { if (prev === undefined) delete process.env.ANGELO_TEST_HOST_SENTINEL; else process.env.ANGELO_TEST_HOST_SENTINEL = prev; });
  let passedEnv = Symbol('unset');
  const spy = (cmd, argv, opts) => { passedEnv = opts.env; return spawn(cmd, argv, opts); };
  await adapter({ spawnFn: spy }).probe();
  assert.equal(passedEnv, undefined, '省略 env 时须向 spawn 透传 undefined');
  await adapter({ env: { ANGELO_TEST_EXPLICIT: '1' }, spawnFn: spy }).probe();
  assert.deepEqual(passedEnv, { ANGELO_TEST_EXPLICIT: '1' });
  await adapter({ env: {} }).probe();
  const [inherited, isolated, empty] = await seen();
  assert.equal(inherited.env.marker, 'host-visible');
  assert.ok(inherited.env.path, '省略 env 时子进程 PATH 须非空');
  assert.equal(inherited.env.path, process.env.PATH ?? null);
  assert.equal(inherited.env.home, process.env.HOME ?? null);
  assert.equal(inherited.env.systemRoot, process.env.SystemRoot ?? null);
  // Windows/libuv 在 spawn 精简 env 时仍可能保留系统 PATH，故按自定义哨兵键校验隔离语义
  assert.equal(isolated.env.marker, null);
  assert.equal(isolated.env.only, '1');
  assert.equal(empty.env.marker, null);
  assert.equal(empty.env.only, null);
});

test('adapter options, launcher resolution and handoff alias fail closed; missing binary is ENV_BACKEND_UNAVAILABLE', async (t) => {
  const { root, bundle, launcher, adapter } = await setup(t);
  assert.throws(() => createAngeloAdapter({ command: process.execPath, assetRoot: 'relative/root', angeloBin: launcher }), (err) => err.code === 'INVALID_VALUE' && err.path === '/assetRoot');
  assert.throws(() => createAngeloAdapter({ command: process.execPath, assetRoot: root }), (err) => err.path === '/angeloBin');
  assert.throws(() => createAngeloAdapter({ command: ' ', assetRoot: root, angeloBin: launcher }), (err) => err.path === '/command');
  assert.throws(() => createAngeloAdapter({ command: process.execPath, assetRoot: root, angeloBin: launcher, args: '--file' }), (err) => err.path === '/adapter');
  assert.throws(() => createAngeloAdapter({ command: process.execPath, assetRoot: root, angeloBin: launcher, env: 'bad' }), (err) => err.path === '/adapter');
  assert.throws(() => createAngeloAdapter({ command: process.execPath, assetRoot: root, angeloBin: launcher, timers: {} }), (err) => err.path === '/adapter');
  await rejectsCode(() => adapter({ angeloBin: path.join(bundle, 'no-such-angelo') }).runJob(REQUEST, { probeFirst: false }), 'ENV_BACKEND_UNAVAILABLE');
  await rejectsCode(() => adapter().runJob({ ...REQUEST, kind: 'rigged-mesh' }), 'INVALID_ANGELO_CONTRACT', (err) => err.path === '/request/kind');
  // 安装目录里的解释器与无头入口：按探针的主次版本号找目录，缺一样就报后端不可用，不猜别的版本
  // 内存清单的键按本平台的分隔符拼：适配器交回的是 path.join 的结果，Windows 上是反斜杠
  const BIN = path.join('5.3', 'python', 'bin');
  const SCRIPTS = path.join('5.3', 'scripts', 'angelo');
  const tree = { [BIN]: ['python3.13', 'python3.13-config'], [SCRIPTS]: ['angelo_headless_app.py', 'angelo_cli.py'] };
  assert.deepEqual(await resolveBundleLauncher(bundle, '5.3.1', async (dir) => tree[dir.slice(bundle.length + 1)] ?? null),
    { python: path.join(bundle, '5.3', 'python', 'bin', 'python3.13'), script: path.join(bundle, '5.3', 'scripts', 'angelo', 'angelo_headless_app.py') });
  assert.equal(await resolveBundleLauncher(bundle, '5.3.1', async () => null), null, '安装目录读不到');
  for (const [pythonBin, scripts] of [[['python3.13-config'], tree[SCRIPTS]], [['python3.13'], ['angelo_cli.py']]]) {
    assert.equal(await resolveBundleLauncher(bundle, '5.3.1', async (dir) => ({ [BIN]: pythonBin, [SCRIPTS]: scripts })[dir.slice(bundle.length + 1)] ?? null), null);
  }
  assert.equal(await resolveBundleLauncher(bundle, 'five', async () => []), null);
  const run = { request: REQUEST, response: { result: { meta: META } }, asset: { file: 'f', sha256: SHA, bytes: 1, glb: {} } };
  assert.throws(() => createAngeloHandoff(run, { alias: 'hero;rm -rf' }), (err) => err.code === 'INVALID_VALUE' && err.path === '/handoff/alias');
  assert.throws(() => createAngeloHandoff({ ...run, request: {} }), (err) => err.path === '/handoff/alias');
  // 响应校验对资产路径、摘要、字节数与元数据逐项设卡
  const response = (asset = {}, meta = META) => ({ format: 'angelo-job/0.2', ok: true, result: { asset: { file: 'hero.glb', sha256: SHA, bytes: 300, ...asset }, meta } });
  assert.equal(validateAngeloJobResponse(response()).result.asset.file, 'hero.glb');
  for (const [value, at] of [
    [response({ file: '../../escape.glb' }), '/response/result/asset/file'],
    [response({ file: '/abs.glb' }), '/response/result/asset/file'],
    [response({ file: 'Hero.glb' }), '/response/result/asset/file'],
    [response({ sha256: 'abc' }), '/response/result/asset/sha256'],
    [response({ bytes: 19 }), '/response/result/asset/bytes'],
    [response({}, { ...META, angeloVersion: '2.4.0' }), '/result/meta/angeloVersion'],
    [response({}, { ...META, blenderVersion: '5.4.0' }), '/result/meta/blenderVersion'],
    [response({}, { ...META, unit: 'cm' }), '/result/meta/unit'],
    [response({}, { ...META, bbox: { min: [1, 0, 0], max: [0, 1, 1] } }), '/result/meta/bbox'],
    [response({}, { ...META, skeleton: { rigged: true, bones: 0 } }), '/result/meta/skeleton'],
    [response({}, { ...META, materials: -1 }), '/result/meta/materials'],
  ]) assert.throws(() => validateAngeloJobResponse(value), (err) => err.code === 'INVALID_ANGELO_CONTRACT' && err.path === at, at);
});

test('GLB bounds follow node transforms: a mirrored half and a cycle or a bad transform are caught structurally', () => {
  assert.deepEqual(inspectGlb(buildGlb()), GLB_CHECKS);
  const withNodes = (nodes) => buildGlb({ asset: { version: '2.0' }, nodes, meshes: [{ primitives: [{ attributes: { POSITION: 1 } }] }], accessors: [{}, { min: [0, 0, 0], max: [1, 1, 1] }] }).toString('hex');
  // 子节点先于父节点出现：父链照样能走通
  assert.deepEqual(inspectGlb(Buffer.from(withNodes([{ mesh: 0 }, { children: [0], translation: [10, 0, 0] }]), 'hex')).bbox, { min: [10, 0, 0], max: [11, 1, 1] });
  for (const [nodes, why] of [
    [[{ children: [1] }, { children: [0] }], /成环/],
    [[{ mesh: 0, rotation: [0, 'x', 0, 1] }], /不是有限数/],
    [[{ children: [0] }], /成环/],
  ]) assert.throws(() => inspectGlb(Buffer.from(withNodes(nodes), 'hex')), (err) => err.code === 'INVALID_ANGELO_ASSET' && err.path === '/asset/glb' && why.test(err.received));
  assert.throws(() => inspectGlb(Buffer.from(buildGlb({ asset: { version: '2.0' }, nodes: [{}], meshes: [{ primitives: [{ attributes: { POSITION: 1 } }] }] }), 'hex')), (err) => err.path === '/asset/glb');
});

test('GPL-3.0 boundary: Angelo may only register as an isolated subprocess plugin, never in-process', () => {
  const manifest = { format: 'plugin-manifest/1.0', version: '3.3.2', entry: 'index.mjs', executorDigest: `sha256:${SHA}`, kind: 'render-backend', backendId: 'ext.angelo' };
  assert.deepEqual(ANGELO_ISOLATION, { id: 'ext.angelo', license: 'GPL-3.0-only', isolation: 'subprocess' });
  assert.equal(validatePluginManifest({ ...manifest, ...ANGELO_ISOLATION }).isolation, 'subprocess');
  assert.throws(() => validatePluginManifest({ ...manifest, ...ANGELO_ISOLATION, isolation: 'in-process' }), CoreError);
});
