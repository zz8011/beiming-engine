// 渲染底盘的构建（build.mjs）与常驻子进程（harness.mjs 的 lineServer）的测试。纯逻辑部分任何机器都跑。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import process from 'node:process';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { COMMIT, INPUTS, KERNEL, SHADERS, WIN_ESM_HOOK, ensureNodeModules, installBin, npmInvocation, oidnKey, singleCopyProblems, sourceKey, upstreamNodeArgs, winDriveSpecifierToUrl } from './build.mjs';
import { lineServer } from './harness.mjs';

test('内核源码的来源：来源说明写了上游与固定提交，上游许可全文在，每个源文件第一行注明来源，不含本机路径', () => {
  const read = f => fs.readFileSync(path.join(KERNEL, f), 'utf8');
  const prov = read('PROVENANCE.md'), third = fs.readFileSync(path.join(KERNEL, '..', '..', '..', '..', 'THIRD-PARTY.md'), 'utf8');
  assert.ok(prov.includes('https://github.com/meshy-dev/ThreeRT'));
  assert.ok(prov.includes(COMMIT));
  assert.match(prov, /MIT/);
  const lic = read('LICENSE-upstream.txt');
  assert.match(lic, /^MIT License/);
  assert.match(lic, /Meshy LLC/);
  assert.match(lic, /Permission is hereby granted, free of charge/);
  const sources = ['src', 'shaders'].flatMap(d => fs.readdirSync(path.join(KERNEL, d)).map(f => `${d}/${f}`));
  // 从上游 pathtrace.wgsl 按阶段分出来的几段，来源行写的是上游那一个文件
  const split = ['closure', 'film', 'integrator', 'intersect', 'light', 'shader', 'volume'].map(n => `shaders/${n}.wgsl`);
  // 照 Cycles 移植的两个哈希文件、像素滤波的建表、法线的存储精度与变换分解后插值不是上游 ThreeRT 的：Apache-2.0，版权与许可写在文件头
  const cycles = ['shaders/hash.wgsl', 'src/cycles_hash.rs', 'src/pixel_filter.rs', 'src/packed_normal.rs', 'src/cycles_transform.rs'];
  // 北冥新写的文件（不是上游的，也没有照 Cycles 取东西）：MIT，文件头写版权人
  const own = ['src/pack.rs', 'src/motion.rs', 'src/nodegraph.rs', 'src/lock.rs', 'src/unwrap_guard.rs'];
  assert.equal(sources.length, 42);
  // （下面的正则里有许可标识的字样，它不是本文件的许可声明：让许可覆盖的扫描跳过这一段。）
  // REUSE-IgnoreStart
  for (const f of cycles) {
    assert.match(read(f), /^\/\/ SPDX-FileCopyrightText: 2011-2022 Blender Foundation\n(\/\/ SPDX-FileCopyrightText: .*\n)*\/\/ SPDX-License-Identifier: Apache-2\.0\n/, f);
    assert.ok(prov.includes(`\`${f}\``), `来源说明里没有 ${f}`);
  }
  // 带着照 Cycles 取的名字、数值或函数骨架的七个着色器：第一行仍是上游的来源，其后的文件头是多方许可
  for (const [f, id] of Object.entries({ integrator: 'MIT AND Apache-2.0', sample: 'MIT AND Apache-2.0', closure: 'MIT AND Apache-2.0', pathtrace: 'MIT AND Apache-2.0', intersect: 'MIT AND Apache-2.0', volume: 'MIT AND Apache-2.0', shader: 'MIT AND Apache-2.0 AND BSD-3-Clause' })) {
    const text = read(`shaders/${f}.wgsl`);
    assert.ok(text.split('\n').slice(1, 7).includes(`// SPDX-License-Identifier: ${id}`), `${f}.wgsl 的文件头`);
    assert.match(text, /^\/\/ SPDX-FileCopyrightText: 2011-2022 Blender Foundation$/m, f);
    assert.ok(prov.includes(`| \`shaders/${f}.wgsl\` | MIT`), `来源说明「照 Cycles 取的部分」里没有 ${f}.wgsl`);
  }
  // Rust 一侧带着同一类内容（着色器里那一份在 CPU 上的镜像）的三个文件，同样的文件头
  for (const f of ['src/gpu.rs', 'src/sample.rs', 'src/scene.rs']) {
    const text = read(f);
    assert.deepEqual(text.split('\n').slice(1, 5), ['// SPDX-FileCopyrightText: 2026 Meshy LLC', '// SPDX-FileCopyrightText: 2011-2022 Blender Foundation', '// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine', '// SPDX-License-Identifier: MIT AND Apache-2.0'], `${f} 的文件头`);
    assert.ok(prov.includes(`| \`${f}\` | MIT 与 Apache-2.0 |`), `来源说明「照 Cycles 取的部分」里没有 ${f}`);
    assert.ok(third.includes(`\`${path.basename(f)}\`（`), `第三方清单核心那一条里没有 ${f}`);
  }
  assert.doesNotMatch(prov, /除 `cycles_hash\.rs` 之外的全部/);
  assert.match(read('shaders/pathtrace.wgsl').split('\n').slice(0, 12).join('\n'), /ObjectExt 的字段名 receiver_light_set、lightgroup/);
  for (const f of own) {
    assert.match(read(f), /^\/\/ SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine\n\/\/ SPDX-License-Identifier: MIT\n/, f);
    assert.ok(prov.includes(`\`${f}\``), `来源说明里没有 ${f}`);
    assert.doesNotMatch(read(f), /\/Users\/|\/home\/[a-z]|192\.168\./, f);
  }
  // REUSE-IgnoreEnd
  for (const f of sources.filter(f => !cycles.includes(f) && !own.includes(f))) {
    const first = read(f).split('\n', 1)[0], from = split.includes(f) ? 'shaders/pathtrace.wgsl' : f;
    assert.ok(first.startsWith('// 源自 ThreeRT') && first.includes(COMMIT) && first.includes(`renderer/${from}`) && first.includes('MIT') && first.includes('Meshy LLC') && first.includes('PROVENANCE.md'), f);
    assert.ok(prov.includes(`\`${f}\``) || prov.includes(`\`${path.basename(f)}\``), `来源说明的文件对照里没有 ${f}`);
    assert.doesNotMatch(read(f), /\/Users\/|\/home\/[a-z]|192\.168\./, f);
  }
});

