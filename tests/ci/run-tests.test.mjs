// tools/run-tests.mjs：发现范围（不进 cases/、films/、packages/、fixtures/）、域的划分、Python 模块名、缺依赖的判定、按域筛选、
// 退出码（附录 C1）、--json 信封（C2）、超时与中断的清理。夹具在临时目录里现场生成（tests/ci/helpers.mjs 的 makeRepo）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { parseArgs, parseTap, discover, domainOf, inScope, CliError, EXIT, NODE_TEST_V8_FLAGS, isMain, timingBoundLines, isSerialPyTest, isSerialNodeTest, unmarkedTimingTests, smallLiveTimeoutLines, smallLiveTimeoutTests, run, drainGroup, processGroupSnapshot, SNAPSHOT_MAX_LINES } from '../../tools/run-tests.mjs';
import { makeRepo, runNode, RUN_TESTS, REPO, python, alive, waitFor, WIN } from './helpers.mjs';

const PASS_NODE = `import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('一加一', () => assert.equal(1 + 1, 2));\ntest('字符串', () => assert.equal('北' + '冥', '北冥'));\n`;
const FAIL_NODE = `import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('能过的', () => {});\ntest('故意失败', () => assert.equal(1, 2));\n`;
const PASS_PY = `import unittest\nfrom helper_b import double\n\nclass T(unittest.TestCase):\n    def test_double(self):\n        self.assertEqual(double(2), 4)\n\n    def test_utf8(self):\n        print('中文输出不出错')\n        self.assertTrue(True)\n`;
const FAIL_PY = `import unittest\n\nclass T(unittest.TestCase):\n    def test_ok(self):\n        pass\n\n    def test_broken(self):\n        self.assertEqual(1, 2)\n`;
const BOOM = `throw new Error('不该被运行');\n`;

const passRepo = () => makeRepo({
  'tests/alpha/a.test.mjs': PASS_NODE,
  'tests/alpha/fixtures/broken.test.mjs': BOOM,            // fixtures/ 不被发现
  'tests/beta/test_b.py': PASS_PY,
  'tests/beta/helper_b.py': 'def double(x):\n    return 2 * x\n',
  'tests/gamma/suite.json': JSON.stringify({ requires: ['gpu'] }),
  'tests/gamma/g.test.mjs': BOOM,                           // 要 GPU，默认整组跳过
  'tests/README.md': '不是测试\n',
  'tools/x.test.mjs': PASS_NODE,
  'tools/sub/y.test.mjs': PASS_NODE,
  'tools/test_tool.py': 'import unittest\n\nclass U(unittest.TestCase):\n    def test_x(self):\n        self.assertIn("冥", "北冥")\n',
  'cases/old/test.js': BOOM,                                // 历史作品自带的测试：不跑
  'cases/old/x.test.mjs': BOOM,
  'films/demo/z.test.mjs': BOOM,
  'packages/for3d/l.test.mjs': BOOM,                         // 并入的独立包：用包自己的命令跑
  'packages/for3d/tests/test_l.py': FAIL_PY,
  'packages/r3d/r.test.mjs': BOOM,
  'packages/r3d/tests/test_r.py': FAIL_PY,
  'node_modules/pkg/q.test.mjs': BOOM,
});

test('--help 只打印用法、exit 0，不碰任何文件', async () => {
  const r = await runNode(RUN_TESTS, ['--help', '--root', '/这个目录不存在']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /用法：node tools\/run-tests\.mjs/);
  assert.equal(r.stderr, '');
});

test('未知参数 exit 2；--json 时 stdout 是唯一一个信封对象', async () => {
  const r = await runNode(RUN_TESTS, ['--no-such-flag']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /不认识的选项 --no-such-flag/);
  const j = await runNode(RUN_TESTS, ['--no-such-flag', '--json']);
  assert.equal(j.code, 2);
  assert.ok(j.json, `stdout 应是 JSON：${j.stdout}`);
  assert.deepEqual(Object.keys(j.json).slice(0, 8), ['schemaVersion', 'ok', 'exitCode', 'command', 'error', 'outputs', 'runJson', 'warnings']);
  assert.equal(j.json.schemaVersion, 1);
  assert.equal(j.json.ok, false);
  assert.equal(j.json.exitCode, 2);
  assert.equal(j.json.error.code, 'usage.unknown-option', '与 core/foundation/cli.mjs 同一套用法错误码');
});

test('--json 且 GITHUB_ACTIONS=true：fail / env / skip 三种状态都触发注解时 stdout 仍只有那一个可解析的 JSON 信封', async t => {
  const missingNode = `import test from 'node:test';\nimport x from 'bm-not-installed-pkg';\ntest('x', () => x);\n`;
  const { root, cleanup } = makeRepo({
    'package.json': JSON.stringify({ name: 'x', private: true, devDependencies: { 'bm-not-installed-pkg': '1.0.0' } }),
    'tests/fail/a.test.mjs': FAIL_NODE,
    'tests/env/a.test.mjs': missingNode,
    'tests/skip/suite.json': JSON.stringify({ requires: ['gpu'] }),
    'tests/skip/g.test.mjs': BOOM,
  });
  t.after(cleanup);
  const summary = path.join(root, 'step-summary.md');
  const r = await runNode(RUN_TESTS, ['--root', root, '--json'], { env: { GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: summary } });
  assert.equal(r.code, 3, r.stderr);
  assert.ok(r.json, `stdout 必须是单个 JSON：${r.stdout.slice(0, 400)}`);
  assert.equal(r.json.error.code, 'DEPS_MISSING');
  assert.deepEqual(r.json.suites.map(s => [s.id, s.status]).sort(), [['env:node', 'env'], ['fail:node', 'fail'], ['skip:node', 'skip']]);
  assert.doesNotMatch(r.stdout, /::(error|notice|warning|group|endgroup)/, '注解不得写进 --json 的 stdout');
  // 注解一个都不少，只是改走 stderr（GitHub Actions 同样识别 stderr 里的工作流命令）
  assert.match(r.stderr, /::error title=环境缺依赖：env%3Anode::/);
  assert.match(r.stderr, /::error [^\n]*title=测试失败：/);
  assert.match(r.stderr, /::notice title=测试组跳过：skip%3Anode::/);
  assert.ok(fs.existsSync(summary), '步骤汇总仍要写进 $GITHUB_STEP_SUMMARY');
  assert.match(fs.readFileSync(summary, 'utf8'), /测试（run-tests）/);
  // 不带 --json 时行为完全不变：注解回到 stdout
  const plain = await runNode(RUN_TESTS, ['--root', root], { env: { GITHUB_ACTIONS: 'true' } });
  assert.equal(plain.code, 3, plain.stderr);
  assert.match(plain.stdout, /::error title=环境缺依赖：env%3Anode::/);
  assert.match(plain.stdout, /::notice title=测试组跳过：skip%3Anode::/);
  // --json --help：用法改走 stderr，stdout 仍是合法 JSON
  const help = await runNode(RUN_TESTS, ['--help', '--json']);
  assert.equal(help.code, 0);
  assert.ok(help.json, `stdout 应是 JSON：${help.stdout.slice(0, 200)}`);
  assert.match(help.stderr, /用法：node tools\/run-tests\.mjs/);
});

test('发现：跳过 cases/、films/、packages/for3d/、fixtures/、node_modules/ 与点开头的目录', async t => {
  const { root, cleanup } = passRepo();
  t.after(cleanup);
  const suites = discover(root);
  assert.deepEqual(suites.map(s => s.id), ['alpha:node', 'beta:python', 'gamma:node', 'tools:node', 'tools:python']);
  assert.deepEqual(suites.find(s => s.id === 'tools:node').files, ['tools/sub/y.test.mjs', 'tools/x.test.mjs']);
  assert.deepEqual(suites.find(s => s.id === 'gamma:node').config, { requires: ['gpu'] });
  const r = await runNode(RUN_TESTS, ['--root', root, '--list', '--json']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.suites.find(s => s.id === 'gamma:node').status, 'skip');
  assert.match(r.json.suites.find(s => s.id === 'gamma:node').skipReason, /gpu/);
});

test('发现：与源码放在一起的测试按目录归域（engine/audio → audio；tests/<域> 与同名目录合并）', t => {
  const { root, cleanup } = makeRepo({
    'engine/form/a.test.mjs': PASS_NODE,
    'engine/audio/__init__.py': '', 'engine/audio/test_dsp.py': FAIL_PY,
    'audio/test_mix.py': FAIL_PY,
    'tests/audio/test_more.py': FAIL_PY,
    'tests/engine/b.test.mjs': PASS_NODE,
    'lab/regress.test.mjs': PASS_NODE,
    'top.test.mjs': PASS_NODE,
    '.claude/hooks/h.test.mjs': BOOM, 'engine/.cache/c.test.mjs': BOOM, 'src/__pycache__/test_x.py': BOOM,
    'routes/a/test.js': BOOM, 'engine/notatest.mjs': BOOM,
  });
  t.after(cleanup);
  const got = Object.fromEntries(discover(root).map(s => [s.id, s.files]));
  assert.deepEqual(got, {
    'audio:python': ['audio/test_mix.py', 'engine/audio/test_dsp.py', 'tests/audio/test_more.py'],
    'engine:node': ['engine/form/a.test.mjs', 'tests/engine/b.test.mjs'],
    'lab:node': ['lab/regress.test.mjs'],
    'root:node': ['top.test.mjs'],
  });
});

test('发现：git 检出里按 .gitignore 过滤（未跟踪但没被忽略的新测试也会跑）', { skip: spawnSync('git', ['--version']).status !== 0 && '没有 git' }, t => {
  const { root, cleanup } = makeRepo({
    '.gitignore': 'scratch/\n', 'tests/a/a.test.mjs': PASS_NODE, 'scratch/x.test.mjs': BOOM,
  }, { git: true });
  t.after(cleanup);
  fs.writeFileSync(path.join(root, 'tests/a/new.test.mjs'), PASS_NODE);   // 还没 git add
  assert.deepEqual(discover(root).map(s => [s.id, s.files]), [['a:node', ['tests/a/a.test.mjs', 'tests/a/new.test.mjs']]]);
});

test('Python：包里的测试按点分模块名导入，包内绝对导入可用；两个目录里的同名测试都能跑', { skip: !python() && '没有 Python' }, async t => {
  const { root, cleanup } = makeRepo({
    'engine/audio/__init__.py': '',
    'engine/audio/dsp.py': 'def gain(x):\n    return 2 * x\n',
    'engine/audio/test_dsp.py': 'import unittest\nfrom engine.audio.dsp import gain\n\nclass T(unittest.TestCase):\n    def test_gain(self):\n        self.assertEqual(gain(3), 6)\n        self.assertEqual(__name__, "engine.audio.test_dsp")\n',
    'tests/x/test_same.py': 'import unittest\n\nclass A(unittest.TestCase):\n    def test_a(self):\n        pass\n',
    'tests/y/test_same.py': 'import unittest\n\nclass B(unittest.TestCase):\n    def test_b(self):\n        pass\n',
  });
  t.after(cleanup);
  const r = await runNode(RUN_TESTS, ['--root', root, '--json']);
  assert.equal(r.code, 0, r.stderr);
  const by = Object.fromEntries(r.json.suites.map(s => [s.id, s.counts]));
  assert.equal(by['audio:python'].pass, 1);
  assert.equal(by['x:python'].pass, 1);
  assert.equal(by['y:python'].pass, 1);
});

test('缺声明过的依赖：exit 3（环境问题）并给出安装命令；没声明的模块找不到仍算测试失败（exit 1）', { skip: !python() && '没有 Python' }, async t => {
  const missingPy = 'import unittest\nimport bm_not_installed_pkg\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        pass\n';
  const missingNode = `import test from 'node:test';\nimport x from 'bm-not-installed-pkg';\ntest('x', () => x);\n`;
  const declared = makeRepo({
    'package.json': JSON.stringify({ name: 'x', private: true, devDependencies: { 'bm-not-installed-pkg': '1.0.0' } }),
    'requirements.txt': '# 注释\nbm_not_installed_pkg==1.0 \\\n    --hash=sha256:00\n',
    'tests/py/test_a.py': missingPy, 'tests/js/a.test.mjs': missingNode, 'tests/ok/a.test.mjs': PASS_NODE,
  });
  t.after(declared.cleanup);
  const r = await runNode(RUN_TESTS, ['--root', declared.root, '--json']);
  assert.equal(r.code, 3, r.stderr);
  assert.equal(r.json.error.code, 'DEPS_MISSING');
  const by = Object.fromEntries(r.json.suites.map(s => [s.id, s]));
  assert.equal(by['py:python'].status, 'env');
  assert.deepEqual(by['py:python'].missingDeps, ['bm_not_installed_pkg']);
  assert.match(by['py:python'].skipReason, /pip install -r requirements\.txt/);
  assert.equal(by['js:node'].status, 'env');
  assert.deepEqual(by['js:node'].missingDeps, ['bm-not-installed-pkg']);
  assert.match(by['js:node'].skipReason, /npm ci/);
  assert.equal(by['ok:node'].status, 'pass');
  const undeclared = makeRepo({ 'tests/py/test_a.py': missingPy, 'tests/js/a.test.mjs': missingNode });
  t.after(undeclared.cleanup);
  const u = await runNode(RUN_TESTS, ['--root', undeclared.root, '--json']);
  assert.equal(u.code, 1, u.stderr);
  assert.deepEqual(u.json.suites.map(s => s.status), ['fail', 'fail']);
});

test('domainOf / inScope：路径规则', () => {
  assert.equal(domainOf('tests/render/a.test.mjs'), 'render');
  assert.equal(domainOf('tests/a.test.mjs'), 'root');
  assert.equal(domainOf('engine/audio/test_audio.py'), 'audio');
  assert.equal(domainOf('beiming/api/x.test.mjs'), 'beiming');
  assert.equal(domainOf('beiming/bench/exam.test.mjs'), 'beiming-bench');
  assert.equal(domainOf('beiming/cards/m1a-cards.test.mjs'), 'beiming');
  assert.equal(domainOf('engine/look/look.test.mjs'), 'engine');
  assert.equal(domainOf('tools/repo-check/rules/core/x.test.mjs'), 'tools');
  assert.equal(domainOf('packages/audio/sample.test.mjs'), 'packages');
  assert.equal(domainOf('x.test.mjs'), 'root');
  for (const yes of ['engine/a.test.cjs', 'audio/test_x.py', 'site/js/a.test.js', 'packages/audio/sample.test.mjs']) assert.ok(inScope(yes), yes);
  for (const no of ['cases/a/x.test.mjs', 'films/f/x.test.mjs', 'packages/for3d/x.test.mjs', 'packages/r3d/x.test.mjs', 'tests/a/fixtures/x.test.mjs', 'a/node_modules/b/x.test.mjs', 'a/out/x.test.mjs',
    '.github/x.test.mjs', 'tests/a/test.js', 'tests/a/x.mjs', 'tests/a/testx.py', 'tests/a/x_test.py']) assert.ok(!inScope(no), no);
});

test('全部通过：exit 0，计数正确，要 GPU 的组跳过并写明原因', { skip: !python() && '没有 Python' }, async t => {
  const { root, cleanup } = passRepo();
  t.after(cleanup);
  const r = await runNode(RUN_TESTS, ['--root', root, '--json']);
  assert.equal(r.code, 0, r.stderr);
  const by = Object.fromEntries(r.json.suites.map(s => [s.id, s]));
  assert.equal(by['alpha:node'].status, 'pass');
  assert.equal(by['alpha:node'].counts.tests, 2);
  assert.equal(by['beta:python'].status, 'pass');
  assert.equal(by['beta:python'].counts.tests, 2);
  assert.equal(by['tools:node'].counts.tests, 4);
  assert.equal(by['tools:python'].counts.pass, 1);
  assert.equal(by['gamma:node'].status, 'skip');
  assert.equal(r.json.summary.fail, 0);
  assert.ok(r.json.warnings.some(w => /gamma:node 已跳过/.test(w)));
  assert.doesNotMatch(r.stderr, /不该被运行/);
});

test('--only / --skip 按域筛选；不存在的域 exit 2，加 --if-present 只提示', async t => {
  const { root, cleanup } = passRepo();
  t.after(cleanup);
  const only = await runNode(RUN_TESTS, ['--root', root, '--only', 'alpha', '--json']);
  assert.equal(only.code, 0, only.stderr);
  assert.deepEqual(only.json.suites.map(s => s.id), ['alpha:node']);
  const skip = await runNode(RUN_TESTS, ['--root', root, '--list', '--skip', 'alpha,beta', '--skip', 'gamma', '--json']);
  assert.deepEqual(skip.json.suites.map(s => s.domain), ['tools', 'tools']);
  const bad = await runNode(RUN_TESTS, ['--root', root, '--only', 'nosuch', '--json']);
  assert.equal(bad.code, 2);
  assert.match(bad.json.error.message, /nosuch/);
  assert.match(bad.json.error.message, /alpha、beta、gamma、tools/);
  const soft = await runNode(RUN_TESTS, ['--root', root, '--only', 'nosuch', '--if-present', '--json']);
  assert.equal(soft.code, 0);
  assert.ok(soft.json.warnings.some(w => /nosuch/.test(w)));
});

test('按需运行的域 eval：默认不跑也不列出；--only eval 才跑；--skip eval 不报「域不存在」', async t => {
  const { root, cleanup } = makeRepo({ 'tests/alpha/a.test.mjs': PASS_NODE, 'tests/eval/e.test.mjs': FAIL_NODE });
  t.after(cleanup);
  const def = await runNode(RUN_TESTS, ['--root', root, '--json']);
  assert.equal(def.code, 0, def.stderr);                    // eval 里那条故意失败的没被运行
  assert.deepEqual(def.json.suites.map(s => s.id), ['alpha:node']);
  assert.match(def.stderr, /默认不跑的域：eval/);
  const list = await runNode(RUN_TESTS, ['--root', root, '--list', '--json']);
  assert.deepEqual(list.json.suites.map(s => s.id), ['alpha:node']);
  const only = await runNode(RUN_TESTS, ['--root', root, '--only', 'eval', '--json']);
  assert.equal(only.code, 1);
  assert.deepEqual(only.json.suites.map(s => [s.id, s.status]), [['eval:node', 'fail']]);
  const both = await runNode(RUN_TESTS, ['--root', root, '--only', 'alpha,eval', '--list', '--json']);
  assert.deepEqual(both.json.suites.map(s => s.id), ['alpha:node', 'eval:node']);
  const skip = await runNode(RUN_TESTS, ['--root', root, '--skip', 'eval', '--json']);
  assert.equal(skip.code, 0, skip.stderr);
  const bad = await runNode(RUN_TESTS, ['--root', root, '--only', 'nosuch', '--json']);
  assert.match(bad.json.error.message, /alpha、eval/);     // 现有的域照样列出 eval
});

test('有失败：exit 1，失败的测试名与位置进信封', { skip: !python() && '没有 Python' }, async t => {
  const { root, cleanup } = makeRepo({ 'tests/alpha/a.test.mjs': FAIL_NODE, 'tests/beta/test_b.py': FAIL_PY });
  t.after(cleanup);
  const r = await runNode(RUN_TESTS, ['--root', root, '--json']);
  assert.equal(r.code, 1);
  assert.equal(r.json.error.code, 'TESTS_FAILED');
  const node = r.json.suites.find(s => s.id === 'alpha:node'), py = r.json.suites.find(s => s.id === 'beta:python');
  assert.equal(node.status, 'fail');
  assert.deepEqual(node.failures.map(f => f.name), ['故意失败']);
  assert.match(node.failures[0].location, /a\.test\.mjs:\d+:\d+$/);
  assert.equal(py.status, 'fail');
  assert.equal(py.counts.fail, 1);
  assert.match(py.failures[0].name, /test_broken/);
  assert.equal(r.json.summary.fail, 2);
});

test('--parallel：Python 组与 Node 组同时跑，结果与顺序跑一致', { skip: !python() && '没有 Python' }, async t => {
  const { root, cleanup } = makeRepo({ 'tests/alpha/a.test.mjs': FAIL_NODE, 'tests/beta/test_b.py': FAIL_PY, 'tests/beta/helper_b.py': 'def double(x):\n    return 2 * x\n', 'tests/gamma/g.test.mjs': PASS_NODE });
  t.after(cleanup);
  const seq = await runNode(RUN_TESTS, ['--root', root, '--json']);
  const par = await runNode(RUN_TESTS, ['--root', root, '--json', '--parallel']);
  assert.equal(par.code, 1);
  const pick = r => Object.fromEntries(r.json.suites.map(s => [s.id, [s.status, s.counts.pass, s.counts.fail]]));
  assert.deepEqual(pick(par), pick(seq), '并行与顺序的每组结果一致');
  assert.equal(par.json.summary.fail, seq.json.summary.fail);
});

