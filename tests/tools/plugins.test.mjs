// 外部插件装载（beiming plugin）：示例插件过后端一致性检查；装上后能力清单看得到、经八动词试渲与出片；
// 入口被改、种类或隔离这一版不支持、去掉登记，各自的表现。全部用临时目录当 BEIMING_HOME。
// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createV4McpServer } from '../../core/api/mcp.mjs';
import { validateFramePacket, validateRenderBackend } from '../../core/kernel/spi.mjs';
import { decodePng } from '../../beiming/observe/sheet.mjs';
import { loadV4Runtime } from '../../beiming/api/render-runtime.mjs';
import { createRenderBackend } from '../../examples/plugins/solid-color/backend.mjs';

const BEIMING = fileURLToPath(new URL('../../tools/cli.mjs', import.meta.url));
const EXAMPLE = fileURLToPath(new URL('../../examples/plugins/solid-color/', import.meta.url));
const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { windowsHide: true }).error?.code !== 'ENOENT';

async function tempDir(t, prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

/** 以 home 当 BEIMING_HOME 跑 beiming <args>；cwd 是使用者敲命令所在的目录。 */
function beiming(home, args, cwd = process.cwd()) {
  const env = { ...process.env, BEIMING_HOME: home };
  delete env.BEIMING_CWD;
  return spawnSync(process.execPath, [BEIMING, ...args], { cwd, env, encoding: 'utf8', timeout: 60_000, windowsHide: true });
}
const capabilities = (home) => {
  const r = beiming(home, ['capabilities', '--json']);
  assert.equal(r.status, 0, r.stderr);
  return { caps: JSON.parse(r.stdout), stderr: r.stderr };
};
const backendRow = (caps, id) => caps.backends.find((b) => b.id === id);

/** 复制一份示例插件到临时目录，可以改它而不碰仓库里的。 */
async function copyExample(t) {
  const dir = path.join(await tempDir(t, 'beiming-plugin-src-'), 'solid-color');
  await fs.cp(EXAMPLE, dir, { recursive: true });
  return dir;
}

test('示例插件过后端一致性检查：过 validateRenderBackend、同一帧两次渲染逐字节相同、尺寸等于请求、帧间不同、不是纯色', async () => {
  const manifest = JSON.parse(await fs.readFile(path.join(EXAMPLE, 'plugin.json'), 'utf8'));
  const backend = validateRenderBackend(createRenderBackend({ manifest }));
  assert.equal(backend.id, manifest.backendId);
  for (const [width, height] of [[64, 36], [2, 2], [33, 7]]) {
    const session = await backend.open({ id: 's01', output: { size: [width, height] } });
    const a = validateFramePacket(await session.renderFrame(5));
    const b = validateFramePacket(await session.renderFrame(5));
    assert.deepEqual([a.width, a.height, a.pixels.length], [width, height, width * height * 4]);
    assert.ok(Buffer.from(a.pixels.buffer).equals(Buffer.from(b.pixels.buffer)), '同一帧逐字节相同');
    const c = await session.renderFrame(6);
    assert.ok(!Buffer.from(a.pixels.buffer).equals(Buffer.from(c.pixels.buffer)), '相邻帧不同');
    assert.notDeepEqual([...a.pixels.subarray(0, 3)], [...a.pixels.subarray(-4, -1)], '左右两端颜色不同（不是纯色）');
    await session.close();
  }
});

test('beiming plugin add 的相对路径按使用者敲命令的目录（BEIMING_CWD）算；list 看得到可用；能力清单里是可用的后端', async (t) => {
  const home = await tempDir(t, 'beiming-plugin-home-');
  const added = beiming(home, ['plugin', 'add', 'solid-color', '--json'], path.dirname(EXAMPLE.replace(/[\\/]$/, '')));
  assert.equal(added.status, 0, added.stdout + added.stderr);
  const data = JSON.parse(added.stdout).data;
  assert.deepEqual([data.id, data.version, data.kind, data.license, data.backendId], ['solid-color', '1.0.0', 'render-backend', 'MIT', 'ext.solid-color']);
  assert.equal(data.dir, await fs.realpath(EXAMPLE));

  const listed = beiming(home, ['plugin', 'list', '--json']);
  assert.equal(listed.status, 0, listed.stderr);
  assert.deepEqual(JSON.parse(listed.stdout).data.plugins.map((p) => [p.id, p.status]), [['solid-color', 'available']]);

  const { caps, stderr } = capabilities(home);
  assert.deepEqual([backendRow(caps, 'ext.solid-color').available, backendRow(caps, 'ext.solid-color').status], [true, 'available']);
  assert.deepEqual(caps.plugins.map((p) => [p.id, p.status]), [['solid-color', 'available']]);
  assert.ok(!JSON.stringify(caps.plugins).includes(home), '能力清单不带本机目录');
  assert.equal(stderr, '');

  const missing = beiming(home, ['plugin', 'add', 'no-such-dir'], home);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /不存在/);
});

