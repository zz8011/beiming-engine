import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { main, resolveContentBin, runContent } from '../../tools/content-index.mjs';

const CLI = fileURLToPath(new URL('../../tools/cli.mjs', import.meta.url));

// 独立缺包夹具：在本地 node_modules/beiming-engine 放空 exports 屏蔽祖先目录解析，避免 TMPDIR 落在仓内时误命中真实依赖包。
function makeIsolatedMissingFrom(t, baseDir = os.tmpdir()) {
  const dir = fs.mkdtempSync(path.join(baseDir, 'beiming-content-missing-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pkgDir = path.join(dir, 'node_modules', 'beiming-engine');
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'beiming-engine', exports: {} }));
  return pathToFileURL(path.join(dir, 'x.mjs'));
}

// 造一个假的内容包：命令入口只把收到的参数和所在目录写出来
function fakeProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-content-index-'));
  const pkg = path.join(dir, 'node_modules', 'beiming-engine');
  fs.mkdirSync(path.join(pkg, 'tools'), { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'beiming-engine', bin: { 'beiming-engine': 'tools/content.mjs' }, exports: { './package.json': './package.json' } }));
  fs.writeFileSync(path.join(pkg, 'tools', 'content.mjs'), 'console.log(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }));\n');
  return { dir, bin: path.join(pkg, 'tools', 'content.mjs') };
}

test('内容包装在近处的 node_modules 里时找得到它的命令入口', (t) => {
  const { dir, bin } = fakeProject();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(fs.realpathSync(resolveContentBin(pathToFileURL(path.join(dir, 'x.mjs')))), fs.realpathSync(bin));
  assert.equal(resolveContentBin(makeIsolatedMissingFrom(t)), null);
});

test('beiming content 把参数原样转给内容包，并在使用者所在目录里跑', (t) => {
  const { dir } = fakeProject();
  const user = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-content-user-'));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(user, { recursive: true, force: true });
  });
  const r = runContent(['get', 'style:sy/18-ink', '--to', 'out/ink'], { from: pathToFileURL(path.join(dir, 'x.mjs')), env: { BEIMING_CWD: user }, stdio: 'pipe' });
  assert.equal(r.status, 0, String(r.stderr));
  const got = JSON.parse(String(r.stdout));
  assert.deepEqual(got.args, ['get', 'style:sy/18-ink', '--to', 'out/ink']);
  assert.equal(fs.realpathSync(got.cwd), fs.realpathSync(user));
  // 找不到内容包时给错误，不去网上临时取
  const miss = runContent(['find', 'x'], { from: makeIsolatedMissingFrom(t), env: {}, stdio: 'pipe' });
  assert.match(String(miss.error?.message), /没找到依赖里的内容包/);
});

test('内容包写在引擎包的依赖里，本仓库装好后找得到', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.match(pkg.dependencies?.['beiming-engine'] ?? '', /^\^2\./);
  assert.ok(resolveContentBin(), '仓库检出 npm ci 之后应能找到内容包的命令入口');
});

test('beiming content 是装包后也能用的子命令', () => {
  const r = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8' });
  assert.match(r.stdout, /content/);
});

test('BE-PR242-P2-1：内容包 package.json 损坏时 resolveContentBin 返回 null 且 main() 干净退出 3', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-content-corrupt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pkgDir = path.join(dir, 'node_modules', 'beiming-engine');
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'package.json'), '{broken json', 'utf8');

  const from = pathToFileURL(path.join(dir, 'x.mjs'));
  assert.equal(resolveContentBin(from), null);

  let errText = '';
  const code = main(['find', 'ink'], {
    from,
    stdio: 'pipe',
    stdout: { write: () => {} },
    stderr: { write: s => { errText += s; } },
  });
  assert.equal(code, 3);
  assert.match(errText, /env\.missing-content/);
});