test('--bail：第一组失败后剩下的标为未运行', async t => {
  const { root, cleanup } = makeRepo({ 'tests/a/a.test.mjs': FAIL_NODE, 'tests/b/b.test.mjs': PASS_NODE });
  t.after(cleanup);
  const r = await runNode(RUN_TESTS, ['--root', root, '--bail', '--json']);
  assert.equal(r.code, 1);
  assert.deepEqual(r.json.suites.map(s => s.status), ['fail', 'not-run']);
});

test('--grep 只跑名字匹配的测试', async t => {
  const { root, cleanup } = makeRepo({ 'tests/alpha/a.test.mjs': FAIL_NODE });
  t.after(cleanup);
  const r = await runNode(RUN_TESTS, ['--root', root, '--grep', '能过', '--json']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.suites[0].counts.pass, 1);
});

test('--skip-grep 按名字隔离测试（Node 与 Python；名字里的括号、点按字面匹配），并写进 warnings', { skip: !python() && '没有 Python' }, async t => {
  const node = `import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('能过的', () => {});\ntest('R35 很慢（4K.x2）', () => assert.fail('不该运行'));\ntest('R36 4Kax2', () => assert.fail('正则才会匹配到这一条'));\n`;
  const py = 'import unittest\n\nclass Heavy(unittest.TestCase):\n    def test_fast(self):\n        pass\n\n    def test_slow_4k(self):\n        self.fail("不该运行")\n';
  const { root, cleanup } = makeRepo({ 'tests/a/a.test.mjs': node, 'tests/b/test_b.py': py });
  t.after(cleanup);
  const r = await runNode(RUN_TESTS, ['--root', root, '--skip-grep', 'R35 很慢（4K.x2）', '--skip-grep', 'R36', '--skip-grep', 'test_slow_4k', '--json']);
  assert.equal(r.code, 0, r.stderr);
  const by = Object.fromEntries(r.json.suites.map(s => [s.id, s.counts]));
  assert.equal(by['a:node'].pass, 1);
  assert.equal(by['a:node'].fail, 0);
  assert.equal(by['b:python'].tests, 1);
  assert.equal(r.json.warnings.filter(w => /--skip-grep/.test(w)).length, 3);
  // 「4K.x2」按字面只匹配 R35；当正则用会连 R36（4Kax2）也选上
  const one = await runNode(RUN_TESTS, ['--root', root, '--only', 'a', '--grep', '4K.x2', '--json']);
  assert.equal(one.code, 1);
  assert.deepEqual(one.json.suites[0].failures.map(f => f.name), ['R35 很慢（4K.x2）']);
});

test('环境：--require 缺能力 exit 3，未知能力 exit 2；找不到 Python 而有 Python 测试 exit 3', async t => {
  const { root, cleanup } = makeRepo({ 'tests/alpha/a.test.mjs': PASS_NODE, 'tests/beta/test_b.py': FAIL_PY });
  t.after(cleanup);
  const gpu = await runNode(RUN_TESTS, ['--root', root, '--require', 'gpu', '--json'], { env: { BEIMING_TEST_GPU: '' } });
  assert.equal(gpu.code, 3);
  assert.equal(gpu.json.error.code, 'ENV_MISSING');
  const unknown = await runNode(RUN_TESTS, ['--root', root, '--require', 'teleport', '--json']);
  assert.equal(unknown.code, 2);
  const nopy = await runNode(RUN_TESTS, ['--root', root, '--python', path.join(root, 'no-python-here'), '--json']);
  assert.equal(nopy.code, 3);
  assert.equal(nopy.json.error.code, 'PYTHON_MISSING');
});

test('一个测试也没发现 exit 4；suite.json 写坏了这一组判失败', async t => {
  const empty = makeRepo({ 'README.md': '空\n', 'tests/only-fixtures/fixtures/a.test.mjs': PASS_NODE });
  t.after(empty.cleanup);
  const r = await runNode(RUN_TESTS, ['--root', empty.root, '--json']);
  assert.equal(r.code, 4);
  assert.equal(r.json.error.code, 'NO_TESTS');
  const bad = makeRepo({ 'tests/x/suite.json': '{ 坏 json', 'tests/x/a.test.mjs': PASS_NODE });
  t.after(bad.cleanup);
  const b = await runNode(RUN_TESTS, ['--root', bad.root, '--json']);
  assert.equal(b.code, 1);
  assert.match(b.json.suites[0].skipReason, /suite\.json 不合法/);
});

const HANG = `import test from 'node:test';\nimport fs from 'node:fs';\ntest('卡住', async () => {\n  fs.writeFileSync(process.env.BM_PIDFILE, String(process.pid));\n  await new Promise(() => setInterval(() => {}, 1000));\n});\n`;

test('超时：exit 124，整棵进程树被结束', async t => {
  const { root, cleanup } = makeRepo({ 'tests/slow/hang.test.mjs': HANG });
  t.after(cleanup);
  const pidFile = path.join(root, 'pid.txt');
  const r = await runNode(RUN_TESTS, ['--root', root, '--timeout', '3', '--json'], { env: { BM_PIDFILE: pidFile }, timeoutMs: 60000 });
  assert.equal(r.code, 124, r.stderr);
  assert.equal(r.json.error.code, 'TIMEOUT');
  assert.equal(r.json.suites[0].status, 'timeout');
  assert.ok(r.ms < 30000, `用时 ${r.ms} ms`);
  const pid = +fs.readFileSync(pidFile, 'utf8');
  assert.ok(await waitFor(() => !alive(pid), 10000), `测试进程 ${pid} 仍在`);
});

