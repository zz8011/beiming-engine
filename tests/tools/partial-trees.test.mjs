// 有些测试只把仓库的一部分抄到临时目录去跑（清单在 tests/render/partial-trees.json）。入口脚本引用的文件搬了家、清单没跟上，
// 那些测试会在渲染分片里以「找不到模块」失败，离原因很远。这里不起浏览器、不抄文件，直接核对清单盖得住入口的引用闭包。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computePackFiles } from '../../tools/pack-files.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
// 直接读清单，不引 tests/render/helpers.mjs：这条测试归 tools 域（和发行包清单的测试在一起），不给渲染域添引用
const PARTIAL_TREES = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/render/partial-trees.json'), 'utf8'));
// engine/render/lib/patch-check.mjs 读它时读不到按没有算，小仓库里可以没有
const OPTIONAL = new Set(['engine/shade/patch.js']);
const scripts = (dir, deep = false) => fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap(e => (e.isDirectory()
  ? (deep ? scripts(`${dir}/${e.name}`, true) : [])
  : (/\.mjs$/.test(e.name) && !/\.test\.mjs$/.test(e.name) ? [`${dir}/${e.name}`] : [])));
const uncovered = (roots, paths) => computePackFiles({ root: ROOT, roots, extra: [] }).files
  .filter(f => !OPTIONAL.has(f) && !paths.some(p => f === p || f.startsWith(`${p}/`)));
const fix = group => `这些文件被入口脚本引用了，但不在 tests/render/partial-trees.json 的 ${group} 里：把它们（或所在目录）加进去`;

test('渲染小仓库：清单盖得住 video / still / shots / daemon / mux 的引用闭包', () => {
  const roots = ['video', 'still', 'shots', 'daemon'].map(n => `engine/render/${n}.mjs`).concat('engine/render/lib/mux.mjs');
  assert.deepEqual(uncovered(roots, PARTIAL_TREES.renderer), [], fix('renderer'));
});

test('声音树：渲染清单加 tools/env 与 tools/audio，盖得住声音构建入口的引用闭包', () => {
  const roots = ['engine/render/lib/mux.mjs', 'tools/env/py.mjs', ...scripts('tools/audio')];
  assert.deepEqual(uncovered(roots, [...PARTIAL_TREES.renderer, 'tools/env', 'tools/audio']), [], fix('renderer'));
});

test('作品流程沙箱：清单盖得住 tools/film、新建作品与 Python 启动器的引用闭包', () => {
  const roots = [...scripts('tools/film', true), 'tools/new-film.mjs', 'tools/env/py.mjs'];
  assert.deepEqual(uncovered(roots, PARTIAL_TREES.filmSandbox), [], fix('filmSandbox'));
});

test('清单里的每一项都在仓库里', () => {
  for (const [group, paths] of Object.entries(PARTIAL_TREES)) {
    if (!Array.isArray(paths)) continue;
    for (const p of paths) assert.ok(fs.existsSync(path.join(ROOT, p)), `partial-trees.json 的 ${group} 里写了不存在的路径：${p}`);
  }
});
