// 外置网格整备的锁、命令行和文件交接。替身用当前可执行文件，真实工具只在指定路径时运行。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { condArgs, loadLock, parseReport, resolveCond, runCond } from '../../engine/native/cond-cli.mjs';
import { platformKey } from '../../engine/native/runtime.mjs';
import { validateGLB } from '../../engine/native/bridge/validate.mjs';

const ENTRY = fileURLToPath(new URL('../../engine/native/cond-cli.mjs', import.meta.url));
const PREPARE = join(dirname(ENTRY), 'prepare.mjs');
const VERSION = process.versions.node;
const cond = { exe: process.execPath, version: VERSION, verified: true, binarySha256: 'a'.repeat(64) };
const pipe = '| weld()';
const quant = 'KHR_mesh_quantization';
const withoutBin = () => { const env = { ...process.env }; delete env.BNE_COND_BIN; delete env.BNE_ALLOW_VERSION; return env; };
const lockWith = (binarySha256, version = VERSION) => ({ version, platforms: { [platformKey()]: { binarySha256 } } });
const cli = (args, env = withoutBin()) => spawnSync(process.execPath, args, { encoding: 'utf8', env, timeout: 30000 });
// 工具被要求写到哪：--out 或 --glb 后面那一项，落在输出目录下本次运行独占的临时目录里。
const target = args => args[args.findIndex(a => a === '--out' || a === '--glb') + 1];
const leftovers = dir => readdirSync(dir).filter(n => n.startsWith('.cond-'));

function workspace(t) {
  // 适配器把路径解析成真实路径再用，这里也取真实路径，断言才能逐字比较。
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'bne-cond-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// 单位立方体的六个面按向外的绕序各拆两个三角形，两个相邻面共享边上的顶点。
function cubeGlb(quantized = false) {
  const xyz = [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]];
  // 归一化有符号短整数用 32767 表示 1，VEC3 末尾补齐到四字节边界。
  const max = quantized ? 32767 : 1;
  const positions = quantized ? new Int16Array(xyz.flatMap(p => [...p.map(v => v * max), 0])) : new Float32Array(xyz.flat());
  const indices = new Uint32Array([0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 3, 7, 6, 3, 6, 2, 0, 4, 7, 0, 7, 3, 1, 2, 6, 1, 6, 5]);
  const bin = Buffer.concat([Buffer.from(positions.buffer), Buffer.from(indices.buffer)]);
  const json = Buffer.from(JSON.stringify({
    asset: { version: '2.0' }, ...(quantized ? { extensionsUsed: [quant], extensionsRequired: [quant] } : {}),
    scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }], meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    buffers: [{ byteLength: bin.length }], bufferViews: [
      { buffer: 0, byteLength: positions.byteLength, ...(quantized ? { byteStride: 8 } : {}) },
      { buffer: 0, byteOffset: positions.byteLength, byteLength: indices.byteLength },
    ],
    accessors: [
      { bufferView: 0, componentType: quantized ? 5122 : 5126, ...(quantized ? { normalized: true } : {}), count: xyz.length, type: 'VEC3', min: [0, 0, 0], max: [max, max, max] },
      { bufferView: 1, componentType: 5125, count: indices.length, type: 'SCALAR' },
    ],
  }));
  const jsonSize = Math.ceil(json.length / 4) * 4;
  const header = Buffer.alloc(20);
  header.write('glTF'); header.writeUInt32LE(2, 4); header.writeUInt32LE(28 + jsonSize + bin.length, 8);
  header.writeUInt32LE(jsonSize, 12); header.write('JSON', 16);
  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(bin.length); binHeader.write('BIN', 4);
  return Buffer.concat([header, json, Buffer.alloc(jsonSize - json.length, 0x20), binHeader, bin]);
}

function files(t) {
  const dir = workspace(t);
  const sources = join(dir, 'source models');
  mkdirSync(sources);
  const input = join(sources, 'cube.glb'), out = join(dir, 'mesh.glb');
  writeFileSync(input, cubeGlb());
  return { input, out, neighbor: out + '.part.glb', dir };
}