test('内核 include_str! 读的每个文件都在构建的输入里（不在的话负对照与 OIDN 2.3 的构建在拷贝的源码上编不过，摘要也不算它）', () => {
  const src = path.join(KERNEL, 'src'), core = path.join(KERNEL, '..'), covered = (f) => INPUTS.some((i) => f === i || f.startsWith(`${i}/`));
  const seen = [];
  for (const name of fs.readdirSync(src).filter((n) => n.endsWith('.rs'))) {
    for (const m of fs.readFileSync(path.join(src, name), 'utf8').matchAll(/include_(?:str|bytes)!\("([^"]+)"\)/g)) {
      const f = path.relative(core, path.resolve(src, m[1])).split(path.sep).join('/');
      seen.push(f);
      assert.ok(covered(f), `${name} 读的 ${f} 不在 build.mjs 的 INPUTS 里`);
    }
  }
  assert.ok(seen.includes('shaders/caustics.wgsl') && seen.includes('shaders/adaptive.wgsl'), seen.join(' '));
});

test('内核的包名与程序名不用上游项目名；九个移植的着色器仓库里只有一份，内核直接读它', () => {
  const cargo = fs.readFileSync(path.join(KERNEL, 'Cargo.toml'), 'utf8');
  assert.match(cargo, /^name = "beiming-core-path"$/m);
  assert.match(cargo, /^\[\[bin\]\]\nname = "core-render"$/m);
  assert.equal(SHADERS.length, 9);
  assert.deepEqual(singleCopyProblems(), []);
  for (const f of SHADERS) assert.ok(fs.existsSync(path.join(KERNEL, '..', 'shaders', f)), f);
  // 程序按源码内容的摘要命名，负对照的改错也算进摘要
  assert.match(sourceKey(), /^[0-9a-f]{16}$/);
  assert.equal(sourceKey(), sourceKey([]));
  assert.notEqual(sourceKey([{ file: 'path/src/lib.rs', from: 'a', to: 'b' }]), sourceKey());
});

