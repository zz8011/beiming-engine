// 文件级循环依赖与 engine->tools 边数只减不增检查回归测试：验证真仓 0 环且边数不超上限、拦截静态/动态环、超限报错指明迁移去向、解析失败 Fail-Closed。
// node --test tests/governance/check-file-cycles.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { checkFileCycles, MAX_ENGINE_TO_TOOLS_EDGES, ROOT } from '../../tools/check-file-cycles.mjs';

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

test('真仓 JS/MJS/CJS 文件级循环依赖与解析错误均为 0，且 engine->tools 边数未超只减不增上限', () => {
  const res = checkFileCycles({ root: ROOT });
  assert.equal(res.ok, true, JSON.stringify(res, null, 2));
  assert.equal(res.cycles.length, 0);
  assert.equal(res.parseErrors.length, 0);
  assert.equal(res.engineToTools.exceeded, false);
  assert.equal(res.engineToTools.count, MAX_ENGINE_TO_TOOLS_EDGES);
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

test('engine->tools 只减不增上限：未超上限放行，超出 1 条即拦截并指明应迁往 core/foundation/ 或 engine/', () => {
  const dir = makeTempRepo({
    'tools/lib/shared.mjs': 'export const X = 1;\n',
    'engine/a.mjs': "import { X } from '../tools/lib/shared.mjs';\nexport const A = X;\n",
    'engine/b.mjs': "import { X } from '../tools/lib/shared.mjs';\nexport const B = X;\n",
  });
  const okRes = checkFileCycles({ root: dir, maxEngineToToolsEdges: 2 });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.engineToTools.count, 2);
  assert.equal(okRes.engineToTools.exceeded, false);

  const badRes = checkFileCycles({ root: dir, maxEngineToToolsEdges: 1 });
  assert.equal(badRes.ok, false);
  assert.equal(badRes.engineToTools.count, 2);
  assert.equal(badRes.engineToTools.exceeded, true);

  // CLI 在真实超限时退出 4，且提示写清共享代码去向
  const cliDir = makeTempRepo({
    'tools/lib/shared.mjs': 'export const X = 1;\n',
    ...Object.fromEntries(
      Array.from({ length: MAX_ENGINE_TO_TOOLS_EDGES + 1 }, (_, i) => [
        `engine/m${i}.mjs`,
        "import { X } from '../tools/lib/shared.mjs';\nexport const v = X;\n",
      ]),
    ),
  });
  const run = spawnSync(process.execPath, [path.join(ROOT, 'tools/check-file-cycles.mjs'), '--root', cliDir, '--json'], {
    encoding: 'utf8',
  });
  assert.equal(run.status, 4, run.stdout + run.stderr);
  const env = JSON.parse(run.stdout);
  assert.equal(env.ok, false);
  assert.equal(env.error.code, 'contract.engine-to-tools-ratchet');
  assert.match(env.error.hint, /core\/foundation\//);
  assert.match(env.error.hint, /engine\//);
});

test('git 仓库只扫已跟踪文件：未跟踪且语法坏掉的 .mjs 不挡住检查，git add 跟踪后立即 Fail-Closed', () => {
  const dir = makeTempRepo({
    'a.mjs': 'export const A = 1;\n',
    'b.mjs': "import { A } from './a.mjs';\nexport const B = A + 1;\n",
  });
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
  };
  const git = (...args) => spawnSync('git', ['-C', dir, '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', env: gitEnv });
  assert.equal(git('init', '-q').status, 0);
  assert.equal(git('add', '--', 'a.mjs', 'b.mjs').status, 0);
  assert.equal(git('commit', '-q', '-m', 'init').status, 0);

  // 未跟踪的本地半成品（语法错误）不应阻断检查
  fs.writeFileSync(path.join(dir, 'wip-broken.mjs'), 'export const = ;\n', 'utf8');
  const untrackedRes = checkFileCycles({ root: dir });
  assert.equal(untrackedRes.ok, true, JSON.stringify(untrackedRes, null, 2));
  assert.equal(untrackedRes.parseErrors.length, 0);
  assert.equal(untrackedRes.filesScanned, 2);

  // 一旦纳入 git 跟踪（暂存），立即按 Fail-Closed 拦截
  assert.equal(git('add', '--', 'wip-broken.mjs').status, 0);
  const trackedRes = checkFileCycles({ root: dir });
  assert.equal(trackedRes.ok, false);
  assert.equal(trackedRes.parseErrors.length, 1);
  assert.equal(trackedRes.parseErrors[0].file, 'wip-broken.mjs');
});

test('CLI 发现动态 import 参与的环时，文本输出与 JSON hint 均说明如何拆环', () => {
  const dir = makeTempRepo({
    'x.mjs': "export const X = 1;\nexport const loadY = () => import('./y.mjs');\n",
    'y.mjs': "import { X } from './x.mjs';\nexport const Y = X + 1;\n",
  });
  const human = spawnSync(process.execPath, [path.join(ROOT, 'tools/check-file-cycles.mjs'), '--root', dir], { encoding: 'utf8' });
  assert.equal(human.status, 4);
  assert.match(human.stdout, /拆环做法/);
  const jsonRun = spawnSync(process.execPath, [path.join(ROOT, 'tools/check-file-cycles.mjs'), '--root', dir, '--json'], { encoding: 'utf8' });
  assert.equal(jsonRun.status, 4);
  const env = JSON.parse(jsonRun.stdout);
  assert.equal(env.error.code, 'contract.file-cycles');
  assert.match(env.error.hint, /拆分共享常量|严格 DAG/);
});
