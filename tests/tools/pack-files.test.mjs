// 发行包清单生成 tools/pack-files.mjs 的测试：闭包沿静态 import 走、名单补文件、--check 发现漂移、没声明的第三方包报错，
// 以及实仓的 files 与闭包一致、随包发的命令入口和手册链到的文档都在清单里、维护者工具与作品目录不在清单里。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { packagedRoots, computePackFiles, undeclaredPackages } from '../../tools/pack-files.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TOOL = path.join(ROOT, 'tools', 'pack-files.mjs');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-pack-files-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
  write('bin/entry.mjs', "import { a } from '../lib/a.mjs';\nimport three from 'three/webgpu';\nexport default a;\n");
  write('lib/a.mjs', "import data from './data.json' with { type: 'json' };\nexport const a = data;\n");
  write('lib/data.json', '{}\n');
  write('lib/unused.mjs', 'export const u = 1;\n');
  write('assets/x.txt', 'x\n');
  write('assets/x.test.txt', 'x\n');
  spawnSync('git', ['init', '-q'], { cwd: dir });
  spawnSync('git', ['add', '.'], { cwd: dir });
  return { dir, write };
}

test('闭包沿静态 import（含 JSON）走，名单补按路径读的文件，测试文件不进；第三方包按包名收集', (t) => {
  const { dir } = fixture(t);
  const { files, packages } = computePackFiles({ root: dir, roots: ['bin/entry.mjs'], extra: [{ path: 'assets/*', why: '测试' }] });
  assert.deepEqual(files, ['assets/x.txt', 'bin/entry.mjs', 'lib/a.mjs', 'lib/data.json']);
  assert.deepEqual(packages, ['three']);
  assert.deepEqual(undeclaredPackages({ dependencies: { three: '1' } }, packages), []);
  assert.deepEqual(undeclaredPackages({ devDependencies: { three: '1' } }, packages), ['three'], '只在开发依赖里的包装出来会缺');
});

test('按自身位置读的文件（new URL(相对路径, import.meta.url)）也进闭包；指到目录或不存在的不算', (t) => {
  const { dir, write } = fixture(t);
  write('lib/a.mjs', "import fs from 'node:fs';\nexport const a = fs.readFileSync(new URL('./table.json', import.meta.url), 'utf8');\nexport const d = new URL('../assets/', import.meta.url);\nexport const n = new URL('./nope.json', import.meta.url);\n");
  write('lib/table.json', '{}\n');
  spawnSync('git', ['add', '.'], { cwd: dir });
  const { files } = computePackFiles({ root: dir, roots: ['bin/entry.mjs'], extra: [] });
  assert.deepEqual(files, ['bin/entry.mjs', 'lib/a.mjs', 'lib/table.json']);
});

test('名单对不上任何文件、import 找不到文件、随包文件名不是英文，都报错', (t) => {
  const { dir, write } = fixture(t);
  assert.throws(() => computePackFiles({ root: dir, roots: ['bin/entry.mjs'], extra: [{ path: 'nope/*', why: '测试' }] }), /对不上任何已跟踪文件/);
  write('bin/entry.mjs', "import './missing.mjs';\n");
  assert.throws(() => computePackFiles({ root: dir, roots: ['bin/entry.mjs'], extra: [] }), /找不到仓内文件/);
  write('assets/说明.txt', 'x\n');
  spawnSync('git', ['add', '.'], { cwd: dir });
  assert.throws(() => computePackFiles({ root: dir, roots: [], extra: [{ path: 'assets/*', why: '测试' }] }), /英文以外的字符/);
});