test('收到 SIGINT：结束子进程、输出信封、exit 130', { skip: WIN && 'Windows 没有 POSIX 信号' }, async t => {
  const { root, cleanup } = makeRepo({ 'tests/slow/hang.test.mjs': HANG });
  t.after(cleanup);
  const pidFile = path.join(root, 'pid.txt');
  const child = spawn(process.execPath, [RUN_TESTS, '--root', root, '--json'], { env: { ...process.env, BM_PIDFILE: pidFile, GITHUB_ACTIONS: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.resume();
  const done = new Promise(r => child.on('close', code => r(code)));
  assert.ok(await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8')), '测试没有启动');
  const pid = +fs.readFileSync(pidFile, 'utf8');
  child.kill('SIGINT');
  assert.equal(await done, 130);
  const j = JSON.parse(out);
  assert.equal(j.exitCode, 130);
  assert.equal(j.error.code, 'INTERRUPTED');
  assert.ok(await waitFor(() => !alive(pid), 10000), `测试进程 ${pid} 仍在`);
});

test('经目录联接 / 符号链接调用时照常工作（入口判断按真实路径）', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-alias-'));
  const alias = path.join(base, '工具 别名');
  fs.symlinkSync(path.join(REPO, 'tools'), alias, WIN ? 'junction' : 'dir');
  t.after(() => { if (WIN) fs.rmdirSync(alias); else fs.unlinkSync(alias); fs.rmdirSync(base); });
  const r = await runNode(path.join(alias, 'run-tests.mjs'), ['--help']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /用法/);
  assert.equal(isMain(pathToFileURL(path.join(base, '不是入口.mjs')).href), false);
});

test('parseArgs：逗号与重复合并、--x=v、缺值与类型错误报用法错误', () => {
  const spec = { only: { type: 'list' }, json: { type: 'bool' }, timeout: { type: 'int' }, root: { type: 'string' }, help: { type: 'bool', short: 'h' } };
  const o = parseArgs(['--only', 'a,b', '--only=c', '--json', '--timeout', '5', '-h', '--root=x'], spec);
  assert.deepEqual(o.only, ['a', 'b', 'c']);
  assert.equal(o.json, true); assert.equal(o.timeout, 5); assert.equal(o.help, true); assert.equal(o.root, 'x');
  for (const bad of [['--only'], ['--timeout', '0'], ['--timeout', 'x'], ['--json=1'], ['--nope'], ['-x'], ['stray'], ['--root', '--json']]) {
    assert.throws(() => parseArgs(bad, spec), e => e instanceof CliError && e.exitCode === EXIT.USAGE, bad.join(' '));
  }
});

test('parseTap：计数取汇总行，失败只记叶子测试', () => {
  const tap = [
    'TAP version 13', '# Subtest: 通过', 'ok 1 - 通过', '  ---', '  duration_ms: 0.7', '  ...',
    '# Subtest: 失败的测试', 'not ok 2 - 失败的测试', '  ---', "  location: '/x/a.test.mjs:4:1'", "  failureType: 'testCodeFailure'", '  error: |-', '    Expected 1 to equal 2', '  ...',
    'ok 3 - 跳过 # SKIP 缺浏览器', '# Subtest: 分组', '    not ok 1 - 子测试失败', '      ---', "      location: '/x/a.test.mjs:6:3'", "      failureType: 'testCodeFailure'", "      error: 'boom'", '      ...',
    'not ok 4 - 分组', '  ---', "  failureType: 'subtestsFailed'", '  ...', 'not ok 5 - 待办 # TODO 以后', '1..5',
    '# tests 6', '# suites 0', '# pass 2', '# fail 3', '# cancelled 0', '# skipped 1', '# todo 1', '# duration_ms 39.2',
  ].join('\n');
  const { counts, failures } = parseTap(tap);
  assert.deepEqual(counts, { tests: 6, suites: 0, pass: 2, fail: 3, cancelled: 0, skipped: 1, todo: 1, duration_ms: 39.2 });
  assert.deepEqual(failures.map(f => [f.name, f.location, f.message]), [
    ['失败的测试', '/x/a.test.mjs:4:1', 'Expected 1 to equal 2'],
    ['子测试失败', '/x/a.test.mjs:6:3', 'boom'],
  ]);
});

test('parseTap：整个文件加载失败时，从它前面的诊断注释里取真正的原因', () => {
  const tap = [
    'TAP version 13', '# 测试自己打印的一行', 'ok 1 - 通过的文件', '  ---', '  ...',
    '# node:internal/modules/package_json_reader:301', "# Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'three' imported from /x/b.test.mjs",
    '#     at packageResolve (node:internal/modules/esm/resolve:769:81)', '# Subtest: b.test.mjs', 'not ok 2 - b.test.mjs', '  ---',
    "  location: '/x/b.test.mjs:1:1'", "  failureType: 'testCodeFailure'", "  error: 'test failed'", "  code: 'ERR_TEST_FAILURE'", '  ...',
    '# 无关的输出', 'not ok 3 - c.test.mjs', '  ---', "  failureType: 'testCodeFailure'", "  error: 'test failed'", '  ...', '1..3', '# tests 3', '# fail 2',
  ].join('\n');
  const { failures } = parseTap(tap);
  assert.deepEqual(failures.map(f => f.message), ["Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'three' imported from /x/b.test.mjs", 'test failed']);
});

test('Python 分片（I3）：--py-workers 2 真正并发执行多文件并默认限制 BLAS 线程数，非法值 exit 2', { skip: !python() && '没有 Python' }, async t => {
  const mkBarrier = (mine, peer) => [
    'import os, time, unittest',
    'class T(unittest.TestCase):',
    `    def test_${mine}(self):`,
    '        d = os.environ["BM_BARRIER_DIR"]',
    `        open(os.path.join(d, "${mine}.ready"), "w").write(str(os.getpid()))`,
    '        deadline = time.monotonic() + 8.0',
    `        while not os.path.exists(os.path.join(d, "${peer}.ready")):`,
    '            if time.monotonic() > deadline:',
    `                self.fail("等待并发伙伴 ${peer} 超时（说明未真正并行分片）")`,
    '            time.sleep(0.02)',
    '        self.assertEqual(os.environ.get("OMP_NUM_THREADS"), "1")',
    '        self.assertEqual(os.environ.get("OPENBLAS_NUM_THREADS"), "1")',
    '        self.assertEqual(os.environ.get("MKL_NUM_THREADS"), "2")',
  ].join('\n') + '\n';

  const { root, cleanup } = makeRepo({
    'tests/audio/test_a.py': mkBarrier('a', 'b'),
    'tests/audio/test_b.py': mkBarrier('b', 'a'),
  });
  t.after(cleanup);
  const barrierDir = path.join(root, 'barrier');
  fs.mkdirSync(barrierDir, { recursive: true });

  const bad0 = await runNode(RUN_TESTS, ['--root', root, '--py-workers', '0', '--json']);
  assert.equal(bad0.code, 2);
  const badStr = await runNode(RUN_TESTS, ['--root', root, '--py-workers', 'abc', '--json']);
  assert.equal(badStr.code, 2);

  const r = await runNode(RUN_TESTS, ['--root', root, '--py-workers', '2', '--json'], {
    env: { BM_BARRIER_DIR: barrierDir, OMP_NUM_THREADS: '', OPENBLAS_NUM_THREADS: '', MKL_NUM_THREADS: '2' },
  });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.suites[0].counts.tests, 2);
  assert.equal(r.json.suites[0].counts.pass, 2);
  const pidA = fs.readFileSync(path.join(barrierDir, 'a.ready'), 'utf8').trim();
  const pidB = fs.readFileSync(path.join(barrierDir, 'b.ready'), 'utf8').trim();
  assert.notEqual(pidA, pidB, '两个分片应在不同的 Python 进程里并行执行');
});

test('Python 分片（I3）：suite.json 的 concurrency: 1 强制单进程串行，即使传 --parallel --py-workers 4', { skip: !python() && '没有 Python' }, async t => {
  const mkRec = name => [
    'import os, unittest',
    'class T(unittest.TestCase):',
    `    def test_${name}(self):`,
    `        open(os.path.join(os.environ["BM_PID_DIR"], "${name}.pid"), "w").write(str(os.getpid()))`,
  ].join('\n') + '\n';
  const { root, cleanup } = makeRepo({
    'tests/serial/suite.json': JSON.stringify({ concurrency: 1 }),
    'tests/serial/test_1.py': mkRec('one'),
    'tests/serial/test_2.py': mkRec('two'),
  });
  t.after(cleanup);
  const pidDir = path.join(root, 'pids');
  fs.mkdirSync(pidDir, { recursive: true });
  const r = await runNode(RUN_TESTS, ['--root', root, '--parallel', '--py-workers', '4', '--json'], { env: { BM_PID_DIR: pidDir } });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(
    fs.readFileSync(path.join(pidDir, 'one.pid'), 'utf8'),
    fs.readFileSync(path.join(pidDir, 'two.pid'), 'utf8'),
    'concurrency: 1 时全部文件必须仍在同一个 Python 进程里运行',
  );
});

test('Python 分片（I3）：与串行结果一致，兼容局部 --grep 命中、全空文件与硬崩溃子进程', { skip: !python() && '没有 Python' }, async t => {
  const { root, cleanup } = makeRepo({
    'tests/mix/test_a.py': 'import unittest\nclass A(unittest.TestCase):\n    def test_only_here(self):\n        pass\n    def test_other(self):\n        pass\n',
    'tests/mix/test_b.py': 'import unittest\nclass B(unittest.TestCase):\n    def test_ok(self):\n        pass\n    def test_fail(self):\n        self.assertEqual(1, 2)\n',
    'tests/mix/test_c.py': 'import unittest\nclass C(unittest.TestCase):\n    @unittest.skip("跳过例")\n    def test_skip(self):\n        pass\n',
  });
  t.after(cleanup);

  const seq = await runNode(RUN_TESTS, ['--root', root, '--json']);
  const par = await runNode(RUN_TESTS, ['--root', root, '--parallel', '--py-workers', '3', '--json']);
  assert.equal(par.code, 1);
  assert.deepEqual(par.json.suites[0].counts, seq.json.suites[0].counts);
  assert.deepEqual(par.json.suites[0].failures.map(f => f.name), seq.json.suites[0].failures.map(f => f.name));

  // --grep 仅命中 1 个文件，另外 2 个文件返回 0 用例（exit 5）不得误判失败
  const hit = await runNode(RUN_TESTS, ['--root', root, '--parallel', '--py-workers', '3', '--grep', 'test_only_here', '--json']);
  assert.equal(hit.code, 0, hit.stderr);
  assert.equal(hit.json.suites[0].counts.tests, 1);
  assert.equal(hit.json.suites[0].counts.pass, 1);

  // 全空文件（无 --grep）：仍判失败（一个测试也没加载到）
  const emptyRepo = makeRepo({ 'tests/empty/test_1.py': 'x = 1\n', 'tests/empty/test_2.py': 'y = 2\n' });
  t.after(emptyRepo.cleanup);
  const emp = await runNode(RUN_TESTS, ['--root', emptyRepo.root, '--parallel', '--py-workers', '2', '--json']);
  assert.equal(emp.code, 1);
  assert.match(emp.json.suites[0].skipReason, /一个测试也没加载到/);

  // 硬崩溃分片（os._exit(2)，无标记输出）：绝不得静默吞红
  const crashRepo = makeRepo({
    'tests/crash/test_ok.py': 'import unittest\nclass O(unittest.TestCase):\n    def test_ok(self):\n        pass\n',
    'tests/crash/test_boom.py': 'import os\nos._exit(2)\n',
  });
  t.after(crashRepo.cleanup);
  const cr = await runNode(RUN_TESTS, ['--root', crashRepo.root, '--parallel', '--py-workers', '2', '--json']);
  assert.equal(cr.code, 1);
  assert.equal(cr.json.suites[0].status, 'fail');
  assert.ok(cr.json.suites[0].failures.some(f => /test_boom\.py/.test(f.name) && /退出码 2/.test(f.message)));

  // 标记前 os._exit(0)（无标记输出）：绝不得假绿，必须 exit 1
  const earlyZeroRepo = makeRepo({
    'tests/zero/test_ok.py': 'import unittest\nclass O(unittest.TestCase):\n    def test_ok(self):\n        pass\n',
    'tests/zero/test_early.py': 'import os\nos._exit(0)\n',
  });
  t.after(earlyZeroRepo.cleanup);
  const ez = await runNode(RUN_TESTS, ['--root', earlyZeroRepo.root, '--parallel', '--py-workers', '2', '--json']);
  assert.equal(ez.code, 1);
  assert.equal(ez.json.suites[0].status, 'fail');
  assert.ok(ez.json.suites[0].failures.some(f => /test_early\.py/.test(f.name) && /未输出测试结果即退出/.test(f.message)));

  // 标记后 atexit 崩溃与缺声明依赖并存：不得把整组降级为 env（exit 3）吞掉崩溃，必须 exit 1
  const atexitRepo = makeRepo({
    'requirements.txt': 'bm_missing_audio_dep==1.0\n',
    'tests/atexit/test_atexit.py': 'import atexit, os, unittest\natexit.register(lambda: os._exit(2))\nclass A(unittest.TestCase):\n    def test_pass(self):\n        pass\n',
    'tests/atexit/test_missing.py': 'import unittest\nimport bm_missing_audio_dep\nclass M(unittest.TestCase):\n    def test_m(self):\n        pass\n',
  });
  t.after(atexitRepo.cleanup);
  const ax = await runNode(RUN_TESTS, ['--root', atexitRepo.root, '--parallel', '--py-workers', '2', '--json']);
  assert.equal(ax.code, 1, '标记后崩溃与缺依赖并存不得降级为 exit 3');
  assert.equal(ax.json.suites[0].status, 'fail');
  assert.ok(ax.json.suites[0].failures.some(f => /test_atexit\.py/.test(f.name) && /退出码 2/.test(f.message)));
});

test('Python 分片（I3）：共享整组 --timeout 截止时间，超时 exit 124、截断后续队列并清理全部并发子进程', { skip: !python() && '没有 Python' }, async t => {
  const mkHang = (name, pad = '') => [
    `# ${pad}`,
    'import os, time, unittest',
    'class H(unittest.TestCase):',
    `    def test_${name}(self):`,
    `        open(os.path.join(os.environ["BM_PID_DIR"], "${name}.pid"), "w").write(str(os.getpid()))`,
    '        time.sleep(60)',
  ].join('\n') + '\n';
  // 3 文件配 2 进程：前两份较大先启动并挂起，第 3 份最小排在队列后段，超时后不得再启动第 3 份
  const { root, cleanup } = makeRepo({
    'tests/hang/test_1.py': mkHang('p1', 'x'.repeat(200)),
    'tests/hang/test_2.py': mkHang('p2', 'y'.repeat(150)),
    'tests/hang/test_3.py': mkHang('p3', ''),
  });
  t.after(cleanup);
  const pidDir = path.join(root, 'pids');
  fs.mkdirSync(pidDir, { recursive: true });
  const r = await runNode(RUN_TESTS, ['--root', root, '--parallel', '--py-workers', '2', '--timeout', '4', '--json'], {
    env: { BM_PID_DIR: pidDir }, timeoutMs: 60000,
  });
  assert.equal(r.code, 124, r.stderr);
  assert.equal(r.json.error.code, 'TIMEOUT');
  assert.equal(r.json.suites[0].status, 'timeout');
  assert.equal(fs.existsSync(path.join(pidDir, 'p3.pid')), false, '超时后队列中未启动的第 3 个分片不得再派生');
  let checked = 0;
  for (const name of ['p1.pid', 'p2.pid']) {
    const f = path.join(pidDir, name);
    if (fs.existsSync(f)) {
      checked++;
      const pid = +fs.readFileSync(f, 'utf8');
      assert.ok(await waitFor(() => !alive(pid), 10000), `Python 分片进程 ${pid} 超时后仍残留`);
    }
  }
  assert.ok(checked >= 1, '至少应有一个并发 Python 分片实际写出 pid 并被验证清理，避免空转假绿');
});

test('串行阶段：带 BEIMING_TEST_SERIAL 的文件不进并发分片，等分片全部跑完后在一个进程里顺序跑；失败照常让整组失败', { skip: !python() && '没有 Python' }, async t => {
  const rec = (name, { serial = false, fail = false } = {}) => [
    'import os, time, unittest',
    ...(serial ? ["BEIMING_TEST_SERIAL = '测试用'"] : []),
    'class T(unittest.TestCase):',
    `    def test_${name}(self):`,
    '        d = os.environ["BM_LOG_DIR"]',
    '        t0 = time.time()',
    '        time.sleep(0.3)',
    `        open(os.path.join(d, "${name}"), "w").write("%d %f %f" % (os.getpid(), t0, time.time()))`,
    ...(fail ? ['        self.assertEqual(1, 2)'] : []),
  ].join('\n') + '\n';
  const files = { 'tests/mix/test_a.py': rec('a'), 'tests/mix/test_b.py': rec('b'), 'tests/mix/test_c.py': rec('c'), 'tests/mix/test_s1.py': rec('s1', { serial: true }), 'tests/mix/test_s2.py': rec('s2', { serial: true }) };
  const read = (dir, n) => { const [pid, start, end] = fs.readFileSync(path.join(dir, n), 'utf8').split(' '); return { pid, start: +start, end: +end }; };

  const { root, cleanup } = makeRepo(files);
  t.after(cleanup);
  const logDir = path.join(root, 'log');
  fs.mkdirSync(logDir);
  const r = await runNode(RUN_TESTS, ['--root', root, '--parallel', '--py-workers', '3', '--json'], { env: { BM_LOG_DIR: logDir } });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.json.suites[0].counts, { tests: 5, pass: 5, fail: 0, skipped: 0, todo: 0 });
  const [a, b, c, s1, s2] = ['a', 'b', 'c', 's1', 's2'].map(n => read(logDir, n));
  assert.equal(new Set([a.pid, b.pid, c.pid]).size, 3, '普通文件应各在一个并发分片里');
  assert.equal(s1.pid, s2.pid, '串行名单里的文件应在同一个进程里顺序跑');
  assert.ok(![a.pid, b.pid, c.pid].includes(s1.pid), '串行名单里的文件不该出现在并发分片里');
  const shardsEnd = Math.max(a.end, b.end, c.end);
  assert.ok(Math.min(s1.start, s2.start) >= shardsEnd, '串行阶段要等并发分片全部跑完才开始');

  // 串行阶段里的失败：整组 exit 1，失败的测试名进结果
  const bad = makeRepo({ ...files, 'tests/mix/test_s2.py': rec('s2', { serial: true, fail: true }) });
  t.after(bad.cleanup);
  const badLog = path.join(bad.root, 'log');
  fs.mkdirSync(badLog);
  const rb = await runNode(RUN_TESTS, ['--root', bad.root, '--parallel', '--py-workers', '3', '--json'], { env: { BM_LOG_DIR: badLog } });
  assert.equal(rb.code, 1, rb.stderr);
  assert.equal(rb.json.suites[0].status, 'fail');
  assert.deepEqual(rb.json.suites[0].counts, { tests: 5, pass: 4, fail: 1, skipped: 0, todo: 0 });
  assert.ok(rb.json.suites[0].failures.some(f => /test_s2/.test(f.name)), JSON.stringify(rb.json.suites[0].failures));
});

test('timingBoundLines（Python）：认出由时钟算出的量做上界断言的行，不误报下界、注释、别的函数里的同名变量与同次对照的比值', () => {
  const src = [
    'import time',
    't0 = time.monotonic()',
    'x = 3',
    'dt = time.monotonic() - t0',
    'ms = dt * 1000',
    'self.assertLess(dt, 1.5)',                         // 6
    'self.assertLessEqual(ms, 500)',                    // 7
    'self.assertLess(time.perf_counter() - start, 10)', // 8
    'assert dt < 2',                                    // 9
    'self.assertLess(x, 4)',
    'self.assertEqual(dt, dt)',
    'self.assertLess(abs(xdt - 1), 0.1)',
    'self.assertGreater(2.0, dt)',                      // 13：2.0 > dt 也是上界
    'assert 3 > dt, "消息里的 < 不算"',                  // 14
    'self.assertLess(dt,',                              // 15：跨行的断言
    '                1.5)',
    'self.assertGreater(dt, 0.5)',                      // 下界
    'self.assertGreaterEqual(ms, 100)',                 // 下界
    'assert dt > 0.1',                                  // 下界
    'assert 0.1 < dt',                                  // 下界
    '# self.assertLess(dt, 1)',                         // 注释
    'x = 1  # self.assertLess(dt, 1)',                  // 行尾注释
    'self.assertLess(dt, slow * 0.8)' .replace('slow', 'dt'),  // 两侧都是计时量：同次对照的比值，不算
    'def other():',
    '    dt = 3',
    '    self.assertLess(dt, 4)',                       // 别的函数里的同名变量不是计时量
    'def timed():',
    '    took = time.monotonic() - t0',
    '    self.assertLess(took, 4)',                     // 29
    '    assert (took < 4)',                            // 30：外层带括号
  ].join('\n');
  assert.deepEqual(timingBoundLines(src, 'python'), [6, 7, 8, 9, 13, 14, 15, 29, 30]);
  assert.equal(isSerialPyTest("import x\nBEIMING_TEST_SERIAL = '原因'\n"), true);
  assert.equal(isSerialPyTest("# BEIMING_TEST_SERIAL = '只是注释'\n"), false);
});

test('timingBoundLines（Node）：assert / assert.ok 里对墙钟耗时的上界，认跨行与派生量，不误报下界、注释、字符串与同次对照的比值', () => {
  const src = [
    "import assert from 'node:assert/strict';",
    'const t0 = Date.now();',
    'const elapsed = Date.now() - t0;',
    'const out = { ms: performance.now() - t0, n: 3 };',
    'assert.ok(elapsed < 1500);',                                  // 5
    'assert.ok(Date.now() - t0 < 400 + 1500, "进程一退出就返回");', // 6
    'assert.ok(out.ms <= 200);',                                   // 7
    'assert.ok(elapsed >= 400 && elapsed < 2900, `${elapsed} ms`);',// 8：连写的上界
    'assert.ok(',                                                  // 9：跨行
    '  elapsed < 100,',
    "  '消息',",
    ');',
    'assert.ok(elapsed >= 400);',                                  // 下界
    'assert.ok(2 * elapsed > 0);',                                 // 下界
    'assert.ok(elapsed < serial * 0.8);'.replace('serial', 'out.ms'), // 两侧都是计时量：比值，不算
    '// assert.ok(elapsed < 1);',                                  // 注释
    "assert.ok('Date.now() < 3'.length < 20);",                    // 字符串里的不算
    'assert.ok(out.n < 4);',                                       // 同一对象里的非计时属性
    'assert.ok(items.filter((x) => x.size > 100).length < 3);',    // 箭头函数与括号里的 > 不算顶层比较
    'const deadline = Date.now() + 5000;',
    'assert.ok(Date.now() < deadline);',                           // 两侧都是计时量
    'const ns = process.hrtime.bigint() - start;',
    'assert(ns < 10n);',                                           // 23
    'assert.ok((elapsed < 100));',                                 // 24：外层带括号
    'assert.ok(elapsed >= 1 && (elapsed < 100), "m");',            // 25：子句带括号
    'assert.ok((elapsed > 1));',                                   // 带括号的下界不算
    'const elapsed = text.indexOf("x");',                          // 重新声明成别的东西
    'assert.ok((elapsed < 0 || elapsed < 9));',                    // 不再算计时量
    'const at = {};',
    "at['end'] = Date.now();",
    "const took = at['end'] - at['start'];",
    'assert.ok(took < 2500);',                                     // 32：按键存的时间算出来的量
  ].join('\n');
  assert.deepEqual(timingBoundLines(src, 'node'), [5, 6, 7, 8, 9, 23, 24, 25, 32]);
  assert.equal(isSerialNodeTest("import x from 'y';\nexport const BEIMING_TEST_SERIAL = '原因';\n"), true);
  assert.equal(isSerialNodeTest("// export const BEIMING_TEST_SERIAL = '只是注释';\n"), false);
  assert.equal(isSerialNodeTest("const BEIMING_TEST_SERIAL = '没有 export';\n"), false);
});

test('串行名单守卫：仓库里凡是对墙钟耗时做上界断言的 Python 与 Node 测试都在串行名单里', () => {
  const bad = unmarkedTimingTests(REPO);
  const mark = { python: "在这个文件的模块顶层加一行 BEIMING_TEST_SERIAL = '<为什么要独占处理器>'", node: "在这个文件顶层加一行 export const BEIMING_TEST_SERIAL = '<为什么要独占处理器>';" };
  assert.deepEqual(bad, [], bad.map(b => `${b.file} 第 ${b.lines.join('、')} 行对墙钟耗时做了上界断言，却没进串行名单：`
    + `${mark[b.kind]}，它会在所有并发测试跑完之后单独跑；更好的是改成与机器快慢无关的判法（同次运行里的对照比值、事件握手）；断言和门槛不要放宽`).join('\n'));
});

test('smallLiveTimeoutLines：#843 改前的写法（真子进程 + timeoutMs: 120、无标注、不在串行名单）必须被抓住并报出行号', () => {
  // 第 6 行照抄 PR #149 修 core/backends/ipc-jsonl.test.mjs 之前的写法：握手与被测的挂起请求共用同一个静态 timeoutMs
  const pre843 = [
    "import assert from 'node:assert/strict';",
    "import { spawn } from 'node:child_process';",
    "const VALID_DIGEST = `sha256:${'a'.repeat(64)}`;",
    "test('live subprocess handshake/open/render', async () => {",
    "  const backend = createIpcJsonlBackend({ id: 'ext.mock-ipc', command: process.execPath, args: [workerPath, 'ok'], timeoutMs: 3000 });",
    "  const hangBackend = createIpcJsonlBackend({ id: 'ext.mock-ipc', command: process.execPath, args: [workerPath, 'hang'], timeoutMs: 120 });",
    "  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { timeoutMs: 120 });",
    "  await assert.rejects(() => hangSession.renderFrame(0), (err) => err instanceof CoreError && err.code === 'TIMEOUT_RENDER');",
    '});',
  ].join('\n');
  assert.deepEqual(smallLiveTimeoutLines(pre843), [6, 7]);
});

test('smallLiveTimeoutLines：七个字段配真进程且是 1..999 毫秒的都拦；1000 及以上、0、非整数字面量、纯内存 mock、带标注、串行名单、注释与引号里的都不拦', () => {
  const live = opts => `spawn(process.execPath, ['-e', 'hang'], { ${opts} });`;
  const fields = 'timeoutMs|maxWallMs|leaseMs|heartbeatMs|probeTimeoutMs|lockTimeoutMs|stopDeadlineMs'.split('|');
  for (const value of [1, 999]) assert.deepEqual(smallLiveTimeoutLines(fields.map(k => live(`${k}: ${value}`)).join('\n')), fields.map((_, i) => i + 1), `${value} 毫秒`);
  for (const value of ['1000', '2000', '10000', '12_000', '2**31', '60 * 1000', '2 ** 31', '1 + 999', '100 >> 1', '1.5', '0', '1e2', 'SMALL', '-1']) {
    assert.deepEqual(smallLiveTimeoutLines(live(`timeoutMs: ${value}`)), [], `timeoutMs: ${value} 不是 1..999 的整数字面量`);
  }
  // 数值后面是分隔符、块注释或行注释：照样是 1..999 的整数字面量
  for (const tail of ['', ',', ' /* 说明 */', ' // 说明']) assert.deepEqual(smallLiveTimeoutLines(live(`timeoutMs: 500${tail}`)), [1], `timeoutMs: 500${tail}`);

  // 进程在跨行语句的别的行上给出，也算给真进程配了小阈值
  const multi = [
    'const r = await run(',                // 1
    '  process.execPath,',                 // 2
    "  ['-e', leader],",                   // 3
    '  { env: { a: 1 },',                  // 4
    '    timeoutMs: 250, stdout: 0 },',    // 5
    ');',
  ].join('\n');
  assert.deepEqual(smallLiveTimeoutLines(multi), [5]);

  // 选项对象里的多行回调收尾之后，剩下的属性仍和外层起进程的调用同属一条语句
  const nested = [
    'const backend = createIpcJsonlBackend({ command: process.execPath,',   // 1
    '  spawnFn: (...args) => {',                                            // 2
    '    return spawn(...args);',                                           // 3
    '  },',                                                                 // 4
    '  timeoutMs: 120,',                                                    // 5
    '});',                                                                  // 6
  ].join('\n');
  assert.deepEqual(smallLiveTimeoutLines(nested), [5]);
  const shell = [
    'const session = await createExternalPluginBackend({ binaryPath: process.execPath,',   // 1
    '  onExit: () => {',                                                                    // 2
    '    cleanup();',                                                                       // 3
    '  },',                                                                                 // 4
    '  timeoutMs: 300,',                                                                    // 5
    '}).open();',                                                                           // 6
  ].join('\n');
  assert.deepEqual(smallLiveTimeoutLines(shell), [5]);
  // 类体与分号之后单独成句的块是语句边界：块里各条语句各查各的，不因相邻而合并
  const scoped = [
    'class FakeBackend {',                                                              // 1
    '  start() { this.child = spawn(node, [], { timeoutMs: 1000 }); }',                 // 2
    '  async stop() { return pool.stop({ timeoutMs: 50 }); }',                          // 3
    '}',                                                                                // 4
    'const ready = spawnSync(node, []).status === 0;',                                  // 5
    '{',                                                                                // 6
    '  const p = spawn(node, [], { timeoutMs: 1000 });',                                // 7
    '  return pool.stop({ timeoutMs: 50 });',                                           // 8
    '}',                                                                                // 9
  ].join('\n');
  assert.deepEqual(smallLiveTimeoutLines(scoped), []);
  assert.deepEqual(smallLiveTimeoutLines(scoped.replace('timeoutMs: 1000', 'timeoutMs: 120')), [2]);
  // if / else if / else、try / finally、do 的体与块里套着的语句照常各归各的语句
  const branches = [
    'if (!ready) {',                                      // 1
    '  spawn(node, [], { timeoutMs: 1000 });',            // 2
    '} else if (slow) {',                                 // 3
    '  pool.stop({ timeoutMs: 50 });',                    // 4
    '} else {',                                           // 5
    '  try {',                                            // 6
    '    fork(node, { timeoutMs: 120 });',                // 7
    '  } finally {',                                      // 8
    '    pool.stop({ timeoutMs: 50 });',                  // 9
    '  }',                                                // 10
    '}',                                                  // 11
    'do { pool.stop({ timeoutMs: 50 }); } while (wait());',   // 12
  ].join('\n');
  assert.deepEqual(smallLiveTimeoutLines(branches), [7]);

  // 纯内存 mock：语句里没有真进程的痕迹就不拦，哪怕同一个文件里别处起了真进程
  const mock = [
    "import { spawnSync } from 'node:child_process';",
    "const nodeOk = spawnSync(process.execPath, ['--version']).status === 0;",
    "const fake = createIpcJsonlBackend({ command: 'mock-ipc-fake', timeoutMs: 120, spawnFn: () => fakeChild });",
    'const handle = openShotCache(dir, { lockTimeoutMs: 40 });',
    'assert.deepEqual(await pool.stop({ timeoutMs: 50 }), { timedOut: true });',
    '// spawn(process.execPath, [], { timeoutMs: 120 });',
    '/* fork(node, [], { timeoutMs: 120 }); */',
    "console.log('spawn(node, { timeoutMs: 120 })');",
    'assert.rejects(fn(), /timeoutMs: 120/);',
  ].join('\n');
  assert.deepEqual(smallLiveTimeoutLines(mock), []);

  // 正则字面量里的引号、除号、模板字面量都不串扰同一行后面的真进程
  const tricky = [
    "assert.ok(/['\"`]/.test(s)); spawn(process.execPath, [], { timeoutMs: 120 });",
    'const n = a / 2; fork(node, { timeoutMs: 120 });',
    'const s = `x${y}z`; const c = execFile(cmd, [], { timeoutMs: 120 });',
  ].join('\n');
  assert.deepEqual(smallLiveTimeoutLines(tricky), [1, 2, 3]);

  // if / while / for / with 的条件之后紧跟的正则字面量是正则不是除号；别的右括号之后的斜杠是除号
  const slashes = [
    "if (!ready) /['\"]/.test(s); spawn(process.execPath, [], { timeoutMs: 120 });",
    'while (ok) /["\']/.test(t) || fork(node, { timeoutMs: 120 });',
    'const half = width(n) / 2; execFile(cmd, [], { timeoutMs: 120 });',
  ].join('\n');
  assert.deepEqual(smallLiveTimeoutLines(slashes), [1, 2, 3]);
  // 引号里行尾的反斜杠把字符串接到下一行，字符串状态跟着走，续行那一行闭引号后面的代码照常是代码；反斜杠成对的不算续行
  const continued = [
    "const s = 'a\\",                                                                        // 1
    "b'; spawn(process.execPath, [], { timeoutMs: 120 });",                                   // 2
    'const t = "c\\',                                                                        // 3
    'd"; fork(node, { timeoutMs: 120 });',                                                   // 4
    'const u = "e\\\\f"; execFile(cmd, [], { timeoutMs: 120 });',                              // 5
  ].join('\n');
  assert.deepEqual(smallLiveTimeoutLines(continued), [2, 4, 5]);

  // 夹具源码写在模板字面量里：引号里的不算；标注写在引号里也不算标注
  const fixture = [
    'const leader = `const { spawn } = require(\'node:child_process\');',
    'spawn(process.execPath, [\'-e\', "setInterval(() => {}, 1000)"], { timeoutMs: 120 });',
    'setInterval(() => {}, 1000);`;',
    "const r = run(process.execPath, ['-e', '// wall-clock: expect-timeout'], { timeoutMs: 120 });",
    "const hung = run(process.execPath, [leader], { timeoutMs: 250 }); // wall-clock: expect-timeout",
  ].join('\n');
  assert.deepEqual(smallLiveTimeoutLines(fixture), [4]);

  // 标注两头接了标识符字符或连字符的不是标注；同一行前面的块注释标注不被后面的行注释盖掉
  for (const fake of ['firewall-clock: expect-timeout', 'wall-clock: expect-timeout-disabled', 'xwall-clock: expect-timeout']) {
    assert.deepEqual(smallLiveTimeoutLines(`spawn(process.execPath, [], { timeoutMs: 300 }); // ${fake}`), [1], fake);
  }
  for (const real of ['// wall-clock: expect-timeout：挂起夹具必超时', '/* wall-clock: expect-timeout */ // 另一句说明', '/* a */ /* wall-clock:expect-timeout */']) {
    assert.deepEqual(smallLiveTimeoutLines(`spawn(process.execPath, [], { timeoutMs: 300 }); ${real}`), [], real);
  }

  // 标注：写在所在语句的任意一行，或紧邻语句上方的注释里；文件进了串行名单
  const marked = [
    'spawn(process.execPath, [], { timeoutMs: 300 }); // wall-clock: expect-timeout',
    '// wall-clock: expect-timeout：挂起夹具永不应答，超时是唯一可能的结局\nspawn(process.execPath, [], { timeoutMs: 300 });',
    'const r = await run( // wall-clock: expect-timeout：写在语句头一行也算\n  process.execPath, [],\n  { timeoutMs: 250 },\n);',
    "export const BEIMING_TEST_SERIAL = '原因';\nspawn(process.execPath, [], { timeoutMs: 120 });",
  ];
  for (const src of marked) assert.deepEqual(smallLiveTimeoutLines(src), [], src.split('\n')[0]);

  // 标注只给紧挨着的语句：隔着空行的不算；同一行里分号之后紧跟的另一条语句也不继承
  assert.deepEqual(smallLiveTimeoutLines('// wall-clock: expect-timeout\n\nspawn(process.execPath, [], { timeoutMs: 300 });'), [3]);
  assert.deepEqual(smallLiveTimeoutLines([
    '/**',
    ' * wall-clock: expect-timeout：多行注释紧挨着语句也算',
    ' */',
    'spawn(process.execPath, [], { timeoutMs: 300 });',
  ].join('\n')), []);
  assert.deepEqual(smallLiveTimeoutLines('spawn(process.execPath, [], { timeoutMs: 300 }); spawn(process.execPath, [], { timeoutMs: 300 }); // wall-clock: expect-timeout'), [1]);
  assert.deepEqual(smallLiveTimeoutLines('const r = await pool.stop({ timeoutMs: 50 }); spawn(process.execPath, [], { timeoutMs: 300 }); // wall-clock: expect-timeout'), []);
  // 传给接收 spawnFn 的入口、值是就地写的假桩（里面不调用任何东西）：小阈值交给桩去用，同一句里的 process.execPath 不算真进程
  const stubbed = [
    'const r = await createIpcJsonlBackend({ command: process.execPath, args: [workerSrc], spawnFn: () => fakeChild, timeoutMs: 120 });',
    "const s = await createIpcJsonlClient({ backendId: 'ext.shell-cmd', command: process.execPath, spawnFn: function make() { return fakeChild; }, timeoutMs: 120 });",
    'const t = createIpcJsonlBackend({ command: process.execPath, spawnFn: (cmd, args, opts) => ({ ...fakeChild }), timeoutMs: 120 });',
    'const u = await run(process.execPath, [], { spawnFn, timeoutMs: 120 }); spawn(process.execPath, [], { timeoutMs: 120 });',
  ].join('\n');
  assert.deepEqual(smallLiveTimeoutLines(stubbed), [4]);
  // 仓里的消费写法：经 process.execPath 起真进程的封装与后端，配小阈值照样拦
  assert.deepEqual(smallLiveTimeoutLines([
    "const failed = await runSubprocess(process.execPath, args, { input: '{}', timeoutMs: 10 });",
    "const backend = createIpcJsonlBackend({ id: 'ext.mock-ipc', command: process.execPath, args: [workerPath, 'hang'], timeoutMs: 120 });",
    "const session = await createExternalPluginBackend({ binaryPath: process.execPath, args: [file, 'hang'], spawnImpl, timeoutMs: 300 }).open();",
  ].join('\n')), [1, 2, 3]);
  // Python 测试不扫：子进程超时按秒计
  assert.deepEqual(smallLiveTimeoutLines("subprocess.run(['x'], timeout=0.12)", 'python'), []);
});

test('smallLiveTimeoutLines：try / else / catch / finally / do 的体与类体是语句边界，块里直接起多行选项对象的真进程调用照拦', () => {
  // 块关键字后面行尾的 { 是块；块里那条语句自己的选项对象另起一行时不能被当成又一个块，否则小阈值那一行会从起进程的语句上断开
  const inBlock = (head, tail = '}') => [head, "  spawn(process.execPath, ['-e', 'hang'], {", '    timeoutMs: 120,', '  });', tail].join('\n');
  assert.deepEqual(smallLiveTimeoutLines(inBlock('try {', '} finally {}')), [3]);
  assert.deepEqual(smallLiveTimeoutLines(`if (ready) {}\n${inBlock('else {')}`), [4]);
  assert.deepEqual(smallLiveTimeoutLines(`try {}\n${inBlock('catch (e) {')}`), [4]);
  assert.deepEqual(smallLiveTimeoutLines(`try {}\n${inBlock('finally {')}`), [4]);
  assert.deepEqual(smallLiveTimeoutLines(inBlock('do {', '} while (wait());')), [3]);
  // 关键字与 { 各占一行：{ 仍跟着关键字
  assert.deepEqual(smallLiveTimeoutLines(inBlock('try\n{', '} finally {}')), [4]);
  assert.deepEqual(smallLiveTimeoutLines(`if (!ready) {}\n${inBlock('else\n{')}`), [5]);
  // 类体同理：类名与 { 各占一行时，方法体里多行选项对象的小阈值仍报在它自己那一行
  assert.deepEqual(smallLiveTimeoutLines([
    'class FakeBackend',                                   // 1
    '{',                                                   // 2
    '  start() {',                                         // 3
    '    this.child = spawn(node, [], {',                  // 4
    '      timeoutMs: 120,',                               // 5
    '    });',                                             // 6
    '  }',                                                 // 7
    '}',                                                   // 8
  ].join('\n')), [5]);
  // 不在任何块里的多行选项对象照常：报属性名那一行，够大的阈值不报
  assert.deepEqual(smallLiveTimeoutLines([
    'const p = spawn(node, [], {',      // 1
    '  timeoutMs: 120,',                // 2
    '});',                              // 3
    'const ok = spawn(node, [], {',    // 4
    '  timeoutMs: 1000,',               // 5
    '});',                              // 6
  ].join('\n')), [2]);
});

test('smallLiveTimeoutLines：spawnFn 只有是传给接收它的入口、写在选项对象自己的直接属性上、值是就地写的假桩时才豁免', () => {
  const live = 'createIpcJsonlBackend({ command: process.execPath, %s, timeoutMs: 120 });';
  // 嵌套子对象里的 spawnFn 不是这个选项对象的属性：哪怕写法是就地假桩也照拦
  for (const extra of ["env: { ...process.env, spawnFn: 'unused' }", 'meta: { spawnFn: 1 }', 'env: { spawnFn: () => fakeChild }']) {
    assert.deepEqual(smallLiveTimeoutLines(`runSubprocess(process.execPath, args, { timeoutMs: 120, ${extra} });`), [1], extra);
    assert.deepEqual(smallLiveTimeoutLines(live.replace('%s', extra)), [1], extra);
  }
  // 经别的名字转手的看不出是不是真进程：属性访问（tracker.spawnFn 包着真 spawn）、变量、同名简写、假桩里再转手或调用工厂，一律不算
  for (const stub of ['tracker.spawnFn', 'fakeSpawn', 'tracker.spawnFn.bind(null)', '(...args) => tracker.spawnFn(...args)', '() => createFakeIpcChild()']) {
    assert.deepEqual(smallLiveTimeoutLines(live.replace('%s', `spawnFn: ${stub}`)), [1], stub);
  }
  assert.deepEqual(smallLiveTimeoutLines(live.replace('%s', 'spawnFn')), [1], '同名简写');
  // 不接收 spawnFn 的调用（run 直接起真子进程）：传什么都不算
  for (const stub of ['fakeSpawn', '() => fakeChild', 'tracker.spawnFn']) assert.deepEqual(smallLiveTimeoutLines(`run(process.execPath, [workerSrc], { spawnFn: ${stub}, timeoutMs: 120 });`), [1], stub);
  // 接收 spawnFn 的入口配就地假桩才放行：箭头函数（含 async、单个参数名）、function 表达式，块体或对象字面量里不起进程
  for (const stub of ['() => fakeChild', 'async () => fakeChild', 'cmd => fakeChild', '(...args) => ({ ...fakeChild })', 'function make() { return fakeChild; }']) {
    assert.deepEqual(smallLiveTimeoutLines(live.replace('%s', `spawnFn: ${stub}`)), [], stub);
  }
  assert.deepEqual(smallLiveTimeoutLines("const c = await createIpcJsonlClient({ backendId: 'ext.shell-cmd', command: process.execPath, spawnFn: () => fakeChild, timeoutMs: 120 });"), []);
});

test('smallLiveTimeoutLines：转义键按字符串值判定，三元与数值表达式不是小阈值属性', () => {
  const live = key => `spawn(node, [], { '${key}': 120 });`;
  for (const key of [String.raw`timeout\x27Ms`, String.raw`\ntimeoutMs`, String.raw`time\\outMs`]) {
    assert.deepEqual(smallLiveTimeoutLines(live(key)), [], key);
  }
  for (const key of [String.raw`time\u006futMs`, String.raw`time\u{6f}utMs`, String.raw`time\x6futMs`]) {
    assert.deepEqual(smallLiveTimeoutLines(live(key)), [1], key);
  }
  for (const expression of ['opts.timeoutMs', 'timeoutMs', '\n  opts.timeoutMs', '\n  timeoutMs']) {
    assert.deepEqual(smallLiveTimeoutLines(`spawn(node, [opts ? ${expression} : 120]);`), [], expression);
    assert.deepEqual(smallLiveTimeoutLines(`spawn(node, [], { flag: opts ? ${expression} : 120 });`), [], expression);
  }
  assert.deepEqual(smallLiveTimeoutLines('spawn(node, [], {\n  timeoutMs\n  : 120 });'), [2]);
  assert.deepEqual(smallLiveTimeoutLines('spawn(node, [], { timeout: 120 });'), [1]);
  assert.deepEqual(smallLiveTimeoutLines('spawn(node, [opts ? opts.timeout : 120]);'), []);
  for (const suffix of [' in options', ' instanceof Number', ' .valueOf()', '\n    .valueOf()']) {
    assert.deepEqual(smallLiveTimeoutLines(`spawn(node, [], { timeoutMs: 120${suffix} });`), [], suffix);
  }
});

test('smallLiveTimeoutLines：可选链调用与同层后置展开照拦，方法定义和控制语句可作内存桩', () => {
  const check = (props, expected) => assert.deepEqual(smallLiveTimeoutLines(`createIpcJsonlClient({ command: process.execPath, ${props}, timeoutMs: 120 });`), expected, props);
  for (const body of [
    'return tracker.spawnFn?.(...args)', 'return tracker?.spawnFn?.(...args)',
    'return tracker.return(args)', 'if (ready()) return fakeChild',
    'return { on(event, fn) { tracker.spawnFn?.(event, fn); } }',
  ]) check(`spawnFn: (...args) => { ${body} }`, [1]);
  check('spawnFn: (...args) => { helper(args)\n{ return fakeChild; } }', [2]);
  for (const body of [
    'return { on(event, fn) {} }', 'return { on(event, fn)\n{} }', 'if (ready) return (fakeChild)',
    'for (const item of items) {} while (ready) break; return fakeChild',
    'try { switch (ready) {} } catch (error) {} return fakeChild',
  ]) check(`spawnFn: () => { ${body} }`, []);
  check('spawnFn: () => fakeChild, ...options', [1]);
  check('...options, spawnFn: () => fakeChild', []);
  check('spawnFn: () => fakeChild, meta: { ...options }, list: [1, ...args]', []);
  assert.deepEqual(smallLiveTimeoutLines("createIpcJsonlClient({ command: 'node', timeoutMs: 120, spawnFn: () => fakeChild, onExit: () => {\n  spawn(node, []); } });"), [1]);
});

test('smallLiveTimeoutLines：计算属性按静态键与覆盖顺序判定 spawnFn', () => {
  const check = (props, expected) => assert.deepEqual(smallLiveTimeoutLines(
    `createIpcJsonlClient({ command: process.execPath, ${props}, timeoutMs: 120 });`), expected, props);
  const fake = 'spawnFn: () => child';
  for (const prop of ['["label"]: 1', "[ 'timeout' ]: 1000", 'get ["label"]() {}']) check(`${fake}, ${prop}`, []);
  for (const prop of ['[name]: 1', '["spawn" + suffix]: 1', '["spawnFn"]: tracker.spawnFn', String.raw`["\spawnFn"]: real`,
    'get ["spawnFn"]() { return real; }', 'get [name]() { return real; }']) check(`${fake}, ${prop}`, [1]);
  check('[name]: real, ["spawnFn"]: () => child', []);
});

test('smallLiveTimeoutLines：通用 timeout 忽略子进程 JSON 数据及嵌套选项', () => {
  for (const source of [
    'spawn(node, [JSON.stringify({ timeout: 5 })]);',
    'execFile(process.execPath, [JSON.stringify({ timeout: 5 })], { env: { timeout: 5 } });',
    'exec(command({ timeout: 5 }), { timeout: 1000 });',
    'fork(script, [{ timeout: 5 }], { serialization: "json" });',
    'run(process.execPath, { input: { timeout: 5 } });',
  ]) assert.deepEqual(smallLiveTimeoutLines(source), [], source);
});

test('smallLiveTimeoutLines：通用 timeout 拦截原生进程调用的选项', () => {
  for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'fork', 'exec', 'execSync']) {
    for (const args of ['exec', 'execSync'].includes(name) ? ['cmd'] : ['cmd', 'cmd, argv']) {
      const source = `childProcess.${name}(${args}, {\n  "timeout": 5\n});`;
      assert.deepEqual(smallLiveTimeoutLines(source), [2], source);
    }
  }
  assert.deepEqual(smallLiveTimeoutLines('spawn(node, [JSON.stringify({ timeout: 5 })], {\n timeout: 5 });'), [2]);
});

