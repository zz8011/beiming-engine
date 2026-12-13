// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// tools/mh.mjs 回归守卫：用假 mh 锁住四条行为——无参默认 studio home、参数直通、
// 退出码原样带回、找不到 mh 退出码 3 并给安装提示；再锁 tools/cli.mjs 的 beiming mh 接线。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MH_MJS = path.join(ROOT, 'tools', 'mh.mjs');
const CLI_MJS = path.join(ROOT, 'tools', 'cli.mjs');

/** 写一个假 mh：stdout 输出 { argv, cwd } JSON，退出码取 FAKE_MH_EXIT（默认 0）。 */
function makeFakeMh() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-fake-'));
  const js = path.join(dir, 'mh-fake.js');
  fs.writeFileSync(js, [
    'const argv = process.argv.slice(2);',
    'console.log(JSON.stringify({ argv, cwd: process.cwd() }));',
    'process.exit(Number(process.env.FAKE_MH_EXIT ?? 0));',
  ].join('\n'));
  if (process.platform === 'win32') {
    const bin = path.join(dir, 'mh.cmd');
    fs.writeFileSync(bin, '@echo off\r\nnode "%~dp0mh-fake.js" %*\r\n');
    return { dir, bin };
  }
  const bin = path.join(dir, 'mh');
  fs.writeFileSync(bin, `#!/usr/bin/env node\nrequire(${JSON.stringify(js)});\n`);
  fs.chmodSync(bin, 0o755);
  return { dir, bin };
}

function runMh(argv, env = {}) {
  return spawnSync(process.execPath, [MH_MJS, ...argv], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

test('无参默认 mh studio home', () => {
  const { bin } = makeFakeMh();
  const r = runMh([], { BEIMING_MH_BIN: bin });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { argv: ['studio', 'home'], cwd: ROOT });
});

test('参数直通且退出码原样带回', () => {
  const { bin } = makeFakeMh();
  const r = runMh(['preview', '--times', '[0,1.5,3]', '--contact-sheet'], {
    BEIMING_MH_BIN: bin,
    FAKE_MH_EXIT: '7',
  });
  assert.equal(r.status, 7, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).argv, ['preview', '--times', '[0,1.5,3]', '--contact-sheet']);
});

test('-h/--help 走本仓约定：退出码 0，带用法与退出码', () => {
  const r = runMh(['--help']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /用法：beiming mh/);
  assert.match(r.stdout, /退出码：/);
});

test('mh 找不到 → 退出码 3 并给安装提示', () => {
  const r = runMh(['studio', 'home'], { PATH: path.join(os.tmpdir(), 'mh-definitely-missing-path') });
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stderr, /@motionharness\/cli/);
});

test('BEIMING_MH_BIN 指向不存在文件 → 退出码 3', () => {
  const r = runMh([], { BEIMING_MH_BIN: path.join(os.tmpdir(), 'mh-nope-mh') });
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stderr, /BEIMING_MH_BIN/);
});

test('beiming mh 接线：tools/cli.mjs 转发到 tools/mh.mjs', () => {
  const { bin } = makeFakeMh();
  const r = spawnSync(process.execPath, [CLI_MJS, 'mh'], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, BEIMING_MH_BIN: bin },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).argv, ['studio', 'home']);
});

test('beiming --help 列出 mh 子命令', () => {
  const r = spawnSync(process.execPath, [CLI_MJS, '--help'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^\s{2}mh\s/m);
});
