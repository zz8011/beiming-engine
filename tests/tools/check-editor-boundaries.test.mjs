import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  analyzeModuleAst,
  checkEditorBoundaries,
  checkSpecifierAgainstPolicy,
  DEFAULT_POLICIES,
  isWithin,
  relativizeWithinRoot,
} from '../../tools/check-editor-boundaries.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'tools', 'check-editor-boundaries.mjs');

function makeTempRepo(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-boundaries-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

test('真实仓库执行 check-editor-boundaries 返回 0 泄漏且满足 CLI --help / --json 契约', () => {
  const help = spawnSync(process.execPath, [CLI, '--help'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /用法/);
  assert.match(help.stdout, /退出码/);

  const run = spawnSync(process.execPath, [CLI, '--json'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const env = JSON.parse(run.stdout);
  assert.equal(env.schemaVersion, 1);
  assert.equal(env.ok, true);
  assert.equal(env.exitCode, 0);
  assert.equal(env.data.leaks.length, 0);
  assert.ok(env.data.totalFilesScanned > 0);
});

test('正向测试：4 组边界（kernel-eval / kernel-film-ir / media-geom-pure / style-lib-pure / workbench-spa）全洁净通过', t => {
  const dir = makeTempRepo(t, {
    'beiming/kernel/eval/index.mjs': "export { tick } from './time.mjs';\n",
    'beiming/kernel/eval/time.mjs': 'export const tick = (f) => f / 24;\n',
    'core/kernel/film-ir.mjs': "import { createHash } from 'node:crypto';\nexport const hash = (s) => createHash('sha256').update(s).digest('hex');\n",
    'core/media/geom/index.mjs': "export { box } from './raw.mjs';\n",
    'core/media/geom/raw.mjs': 'export const box = () => new Float64Array(24);\n',
    'core/media/style/index.mjs': 'export const filter = (px) => px;\n',
    'core/api/workbench/app.mjs': "export { mount } from './view.mjs';\n",
    'core/api/workbench/view.mjs': 'export const mount = (el) => el;\n',
  });

  const res = checkEditorBoundaries({ root: dir, requireAll: true });
  assert.equal(res.ok, true, JSON.stringify(res.leaks, null, 2));
  assert.equal(res.leaks.length, 0);
  assert.equal(res.reports.length, DEFAULT_POLICIES.length);
  assert.ok(res.reports.every(r => r.status === 'pass'));
});

test('负向测试：拦截全部 4 组边界的直接与传递式越界导入', t => {
  const dir = makeTempRepo(t, {
    // 1. kernel-eval 传递导入 node:fs 与 core/backends
    'beiming/kernel/eval/index.mjs': "export * from './helper.mjs';\n",
    'beiming/kernel/eval/helper.mjs': "import fs from 'node:fs';\nimport { b } from '../../../core/backends/x.mjs';\nexport const h = () => [fs, b];\n",
    'core/backends/x.mjs': 'export const b = 1;\n',
    // 2. kernel-film-ir 导入 three 与 core/media/geom
    'core/kernel/film-ir.mjs': "import * as THREE from 'three';\nimport { g } from '../media/geom/index.mjs';\nexport const f = [THREE, g];\n",
    // 3. media-geom-pure 导入 three 与 node:path
    'core/media/geom/index.mjs': "import path from 'node:path';\nimport { Mesh } from 'three/addons/x.js';\nexport const g = [path, Mesh];\n",
    // 4. style-lib-pure 导入 playwright-core
    'core/media/style/index.mjs': "import pw from 'playwright-core';\nexport const s = pw;\n",
    // 5. workbench-spa 导入 react / zustand / web-ifc / @react-three/fiber / node:os
    'core/api/workbench/app.mjs': [
      "import React from 'react';",
      "import { Canvas } from '@react-three/fiber';",
      "import { create } from 'zustand';",
      "import * as WebIFC from 'web-ifc';",
      "import os from 'node:os';",
      'export const app = [React, Canvas, create, WebIFC, os];',
    ].join('\n'),
  });

  const res = checkEditorBoundaries({ root: dir, requireAll: true });
  assert.equal(res.ok, false);
  const byPolicy = new Map();
  for (const leak of res.leaks) {
    if (!byPolicy.has(leak.policy)) byPolicy.set(leak.policy, []);
    byPolicy.get(leak.policy).push(leak);
  }
  assert.ok(byPolicy.get('kernel-eval')?.some(l => l.kind === 'forbidden-node-builtin'));
  assert.ok(byPolicy.get('kernel-eval')?.some(l => l.kind === 'forbidden-path'));
  assert.ok(byPolicy.get('kernel-film-ir')?.some(l => l.kind === 'forbidden-package'));
  assert.ok(byPolicy.get('kernel-film-ir')?.some(l => l.kind === 'forbidden-path'));
  assert.ok(byPolicy.get('media-geom-pure')?.some(l => l.kind === 'forbidden-node-builtin'));
  assert.ok(byPolicy.get('media-geom-pure')?.some(l => l.kind === 'forbidden-package'));
  assert.ok(byPolicy.get('style-lib-pure')?.some(l => l.kind === 'forbidden-package'));
  assert.equal(byPolicy.get('workbench-spa')?.length, 5);

  const cliRun = spawnSync(process.execPath, [CLI, '--root', dir, '--require-all', '--json'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(cliRun.status, 4);
  const env = JSON.parse(cliRun.stdout);
  assert.equal(env.ok, false);
  assert.equal(env.error.code, 'contract.editor-boundaries');
});

test('负向测试：拦截非字面量动态 import(expr)、require()、module.require() 与 import.meta.glob()', t => {
  const bypassSource = [
    'export async function load(name) {',
    '  const a = await import(name);',
    '  const b = await import(`./sub/${name}.mjs`);',
    "  const c = require('three');",
    "  const d = module.require('node:fs');",
    "  const e = import.meta.glob('./*.mjs');",
    '  return [a, b, c, d, e];',
    '}',
  ].join('\n');

  const astResult = analyzeModuleAst(bypassSource, 'core/media/geom/bad.mjs');
  const kinds = astResult.bypasses.map(b => b.kind);
  assert.deepEqual(kinds, ['dynamic-import', 'dynamic-import', 'require-call', 'require-call', 'import-meta-glob']);

  const dir = makeTempRepo(t, {
    'beiming/kernel/eval/index.mjs': 'export const ok = 1;\n',
    'core/kernel/film-ir.mjs': 'export const ok = 1;\n',
    'core/media/geom/index.mjs': bypassSource,
  });
  const res = checkEditorBoundaries({ root: dir });
  assert.equal(res.ok, false);
  const geomLeaks = res.leaks.filter(l => l.policy === 'media-geom-pure');
  assert.equal(geomLeaks.length, 5);
  assert.ok(geomLeaks.some(l => l.kind === 'dynamic-import'));
  assert.ok(geomLeaks.some(l => l.kind === 'require-call'));
  assert.ok(geomLeaks.some(l => l.kind === 'import-meta-glob'));
});

test('负向测试：拦截计算属性调用 module["require"]、import.meta["glob"] 与静态模板字面量键', t => {
  const bypassSource = [
    'export async function load(name) {',
    "  const a = module['require']('node:fs');",
    "  const b = import.meta['glob']('./*.mjs');",
    "  const c = import.meta[`globEager`]('./*.mjs');",
    '  return [a, b, c];',
    '}',
  ].join('\n');

  const astResult = analyzeModuleAst(bypassSource, 'core/media/geom/bad.mjs');
  const kinds = astResult.bypasses.map(b => b.kind);
  assert.deepEqual(kinds, ['require-call', 'import-meta-glob', 'import-meta-glob']);

  const dir = makeTempRepo(t, {
    'beiming/kernel/eval/index.mjs': 'export const ok = 1;\n',
    'core/kernel/film-ir.mjs': 'export const ok = 1;\n',
    'core/media/geom/index.mjs': bypassSource,
  });
  const res = checkEditorBoundaries({ root: dir });
  assert.equal(res.ok, false);
  const geomLeaks = res.leaks.filter(l => l.policy === 'media-geom-pure');
  assert.equal(geomLeaks.filter(l => l.kind === 'require-call').length, 1);
  assert.equal(geomLeaks.filter(l => l.kind === 'import-meta-glob').length, 2);
});

test('负向测试：绝对路径与 file: URL 导入转为文件系统路径并命中 forbidPaths / outside-repo / Fail-Closed', t => {
  const dir = makeTempRepo(t, {
    'beiming/kernel/eval/index.mjs': 'export const ok = 1;\n',
    'core/kernel/film-ir.mjs': 'export const ok = 1;\n',
    'core/media/geom/index.mjs': 'export const ok = 1;\n',
  });

  const forbiddenAbs = path.join(dir, 'core', 'backends', 'x.mjs');
  fs.mkdirSync(path.dirname(forbiddenAbs), { recursive: true });
  fs.writeFileSync(forbiddenAbs, 'export const x = 1;\n', 'utf8');

  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-outside-'));
  t.after(() => fs.rmSync(outsideDir, { recursive: true, force: true }));
  const outsideAbs = path.join(outsideDir, 'outside.mjs');
  fs.writeFileSync(outsideAbs, 'export const z = 1;\n', 'utf8');

  // 绝对路径用 JSON.stringify 转义反斜杠（Windows 盘符路径直接拼进单引号字符串会触发 `\x` / `\b` 等转义导致源码语法错误）；
  // file: URL 用 pathToFileURL 生成（Windows 上手拼 `file://D:\...` 会得到非法 host `D:` URL）。
  const entrySource = [
    `import { x } from ${JSON.stringify(forbiddenAbs)};`,
    `import { y } from ${JSON.stringify(pathToFileURL(forbiddenAbs).href)};`,
    `import { z } from ${JSON.stringify(outsideAbs)};`,
    "import { w } from 'file://host/path.mjs';",
    'export const r = [x, y, z, w];',
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'core', 'media', 'geom', 'index.mjs'), entrySource, 'utf8');

  const res = checkEditorBoundaries({ root: dir });
  assert.equal(res.ok, false);
  const geomLeaks = res.leaks.filter(l => l.policy === 'media-geom-pure');
  assert.equal(geomLeaks.filter(l => l.kind === 'forbidden-path').length, 2);
  assert.deepEqual(
    geomLeaks.filter(l => l.kind === 'forbidden-path').map(l => l.target),
    ['core/backends/x.mjs', 'core/backends/x.mjs'],
  );
  assert.ok(geomLeaks.some(l => l.kind === 'outside-repo'));
  assert.ok(geomLeaks.some(l => l.kind === 'invalid-file-url'));
});

test('负向测试：file: URL 导入进入传递闭包并命中被引文件的越界导入', t => {
  const dir = makeTempRepo(t, {
    'beiming/kernel/eval/index.mjs': 'export const ok = 1;\n',
    'core/kernel/film-ir.mjs': 'export const ok = 1;\n',
    'core/media/geom/index.mjs': 'export const ok = 1;\n',
  });

  const backendsAbs = path.join(dir, 'core', 'backends', 'x.mjs');
  fs.mkdirSync(path.dirname(backendsAbs), { recursive: true });
  fs.writeFileSync(backendsAbs, 'export const b = 1;\n', 'utf8');

  const helperAbs = path.join(dir, 'core', 'media', 'geom', 'helper.mjs');
  fs.writeFileSync(helperAbs, "import { b } from '../../backends/x.mjs';\nexport const h = b;\n", 'utf8');

  const entrySource = `import { h } from ${JSON.stringify(pathToFileURL(helperAbs).href)};\nexport const r = h;\n`;
  fs.writeFileSync(path.join(dir, 'core', 'media', 'geom', 'index.mjs'), entrySource, 'utf8');

  const res = checkEditorBoundaries({ root: dir });
  assert.equal(res.ok, false);
  const geomLeaks = res.leaks.filter(l => l.policy === 'media-geom-pure');
  assert.ok(geomLeaks.some(l => l.kind === 'forbidden-path' && l.file === 'core/media/geom/helper.mjs'));
});

test('跨平台 Fail-Closed：非本机 file:// 主机名直接判泄漏且绝不触达 fs.statSync，localhost 本机 URL 照常解析', t => {
  const dir = makeTempRepo(t, {
    'beiming/kernel/eval/index.mjs': 'export const ok = 1;\n',
    'core/kernel/film-ir.mjs': 'export const ok = 1;\n',
    'core/media/geom/index.mjs': 'export const ok = 1;\n',
  });
  const forbiddenAbs = path.join(dir, 'core', 'backends', 'x.mjs');
  fs.mkdirSync(path.dirname(forbiddenAbs), { recursive: true });
  fs.writeFileSync(forbiddenAbs, 'export const x = 1;\n', 'utf8');
  // Windows 上 fileURLToPath('file://host/...') 返回 UNC 路径（Linux 抛 ERR_INVALID_FILE_URL_HOST），两平台必须同为泄漏。
  fs.writeFileSync(path.join(dir, 'core', 'media', 'geom', 'index.mjs'), [
    "import { w } from 'file://host/path.mjs';",
    "import { v } from 'file://HOST/path.mjs';",
    // localhost 主机名等价本机（Windows 上给出盘符路径而非 UNC），必须照常解析并命中 forbidPaths。
    `import { x } from ${JSON.stringify(pathToFileURL(forbiddenAbs).href.replace('file://', 'file://localhost'))};`,
    'export const r = [w, v, x];',
  ].join('\n'), 'utf8');

  const statTargets = [];
  const realStatSync = fs.statSync;
  fs.statSync = (...args) => { statTargets.push(String(args[0])); return realStatSync(...args); };
  t.after(() => { fs.statSync = realStatSync; });
  const res = checkEditorBoundaries({ root: dir });

  const geomLeaks = res.leaks.filter(l => l.policy === 'media-geom-pure');
  const invalid = geomLeaks.filter(l => l.kind === 'invalid-file-url');
  assert.deepEqual(invalid.map(l => l.specifier), ['file://host/path.mjs', 'file://HOST/path.mjs']);
  assert.ok(invalid.every(l => l.message.endsWith('禁止非本机 file:// 主机名 host')), JSON.stringify(invalid));
  assert.deepEqual(geomLeaks.filter(l => l.kind === 'forbidden-path').map(l => l.target), ['core/backends/x.mjs']);
  // 任何平台都不得对 UNC 路径（`\\` / `//` 开头）执行 stat（Windows 上会触发 SMB 网络探测并抛 UNKNOWN）。
  assert.ok(statTargets.length > 0 && statTargets.every(p => !/^[\\/]{2}/.test(p)), JSON.stringify(statTargets));
});

test('跨平台纯字符串：Windows 盘符/UNC 绝对路径归一化为 POSIX 相对路径，POSIX 根下保持 Fail-Closed', () => {
  // Windows 根 + 反斜杠盘符路径（盘符大小写不同）→ 落在仓库内且统一为 POSIX `/`。
  assert.deepEqual(
    relativizeWithinRoot('C:\\a\\repo', 'c:\\a\\repo\\core\\backends\\x.mjs'),
    { outsideRepo: false, rel: 'core/backends/x.mjs' },
  );
  // 正斜杠 + 各级目录大小写不同 → 仍判定在仓库内（Windows 路径大小写不敏感）。
  assert.deepEqual(
    relativizeWithinRoot('C:\\a\\repo', 'C:/A/REPO/Core/Backends/x.mjs'),
    { outsideRepo: false, rel: 'Core/Backends/x.mjs' },
  );
  // 同盘不同目录 → 越出仓库。
  assert.equal(relativizeWithinRoot('C:\\a\\repo', 'C:\\a\\other\\x.mjs').outsideRepo, true);
  // 不同盘 → 越出仓库（win32.relative 返回绝对路径）。
  assert.equal(relativizeWithinRoot('C:\\a\\repo', 'D:\\a\\repo\\core\\backends\\x.mjs').outsideRepo, true);
  // UNC 根 + scheme-relative 绝对路径 → 落在仓库内。
  assert.deepEqual(
    relativizeWithinRoot('\\\\server\\share\\repo', '//server/share/repo/core/backends/x.mjs'),
    { outsideRepo: false, rel: 'core/backends/x.mjs' },
  );
  // POSIX 根 + Windows 盘符路径 → 不可能落在其内，Fail-Closed。
  assert.deepEqual(
    relativizeWithinRoot('/home/<you>/repo', 'D:\\a\\repo\\core\\backends\\x.mjs'),
    { outsideRepo: true, rel: 'D:/a/repo/core/backends/x.mjs' },
  );
  // POSIX 根 + POSIX 绝对路径 → 行为与历史一致。
  assert.deepEqual(
    relativizeWithinRoot('/home/<you>/repo', '/home/<you>/repo/core/backends/x.mjs'),
    { outsideRepo: false, rel: 'core/backends/x.mjs' },
  );
});

test('符号链接规范化：目录链接指向禁止目录、仓库外或跨目录传递相对导入均按真实路径校验', t => {
  const isWin = process.platform === 'win32';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-boundaries-'));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-symlink-out-'));
  const links = [
    [path.join(dir, 'core/backends'), path.join(dir, 'core/media/geom/alias-dir')],
    [outsideDir, path.join(dir, 'core/media/geom/ext-dir')],
    [path.join(dir, 'core/other'), path.join(dir, 'core/media/geom/hop-dir')],
  ];
  t.after(() => {
    for (const [, link] of links) {
      try {
        (isWin ? fs.rmdirSync : fs.unlinkSync)(link);
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });
  const files = {
    'beiming/kernel/eval/index.mjs': 'export const ok = 1;\n',
    'core/kernel/film-ir.mjs': 'export const ok = 1;\n',
    'core/media/geom/index.mjs': "import { a } from './alias-dir/secret.mjs';\nimport { b } from './ext-dir/leak.mjs';\nimport { c } from './hop-dir/real.mjs';\nexport const out = [a, b, c];\n",
    'core/backends/secret.mjs': 'export const a = 1;\n',
    'core/other/real.mjs': "import { s } from './sibling.mjs';\nexport const c = s;\n",
    'core/other/sibling.mjs': "import fs from 'node:fs';\nexport const s = fs;\n",
  };
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  fs.writeFileSync(path.join(outsideDir, 'leak.mjs'), 'export const b = 2;\n', 'utf8');

  const linkType = isWin ? 'junction' : 'dir';
  for (const [target, link] of links) fs.symlinkSync(target, link, linkType);

  const res = checkEditorBoundaries({ root: dir });
  assert.equal(res.ok, false);
  const geomLeaks = res.leaks.filter(l => l.policy === 'media-geom-pure');
  assert.ok(geomLeaks.some(l => l.kind === 'forbidden-path' && l.target === 'core/backends/secret.mjs'), JSON.stringify(geomLeaks));
  assert.ok(geomLeaks.some(l => l.kind === 'outside-repo' && l.specifier === './ext-dir/leak.mjs'), JSON.stringify(geomLeaks));
  assert.ok(geomLeaks.some(l => l.kind === 'forbidden-node-builtin' && l.file === 'core/other/sibling.mjs'), JSON.stringify(geomLeaks));
});

test('Windows 大小写不敏感路径不得绕过 forbidPaths，POSIX 保持大小写敏感', () => {
  const winRel = relativizeWithinRoot('C:\\a\\repo', 'C:/A/REPO/Core/Backends/x.mjs');
  assert.deepEqual(winRel, { outsideRepo: false, rel: 'Core/Backends/x.mjs' });
  assert.equal(isWithin(winRel.rel, 'core/backends', true), true);
  assert.equal(isWithin(winRel.rel, 'core/backends', false), false);

  const policy = DEFAULT_POLICIES.find(p => p.id === 'media-geom-pure');
  const winViolation = checkSpecifierAgainstPolicy('./x.mjs', winRel.rel, policy, { caseInsensitive: true });
  assert.equal(winViolation?.kind, 'forbidden-path');
  const posixViolation = checkSpecifierAgainstPolicy('./x.mjs', winRel.rel, policy, { caseInsensitive: false });
  assert.equal(posixViolation, null);
});

test('相对 ESM 导入按 URL 百分号解码并保留非法转义 Fail-Closed', t => {
  const okDir = makeTempRepo(t, {
    'beiming/kernel/eval/index.mjs': 'export const ok = 1;\n',
    'core/kernel/film-ir.mjs': 'export const ok = 1;\n',
    'core/media/geom/index.mjs': "import { x } from './helper%20space.mjs?v=1#top';\nexport const r = x;\n",
    'core/media/geom/helper space.mjs': 'export const x = 42;\n',
  });
  const okRes = checkEditorBoundaries({ root: okDir });
  assert.equal(okRes.ok, true, JSON.stringify(okRes.leaks));
  assert.equal(okRes.reports.find(r => r.id === 'media-geom-pure').filesScanned, 2);

  const badDir = makeTempRepo(t, {
    'beiming/kernel/eval/index.mjs': 'export const ok = 1;\n',
    'core/kernel/film-ir.mjs': 'export const ok = 1;\n',
    'core/media/geom/index.mjs': "import { a } from './bad%20space.mjs';\nimport { b } from './bad%2fslash.mjs';\nexport const r = [a, b];\n",
    'core/media/geom/bad space.mjs': "import fs from 'node:fs';\nexport const a = fs;\n",
  });
  const badRes = checkEditorBoundaries({ root: badDir });
  assert.equal(badRes.ok, false);
  const geomLeaks = badRes.leaks.filter(l => l.policy === 'media-geom-pure');
  assert.ok(geomLeaks.some(l => l.kind === 'forbidden-node-builtin' && l.file === 'core/media/geom/bad space.mjs'), JSON.stringify(geomLeaks));
  assert.ok(geomLeaks.some(l => l.kind === 'invalid-file-url' && l.specifier === './bad%2fslash.mjs'), JSON.stringify(geomLeaks));
});

test('无后缀 ESM 依赖与大写扩展名均纳入遍历，不得静默放过内部越界导入', t => {
  const dir = makeTempRepo(t, {
    'beiming/kernel/eval/index.mjs': 'export const ok = 1;\n',
    'core/kernel/film-ir.mjs': 'export const ok = 1;\n',
    'core/media/geom/index.mjs': "import { a } from './extensionless';\nimport { b } from './UPPER.MJS';\nexport const r = [a, b];\n",
    'core/media/geom/extensionless': "import fs from 'node:fs';\nexport const a = fs;\n",
    'core/media/geom/UPPER.MJS': "import * as THREE from 'three';\nexport const b = THREE;\n",
  });
  const res = checkEditorBoundaries({ root: dir });
  assert.equal(res.ok, false);
  const geomLeaks = res.leaks.filter(l => l.policy === 'media-geom-pure');
  assert.ok(geomLeaks.some(l => l.kind === 'forbidden-node-builtin' && l.file === 'core/media/geom/extensionless'), JSON.stringify(geomLeaks));
  assert.ok(geomLeaks.some(l => l.kind === 'forbidden-package' && l.file === 'core/media/geom/UPPER.MJS'), JSON.stringify(geomLeaks));
});