test('smallLiveTimeoutLines：child_process 导入别名、require 解构重命名与静态方括号成员访问照拦', () => {
  // 命名导入别名（import { spawn as launch }）与 require 解构重命名（const { spawn: launch } = require(...)）还原成原生进程函数名
  assert.deepEqual(smallLiveTimeoutLines("import { spawn as launch } from 'node:child_process';\nlaunch(process.execPath, [], { timeout: 5 });"), [2]);
  assert.deepEqual(smallLiveTimeoutLines("import { execFileSync as runSync } from 'child_process';\nrunSync(process.execPath, ['-v'], { timeout: 5 });"), [2]);
  assert.deepEqual(smallLiveTimeoutLines("const { spawn: launch } = require('node:child_process');\nlaunch(process.execPath, [], { timeout: 5 });"), [2]);
  // 静态方括号成员访问：单引号 / 双引号 / 无插值模板字符串，及模块命名空间对象上的成员与解构重命名
  assert.deepEqual(smallLiveTimeoutLines("childProcess['spawn'](process.execPath, [], { timeout: 5 });"), [1]);
  assert.deepEqual(smallLiveTimeoutLines("cp['execFileSync'](process.execPath, ['-v'], { timeout: 5 });"), [1]);
  assert.deepEqual(smallLiveTimeoutLines('cp["spawnSync"](process.execPath, [], { timeout: 5 });'), [1]);
  assert.deepEqual(smallLiveTimeoutLines('cp[`execFile`](process.execPath, [], { timeout: 5 });'), [1]);
  assert.deepEqual(smallLiveTimeoutLines("const cp = require('node:child_process');\ncp['spawn'](process.execPath, [], { timeout: 5 });"), [2]);
  assert.deepEqual(smallLiveTimeoutLines("import * as cp from 'node:child_process';\nconst { spawn: launch } = cp;\nlaunch(process.execPath, [], { timeout: 5 });"), [3]);
  // 动态键、拼接不是静态成员；既有嵌套 JSON / 非进程配置反例仍不误报
  assert.deepEqual(smallLiveTimeoutLines('cp[name](process.execPath, [], { timeout: 5 });'), []);
  assert.deepEqual(smallLiveTimeoutLines('cp["spawn" + suffix](process.execPath, [], { timeout: 5 });'), []);
  assert.deepEqual(smallLiveTimeoutLines('cp[`exec${x}`](process.execPath, [], { timeout: 5 });'), []);
  assert.deepEqual(smallLiveTimeoutLines('spawn(node, [JSON.stringify({ timeout: 5 })]);'), []);
  assert.deepEqual(smallLiveTimeoutLines('run(process.execPath, { input: { timeout: 5 } });'), []);
});

test('smallLiveTimeoutLines：换行切开词，条件关键字与同名成员分别识别正则和除法', () => {
  const after = 'spawn(node, [], { timeoutMs: 120 });';
  for (const prefix of ['config.enabled\nif (ready)', 'config.enabled\nwhile (ready)', 'config\nif (ready)']) {
    assert.deepEqual(smallLiveTimeoutLines(`${prefix} /['"]/.test(s); ${after}`), [2], prefix);
  }
  assert.deepEqual(smallLiveTimeoutLines(`config.\nif(ready) / 2; ${after}`), [2]);
});

test('smallLiveTimeoutLines：数组载荷与静态成员键', async t => {
  for (const [source, expected] of [
    ["spawn(process.execPath, ['('], { timeout: 5 });", [1]],
    [`spawn(node, ['-e', 'console.log("{")'], { timeout: 5 });`, [1]],
    ["spawn(node, ['{ timeoutMs: 5 }']);", []],
    ['spawn(node, [`{ timeoutMs: 5 }`]);', []],
    ["cp['spawn' ](process.execPath, [], { timeout: 5 });", [1]],
    ['cp[`spawn` ](node, [], { timeout: 5 });', [1]],
    ["cp[ 'spawn' /* c */ ](node, [], { timeout: 5 });", [1]],
    [String.raw`cp?.['\u0073pawn']?.(node, [], { timeout: 5 });`, [1]],
    ['cp[`\\x73pawn` /* c */ ]?.(node, [], { timeout: 5 });', [1]],
    ['cp["spawn" /*\n member */ ]?.(cmd, [], { timeout: 5 });', [2]],
    ['cp[`${spawn}`](node, [], { timeout: 5 });', []],
    ['cp[dynamic](node, [], { timeout: 5 });', []],
    [String.raw`createIpcJsonlClient({ command: process.execPath, ["\u0073pawnFn"]: () => child, timeoutMs: 5 });`, []],
    ['createIpcJsonlClient({ command: process.execPath, spawnFn: () => child, async *["spawnFn"]() {}, timeoutMs: 5 });', [1]],
  ]) await t.test(`${source} → ${JSON.stringify(expected)}`, () => assert.deepEqual(smallLiveTimeoutLines(source), expected));
});

test('smallLiveTimeoutLines：从真实模块绑定识别别名', async t => {
  const named = "import { spawn as launch } from 'node:child_process'";
  const call = "launch('node', [], { timeout: 5 });";
  for (const [declarations, expected] of [
    [named, [2]],
    [`${named};\n// import { exec as launch } from 'node:child_process';`, [3]],
    [`${named};\n/* const { exec: launch } = require('node:child_process'); */`, [3]],
    [`${named};\nconst sample = "import { exec as launch } from 'child_process'";`, [3]],
    [`const sample = \`const { spawn: launch } = require('child_process');\`;`, []],
    [`import * as foo from './other.mjs'\n${named}`, [3]],
    [`${named};\n// import { exec as launch } from 'node:child_process';\nlaunch(process.execPath, [], { timeout: 5 });`, [3, 4]],
    [`${named};\n/* const { exec: launch } = require('node:child_process'); */\nlaunch(process.execPath, [], { timeout: 5 });`, [3, 4]],
    [`import * as foo from './other.mjs'\nimport {\n  type ChildProcess, spawn as launch,\n  execFileSync as runSync\n} from "child_process"\nrunSync(cmd, { timeout: 5 })`, [6, 7]],
    ["import cp from 'node:child_process';\nconst { spawn: launch } = cp;", [3]],
    ["import cp, { execFileSync as runSync } from 'node:child_process';\nconst { spawn: launch } = cp;\nrunSync(cmd, { timeout: 5 });", [3, 4]],
    ["const { spawn: launch } = require( 'node:child_process' );", [2]],
    ['const cp = require( "child_process" );\nconst { spawn: launch } = cp;', [3]],
    ["import * as cp from 'child_process'\nconst { spawn: launch } = cp", [3]],
    ["import { spawn as launch } from './other.mjs'", []],
    ["import type { spawn as launch } from 'child_process'", []],
  ]) await t.test(`${declarations.replaceAll('\n', ' ')} → ${JSON.stringify(expected)}`, () => {
    assert.deepEqual(smallLiveTimeoutLines(`${declarations}\n${call}`), expected);
  });
});

test('smallLiveTimeoutLines：标注的标识符边界、块注释空行、同行双标注与回调收尾', () => {
  const live = 'spawn(node, [], { timeoutMs: 120 })', mark = 'wall-clock: expect-timeout';
  for (const edge of ['$', '汉', '\u0301', '\u200c']) {
    assert.deepEqual(smallLiveTimeoutLines(`${live}; // ${edge}${mark}`), [1], edge);
    assert.deepEqual(smallLiveTimeoutLines(`${live}; // ${mark}${edge}`), [1], edge);
  }
  assert.deepEqual(smallLiveTimeoutLines(`/* ${mark}\n\n */\n${live};`), []);
  assert.deepEqual(smallLiveTimeoutLines(`/* ${mark}\n\n */\n\n${live};`), [5]);
  assert.deepEqual(smallLiveTimeoutLines(`/* ${mark} */ ${live}; ${live}; // ${mark}`), []);
  assert.deepEqual(smallLiveTimeoutLines(`/* ${mark} */ ${live}; ${live}; ${live}; // ${mark}`), [1]);
  assert.deepEqual(smallLiveTimeoutLines(`// ${mark}\nwithCallback(() => {\n  ${live}; });`), [3]);
  assert.deepEqual(smallLiveTimeoutLines(`spawn(node, [], { timeoutMs: 120, onExit: () => {\n  /* ${mark} */ ${live}; } });`), [1]);
  assert.deepEqual(smallLiveTimeoutLines('spawn(node, [], { onExit: () => {\n  pool.stop({ timeoutMs: 120 }); } });'), []);
});

test('小阈值活进程超时守卫：经 tracker.spawnFn 起真子进程的写法（照抄 ipc-jsonl 后端 stdin-reap 用例）换成小阈值必须被抓住，属性访问不是假桩', () => {
  // tracker.spawnFn 包着真的 child_process.spawn，只是阈值够大才不需要交代；夹具照抄仓里的写法，不跨域读那个测试文件
  const stdinReap = timeoutMs => [
    'const tracker = { spawnFn: (command, args, options) => spawn(command, args, options) };',                                        // 1
    'test(\'stdin-reap\', async () => {',                                                                                             // 2
    `  const backend = createIpcJsonlBackend({ id: 'ext.stdin-reap', command: process.execPath, args: [script], timeoutMs: ${timeoutMs}, spawnFn: tracker.spawnFn });`,   // 3
    '});',                                                                                                                             // 4
  ].join('\n');
  assert.deepEqual(smallLiveTimeoutLines(stdinReap('10_000')), [], '阈值够大，不需要交代');
  assert.deepEqual(smallLiveTimeoutLines(stdinReap('120')), [3]);
});