test('整备工具的锁有版本、来源、许可、取得说明和三个平台记录', async () => {
  const lock = await loadLock();
  for (const k of ['$note', 'upstream', 'version', 'sourceCommit', 'license', 'licenseName', 'usageBoundary', 'fetch', 'platforms']) assert.ok(lock[k], k);
  assert.equal(lock.version, '0.4.0');
  for (const key of ['macos-arm64', 'windows-x64', 'linux-x64']) {
    const entry = lock.platforms[key];
    assert.ok(entry.binary && entry.verified && Object.hasOwn(entry, 'binarySha256'), key);
  }
});

test('resolveCond 将缺少变量或可执行文件归为环境错误', async t => {
  await assert.rejects(resolveCond({ env: {} }), { exitCode: 3, code: 'env.no-cond' });
  await assert.rejects(resolveCond({ env: { BNE_COND_BIN: 'missing' }, cwd: workspace(t) }), { exitCode: 3, code: 'env.bad-cond' });
});

test('resolveCond 核对版本及哈希，显式放行仅适用于不同版本', async () => {
  const env = { ...withoutBin(), BNE_COND_BIN: process.execPath };
  const sha = createHash('sha256').update(readFileSync(process.execPath)).digest('hex');
  const result = await resolveCond({ env, lock: lockWith(null) });
  assert.equal(result.verified, 'unlocked');
  assert.equal(result.version, VERSION);
  assert.equal(result.binarySha256, sha);
  assert.equal((await resolveCond({ env, lock: lockWith(sha) })).verified, true);
  await assert.rejects(resolveCond({ env: { ...env, BNE_ALLOW_VERSION: VERSION }, lock: lockWith('0'.repeat(64)) }), { exitCode: 3, code: 'env.cond-hash' });
  const other = lockWith('0'.repeat(64), '0.4.0');
  await assert.rejects(resolveCond({ env, lock: other }), { exitCode: 3, code: 'env.cond-version' });
  assert.equal((await resolveCond({ env: { ...env, BNE_ALLOW_VERSION: VERSION }, lock: other })).verified, 'allowed');
});

test('condArgs 默认严格，仅显式允许量化时改用量化导出', () => {
  const opts = { input: 'in.glb', out: 'out.glb', pipe };
  const start = ['eval', '--in', opts.input, '-e', pipe];
  assert.deepEqual(condArgs(opts), [...start, '--strict', '--json', '--out', opts.out]);
  assert.deepEqual(condArgs({ ...opts, strict: false }), [...start, '--no-strict', '--json', '--out', opts.out]);
  assert.deepEqual(condArgs({ ...opts, allowQuantized: true }), [...start, '--strict', '--json', '--glb', opts.out, '--quantize']);
  assert.ok(!condArgs({ ...opts, allowQuantized: 'true' }).includes('--quantize'));
  for (const invalid of ['', null, 3, ' | weld()', 'weld()']) assert.throws(() => condArgs({ ...opts, pipe: invalid }), { exitCode: 2, code: 'usage.cond-pipe' });
});

test('parseReport 取最后一个对象行，忽略空行、其他 JSON 值和日志', () => {
  assert.deepEqual(parseReport('{}\r\n {"ok":true} \n[1]\nnull\n{"bad"\n'), { ok: true });
  assert.equal(parseReport(' \n文字\n[]\n'), null);
});

