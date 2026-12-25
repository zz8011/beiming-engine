// 北冥引擎 · angelo-job/0.1 确定性契约单测：mock CLI 子进程冒充 Angelo 2.4.0，零真实模型、零 Blender、零下载。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { CoreError } from '../../kernel/errors.mjs';
import { validatePluginManifest } from '../plugin-manifest.mjs';
import { createAngeloAdapter } from './adapter.mjs';
import { ANGELO_ISOLATION, ASSET_REF, MAX_ASSET_BYTES, validateAngeloJobRequest } from './contract.mjs';
import { createAngeloHandoff } from './handoff.mjs';

const REQUEST = Object.freeze({ format: 'angelo-job/0.1', kind: 'anime-character-glb', prompt: '蓝发少女，校服', seed: 7, output: { name: 'hero', bbox: { min: [0, 0, 0], max: [0.5, 1.7, 0.3] } }, budget: { timeoutMs: 60_000 } });
const META = Object.freeze({ angeloVersion: '2.4.0', blenderVersion: '5.3.1', unit: 'm', up: 'Y', bbox: { min: [0, 0, 0], max: [1, 1, 1] }, skeleton: { rigged: false, bones: 0 }, materials: 1 });
const SHA = 'a'.repeat(64);

/** mock CLI 冒充的合法响应：asset 字段可覆盖，meta 单独给。 */
const resp = (file, { meta = META, ...asset } = {}) => ({ format: 'angelo-job/0.1', ok: true, result: { asset: { file, sha256: SHA, bytes: 300, ...asset }, meta } });