test('smallLiveTimeoutLines：多行 spawnFn 的完整函数体里有调用，或选项对象没有闭合，都不能豁免', () => {
  const options = 'createIpcJsonlBackend({ command: process.execPath, timeoutMs: 120, spawnFn: ';
  for (const stub of [
    '(...args) => {\n  return tracker.spawnFn(...args);\n}',
    'function (...args) {\n  return tracker.spawnFn(...args);\n}',
    '() => {\n  const child = {\n    stream: helper(),\n  };\n  return child;\n}',
    '() => {\n  const child = { on() { helper(); } };\n  return child;\n}',
  ]) {
    assert.deepEqual(smallLiveTimeoutLines(`${options}${stub} });`), [1], stub);
    assert.deepEqual(smallLiveTimeoutLines(`cleanup(); /* wall-clock: expect-timeout */ cleanup(); ${options}${stub} });`), [1], stub);
  }
  assert.deepEqual(smallLiveTimeoutLines(`${options}() => {\n  return child;\n}`), [1]);
});

test('smallLiveTimeoutLines：多行纯内存 spawnFn 只豁免自己的选项对象', () => {
  const options = 'createIpcJsonlBackend({ command: process.execPath, spawnFn: ';
  for (const stub of ['() => {\n  const c = { on() {} };\n  return c;\n}', '() => ({\n  stdin: null,\n})']) {
    const local = `${options}${stub}, timeoutMs: 120 });`;
    assert.deepEqual(smallLiveTimeoutLines(local), [], stub);
    const delegated = `${options}() => {\n  return helper();\n}, timeoutMs: 120 });`;
    assert.deepEqual(smallLiveTimeoutLines(`${local} ${delegated}`), [local.split('\n').length + 2], stub);
  }
});

test('smallLiveTimeoutLines：标注只附着它那一条语句，同一行里分号隔开的其余语句各查各的', () => {
  const live = 'spawn(process.execPath, [], { timeoutMs: 120 })', MARK = 'wall-clock: expect-timeout';
  // 标注在紧邻上方的注释行里：附着同行第一条语句，分号之后的各查各的
  assert.deepEqual(smallLiveTimeoutLines(`// ${MARK}\n${live}; cleanup();`), []);
  assert.deepEqual(smallLiveTimeoutLines(`// ${MARK}\nconst a = spawn(process.execPath, [], { timeoutMs: 5000 }); const b = ${live};`), [2]);
  // 多行带标注的语句收尾那一行后面紧跟的未标注调用照拦（报在属性名那一行）
  assert.deepEqual(smallLiveTimeoutLines(`// ${MARK}\nspawn(process.execPath, [], {\n  timeoutMs: 120,\n}); ${live};`), [4]);
  assert.deepEqual(smallLiveTimeoutLines(`// ${MARK}\nspawn(process.execPath, [], {\n  timeoutMs: 120,\n}); spawn(process.execPath, [], {\n  timeoutMs: 120,\n});`), [5]);
  // 同一行的块注释：附着它后面那一条语句，前面的各查各的
  assert.deepEqual(smallLiveTimeoutLines(`/* ${MARK} */ ${live}; cleanup();`), []);
  assert.deepEqual(smallLiveTimeoutLines(`cleanup(); /* ${MARK} */ ${live}; more();`), []);
  assert.deepEqual(smallLiveTimeoutLines(`${live}; /* ${MARK} */ cleanup(); more();`), [1]);
  assert.deepEqual(smallLiveTimeoutLines(`cleanup(); /* ${MARK} */ ${live}; ${live};`), [1]);
  // 行尾行注释：附着它前面最后一条非空语句（后面只多一个孤立分号的也算），再往前的各查各的
  assert.deepEqual(smallLiveTimeoutLines(`${live}; cleanup(); // ${MARK}`), [1]);
  assert.deepEqual(smallLiveTimeoutLines(`cleanup(); ${live}; // ${MARK}`), []);
  assert.deepEqual(smallLiveTimeoutLines(`${live}; ${live}; // ${MARK}`), [1]);
  assert.deepEqual(smallLiveTimeoutLines(`cleanup(); ${live}; ; // ${MARK}`), []);
  // 多行语句的标注写在收尾行行尾：只管这条语句，不管它前面同行的另一条
  assert.deepEqual(smallLiveTimeoutLines(`spawn(process.execPath, [], {\n  timeoutMs: 120,\n}); cleanup(); // ${MARK}`), [2]);
});

test('smallLiveTimeoutLines：分号前的块标注属于前一条语句', () => {
  const live = 'spawn(node, [], { timeoutMs: 5 })';
  const note = '/* wall-clock: expect-timeout */';
  assert.deepEqual(smallLiveTimeoutLines(`${live} ${note}; cleanup();`), []);
  assert.deepEqual(smallLiveTimeoutLines(`cleanup() ${note}; ${live};`), [1]);
  assert.deepEqual(smallLiveTimeoutLines(`${live} ${note}; spawn(node, [], {\n timeoutMs: 5 });`), [2]);
});

test('smallLiveTimeoutLines：独占一行的标注只在未结束语句内跨空行', () => {
  const note = '// wall-clock: expect-timeout';
  const live = 'spawn(node, [], { timeoutMs: 5 });';
  assert.deepEqual(smallLiveTimeoutLines(`spawn(node, [], {\n ${note}\n\n timeoutMs: 5 });\n${live}`), [5]);
  assert.deepEqual(smallLiveTimeoutLines(`spawn(\n ${note}\n\n node, [], { timeoutMs: 5 });`), []);
  assert.deepEqual(smallLiveTimeoutLines(`if (ready) {\n ${note}\n\n ${live}\n}`), [4]);
  assert.deepEqual(smallLiveTimeoutLines(`${note}\n\n${live}`), [3]);
});

test('小阈值活进程超时守卫：仓库里凡给真子进程配 1..999 毫秒小阈值超时的 Node 测试都交代了用途（行内标注或串行名单）', () => {
  const bad = smallLiveTimeoutTests(REPO);
  assert.deepEqual(bad, [], bad.map(b => `${b.file} 第 ${b.lines.join('、')} 行给真子进程配了 999 毫秒及以下的小阈值超时，却没交代用途：`
    + '超时是这个用例唯一可能的结局、子进程冷启动再慢也不会判成别的结果的，在这一行末尾加 // wall-clock: expect-timeout（可附一句说明）；'
    + '否则改成与机器快慢无关的判法（经 spawnFn 注入进程内假子进程、就绪握手之后再计时，见 PR #149），'
    + `或在这个文件顶层加一行 export const BEIMING_TEST_SERIAL = '<为什么要独占处理器>';`).join('\n'));
});

test('小阈值活进程超时守卫（磁盘发现入口 smallLiveTimeoutTests）：属性名与数值分行、带引号的键照样算，报属性名所在的行；带标注放行，字符串值不误报', t => {
  // 夹具是落盘的测试文件，走和全仓守卫一样的发现入口；行号从各文件第 1 行数起，属性写法都从第 4 行开始
  const file = (title, ...props) => [
    "import { spawn } from 'node:child_process';",                                                   // 1
    `test('${title}', async () => {`,                                                                 // 2
    "  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {",              // 3
    ...props,                                                                                         // 4 起是属性的写法
    '  });',
    '  child.kill();',
    '});',
  ].join('\n');
  const { root, cleanup } = makeRepo({
    'tests/alpha/colon-newline.test.mjs': file('冒号后换行', '    timeoutMs:', '      120,'),
    'tests/alpha/colon-next-line.test.mjs': file('冒号在下一行', '    timeoutMs', '    : 120,'),
    'tests/alpha/double-quote-key.test.mjs': file('双引号键', '    "maxWallMs":', '      250,'),
    'tests/alpha/single-quote-key.test.mjs': file('单引号键', "    'timeoutMs': 120,"),
    // 同样三种写法带了标注：数值所在行、属性名所在行、紧邻属性名上一行的注释
    'tests/alpha/marked.test.mjs': [
      "import { spawn } from 'node:child_process';",
      "test('带标注', async () => {",
      '  const a = spawn(process.execPath, [], {',
      '    timeoutMs:',
      '      120, // wall-clock: expect-timeout：子进程常驻，必超时',
      '  });',
      "  const b = spawn(process.execPath, [], { 'timeoutMs': 120 }); // wall-clock: expect-timeout：同上",
      '  const c = spawn(process.execPath, [], {',
      '    // wall-clock: expect-timeout：同上',
      '    "leaseMs":',
      '      300,',
      '  });',
      '  for (const p of [a, b, c]) p.kill();',
      '});',
    ].join('\n'),
    // 字符串值不是属性键：const msg = 'timeoutMs: 120'、起进程的语句里 msg: 'timeoutMs: 120'、引号键配字符串数值的、三元表达式里的字符串
    'tests/alpha/string-value.test.mjs': [
      "import { spawn } from 'node:child_process';",
      "test('字符串值不是属性键', async () => {",
      "  const slow = process.env.SLOW === '1';",
      "  const msg = 'timeoutMs: 120';",
      "  const a = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { env: { msg: 'timeoutMs: 120' } });",
      "  const b = spawn(process.execPath, [], { 'timeoutMs': '120' });",
      "  const c = spawn(process.execPath, [slow ? 'timeoutMs' : 120], { timeoutMs: 3000 });",
      '  for (const p of [a, b, c]) p.kill();',
      '});',
    ].join('\n'),
  });
  t.after(cleanup);
  assert.deepEqual(smallLiveTimeoutTests(root), [
    { file: 'tests/alpha/colon-newline.test.mjs', kind: 'node', lines: [4] },
    { file: 'tests/alpha/colon-next-line.test.mjs', kind: 'node', lines: [4] },
    { file: 'tests/alpha/double-quote-key.test.mjs', kind: 'node', lines: [4] },
    { file: 'tests/alpha/single-quote-key.test.mjs', kind: 'node', lines: [4] },
  ]);
});

test('串行阶段（Node 与全局）：带标记的 Node 测试文件不进并发，等两条流水线的并发部分全部结束后用 --test-concurrency=1 依次跑；结果照常计入所在的域', { skip: !python() && '没有 Python' }, async t => {
  const node = (name, { serial = false, fail = false } = {}) => [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    ...(serial ? ["export const BEIMING_TEST_SERIAL = '测试用';"] : []),
    `test('${name}', async () => {`,
    '  const start = Date.now();',
    '  await new Promise(r => setTimeout(r, 300));',
    `  fs.writeFileSync(path.join(process.env.BM_LOG_DIR, '${name}'), \`\${process.pid} \${start} \${Date.now()}\`);`,
    ...(fail ? ['  assert.equal(1, 2);'] : []),
    '});',
  ].join('\n') + '\n';
  const py = name => ['import os, time, unittest', 'class T(unittest.TestCase):', `    def test_${name}(self):`,
    '        t0 = time.time()', '        time.sleep(0.3)',
    `        open(os.path.join(os.environ["BM_LOG_DIR"], "${name}"), "w").write("%d %d %d" % (os.getpid(), t0 * 1000, time.time() * 1000))`].join('\n') + '\n';
  const files = {
    'tests/na/a.test.mjs': node('na'), 'tests/na/b.test.mjs': node('nb'),
    'tests/na/s1.test.mjs': node('ns1', { serial: true }), 'tests/na/s2.test.mjs': node('ns2', { serial: true }),
    'tests/nb/c.test.mjs': node('nc'), 'tests/pz/test_p.py': py('p'), 'tests/pz/test_q.py': py('q'),
  };
  const read = (dir, n) => { const [pid, start, end] = fs.readFileSync(path.join(dir, n), 'utf8').split(' ').map(Number); return { pid, start, end }; };
  const { root, cleanup } = makeRepo(files);
  t.after(cleanup);
  const logDir = path.join(root, 'log');
  fs.mkdirSync(logDir);
  const r = await runNode(RUN_TESTS, ['--root', root, '--parallel', '--json'], { env: { BM_LOG_DIR: logDir } });
  assert.equal(r.code, 0, r.stderr);
  const na = r.json.suites.find(s => s.domain === 'na');
  assert.deepEqual(na.counts, { tests: 4, pass: 4, fail: 0, skipped: 0, todo: 0 }, '串行阶段的结果计入所在的域');
  const [s1, s2] = ['ns1', 'ns2'].map(n => read(logDir, n));
  const concurrentEnd = Math.max(...['na', 'nb', 'nc', 'p', 'q'].map(n => read(logDir, n).end));
  assert.ok(Math.min(s1.start, s2.start) >= concurrentEnd, '串行阶段要等 Node 与 Python 两条流水线的并发部分全部结束才开始');
  assert.ok(s1.end <= s2.start || s2.end <= s1.start, '串行阶段的文件一个跑完再跑下一个');

  // 串行阶段里的失败：整组 exit 1，失败的测试名进结果，计数与并发部分相加
  const bad = makeRepo({ ...files, 'tests/na/s2.test.mjs': node('ns2', { serial: true, fail: true }) });
  t.after(bad.cleanup);
  const badLog = path.join(bad.root, 'log');
  fs.mkdirSync(badLog);
  const rb = await runNode(RUN_TESTS, ['--root', bad.root, '--parallel', '--json'], { env: { BM_LOG_DIR: badLog } });
  assert.equal(rb.code, 1, rb.stderr);
  const nab = rb.json.suites.find(s => s.domain === 'na');
  assert.equal(nab.status, 'fail');
  assert.deepEqual(nab.counts, { tests: 4, pass: 3, fail: 1, skipped: 0, todo: 0 });
  assert.ok(nab.failures.some(f => f.name === 'ns2'), JSON.stringify(nab.failures));

  // 整个域都在串行名单里：只在串行阶段跑一次
  const only = makeRepo({ 'tests/solo/s.test.mjs': node('solo', { serial: true }) });
  t.after(only.cleanup);
  const onlyLog = path.join(only.root, 'log');
  fs.mkdirSync(onlyLog);
  const ro = await runNode(RUN_TESTS, ['--root', only.root, '--json'], { env: { BM_LOG_DIR: onlyLog } });
  assert.equal(ro.code, 0, ro.stderr);
  assert.deepEqual(ro.json.suites[0].counts, { tests: 1, pass: 1, fail: 0, skipped: 0, todo: 0 });
});

test('run：超时后首领先退出、孙进程仍握着输出管道且不理 SIGTERM 时，按亲手起的进程组清掉，不等孙进程自己退出', { skip: WIN && 'Windows 没有进程组', timeout: 60000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-run-group-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pidFile = path.join(dir, 'grandchild.pid');
  // 孙进程继承标准输出、不理 SIGTERM、一直不退出；首领收到 SIGTERM 就退出
  const leader = `const { spawn } = require('node:child_process');
const g = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(process.env.BM_PIDFILE, String(process.pid)); setInterval(() => {}, 1000)"], { stdio: ['ignore', 'inherit', 'inherit'] });
setInterval(() => {}, 1000);`;
  const ready = run(process.execPath, ['-e', leader], { env: { ...process.env, BM_PIDFILE: pidFile }, timeoutMs: 1500, stdout: 'capture', stderr: 'capture' });
  // 修之前这里要等孙进程自己退出（永远不会），由测试的 timeout 判失败
  const r = await ready;
  assert.equal(r.timedOut, true);
  const pid = +fs.readFileSync(pidFile, 'utf8');
  assert.ok(await waitFor(() => !alive(pid), 10000), `孙进程 ${pid} 还在`);
});