test('整备成功后用校验过的 GLB 替换旧文件，子进程在输入目录使用完整路径', async t => {
  const { input, out, neighbor, dir } = files(t), env = withoutBin();
  const old = '已有模型', bytes = cubeGlb();
  writeFileSync(out, old); writeFileSync(neighbor, '别人的文件');
  const spawn = async (exe, args, opts) => {
    assert.equal(exe, cond.exe);
    const part = target(args);
    assert.equal(dirname(dirname(part)), dir);
    assert.match(basename(dirname(part)), /^\.cond-/);
    assert.equal(basename(part), 'mesh.glb');
    assert.deepEqual(args, ['eval', '--in', input, '-e', pipe, '--no-strict', '--json', '--out', part]);
    assert.deepEqual(opts, { cwd: dirname(input), env, timeoutMs: 5000, label: '网格整备' });
    assert.equal(readFileSync(out, 'utf8'), old);
    writeFileSync(part, bytes);
    return { code: 0, stdout: '{"ok":true,"tris":12}', stderr: '' };
  };
  const result = await runCond({ input: relative(process.cwd(), input), out, strict: false, timeoutMs: 5000, pipe, cond, env, spawn });
  assert.deepEqual(result.report, { ok: true, tris: 12 });
  assert.equal(result.glb.sceneTriangles, 12);
  assert.deepEqual(result.cond, { version: VERSION, verified: true, binarySha256: cond.binarySha256 });
  assert.equal(result.out, out);
  assert.deepEqual(readFileSync(out), bytes);
  assert.equal(readFileSync(neighbor, 'utf8'), '别人的文件');
  assert.deepEqual(leftovers(dir), []);
});

test('严格断言回滚映射为退出 4，保留候选指标与旧模型', async t => {
  const { input, out, dir } = files(t);
  writeFileSync(out, '旧文件');
  const candidate = { ok: false, tris: 12, errors: ['assert tris failed: 12'] };
  for (const report of [candidate, null]) {
    const spawn = async () => ({ code: 3, stdout: JSON.stringify(report), stderr: '' });
    await assert.rejects(runCond({ input, out, pipe, cond, spawn }), e => {
      assert.equal(e.exitCode, 4);
      assert.equal(e.code, 'contract.cond-rollback');
      assert.deepEqual(e.candidate, report);
      if (report) assert.ok(e.message.includes(report.errors[0]));
      return true;
    });
    assert.equal(readFileSync(out, 'utf8'), '旧文件');
    assert.deepEqual(leftovers(dir), []);
  }
});

test('缺产物、坏 GLB、工具出错或抛出超时都清理临时文件并保留旧模型', async t => {
  const { input, out, dir } = files(t);
  writeFileSync(out, '旧文件');
  for (const [code, bytes, exitCode, errorCode, message] of [
    [0, null, 4, 'contract.cond-no-output', /没有写出/],
    [0, '半成品', 4, 'contract.cond-glb', /文件太短/],
    [1, '半成品', 1, 'failure.cond-run', /最后一行$/],
    [2, '半成品', 1, 'failure.cond-usage', /参数/],
    [7, '半成品', 1, 'failure.cond-run', /退出码 7/],
    [124, '半成品', 124, 'timeout.process', /超时/],
  ]) {
    const spawn = async (exe, args) => {
      if (bytes !== null) writeFileSync(target(args), bytes);
      if (code === 124) throw Object.assign(new Error('超时'), { exitCode, code: errorCode });
      return { code, stdout: '{}', stderr: '第一行\n最后一行\n  \n' };
    };
    await assert.rejects(runCond({ input, out, pipe, cond, spawn }), { exitCode, code: errorCode, message });
    assert.equal(readFileSync(out, 'utf8'), '旧文件');
    assert.deepEqual(leftovers(dir), []);
  }
});

test('runCond 只在量化放行时接收量化文件，并叠加调用方的结构期望', async t => {
  const { input, out, dir } = files(t);
  const spawn = async (exe, args) => { writeFileSync(target(args), cubeGlb(true)); return { code: 0, stdout: '{}', stderr: '' }; };
  const opts = { input, out, pipe, cond, spawn };
  await assert.rejects(runCond(opts), { exitCode: 4, code: 'contract.cond-glb', message: /KHR_mesh_quantization/ });
  // 调用方自带的扩展名单不算数：没有显式放行量化就照旧拒收。
  await assert.rejects(runCond({ ...opts, validate: { allowExtensions: [quant] } }), { exitCode: 4, code: 'contract.cond-glb', message: /KHR_mesh_quantization/ });
  await assert.rejects(runCond({ ...opts, allowQuantized: true, validate: { animated: true } }), { exitCode: 4, message: /动画/ });
  assert.ok(!existsSync(out));
  assert.deepEqual(leftovers(dir), []);
  assert.equal((await runCond({ ...opts, allowQuantized: true })).glb.sceneTriangles, 12);
});