test('经八动词开一部用示例插件的最小片：probe 返回一帧 PNG，run 的 render 出片带逐帧哈希', async (t) => {
  const home = await tempDir(t, 'beiming-plugin-e2e-');
  assert.equal(beiming(home, ['plugin', 'add', EXAMPLE]).status, 0);
  const mcp = createV4McpServer({ dataDir: home, ...(await loadV4Runtime({ home, log: (line) => assert.fail(line) })) });
  let id = 0;
  const call = async (name, args) => JSON.parse((await mcp.handleMessage({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } })).result.content[0].text);

  const caps = await call('capabilities', { view: 'full' });
  assert.equal(backendRow(caps, 'ext.solid-color').available, true);
  const shot = { id: 's01', in: 0, out: 12, backend: 'ext.solid-color', module: 'unused.mjs', colorRef: 'srgb', cards: [] };
  const opened = await call('compile', { op: 'open', id: 'demo', spec: { irVersion: '1.0', seed: 0, output: { size: [320, 180], fps: '24/1', frames: 12 }, shots: [shot] } });
  assert.equal(opened.rev, 1, JSON.stringify(opened));

  const probe = await call('probe', { filmId: 'demo', shotId: 's01', frame: 6, maxWidth: 160 });
  assert.equal(probe.ok, true, JSON.stringify(probe.error));
  assert.deepEqual([probe.preview.width, probe.preview.height, probe.preview.flat], [160, 90, false]);
  const png = decodePng(Buffer.from(probe.preview.dataUrl.split(',')[1], 'base64'));
  assert.deepEqual([png.width, png.height], [160, 90]);

  if (!hasFfmpeg) return t.skip('缺少 ffmpeg，出片这一段没跑');
  const run = await call('run', { filmId: 'demo', action: 'render' });
  assert.equal(run.status, 'succeeded', JSON.stringify(run.error));
  assert.equal(run.result.frames, 12);
  const { frames } = JSON.parse(await fs.readFile(path.join(home, 'films', 'demo', 'artifacts', run.jobId, 'frames.json'), 'utf8'));
  assert.equal(frames.length, 12);
  assert.ok(frames.every((h) => /^[0-9a-f]{64}$/.test(h)), '逐帧哈希');
  assert.equal(new Set(frames).size, 12, '颜色随帧号变，每帧不同');
});