test('编好的程序怎么放进缓存：临时文件各进程用各的名字，别的进程正在写的不动；带 OIDN 的程序的摘要把库目录算进去', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-install-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const from = path.join(dir, 'built'), bin = path.join(dir, 'bin', 'core-render-0123');
  fs.writeFileSync(from, 'mine');
  fs.mkdirSync(path.dirname(bin));
  fs.writeFileSync(`${bin}.tmp`, 'other');
  installBin(from, bin);
  assert.equal(fs.readFileSync(bin, 'utf8'), 'mine');
  assert.deepEqual(fs.readdirSync(path.dirname(bin)).sort(), ['core-render-0123', 'core-render-0123.tmp']);
  assert.equal(fs.readFileSync(`${bin}.tmp`, 'utf8'), 'other');
  // 程序里写死了指向库目录的 rpath：库目录换了地方，缓存里的那份就加载不了库，得另编一份
  const lib = d => ({ dir: d, platform: 'x-y', entry: { files: { 'libOpenImageDenoise.so': 'a'.repeat(64) } } });
  assert.match(oidnKey(lib('/opt/a/lib'), 'oidn'), /^[0-9a-f]{16}$/);
  assert.notEqual(oidnKey(lib('/opt/a/lib'), 'oidn'), oidnKey(lib('/opt/b/lib'), 'oidn'));
  assert.equal(oidnKey(lib('/opt/a/lib'), 'oidn'), oidnKey(lib('/opt/a/bin/../lib'), 'oidn'));
  assert.notEqual(oidnKey(lib('/opt/a/lib'), 'oidn'), oidnKey(lib('/opt/a/lib'), 'oidn23'));
  assert.notEqual(oidnKey(lib('/opt/a/lib'), 'oidn'), sourceKey());
});

test('常驻子进程：一启动就退出的，往它的管道写不成未捕获的异常，关的时候照样等得到它的退出码', { timeout: 10_000 }, async () => {
  const s = lineServer(process.execPath, ['-e', 'process.exit(3)'], { stdio: ['pipe', 'pipe', 'ignore'] });
  const closed = once(s.p, 'close');
  assert.equal((await s.lines.next()).done, true);
  await closed;
  s.p.stdin.write('{}\n');
  assert.deepEqual(await s.close(), { code: 3, signal: null });
  // 起不来的程序同样等得到，不成未捕获的 error 事件
  const none = lineServer(path.join(os.tmpdir(), 'beiming-no-such-renderer'), [], { stdio: ['pipe', 'pipe', 'ignore'] });
  assert.equal((await none.lines.next()).done, true);
  assert.equal((await none.close()).error?.code, 'ENOENT');
});

test('上游 npm 依赖安装：优先 node 直跑 npm-cli.js（避免 Windows 上 npm.cmd 无 shell 报 EINVAL），回退时 Windows 带 shell', t => {
  const winDrive = ['D', ':'].join('');
  const winNode = path.win32.join(winDrive, 'tools', 'node', 'node.exe');
  const winNpmCli = path.win32.join(winDrive, 'tools', 'node', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const customCli = path.win32.join(winDrive, 'custom', 'npm-cli.js');
  const posixNode = '/opt/node/bin/node';
  const posixNpmCli = '/opt/node/lib/node_modules/npm/bin/npm-cli.js';

  assert.deepEqual(
    npmInvocation({ platform: 'win32', execPath: winNode, env: {}, exists: p => p === winNpmCli }),
    { cmd: winNode, args: [winNpmCli], shell: false },
  );
  assert.deepEqual(
    npmInvocation({ platform: 'win32', execPath: winNode, env: { npm_execpath: customCli }, exists: p => p === customCli }),
    { cmd: winNode, args: [customCli], shell: false },
  );
  assert.deepEqual(
    npmInvocation({ platform: 'win32', execPath: winNode, env: { npm_execpath: path.win32.join(winDrive, 'tools', 'pnpm.cjs') }, exists: () => false }),
    { cmd: 'npm.cmd', args: [], shell: true },
  );
  assert.deepEqual(
    npmInvocation({ platform: 'linux', execPath: posixNode, env: {}, exists: p => p === posixNpmCli }),
    { cmd: posixNode, args: [posixNpmCli], shell: false },
  );
  assert.deepEqual(
    npmInvocation({ platform: 'darwin', execPath: posixNode, env: {}, exists: () => false }),
    { cmd: 'npm', args: [], shell: false },
  );

  // 用假 npm-cli.js 实跑 ensureNodeModules：校验参数、写锁标记、重复调用跳过、锁变动重跑、非零退出报 missing
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-npm-ci-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lockFile = path.join(dir, 'package-lock.json');
  const logFile = path.join(dir, 'calls.log');
  const fakeCli = path.join(dir, 'npm-cli.js');
  fs.writeFileSync(lockFile, '{"lockfileVersion":3,"v":1}\n');
  fs.writeFileSync(fakeCli, `import fs from 'node:fs';
if (process.env.FAIL_NPM === '1') { console.error('simulated failure'); process.exit(1); }
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(process.argv.slice(2)) + '\\n');
`);
  const invoke = { cmd: process.execPath, args: [fakeCli], shell: false };
  ensureNodeModules({ root: dir, invoke });
  ensureNodeModules({ root: dir, invoke });
  assert.deepEqual(
    fs.readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l)),
    [['ci', '--ignore-scripts', '--no-audit', '--no-fund']],
  );
  fs.writeFileSync(lockFile, '{"lockfileVersion":3,"v":2}\n');
  ensureNodeModules({ root: dir, invoke });
  assert.equal(fs.readFileSync(logFile, 'utf8').trim().split('\n').length, 2);
  fs.writeFileSync(lockFile, '{"lockfileVersion":3,"v":3}\n');
  assert.throws(
    () => ensureNodeModules({ root: dir, env: { ...process.env, FAIL_NPM: '1' }, invoke }),
    e => Boolean(e.missing) && /npm ci 失败/.test(e.message),
  );

  if (process.platform === 'win32') {
    const cur = npmInvocation();
    const r1 = spawnSync(cur.cmd, [...cur.args, '--version'], { encoding: 'utf8', shell: cur.shell, windowsHide: true });
    assert.equal(r1.error, undefined);
    assert.equal(r1.status, 0, r1.stderr);
    const fb = npmInvocation({ exists: () => false });
    assert.deepEqual(fb, { cmd: 'npm.cmd', args: [], shell: true });
    const r2 = spawnSync(fb.cmd, [...fb.args, '--version'], { encoding: 'utf8', shell: fb.shell, windowsHide: true });
    assert.equal(r2.error, undefined);
    assert.equal(r2.status, 0, r2.stderr);
  }
});