test('runCond 对无效目标、不存在的输入和坏管线报用法错误，不动目录里已有的文件，也不新建目录', async t => {
  const { input, out, neighbor, dir } = files(t);
  const spawn = async () => assert.fail('参数没验完就启动了工具');
  writeFileSync(neighbor, '别人的文件');
  await assert.rejects(runCond({ input, out: out + '.obj', pipe, cond, spawn }), { exitCode: 2, code: 'usage.cond-out' });
  await assert.rejects(runCond({ input: input + '.missing', out, pipe, cond, spawn }), { exitCode: 2, code: 'usage.cond-input' });
  await assert.rejects(runCond({ input, out: join(dir, 'new', 'mesh.glb'), pipe: 'weld()', cond, spawn }), { exitCode: 2, code: 'usage.cond-pipe' });
  await assert.rejects(runCond({ input, out, pipe, cond, spawn, timeoutMs: 0 }), { exitCode: 2, code: 'usage.cond-timeout' });
  assert.equal(readFileSync(neighbor, 'utf8'), '别人的文件');
  assert.ok(!existsSync(out) && !existsSync(join(dir, 'new')));
  assert.deepEqual(leftovers(dir), []);
});

test('runCond 拒绝把结果写回源文件，经目录链接指到同一个文件也算', async t => {
  const { input, dir } = files(t), bytes = cubeGlb();
  const spawn = async () => assert.fail('输出就是输入时不该启动工具');
  const same = { exitCode: 2, code: 'usage.cond-same-file' };
  await assert.rejects(runCond({ input, out: input, pipe, cond, spawn }), same);
  await assert.rejects(runCond({ input: relative(process.cwd(), input), out: join(dirname(input), '..', 'source models', 'cube.glb'), pipe, cond, spawn }), same);
  // 目录联接在三个平台都不需要额外权限。
  symlinkSync(dirname(input), join(dir, 'alias'), 'junction');
  await assert.rejects(runCond({ input, out: join(dir, 'alias', 'cube.glb'), pipe, cond, spawn }), same);
  assert.deepEqual(readFileSync(input), bytes);
  assert.deepEqual(leftovers(dirname(input)), []);
});

test('目录链接后面跟 .. 的输入按文件系统的解析结果认：指回输出文件就拒绝，否则读的就是解析出来的那个文件',
  { skip: process.platform === 'win32' && 'Windows 按字面折叠 ..，没有这种差别' }, async t => {
    const dir = workspace(t), bytes = cubeGlb();
    mkdirSync(join(dir, 'assets', 'sub'), { recursive: true });
    // 字面折叠后是 <dir>/cube.glb，文件系统解析出来却是 <dir>/assets/cube.glb。
    writeFileSync(join(dir, 'cube.glb'), '另一个文件');
    writeFileSync(join(dir, 'assets', 'cube.glb'), bytes);
    symlinkSync(join(dir, 'assets', 'sub'), join(dir, 'link'));
    const input = [dir, 'link', '..', 'cube.glb'].join(sep), source = join(dir, 'assets', 'cube.glb');
    const refuse = async () => assert.fail('输出就是输入时不该启动工具');
    await assert.rejects(runCond({ input, out: source, pipe, cond, spawn: refuse }), { exitCode: 2, code: 'usage.cond-same-file' });
    await assert.rejects(runCond({ input: source, out: [dir, 'link', '..', 'cube.glb'].join(sep), pipe, cond, spawn: refuse }), { exitCode: 2, code: 'usage.cond-same-file' });
    assert.deepEqual(readFileSync(source), bytes);
    assert.equal(readFileSync(join(dir, 'cube.glb'), 'utf8'), '另一个文件');
    const out = join(dir, 'mesh.glb');
    const spawn = async (exe, args, opts) => {
      assert.equal(args[args.indexOf('--in') + 1], source);
      assert.equal(opts.cwd, dirname(source));
      writeFileSync(target(args), readFileSync(source));
      return { code: 0, stdout: '{}', stderr: '' };
    };
    await runCond({ input, out, pipe, cond, spawn });
    assert.deepEqual(readFileSync(out), bytes);
    // 输出路径同样交给文件系统解析：写到 link/../out.glb 落在 assets/ 里，不落在字面折叠出来的位置。
    await runCond({ input, out: [dir, 'link', '..', 'out.glb'].join(sep), pipe, cond, spawn });
    assert.deepEqual(readFileSync(join(dir, 'assets', 'out.glb')), bytes);
    assert.ok(!existsSync(join(dir, 'out.glb')));
    assert.deepEqual([...leftovers(dir), ...leftovers(join(dir, 'assets'))], []);
  });