test('run：超时后握着输出管道的孙进程另建了进程组时，宽限一过总控关掉自己这一头的管道、按超时结算，不等它放手', { skip: WIN && 'Windows 没有进程组', timeout: 60000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-run-detached-'));
  const leaderPidFile = path.join(dir, 'leader.pid');
  const pidFile = path.join(dir, 'grandchild.pid');
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const waitReal = (pred, ms = 15_000) => new Promise((resolve) => {
    if (pred()) { resolve(true); return; }
    const deadline = Date.now() + ms;
    const poll = () => {
      if (pred()) { resolve(true); return; }
      if (Date.now() >= deadline) { resolve(false); return; }
      realSetTimeout(poll, 15);
    };
    realSetTimeout(poll, 15);
  });
  const withRealWatchdog = (promise, ms, message) => {
    let timer = null;
    const wd = new Promise((_res, rej) => { timer = realSetTimeout(() => rej(new Error(message)), ms); });
    return Promise.race([promise, wd]).finally(() => realClearTimeout(timer));
  };
  // 孙进程 detached（自己的进程组，总控按组清不到它）、继承标准输出、不理 SIGTERM、一直不退出；它是本测试起的，收尾按记下的进程号清
  t.after(() => {
    t.mock.timers.reset();
    for (const f of [pidFile, leaderPidFile]) {
      try { process.kill(+fs.readFileSync(f, 'utf8').trim(), 'SIGKILL'); } catch { /* 已不在 */ }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  // 用假时钟控制 run() 的超时与宽限计时器：确保首领与 detached 孙进程完全就绪并原子写出 pidFile 后，再确定性触发 timeoutMs 与宽限截止
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const grandchildSrc = `process.on('SIGTERM', () => {}); const fs = require('node:fs'); const tmp = process.env.BM_PIDFILE + '.tmp'; fs.writeFileSync(tmp, String(process.pid)); fs.renameSync(tmp, process.env.BM_PIDFILE); setInterval(() => {}, 1000);`;
  const leader = `const { spawn } = require('node:child_process');
const fs = require('node:fs');
const ltmp = process.env.BM_LEADER_PIDFILE + '.tmp';
fs.writeFileSync(ltmp, String(process.pid));
fs.renameSync(ltmp, process.env.BM_LEADER_PIDFILE);
spawn(process.execPath, ['-e', ${JSON.stringify(grandchildSrc)}], { stdio: ['ignore', 'inherit', 'inherit'], detached: true }).unref();
setInterval(() => {}, 1000);`;
  // 修之前这里要等孙进程自己放开管道（永远不会），由看门狗判失败
  let settled = false;
  const runPromise = run(process.execPath, ['-e', leader], {
    env: { ...process.env, BM_LEADER_PIDFILE: leaderPidFile, BM_PIDFILE: pidFile },
    timeoutMs: 250, stdout: 'capture', stderr: 'capture', // wall-clock: expect-timeout：超时计时器走假时钟，确定性推进（见下），不与冷启动赛跑
  }).then((res) => { settled = true; return res; });

  // 1) 等待首领与 detached 孙进程全部完成冷启动并写出 pidFile，绝不与 250ms 赛跑
  assert.equal(await waitReal(() => fs.existsSync(leaderPidFile) && fs.existsSync(pidFile), 15_000), true, '首领与孙进程应在就绪等待内写出 pidFile');
  const leaderPid = Number(fs.readFileSync(leaderPidFile, 'utf8').trim());
  const grandchildPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
  assert.ok(Number.isSafeInteger(leaderPid) && leaderPid > 0, `首领 pid 非法：${leaderPid}`);
  assert.ok(Number.isSafeInteger(grandchildPid) && grandchildPid > 0, `孙进程 pid 非法：${grandchildPid}`);
  assert.equal(alive(leaderPid), true, '触发超时前首领进程应存活');
  assert.equal(alive(grandchildPid), true, '触发超时前孙进程应真实存活');
  assert.equal(settled, false, '未到 timeoutMs 前 run() 不得提前结束');

  // 2) 确定性推进 timeoutMs=250：首领收到 SIGTERM 退出，但组外孙进程仍握着管道，宽限期结束前 run() 仍保持挂起
  t.mock.timers.tick(250);
  assert.equal(await waitReal(() => !alive(leaderPid), 10_000), true, `超时后首领进程 ${leaderPid} 应退出`);
  assert.equal(alive(grandchildPid), true, '组外孙进程在首领退出后仍存活并握着管道');
  await new Promise((r) => setImmediate(r));
  assert.equal(settled, false, '宽限期未到且组外孙进程握着管道时，run() 尚未结算');

  // 3) 确定性推进 3000ms 宽限期：总控触发 forceClose() 关掉本端管道并按超时+残留结算
  t.mock.timers.tick(3000);
  const r = await withRealWatchdog(runPromise, 10_000, '宽限期结束后 run() 未按超时结算（forceClose 可能失效）');
  assert.equal(r.timedOut, true);
  assert.equal(r.leaked, true, '组外还握着管道的进程要记为残留');
  assert.equal(alive(grandchildPid), true, '组外的孙进程不该被总控按名字或进程号以外的方式清掉');
});

test('run：正常退出但进程组里仍留有忽略 SIGTERM 的孙进程时，记 leaked=true 并在返回前确定性清零整组（item:2564）', { skip: WIN && 'Windows 没有进程组', timeout: 30000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-run-normal-leak-'));
  const pidFile = path.join(dir, 'grandchild.pid');
  t.after(() => {
    try { process.kill(+fs.readFileSync(pidFile, 'utf8').trim(), 'SIGKILL'); } catch { /* 已不在 */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  // 孙进程留在同一进程组内、忽略 SIGTERM 且 stdio 全部 ignore（不握管道），首领写出孙进程 pid 后正常退出（code 0）
  const grandchildSrc = `process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);`;
  const leader = `const { spawn } = require('node:child_process');
const fs = require('node:fs');
const g = spawn(process.execPath, ['-e', ${JSON.stringify(grandchildSrc)}], { stdio: 'ignore' });
g.unref();
const tmp = process.env.BM_PIDFILE + '.tmp';
fs.writeFileSync(tmp, String(g.pid));
fs.renameSync(tmp, process.env.BM_PIDFILE);
process.exit(0);`;
  const r = await run(process.execPath, ['-e', leader], {
    env: { ...process.env, BM_PIDFILE: pidFile },
    timeoutMs: 15_000, stdout: 'capture', stderr: 'capture',
  });
  assert.equal(r.code, 0);
  assert.equal(r.timedOut, false);
  assert.equal(r.leaked, true, '首领正常退出后同组仍有残留进程必须记 leaked=true');
  assert.equal(r.drainFailed, false, '强杀并确认清零后 drainFailed 必须为 false');
  assert.deepEqual(r.remainingPids, []);
  const grandchildPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
  assert.ok(Number.isSafeInteger(grandchildPid) && grandchildPid > 0, `孙进程 pid 非法：${grandchildPid}`);
  assert.equal(alive(grandchildPid), false, `run() 返回时同组残留孙进程 ${grandchildPid} 必须已被确定性清零`);
});

test('drainGroup：区分真实存活、未回收僵尸与空列表 fail-open，持续对 -pgid 与存活 PID 发 SIGKILL，超时绝不虚假宣称零残留（item:2564）', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-drain-group-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const writeProc = (root, entries) => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.mkdirSync(root, { recursive: true });
    for (const e of entries) {
      const pdir = path.join(root, String(e.pid));
      fs.mkdirSync(pdir, { recursive: true });
      fs.writeFileSync(path.join(pdir, 'stat'), `${e.pid} (${e.comm}) ${e.state} ${e.ppid} ${e.pgid} 0 0 0 0\n`);
      fs.writeFileSync(path.join(pdir, 'cmdline'), e.cmd);
    }
  };
  const esrch = () => Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
  const pgid = 42000;

  // 1) 组里仅剩僵尸进程（Z）且在有界窗口内被内核/subreaper 回收：不首轮早退、不发多余 SIGKILL，等 groupAlive 变 false 后再返回 drained=true
  const procZombieReaped = path.join(dir, 'proc-zombie-reaped');
  writeProc(procZombieReaped, [{ pid: 42001, ppid: 1, pgid, state: 'Z', comm: 'node', cmd: '' }]);
  const zSignals = [];
  let zPolls = 0;
  const zRes = await drainGroup(pgid, {
    platform: 'linux', procRoot: procZombieReaped, maxMs: 500, intervalMs: 10,
    kill: (target, sig) => {
      zSignals.push([target, sig]);
      if (sig === 0 && ++zPolls >= 3) throw esrch();
    },
  });
  assert.deepEqual(zRes, { drained: true, hadLive: false, zombieOnly: false, remaining: [] });
  assert.equal(zPolls, 3, '仅剩僵尸时必须等待内核回收至 groupAlive=false，不得首轮早退');
  assert.equal(zSignals.some(([, sig]) => sig === 'SIGKILL'), false, '仅剩僵尸时不发多余 SIGKILL');

  // 1b) 期限届满时僵尸仍未回收（groupAlive 仍为 true）：不得虚假宣称零残留，准确标出 zombieOnly=true 与未回收 PID
  const procZombieStuck = path.join(dir, 'proc-zombie-stuck');
  writeProc(procZombieStuck, [{ pid: 42011, ppid: 1, pgid, state: 'Z', comm: 'node', cmd: '' }]);
  const zStuckRes = await drainGroup(pgid, {
    platform: 'linux', procRoot: procZombieStuck, maxMs: 30, intervalMs: 10,
    kill: () => {},
  });
  assert.equal(zStuckRes.drained, false, '期限届满仍存在未回收僵尸时不得宣称零残留');
  assert.equal(zStuckRes.hadLive, false);
  assert.equal(zStuckRes.zombieOnly, true);
  assert.deepEqual(zStuckRes.remaining.map(p => [p.pid, p.state]), [[42011, 'Z']]);

  // 2) 组里有真实存活后代（S）+ 僵尸（Z）：对 -pgid 与存活 PID 发 SIGKILL，变僵尸后再等内核回收至 groupAlive=false
  const procLiveThenExit = path.join(dir, 'proc-live');
  writeProc(procLiveThenExit, [
    { pid: 42002, ppid: 1, pgid, state: 'Z', comm: 'old', cmd: '' },
    { pid: 42003, ppid: 1, pgid, state: 'S', comm: 'chromium', cmd: 'chromium\0--headless' },
  ]);
  const liveSignals = [];
  let zombiePhasePolls = 0, killedTarget = false;
  const liveRes = await drainGroup(pgid, {
    platform: 'linux', procRoot: procLiveThenExit, maxMs: 1500, intervalMs: 10,
    kill: (target, sig) => {
      liveSignals.push([target, sig]);
      if (sig === 'SIGKILL' && target === 42003) {
        killedTarget = true;
        writeProc(procLiveThenExit, [
          { pid: 42002, ppid: 1, pgid, state: 'Z', comm: 'old', cmd: '' },
          { pid: 42003, ppid: 1, pgid, state: 'Z', comm: 'chromium', cmd: '' },
        ]);
      } else if (sig === 0 && killedTarget && ++zombiePhasePolls >= 2) {
        throw esrch();
      }
    },
  });
  assert.deepEqual(liveRes, { drained: true, hadLive: true, zombieOnly: false, remaining: [] });
  assert.equal(zombiePhasePolls, 2, '后代转僵尸后必须等其被内核回收消失再返回 drained=true');
  assert.ok(liveSignals.some(([target, sig]) => target === -pgid && sig === 'SIGKILL'), '必须向 -pgid 发 SIGKILL');
  assert.ok(liveSignals.some(([target, sig]) => target === 42003 && sig === 'SIGKILL'), '必须向枚举到的存活成员 PID 发 SIGKILL');

  // 3) 超时后仍有真实存活进程（如 D 态不可中断或拒绝退出）：绝不静默宣称完成，必须返回 drained=false、zombieOnly=false 与残留 PID 列表
  const procStuck = path.join(dir, 'proc-stuck');
  writeProc(procStuck, [{ pid: 42009, ppid: 1, pgid, state: 'D', comm: 'gpu-worker', cmd: 'gpu-worker\0--stuck' }]);
  const stuckRes = await drainGroup(pgid, {
    platform: 'linux', procRoot: procStuck, maxMs: 30, intervalMs: 10,
    kill: () => {},
  });
  assert.equal(stuckRes.drained, false, '仍有真实存活后代时不得宣称清理完成');
  assert.equal(stuckRes.hadLive, true);
  assert.equal(stuckRes.zombieOnly, false);
  assert.deepEqual(stuckRes.remaining.map(p => [p.pid, p.state]), [[42009, 'D']]);

  // 4) 空列表 fail-open 防护：inspectGroup 返回 []（如 hidepid / /proc 不可读 / ps 空输出），但 kill(-pid, 0) 返回 0 或 EPERM
  // 必须二次复核 groupAlive，持续向 -pid 发 SIGKILL 并在期限届满后 fail-closed 返回 drained=false
  const procEmpty = path.join(dir, 'proc-empty');
  writeProc(procEmpty, []);
  for (const mode of ['zero', 'eperm']) {
    const emptySignals = [];
    const emptyRes = await drainGroup(pgid, {
      platform: 'linux', procRoot: procEmpty, maxMs: 30, intervalMs: 10,
      kill: (target, sig) => {
        emptySignals.push([target, sig]);
        if (mode === 'eperm') throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      },
    });
    assert.equal(emptyRes.drained, false, `empty + ${mode} 严禁 fail-open 返回 drained=true`);
    assert.equal(emptyRes.hadLive, true);
    assert.equal(emptyRes.zombieOnly, false);
    assert.ok(emptySignals.some(([target, sig]) => target === -pgid && sig === 'SIGKILL'), `empty + ${mode} 必须向 -pgid 发 SIGKILL`);
    assert.equal(emptyRes.remaining[0].pid, pgid);
  }

  // 5) 非 Linux（如 macOS）走 ps 解析：僵尸等待回收、空输出防 fail-open 与 ps 不可用均 Fail-Closed
  let darwinPolls = 0;
  const darwinZombie = await drainGroup(pgid, {
    platform: 'darwin', maxMs: 500, intervalMs: 10,
    kill: (_t, sig) => { if (sig === 0 && ++darwinPolls >= 2) throw esrch(); },
    exec: () => ({ status: 0, stdout: `42010 1 ${pgid} Z+ (node)\n` }),
  });
  assert.deepEqual(darwinZombie, { drained: true, hadLive: false, zombieOnly: false, remaining: [] });
  const darwinEmptySignals = [];
  const darwinEmpty = await drainGroup(pgid, {
    platform: 'darwin', maxMs: 30, intervalMs: 10,
    kill: (target, sig) => { darwinEmptySignals.push([target, sig]); },
    exec: () => ({ status: 0, stdout: '' }),
  });
  assert.equal(darwinEmpty.drained, false, 'macOS ps 空输出但 groupAlive=true 时严禁 fail-open');
  assert.ok(darwinEmptySignals.some(([target, sig]) => target === -pgid && sig === 'SIGKILL'));
  const darwinUnavailable = await drainGroup(pgid, {
    platform: 'darwin', maxMs: 20, intervalMs: 10,
    kill: () => {},
    exec: () => ({ status: 1, stdout: '', error: new Error('ps missing') }),
  });
  assert.equal(darwinUnavailable.drained, false, '/proc 与 ps 均不可读且进程组仍存活时不得静默宣称完成');
  assert.equal(darwinUnavailable.remaining[0].pid, pgid);
});

// ───────────────────────── #863：native 域静默挂满整组时限 ─────────────────────────
// CI 的 unit-shard (tests-rest-b) 里 native:node 的并发阶段 25 个文件启动后不出结果，直到 600 秒被整组结束，事后只看得到「15 个文件没输出」。
// node --test 默认没有单个测试的时限（--test-timeout 缺省是无穷），一个文件不收尾，排在它后面的也一起没有下文。两道补丁：
// tests/native/suite.json 的 testTimeoutSec（文件级时限）与 run() 发信号之前的进程树快照。CI 三铁律不变：不放宽 600 秒整组时限、
// 不加 --test-force-exit（它会掩盖没关的句柄）、不重试不跳过

// 经 NODE_OPTIONS --import 预载的钩子文件：把总入口从 node:child_process 导入的 spawn 换成「先记下参数、再照常起进程」的版本。
// 这个文件把自己登记为模块钩子，做法同下面 FFmpeg 探测用例（node:child_process 换成 data: 模块，其余导出原样转出）
const SPAWN_LOG_HOOK = `import { register } from 'node:module';
register(import.meta.url);
export async function resolve(specifier, context, next) {
  if (specifier === 'node:child_process' && !context.parentURL?.startsWith('data:')) {
    const src = [
      'import { createRequire } from "node:module";',
      'const req = createRequire(' + JSON.stringify(import.meta.url) + ');',
      'const cp = req("node:child_process"), realSpawn = cp.spawn, fs = req("node:fs");',
      'export const { exec, execFile, execSync, execFileSync, fork } = cp;',
      'export function spawnSync(cmd, args, opts) { return cp.spawnSync(cmd, args, opts); }',
      'export function spawn(cmd, args, opts) {',
      '  if (cmd === process.execPath && Array.isArray(args) && args[0] === "--test") fs.appendFileSync(process.env.BM_TEST_ARGS_LOG, JSON.stringify(args) + "\\\\n");',
      '  return realSpawn(cmd, args, opts);',
      '}',
      'export default cp;',
    ].join('\\n');
    return { url: 'data:text/javascript,' + encodeURIComponent(src), shortCircuit: true };
  }
  return next(specifier, context);
}
`;

test('#863：tests/native/suite.json 声明的文件级超时被总入口读到并传给了 node --test（--test-timeout 小于 600 秒整组时限，整组时限没有放宽，没有 --test-force-exit）', async t => {
  const native = discover(REPO).find(s => s.id === 'native:node');
  assert.ok(native?.files.length, '仓库里应有 native:node 测试组');
  assert.equal(native.configError, null, String(native?.configError));
  const sec = native.config.testTimeoutSec;
  assert.ok(Number.isInteger(sec) && sec > 0, `testTimeoutSec 应是正整数，现在是 ${sec}`);
  assert.ok(sec * 1000 < 600000, `文件级时限 ${sec} 秒必须小于 600 秒整组时限`);
  assert.ok(native.config.timeoutSec === undefined || native.config.timeoutSec <= 600, '不得放宽 600 秒整组时限');

  // 仓库里这份 suite.json 原样放进临时仓库：总入口起 node --test 时的参数里要有 --test-timeout=<毫秒>
  const suiteJson = fs.readFileSync(path.join(REPO, 'tests/native/suite.json'), 'utf8');
  const hook = 'tests/native/spawn-log-hook.mjs';   // 不是测试文件（不以 .test.mjs 结尾），不会被当成测试跑
  const { root, cleanup } = makeRepo({ 'tests/native/suite.json': suiteJson, 'tests/native/a.test.mjs': PASS_NODE });
  t.after(cleanup);
  fs.writeFileSync(path.join(root, hook), SPAWN_LOG_HOOK);
  const log = path.join(root, 'node-test-args.log');
  // --import 收的是 ES module 说明符：Windows 上直接给 C:\… 会被当成 c: 协议，node 启动时就报 ERR_UNSUPPORTED_ESM_URL_SCHEME。
  // 文件 URL 在盘符路径与带空格的临时目录下都能用
  const preload = pathToFileURL(path.join(root, hook)).href;
  const r = await runNode(RUN_TESTS, ['--root', root, '--only', 'native', '--json'], { env: { NODE_OPTIONS: `--import=${preload}`, BM_TEST_ARGS_LOG: log } });
  assert.equal(r.code, 0, r.stderr);
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(calls.length, 1, `应恰好起一个 node --test：${JSON.stringify(calls)}`);
  assert.ok(calls[0].includes(`--test-timeout=${sec * 1000}`), `node --test 的参数里应有 --test-timeout=${sec * 1000}：${calls[0].join(' ')}`);
  assert.ok(!calls[0].some(a => a.includes('force-exit')), `不得加 --test-force-exit（会掩盖没关的句柄）：${calls[0].join(' ')}`);
});

// 文件级时限（--test-timeout）用的不收尾夹具，与上面的 HANG 不同：挂起的测试体里那个 setInterval 在 t.signal 上被清理。
// 没有时限时它同样永远不收尾（ref 着的计时器让进程一直活着）；有时限时测试被取消，abort 一到就放掉句柄，文件进程退出 1。
// 不能照搬 HANG：Node 24 的 --test-timeout 只取消挂起的测试，文件进程里还握着 ref 的 setInterval 时不会退出（Node 22 会退出 1），
// 那样这个用例自己会挂到 60 秒看门狗。真有文件握着句柄不退，由整组 run() 的时限与发信号之前的快照兜底，不加 --test-force-exit
const STALL = `import test from 'node:test';\nimport fs from 'node:fs';\ntest('不收尾', async t => {\n  fs.writeFileSync(process.env.BM_PIDFILE, String(process.pid));\n  const timer = setInterval(() => {}, 1000);\n  t.signal.addEventListener('abort', () => clearInterval(timer));\n  await new Promise(resolve => t.signal.addEventListener('abort', resolve));\n});\n`;

test('#863：并发阶段里一个文件不收尾时，文件级时限让它按文件名报红、排在后面的文件照常跑完，不再拖到整组超时', async t => {
  // 临时仓库沿用 native 域的形状，只把时限缩到 2 秒，这个用例才跑得快
  const files = { 'tests/native/suite.json': JSON.stringify({ testTimeoutSec: 2, concurrency: 2 }), 'tests/native/00-hang.test.mjs': STALL };
  for (let i = 1; i <= 8; i++) files[`tests/native/${String(i).padStart(2, '0')}-pass.test.mjs`] = PASS_NODE;
  const { root, cleanup } = makeRepo(files);
  t.after(cleanup);
  const pidFile = path.join(root, 'pid.txt');
  const r = await runNode(RUN_TESTS, ['--root', root, '--only', 'native', '--parallel', '--json'], { env: { BM_PIDFILE: pidFile }, timeoutMs: 60000 });
  assert.equal(r.code, 1, `应是测试失败（exit 1）而不是整组超时（exit 124）：${r.stderr}`);
  assert.equal(r.json.error.code, 'TESTS_FAILED');
  const s = r.json.suites[0];
  assert.equal(s.status, 'fail');
  assert.equal(s.counts.pass, 16, `排在后面的 8 个文件要照常跑完：${JSON.stringify(s.counts)}`);
  // Node 22 报的是文件级条目（名字就是文件路径），Node 24 报的是挂起的那条测试（文件在 location 里）：两代都要点到 00-hang.test.mjs
  assert.ok(s.failures.some(f => /timed out after 2000ms/.test(f.message) && /00-hang\.test\.mjs/.test(`${f.name} ${f.location ?? ''}`)), `卡住的文件要点名到：${JSON.stringify(s.failures)}`);
  const pid = +fs.readFileSync(pidFile, 'utf8');
  assert.ok(await waitFor(() => !alive(pid), 10000), `卡住的测试进程 ${pid} 仍在`);
});

test('退出期 V8 并发编译死锁根治：run-tests 与 shard-tests 均向隔离测试子进程透传 NODE_TEST_V8_FLAGS（正向透传 + 负向缺参必红）', async t => {
  assert.ok(Object.isFrozen(NODE_TEST_V8_FLAGS), 'NODE_TEST_V8_FLAGS 必须冻结');
  assert.ok(NODE_TEST_V8_FLAGS.includes('--no-concurrent-recompilation'), '须禁用 TurboFan/Maglev 后台并发编译');
  assert.ok(NODE_TEST_V8_FLAGS.includes('--no-concurrent-sparkplug'), '须禁用 Sparkplug 后台并发编译');
  assert.ok(!NODE_TEST_V8_FLAGS.some(a => a.includes('force-exit')), '严禁混入 --test-force-exit');

  const GUARD = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    `const required = ${JSON.stringify([...NODE_TEST_V8_FLAGS])};`,
    "test('隔离测试子进程收到禁用并发编译参数', () => {",
    "  for (const flag of required) assert.ok(process.execArgv.includes(flag), `缺少 ${flag}: ${JSON.stringify(process.execArgv)}`);",
    '});',
    '',
  ].join('\n');

  const { root, cleanup } = makeRepo({
    'tests/native/v8-flags-guard.test.mjs': GUARD,
    'beiming/cards/v8-flags-guard.test.mjs': GUARD,
  });
  t.after(cleanup);

  // 正向 1：tools/run-tests.mjs 透传到隔离测试子进程
  const rMain = await runNode(RUN_TESTS, ['--root', root, '--only', 'native', '--json'], { timeoutMs: 60000 });
  assert.equal(rMain.code, 0, rMain.stderr);
  assert.equal(rMain.json.suites[0].counts.pass, 1);

  // 正向 2：tests/ci/shard-tests.mjs 同样复用 SSOT 透传到隔离测试子进程
  const SHARD_TESTS = path.join(REPO, 'tests/ci/shard-tests.mjs');
  const reportFile = path.join(root, 'shard-report.json');
  const rShard = await runNode(SHARD_TESTS, ['--root', root, '--domain', 'beiming', '--part', 'a', '--report', reportFile], { timeoutMs: 60000 });
  assert.equal(rShard.code, 0, rShard.stderr);
  const shardReport = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
  assert.equal(shardReport.suites[0].counts.pass, 1);

  // 负向必红：未传 NODE_TEST_V8_FLAGS 直接运行同一守卫夹具必须以非 0 失败（证明正向检查非空真）
  const bareEnv = { ...process.env };
  delete bareEnv.NODE_TEST_CONTEXT;
  delete bareEnv.NODE_OPTIONS;
  const rBare = await run(process.execPath, ['--test', path.join(root, 'tests/native/v8-flags-guard.test.mjs')], {
    cwd: root, env: bareEnv, timeoutMs: 30000, stdout: 'capture', stderr: 'capture',
  });
  assert.notEqual(rBare.code, 0, '未传 NODE_TEST_V8_FLAGS 时守卫夹具必须非 0 失败');
  assert.match(`${rBare.stdout}\n${rBare.stderr}`, /缺少 --no-concurrent-recompilation/);
});

// 收尾清进程用的两个小函数。进程号文件里读不出正整数（没有这个文件、是空的、0、负数、小数、乱码）时交回 null：POSIX 上
// process.kill(0, 信号) 是给调用者所在的整个进程组发信号，SIGKILL 会把测试自己这一组全部带走，所以 0 绝不能走到 kill 上
const pidOfFile = f => {
  try {
    const text = fs.readFileSync(f, 'utf8').trim();
    if (!/^[1-9]\d*$/.test(text)) return null;
    const pid = Number(text);
    return Number.isSafeInteger(pid) ? pid : null;
  } catch { return null; }
};
// 只对正整数进程号发 SIGKILL：进程号不对时什么都不发，交回 false；进程已经不在（kill 抛错）也交回 false、不往外抛，
// 收尾里排在后面的清理（删临时目录）不会被跳过
const killByPid = pid => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 'SIGKILL'); return true; } catch { return false; }
};

