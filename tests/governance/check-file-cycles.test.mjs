// 文件级循环依赖与 engine->tools 边数只减不增检查回归测试：验证真仓 0 环且边数不超上限、拦截静态/动态环、超限报错指明迁移去向、解析失败 Fail-Closed。
// node --test tests/governance/check-file-cycles.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import {
  ALLOWED_ENGINE_TO_TOOLS_TARGETS,
  checkFileCycles,
  ENGINE_DYNAMIC_LOAD_ALLOWLIST,
  MAX_ENGINE_TO_TOOLS_EDGES,
  ROOT,
} from '../../tools/check-file-cycles.mjs';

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

test('真仓 JS/MJS/CJS 文件级循环依赖与解析错误均为 0，engine->tools 精确边与动态加载清单完全匹配', () => {
  const res = checkFileCycles({ root: ROOT });
  assert.equal(res.ok, true, JSON.stringify(res, null, 2));
  assert.equal(res.cycles.length, 0);
  assert.equal(res.parseErrors.length, 0);
  assert.equal(res.engineToTools.exceeded, false);
  assert.equal(res.engineToTools.disallowedEdges.length, 0);
  assert.equal(res.engineToTools.count, MAX_ENGINE_TO_TOOLS_EDGES);
  for (const edge of res.engineToTools.edges) {
    assert.ok(ALLOWED_ENGINE_TO_TOOLS_TARGETS.includes(edge.to), `意外的 engine->tools 目标：${edge.from} -> ${edge.to}`);
  }
  assert.equal(res.engineDynamicLoads.violations.length, 0);
  const actualByFile = new Map();
  for (const occ of res.engineDynamicLoads.occurrences) {
    actualByFile.set(occ.file, (actualByFile.get(occ.file) ?? 0) + 1);
  }
  assert.deepEqual(
    Object.fromEntries([...actualByFile.entries()].sort((a, b) => a[0].localeCompare(b[0]))),
    ENGINE_DYNAMIC_LOAD_ALLOWLIST,
    'ENGINE_DYNAMIC_LOAD_ALLOWLIST 应与仓库现状精确对齐（删除旧写法后须同步削减清单）',
  );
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

test('engine->tools 精确边与只减不增上限：允许目标未超上限放行，偷换为非允许目标即使总数未超上限也拦截', () => {
  const dir = makeTempRepo({
    'tools/lib/cli.mjs': 'export const X = 1;\n',
    'tools/lib/other.mjs': 'export const Y = 2;\n',
    'engine/a.mjs': "import { X } from '../tools/lib/cli.mjs';\nexport const A = X;\n",
    'engine/b.mjs': "import { X } from '../tools/lib/cli.mjs';\nexport const B = X;\n",
  });
  const okRes = checkFileCycles({ root: dir, maxEngineToToolsEdges: 2, allowedEngineToToolsTargets: ['tools/lib/cli.mjs'] });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.engineToTools.count, 2);
  assert.equal(okRes.engineToTools.exceeded, false);
  assert.equal(okRes.engineToTools.disallowedEdges.length, 0);

  const badCountRes = checkFileCycles({ root: dir, maxEngineToToolsEdges: 1, allowedEngineToToolsTargets: ['tools/lib/cli.mjs'] });
  assert.equal(badCountRes.ok, false);
  assert.equal(badCountRes.engineToTools.count, 2);
  assert.equal(badCountRes.engineToTools.exceeded, true);

  // 即使总数 1 <= 上限 35，指向非允许目标（tools/lib/other.mjs）也必须立即拦截，防止「删一条换一条」绕过计数
  const swapDir = makeTempRepo({
    'tools/lib/other.mjs': 'export const Y = 2;\n',
    'engine/a.mjs': "import { Y } from '../tools/lib/other.mjs';\nexport const A = Y;\n",
  });
  const swapRes = checkFileCycles({ root: swapDir, maxEngineToToolsEdges: 35, allowedEngineToToolsTargets: ['tools/lib/cli.mjs'] });
  assert.equal(swapRes.ok, false);
  assert.equal(swapRes.engineToTools.exceeded, false);
  assert.equal(swapRes.engineToTools.disallowedEdges.length, 1);
  assert.equal(swapRes.engineToTools.disallowedEdges[0].to, 'tools/lib/other.mjs');

  // CLI 在真实违规时退出 4，且提示写清共享代码去向
  const run = spawnSync(process.execPath, [path.join(ROOT, 'tools/check-file-cycles.mjs'), '--root', swapDir, '--json'], {
    encoding: 'utf8',
  });
  assert.equal(run.status, 4, run.stdout + run.stderr);
  const env = JSON.parse(run.stdout);
  assert.equal(env.ok, false);
  assert.equal(env.error.code, 'contract.engine-to-tools-ratchet');
  assert.match(env.error.hint, /core\/foundation\//);
  assert.match(env.error.hint, /engine\//);
});

test('engine/ 非字面量动态 import() 与 createRequire 拦截（含模板插值、别名导入与白名单超限）', () => {
  const dir = makeTempRepo({
    'engine/dyn-var.mjs': 'export const load = (p) => import(p);\n',
    'engine/dyn-tpl.mjs': 'export const load = (n) => import(`../tools/${n}.mjs`);\n',
    'engine/use-cr.mjs': "import { createRequire } from 'node:module';\nexport const r = createRequire(import.meta.url);\n",
    'engine/use-cr-alias.mjs': "import { createRequire as mkReq } from 'node:module';\nexport const r = mkReq(import.meta.url);\n",
    'engine/use-ns-cr.mjs': "import mod from 'node:module';\nexport const r = mod.createRequire(import.meta.url);\n",
    'engine/ok-literal.mjs': "export const load = () => import('./other.mjs');\n",
    'engine/other.mjs': 'export const X = 1;\n',
    'tools/dyn-outside-engine.mjs': 'export const load = (p) => import(p);\n',
  });
  const res = checkFileCycles({ root: dir, engineDynamicLoadAllowlist: {} });
  assert.equal(res.ok, false);
  assert.deepEqual(
    res.engineDynamicLoads.violations.map((v) => v.file),
    ['engine/dyn-tpl.mjs', 'engine/dyn-var.mjs', 'engine/use-cr-alias.mjs', 'engine/use-cr.mjs', 'engine/use-ns-cr.mjs'],
  );

  // 已登记白名单的次数放行，多加 1 处即拦截
  const allowOk = checkFileCycles({
    root: dir,
    engineDynamicLoadAllowlist: {
      'engine/dyn-tpl.mjs': 1,
      'engine/dyn-var.mjs': 1,
      'engine/use-cr-alias.mjs': 1,
      'engine/use-cr.mjs': 1,
      'engine/use-ns-cr.mjs': 1,
    },
  });
  assert.equal(allowOk.ok, true);

  const cliRun = spawnSync(process.execPath, [path.join(ROOT, 'tools/check-file-cycles.mjs'), '--root', dir, '--json'], { encoding: 'utf8' });
  assert.equal(cliRun.status, 4);
  const env = JSON.parse(cliRun.stdout);
  assert.equal(env.error.code, 'contract.engine-to-tools-ratchet');
  assert.equal(env.data.engineDynamicLoads.violations.length, 5);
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