/** 代码内拼最小合法 GLB：12 字节文件头加 JSON 块，约 200 字节，夹具不落盘入库。 */
function buildGlb(json = { asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0, skin: 0 }], meshes: [{ primitives: [{ attributes: { POSITION: 1 } }] }], skins: [{}], materials: [{}] }) {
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

// mock CLI：行为读同目录 behavior.json，每次调用把收到的参数追加到 seen.jsonl 供断言。
const MOCK_SOURCE = String.raw`
import { appendFileSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
// 盘符路径只能经 fileURLToPath 取：URL 的 pathname 在 Windows 上是 /C:/…，读不到文件
const here = dirname(fileURLToPath(import.meta.url));
const b = JSON.parse(readFileSync(here + '/behavior.json', 'utf8'));
const arg = (flag) => process.argv[process.argv.indexOf(flag) + 1];
const emit = (value) => process.stdout.write(JSON.stringify(value) + '\n');
const note = (line) => appendFileSync(here + '/seen.jsonl', JSON.stringify(line) + '\n');
if (process.argv.includes('--version')) {
  note({ op: 'version', argv: process.argv.slice(2), env: { path: process.env.PATH ?? null, home: process.env.HOME ?? null, systemRoot: process.env.SystemRoot ?? null, marker: process.env.ANGELO_TEST_HOST_SENTINEL ?? null, only: process.env.ANGELO_TEST_EXPLICIT ?? null } });
  emit({ angeloVersion: b.angeloVersion ?? '2.4.0', blenderVersion: b.blenderVersion ?? '5.3.1' });
} else {
  const out = arg('--out');
  note({ op: 'job', argv: process.argv.slice(2), spec: JSON.parse(readFileSync(arg('--file'), 'utf8')), cwd: process.cwd() });
  if (b.rawStdout) { process.stdout.write(b.rawStdout); }
  else if (b.stdoutBytes) { process.stdout.write(Buffer.alloc(b.stdoutBytes, 0x61)); }
  else if (b.response) { emit(b.response); }
  else if (b.hang) {
    if (b.hang !== true) {
      // 孙进程继承 stdout/stderr 后常驻：只有杀整棵进程树才能让它松开管道
      // 'grandchild-stubborn' 的孙进程忽略 SIGTERM：只有回收链补发 SIGKILL 之后它才会死
      const script = b.hang === 'grandchild-stubborn' ? "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)" : 'setInterval(() => {}, 1000)';
      const grandchild = spawn(process.execPath, ['-e', script], { stdio: 'inherit' });
      writeFileSync(here + '/grandchild.pid', String(grandchild.pid));
    }
    setInterval(() => {}, 1000);
  }
  else if (b.exit) { process.stderr.write(b.stderr ?? ''); process.exit(b.exit); }
  else {
    const bytes = b.bytesHex === undefined ? Buffer.from(b.hex, 'hex') : Buffer.from(b.bytesHex, 'hex');
    const target = resolve(out, b.file);
    if (b.linkDirTo) { symlinkSync(resolve(out, b.linkDirTo), dirname(target), 'junction'); }
    else {
      mkdirSync(dirname(target), { recursive: true });
      if (b.noWrite) { /* 声称成功却什么都没写 */ }
      else if (b.makeDir) { mkdirSync(target, { recursive: true }); }
      else writeFileSync(target, bytes);
    }
    emit({ format: 'angelo-job/0.1', ok: true, result: { asset: { file: b.file, sha256: b.sha256 ?? createHash('sha256').update(bytes).digest('hex'), bytes: b.declaredBytes ?? bytes.length }, meta: b.meta ?? META_TEXT } });
  }
}
`.replace('META_TEXT', JSON.stringify({ ...META, bbox: { min: [0, 0, 0], max: [0.4, 1.6, 0.3] }, skeleton: { rigged: true, bones: 42 }, materials: 3 }));

const rejectsCode = (run, code, check = () => true) => assert.rejects(run, (err) => err instanceof CoreError && err.code === code && check(err), `期望 ${code}`);

async function setup(t, { noRoot = false } = {}) {
  // tmpdir 可能是符号链接或 8.3 短路径（macOS 的 /var、Windows 的 RUNNER~1）：根一律取 realpath，
  // 子进程报回的 cwd 与适配器交回的资产路径才是同一个写法
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-angelo-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'assets');
  if (!noRoot) await fs.mkdir(root);
  const mock = path.join(dir, 'mock-cli.mjs');
  await fs.writeFile(mock, MOCK_SOURCE, 'utf8');
  const behave = (behavior) => fs.writeFile(path.join(dir, 'behavior.json'), JSON.stringify(behavior), 'utf8');
  const seen = async () => (await fs.readFile(path.join(dir, 'seen.jsonl'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  // 脚本路径经 args 给：适配器把 --version / --file 追加其后，正好是真实 CLI 的参数形状
  const adapter = (options = {}) => createAngeloAdapter({ command: process.execPath, args: [mock], assetRoot: root, ...options });
  return { dir, root, behave, seen, adapter };
}

test('angelo-job/0.1 request: exact-key schema fails closed on unknown/missing fields, traversal names and bad ranges', () => {
  assert.deepEqual(validateAngeloJobRequest(structuredClone(REQUEST)), REQUEST);
  for (const [mutate, at] of [
    [(r) => { r.extra = 1; }, '/request/extra'],
    [(r) => { delete r.seed; }, '/request/seed'],
    [(r) => { r.format = 'angelo-job/0.2'; }, '/request/format'],
    [(r) => { r.prompt = '   '; }, '/request/prompt'],
    [(r) => { r.output.name = '../etc/passwd'; }, '/request/output/name'],
    [(r) => { r.output.name = 'Hero'; }, '/request/output/name'],
    [(r) => { r.output.dir = '/tmp'; }, '/request/output/dir'],
    [(r) => { r.seed = 2 ** 31; }, '/request/seed'],
    [(r) => { r.budget.timeoutMs = 10; }, '/request/budget/timeoutMs'],
    [(r) => { r.output.bbox.max = [1, 2, NaN]; }, '/request/output/bbox'],
  ]) {
    const request = structuredClone(REQUEST);
    mutate(request);
    assert.throws(() => validateAngeloJobRequest(request), (err) => err.code === 'INVALID_ANGELO_CONTRACT' && err.path === at, at);
  }
});

test('happy path: probe then job via out-of-process mock CLI; verified GLB becomes the ext.blender / beiming-page handoff', async (t) => {
  const { root, behave, seen, adapter } = await setup(t);
  await behave({ file: 'hero/model.glb', hex: GLB_HEX });
  const run = await adapter().runJob(REQUEST);
  const calls = await seen();
  assert.deepEqual(calls.map((c) => c.op), ['version', 'job']);
  assert.deepEqual(calls[0].argv, ['--version']);
  assert.equal(calls[1].argv[0], '--file');
  assert.deepEqual(calls[1].argv.slice(2), ['--out', root]);
  assert.equal(calls[1].cwd, root);
  assert.deepEqual(calls[1].spec, REQUEST);

  const handoff = createAngeloHandoff(run);
  assert.equal(handoff.format, 'angelo-handoff/0.1');
  assert.equal(handoff.source, 'ext.angelo');
  assert.equal(handoff.isolation, 'subprocess');
  assert.match(handoff.assetRef, ASSET_REF);
  assert.equal(handoff.assetRef, 'asset:angelo-hero@1');
  // 适配器交回的是 realpath：tmpdir 可能是 8.3 短路径（Windows 的 RUNNER~1）或 /var → /private/var 的符号链接，期望值同样取 realpath
  assert.deepEqual(handoff.assets, { 'asset:angelo-hero@1': await fs.realpath(path.join(root, 'hero/model.glb')) });
  assert.equal(handoff.sha256, `sha256:${createHash('sha256').update(buildGlb()).digest('hex')}`);
  assert.equal(handoff.bytes, buildGlb().length);
  assert.deepEqual(handoff.checks, { skeleton: { rigged: true, bones: 42 }, materials: 3, bbox: { min: [0, 0, 0], max: [0.4, 1.6, 0.3] }, glb: { meshes: 1, nodes: 1, materials: 1, skins: 1 } });
  assert.equal(handoff.meta.blenderVersion, '5.3.1');
  assert.deepEqual(handoff.sceneInput, { assets: { hero: 'asset:angelo-hero@1' } });
  assert.ok(Object.isFrozen(handoff) && Object.isFrozen(handoff.checks) && Object.isFrozen(handoff.assets));

  // 同一请求重跑：规格文件按请求内容哈希命名，只覆盖同一份，可安全重试
  await adapter().runJob(REQUEST);
  assert.deepEqual(await fs.readdir(path.join(root, '.angelo-jobs')), [`${createHash('sha256').update(JSON.stringify(REQUEST)).digest('hex')}.job.json`]);
  assert.equal(createAngeloHandoff(run, { alias: 'villain' }).assetRef, 'asset:angelo-villain@1');
  assert.equal(createAngeloHandoff(run).sceneInput.assets.hero, handoff.assetRef);
});

test('a not-yet-existing assetRoot is created before anything is spawned, so the probe is not mistaken for a missing backend', async (t) => {
  const { root, behave, seen, adapter } = await setup(t, { noRoot: true });
  await behave({ file: 'hero/model.glb', hex: GLB_HEX });
  const probe = await adapter().probe();
  assert.deepEqual(probe, { angeloVersion: '2.4.0', blenderVersion: '5.3.1' });
  assert.deepEqual((await adapter().runJob(REQUEST)).asset.file, await fs.realpath(path.join(root, 'hero/model.glb')));
  assert.deepEqual((await seen()).map((c) => c.op), ['version', 'version', 'job']);
});

test('version probe: Angelo or Blender mismatch fails closed before any job is spawned', async (t) => {
  for (const [probe, at] of [[{ blenderVersion: '5.3.2' }, '/probe/blenderVersion'], [{ blenderVersion: '5.2.3' }, '/probe/blenderVersion'], [{ angeloVersion: '2.3.9' }, '/probe/angeloVersion']]) {
    const { behave, seen, adapter } = await setup(t);
    await behave({ ...probe, file: 'x.glb', hex: GLB_HEX });
    await rejectsCode(() => adapter().runJob(REQUEST), 'ENV_BACKEND_UNAVAILABLE', (err) => err.httpStatus === 503 && err.exitCode === 3 && err.path === at);
    assert.deepEqual((await seen()).map((c) => c.op), ['version']);
  }
});

test('timeout kills the hung subprocess; nonzero exit surfaces code and stderr tail', async (t) => {
  const { behave, seen, adapter } = await setup(t);
  await behave({ hang: true });
  await rejectsCode(() => adapter({ maxTimeoutMs: 400 }).runJob(REQUEST), 'TIMEOUT_ANGELO_JOB', (err) => err.httpStatus === 504 && err.exitCode === 124 && /400ms/.test(err.message));
  assert.deepEqual((await seen()).map((c) => c.op), ['version', 'job']);
  await behave({ exit: 7, stderr: 'x'.repeat(5000) + 'CUDA OOM' });
  await rejectsCode(() => adapter().runJob(REQUEST), 'ENV_ANGELO_FAILED', (err) => err.exitCode === 7 && err.httpStatus === 503 && err.stderrTail.length === 2000 && err.stderrTail.endsWith('CUDA OOM'));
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
  await rejectsCode(() => adapter({ maxTimeoutMs: 600 }).runJob(REQUEST), 'TIMEOUT_ANGELO_JOB', (err) => /600ms/.test(err.message));
  assert.deepEqual((await seen()).map((c) => c.op), ['version', 'job']);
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
  await rejectsCode(() => adapter({ maxTimeoutMs: 600 }).runJob(REQUEST), 'TIMEOUT_ANGELO_JOB');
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
  const specName = `${createHash('sha256').update(JSON.stringify(REQUEST)).digest('hex')}.job.json`;
  await fs.mkdir(path.join(root, '.angelo-jobs'));
  await fs.symlink(path.join(outside, 'spec.job.json'), path.join(root, '.angelo-jobs', specName), 'file');
  await behave({ file: 'hero/model.glb', hex: GLB_HEX });
  await adapter().runJob(REQUEST, { probeFirst: false });
  assert.deepEqual(await fs.readdir(outside), [], '规格文件的符号链接不得把请求写根外');
  assert.equal(await fs.lstat(path.join(root, '.angelo-jobs', specName)).then((st) => st.isSymbolicLink()), false, '规格文件应已被换成普通文件');
  assert.deepEqual((await seen()).map((c) => c.op), ['job']);
});

test('malformed stdout and schema-violating responses fail closed with a field path', async (t) => {
  for (const [behavior, code, at] of [
    [{ rawStdout: '{"format":' }, 'INVALID_ANGELO_OUTPUT', '/angelo'],
    [{ response: { ...resp('ok.glb'), ok: false } }, 'INVALID_ANGELO_CONTRACT', '/response/ok'],
    [{ response: resp('../../escape.glb') }, 'INVALID_ANGELO_CONTRACT', '/response/result/asset/file'],
    [{ response: resp('//nas-share/evil.glb') }, 'INVALID_ANGELO_CONTRACT', '/response/result/asset/file'],
    [{ response: resp('/abs.glb') }, 'INVALID_ANGELO_CONTRACT', '/response/result/asset/file'],
    [{ response: resp('a.glb', { sha256: 'abc' }) }, 'INVALID_ANGELO_CONTRACT', '/response/result/asset/sha256'],
    [{ response: resp('a.glb', { bytes: MAX_ASSET_BYTES + 1 }) }, 'INVALID_ANGELO_CONTRACT', '/response/result/asset/bytes'],
    [{ response: resp('a.glb', { meta: { ...META, unit: 'cm' } }) }, 'INVALID_ANGELO_CONTRACT', '/result/meta/unit'],
    [{ response: resp('a.glb', { meta: { ...META, blenderVersion: '5.3.2' } }) }, 'INVALID_ANGELO_CONTRACT', '/result/meta/blenderVersion'],
    [{ response: resp('a.glb', { meta: { ...META, angeloVersion: '2.3.9' } }) }, 'INVALID_ANGELO_CONTRACT', '/result/meta/angeloVersion'],
    [{ response: resp('a.glb', { meta: { ...META, bbox: { min: [1, 0, 0], max: [0, 1, 1] } } }) }, 'INVALID_ANGELO_CONTRACT', '/result/meta/bbox'],
    [{ response: resp('a.glb', { meta: { ...META, skeleton: { rigged: true, bones: 0 } } }) }, 'INVALID_ANGELO_CONTRACT', '/result/meta/skeleton'],
  ]) {
    const { root, behave, adapter } = await setup(t);
    await behave({ ...behavior, file: behavior.response?.result.asset.file ?? 'ok.glb', hex: GLB_HEX });
    await rejectsCode(() => adapter().runJob(REQUEST), code, (err) => err.path === at, JSON.stringify(behavior));
    assert.deepEqual(await fs.readdir(root), ['.angelo-jobs']);
  }
  const { behave, adapter } = await setup(t);
  await behave({ stdoutBytes: 1024 * 1024 + 1 });
  await rejectsCode(() => adapter().runJob(REQUEST, { probeFirst: false }), 'INVALID_ANGELO_OUTPUT', (err) => err.path === '/angelo' && /1 MiB/.test(err.message));
});

test('asset whitelist and integrity: traversal, symlink escape, size/digest drift, empty or corrupt GLB never hand off', async (t) => {
  const outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-angelo-outside-')));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  // 资产根外放一份完整合法的 GLB，再把资产根里的 sub 链到它所在的目录（junction：Windows 无管理员权限也能建）：只有 realpath 核对拦得住
  await fs.writeFile(path.join(outside, 'model.glb'), buildGlb());
  const { behave, seen, adapter } = await setup(t);
  for (const [behavior, code, check, label] of [
    [{ file: 'sub/model.glb', hex: GLB_HEX, linkDirTo: outside }, 'INVALID_ANGELO_ASSET', (err) => /符号链接/.test(err.message), '符号链接逃逸'],
    [{ file: 'missing.glb', noWrite: true, hex: GLB_HEX }, 'INVALID_ANGELO_ASSET', () => true, '声称成功却无文件'],
    [{ file: 'dir.glb', makeDir: true, bytesHex: '', declaredBytes: 300 }, 'INVALID_ANGELO_OUTPUT', (err) => /不是普通文件/.test(err.message) && !/EISDIR/.test(err.message), '导出路径为同名目录'],
    [{ file: 'm.glb', hex: GLB_HEX, declaredBytes: 300 }, 'INVALID_ANGELO_ASSET', () => true, '大小与声明不符'],
    [{ file: 'm.glb', hex: GLB_HEX, sha256: '0'.repeat(64) }, 'VERIFY_ASSET_DIGEST_MISMATCH', (err) => err.httpStatus === 422, '摘要不符'],
    [{ file: 'm.glb', bytesHex: '' }, 'INVALID_ANGELO_CONTRACT', (err) => err.path === '/response/result/asset/bytes', '声明零字节'],
    [{ file: 'm.glb', bytesHex: '', declaredBytes: 300 }, 'INVALID_ANGELO_ASSET', () => true, '磁盘上是空文件'],
    [{ file: 'm.glb', bytesHex: Buffer.from('not-a-glb-at-all--pad!').toString('hex') }, 'INVALID_ANGELO_ASSET', (err) => err.path === '/asset/glb', '非 GLB'],
    [{ file: 'm.glb', bytesHex: buildGlb().subarray(0, 40).toString('hex') }, 'INVALID_ANGELO_ASSET', (err) => err.path === '/asset/glb', '截断'],
    // 其余各处全部合法，只错一处：分别只有魔数校验、文件头声明长度校验能拦住
    [{ file: 'm.glb', bytesHex: brokenGlb((bytes) => bytes.write('glTX', 0, 'ascii')) }, 'INVALID_ANGELO_ASSET', (err) => err.received === '魔数不是 glTF', '魔数错'],
    [{ file: 'm.glb', bytesHex: brokenGlb((bytes) => bytes.writeUInt32LE(bytes.length + 4, 8)) }, 'INVALID_ANGELO_ASSET', (err) => err.received === '声明长度与文件不符', '声明长度不符'],
    [{ file: 'm.glb', bytesHex: buildGlb({ asset: { version: '2.0' }, meshes: [], nodes: [{}] }).toString('hex') }, 'INVALID_ANGELO_ASSET', (err) => err.path === '/asset/glb', '无网格'],
    [{ file: 'm.glb', bytesHex: buildGlb({ asset: { version: '2.0' }, meshes: [{}], nodes: [] }).toString('hex') }, 'INVALID_ANGELO_ASSET', (err) => err.path === '/asset/glb', '无节点'],
  ]) {
    await behave(behavior);
    const run = await adapter().runJob(REQUEST).then((value) => value, (error) => error);
    assert.ok(run instanceof CoreError && run.code === code && check(run), `${label}: ${run instanceof CoreError ? run.message : '错误放行'}`);
  }
  assert.deepEqual((await seen()).map((c) => c.op), Array.from({ length: 26 }, (_, i) => (i % 2 ? 'job' : 'version')));
});

test('env inheritance: omitting env inherits host process.env and PATH lookup; explicit env isolates', async (t) => {
  const { behave, seen, adapter } = await setup(t);
  await behave({ file: 'hero/model.glb', hex: GLB_HEX });
  const prev = process.env.ANGELO_TEST_HOST_SENTINEL;
  process.env.ANGELO_TEST_HOST_SENTINEL = 'host-visible';
  t.after(() => { if (prev === undefined) delete process.env.ANGELO_TEST_HOST_SENTINEL; else process.env.ANGELO_TEST_HOST_SENTINEL = prev; });
  let passedEnv = Symbol('unset');
  const spySpawn = (cmd, argv, opts) => { passedEnv = opts.env; return spawn(cmd, argv, opts); };
  await adapter({ command: path.basename(process.execPath), spawnFn: spySpawn }).probe();
  assert.equal(passedEnv, undefined, '省略 env 时须向 spawn 透传 undefined');
  await adapter({ env: { ANGELO_TEST_EXPLICIT: '1' }, spawnFn: spySpawn }).probe();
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

test('adapter options and handoff alias fail closed; missing binary is ENV_BACKEND_UNAVAILABLE', async (t) => {
  const { root, adapter } = await setup(t);
  assert.throws(() => createAngeloAdapter({ command: process.execPath, assetRoot: 'relative/root' }), (err) => err.code === 'INVALID_VALUE' && err.path === '/assetRoot');
  assert.throws(() => createAngeloAdapter({ command: ' ', assetRoot: root }), (err) => err.path === '/command');
  assert.throws(() => createAngeloAdapter({ command: process.execPath, assetRoot: root, args: '--file' }), (err) => err.path === '/adapter');
  assert.throws(() => createAngeloAdapter({ command: process.execPath, assetRoot: root, env: 'bad' }), (err) => err.path === '/adapter');
  await rejectsCode(() => adapter({ command: path.join(root, 'no-such-angelo') }).runJob(REQUEST, { probeFirst: false }), 'ENV_BACKEND_UNAVAILABLE');
  await rejectsCode(() => adapter().runJob({ ...REQUEST, kind: 'rigged-mesh' }), 'INVALID_ANGELO_CONTRACT', (err) => err.path === '/request/kind');
  const run = { request: REQUEST, response: { result: { meta: META } }, asset: { file: 'f', sha256: SHA, bytes: 1, glb: {} } };
  assert.throws(() => createAngeloHandoff(run, { alias: 'hero;rm -rf' }), (err) => err.code === 'INVALID_VALUE' && err.path === '/handoff/alias');
  assert.throws(() => createAngeloHandoff({ ...run, request: {} }), (err) => err.path === '/handoff/alias');
});

test('GPL-3.0 boundary: Angelo may only register as an isolated subprocess plugin, never in-process', () => {
  const manifest = { format: 'plugin-manifest/1.0', version: '2.4.0', entry: 'index.mjs', executorDigest: `sha256:${SHA}`, kind: 'render-backend', backendId: 'ext.angelo' };
  assert.deepEqual(ANGELO_ISOLATION, { id: 'ext.angelo', license: 'GPL-3.0-only', isolation: 'subprocess' });
  assert.equal(validatePluginManifest({ ...manifest, ...ANGELO_ISOLATION }).isolation, 'subprocess');
  assert.throws(() => validatePluginManifest({ ...manifest, ...ANGELO_ISOLATION, isolation: 'in-process' }), CoreError);
});