test('入口链路新 import 一个文件而不更新清单：--check 退出 4 并说明跑哪条命令；更新后通过', (t) => {
  const { dir, write } = fixture(t);
  // 夹具按实仓子命令表的入口放桩文件（tools/cli.mjs 与随包发的命令入口）
  for (const rel of packagedRoots(ROOT)) write(rel, rel === 'tools/cli.mjs' ? "import '../lib/a.mjs';\n" : 'export {};\n');
  write('tools/pack-files.extra.json', JSON.stringify({ extra: [] }));
  write('package.json', JSON.stringify({ name: 'x', version: '0.0.0' }));
  spawnSync('git', ['add', '.'], { cwd: dir });
  const tool = (...args) => spawnSync(process.execPath, [TOOL, '--root', dir, ...args], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(tool().status, 0);
  assert.equal(tool('--check').status, 0);
  write('lib/a.mjs', "import data from './data.json' with { type: 'json' };\nimport './unused.mjs';\nexport const a = data;\n");
  const drift = tool('--check');
  assert.equal(drift.status, 4, drift.stderr);
  assert.match(drift.stderr, /lib\/unused\.mjs/);
  assert.match(drift.stderr, /node tools\/pack-files\.mjs/);
  assert.equal(tool().status, 0);
  assert.equal(tool('--check').status, 0, '更新后通过');
  assert.ok(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).files.includes('lib/unused.mjs'));
});

test('optionalPackages 仅豁免显式登记的可选探测依赖，其余未声明包仍退出 4 报错', (t) => {
  const { dir, write } = fixture(t);
  for (const rel of packagedRoots(ROOT)) write(rel, rel === 'tools/cli.mjs' ? "export async function p() { await import('opt-pkg'); }\n" : 'export {};\n');
  write('tools/pack-files.extra.json', JSON.stringify({ extra: [], optionalPackages: [{ name: 'opt-pkg', why: '可选探测' }] }));
  write('package.json', JSON.stringify({ name: 'x', version: '0.0.0' }));
  spawnSync('git', ['add', '.'], { cwd: dir });
  const tool = (...args) => spawnSync(process.execPath, [TOOL, '--root', dir, ...args], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(tool().status, 0);
  assert.equal(tool('--check').status, 0);
  write('tools/cli.mjs', "export async function p() { await import('opt-pkg'); await import('unlisted-pkg'); }\n");
  const bad = tool('--check');
  assert.equal(bad.status, 4, bad.stderr);
  assert.match(bad.stderr, /unlisted-pkg/);
});

test('实仓：package.json 的 files 与闭包一致；随包发的命令入口都在；维护者工具与作品目录都不在', () => {
  const r = spawnSync(process.execPath, [TOOL, '--check', '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 0, r.stdout || r.stderr);
  const files = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).files;
  for (const entry of packagedRoots()) assert.ok(files.includes(entry), entry);
  const forbidden = /^(?:cases|films|site|tests|evals|packages\/r3d|packages\/for3d\/(?!bin\/|lib\/|wasm\/|grammar\/)|tools\/(?:repo-check|eval|baseline|nightly|compliance|ci))\//;
  assert.deepEqual(files.filter((f) => forbidden.test(f)), []);
});

// 装好的人没有仓库可翻：随包带的手册链到哪份文档、哪个引擎文件，那一份也要随包带（案例、作品、测试不带，手册里用 beiming content 找）
test('实仓：随包带的手册（routes/、engine/、skills/）链到的 docs、engine、routes、tools、fonts 文件都随包带', () => {
  const files = new Set(JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).files);
  const missing = [];
  for (const file of [...files].filter((f) => /^(?:routes|engine|skills)\/.*\.md$/.test(f))) {
    const text = fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/```[\s\S]*?```/g, '');
    const base = path.posix.dirname(file.replace(/^routes\/[^/]+\/template\//, 'films/_/'));   // 模版里的链接按复制到作品目录之后写
    for (const [, link] of text.matchAll(/\]\(<?([^)#>\s]+)/g)) {
      if (/^[a-z]+:/i.test(link)) continue;
      const target = path.posix.join(base, decodeURI(link)).replace(/\/$/, '');
      if (!/^(?:docs|engine|routes|tools|fonts|skills)\//.test(target)) continue;
      if (!files.has(target) && ![...files].some((f) => f.startsWith(`${target}/`))) missing.push(`${file} → ${target}`);
    }
  }
  assert.deepEqual(missing, [], '把它加进 tools/pack-files.extra.json 再跑 node tools/pack-files.mjs；不该给使用者看的就把链接改成 GitHub 地址');
});