test('收尾清进程：进程号文件读不到、是空的或是 0、负数、乱码时都不发信号，只对正整数进程号发（kill(0) 会打死测试自己这一组）', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-pid-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (name, body) => { const f = path.join(dir, name); fs.writeFileSync(f, body); return f; };
  const badFiles = [path.join(dir, 'missing.pid'), write('empty.pid', ''), write('zero.pid', '0'), write('neg.pid', '-5'), write('junk.pid', 'abc'), write('float.pid', '12.5')];
  for (const text of ['4242.0000000000000001', '1e3', '0x42', '+4242', '04242', '9007199254740992']) badFiles.push(write(`${text}.pid`, text));
  for (const f of badFiles) assert.equal(pidOfFile(f), null, `读不出正整数应交回 null：${f}`);
  assert.equal(pidOfFile(write('good.pid', ' 4242\n')), 4242);
  // 下面全程同步，替身接住本进程所有的 process.kill。进程号取系统里不可能有的（比 pid_max 还大）：万一替身没接住，
  // 发出去也只会查无此进程，不会误伤真进程
  const realKill = process.kill;
  const sent = [];
  t.mock.method(process, 'kill', (pid, signal) => { sent.push([pid, signal]); if (pid === 2147483646) throw new Error('查无此进程'); });
  assert.notEqual(process.kill, realKill, '替身没有接住 process.kill');
  for (const pid of [0, -5, null, NaN, '4242', 1.5, undefined, ...badFiles.map(pidOfFile)]) assert.equal(killByPid(pid), false, `不该给 ${pid} 发信号`);
  assert.deepEqual(sent, []);
  assert.equal(killByPid(2147483647), true);
  assert.equal(killByPid(2147483646), false, '进程已经不在（kill 抛错）：交回 false，不往外抛');
  assert.deepEqual(sent, [[2147483647, 'SIGKILL'], [2147483646, 'SIGKILL']]);
});

test('run：超时发信号之前先记下进程组里还活着的进程（首领与孙进程的进程号、命令行都有），之后整棵树照常被清掉', { skip: WIN && 'Windows 没有进程组，也不采集', timeout: 60000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-run-snapshot-'));
  const leaderPidFile = path.join(dir, 'leader.pid');
  const gcPidFile = path.join(dir, 'grandchild.pid');
  // 命令行开头的记号：快照里每个进程的命令行有长度上限，记号放在最前面才不会被截掉
  const MARK = `/*BM_TREE_PROBE_${process.pid}*/`;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  // 用真时钟等就绪与看门狗；run() 自己的超时计时器走假时钟（见下），不与子进程冷启动赛跑
  const waitReal = (pred, ms = 15_000) => new Promise((resolve) => {
    if (pred()) { resolve(true); return; }
    const deadline = Date.now() + ms;
    const poll = () => {
      if (pred()) { resolve(true); return; }
      if (Date.now() >= deadline) { resolve(false); return; }
      realSetTimeout(poll, 15);
    };
    realSetTimeout(poll, 15);
  });
  const withRealWatchdog = (promise, ms, message) => {
    let timer = null;
    const wd = new Promise((_res, rej) => { timer = realSetTimeout(() => rej(new Error(message)), ms); });
    return Promise.race([promise, wd]).finally(() => realClearTimeout(timer));
  };
  t.after(() => {
    t.mock.timers.reset();
    for (const pid of [pidOfFile(leaderPidFile), pidOfFile(gcPidFile)]) killByPid(pid);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  // 孙进程与首领同一个进程组、继承标准输出（握着管道）、不理 SIGTERM、一直不退出；首领收到 SIGTERM 就退出
  const grandchild = `${MARK} process.on('SIGTERM', () => {}); const fs = require('node:fs'); const tmp = process.env.BM_PIDFILE + '.tmp'; fs.writeFileSync(tmp, String(process.pid)); fs.renameSync(tmp, process.env.BM_PIDFILE); setInterval(() => {}, 1000);`;
  const leader = `${MARK} const { spawn } = require('node:child_process'); const fs = require('node:fs'); const tmp = process.env.BM_LEADER_PIDFILE + '.tmp'; fs.writeFileSync(tmp, String(process.pid)); fs.renameSync(tmp, process.env.BM_LEADER_PIDFILE); spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: ['ignore', 'inherit', 'inherit'] }); setInterval(() => {}, 1000);`;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const runPromise = run(process.execPath, ['-e', leader], {
    env: { ...process.env, BM_LEADER_PIDFILE: leaderPidFile, BM_PIDFILE: gcPidFile },
    timeoutMs: 1000, stdout: 'capture', stderr: 'capture',   // 超时计时器走假时钟：首领与孙进程都就绪之后才确定性触发，1000 不是与冷启动赛跑的阈值
  });
  assert.equal(await waitReal(() => fs.existsSync(leaderPidFile) && fs.existsSync(gcPidFile)), true, '首领与孙进程应在就绪等待内写出进程号');
  const leaderPid = pidOfFile(leaderPidFile), gcPid = pidOfFile(gcPidFile);
  assert.ok(leaderPid && gcPid, `首领与孙进程的进程号文件里应是正整数：${leaderPid}、${gcPid}`);
  assert.equal(alive(leaderPid), true); assert.equal(alive(gcPid), true);
  t.mock.timers.tick(1000);
  const r = await withRealWatchdog(runPromise, 15_000, '发信号之后 run() 未按超时结算');
  assert.equal(r.timedOut, true);
  const snapshot = r.stderr;
  assert.match(snapshot, /超时：发信号之前进程组 \d+ 里还活着 2 个进程/, snapshot);
  const mark = MARK.replace(/[*/]/g, '\\$&');
  assert.match(snapshot, new RegExp(`^ {2} *${leaderPid} +\\d+ +\\S+ +首领 .*${mark}`, 'm'), snapshot);
  assert.match(snapshot, new RegExp(`^ {2} *${gcPid} +${leaderPid} +\\S+ +.*${mark}`, 'm'), snapshot);
  assert.ok(await waitReal(() => !alive(leaderPid) && !alive(gcPid), 10_000), `首领 ${leaderPid} 或孙进程 ${gcPid} 还在`);
});

test('run：超时快照随 stderr 模式捕获、转发或忽略', { skip: WIN && 'Windows 没有进程组' }, async t => {
  const writes = [], write = process.stderr.write.bind(process.stderr);
  t.mock.method(process.stderr, 'write', (chunk, ...args) => {
    if (!String(chunk).startsWith('\n⚠ 超时')) return write(chunk, ...args);
    writes.push(String(chunk));
    return true;
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const stderr of ['pipe', 'ignore', 'capture', 'inherit']) {
    writes.length = 0;
    const pending = run(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { timeoutMs: 1000, stderr });
    t.mock.timers.tick(1000);
    const result = await pending;
    assert.equal(result.timedOut, true, stderr);
    if (stderr === 'pipe' || stderr === 'capture') assert.match(result.stderr, /发信号之前进程组/);
    else assert.equal(result.stderr, '', stderr);
    assert.equal(writes.length, Number(stderr === 'pipe' || stderr === 'inherit'), stderr);
    if (stderr === 'pipe') assert.equal(writes[0], result.stderr);
  }
});

test('processGroupSnapshot：扫描上限包括组外 PID 和非 PID 条目，打开的目录总会关闭', t => {
  let reads = 0, closed = false;
  t.mock.method(fs, 'opendirSync', () => ({
    readSync() {
      reads++;
      if (reads <= 2) return { name: reads === 1 ? '.' : '..' };
      if (reads === 3) return { name: '7' };
      if (reads <= 20001) return { name: `non-pid-${reads}` };
      return reads <= 20004 ? { name: String(reads) } : null;
    },
    closeSync() { closed = true; },
  }));
  t.mock.method(fs, 'readFileSync', file => {
    const pid = Number(path.basename(path.dirname(file)));
    return `${pid} (pid-${pid}) S 1 ${pid === 7 ? 7 : 4242} 0`;
  });
  const text = processGroupSnapshot(4242, { procRoot: '/synthetic-proc', platform: 'linux' });
  assert.match(text, /\[pid-20002\]/);
  assert.doesNotMatch(text, /pid-20003/);
  assert.equal(reads, 20002);
  assert.equal(closed, true);
});

test('processGroupSnapshot：有界读取 cmdline，空值与读取失败时 comm 压单行', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-proc-prefix-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pidDir = path.join(dir, '42');
  fs.mkdirSync(pidDir);
  fs.writeFileSync(path.join(pidDir, 'stat'), `42 (two\nrows ${'x'.repeat(250)}) S 1 42 0`);
  const cmdline = path.join(pidDir, 'cmdline');
  fs.writeFileSync(cmdline, `node\0test.mjs\0--token=${'hidden1'.repeat(32)}\0API_KEY=hidden2 hidden4\0Bearer\0hidden3\0--token\0hidden5\0--api-key\0hidden6\0${'x'.repeat(8192)}`);
  const realRead = fs.readSync, sizes = [];
  let fd;
  const read = t.mock.method(fs, 'readSync', (file, buf, offset, length, pos) => {
    fd = file;
    sizes.push(length);
    return realRead(file, buf, offset, length, pos);
  });
  const snapshot = () => processGroupSnapshot(42, { procRoot: dir, platform: 'linux' });
  const text = snapshot();
  assert.match(text, /node test\.mjs --token=\[REDACTED\] API_KEY=\[REDACTED\] Bearer \[REDACTED\]/);
  assert.match(text, /--token \[REDACTED\] --api-key \[REDACTED\]/);
  assert.doesNotMatch(text, /hidden/);
  assert.doesNotMatch(text, /hidden5|hidden6/);
  assert.ok(sizes.length && sizes.reduce((total, size) => total + size, 0) <= 4096);
  assert.throws(() => fs.fstatSync(fd), { code: 'EBADF' });
  fs.truncateSync(cmdline);
  const fallback = snapshot();
  assert.match(fallback, /\[two rows x+\]\n$/);
  assert.ok(fallback.split('首领 ')[1].trimEnd().length <= 160);
  read.mock.mockImplementation(file => { fd = file; throw new Error('读失败'); });
  assert.equal(snapshot(), fallback);
  assert.throws(() => fs.fstatSync(fd), { code: 'EBADF' });
});

test('processGroupSnapshot：ps -axo args= 无引号时敏感开关覆盖余下整行', () => {
  for (const [args, expected] of [
    [['--secret', 'Bearer', 'hidden-tail'], '--secret [REDACTED]'],
    [['--token', '--api-key', 'hidden-tail'], '--token [REDACTED]'],
    [['--api-key', 'hidden first --label hidden tail'], '--api-key [REDACTED]'],
    [['--token=hidden first', 'hidden tail'], '--token=[REDACTED]'],
    [['KEY=hidden first', 'hidden tail'], 'KEY=[REDACTED]'],
    [['Bearer', 'hidden', '--secret', 'more hidden'], 'Bearer [REDACTED] --secret [REDACTED]'],
  ]) {
    const text = processGroupSnapshot(42, { platform: 'darwin', exec: (command, fields) => {
      assert.equal(command, 'ps');
      assert.deepEqual(fields, ['-axo', 'pid=,ppid=,pgid=,stat=,args=']);
      return { status: 0, stdout: `   42     1    42 S    cmd ${args.join(' ')}\n` };
    } });
    assert.equal(text.split('首领 ').at(-1).trimEnd(), `cmd ${expected}`);
  }
});

test('processGroupSnapshot：ps 路径认证凭据本身符合 SECRET_NAME 语法时整串先脱敏再按 PS_SECRET 截断', () => {
  for (const [args, expected] of [
    [['curl', '-H', 'Authorization: Bearer my-api-token='], 'curl -H Authorization: Bearer [REDACTED]'],
    [['curl', '-H', 'Authorization: Bearer secret='], 'curl -H Authorization: Bearer [REDACTED]'],
    [['curl', '-H', 'Authorization: Basic app_key='], 'curl -H Authorization: Basic [REDACTED]'],
    [['curl', '-H', 'Authorization: Bearer my_key=realval', 'keep'], 'curl -H Authorization: Bearer [REDACTED] keep'],
    [['curl', '-H', 'Authorization: Bearer my-api-token=', '--token', 'val', 'tail'], 'curl -H Authorization: Bearer [REDACTED] --token [REDACTED]'],
    [['--secret', 'Bearer', 'hidden-tail'], '--secret [REDACTED]'],
  ]) {
    const text = processGroupSnapshot(42, { platform: 'darwin', exec: (command, fields) => {
      assert.equal(command, 'ps');
      assert.deepEqual(fields, ['-axo', 'pid=,ppid=,pgid=,stat=,args=']);
      return { status: 0, stdout: `   42     1    42 S    cmd ${args.join(' ')}\n` };
    } });
    assert.equal(text.split('首领 ').at(-1).trimEnd(), `cmd ${expected}`);
  }
});

test('processGroupSnapshot：真实 ps 隐去敏感参数的末词', { skip: WIN && 'Windows 没有 POSIX ps' }, async t => {
  for (const args of [['--secret', 'Bearer', 'hidden-tail'], ['--token', '--api-key', 'hidden tail']]) {
    await t.test(args[0], async () => {
      const child = spawn(process.execPath, ['-e', 'process.stdin.resume()', '--', ...args], {
        detached: true, argv0: 'snapshot-fixture', stdio: ['pipe', 'ignore', 'ignore'],
      });
      const closed = new Promise((resolve, reject) => { child.once('close', resolve); child.once('error', reject); });
      try {
        const text = processGroupSnapshot(child.pid, { platform: 'darwin' });
        assert.match(text, /snapshot-fixture/);
        assert.ok(text.includes(`${args[0]} [REDACTED]`));
        assert.doesNotMatch(text, /hidden|tail/);
      } finally {
        child.stdin.end();
        await closed;
      }
    });
  }
});

test('kaizen: ps-snapshot-auth-secret-order-overlap（真实 POSIX ps）', { skip: WIN && 'Windows 没有 POSIX ps' }, async t => {
  for (const [args, expected] of [
    [['curl', '-H', 'Authorization: Bearer my-api-token='], 'curl -H Authorization: Bearer [REDACTED]'],
    [['curl', '-H', 'Authorization: Bearer secret='], 'curl -H Authorization: Bearer [REDACTED]'],
    [['curl', '-H', 'Authorization: Basic app_key='], 'curl -H Authorization: Basic [REDACTED]'],
    [['curl', '-H', 'Authorization: Bearer my_key=realval', 'keep'], 'curl -H Authorization: Bearer [REDACTED] keep'],
    [['cmd', '--secret', 'Bearer', 'hidden-tail'], 'cmd --secret [REDACTED]'],
    [['cmd', 'KEY=Bearer', 'hidden-tail'], 'cmd KEY=[REDACTED]'],
    [['cmd', '--mode', 'Bearer', '--key', 'FAKE123'], 'cmd --mode Bearer --key [REDACTED]'],
    [['cmd', 'Basic', '--key=a', 'FAKE456'], 'cmd Basic --key=[REDACTED]'],
    [['curl', '-H', 'Authorization: Bearer my-api-token=', '--token', 'val', 'tail'], 'curl -H Authorization: Bearer [REDACTED] --token [REDACTED]'],
    [['cmd', '--mode', 'Bearer', '--oauth2-bearer', 'secretval', 'tail'], 'cmd --mode Bearer --oauth2-bearer [REDACTED]'],
    [['curl', '-H', 'Authorization: Bearer -leading-dash-token', 'keep'], 'curl -H Authorization: Bearer [REDACTED] keep'],
    [['cmd', 'Basic', '--password', 'value', 'tail'], 'cmd Basic --password [REDACTED]'],
  ]) await t.test(`${args.join(' ')} → ${expected}`, async () => {
    const child = spawn(process.execPath, ['-e', 'process.stdin.resume()', '--', ...args], {
      detached: true, argv0: 'snapshot-fixture', stdio: ['pipe', 'ignore', 'ignore'],
    });
    const closed = new Promise((resolve, reject) => { child.once('close', resolve); child.once('error', reject); });
    try {
      const snapshot = processGroupSnapshot(child.pid, { platform: 'darwin' });
      assert.equal(snapshot.split(' -- ').at(-1).trimEnd(), expected);
    } finally {
      child.stdin.end();
      await closed;
    }
  });
});

test('processGroupSnapshot：bearer 选项在 proc 保留后续 argv，在 ps 截断余行', async t => {
  const { root, cleanup } = makeRepo({ '42/stat': '42 (cmd) S 1 42 0' });
  t.after(cleanup);
  for (const [args, procExpected, psExpected] of [
    [['curl', '--oauth2-bearer', 'private-credential', 'https://host.invalid'], 'curl --oauth2-bearer [REDACTED] https://host.invalid', 'curl --oauth2-bearer [REDACTED]'],
    [['cmd', '--bearer', 'private-credential', 'keep'], 'cmd --bearer [REDACTED] keep', 'cmd --bearer [REDACTED]'],
    [['curl', '--oauth2-bearer=private-credential', 'https://host.invalid'], 'curl --oauth2-bearer=[REDACTED] https://host.invalid', 'curl --oauth2-bearer=[REDACTED]'],
    [['cmd', '--bearer=private-credential', 'keep'], 'cmd --bearer=[REDACTED] keep', 'cmd --bearer=[REDACTED]'],
    [['cmd', 'use Bearer', 'private-credential', 'keep'], 'cmd use Bearer [REDACTED] keep', 'cmd use Bearer [REDACTED] keep'],
    [['cmd', '--secret', 'Bearer', 'hidden-tail', 'keep'], 'cmd --secret [REDACTED] [REDACTED] keep', 'cmd --secret [REDACTED]'],
    [['curl', '-H', 'Authorization:', 'Bearer', '-leading-dash-token', 'keep'], 'curl -H Authorization: Bearer [REDACTED] keep', 'curl -H Authorization: Bearer [REDACTED] keep'],
    [['cmd', 'Bearer', '--api-key', 'hidden', 'keep'], 'cmd Bearer --api-key [REDACTED] keep', 'cmd Bearer --api-key [REDACTED]'],
    [['cmd', 'Bearer --oauth2-bearer fixture-value', 'keep'], 'cmd Bearer --oauth2-bearer [REDACTED] keep', 'cmd Bearer --oauth2-bearer [REDACTED]'],
  ]) await t.test(`${args.join(' ')} → ${procExpected} / ${psExpected}`, () => {
    fs.writeFileSync(path.join(root, '42/cmdline'), [...args, ''].join('\0'));
    const proc = processGroupSnapshot(42, { platform: 'linux', procRoot: root });
    const ps = processGroupSnapshot(42, { platform: 'darwin', exec: () => ({ status: 0, stdout: `42 1 42 S ${args.join(' ')}\n` }) });
    assert.equal(proc.split('首领 ').at(-1).trimEnd(), procExpected);
    assert.equal(ps.split('首领 ').at(-1).trimEnd(), psExpected);
  });
});

test('processGroupSnapshot：认证头与 URL userinfo 脱敏，proc 快照保留后续 argv', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-proc-auth-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '42'));
  fs.writeFileSync(path.join(root, '42/stat'), '42 (cmd) S 1 42 0');
  for (const [args, expected] of [
    [['Authorization: Basic hidden'], 'Authorization: Basic [REDACTED]'],
    [['authorization: bAsIc hidden'], 'authorization: bAsIc [REDACTED]'],
    [['Authorization:', 'basic', 'hidden'], 'Authorization: basic [REDACTED]'],
    [['Basic', 'hidden'], 'Basic [REDACTED]'],
    [['basic', 'usage'], 'basic usage'],
    [[`https://${['demo', 'hidden'].join(':')}@host/path`], 'https://<redacted>@host/path'],
    [[`https://${['demo', 'test-key=example'].join(':')}@host/path`], 'https://<redacted>@host/path'],
  ]) {
    fs.writeFileSync(path.join(root, '42/cmdline'), ['cmd', ...args, 'keep', ''].join('\0'));
    const proc = processGroupSnapshot(42, { platform: 'linux', procRoot: root });
    const ps = processGroupSnapshot(42, { platform: 'darwin', exec: () => ({ status: 0, stdout: `42 1 42 S cmd ${args.join(' ')} keep\n` }) });
    for (const text of [proc, ps]) assert.equal(text.split('首领 ').at(-1).trimEnd(), `cmd ${expected} keep`);
  }
  fs.writeFileSync(path.join(root, '42/cmdline'), 'cmd\0--token\0\0--api-key\0hidden first and last\0keep\0');
  const exact = processGroupSnapshot(42, { platform: 'linux', procRoot: root });
  assert.equal(exact.split('首领 ').at(-1).trimEnd(), 'cmd --token --api-key [REDACTED] keep');
});