test('输出目录不存在时自动建好，两次运行各用各的临时目录', async t => {
  const { input, dir } = files(t), seen = [];
  const spawn = async (exe, args) => { seen.push(dirname(target(args))); writeFileSync(target(args), cubeGlb()); return { code: 0, stdout: '{}', stderr: '' }; };
  const out = join(dir, 'new', 'deep', 'mesh.glb');
  await Promise.all([runCond({ input, out, pipe, cond, spawn }), runCond({ input, out: join(dir, 'new', 'deep', 'other.glb'), pipe, cond, spawn })]);
  assert.equal(new Set(seen).size, 2);
  assert.deepEqual(readdirSync(dirname(out)).sort(), ['mesh.glb', 'other.glb']);
});

test('命令行帮助、参数缺失和环境状态', () => {
  const status = cli([ENTRY, 'status']);
  assert.equal(status.status, 3);
  const lines = status.stderr.trim().split(/\r?\n/);
  assert.equal(lines.length, 2, status.stderr);
  assert.match(lines[0], /^错误\[env\.no-cond\]/);
  assert.match(lines[1], /^提示：.*cond-cli\.lock\.json.*BNE_COND_BIN/);
  assert.equal(cli([ENTRY, 'run']).status, 2);
  const help = cli([ENTRY, '--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--allow-quantized/);
  const ok = cli([ENTRY, 'status', '--json'], { ...withoutBin(), BNE_COND_BIN: process.execPath, BNE_ALLOW_VERSION: VERSION });
  assert.equal(ok.status, 0, ok.stderr);
  const data = JSON.parse(ok.stdout).data;
  assert.deepEqual(data, { exe: process.execPath, platform: platformKey(), version: VERSION, verified: 'allowed', binarySha256: data.binarySha256 });
  assert.match(data.binarySha256, /^[0-9a-f]{64}$/);
});

test('命令行回滚把候选指标写进 JSON 信封', t => {
  const { input, out, dir } = files(t);
  const candidate = { ok: false, tris: 12, errors: ['assert tris failed: 12'] };
  // 当前可执行文件把 argv 的首项 eval 当作输入目录里的脚本，三个平台都可直接运行。
  writeFileSync(join(dirname(input), 'eval'), `console.log(${JSON.stringify(JSON.stringify(candidate))}); process.exitCode = 3;`);
  const r = cli([ENTRY, 'run', input, '--out', out, '--pipe', '| assert(tris <= 3)', '--json'],
    { ...withoutBin(), BNE_COND_BIN: process.execPath, BNE_ALLOW_VERSION: VERSION });
  assert.equal(r.status, 4, r.stderr);
  const result = JSON.parse(r.stdout);
  assert.equal(result.error.code, 'contract.cond-rollback');
  assert.deepEqual(result.data.candidate, candidate);
  assert.ok(!existsSync(out));
  assert.deepEqual(leftovers(dir), []);
});

test('prepare 对带 condition 的外部模型检查目标、传播缺工具错误，成功后登记输入及工具版本', t => {
  const { dir, input } = files(t);
  const from = relative(dir, input), prepare = [PREPARE, dir, '--only', 'models', '--json'];
  const film = to => writeFileSync(join(dir, 'film.json'), JSON.stringify({
    route: 'b', dur: 1, fps: 24, size: [16, 16], native: { models: [{ from, to, condition: { pipe } }] },
  }));
  film('mesh.gltf');
  const bad = cli(prepare);
  assert.equal(bad.status, 4, bad.stderr);
  assert.equal(JSON.parse(bad.stdout).error.code, 'contract.model-entry');
  film('mesh.glb');
  const missing = cli(prepare), out = join(dir, 'media', 'mesh.glb');
  assert.equal(missing.status, 3, missing.stderr);
  assert.equal(JSON.parse(missing.stdout).error.code, 'env.no-cond');
  assert.ok(!existsSync(out));
  assert.deepEqual(leftovers(dirname(out)), []);
  writeFileSync(join(dirname(input), 'eval'), `
    const args = process.argv.slice(2);
    require('node:fs').copyFileSync(args[args.indexOf('--in') + 1], args[args.indexOf('--out') + 1]);
    console.log('{"ok":true,"tris":12}');
  `);
  const env = { ...withoutBin(), BNE_COND_BIN: process.execPath, BNE_ALLOW_VERSION: VERSION };
  const preview = join(dir, 'preview.glb');
  const run = cli([ENTRY, 'run', input, '--out', preview, '--pipe', pipe, '--json'], env);
  assert.equal(run.status, 0, run.stderr);
  const { data } = JSON.parse(run.stdout);
  assert.equal(data.out, preview);
  assert.deepEqual(data.report, { ok: true, tris: 12 });
  assert.equal(data.glb.sceneTriangles, 12);
  assert.equal(data.cond.version, VERSION);
  const done = cli(prepare, env);
  assert.equal(done.status, 0, done.stderr);
  assert.ok(done.stderr.includes(`外部模型 mesh.glb：已整备（${pipe}），12 三角面`));
  const record = JSON.parse(readFileSync(join(dir, 'media', 'prepared.json'), 'utf8'));
  assert.equal(record.tools.cond, VERSION);
  assert.equal(record.inputs['source models/cube.glb'], createHash('sha256').update(readFileSync(input)).digest('hex'));
  assert.deepEqual(readFileSync(out), readFileSync(input));
  assert.deepEqual(leftovers(dirname(out)), []);
  // 源件就放在 media/ 里、目标又是同名文件时，整备会写回源件：直接拒绝，源件与登记都不动。
  writeFileSync(join(dir, 'film.json'), JSON.stringify({
    route: 'b', dur: 1, fps: 24, size: [16, 16], native: { models: [{ from: 'media/mesh.glb', to: 'mesh.glb', condition: { pipe } }] },
  }));
  const before = readFileSync(out), recordBefore = readFileSync(join(dir, 'media', 'prepared.json'));
  const clash = cli(prepare, env);
  assert.equal(clash.status, 2, clash.stderr);
  assert.equal(JSON.parse(clash.stdout).error.code, 'usage.cond-same-file');
  assert.deepEqual(readFileSync(out), before);
  assert.deepEqual(readFileSync(join(dir, 'media', 'prepared.json')), recordBefore);
});

test('真工具整备立方体，严格断言回滚时保留候选三角面数', { skip: !process.env.BNE_COND_BIN && '没有设置 BNE_COND_BIN' }, async t => {
  const { dir, input, out } = files(t);
  const result = await runCond({ input, out, pipe: '| weld() | fix_normals() | assert(watertight)' });
  assert.equal(result.report.ok, true);
  assert.equal((await validateGLB(out)).sceneTriangles, 12);
  const rejected = join(dir, 'rejected.glb');
  await assert.rejects(runCond({ input, out: rejected, pipe: '| assert(tris <= 3)' }), e =>
    e.exitCode === 4 && e.code === 'contract.cond-rollback' && e.candidate.tris > 3);
  assert.ok(!existsSync(rejected));
  assert.deepEqual(leftovers(dir), []);
});