test('Windows 上游脚本 ESM 路径兼容：带盘符路径自动转 file:// URL，其余说明符原样放行', async t => {
  const winDrive = ['D', ':'].join('');
  const winPath = path.win32.join(winDrive, 'work dir', 'a#1', '..', 'tests', 'render', 'scene 100%.ts');
  assert.equal(
    winDriveSpecifierToUrl(winPath, { platform: 'linux' }),
    `file:///${winDrive}/work%20dir/tests/render/scene%20100%25.ts`,
  );
  assert.equal(
    winDriveSpecifierToUrl(`${winDrive}/tests/render/a.ts`, { platform: 'linux' }),
    `file:///${winDrive}/tests/render/a.ts`,
  );
  for (const keep of ['./lib.ts', '../a.mjs', '@threert/scene', 'node:fs', `file:///${winDrive}/a.ts`, 'data:text/javascript,', '/abs/posix/a.ts']) {
    assert.equal(winDriveSpecifierToUrl(keep, { platform: 'linux' }), keep);
  }
  const hookHref = pathToFileURL(WIN_ESM_HOOK).href;
  assert.deepEqual(upstreamNodeArgs('script.ts', ['--out', 'o'], { platform: 'win32' }), ['--import', hookHref, 'script.ts', '--out', 'o']);
  assert.deepEqual(upstreamNodeArgs('script.ts', ['--out', 'o'], { platform: 'darwin' }), ['script.ts', '--out', 'o']);

  // 真实 Node 子进程对照：不带钩子时盘符绝对路径触发 ERR_UNSUPPORTED_ESM_URL_SCHEME，带上钩子后不再触发该错误
  const fakeDriveSpec = path.win32.join(winDrive, 'beiming-no-such-dir', 'mod.mjs');
  const raw = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(fakeDriveSpec)});`], { encoding: 'utf8' });
  assert.notEqual(raw.status, 0);
  assert.match(raw.stderr, /ERR_UNSUPPORTED_ESM_URL_SCHEME/);

  const hooked = spawnSync(process.execPath, ['--import', hookHref, '--input-type=module', '-e', `await import(${JSON.stringify(fakeDriveSpec)});`], { encoding: 'utf8' });
  assert.notEqual(hooked.status, 0);
  assert.doesNotMatch(hooked.stderr, /ERR_UNSUPPORTED_ESM_URL_SCHEME/);
  assert.match(hooked.stderr, /ERR_MODULE_NOT_FOUND/);
});