test('processGroupSnapshot：Windows 与无效的进程组号交回空串；只列这一组的进程、按进程号升序、标出首领、行数与命令行有上限；/proc 读不到时改用 ps 的全表', async t => {
  assert.equal(processGroupSnapshot(4242, { platform: 'win32' }), '');
  assert.equal(processGroupSnapshot(0, { platform: 'linux' }), '');
  assert.equal(processGroupSnapshot(-1, { platform: 'linux' }), '');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-proc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // /proc/<pid>/stat：进程号 (comm) 状态 父进程号 进程组号 ……；cmdline 的参数以 NUL 分隔
  const proc = (pid, { pgrp = 4242, comm = 'node', cmd = null } = {}) => {
    fs.mkdirSync(path.join(dir, String(pid)));
    fs.writeFileSync(path.join(dir, String(pid), 'stat'), `${pid} (${comm}) S 1 ${pgrp} ${pgrp} 0 -1 4194560 100 0 0 0 1 0 0 0 0 0 0 0 0 0 0 0 0 17 0 0 0\n`);
    if (cmd != null) fs.writeFileSync(path.join(dir, String(pid), 'cmdline'), cmd);
  };
  proc(4242, { cmd: '/usr/bin/node\0--test\0foo.test.mjs\0' });
  proc(77, { comm: 'kworker/0:1' });                                      // 没有命令行（内核线程、僵尸进程）：用 comm
  proc(501, { cmd: `node\0-e\0${'x'.repeat(900)}\ny\n\0` });               // 命令行压成一行并截断：8 个字符之后只剩 152 个 x
  proc(600, { pgrp: 9999, cmd: 'other-group\0' });                        // 别的进程组，不列
  fs.mkdirSync(path.join(dir, 'self'));                                   // 非数字条目跳过
  const text = processGroupSnapshot(4242, { platform: 'linux', procRoot: dir });
  const rows = text.split('\n').filter(l => /^ {2} *\d/.test(l));
  assert.equal(rows.length, 3, text);
  assert.match(rows[0], /^ {2} *77 +1 +\S+ {10}\[kworker\/0:1\]$/);
  assert.match(rows[1], /^ {2} *501 +1 +\S+ {10}node -e x{152}$/);          // 按进程号升序：77、501、4242
  assert.match(rows[2], /^ {2} *4242 +1 +\S+ +首领 \/usr\/bin\/node --test foo\.test\.mjs$/);
  assert.equal(processGroupSnapshot(9998, { platform: 'linux', procRoot: dir }), '', '组里没有进程时交回空串');
  // 行数上限：组里的进程比上限多 13 个，只列前 SNAPSHOT_MAX_LINES 个，其余报个数
  for (let i = 0; i < SNAPSHOT_MAX_LINES + 10; i++) proc(10000 + i);
  const many = processGroupSnapshot(4242, { platform: 'linux', procRoot: dir });
  assert.equal(many.split('\n').filter(l => /^ {2} *\d/.test(l)).length, SNAPSHOT_MAX_LINES);
  assert.match(many, /另有 13 个没列出/);
  assert.ok(many.length <= 8 * 1024, `输出要有上限：${many.length}`);
  // /proc 读不到（没挂载）：Linux 与 macOS 都改用 ps 的全表，按进程组号筛；ps 不在、超时、读不出都交回空串
  const ps = () => ({ status: 0, stdout: '   1     0     1 Ss init\n  10     1     7 S node --test a.test.mjs\n  11    10     7 S ffmpeg -i a.png\n  12     1     8 S other\n' });
  for (const platform of ['linux', 'darwin']) {
    const viaPs = processGroupSnapshot(7, { platform, procRoot: path.join(dir, 'no-proc'), exec: ps });
    assert.match(viaPs, /进程组 7 里还活着 2 个进程/);
    assert.match(viaPs, /ffmpeg -i a\.png/);
    assert.ok(!viaPs.includes('other'), viaPs);
    assert.equal(processGroupSnapshot(7, { platform, procRoot: path.join(dir, 'no-proc'), exec: () => ({ error: new Error('ENOENT'), status: null }) }), '');
    assert.equal(processGroupSnapshot(7, { platform, procRoot: path.join(dir, 'no-proc'), exec: () => { throw new Error('没有 ps'); } }), '');
  }
});

test('Python 探测：BEIMING_PYTHON 优先于 BEIMING_PY，显式变量或损坏 .venv 不静默回退', { skip: !python() && '没有 Python' }, async t => {
  const pyInfo = python();
  const realPy = spawnSync(pyInfo.cmd, [...pyInfo.pre, '-c', 'import sys; print(sys.executable)'], { encoding: 'utf8', windowsHide: true }).stdout.trim();
  const { root, cleanup } = makeRepo({ 'tests/py/test_ok.py': PASS_PY, 'tests/py/helper_b.py': 'def double(x):\n    return 2 * x\n' });
  t.after(cleanup);
  const missingPy = path.join(root, 'no-such-python');
  const probeUrl = pathToFileURL(RUN_TESTS).href;

  await t.test('同时设置 BEIMING_PYTHON 与 BEIMING_PY 时 BEIMING_PYTHON 优先', () => {
    const bothOk = spawnSync(process.execPath, [
      '--input-type=module', '-e',
      `import { resolvePython } from ${JSON.stringify(probeUrl)}; console.log(JSON.stringify(resolvePython(${JSON.stringify(root)})));`,
    ], { encoding: 'utf8', env: { ...process.env, BEIMING_PYTHON: realPy, BEIMING_PY: realPy, PYTHON: realPy } });
    assert.equal(bothOk.status, 0, bothOk.stderr);
    assert.equal(JSON.parse(bothOk.stdout).label, 'BEIMING_PYTHON', 'BEIMING_PYTHON 应优先于 BEIMING_PY');
  });

  await t.test('BEIMING_PYTHON 指向不存在路径时不得静默回退到 BEIMING_PY 或系统 Python', async () => {
    const badMain = await runNode(RUN_TESTS, ['--root', root, '--json'], {
      env: { BEIMING_PYTHON: missingPy, BEIMING_PY: realPy, PYTHON: realPy },
    });
    assert.equal(badMain.code, 3, `坏 BEIMING_PYTHON 不应静默回退：${badMain.stderr}`);
    assert.equal(badMain.json.error.code, 'PYTHON_MISSING');
  });

  await t.test('坏 BEIMING_PY、坏 PYTHON 或损坏 .venv 均不得静默回退到系统 Python', async () => {
    for (const key of ['BEIMING_PY', 'PYTHON']) {
      const r = await runNode(RUN_TESTS, ['--root', root, '--json'], {
        env: { BEIMING_PYTHON: '', BEIMING_PY: '', PYTHON: '', [key]: missingPy },
      });
      assert.equal(r.code, 3, `坏 ${key} 不应静默回退到系统 Python：${r.stderr}`);
      assert.equal(r.json.error.code, 'PYTHON_MISSING');
    }
    fs.mkdirSync(path.join(root, '.venv'));
    const badVenv = await runNode(RUN_TESTS, ['--root', root, '--json'], {
      env: { BEIMING_PYTHON: '', BEIMING_PY: '', PYTHON: '' },
    });
    assert.equal(badVenv.code, 3, `损坏的 .venv 不应静默回退到系统 Python：${badVenv.stderr}`);
    assert.equal(badVenv.json.error.code, 'PYTHON_MISSING');
  });
});

test('run-tests --help 列出 BEIMING_PYTHON 并与环境探测顺序一致', async () => {
  const help = await runNode(RUN_TESTS, ['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /BEIMING_PYTHON.*BEIMING_PY.*PYTHON/, '--help 应按 BEIMING_PYTHON → BEIMING_PY → PYTHON 顺序列出');
});

test('浏览器探测：空目录、缺 INSTALLATION_COMPLETE、缺可执行文件与目录型 BEIMING_CHROME 均判不可用', async t => {
  const { root, cleanup } = makeRepo({
    'node_modules/playwright-core/browsers.json': JSON.stringify({
      browsers: [{ name: 'chromium-headless-shell', revision: '9999', browserVersion: '1.0.0' }],
    }),
    'tests/b/a.test.mjs': PASS_NODE,
  });
  t.after(cleanup);
  const pwDir = path.join(root, 'pw-browsers');
  const shellDir = path.join(pwDir, 'chromium_headless_shell-9999');
  const binDir = path.join(shellDir, 'chrome-headless-shell-test');
  const env = { BEIMING_CHROME: '', PLAYWRIGHT_BROWSERS_PATH: pwDir };

  // 1. 目录不存在 → exit 3
  const absent = await runNode(RUN_TESTS, ['--root', root, '--require', 'browser', '--json'], { env });
  assert.equal(absent.code, 3);
  assert.equal(absent.json.error.code, 'ENV_MISSING');

  // 2. 只有空目录（缺 INSTALLATION_COMPLETE 与可执行文件）→ 仍须 exit 3
  fs.mkdirSync(binDir, { recursive: true });
  const emptyDir = await runNode(RUN_TESTS, ['--root', root, '--require', 'browser', '--json'], { env });
  assert.equal(emptyDir.code, 3, `空目录不应判为已安装浏览器：${emptyDir.stdout}`);
  assert.equal(emptyDir.json.error.code, 'ENV_MISSING');

  // 3. 有 INSTALLATION_COMPLETE 但缺可执行文件 → 仍须 exit 3
  fs.writeFileSync(path.join(shellDir, 'INSTALLATION_COMPLETE'), '');
  const noExe = await runNode(RUN_TESTS, ['--root', root, '--require', 'browser', '--json'], { env });
  assert.equal(noExe.code, 3, `缺可执行文件不应判为已安装浏览器：${noExe.stdout}`);
  assert.equal(noExe.json.error.code, 'ENV_MISSING');

  // 4. 补齐可执行文件后 → 通过（exit 0）
  fs.writeFileSync(path.join(binDir, WIN ? 'chrome-headless-shell.exe' : 'chrome-headless-shell'), '');
  const ok = await runNode(RUN_TESTS, ['--root', root, '--require', 'browser', '--json'], { env });
  assert.equal(ok.code, 0, ok.stderr);

  // 5. BEIMING_CHROME 指向目录而非文件 → exit 3
  const dirChrome = await runNode(RUN_TESTS, ['--root', root, '--require', 'browser', '--json'], {
    env: { BEIMING_CHROME: binDir, PLAYWRIGHT_BROWSERS_PATH: pwDir },
  });
  assert.equal(dirChrome.code, 3, `目录型 BEIMING_CHROME 不应判为可用：${dirChrome.stdout}`);
  assert.equal(dirChrome.json.error.code, 'ENV_MISSING');
});

test('FFmpeg 探测：尊重 FFPROBE 与 FFMPEG 环境变量，坏 FFPROBE 不得放行', async t => {
  const { root, cleanup } = makeRepo({ 'tests/f/a.test.mjs': PASS_NODE });
  t.after(cleanup);
  const missingFf = path.join(root, 'no-such-ffmpeg');
  const missingProbe = path.join(root, 'no-such-ffprobe');
  const pathBinDir = path.join(root, 'path-bin');
  const customBinDir = path.join(root, 'custom-bin');
  fs.mkdirSync(pathBinDir, { recursive: true });
  fs.mkdirSync(customBinDir, { recursive: true });

  const ext = WIN ? '.exe' : '';
  const pathFf = path.join(pathBinDir, `ffmpeg${ext}`);
  const pathFp = path.join(pathBinDir, `ffprobe${ext}`);
  const fakeFf = path.join(customBinDir, `my-ffmpeg${ext}`);
  const fakeFp = path.join(customBinDir, `my-ffprobe${ext}`);

  let runFfmpegProbe;
  if (!WIN) {
    for (const [p, banner] of [
      [pathFf, 'ffmpeg version 8.0.1 Copyright'],
      [pathFp, 'ffprobe version 8.0.1 Copyright'],
      [fakeFf, 'ffmpeg version 8.0.1 Copyright'],
      [fakeFp, 'ffprobe version 8.0.1 Copyright'],
    ]) {
      fs.writeFileSync(p, `#!/bin/sh\necho "${banner}"\n`);
      fs.chmodSync(p, 0o755);
    }
    runFfmpegProbe = env => runNode(RUN_TESTS, ['--root', root, '--require', 'ffmpeg', '--json'], { env });
  } else {
    // Windows 下不能不经 shell 直接 spawn .cmd/.bat，无 FFmpeg 的 runner 也缺宿主 ffmpeg；
    // 用空文件让 which 真实命中 PATH 替身，并在子进程里仅拦截这四个替身路径的 spawnSync
    for (const p of [pathFf, pathFp, fakeFf, fakeFp]) fs.writeFileSync(p, '');
    const fakeOutputs = {
      [pathFf]: 'ffmpeg version 8.0.1 Copyright\n',
      [pathFp]: 'ffprobe version 8.0.1 Copyright\n',
      [fakeFf]: 'ffmpeg version 8.0.1 Copyright\n',
      [fakeFp]: 'ffprobe version 8.0.1 Copyright\n',
    };
    const hookFile = path.join(root, 'fake-ffmpeg-hook.mjs');
    fs.writeFileSync(hookFile, `
const BASE_URL = ${JSON.stringify(pathToFileURL(RUN_TESTS).href)};
const FAKE = ${JSON.stringify(fakeOutputs)};
export async function resolve(specifier, context, next) {
  if (specifier === 'node:child_process' && !context.parentURL?.startsWith('data:')) {
    const src = [
      'import { createRequire } from "node:module";',
      'const cp = createRequire(' + JSON.stringify(BASE_URL) + ')("node:child_process");',
      'const FAKE = ' + JSON.stringify(FAKE) + ';',
      'export const { spawn, exec, execFile, execSync, execFileSync, fork } = cp;',
      'export function spawnSync(cmd, args, opts) {',
      '  if (Object.hasOwn(FAKE, cmd)) return { status: 0, stdout: FAKE[cmd], stderr: "", error: null };',
      '  return cp.spawnSync(cmd, args, opts);',
      '}',
      'export default cp;',
    ].join('\\n');
    return { url: 'data:text/javascript,' + encodeURIComponent(src), shortCircuit: true };
  }
  return next(specifier, context);
}
`);
    const preload = '--import=data:text/javascript;base64,' + Buffer.from(
      `import { register } from 'node:module'; register(${JSON.stringify(pathToFileURL(hookFile).href)});`,
    ).toString('base64');
    runFfmpegProbe = env => new Promise(resolve => {
      const child = spawn(process.execPath, [preload, RUN_TESTS, '--root', root, '--require', 'ffmpeg', '--json'], {
        cwd: REPO,
        env: { ...process.env, GITHUB_ACTIONS: '', ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let stdout = '', stderr = '';
      child.stdout.on('data', d => { stdout += d; });
      child.stderr.on('data', d => { stderr += d; });
      child.on('close', code => {
        let json = null;
        try { json = JSON.parse(stdout); } catch { /* 非 JSON */ }
        resolve({ code, stdout, stderr, json });
      });
    });
  }

  // 1. 隔离 PATH（自带可用 ffmpeg / ffprobe 替身）+ 显式坏 FFPROBE：不依赖宿主 FFmpeg，必须走到 FFPROBE 分支并 exit 3
  const badProbe = await runFfmpegProbe({ PATH: pathBinDir, Path: pathBinDir, FFMPEG: '', FFPROBE: missingProbe });
  assert.equal(badProbe.code, 3, `坏 FFPROBE 不应被忽略：${badProbe.stdout}`);
  assert.equal(badProbe.json.error.code, 'ENV_MISSING');
  assert.match(badProbe.json.error.message, /FFPROBE/);

  // 2. 双变量自定义 FFMPEG / FFPROBE 替身，清空 PATH 仍可通过
  const customOk = await runFfmpegProbe({ PATH: '', Path: '', FFMPEG: fakeFf, FFPROBE: fakeFp });
  assert.equal(customOk.code, 0, `双变量自定义 FFMPEG / FFPROBE 应不依赖 PATH 通过：${customOk.stderr || customOk.stdout}`);

  // 3. 清空 PATH + 可用 FFMPEG 替身 + 坏 FFPROBE：稳定报错提到 FFPROBE
  const customBadFp = await runFfmpegProbe({ PATH: '', Path: '', FFMPEG: fakeFf, FFPROBE: missingProbe });
  assert.equal(customBadFp.code, 3);
  assert.equal(customBadFp.json.error.code, 'ENV_MISSING');
  assert.match(customBadFp.json.error.message, /FFPROBE/);

  // 4. 清空 PATH + 坏 FFMPEG + 可用 FFPROBE 替身：报错提到 FFMPEG
  const customBadFf = await runFfmpegProbe({ PATH: '', Path: '', FFMPEG: missingFf, FFPROBE: fakeFp });
  assert.equal(customBadFf.code, 3);
  assert.equal(customBadFf.json.error.code, 'ENV_MISSING');
  assert.match(customBadFf.json.error.message, /FFMPEG/);

  // 5. 清空 PATH 且未设变量：明确报 PATH 里没有 ffmpeg
  const noFfmpeg = await runFfmpegProbe({ PATH: '', Path: '', FFMPEG: '', FFPROBE: '' });
  assert.equal(noFfmpeg.code, 3);
  assert.equal(noFfmpeg.json.error.code, 'ENV_MISSING');
  assert.match(noFfmpeg.json.error.message, /PATH 里没有 ffmpeg/);
});

test('--kind <node|python>：按类型过滤测试组，非法值 Fail-Closed 退出 2', async t => {
  const { root, cleanup } = passRepo();
  t.after(cleanup);

  const help = await runNode(RUN_TESTS, ['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /--kind <node\|python>/);

  // 正向：--kind node 只列、只跑 Node 测试组，不要求 Python 解释器存在
  const listNode = await runNode(RUN_TESTS, ['--root', root, '--kind', 'node', '--list', '--json']);
  assert.equal(listNode.code, 0, listNode.stderr);
  assert.deepEqual(listNode.json.suites.map(s => s.id), ['alpha:node', 'gamma:node', 'tools:node']);
  assert.ok(listNode.json.suites.every(s => s.kind === 'node'));

  const runNodeOnly = await runNode(RUN_TESTS, ['--root', root, '--only', 'tools', '--kind', 'node', '--python', path.join(root, 'no-python-here'), '--json']);
  assert.equal(runNodeOnly.code, 0, runNodeOnly.stderr);
  assert.deepEqual(runNodeOnly.json.suites.map(s => s.id), ['tools:node']);
  assert.equal(runNodeOnly.json.suites[0].counts.pass, 4);

  // 正向：--kind python 只列 Python 测试组
  const listPy = await runNode(RUN_TESTS, ['--root', root, '--kind', 'python', '--list', '--json']);
  assert.equal(listPy.code, 0, listPy.stderr);
  assert.deepEqual(listPy.json.suites.map(s => s.id), ['beta:python', 'tools:python']);
  assert.ok(listPy.json.suites.every(s => s.kind === 'python'));

  if (python()) {
    const runPyOnly = await runNode(RUN_TESTS, ['--root', root, '--only', 'tools', '--kind', 'python', '--json']);
    assert.equal(runPyOnly.code, 0, runPyOnly.stderr);
    assert.deepEqual(runPyOnly.json.suites.map(s => s.id), ['tools:python']);
    assert.equal(runPyOnly.json.suites[0].counts.pass, 1);
  }

  // 交集为空：默认 exit 4（NO_TESTS），加 --if-present 退出 0 并写提示
  const emptyStrict = await runNode(RUN_TESTS, ['--root', root, '--only', 'beta', '--kind', 'node', '--json']);
  assert.equal(emptyStrict.code, 4);
  assert.equal(emptyStrict.json.error.code, 'NO_TESTS');
  const emptySoft = await runNode(RUN_TESTS, ['--root', root, '--only', 'beta', '--kind', 'node', '--if-present', '--json']);
  assert.equal(emptySoft.code, 0, emptySoft.stderr);
  assert.deepEqual(emptySoft.json.suites, []);

  // 负向 Fail-Closed：非法值、大小写变体、空串与缺值均立刻退出 2
  for (const args of [['--kind', 'invalid'], ['--kind', 'NODE'], ['--kind', 'py'], ['--kind='], ['--kind']]) {
    const bad = await runNode(RUN_TESTS, ['--root', root, ...args, '--json']);
    assert.equal(bad.code, 2, `${args.join(' ')} 应退出 2：${bad.stderr}`);
    assert.match(bad.json.error.code, /^usage\./);
  }
});