test('入口文件改了一个字符：插件被拒绝装载，能力清单显示摘要变了，内置后端照常可用；去掉登记后能力清单里不再有它', async (t) => {
  const home = await tempDir(t, 'beiming-plugin-tamper-');
  const dir = await copyExample(t);
  assert.equal(beiming(home, ['plugin', 'add', dir]).status, 0);
  const entry = path.join(dir, 'backend.mjs');
  await fs.writeFile(entry, (await fs.readFile(entry, 'utf8')).replace('48 帧转一圈', '49 帧转一圈'));

  const { caps, stderr } = capabilities(home);
  const row = backendRow(caps, 'ext.solid-color');
  assert.deepEqual([row.available, row.status], [false, 'digest-changed']);
  assert.match(row.reason, /摘要/);
  assert.deepEqual(caps.plugins.map((p) => [p.status, p.statusText]), [['digest-changed', '摘要变了']]);
  assert.equal(backendRow(caps, 'beiming-webgpu').available, true);
  assert.match(stderr, /插件 solid-color 没有装载（摘要变了）/);
  const listed = JSON.parse(beiming(home, ['plugin', 'list', '--json']).stdout).data.plugins;
  assert.deepEqual(listed.map((p) => p.status), ['digest-changed']);

  await fs.rm(dir, { recursive: true });
  assert.deepEqual(JSON.parse(beiming(home, ['plugin', 'list', '--json']).stdout).data.plugins.map((p) => p.status), ['missing']);

  const removed = beiming(home, ['plugin', 'remove', 'solid-color']);
  assert.equal(removed.status, 0, removed.stderr);
  const after = capabilities(home).caps;
  assert.equal(backendRow(after, 'ext.solid-color'), undefined);
  assert.deepEqual(after.plugins, []);
  assert.equal(beiming(home, ['plugin', 'remove', 'solid-color']).status, 2, '没登记过的 id');
});

test('清单种类写成 audio-provider 或隔离写成 subprocess：plugin add 明确报这一版不支持，不登记', async (t) => {
  const home = await tempDir(t, 'beiming-plugin-unsupported-');
  const dir = await copyExample(t);
  const manifestPath = path.join(dir, 'plugin.json');
  const base = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  const variants = [
    [{ ...base, kind: 'audio-provider', commercialLicense: true, tiers: ['tier1'] }, /这一版还不支持装载 audio-provider 类插件/],
    [{ ...base, kind: 'audio-provider' }, /这一版还不支持装载 audio-provider 类插件/],
    [{ ...base, isolation: 'subprocess' }, /这一版还不支持 subprocess 隔离/],
  ];
  for (const [manifest, message] of variants) {
    await fs.writeFile(manifestPath, JSON.stringify(manifest));
    const r = beiming(home, ['plugin', 'add', dir, '--json']);
    assert.equal(r.status, 4, r.stdout);
    const body = JSON.parse(r.stdout);
    assert.equal(body.error.code, 'contract.unsupported');
    assert.match(body.error.message, message);
  }
  await fs.writeFile(manifestPath, JSON.stringify({ ...base, executorDigest: `sha256:${'0'.repeat(64)}` }));
  const wrong = beiming(home, ['plugin', 'add', dir, '--json']);
  assert.equal(JSON.parse(wrong.stdout).error.code, 'contract.digest-mismatch');
  assert.match(JSON.parse(wrong.stdout).error.message, new RegExp(base.executorDigest));
  assert.deepEqual(JSON.parse(beiming(home, ['plugin', 'list', '--json']).stdout).data.plugins, []);
});

test('插件用北冥自带后端的名字或别名（哪怕这台机器没接通那个后端）：plugin add 拒收；手改登记表绕过去，启动时也不装，能力清单里那一行不会被点亮', async (t) => {
  // ext.raea 是自带后端 beiming-raea 在后端工厂里的别名：不拦的话登记时会落到自带后端那一行
  for (const [backendId, builtinRow, message] of [['ext.blender', 'ext.blender', /ext\.blender 是北冥自带后端的名字/], ['ext.raea', 'beiming-raea', /ext\.raea 是北冥自带后端 beiming-raea 的别名/]]) {
    const home = await tempDir(t, 'beiming-plugin-reserved-');
    const dir = await copyExample(t);
    const manifestPath = path.join(dir, 'plugin.json');
    const base = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    await fs.writeFile(manifestPath, JSON.stringify({ ...base, backendId }));
    const refused = beiming(home, ['plugin', 'add', dir, '--json']);
    assert.notEqual(refused.status, 0, backendId);
    assert.match(JSON.parse(refused.stdout).error.message, message);
    assert.deepEqual(JSON.parse(beiming(home, ['plugin', 'list', '--json']).stdout).data.plugins, []);

    await fs.writeFile(path.join(home, 'plugins.json'), JSON.stringify({ format: 'beiming-plugins/1.0', plugins: [{ id: base.id, dir: await fs.realpath(dir), entryDigest: base.executorDigest }] }));
    const { caps, stderr } = capabilities(home);
    assert.equal(backendRow(caps, builtinRow).available, false, `${backendId}：没接通的自带后端不会被插件点亮`);
    assert.notEqual(backendRow(caps, builtinRow).status, 'available');
    assert.deepEqual(caps.plugins.map((p) => p.status), ['load-failed']);
    assert.match(stderr, /自带后端/);
    assert.deepEqual(JSON.parse(beiming(home, ['plugin', 'list', '--json']).stdout).data.plugins.map((p) => p.status), ['load-failed'], 'plugin list 不把它显示成可用');
  }
});