test('BE-PR242-P2-2：main() 缺包退出 3，正常/非零退出码原样传播，status 为 null 时回退退出 1', (t) => {
  // 1. 缺包 -> exit 3（使用隔离夹具屏蔽祖先 node_modules，即使 TMPDIR 落在仓内也稳定成立）
  let missingErr = '';
  const missingFrom = makeIsolatedMissingFrom(t);
  assert.throws(
    () => createRequire(missingFrom).resolve('beiming-engine/package.json'),
    (err) => err?.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED',
  );
  const missCode = main(['find', 'ink'], {
    from: missingFrom,
    stdio: 'pipe',
    stdout: { write: () => {} },
    stderr: { write: s => { missingErr += s; } },
  });
  assert.equal(missCode, 3);
  assert.match(missingErr, /env\.missing-content/);

  // 2. 子进程非零退出码原样传播
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-content-exit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pkgDir = path.join(dir, 'node_modules', 'beiming-engine');
  fs.mkdirSync(path.join(pkgDir, 'tools'), { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
    name: 'beiming-engine',
    bin: { 'beiming-engine': 'tools/exit7.mjs' },
  }));
  fs.writeFileSync(path.join(pkgDir, 'tools', 'exit7.mjs'), 'process.exit(7);\n');
  const exit7Code = main(['find', 'ink'], {
    from: pathToFileURL(path.join(dir, 'x.mjs')),
    stdio: 'pipe',
    stdout: { write: () => {} },
    stderr: { write: () => {} },
  });
  assert.equal(exit7Code, 7);

  // 3. status === null（如被信号终止）时回退退出 1（status ?? 1）
  const signalCode = main(['find', 'ink'], {
    run: () => ({ status: null, signal: 'SIGTERM' }),
    stdout: { write: () => {} },
    stderr: { write: () => {} },
  });
  assert.equal(signalCode, 1);
});

test('BE-PR242-P2-3：resolveContentBin 与 runContent 支持字符串形态 pkg.bin', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-content-strbin-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pkgDir = path.join(dir, 'node_modules', 'beiming-engine');
  fs.mkdirSync(path.join(pkgDir, 'tools'), { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
    name: 'beiming-engine',
    bin: 'tools/content-str.mjs',
  }));
  const expectedBin = path.join(pkgDir, 'tools', 'content-str.mjs');
  fs.writeFileSync(expectedBin, 'console.log(JSON.stringify({ ok: true, args: process.argv.slice(2) }));\n');

  const from = pathToFileURL(path.join(dir, 'x.mjs'));
  assert.equal(fs.realpathSync(resolveContentBin(from)), fs.realpathSync(expectedBin));
  const r = runContent(['find', 'style'], { from, stdio: 'pipe' });
  assert.equal(r.status, 0, String(r.stderr));
  assert.deepEqual(JSON.parse(String(r.stdout)), { ok: true, args: ['find', 'style'] });
});

test('EXP-PR259-P2-3：祖先目录装有真实内容包时，隔离缺包夹具仍阻断向上解析并退出 3', (t) => {
  const { dir: parentDir } = fakeProject();
  t.after(() => fs.rmSync(parentDir, { recursive: true, force: true }));
  assert.ok(resolveContentBin(pathToFileURL(path.join(parentDir, 'sub', 'x.mjs'))), '对照：无隔离时确实会向上命中祖先包');

  const isolatedFrom = makeIsolatedMissingFrom(t, parentDir);
  assert.equal(resolveContentBin(isolatedFrom), null);
  const miss = runContent(['find', 'ink'], { from: isolatedFrom, env: {}, stdio: 'pipe' });
  assert.match(String(miss.error?.message), /没找到依赖里的内容包/);

  let errText = '';
  const code = main(['find', 'ink'], {
    from: isolatedFrom,
    stdio: 'pipe',
    stdout: { write: () => {} },
    stderr: { write: s => { errText += s; } },
  });
  assert.equal(code, 3);
  assert.match(errText, /env\.missing-content/);
});
