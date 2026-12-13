// 文件级循环依赖检查回归测试：验证真仓 0 环、拦截静态二元环与动态三元环、解析失败 Fail-Closed。
// node --test tests/governance/check-file-cycles.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { checkFileCycles, ROOT } from '../../tools/check-file-cycles.mjs';

const temps = [];
function makeTempRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-file-cycles-'));
  temps.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

after(() => {
  for (const d of temps) fs.rmSync(d, { recursive: true, force: true });
});

test('真仓 JS/MJS/CJS 文件级循环依赖与解析错误均为 0', () => {
  const res = checkFileCycles({ root: ROOT });
  assert.equal(res.ok, true, JSON.stringify(res, null, 2));
  assert.equal(res.cycles.length, 0);
  assert.equal(res.parseErrors.length, 0);
  assert.ok(res.filesScanned > 1000);
});

test('无环 DAG 返回 ok=true', () => {
  const dir = makeTempRepo({
    'a.mjs': "export const A = 1;\n",
    'b.mjs': "import { A } from './a.mjs';\nexport const B = A + 1;\n",
    'c.mjs': "import { B } from './b.mjs';\nexport const C = B + 1;\n",
  });
  const res = checkFileCycles({ root: dir });
  assert.equal(res.ok, true);
  assert.equal(res.cycles.length, 0);
});

test('拦截静态导出/导入二元环', () => {
  const dir = makeTempRepo({
    'a.mjs': "export const A = 1;\nexport { B } from './b.mjs';\n",
    'b.mjs': "import { A } from './a.mjs';\nexport const B = A + 1;\n",
  });
  const res = checkFileCycles({ root: dir });
  assert.equal(res.ok, false);
  assert.equal(res.cycles.length, 1);
  assert.deepEqual(res.cycles[0].files, ['a.mjs', 'b.mjs']);
});

test('拦截字面量动态 import 参与的三元环', () => {
  const dir = makeTempRepo({
    'film.js': "export const x = 1;\nif (false) import('./cli.js');\n",
    'cli.js': "import { x } from './film.js';\nexport const run = () => import('./state.js').then(() => x);\n",
    'state.js': "import { x } from './film.js';\nexport const y = x;\n",
  });
  const res = checkFileCycles({ root: dir });
  assert.equal(res.ok, false);
  assert.equal(res.cycles.length, 1);
  assert.deepEqual(res.cycles[0].files, ['cli.js', 'film.js', 'state.js']);
});

test('语法错误 Fail-Closed', () => {
  const dir = makeTempRepo({
    'broken.mjs': 'export const = ;\n',
  });
  const res = checkFileCycles({ root: dir });
  assert.equal(res.ok, false);
  assert.equal(res.parseErrors.length, 1);
  assert.equal(res.parseErrors[0].file, 'broken.mjs');
});