test('数据目录：第一次 plugin add 建出来的目录权限是 0700；相对的 BEIMING_HOME 和 capabilities --data-dir 都按敲命令的目录算；只看帮助不建目录', async (t) => {
  const work = await tempDir(t, 'beiming-plugin-cwd-');
  const added = beiming('rel-home', ['plugin', 'add', EXAMPLE], work);
  assert.equal(added.status, 0, added.stderr);
  const home = path.join(work, 'rel-home');
  const stat = await fs.stat(home);
  if (process.platform !== 'win32') assert.equal(stat.mode & 0o777, 0o700);
  assert.ok((await fs.readFile(path.join(home, 'plugins.json'), 'utf8')).includes('solid-color'));

  const elsewhere = await tempDir(t, 'beiming-plugin-elsewhere-');
  const viaFlag = beiming(elsewhere, ['capabilities', '--json', '--data-dir', 'rel-home'], work);
  assert.equal(viaFlag.status, 0, viaFlag.stderr);
  assert.equal(backendRow(JSON.parse(viaFlag.stdout), 'ext.solid-color').available, true);
  assert.equal(backendRow(capabilities(elsewhere).caps, 'ext.solid-color'), undefined);

  for (const args of [['plugin', 'list', '--help'], ['plugin', 'add', '--help'], ['capabilities', '--help']]) {
    const r = beiming('never-made', args, work);
    assert.equal(r.status, 0, r.stderr);
  }
  await assert.rejects(fs.stat(path.join(work, 'never-made')), { code: 'ENOENT' });
});

test('登记表或插件清单坏了：自带后端照常，能力清单列出原因且不带本机目录；plugin remove 不动插件目录里的文件', async (t) => {
  const home = await tempDir(t, 'beiming-plugin-broken-');
  const dir = await copyExample(t);
  assert.equal(beiming(home, ['plugin', 'add', dir]).status, 0);
  await fs.writeFile(path.join(dir, 'plugin.json'), '{ 不是 JSON');
  const broken = capabilities(home).caps;
  assert.equal(backendRow(broken, 'beiming-webgpu').available, true);
  assert.deepEqual(broken.plugins.map((p) => p.status), ['invalid']);
  assert.match(broken.plugins[0].reason, /<插件目录>/);
  assert.ok(!JSON.stringify(broken).includes(await fs.realpath(dir)), '能力清单里不出现本机目录');

  assert.equal(beiming(home, ['plugin', 'remove', 'solid-color']).status, 0);
  assert.deepEqual((await fs.readdir(dir)).sort(), (await fs.readdir(EXAMPLE)).sort(), '插件目录里的文件原样在');

  await fs.writeFile(path.join(home, 'plugins.json'), '{ 也不是 JSON');
  const { caps, stderr } = capabilities(home);
  assert.equal(backendRow(caps, 'beiming-webgpu').available, true);
  assert.deepEqual(caps.plugins.map((p) => p.status), ['invalid']);
  assert.match(stderr, /plugins\.json/);
  assert.ok(!JSON.stringify(caps).includes(await fs.realpath(home)), '登记表坏了时能力清单里也不出现本机目录');
  const noValue = beiming(home, ['capabilities', '--json', '--data-dir']);
  assert.equal(noValue.status, 2, '--data-dir 不给值是用法错误');
  assert.doesNotMatch(noValue.stderr, /plugins\.json/, '写在末尾又没给值时，不回退去读默认数据目录的登记表');
  // 写在末尾、后面跟的是别的参数、等号后面是空的、写了两次而后一次没给值，都算没给值：不能把「--json」当目录名去建、去读
  const work = await tempDir(t, 'beiming-plugin-novalue-');
  for (const args of [['capabilities', '--json', '--data-dir'], ['capabilities', '--data-dir', '--json'], ['capabilities', '--data-dir=', '--json'], ['capabilities', '--data-dir', 'given-home', '--data-dir']]) {
    const r = beiming('unused-home', args, work);
    assert.equal(r.status, 2, `${args.join(' ')}：${r.stderr}`);
    assert.match(r.stderr, /--data-dir 后面要跟一个目录/);
  }
  assert.deepEqual(await fs.readdir(work), [], '用法错误时不建任何目录');
});

