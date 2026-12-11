import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkArchitecture } from './guard.mjs';

const tableFile = 'beiming/kernel/contracts/ownership/ownership.json';
const budgetFile = 'beiming/kernel/size-budget.json';
const guardFile = fileURLToPath(new URL('./guard.mjs', import.meta.url));
const registered = ['.', 'api', 'kernel', 'kernel/contracts', 'kernel/eval', 'sources', 'sources/core', 'api/nested'];

const cleanGitEnv = () => {
  const env = { ...process.env };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) {
    delete env[key];
  }
  return env;
};

function runGit(root, args) {
  const run = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', env: cleanGitEnv(), windowsHide: true });
  assert.equal(run.status, 0, `git ${args.join(' ')} failed: ${run.stderr}`);
}

const componentEntries = (entries) => entries.filter((entry) => (
  entry !== '.' && (!entry.includes('/') || /^(?:kernel|sources)\/[^/]+$/.test(entry))
));

const defaultBudgetFor = (entries, evalFieldDebt = []) => ({
  format: 'beiming-size-budget/0.1',
  components: Object.fromEntries(componentEntries(entries).map((entry) => [`beiming/${entry}`, { baselineLines: 10, maxLines: 100 }])),
  evalFieldDebt,
});

function withFixture(check) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'beiming-guard-'));
  let initializing = true;
  const initialTracked = [];
  const put = (file, source, { track = true } = {}) => {
    const destination = path.join(root, file);
    mkdirSync(path.dirname(destination), { recursive: true });
    writeFileSync(destination, source);
    if (!track) return;
    if (initializing) initialTracked.push(file);
    else runGit(root, ['add', '--', file]);
  };
  let customBudget = false;
  const setSizeBudget = (budget) => {
    customBudget = true;
    put(budgetFile, JSON.stringify(budget));
  };
  const setOwnership = (entries) => {
    put(tableFile, JSON.stringify({ entries: entries.map((entry) => ({ path: entry })) }));
    if (!customBudget) put(budgetFile, JSON.stringify(defaultBudgetFor(entries)));
  };
  try {
    runGit(root, ['init', '-q']);
    setOwnership(registered);
    mkdirSync(path.join(root, 'beiming/sources/core'), { recursive: true });
    put('engine/example.cjs', "// require('../beiming/api/public.mjs');\nrequire('./core/clock.cjs');\n");
    put('engine/sub/activity.py', '"""import beiming\nfrom beiming import api"""\n# import beiming\nimport os\n');
    put('cases/vendor/example.mjs', "import '../../beiming/api/public.mjs';\n");
    put('cases/source/example.py', 'from beiming import api\n');
    put('beiming/api/public.mjs', [
      "import '../kernel/eval/frame.mjs';",
      "import 'node:fs';",
      "import 'external-package';",
    ].join('\n'));
    put('beiming/kernel/eval/frame.mjs', [
      "// import 'three'; const material = 0;",
      "const label = true ? 'material' : '';",
      'const pattern = () => /shader/;',
      'const record = { value: label };',
      'const description = `material ${record.value}`;',
    ].join('\n'));
    put('beiming/kernel/eval/frame.test.mjs', "import 'three'; const material = 0;\n");
    put('beiming/kernel/eval/tests/test_frame.py', 'import bpy\nroughness = 0\n');
    initializing = false;
    runGit(root, ['add', '--', ...initialTracked]);
    const track = (...files) => runGit(root, ['add', '--', ...files]);
    check({ root, put, setOwnership, setSizeBudget, track });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function problemsFor(root, rule) {
  const result = checkArchitecture(root);
  assert.equal(result.ok, false);
  assert.ok(result.scannedFiles > 0);
  assert.ok(result.problems.length > 0);
  for (const problem of result.problems) {
    assert.equal(problem.rule, rule);
    assert.ok(problem.message.length > 0);
  }
  return result.problems;
}

test('正向夹具通过，归档区不计入扫描', () => {
  withFixture(({ root }) => {
    assert.deepEqual(checkArchitecture(root), { ok: true, problems: [], scannedFiles: 6 });
  });
});

test('目录归属守卫双向检查指定层级', () => {
  withFixture(({ root, put, setOwnership }) => {
    setOwnership([...registered, 'jobs', 'sources/blender', 'kernel/extra']);
    put('beiming/unregistered/README.md', '');
    put('beiming/kernel/unregistered/README.md', '');
    put('beiming/sources/unregistered/README.md', '');
    put('beiming/api/local/deeper/README.md', '');
    const problems = problemsFor(root, 'ownership-dirs');
    assert.deepEqual(problems.map(({ file }) => file).sort(), [
      'beiming/jobs',
      'beiming/kernel/extra',
      'beiming/kernel/unregistered',
      'beiming/sources/blender',
      'beiming/sources/unregistered',
      'beiming/unregistered',
    ]);
    assert.match(problems.find(({ file }) => file === 'beiming/jobs').message, /已登记的目录不存在/);
    assert.match(problems.find(({ file }) => file === 'beiming/unregistered').message, /目录未登记归属/);
  });
});

test('旧目录反向引用涵盖各类导入和重导出', () => {
  withFixture(({ root, put }) => {
    put('engine/static.js', "import local, { name as other } /* 注释 */ from '../beiming/api/public.mjs';\n");
    put('tools/dynamic.mjs', "const api = import /* 注释 */ (`../beiming/api/public.mjs`);\n");
    put('tools/dynamic-joined.mjs', "const api = import('../beiming/' + 'api/public.mjs');\n");
    put('routes/require.cjs', "const api = require('../beiming/api/public.mjs');\n");
    put('films/side-effect.mjs', "import '../beiming/api/public.mjs';\n");
    put('site/reexport.mjs', "export * as api from '/beiming/api/public.mjs';\n");
    put('cases/vendor-copy.py', 'import os, beiming.api as api\n');
    put('engine/from.py', 'from ..beiming.api import public\n');
    put('engine/from-parent.py', 'from .. import (os, beiming as api)\n');
    put('engine/from-absolute.py', 'from beiming import api\n');
    assert.deepEqual(problemsFor(root, 'no-reverse-import').map(({ file }) => file).sort(), [
      'cases/vendor-copy.py',
      'engine/from-absolute.py',
      'engine/from-parent.py',
      'engine/from.py',
      'engine/static.js',
      'films/side-effect.mjs',
      'routes/require.cjs',
      'site/reexport.mjs',
      'tools/dynamic-joined.mjs',
      'tools/dynamic.mjs',
    ]);
  });
});

test('新目录禁止引用仓库内的任何外部模块', () => {
  withFixture(({ root, put }) => {
    put('beiming/api/outside.mjs', [
      "import '../../engine/core-extra/clock.mjs';",
      "import '../../engine/render/lib/errors.mjs.backup';",
      "import '../../tools/qa/../other/check.mjs';",
      "import '../../package.json';",
    ].join('\n'));
    put('beiming/api/outside.py', 'from tools.private import helpers\n');
    const problems = problemsFor(root, 'no-legacy-import');
    assert.equal(problems.length, 5);
    for (const target of ['engine/core-extra/clock.mjs', 'engine/render/lib/errors.mjs.backup', 'tools/other/check.mjs', 'package.json', 'tools/private']) {
      assert.ok(problems.some(({ message }) => message.endsWith(`（${target}）`)), target);
    }
  });
});

test('求值核禁止图形库、帧源、宿主以及材质和灯光字段', () => {
  withFixture(({ root, put }) => {
    put('beiming/kernel/eval/unsafe.mjs', [
      "import 'three/addons/node.js';",
      "import('playwright');",
      "export * from '../../sources/core/index.mjs';",
      "import '../../host/index.mjs';",
      "const surface = { 'shader': '', ['roughness']: 0, metalness: 0 };",
      'const { surfaceMaterial } = surface;',
      'const output = `result ${surface.lightIntensity}`;',
    ].join('\n'));
    put('beiming/kernel/eval/unsafe.py', 'from bpy import data\noutput = {"material": None}\n');
    const problems = problemsFor(root, 'eval-pure');
    assert.equal(problems.length, 11);
    for (const value of ['three/addons/node.js', 'playwright', '../../sources/core/index.mjs', '../../host/index.mjs', 'surfaceMaterial', 'shader', 'roughness', 'metalness', 'lightIntensity', 'bpy', 'material']) {
      assert.ok(problems.some(({ message }) => message.endsWith(`（${value}）`)), value);
    }
  });
});

test('CLI 的 --root 和 --json 反映通过与违例的退出状态', () => {
  withFixture(({ root, put }) => {
    const run = () => spawnSync(process.execPath, [guardFile, '--root', root, '--json'], { encoding: 'utf8' });
    const clean = run();
    assert.equal(clean.status, 0, clean.stderr);
    assert.deepEqual(JSON.parse(clean.stdout), { ok: true, problems: [], scannedFiles: 6 });
    put('tools/reverse.mjs', "import '../beiming/api/public.mjs';\n");
    const violation = run();
    assert.equal(violation.status, 1, violation.stderr);
    const result = JSON.parse(violation.stdout);
    assert.equal(result.ok, false);
    assert.equal(result.scannedFiles, 7);
    assert.equal(result.problems.length, 1);
    assert.equal(result.problems[0].rule, 'no-reverse-import');
  });
});

test('核心目录不再存在旧目录放行白名单，默认与拆仓模式均拦截旧导入', () => {
  withFixture(({ root, put }) => {
    const coreCli = 'beiming/sources/core/chassis/freeze.mjs';
    const coreGpu = 'beiming/sources/core/fncheck/gpu.mjs';
    put(coreCli, "import '../../../../tools/lib/cli.mjs';");
    put(coreGpu, "import '../../../../engine/render/lib/gpu.mjs';");
    const expected = [
      [coreCli, 'no-legacy-import'],
      [coreGpu, 'no-legacy-import'],
    ];
    assert.deepEqual(
      problemsFor(root, 'no-legacy-import').map((p) => [p.file, p.rule]).sort(),
      expected,
    );
    const strict = spawnSync(process.execPath, [guardFile, '--root', root, '--json', '--standalone'], { encoding: 'utf8' });
    assert.equal(strict.status, 1);
    const strictResult = JSON.parse(strict.stdout);
    assert.equal(strictResult.ok, false);
    assert.deepEqual(
      strictResult.problems.map((p) => [p.file, p.rule]).sort(),
      expected,
    );
  });
});

test('原已锁卡自测路径不再存在白名单，默认与拆仓模式均拦截旧目录回退导入', () => {
  withFixture(({ root, put, setOwnership }) => {
    setOwnership([...registered, 'cards']);
    const retiredLockedCardTests = [
      ['beiming/cards/assembly/explode/selftest.test.mjs', "const PYTHON = fileURLToPath(new URL('../../../../tools/env/py.mjs', import.meta.url));"],
      ['beiming/cards/assembly/schedule/selftest.test.mjs', "const PYTHON = fileURLToPath(new URL('../../../../tools/env/py.mjs', import.meta.url));"],
      ['beiming/cards/camera/fit/blender_selftest.test.mjs', "const PYTHON = fileURLToPath(new URL('../../../../tools/env/py.mjs', import.meta.url));"],
      ['beiming/cards/camera/shake/selftest.test.mjs', "const PYTHON = fileURLToPath(new URL('../../../../tools/env/py.mjs', import.meta.url));"],
      ['beiming/cards/mechanism/page-det2d/selftest.test.mjs', "import { chromeArgs } from '../../../../engine/render/lib/gpu.mjs';"],
      ['beiming/cards/motion/snap/selftest.test.mjs', "const PYTHON = fileURLToPath(new URL('../../../../tools/env/py.mjs', import.meta.url));"],
      ['beiming/cards/post/bloom/selftest.test.mjs', "import { launchBrowser } from '../../../../engine/render/lib/gpu.mjs';"],
      ['beiming/cards/post/volumetric/selftest.test.mjs', "import { launchBrowser } from '../../../../engine/render/lib/gpu.mjs';"],
    ];
    for (const [file, source] of retiredLockedCardTests) put(file, `${source}\n`);
    const expected = retiredLockedCardTests
      .map(([file]) => [file, 'no-legacy-import'])
      .sort((a, b) => a[0].localeCompare(b[0]));
    assert.deepEqual(
      problemsFor(root, 'no-legacy-import').map((p) => [p.file, p.rule]).sort((a, b) => a[0].localeCompare(b[0])),
      expected,
    );
    const strict = checkArchitecture(root, { standalone: true });
    assert.equal(strict.ok, false);
    assert.deepEqual(
      strict.problems.map((p) => [p.file, p.rule]).sort((a, b) => a[0].localeCompare(b[0])),
      expected,
    );
  });
});

test('真实仓库架构守卫通过（含 --release-oss 发版边界扫描）', () => {
  const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
  const result = checkArchitecture(repoRoot);
  assert.ok(result.scannedFiles > 0);
  assert.deepEqual(result.problems, []);
  assert.equal(result.ok, true);
  const strict = checkArchitecture(repoRoot, { standalone: true, releaseOss: true });
  assert.equal(strict.ok, true);
  assert.deepEqual(strict.problems, []);
});

// 复核独立夹具：每组单独建最小归属表和源码，经命令行比对规则名与归责文件。
const reviewDirs = ['api', 'verify', 'host', 'kernel', 'kernel/contracts', 'kernel/eval', 'sources', 'sources/three'];
const legacyFile = 'engine/run.mjs';
const apiFile = 'beiming/api/run.mjs';
const apiPython = 'beiming/api/run.py';
const evalFile = 'beiming/kernel/eval/frame.mjs';
const evalPython = 'beiming/kernel/eval/frame.py';
const pageFile = 'beiming/sources/three/use.mjs';
const valueModule = { 'beiming/api/value.mjs': 'export {}' };
const qaPackage = { 'tools/qa/checks.py': 'ok = True' };
const [W, R, E] = ['no-legacy-import', 'no-reverse-import', 'eval-pure'];
const reviewCases = [
  ['M1', pageFile, "import '../../../engine/render/still.mjs'", W, { 'engine/render/still.mjs': 'export {}' }],
  ['M1', pageFile, "import '../../../engine/render/video.mjs'", W, { 'engine/render/video.mjs': 'export {}' }],
  ['M2', legacyFile, "await import(('../beiming/api/value.mjs'))", R, valueModule],
  ['M2', legacyFile, "await import(`../beiming/${'api'}/value.mjs`)", R, valueModule],
  ['M3', 'engine/run.cjs', "const spec={require(x){return x}}; spec.require('../beiming/api/value.mjs')", '', {}],
  ['M4', 'beiming/verify/run.cjs', "require('../../tools/qa')", W, { 'tools/qa/index.js': 'exports.ok=true' }],
  ['M4', apiPython, 'from tools.qa import checks', W, qaPackage],
  ['M5', apiPython, 'from tools import qa', W, qaPackage],
  ['M5', evalPython, 'from beiming import host', E, { 'beiming/host/adapter.py': 'ok=True' }],
  ['M6', apiPython, 'import site', '', { 'site/local.py': '' }],
  ['M6', apiFile, "import 'tools/helpers.mjs'", '', { 'node_modules/tools/package.json': '{"name":"tools"}', 'node_modules/tools/helpers.mjs': 'export {}' }],
  ['M7', evalFile, "const frame={}; frame['roughness']=1", E, {}],
  ['M7', evalPython, "frame={}\nframe['roughness']=1", E, {}],
  ['M8', evalFile, "if (true) /shader/.test('text')", '', {}],
  ['M9', evalFile, "import * as THREE from 'https://esm.sh/three@0.170.0'", E, {}],
];

// 判断标准库模块需要 Python 3.10 及以上；没有时只跳过依赖它的一组。
const pythonReady = [...['BEIMING_PYTHON', 'BEIMING_PY', 'PYTHON'].map((name) => process.env[name]).filter(Boolean), 'python3', 'python']
  .some((command) => spawnSync(command, ['-I', '-c', 'import sys; sys.exit(sys.version_info < (3, 10))'], { timeout: 30_000, windowsHide: true }).status === 0);

function withReviewFixture(files, check) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'beiming-guard-review-'));
  try {
    runGit(root, ['init', '-q']);
    for (const directory of reviewDirs) mkdirSync(path.join(root, 'beiming', directory), { recursive: true });
    const all = {
      [tableFile]: JSON.stringify({ entries: reviewDirs.map((entry) => ({ path: entry })) }),
      [budgetFile]: JSON.stringify(defaultBudgetFor(reviewDirs)),
      ...files,
    };
    for (const [file, source] of Object.entries(all)) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), source);
    }
    runGit(root, ['add', '--', ...Object.keys(all)]);
    check(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('复核独立夹具 15 组经命令行逐一符合期望', async (t) => {
  for (const [issue, file, source, rule, support] of reviewCases) {
    const skip = source === 'import site' && !pythonReady && '缺少 Python 3.10 及以上，无法判定标准库模块';
    await t.test(`${issue} ${source.replaceAll("\n", "; ")}`, { skip }, () => {
      withReviewFixture({ ...support, [file]: source }, (root) => {
        const run = spawnSync(process.execPath, [guardFile, '--root', root, '--json'], { encoding: 'utf8' });
        const actual = JSON.parse(run.stdout).problems.map((problem) => [problem.rule, problem.file]);
        assert.deepEqual(actual, rule ? [[rule, file]] : []);
        assert.equal(run.status, actual.length ? 1 : 0, run.stderr);
      });
    });
  }
});

test('不调用 Python 时按词法解析，复核夹具结论不变', () => {
  for (const [issue, file, source, rule, support] of reviewCases) {
    if (source === 'import site') continue;
    withReviewFixture({ ...support, [file]: source }, (root) => {
      const actual = checkArchitecture(root, { python: false }).problems.map((problem) => [problem.rule, problem.file]);
      assert.deepEqual(actual, rule ? [[rule, file]] : [], `${issue} ${source}`);
    });
  }
});

test('补充边界：成员调用、正则与除号、目录入口、网址包名和下标读写', () => {
  const cases = [
    [legacyFile, "module.require('../beiming/api/value.mjs')", [R]],
    [legacyFile, "import(prefix + '../beiming/api/value.mjs'); require(`../beiming/${name}`)", []],
    [legacyFile, "import(`${'../beiming/'}${`api/${'value'}`}.mjs`)", [R]],
    [apiFile, "require('../../engine/render/still'); import '../../engine/render/video/encode.mjs'", [W, W]],
    [apiFile, "import '../../engine/look/layers.js'", [W]],
    [apiFile, "const script = new URL('../../tools/env/py.mjs', import.meta.url);", [W]],
    ['beiming/api/run.ts', "import type Input from '../../tools/types';", [W]],
    ['beiming/api/run.tsx', "export type { Input } from '../../tools/types';", [W]],
    [apiFile, "await import(new URL('../../tools/lib/cli.mjs', import.meta.url))", [W]],
    [apiFile, "await import(new URL('../../tools/' + 'lib/cli.mjs', import.meta.url).href)", [W]],
    [apiFile, "const document = new URL('../../tools/guide.md', import.meta.url)", []],
    [apiFile, "import '../../engine/render/stills.mjs'", [W]],
    [apiFile, "import '../../engine/render'", [W]],
    [apiPython, 'from tools import private', [W]],
    [apiPython, "import importlib\nimportlib.import_module('engine.secret')", [W]],
    [evalFile, 'const ratio = width / height / 2; const fixed = /x/g;', []],
    [evalFile, 'for (const item of list) /material/.test(item)', []],
    [evalFile, 'const label = `${/shader/.source}`;', []],
    [evalFile, "if (frame['roughness'] === 1) frame.ok = true;", [E]],
    [evalFile, "frame['rough' + 'ness'] += 1", [E]],
    [evalFile, "const tags = ['roughness', 'material'];", []],
    [evalFile, "import 'https://cdn.jsdelivr.net/npm/three@0.170/build/three.module.js'", [E]],
    [evalFile, "import 'https://unpkg.com/@react-three/fiber@8'", [E]],
    [evalFile, "import 'https://esm.sh/lodash@4'", []],
    [evalPython, "value = frame['roughness']", [E]],
    [evalPython, 'def apply(material):\n    return 1', []],
  ];
  const support = { ...valueModule, 'engine/render/still.mjs': '', 'engine/look/layers.js': '', 'tools/private/__init__.py': '' };
  for (const options of [{}, { python: false }]) {
    for (const [file, source, rules] of cases) {
      withReviewFixture({ ...support, [file]: source }, (root) => {
        const actual = checkArchitecture(root, options).problems.map((problem) => [problem.rule, problem.file]);
        assert.deepEqual(actual, rules.map((rule) => [rule, file]), `${JSON.stringify(options)} ${source}`);
      });
    }
  }
});

test('二审八组边界：数字插值、可选链、同名文件与包优先级、标准库覆盖、拼接写键、of 除号与协议相对 URL', () => {
  const cases = [
    // M2: 数字字面量模板插值与算术拼接
    [legacyFile, 'await import(`../beiming/api/v${1}.mjs`)', [R], { 'beiming/api/v1.mjs': 'export const id = "v1";' }],
    [legacyFile, 'await import(`../beiming/api/v${0 + 1}.mjs`)', [R], { 'beiming/api/v1.mjs': 'export const id = "v1";' }],
    // M3: 可选链 module?.require 加载模块 vs 自定义对象可选链放行
    ['engine/run.cjs', "module?.require('../beiming/api/value.cjs')", [R], { 'beiming/api/value.cjs': 'module.exports = 1;' }],
    ['engine/run.cjs', "const spec = { require(x) { return x; } }; spec?.require('../beiming/api/value.cjs')", [], {}],
    // M4: CommonJS 同名文件 tools/qa.js 优先于目录 tools/qa/index.js
    ['beiming/api/run.cjs', "require('../../tools/qa')", [W], { 'tools/qa.js': 'module.exports = 1;', 'tools/qa/index.js': 'module.exports = 2;' }],
    ['beiming/api/run.cjs', "require('../../tools/qa/')", [W], { 'tools/qa.js': 'module.exports = 1;', 'tools/qa/index.js': 'module.exports = 2;' }],
    // M5: Python 常规包 tools/qa/__init__.py 优先于同名 tools/qa.py；仅有 tools/qa.py 时拒绝
    [apiPython, 'from tools import qa', [W], { 'tools/__init__.py': '', 'tools/qa.py': '', 'tools/qa/__init__.py': '' }],
    [apiPython, 'from tools import qa', [W], { 'tools/__init__.py': '', 'tools/qa.py': '' }],
    // Python 常量拼接下标读写在 AST 与词法模式下均拦下
    [evalPython, "frame = {}\nframe['rough' + 'ness'] = 1", [E], {}],
    [evalPython, "frame = {}\nvalue = frame['rough' + 'ness']", [E], {}],
    // M8: 合法标识符 of 后的除法保留后续禁用字段识别
    [evalFile, 'const of = 12; const frame = JSON.parse(\'{"shader":2}\'); const out = of / frame.shader / 2;', [E], {}],
    // M9: 浏览器协议相对 // URL 导入按网络包名判定，不误归为仓库路径
    [evalFile, "import '//esm.sh/three@0.170.0'", [E], {}],
    [evalFile, "import '//esm.sh/lodash@4'", [], {}],
  ];
  for (const options of [{}, { python: false }]) {
    for (const [file, source, rules, extra] of cases) {
      withReviewFixture({ ...valueModule, ...extra, [file]: source }, (root) => {
        const actual = checkArchitecture(root, options).problems.map((problem) => [problem.rule, problem.file]);
        assert.deepEqual(actual, rules.map((rule) => [rule, file]), `${JSON.stringify(options)} ${source}`);
      });
    }
  }
  if (pythonReady) {
    // M6: 仓库根存在常规包 statistics/__init__.py 时覆盖标准库应报白名单违例；仅存在命名空间目录 statistics/local.py 时走标准库放行
    withReviewFixture({ [apiPython]: 'import statistics', 'statistics/__init__.py': '' }, (root) => {
      const actual = checkArchitecture(root).problems.map((problem) => [problem.rule, problem.file]);
      assert.deepEqual(actual, [[W, apiPython]]);
    });
    withReviewFixture({ [apiPython]: 'import statistics', 'statistics/local.py': '' }, (root) => {
      const actual = checkArchitecture(root).problems.map((problem) => [problem.rule, problem.file]);
      assert.deepEqual(actual, []);
    });
  }
});

test('反例一：单文件 ≤ 600 行 ratchet 拦截超限新文件与超基线增长的老文件，测试和文档不计入，且不再依赖 size-budget.json', () => {
  withFixture(({ root, put }) => {
    // 删掉 size-budget.json 不阻断运行。
    rmSync(path.join(root, budgetFile), { force: true });
    assert.deepEqual(checkArchitecture(root).problems, []);

    // 测试文件与 Markdown 文档不计入源码行数。
    const largeTest = Array.from({ length: 700 }, (_, i) => `const testLine${i} = ${i};`).join('\n');
    const largeDoc = Array.from({ length: 700 }, (_, i) => `文档第 ${i} 行`).join('\n');
    put('beiming/kernel/eval/extra.test.mjs', largeTest);
    put('beiming/kernel/eval/NOTES.md', largeDoc);
    assert.deepEqual(checkArchitecture(root).problems, []);

    // 新建源码文件超过 600 行即判红（同时验证 CLI 非零退出码）。
    const over600 = Array.from({ length: 601 }, (_, i) => `export const step${i} = ${i};`).join('\n');
    put('core/foundation/oversize.mjs', over600);
    const problems = problemsFor(root, 'file-size-limit');
    assert.equal(problems.length, 1);
    assert.equal(problems[0].file, 'core/foundation/oversize.mjs');
    assert.match(problems[0].message, /601 行/);
    assert.match(problems[0].message, /600 行/);

    // 既有超限老文件在 ratchet 基线内通过，增长 1 行即判红。
    rmSync(path.join(root, 'core/foundation/oversize.mjs'));
    const legacy = 'beiming/api/legacy-big.mjs';
    const legacy620 = Array.from({ length: 620 }, (_, i) => `export const v${i} = ${i};`).join('\n');
    put(legacy, legacy620);
    assert.deepEqual(checkArchitecture(root, { legacyFileLineLimits: { [legacy]: 620 } }).problems, []);
    put(legacy, `${legacy620}\nexport const v620 = 620;`);
    const grown = checkArchitecture(root, { legacyFileLineLimits: { [legacy]: 620 } });
    assert.equal(grown.ok, false);
    assert.ok(grown.problems.some((p) => p.rule === 'file-size-limit' && p.file === legacy && /621 行/.test(p.message)));
  });
});

test('单文件行数守卫只统计 Git 跟踪文件：未跟踪生成文件与软链接不计入，LF/CRLF 与末尾换行计数一致，Git 不可用时报错退出', () => {
  withFixture(({ root, put, track }) => {
    // .gitignore 忽略的生成文件与普通未跟踪源码都不计入行数守卫。
    put('.gitignore', 'beiming/**/out/\n');
    const hugeGenerated = Array.from({ length: 700 }, (_, i) => `export const gen${i} = ${i};`).join('\n');
    put('beiming/kernel/eval/out/generated.mjs', hugeGenerated, { track: false });
    put('beiming/kernel/eval/untracked.mjs', hugeGenerated, { track: false });
    assert.deepEqual(checkArchitecture(root).problems, []);

    // 软链接（无论是否被 Git 跟踪）一律不计入。
    put('engine/big-target.mjs', hugeGenerated);
    const trackedLink = 'beiming/kernel/eval/linked.mjs';
    symlinkSync(path.join(root, 'engine/big-target.mjs'), path.join(root, trackedLink));
    track(trackedLink);
    const untrackedLink = 'beiming/kernel/eval/untracked-link.mjs';
    symlinkSync(path.join(root, 'engine/big-target.mjs'), path.join(root, untrackedLink));
    assert.deepEqual(checkArchitecture(root).problems, []);

    // LF / CRLF、有无末尾换行：5 行内容在四种格式下均计为 5 行（maxFileLines: 5 通过；6 行触发超限）。
    const fiveLines = ['export const a = 1;', 'export const b = 2;', 'export const c = 3;', 'export const d = 4;', 'export const e = 5;'];
    for (const [label, content] of [
      ['LF 无末尾换行', fiveLines.join('\n')],
      ['LF 有末尾换行', `${fiveLines.join('\n')}\n`],
      ['CRLF 无末尾换行', fiveLines.join('\r\n')],
      ['CRLF 有末尾换行', `${fiveLines.join('\r\n')}\r\n`],
    ]) {
      put('beiming/kernel/eval/eol.mjs', content);
      assert.deepEqual(checkArchitecture(root, { maxFileLines: 5 }).problems, [], `${label} 应计为 5 行且不超限`);

      const sixContent = content.includes('\r\n')
        ? (content.endsWith('\r\n') ? `${content}export const f = 6;\r\n` : `${content}\r\nexport const f = 6;`)
        : (content.endsWith('\n') ? `${content}export const f = 6;\n` : `${content}\nexport const f = 6;`);
      put('beiming/kernel/eval/eol.mjs', sixContent);
      const over = checkArchitecture(root, { maxFileLines: 5 });
      assert.equal(over.ok, false, label);
      assert.ok(over.problems.some((p) => p.rule === 'file-size-limit' && /6 行/.test(p.message)), label);
    }

    // Git 不可用时报错，不静默回退成遍历目录。
    put('beiming/kernel/eval/eol.mjs', fiveLines.join('\n'));
    const noGit = checkArchitecture(root, { git: 'beiming-nonexistent-git-command' });
    assert.equal(noGit.ok, false);
    assert.ok(noGit.problems.some((p) => p.rule === 'file-size-limit' && /git ls-files/.test(p.message)));
  });

  // 非 Git 目录经 CLI 执行时报错退出（非零退出码），不回退目录遍历。
  const nonGitRoot = mkdtempSync(path.join(os.tmpdir(), 'beiming-guard-nogit-'));
  try {
    mkdirSync(path.join(nonGitRoot, 'beiming/kernel/contracts/ownership'), { recursive: true });
    mkdirSync(path.join(nonGitRoot, 'beiming/kernel/eval'), { recursive: true });
    mkdirSync(path.join(nonGitRoot, 'beiming/api'), { recursive: true });
    mkdirSync(path.join(nonGitRoot, 'beiming/sources/core'), { recursive: true });
    writeFileSync(path.join(nonGitRoot, tableFile), JSON.stringify({ entries: registered.map((entry) => ({ path: entry })) }));
    const cliRun = spawnSync(process.execPath, [guardFile, '--root', nonGitRoot, '--json'], { encoding: 'utf8', env: cleanGitEnv() });
    assert.equal(cliRun.status, 1);
    const parsed = JSON.parse(cliRun.stdout);
    assert.equal(parsed.ok, false);
    assert.ok(parsed.problems.some((p) => p.rule === 'file-size-limit' && /git ls-files/.test(p.message)));
  } finally {
    rmSync(nonGitRoot, { recursive: true, force: true });
  }
});

test('反例二：求值核只拦实际字段读写与契约键，普通变量名、函数名与非整词不误报', () => {
  withFixture(({ root, put }) => {
    put('beiming/kernel/eval/clean.mjs', [
      '// albedo metallic emission light intensity',
      '/* pointLight surfaceMaterial roughness */',
      "const status = 'invalid flight or settling interval';",
      "const text = 'albedo';",
      'const re = /light/;',
      'const lightweight = 1;',
      'const pulseIntensity = 2;',
      'export function flightPriority(radial) { return radial + lightweight + pulseIntensity; }',
      'export function pulseIntensityScale(material) { const { ok: pulseIntensityAlias, ...lightRest } = material; return { lightweight: true, value: pulseIntensityAlias ? pulseIntensity : lightweight, ...lightRest }; }',
      'const propCheck = (obj) => obj.lightweight;',
    ].join('\n'));
    put('beiming/kernel/eval/clean.py', [
      '# albedo emission light',
      'lightweight = 1',
      'pulse_intensity = 2',
      'def light_helper(material, roughness=0):',
      '    items = {lightweight, pulse_intensity}',
      '    return len(items) + material + roughness',
    ].join('\n'));
    for (const options of [{}, { python: false }]) {
      assert.deepEqual(checkArchitecture(root, options).problems, [], JSON.stringify(options));
    }

    put('beiming/kernel/eval/bad.mjs', [
      'export function readContract(obj, x) {',
      '  const { albedo } = x;',
      '  const a = obj.emission;',
      "  const b = obj['material'];",
      '  const cfg = { roughness: 1, metallic: 0.5, pointLight: { intensity: 1.5 } };',
      '  return [albedo, a, b, cfg];',
      '}',
    ].join('\n'));
    put('beiming/kernel/eval/bad.py', [
      '# albedo emission light',
      'def sample(obj):',
      '    a = obj.emission',
      "    b = obj['roughness']",
      "    return {'metallic': 0.5, 'intensity': 2.0, 'light': a, 'light_dir': b}",
    ].join('\n'));

    for (const options of [{}, { python: false }]) {
      const problems = checkArchitecture(root, options).problems;
      assert.ok(problems.length > 0);
      assert.ok(problems.every((p) => p.rule === 'eval-pure'));
      for (const expected of ['albedo', 'emission', 'material', 'roughness', 'metallic', 'pointLight', 'intensity', 'light_dir', 'light']) {
        assert.ok(problems.some((p) => p.message.endsWith(`（${expected}）`)), `${JSON.stringify(options)} missing ${expected}`);
      }
    }
  });
});

test('反例三：求值核欠账清单只许缩短，不得变长或新增项', () => {
  withFixture(({ root, put, setSizeBudget }) => {
    // 默认空基线下，向欠账清单写入任何项即判红（同时验证 CLI）。
    const grown = defaultBudgetFor(registered, [
      { file: 'beiming/kernel/eval/frame.mjs', field: 'albedo' },
    ]);
    setSizeBudget(grown);
    const cliRun = spawnSync(process.execPath, [guardFile, '--root', root, '--json'], { encoding: 'utf8' });
    assert.equal(cliRun.status, 1);
    const cliResult = JSON.parse(cliRun.stdout);
    assert.equal(cliResult.ok, false);
    assert.ok(cliResult.problems.some((p) => p.rule === 'eval-debt-growth'));

    // 在非空历史基线下：维持或缩短通过，变长或换入新项判红。
    const legacyFile = 'beiming/kernel/eval/legacy.mjs';
    const baseline = [{ file: legacyFile, field: 'material' }];
    put(legacyFile, 'export const spec = { material: 1 };\n');

    setSizeBudget(defaultBudgetFor(registered, baseline));
    assert.deepEqual(checkArchitecture(root, { evalFieldDebtBaseline: baseline }).problems, []);

    put(legacyFile, 'export const spec = { factor: 1 };\n');
    setSizeBudget(defaultBudgetFor(registered, []));
    assert.deepEqual(checkArchitecture(root, { evalFieldDebtBaseline: baseline }).problems, []);

    put(legacyFile, 'export const spec = { material: 1, albedo: 2 };\n');
    setSizeBudget(defaultBudgetFor(registered, [
      { file: legacyFile, field: 'material' },
      { file: legacyFile, field: 'albedo' },
    ]));
    const expanded = checkArchitecture(root, { evalFieldDebtBaseline: baseline });
    assert.equal(expanded.ok, false);
    assert.ok(expanded.problems.some((p) => p.rule === 'eval-debt-growth'));

    setSizeBudget(defaultBudgetFor(registered, [
      { file: legacyFile, field: 'albedo' },
    ]));
    const replaced = checkArchitecture(root, { evalFieldDebtBaseline: baseline });
    assert.equal(replaced.ok, false);
    assert.ok(replaced.problems.some((p) => p.rule === 'eval-debt-growth'));
  });
});

test('5 层真 DAG 正向通过 + 过渡期 beiming/* 向下调用 core/* 与 packages/audio 放行', () => {
  withFixture(({ root, put }) => {
    put('core/foundation/config.mjs', 'export const env = process.env.NODE_ENV ?? "prod";\n');
    put('core/foundation/atomic-fs.mjs', "import { randomBytes } from 'node:crypto';\nexport const tmpName = (f) => `${f}.${randomBytes(8).toString('hex')}.tmp`;\n");
    put('core/kernel/time.mjs', "import { env } from '../foundation/config.mjs';\nexport const now = () => env;\n");
    put('core/backends/webgpu.mjs', "import { now } from '../kernel/time.mjs';\nexport const render = () => now();\n");
    put('packages/audio/loudness.mjs', "import { now } from '../../core/kernel/time.mjs';\nexport const measure = () => now();\n");
    put('core/comp/deliver.mjs', "import { render } from '../backends/webgpu.mjs';\nimport { measure } from '../../packages/audio/loudness.mjs';\nexport const deliver = () => [render(), measure()];\n");
    put('core/jobs/store.mjs', "import { deliver } from '../comp/deliver.mjs';\nexport const run = () => deliver();\n");
    put('core/api/index.mjs', "import { run } from '../jobs/store.mjs';\nexport const api = () => run();\n");
    // 过渡期允许 beiming/* 向下薄调用 core/* 与 packages/audio。
    put('beiming/api/compat.mjs', "export { api } from '../../core/api/index.mjs';\nexport { measure } from '../../packages/audio/loudness.mjs';\n");
    const run = spawnSync(process.execPath, [guardFile, '--root', root, '--json', '--release-oss'], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.deepEqual(JSON.parse(run.stdout).problems, []);
  });
});

test('core/media (L2) 定向放行：core/backends -> core/media 单向边通过 dag-layer', () => {
  withFixture(({ root, put }) => {
    put('core/media/geom/raw-mesh.mjs', 'export const mesh = 1;\n');
    put('core/backends/webgpu/three-bridge.mjs', "import { mesh } from '../../media/geom/raw-mesh.mjs';\nexport const bridge = mesh;\n");
    assert.deepEqual(checkArchitecture(root).problems, []);
  });
});

test('core/media (L2) 定向放行不扩散：反向与同级其余边仍被 dag-layer 拦截', () => {
  withFixture(({ root, put }) => {
    put('core/backends/caps.mjs', 'export const caps = 1;\n');
    put('core/media/geom/raw-mesh.mjs', 'export const mesh = 1;\n');
    put('core/media/geom/bad.mjs', "import { caps } from '../../backends/caps.mjs';\nexport const bad = caps;\n");
    put('core/kernel/k.mjs', "import { mesh } from '../media/geom/raw-mesh.mjs';\nexport const k = mesh;\n");
    put('packages/audio/a.mjs', "import { mesh } from '../../core/media/geom/raw-mesh.mjs';\nexport const a = mesh;\n");
    put('core/media/geom/rev.mjs', "import { a } from '../../../packages/audio/a.mjs';\nexport const rev = a;\n");
    const result = checkArchitecture(root);
    assert.equal(result.ok, false);
    for (const file of ['core/media/geom/bad.mjs', 'core/kernel/k.mjs', 'packages/audio/a.mjs', 'core/media/geom/rev.mjs']) {
      assert.ok(result.problems.some((p) => p.rule === 'dag-layer' && p.file === file), `${file} 应报 dag-layer：${JSON.stringify(result.problems)}`);
    }
    assert.match(result.problems.find((p) => p.rule === 'dag-layer' && p.file === 'core/media/geom/bad.mjs').message, /core\/media\(L2\) 禁止依赖 core\/backends\(L2\)/);
  });
});

test('负向变异一：注入循环依赖、跨层逆向依赖与 core/* 反向依赖 beiming/* 必返非零退出码', () => {
  // 1) core/comp <-> core/jobs 组件级环
  withFixture(({ root, put }) => {
    put('core/comp/a.mjs', "import { b } from '../jobs/b.mjs';\nexport const a = () => b();\n");
    put('core/jobs/b.mjs', "import { a } from '../comp/a.mjs';\nexport const b = () => a();\n");
    const run = spawnSync(process.execPath, [guardFile, '--root', root, '--json'], { encoding: 'utf8' });
    assert.notEqual(run.status, 0);
    const parsed = JSON.parse(run.stdout);
    assert.ok(parsed.problems.some((p) => p.rule === 'dag-cycle'));
  });

  // 2) 逆向跨层：core/foundation -> core/kernel & core/backends -> packages/audio
  withFixture(({ root, put }) => {
    put('core/foundation/a.mjs', "import { k } from '../kernel/k.mjs';\nexport const a = k;\n");
    put('core/kernel/k.mjs', 'export const k = 1;\n');
    put('core/backends/b.mjs', "import { m } from '../../packages/audio/m.mjs';\nexport const b = m;\n");
    put('packages/audio/m.mjs', 'export const m = 1;\n');
    const result = checkArchitecture(root);
    assert.equal(result.ok, false);
    assert.ok(result.problems.some((p) => p.rule === 'dag-layer' && p.file === 'core/foundation/a.mjs'));
    assert.ok(result.problems.some((p) => p.rule === 'dag-layer' && p.file === 'core/backends/b.mjs'));
  });

  // 3) core/* 反向依赖 beiming/* + 未登记层级目录 core/rogue
  withFixture(({ root, put }) => {
    put('core/kernel/rev.mjs', "import '../../beiming/api/public.mjs';\n");
    put('core/rogue/x.mjs', 'export const x = 1;\n');
    const result = checkArchitecture(root);
    assert.equal(result.ok, false);
    assert.ok(result.problems.some((p) => p.rule === 'dag-reverse-dep' && p.file === 'core/kernel/rev.mjs'));
    assert.ok(result.problems.some((p) => p.rule === 'dag-unknown-layer' && p.file === 'core/rogue'));
  });

  // 4) beiming/* 新增循环依赖环（非冻结债务）必拦截
  withFixture(({ root, put }) => {
    put('beiming/kernel/eval/cycle.mjs', "import '../../api/public.mjs';\n");
    const result = checkArchitecture(root);
    assert.equal(result.ok, false);
    assert.ok(result.problems.some((p) => p.rule === 'dag-cycle'));
  });
});

test('负向变异二：封禁 loadRepoModule 与未白名单动态 import 绕过，校验 nightly 最小静态边界', () => {
  withFixture(({ root, put }) => {
    put('tools/nightly/rebuild.mjs', "const loadRepoModule = (...s) => import(s.join('/'));\nexport const go = () => loadRepoModule('beiming', 'api', 'public.mjs');\n");
    const run = spawnSync(process.execPath, [guardFile, '--root', root, '--json'], { encoding: 'utf8' });
    assert.notEqual(run.status, 0);
    const parsed = JSON.parse(run.stdout);
    assert.ok(parsed.problems.some((p) => p.rule === 'no-dynamic-bypass' && p.file === 'tools/nightly/rebuild.mjs'));
  });

  withFixture(({ root, put }) => {
    put('core/kernel/dyn.mjs', 'export const load = (p) => import(p);\n');
    const result = checkArchitecture(root);
    assert.equal(result.ok, false);
    assert.ok(result.problems.some((p) => p.rule === 'no-dynamic-bypass' && p.file === 'core/kernel/dyn.mjs'));
  });

  // tools/nightly/rebuild.mjs 仅放行受审静态目标，引用未登记目标仍报 no-reverse-import
  withFixture(({ root, put }) => {
    put('beiming/kernel/eval/input.mjs', 'export const ok = 1;\n');
    put('tools/nightly/rebuild.mjs', "export { ok } from '../../beiming/kernel/eval/input.mjs';\n");
    assert.deepEqual(checkArchitecture(root).problems, []);

    put('tools/nightly/rebuild.mjs', "export * from '../../beiming/api/public.mjs';\n");
    const bad = checkArchitecture(root);
    assert.equal(bad.ok, false);
    assert.ok(bad.problems.some((p) => p.rule === 'no-reverse-import' && p.file === 'tools/nightly/rebuild.mjs'));
  });
});

test('负向变异三：注入硬编码 ${f}.tmp 与非 config.mjs 直读 process.env 必返非零退出码', () => {
  withFixture(({ root, put }) => {
    put('core/foundation/bad-tmp.mjs', 'export const write = (f) => `${f}.tmp`;\n');
    const run = spawnSync(process.execPath, [guardFile, '--root', root, '--json'], { encoding: 'utf8' });
    assert.notEqual(run.status, 0);
    const parsed = JSON.parse(run.stdout);
    assert.ok(parsed.problems.some((p) => p.rule === 'no-fixed-tmp' && p.file === 'core/foundation/bad-tmp.mjs'));
  });

  withFixture(({ root, put }) => {
    put('core/kernel/bad-env.mjs', 'export const mode = process.env.BM_MODE;\n');
    const run = spawnSync(process.execPath, [guardFile, '--root', root, '--json'], { encoding: 'utf8' });
    assert.notEqual(run.status, 0);
    const parsed = JSON.parse(run.stdout);
    assert.ok(parsed.problems.some((p) => p.rule === 'no-direct-env' && p.file === 'core/kernel/bad-env.mjs'));
  });
});

test('负向变异四：--release-oss 注入闭源仓名、宿主机路径、私有内网 IP、FSL 源码均必返非零，且不误伤 docs/ 与归档区', () => {
  withFixture(({ root, put }) => {
    // 历史文档与只读归档区不误伤
    const fakePath = ['/', 'Users', '/', 'alice', '/', 'repo'].join('');
    const fakeIp = ['192', '168', '10', '42'].join('.');
    const fakeFsl = ['FSL', '-1.1-ALv2'].join('');
    const fakeClosed = ['beiming', '-', 'private'].join('');
    const fakeRaea = ['RAEA', '_BIN'].join('');

    put('docs/decisions/example.md', `${fakeFsl} ${fakePath} ${fakeIp}\n`);
    put('cases/source/old/a.js', `export const x = "${fakePath}";\n`);
    const clean = spawnSync(process.execPath, [guardFile, '--root', root, '--json', '--release-oss'], { encoding: 'utf8' });
    assert.equal(clean.status, 0, clean.stdout + clean.stderr);

    // 注入 4 类发版泄密词到 core/ 与 packages/
    put('core/foundation/leak-closed.mjs', `export const repo = "${fakeClosed}";\n`);
    put('core/kernel/leak-path.mjs', `export const dir = "${fakePath}";\n`);
    put('core/comp/leak-ip.mjs', `export const host = "http://${fakeIp}:8080";\n`);
    put('packages/audio/leak-fsl.mjs', `// ${fakeFsl}\nexport const bin = "${fakeRaea}";\n`);

    const run = spawnSync(process.execPath, [guardFile, '--root', root, '--json', '--release-oss'], { encoding: 'utf8' });
    assert.notEqual(run.status, 0);
    const parsed = JSON.parse(run.stdout);
    assert.equal(parsed.ok, false);
    const rules = new Set(parsed.problems.map((p) => p.rule));
    assert.ok(rules.has('oss-closed-source'), JSON.stringify(parsed.problems));
    assert.ok(rules.has('oss-host-path'), JSON.stringify(parsed.problems));
    assert.ok(rules.has('oss-private-ip'), JSON.stringify(parsed.problems));
    assert.ok(rules.has('oss-fsl-boundary'), JSON.stringify(parsed.problems));
  });
});

test('P1-5 回归：atomic-fs 的随机后缀辅助函数与强校验豁免不再误杀，其他文件的固定 ${file}.tmp 照常拦截', () => {
  // 正例：PR #2 的 atomicTempPath = 「随机后缀辅助函数 + 模板拼接」，且文件自身带随机源与 'wx' 独占打开标志。
  withFixture(({ root, put }) => {
    put('core/foundation/atomic-fs.mjs', [
      "import { randomBytes } from 'node:crypto';",
      "import { openSync } from 'node:fs';",
      "const suffix = () => randomBytes(8).toString('hex');",
      'export const atomicTempPath = (file) => `${file}.${suffix()}.tmp`;',
      "export const openExclusive = (p) => openSync(p, 'wx');",
    ].join('\n'));
    // 同样的辅助函数形状放在别的文件里也必须放行（靠同文件辅助函数追踪，不靠文件名白名单）。
    put('core/foundation/other-tmp.mjs', [
      "import { randomBytes } from 'node:crypto';",
      'const randomSuffix = () => randomBytes(6).toString("hex");',
      'export const tempOf = (f) => `${f}.${randomSuffix()}.tmp`;',
    ].join('\n'));
    assert.deepEqual(checkArchitecture(root).problems.filter((p) => p.rule === 'no-fixed-tmp'), []);
  });

  // 反例一：其它文件里的固定 ${f}.tmp 照常精准拦截。
  withFixture(({ root, put }) => {
    put('core/foundation/bad-tmp.mjs', 'export const write = (f) => `${f}.tmp`;\n');
    const problems = checkArchitecture(root).problems.filter((p) => p.rule === 'no-fixed-tmp');
    assert.deepEqual(problems.map((p) => p.file), ['core/foundation/bad-tmp.mjs']);
  });

  // 反例二：强校验不过（既无随机源也无 'wx'）时 atomic-fs.mjs 自己也不豁免。
  withFixture(({ root, put }) => {
    put('core/foundation/atomic-fs.mjs', 'export const atomicTempPath = (file) => `${file}.tmp`;\n');
    const problems = checkArchitecture(root).problems.filter((p) => p.rule === 'no-fixed-tmp');
    assert.deepEqual(problems.map((p) => p.file), ['core/foundation/atomic-fs.mjs']);
  });
});

test('P1-6 回归：--release-oss 只扫 Git 跟踪文件，.gitignore 下的 target/ 产物不再触发 oss-host-path', () => {
  withFixture(({ root, put }) => {
    const fakePath = ['/', 'Users', '/', 'alice', '/', 'repo'].join('');
    put('.gitignore', 'target/\nout/\n');
    // cargo check --all-targets 的产物：未跟踪且被 .gitignore 忽略。
    put('core/foundation/target/debug/leak.mjs', `export const dir = "${fakePath}";\n`, { track: false });
    put('packages/audio/out/leak.mjs', `export const dir = "${fakePath}";\n`, { track: false });
    const clean = spawnSync(process.execPath, [guardFile, '--root', root, '--json', '--release-oss'], { encoding: 'utf8' });
    assert.equal(clean.status, 0, clean.stdout + clean.stderr);
    assert.deepEqual(JSON.parse(clean.stdout).problems, []);

    // 已跟踪文件里的同类路径照常拦截。
    put('core/kernel/leak-path.mjs', `export const dir = "${fakePath}";\n`);
    const run = spawnSync(process.execPath, [guardFile, '--root', root, '--json', '--release-oss'], { encoding: 'utf8' });
    assert.notEqual(run.status, 0);
    const parsed = JSON.parse(run.stdout);
    assert.ok(parsed.problems.some((p) => p.rule === 'oss-host-path' && p.file === 'core/kernel/leak-path.mjs'), JSON.stringify(parsed.problems));
  });
});

test('P2 回归：Windows 盘符（双反斜杠 / 小写）、packages/* 直读环境变量、node:process env 导入、globalThis.process 与 core 根游离文件', () => {
  // P2-1：双反斜杠与小写盘符都要拦。
  withFixture(({ root, put }) => {
    const doubleBackslash = ['C:', '\\\\', 'Users', '\\\\', 'alice'].join('');
    const lowerCase = ['c:', '\\', 'users', '\\', 'bob'].join('');
    put('core/foundation/win-a.mjs', `export const a = "${doubleBackslash}";\n`);
    put('core/foundation/win-b.mjs', `export const b = "${lowerCase}";\n`);
    const run = spawnSync(process.execPath, [guardFile, '--root', root, '--json', '--release-oss'], { encoding: 'utf8' });
    assert.notEqual(run.status, 0);
    const parsed = JSON.parse(run.stdout);
    assert.ok(parsed.problems.some((p) => p.rule === 'oss-host-path' && p.file === 'core/foundation/win-a.mjs'), JSON.stringify(parsed.problems));
    assert.ok(parsed.problems.some((p) => p.rule === 'oss-host-path' && p.file === 'core/foundation/win-b.mjs'), JSON.stringify(parsed.problems));
  });

  // P2-3：packages/* 同样禁直读 process.env；node:process 的 env 导入与 globalThis.process.env 也拦。
  withFixture(({ root, put }) => {
    put('packages/audio/env-a.mjs', 'export const mode = process.env.BM_MODE;\n');
    put('packages/audio/env-b.mjs', "import { env } from 'node:process';\nexport const mode = env.BM_MODE;\n");
    put('core/kernel/env-c.mjs', 'export const mode = globalThis.process.env.BM_MODE;\n');
    const result = checkArchitecture(root);
    assert.equal(result.ok, false);
    for (const file of ['packages/audio/env-a.mjs', 'packages/audio/env-b.mjs', 'core/kernel/env-c.mjs']) {
      assert.ok(result.problems.some((p) => p.rule === 'no-direct-env' && p.file === file), `${file} 应报 no-direct-env：${JSON.stringify(result.problems)}`);
    }
  });

  // P2-4：core/ 与 packages/ 根目录直放游离源码文件必报错。
  withFixture(({ root, put }) => {
    put('core/stray.mjs', 'export const stray = 1;\n');
    put('packages/stray.mjs', 'export const stray = 1;\n');
    const result = checkArchitecture(root);
    assert.equal(result.ok, false);
    assert.ok(result.problems.some((p) => p.rule === 'dag-stray-file' && p.file === 'core/stray.mjs'), JSON.stringify(result.problems));
    assert.ok(result.problems.some((p) => p.rule === 'dag-stray-file' && p.file === 'packages/stray.mjs'), JSON.stringify(result.problems));
  });

  // P2-4：size-budget.json 损坏必须显式报错，不静默放行。
  withFixture(({ root, put, setSizeBudget }) => {
    setSizeBudget({ format: 'beiming-size-budget/0.1', components: {} });
    put(budgetFile, '{ 这不是合法 JSON');
    const result = checkArchitecture(root);
    assert.equal(result.ok, false);
    assert.ok(result.problems.some((p) => p.rule === 'eval-debt-growth' && p.file === budgetFile), JSON.stringify(result.problems));
  });
});

test('R3 负向变异一（P1-4）：staticRepoPathImport 仅限 tools/nightly/rebuild.mjs，core/* 与路径穿越一律 exit 1 拦截', () => {
  // 1) core/foundation/ 注入路径穿越 import(pathToFileURL(path.join(REPO, '../work.mjs')).href) 必返回 exit 1
  withFixture(({ root, put }) => {
    put('core/foundation/bypass-up.mjs', [
      "import path from 'node:path';",
      "import { pathToFileURL } from 'node:url';",
      "const REPO = process.cwd();",
      "export const load = () => import(pathToFileURL(path.join(REPO, '../work.mjs')).href);",
    ].join('\n'));
    const run = spawnSync(process.execPath, [guardFile, '--root', root, '--json'], { encoding: 'utf8' });
    assert.equal(run.status, 1, run.stdout + run.stderr);
    const parsed = JSON.parse(run.stdout);
    assert.ok(parsed.problems.some((p) => p.rule === 'no-dynamic-bypass' && p.file === 'core/foundation/bypass-up.mjs'), JSON.stringify(parsed.problems));
  });

  // 2) core/foundation/ 注入同层任意 REPO 目标同样必返回 exit 1 拦截（绝不允许借 staticRepoPathImport 绕过）
  withFixture(({ root, put }) => {
    put('core/foundation/helper.mjs', 'export const ok = 1;\n');
    put('core/foundation/bypass-same.mjs', [
      "import path from 'node:path';",
      "import { pathToFileURL } from 'node:url';",
      "const REPO = '.';",
      "export const load = () => import(pathToFileURL(path.join(REPO, 'core/foundation/helper.mjs')).href);",
    ].join('\n'));
    const run = spawnSync(process.execPath, [guardFile, '--root', root, '--json'], { encoding: 'utf8' });
    assert.equal(run.status, 1, run.stdout + run.stderr);
    const parsed = JSON.parse(run.stdout);
    assert.ok(parsed.problems.some((p) => p.rule === 'no-dynamic-bypass' && p.file === 'core/foundation/bypass-same.mjs'), JSON.stringify(parsed.problems));
  });

  // 3) 即使在 tools/nightly/rebuild.mjs 里，路径穿越（..）或越出仓库根目标也必须显式报错 exit 1
  withFixture(({ root, put }) => {
    put('tools/nightly/rebuild.mjs', [
      "import path from 'node:path';",
      "import { pathToFileURL } from 'node:url';",
      "const REPO = '.';",
      "export const load = () => import(pathToFileURL(path.join(REPO, '../work.mjs')).href);",
    ].join('\n'));
    const run = spawnSync(process.execPath, [guardFile, '--root', root, '--json'], { encoding: 'utf8' });
    assert.equal(run.status, 1, run.stdout + run.stderr);
    const parsed = JSON.parse(run.stdout);
    assert.ok(parsed.problems.some((p) => p.rule === 'no-dynamic-bypass' && p.file === 'tools/nightly/rebuild.mjs'), JSON.stringify(parsed.problems));
  });

  // 4) 正向对照：tools/nightly/rebuild.mjs 引用受审静态目标放行
  withFixture(({ root, put }) => {
    put('beiming/kernel/eval/input.mjs', 'export const ok = 1;\n');
    put('tools/nightly/rebuild.mjs', [
      "import path from 'node:path';",
      "import { pathToFileURL } from 'node:url';",
      "const REPO = '.';",
      "export const load = () => import(pathToFileURL(path.join(REPO, 'beiming/kernel/eval/input.mjs')).href);",
    ].join('\n'));
    const run = spawnSync(process.execPath, [guardFile, '--root', root, '--json'], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stdout + run.stderr);
  });
});

test('R3 负向变异二（P1-3 / M1A）：findFunctionBody 精确配对闭合 }，后文 randomUUID() 不得洗白前文静态 helper 与 atomic-fs 固定 .tmp', () => {
  // M1A 复现：前文静态函数 fixedTag() + `${f}.${fixedTag()}.tmp` + 后文 randomUUID() 必须返回 exit 1
  withFixture(({ root, put }) => {
    put('core/foundation/m1a.mjs', [
      "import { randomUUID } from 'node:crypto';",
      "function fixedTag() { return 'static'; }",
      'export const badTmp = (f) => `${f}.${fixedTag()}.tmp`;',
      'export const later = () => randomUUID();',
    ].join('\n'));
    const run = spawnSync(process.execPath, [guardFile, '--root', root, '--json'], { encoding: 'utf8' });
    assert.equal(run.status, 1, run.stdout + run.stderr);
    const parsed = JSON.parse(run.stdout);
    assert.ok(parsed.problems.some((p) => p.rule === 'no-fixed-tmp' && p.file === 'core/foundation/m1a.mjs'), JSON.stringify(parsed.problems));
  });

  // 同文件无分号箭头函数同样不得吞并后文 randomUUID()
  withFixture(({ root, put }) => {
    put('core/foundation/m1a-arrow.mjs', [
      "import { randomUUID } from 'node:crypto';",
      "const fixedTag = () => 'static'",
      'export const badTmp = (f) => `${f}.${fixedTag()}.tmp`',
      'export const later = () => randomUUID();',
    ].join('\n'));
    const result = checkArchitecture(root);
    assert.equal(result.ok, false);
    assert.ok(result.problems.some((p) => p.rule === 'no-fixed-tmp' && p.file === 'core/foundation/m1a-arrow.mjs'), JSON.stringify(result.problems));
  });

  // atomic-fs.mjs 中合法随机后缀模板通过，但同文件另一处固定 ${file}.tmp 仍必须精准拦截
  withFixture(({ root, put }) => {
    put('core/foundation/atomic-fs.mjs', [
      "import { randomBytes } from 'node:crypto';",
      "import { openSync } from 'node:fs';",
      "const suffix = () => randomBytes(8).toString('hex');",
      'export const atomicTempPath = (file) => `${file}.${suffix()}.tmp`;',
      'export const leakedFixed = (file) => `${file}.tmp`;',
      "export const openExclusive = (p) => openSync(p, 'wx');",
    ].join('\n'));
    const problems = checkArchitecture(root).problems.filter((p) => p.rule === 'no-fixed-tmp');
    assert.deepEqual(problems.map((p) => p.file), ['core/foundation/atomic-fs.mjs']);
  });
});

test('no-fixed-tmp recognizes leading continuation after postfix and string operands', () => {
  withFixture(({ root, put }) => {
    for (const [name, expr] of [['postfix', 'seq++'], ['string', "seq + '+'"]]) {
      put(`core/foundation/${name}.mjs`, [
        "import { randomUUID } from 'node:crypto';",
        `const suffix = (seq) => ${expr}`,
        '+ randomUUID();',
        'export const temp = (file) => `${file}.${suffix(1)}.tmp`;',
      ].join('\n'));
    }
    put('core/foundation/fixed.mjs', 'export const temp = (file) => `${file}.tmp`;');
    assert.deepEqual(problemsFor(root, 'no-fixed-tmp').map(problem => problem.file), ['core/foundation/fixed.mjs']);
  });
});

test('EXP-PR9-P2-1：跨行前缀 ++ / -- 是下一条语句，不得把 randomUUID 吞进普通箭头函数体', () => {
  for (const operator of ['++', '--']) {
    withFixture(({ root, put }) => {
      put('core/foundation/prefix-update.mjs', [
        "import { randomUUID } from 'node:crypto';",
        'let counter = 0;',
        'const fixedTag = (seq) => seq',
        `${operator}counter + randomUUID();`,
        'export const badTmp = (f) => `${f}.${fixedTag(1)}.tmp`;',
      ].join('\n'));
      const problems = problemsFor(root, 'no-fixed-tmp');
      assert.ok(problems.some((problem) => problem.file === 'core/foundation/prefix-update.mjs'), JSON.stringify(problems));
    });
  }
});

test('R4 负向变异（P2-1）：后缀 ++ 结束的无分号箭头函数不得吞并后文 randomUUID()，固定 .tmp 仍被 no-fixed-tmp 拦截', () => {
  withFixture(({ root, put }) => {
    put('core/foundation/postfix-increment.mjs', [
      "import { randomUUID } from 'node:crypto';",
      'const fixedTag = (seq) => seq++',
      'console.log(randomUUID());',
      'export const badTmp = (f) => `${f}.${fixedTag(1)}.tmp`',
    ].join('\n'));
    const result = checkArchitecture(root);
    assert.equal(result.ok, false);
    assert.ok(result.problems.some((p) => p.rule === 'no-fixed-tmp' && p.file === 'core/foundation/postfix-increment.mjs'), JSON.stringify(result.problems));
  });
});

test('R3 负向变异三（P2-2 / P2-4 / P2-6 / P3-3）：env 三种绕过、符号链接父目录、环样本过滤债务边、OSS 日志不回显原串', () => {
  // P2-4：三种 env 绕过形态全部拦截，且不误伤 const { argv } = process
  withFixture(({ root, put }) => {
    put('core/kernel/env-bare-process.mjs', "import { env } from 'process';\nexport const x = env.BM_MODE;\n");
    put('core/kernel/env-ns.mjs', "import * as proc from 'node:process';\nexport const x = proc.env.BM_MODE;\n");
    put('packages/audio/env-destructure.mjs', 'const { env } = process;\nexport const x = env.BM_MODE;\n');
    put('core/kernel/argv-only.mjs', 'const { argv } = process;\nexport const x = argv;\n');
    const result = checkArchitecture(root);
    assert.equal(result.ok, false);
    for (const file of ['core/kernel/env-bare-process.mjs', 'core/kernel/env-ns.mjs', 'packages/audio/env-destructure.mjs']) {
      assert.ok(result.problems.some((p) => p.rule === 'no-direct-env' && p.file === file), `${file} 应报 no-direct-env：${JSON.stringify(result.problems)}`);
    }
    assert.ok(!result.problems.some((p) => p.file === 'core/kernel/argv-only.mjs'), JSON.stringify(result.problems));
  });

  // P2-2 + P3-3：trackedReleaseFiles 跳过符号链接父目录；OSS 日志只报行号不回显敏感原串
  withFixture(({ root, put }) => {
    const fakePath = ['/', 'Users', '/', 'secret-alice', '/', 'repo'].join('');
    const fakeIp = ['192', '168', '99', '77'].join('.');
    put('core/kernel/leak.mjs', `// line 1\nexport const dir = "${fakePath}";\nexport const ip = "${fakeIp}";\n`);
    const extDir = mkdtempSync(path.join(os.tmpdir(), 'beiming-oss-ext-'));
    try {
      writeFileSync(path.join(extDir, 'ext.mjs'), `export const leak = "${fakePath}";\n`);
      symlinkSync(extDir, path.join(root, 'core/kernel/linked-dir'), process.platform === 'win32' ? 'junction' : 'dir');
      const run = spawnSync(process.execPath, [guardFile, '--root', root, '--json', '--release-oss'], { encoding: 'utf8' });
      assert.equal(run.status, 1, run.stdout + run.stderr);
      const parsed = JSON.parse(run.stdout);
      const hostProblem = parsed.problems.find((p) => p.rule === 'oss-host-path' && p.file === 'core/kernel/leak.mjs');
      const ipProblem = parsed.problems.find((p) => p.rule === 'oss-private-ip' && p.file === 'core/kernel/leak.mjs');
      assert.ok(hostProblem, JSON.stringify(parsed.problems));
      assert.ok(ipProblem, JSON.stringify(parsed.problems));
      assert.match(hostProblem.message, /第 2 行/);
      assert.match(ipProblem.message, /第 3 行/);
      assert.ok(!hostProblem.message.includes('secret-alice'), `不应回显敏感路径片段：${hostProblem.message}`);
      assert.ok(!ipProblem.message.includes(fakeIp), `不应回显敏感内网 IP：${ipProblem.message}`);
      assert.ok(!parsed.problems.some((p) => p.file.includes('linked-dir')), JSON.stringify(parsed.problems));
    } finally {
      rmSync(extDir, { recursive: true, force: true });
    }
  });

  // P2-6（Stage 3 清零锁定）：LEGACY_BEIMING_CYCLE_EDGE_DEBT 必须为空，任何 beiming/* 组件环（包括旧 debt 边 cards <-> sources/blender）均须被 dag-cycle 拦截
  withFixture(({ root, put, setOwnership, setSizeBudget }) => {
    const entries = [...registered, 'cards', 'sources/blender'];
    setOwnership(entries);
    setSizeBudget(defaultBudgetFor(entries));
    put('beiming/cards/debt.mjs', "import '../sources/blender/b.mjs';\nexport const d = 1;\n");
    put('beiming/sources/blender/b.mjs', "import '../../cards/debt.mjs';\nexport const b = 1;\n");
    const result = checkArchitecture(root);
    const cycles = result.problems.filter((p) => p.rule === 'dag-cycle');
    assert.equal(cycles.length, 1, JSON.stringify(result.problems));
    assert.match(cycles[0].message, /beiming\/cards <-> beiming\/sources\/blender/);
  });
});

test('Stage 3 锁定：LEGACY_BEIMING_CYCLE_EDGE_DEBT 已随 W4-R2 退役 host/offscreen 彻底归零（size === 0），原 11 条历史债边绝不再现', async () => {
  const { LEGACY_BEIMING_CYCLE_EDGE_DEBT } = await import('./guard.mjs');
  // 严格锁定空集合：W4-R2 退役 host/offscreen 后，最后的 cards -> host 兜底边（cards/_raster -> host/offscreen）
  // 已一并清除，连同 W2 各波清零的历史环边债，LEGACY_BEIMING_CYCLE_EDGE_DEBT 不得再保留任何边。
  assert.equal(
    LEGACY_BEIMING_CYCLE_EDGE_DEBT.size,
    0,
    '环边债务表必须彻底归零（W4-R2 退役 host/offscreen 后不得再保留任何 cards -> host 兜底边）',
  );
  // 原 11 条历史环边债已随 W2 各波（blender/assembly/chassis/fire-breath/api 等）清零，绝不再现，防止退化回填
  const clearedHistorically = [
    'beiming/sources/three->beiming/api',
    'beiming/cards->beiming/sources/blender',
    'beiming/cards->beiming/sources/three',
    'beiming/host->beiming/cards',
    'beiming/host->beiming/sources',
    'beiming/host->beiming/sources/three',
    'beiming/sources/blender->beiming/comp',
    'beiming/sources/blender->beiming/sources',
    'beiming/sources/core->beiming/comp',
    'beiming/kernel/conformance->beiming/host',
    'beiming/kernel/conformance->beiming/sources/blender',
  ];
  for (const cleared of clearedHistorically) {
    assert.ok(!LEGACY_BEIMING_CYCLE_EDGE_DEBT.has(cleared), `已清零的历史债边 ${cleared} 不得回填`);
  }
});

test('已提交的两个同目录文件在祖先变为仓外软链后均不参与扫描', () => {
  withFixture(({ root, put }) => {
    const files = ['core/linked/sub/a.mjs', 'core/linked/sub/b.mjs'];
    const fixturePath = ['/', 'Users', '/', 'fixture', '/', 'example'].join('');
    for (const file of files) put(file, `// ${fixturePath}\n${'// padding\n'.repeat(600)}`);
    runGit(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@users.noreply.github.com', 'commit', '-qm', 'Track both files']);
    const scan = () => checkArchitecture(root, { releaseOss: true }).problems;
    const before = scan();
    for (const rule of ['file-size-limit', 'oss-host-path']) {
      assert.deepEqual(before.filter((problem) => problem.rule === rule).map((problem) => problem.file).sort(), files);
    }
    const outside = mkdtempSync(path.join(os.tmpdir(), 'beiming-guard-outside-'));
    const linked = path.join(root, 'core/linked');
    const target = path.join(outside, 'linked');
    try {
      renameSync(linked, target);
      symlinkSync(target, linked, process.platform === 'win32' ? 'junction' : 'dir');
      assert.deepEqual(scan(), []);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

test('源码遍历与 OSS 回退遍历均跳过顶层软链目录', () => {
  withFixture(({ root }) => {
    const target = mkdtempSync(path.join(os.tmpdir(), 'beiming-guard-packages-'));
    try {
      mkdirSync(path.join(target, 'audio'));
      const fixturePath = ['/', 'Users', '/', 'fixture', '/', 'example'].join('');
      writeFileSync(path.join(target, 'audio/outside.mjs'), `export const dir = process.env.TEST || '${fixturePath}';\n`);
      symlinkSync(target, path.join(root, 'packages'), process.platform === 'win32' ? 'junction' : 'dir');
      assert.deepEqual(checkArchitecture(root, { releaseOss: true }).problems, []);
      const failClosed = checkArchitecture(root, { releaseOss: true, git: path.join(root, 'absent-git') });
      assert.deepEqual(failClosed.problems.map(({ rule, file }) => [rule, file]), [
        ['file-size-limit', 'beiming/kernel/guard.mjs'],
        ['oss-snapshot', 'beiming/kernel/guard.mjs'],
      ]);
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  });
});

test('release-oss 仅在非 Git 仓库时回退目录遍历且跳过软链；git 执行异常则显式报错不回退', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'beiming-guard-nogit-oss-'));
  const outside = mkdtempSync(path.join(os.tmpdir(), 'beiming-guard-outside-oss-'));
  try {
    mkdirSync(path.join(root, 'beiming/kernel/contracts/ownership'), { recursive: true });
    writeFileSync(path.join(root, tableFile), JSON.stringify({ entries: registered.map((entry) => ({ path: entry })) }));
    mkdirSync(path.join(outside, 'audio'));
    const fixturePath = ['/', 'Users', '/', 'fixture', '/', 'example'].join('');
    writeFileSync(path.join(outside, 'audio/outside.mjs'), `export const dir = process.env.TEST || '${fixturePath}';\n`);
    symlinkSync(outside, path.join(root, 'packages'), process.platform === 'win32' ? 'junction' : 'dir');
    const fallback = checkArchitecture(root, { releaseOss: true, python: false });
    assert.ok(!fallback.problems.some((problem) => problem.rule === 'oss-host-path'), '非 git 仓库的回退遍历不得扫描软链 packages 指向的内容');
    assert.ok(fallback.problems.some((problem) => problem.rule === 'file-size-limit'), '行数守卫在非 git 仓库仍应显式报错');
    assert.ok(!fallback.problems.some((problem) => problem.rule === 'oss-snapshot'), '非 git 仓库不应触发 OSS 快照 Fail-Closed');
    mkdirSync(path.join(root, '.git'));
    const brokenGit = checkArchitecture(root, { releaseOss: true, python: false, git: process.execPath });
    assert.ok(brokenGit.problems.some((problem) => problem.rule === 'oss-snapshot'), '有 .git 但 git 执行非零退出应 Fail-Closed，不得回退目录遍历');
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('无花括号箭头函数在顶层逗号及 ASI 处结束，多行随机后缀仍可用', () => {
  withFixture(({ root, put }) => {
    const useSuffix = 'export const bad = (f) => `${f}.${fixedTag()}.tmp`;';
    put('core/foundation/comma.mjs', `const fixedTag = () => 'static', later = () => randomUUID();\n${useSuffix}`);
    put('core/foundation/asi.mjs', `const fixedTag = () => 'static'\nconsole.log(randomUUID())\n${useSuffix}`);
    put('core/foundation/multiline.mjs', [
      "const fixedTag = () => 'tag' +",
      "  (['a', 'b'].join(',')",
      '    + randomUUID())',
      '  .toString();',
      useSuffix,
    ].join('\n'));
    put('core/foundation/atomic-fs.mjs', [
      'export function atomicTempSuffix() {',
      "  return `${process.pid}-${process.hrtime.bigint().toString(36)}-${randomBytes(6).toString('hex')}`;",
      '}',
      'export const atomicTempPath = (target) => path.join(path.dirname(target), `${path.basename(target)}.${atomicTempSuffix()}.tmp`);',
    ].join('\n'));
    assert.deepEqual(problemsFor(root, 'no-fixed-tmp').map(({ file }) => file).sort(), ['core/foundation/asi.mjs', 'core/foundation/comma.mjs']);
  });
});

test('EXP-PR11-P2-1：store/work/runtime/cli-shell 的 FIXED_TMP_DEBT 豁免已清零，重新引入 ${file}.tmp 必报 no-fixed-tmp 并 exit 1', () => {
  const files = ['beiming/api/store.mjs', 'beiming/api/work.mjs', 'beiming/api/runtime.mjs', 'beiming/api/cli-shell.mjs'];
  withFixture(({ root, put }) => {
    for (const file of files) put(file, 'export const write = (file) => `${file}.tmp`;\n');
    assert.deepEqual(problemsFor(root, 'no-fixed-tmp').map(({ file }) => file).sort(), [...files].sort());
    const run = spawnSync(process.execPath, [guardFile, '--root', root, '--json'], { encoding: 'utf8' });
    assert.equal(run.status, 1, run.stdout + run.stderr);
    const parsed = JSON.parse(run.stdout);
    for (const file of files) {
      assert.ok(parsed.problems.some((p) => p.rule === 'no-fixed-tmp' && p.file === file), `${file}：${JSON.stringify(parsed.problems)}`);
    }
  });
});

test('EXP-PR10-P2-1：运算符边界回归矩阵——词法相邻的 ++/-- 才是新行前缀更新，其余形态一律按二元续行接一元运算', () => {
  const header = ["import { randomUUID } from 'node:crypto';", 'let counter = 0;'];
  const use = 'export const badTmp = (f) => `${f}.${tag(1)}.tmp`;';
  // 正例：合法多行箭头表达式，tag 含随机源 -> 只剩哨兵 fixed.mjs 被拦。
  const continuations = [
    ['plus-prefix-update', ['const tag = (seq) => seq', '+ ++counter + randomUUID();']],
    ['plus-unary', ['const tag = (seq) => seq', '+ +counter + randomUUID();']],
    ['plus-blank-unary', ['const tag = (seq) => seq', '+', '+counter + randomUUID();']],
    ['postfix-then-plus', ['const tag = (seq) => seq++', '+ randomUUID();']],
    ['postfix-binary-then-prefix', ['const tag = (seq) => seq++ +', '++counter + randomUUID();']],
  ];
  withFixture(({ root, put }) => {
    for (const [name, lines] of continuations) put(`core/foundation/${name}.mjs`, [...header, ...lines, use].join('\n'));
    put('core/foundation/fixed.mjs', 'export const temp = (file) => `${file}.tmp`;');
    assert.deepEqual(problemsFor(root, 'no-fixed-tmp').map(({ file }) => file), ['core/foundation/fixed.mjs']);
  });
  // 反例：真正独立的次行语句必须截断箭头体，tag 不含随机源 -> 固定 .tmp 精准拦截。
  const statements = [
    ['postfix-prefix-update', ['const tag = (seq) => seq++', '++counter + randomUUID();']],
    ['bare-prefix-update', ['const tag = (seq) => seq', '++counter + randomUUID();']],
    ['postfix-word', ['const tag = (seq) => seq++', 'counter + randomUUID();']],
    ['bare-decrement', ['const tag = (seq) => seq', '--counter + randomUUID();']],
  ];
  for (const [name, lines] of statements) {
    withFixture(({ root, put }) => {
      put(`core/foundation/${name}.mjs`, [...header, ...lines, use].join('\n'));
      assert.deepEqual(problemsFor(root, 'no-fixed-tmp').map(({ file }) => file), [`core/foundation/${name}.mjs`]);
    });
  }
});

test('EXP-PR13-P2-1：无空格二元续行回归矩阵——`seq+` 换行不是后缀自增，箭头体必须续到语句边界（4 次复发修复）', () => {
  const header = ["import { randomUUID } from 'node:crypto';", 'let counter = 0;', 'const f = () => 1;'];
  const use = 'export const badTmp = (f2) => `${f2}.${tag(1)}.tmp`;';
  // 六组无空格二元续行：前一个 + / - 前面不是同号且相邻的符号，绝不能当成 postfix ++ / --。
  const continuations = [
    ['word-plus', ['const tag = (seq) => seq+', 'randomUUID();']],
    ['word-minus', ['const tag = (seq) => seq-', 'randomUUID();']],
    ['number-plus', ['const tag = (seq) => 1+', 'randomUUID();']],
    ['call-plus', ['const tag = (seq) => f()+', 'randomUUID();']],
    ['mixed-sign', ['const tag = (seq) => seq+-', 'randomUUID();']],
    ['plus-prefix-update', ['const tag = (seq) => seq+', '++counter + randomUUID();']],
  ];
  withFixture(({ root, put }) => {
    for (const [name, lines] of continuations) put(`core/foundation/${name}.mjs`, [...header, ...lines, use].join('\n'));
    put('core/foundation/fixed.mjs', 'export const temp = (file) => `${file}.tmp`;');
    // 全部六组都必须把 randomUUID 收进箭头体（tag 视作随机后缀 helper），只剩哨兵被拦。
    assert.deepEqual(problemsFor(root, 'no-fixed-tmp').map(({ file }) => file), ['core/foundation/fixed.mjs']);
  });
  // 零退化：真正的后缀 ++ / -- 仍然截断箭头体，固定 .tmp 依旧精准拦截。
  for (const [name, lines] of [
    ['real-postfix-plus', ['const tag = (seq) => seq++', 'randomUUID();']],
    ['real-postfix-minus', ['const tag = (seq) => seq--', 'randomUUID();']],
  ]) {
    withFixture(({ root, put }) => {
      put(`core/foundation/${name}.mjs`, [...header, ...lines, use].join('\n'));
      assert.deepEqual(problemsFor(root, 'no-fixed-tmp').map(({ file }) => file), [`core/foundation/${name}.mjs`]);
    });
  }
});

test('T2.5a：FIXED_TMP_DEBT 已彻底清零，chassis/fncheck 重新引入固定 .tmp 必报 no-fixed-tmp', () => {
  const files = ['beiming/sources/core/chassis/build.mjs', 'beiming/sources/core/fncheck/cycles/build.mjs'];
  withFixture(({ root, put }) => {
    for (const file of files) put(file, 'export const tmp = (bin) => `${bin}.${process.pid}.tmp`;\n');
    assert.deepEqual(problemsFor(root, 'no-fixed-tmp').map(({ file }) => file).sort(), [...files].sort());
  });
});
