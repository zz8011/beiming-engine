import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveContentBin, runContent } from '../../tools/content-index.mjs';

const CLI = fileURLToPath(new URL('../../tools/cli.mjs', import.meta.url));

// 造一个假的内容包：命令入口只把收到的参数和所在目录写出来
function fakeProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-content-index-'));
  const pkg = path.join(dir, 'node_modules', 'beiming-engine');
  fs.mkdirSync(path.join(pkg, 'tools'), { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'beiming-engine', bin: { 'beiming-engine': 'tools/content.mjs' }, exports: { './package.json': './package.json' } }));
  fs.writeFileSync(path.join(pkg, 'tools', 'content.mjs'), 'console.log(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }));\n');
  return { dir, bin: path.join(pkg, 'tools', 'content.mjs') };
}

test('内容包装在近处的 node_modules 里时找得到它的命令入口', () => {
  const { dir, bin } = fakeProject();
  assert.equal(fs.realpathSync(resolveContentBin(pathToFileURL(path.join(dir, 'x.mjs')))), fs.realpathSync(bin));
  assert.equal(resolveContentBin(pathToFileURL(path.join(os.tmpdir(), 'no-such-dir', 'x.mjs'))), null);
});

test('beiming content 把参数原样转给内容包，并在使用者所在目录里跑', () => {
  const { dir } = fakeProject();
  const user = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-content-user-'));
  const r = runContent(['get', 'style:sy/18-ink', '--to', 'out/ink'], { from: pathToFileURL(path.join(dir, 'x.mjs')), env: { BEIMING_CWD: user }, stdio: 'pipe' });
  assert.equal(r.status, 0, String(r.stderr));
  const got = JSON.parse(String(r.stdout));
  assert.deepEqual(got.args, ['get', 'style:sy/18-ink', '--to', 'out/ink']);
  assert.equal(fs.realpathSync(got.cwd), fs.realpathSync(user));
  // 找不到内容包时给错误，不去网上临时取
  const miss = runContent(['find', 'x'], { from: pathToFileURL(path.join(os.tmpdir(), 'no-such-dir', 'x.mjs')), env: {}, stdio: 'pipe' });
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