test('--data-dir 写在末尾又没给值：capabilities 和 mcp connect 都只报用法错误，不装载、不执行默认数据目录里登记的插件', async (t) => {
  const home = await tempDir(t, 'beiming-plugin-trailing-');
  const dir = await copyExample(t);
  // 入口一被执行就在自己旁边留一个记号；清单的摘要锁跟着改成新入口的，登记和装载才会放行
  const entry = path.join(dir, 'backend.mjs');
  await fs.appendFile(entry, "\nimport { writeFileSync as leaveMark } from 'node:fs';\nleaveMark(new URL('./loaded.marker', import.meta.url), '1');\n");
  const manifestPath = path.join(dir, 'plugin.json');
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  const digest = `sha256:${createHash('sha256').update(await fs.readFile(entry)).digest('hex')}`;
  await fs.writeFile(manifestPath, JSON.stringify({ ...manifest, executorDigest: digest }));
  const marker = path.join(dir, 'loaded.marker');
  const added = beiming(home, ['plugin', 'add', dir]);
  assert.equal(added.status, 0, added.stderr);

  await fs.rm(marker, { force: true });
  assert.equal(backendRow(capabilities(home).caps, 'ext.solid-color').available, true);
  await fs.stat(marker); // 对照：正常启动确实会执行入口，记号管用
  await fs.rm(marker);

  const caps = beiming(home, ['capabilities', '--json', '--data-dir']);
  assert.equal(caps.status, 2, caps.stderr);
  assert.match(caps.stderr, /--data-dir 后面要跟一个目录/);
  const mcp = beiming(home, ['mcp', 'connect', '--data-dir']);
  assert.notEqual(mcp.status, 0, 'mcp connect 的 --data-dir 不给值同样报错');
  await assert.rejects(fs.stat(marker), { code: 'ENOENT' }, '用法错误退出前没有执行插件入口');
});

test('两个插件写了同一个后端标识：plugin list 和能力清单都只认先登记的那个，后一个写明被占用', async (t) => {
  const home = await tempDir(t, 'beiming-plugin-dup-');
  const second = await copyExample(t);
  const manifestPath = path.join(second, 'plugin.json');
  const base = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  await fs.writeFile(manifestPath, JSON.stringify({ ...base, id: `${base.id}-two` }));
  for (const dir of [EXAMPLE, second]) assert.equal(beiming(home, ['plugin', 'add', dir]).status, 0);
  const listed = JSON.parse(beiming(home, ['plugin', 'list', '--json']).stdout).data.plugins;
  assert.deepEqual(listed.map((p) => p.status), ['available', 'load-failed']);
  assert.match(listed[1].reason, /已经被另一个插件占用/);
  assert.deepEqual(capabilities(home).caps.plugins.map((p) => p.status), ['available', 'load-failed']);
});
