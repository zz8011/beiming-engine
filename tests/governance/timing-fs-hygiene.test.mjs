// core.timing-fs-hygiene 治理测试：
//   - R3-P1-1：mock.timers 接收者链、解构、finally reset 撤销、enable 参数 fail-closed 与 watchdog 注释语义
//   - R3-P1-2：控制语句/块后接正则字面量不得吞行漏报
//   - R3-P1-3：含 _ / $ 标识符别名导入、可选链、命名空间、解构、全局对象与精确度正例
//   - R3-P1-4：1/2/3 跳 symlink 逃逸、循环/悬空 symlink、仓内合法 symlink 与不可读目录 fail-closed
//   - R2-P1-1：仓内 symlink 指向跳过目录/排除文件/豁免文件/非测试目标 fail-closed（含 CLI 非零退出）
//   - R2-P1-2：动态 await import()（含静态模板字面量）与内联 require('node:timers/promises'|'node:fs*') 解析与零误报
//   - R2-P1-3：node:perf_hooks / perf_hooks performance 绑定（命名/别名/命名空间/默认/动态 import/require）与自定义对象零误报
//   - Gate 7 负样本：基线缺失/损坏/重复键/非法路径、语法损坏文件、重复运行确定性、不可读文件、0 样本防护、棘轮增减
//   - 墙钟差值/边界断言、atomic-fs.mjs 豁免、CLI 端到端与本仓库自检
// 运行：node --test tests/governance/timing-fs-hygiene.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as acorn from 'acorn';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import { createContext } from '../../tools/repo-check/core/context.mjs';
import timingFsRule, { BASELINE_FILE, loadBaseline, parseAndScan } from '../../tools/repo-check/rules/core/timing-fs-hygiene.mjs';

const removeTempDir = dir => fsRetryRm(dir, { recursive: true, force: true });
function makeRepo(files) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bm-tfh-')));
  for (const [rel, body] of Object.entries(files)) {
    if (body == null) continue;
    const target = path.join(root, ...rel.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, body);
  }
  return { root, cleanup: () => removeTempDir(root) };
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CHECK = path.join(ROOT, 'tools/repo-check.mjs');
const toPosix = p => p.split(path.sep).join('/');
const baselineJson = (files = {}) => `${JSON.stringify({ schemaVersion: 1, rule: 'core.timing-fs-hygiene', files }, null, 2)}\n`;
const runRule = root => timingFsRule.run(createContext({ root }));
const errorsOf = findings => findings.filter(f => f.level === 'error');
const scan = (rel, source) => parseAndScan(rel, source, acorn);
const canTestPosixPerms = process.platform !== 'win32' && (typeof process.getuid !== 'function' || process.getuid() !== 0);

function recordSamples(group, count) {
  assert.ok(count > 0, `${group} 样本数必须 > 0（防空真）`);
  console.log(`[sample-count] ${group}=${count}`);
}

function makeTempDir(prefix = 'beiming-tfs-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function trySymlink(target, linkPath, t) {
  try {
    fs.symlinkSync(target, linkPath);
    return true;
  } catch (err) {
    if (process.platform === 'win32' && err.code === 'EPERM') {
      t.skip('win32 当前环境无符号链接创建权限');
      return false;
    }
    throw err;
  }
}

test('R3-P1-1：mock.timers 接收者链、解构、finally reset、enable 参数与 watchdog 注释', () => {
  const cases = [
    {
      name: 't.mock.timers.enable() 豁免同作用域定时调用',
      rel: 'tests/a.test.mjs',
      src: "import test from 'node:test';\ntest('ok', t => { t.mock.timers.enable(); setTimeout(() => {}, 10); });\n",
      timing: 0,
    },
    {
      name: '解构 mock 后 enable() 豁免同作用域定时调用',
      rel: 'tests/b.test.mjs',
      src: "import test from 'node:test';\ntest('ok', t => { const { mock } = t; mock.timers.enable(); setTimeout(() => {}, 10); });\n",
      timing: 0,
    },
    {
      name: '解构 timers 后 enable() 豁免同作用域定时调用',
      rel: 'tests/c.test.mjs',
      src: "import test from 'node:test';\ntest('ok', t => { const { timers } = t.mock; timers.enable(); setTimeout(() => {}, 10); });\n",
      timing: 0,
    },
    {
      name: 'finally 中 t.mock.timers.reset() 撤销外层豁免',
      rel: 'tests/d.test.mjs',
      src: "import test from 'node:test';\ntest('revoked', t => { t.mock.timers.enable(); try { setTimeout(() => {}, 1); } finally { t.mock.timers.reset(); } setTimeout(() => {}, 2); });\n",
      timing: 1,
    },
    {
      name: '解构 mock enable 后经 t.mock.timers.reset() 撤销',
      rel: 'tests/e.test.mjs',
      src: "import test from 'node:test';\ntest('revoked', t => { const { mock } = t; mock.timers.enable(); try { setTimeout(() => {}, 1); } finally { t.mock.timers.reset(); } setTimeout(() => {}, 2); });\n",
      timing: 1,
    },
    {
      name: 't.mock.timers.enable 后经 mock.timers.reset() 撤销',
      rel: 'tests/f.test.mjs',
      src: "import test from 'node:test';\ntest('revoked', t => { const { mock } = t; t.mock.timers.enable(); try { setTimeout(() => {}, 1); } finally { mock.timers.reset(); } setTimeout(() => {}, 2); });\n",
      timing: 1,
    },
    {
      name: '无花括号 if 分支里的 enable() 不授予外层豁免',
      rel: 'tests/g.test.mjs',
      src: "import test from 'node:test';\ntest('no-brace', t => { if (cond) t.mock.timers.enable(); setTimeout(() => {}, 10); });\n",
      timing: 1,
    },
    {
      name: '简洁箭头函数里的 enable() 不授予外层豁免',
      rel: 'tests/h.test.mjs',
      src: "import test from 'node:test';\ntest('arrow', t => { const fn = () => t.mock.timers.enable(); fn(); setTimeout(() => {}, 10); });\n",
      timing: 1,
    },
    {
      name: "enable({ apis: ['setTimeout'] }) 仅豁免 setTimeout",
      rel: 'tests/i.test.mjs',
      src: "import test from 'node:test';\ntest('partial', t => { t.mock.timers.enable({ apis: ['setTimeout'] }); setTimeout(() => {}, 1); setInterval(() => {}, 2); const x = Date.now() - t0; void x; });\n",
      timing: 2,
    },
    {
      name: 'enable 传入变量参数时 fail-closed 不豁免',
      rel: 'tests/j.test.mjs',
      src: "import test from 'node:test';\ntest('dyn', t => { const opts = { apis: ['setTimeout'] }; t.mock.timers.enable(opts); setTimeout(() => {}, 1); });\n",
      timing: 1,
    },
    {
      name: 'enable 传入展开属性时 fail-closed 不豁免',
      rel: 'tests/k.test.mjs',
      src: "import test from 'node:test';\ntest('spread', t => { t.mock.timers.enable({ ...base }); setTimeout(() => {}, 1); });\n",
      timing: 1,
    },
    {
      name: 'enable 传入未知键时 fail-closed 不豁免',
      rel: 'tests/l.test.mjs',
      src: "import test from 'node:test';\ntest('unknown-key', t => { t.mock.timers.enable({ apis: ['setTimeout'], extra: true }); setTimeout(() => {}, 1); });\n",
      timing: 1,
    },
    {
      name: 'enable apis 数组含动态元素时 fail-closed 不豁免',
      rel: 'tests/m.test.mjs',
      src: "import test from 'node:test';\ntest('dyn-api', t => { t.mock.timers.enable({ apis: [apiName] }); setTimeout(() => {}, 1); });\n",
      timing: 1,
    },
    {
      name: '字符串字面量里的 watchdog 注释文本不豁免',
      rel: 'tests/n.test.mjs',
      src: "const fake = '// watchdog: fake reason';\nvoid fake;\nsetTimeout(() => {}, 10);\n",
      timing: 1,
    },
    {
      name: '第 N 行行尾 watchdog 注释不豁免第 N+1 行',
      rel: 'tests/o.test.mjs',
      src: "const a = 1; // watchdog: valid reason\nsetTimeout(() => {}, 10);\n",
      timing: 1,
    },
    {
      name: '空白 watchdog 理由不豁免',
      rel: 'tests/p.test.mjs',
      src: '// watchdog:   \nsetTimeout(() => {}, 10);\n',
      timing: 1,
    },
    {
      name: '单字符 watchdog 理由不豁免',
      rel: 'tests/q.test.mjs',
      src: '// watchdog: x\nsetTimeout(() => {}, 10);\n',
      timing: 1,
    },
    {
      name: '纯标点 watchdog 理由不豁免',
      rel: 'tests/r.test.mjs',
      src: '// watchdog: ---\nsetTimeout(() => {}, 10);\n',
      timing: 1,
    },
    {
      name: '合法同行 watchdog 注释豁免',
      rel: 'tests/s.test.mjs',
      src: 'setTimeout(() => {}, 10); // watchdog: 防止子进程挂死\n',
      timing: 0,
    },
    {
      name: '合法上一行纯注释 watchdog 豁免',
      rel: 'tests/t.test.mjs',
      src: '// watchdog: subprocess guard timeout\nsetTimeout(() => {}, 10);\n',
      timing: 0,
    },
    {
      name: '合法 timing-watchdog 前缀纯注释豁免',
      rel: 'tests/u.test.mjs',
      src: '// timing-watchdog: kill deadline\nsetTimeout(() => {}, 10);\n',
      timing: 0,
    },
  ];

  for (const c of cases) {
    const res = scan(c.rel, c.src);
    assert.deepEqual(res.parseErrors, [], `${c.name} 不应有解析错误`);
    assert.equal(res.timing, c.timing, `${c.name} timing 计数不符`);
  }
  recordSamples('R3-P1-1', cases.length);
});

test('R3-P1-2：控制语句与块后接正则字面量不得吞行漏报', () => {
  const cases = [
    {
      name: 'if 后接正则字面量再跟 setTimeout',
      rel: 'tests/re-if.test.mjs',
      src: 'if (x) /foo/.test(s); setTimeout(cb, 10);\n',
      timing: 1,
      rawFs: 0,
    },
    {
      name: '空块后接正则字面量再跟 fs.rmSync',
      rel: 'tools/re-block.mjs',
      src: "import fs from 'node:fs';\n{ } /bar/.test(s); fs.rmSync(p);\n",
      timing: 0,
      rawFs: 1,
    },
    {
      name: 'return 正则字面量后的兄弟语句违规仍被检出',
      rel: 'tests/re-return.test.mjs',
      src: 'function check(x, s) {\n  if (x) return /baz/.test(s);\n  setTimeout(cb, 10);\n}\n',
      timing: 1,
      rawFs: 0,
    },
    {
      name: 'while 后接转义正则字面量再跟 setInterval',
      rel: 'tests/re-while.test.mjs',
      src: 'while (x) /a\\/b/.test(s); setInterval(cb, 5);\n',
      timing: 1,
      rawFs: 0,
    },
  ];

  for (const c of cases) {
    const res = scan(c.rel, c.src);
    assert.deepEqual(res.parseErrors, [], `${c.name} 不应有解析错误`);
    assert.equal(res.timing, c.timing, `${c.name} timing 计数不符`);
    assert.equal(res.rawFs, c.rawFs, `${c.name} rawFs 计数不符`);
  }
  recordSamples('R3-P1-2', cases.length);
});

test('R3-P1-3：含 _ / $ 别名导入、可选链、命名空间、解构、全局对象与精确度正例', () => {
  const cases = [
    {
      name: 'node:timers/promises 别名 _wait',
      rel: 'tests/alias-wait.test.mjs',
      src: "import { setTimeout as _wait } from 'node:timers/promises';\n_wait(10);\n",
      timing: 1,
      rawFs: 0,
    },
    {
      name: 'timers/promises 别名 $sleep 可选链调用',
      rel: 'tests/alias-sleep.test.mjs',
      src: "import { setInterval as $sleep } from 'timers/promises';\n$sleep?.(10);\n",
      timing: 1,
      rawFs: 0,
    },
    {
      name: 'node:fs/promises 别名 $rm 与 _mv',
      rel: 'tools/alias-fs.mjs',
      src: "import { rm as $rm, rename as _mv } from 'node:fs/promises';\nexport async function run() { await $rm('a'); await _mv?.('a', 'b'); }\n",
      timing: 0,
      rawFs: 2,
    },
    {
      name: '命名空间 nodeFs 可选链 promises.rm 与 rmSync',
      rel: 'tools/ns-fs.mjs',
      src: "import * as nodeFs from 'node:fs';\nnodeFs.promises.rm?.('a');\nnodeFs?.rmSync?.('b');\n",
      timing: 0,
      rawFs: 2,
    },
    {
      name: '解构 fs.promises.rm',
      rel: 'tools/destr-fs.mjs',
      src: "import fs from 'node:fs';\nconst { rm } = fs.promises;\nrm('a');\n",
      timing: 0,
      rawFs: 1,
    },
    {
      name: 'globalThis / global / window 定时调用',
      rel: 'tests/globals.test.mjs',
      src: 'globalThis.setTimeout?.(() => {}, 10);\nglobal?.setTimeout(() => {}, 10);\nwindow.setInterval(() => {}, 10);\n',
      timing: 3,
      rawFs: 0,
    },
    {
      name: '精确度正例：未导入的局部同名对象方法零误报',
      rel: 'tests/local-shadow.test.mjs',
      src: "const timers = { setTimeout() {} };\ntimers.setTimeout(() => {}, 1);\nconst foo = { rename() {} };\nfoo.rename('a');\n",
      timing: 0,
      rawFs: 0,
    },
  ];

  for (const c of cases) {
    const res = scan(c.rel, c.src);
    assert.deepEqual(res.parseErrors, [], `${c.name} 不应有解析错误`);
    assert.equal(res.timing, c.timing, `${c.name} timing 计数不符`);
    assert.equal(res.rawFs, c.rawFs, `${c.name} rawFs 计数不符`);
  }
  recordSamples('R3-P1-3', cases.length);
});

test('墙钟差值/边界断言与 mock.timers Date/performance.now 语义', () => {
  const cases = [
    {
      name: 'Date.now() 差值断言命中 timing',
      rel: 'tests/wc-date.test.mjs',
      src: 'const ok = Date.now() - t0 > 50;\nvoid ok;\n',
      timing: 1,
    },
    {
      name: 'const start = performance.now() 命中 timing',
      rel: 'tests/wc-perf.test.mjs',
      src: 'const start = performance.now();\nvoid start;\n',
      timing: 1,
    },
    {
      name: "enable({ apis: ['Date'] }) 豁免 Date.now() 差值",
      rel: 'tests/wc-date-mock.test.mjs',
      src: "import test from 'node:test';\ntest('d', t => { t.mock.timers.enable({ apis: ['Date'] }); const ok = Date.now() - t0 > 10; void ok; });\n",
      timing: 0,
    },
    {
      name: 'enable() 不豁免 performance.now() 差值',
      rel: 'tests/wc-perf-mock.test.mjs',
      src: "import test from 'node:test';\ntest('p', t => { t.mock.timers.enable(); const ok = performance.now() - t0 > 10; void ok; });\n",
      timing: 1,
    },
    {
      name: 'enable()（默认全量）豁免 Date.now() 差值',
      rel: 'tests/wc-date-all.test.mjs',
      src: "import test from 'node:test';\ntest('da', t => { t.mock.timers.enable(); const ok = Date.now() - t0 > 10; void ok; });\n",
      timing: 0,
    },
  ];

  for (const c of cases) {
    const res = scan(c.rel, c.src);
    assert.deepEqual(res.parseErrors, [], `${c.name} 不应有解析错误`);
    assert.equal(res.timing, c.timing, `${c.name} timing 计数不符`);
  }
  recordSamples('wall-clock', cases.length);
});

test('R2-P1-2：动态 await import() 与内联 require() 解析（fs/timers）及零误报', () => {
  const cases = [
    {
      name: 'const fsp = await import(node:fs/promises); fsp.rm()',
      rel: 'tools/dyn-fsp.mjs',
      src: "export async function run() { const fsp = await import('node:fs/promises'); await fsp.rm('a'); }\n",
      timing: 0,
      rawFs: 1,
    },
    {
      name: 'const fsMod = await import(node:fs); fsMod.rmSync()',
      rel: 'tests/dyn-fs.test.mjs',
      src: "async function run() { const fsMod = await import('node:fs'); fsMod.rmSync('a'); }\nvoid run;\n",
      timing: 0,
      rawFs: 1,
    },
    {
      name: 'const { promises: fsp } = await import(node:fs); fsp.rm()',
      rel: 'tools/dyn-fs-promises.mjs',
      src: "export async function run() { const { promises: fsp } = await import('node:fs'); await fsp.rm('a'); }\n",
      timing: 0,
      rawFs: 1,
    },
    {
      name: 'const { rm, rename } = await import(node:fs/promises) 解构与别名',
      rel: 'tools/dyn-destr-fsp.mjs',
      src: "export async function run() { const { rm, rename: mv } = await import('node:fs/promises'); await rm('a'); await mv('a', 'b'); }\n",
      timing: 0,
      rawFs: 2,
    },
    {
      name: 'const { rmSync } = await import(node:fs) 解除反向屏蔽',
      rel: 'tests/dyn-rmsync.test.mjs',
      src: "async function run() { const { rmSync } = await import('node:fs'); rmSync('a'); }\nvoid run;\n",
      timing: 0,
      rawFs: 1,
    },
    {
      name: '静态模板字面量 await import(`node:fs/promises`)',
      rel: 'tools/dyn-tpl-fsp.mjs',
      src: "export async function run() { const { rm } = await import(`node:fs/promises`); await rm('a'); }\n",
      timing: 0,
      rawFs: 1,
    },
    {
      name: 'const { setTimeout: delay } = await import(node:timers/promises)',
      rel: 'tests/dyn-timers.test.mjs',
      src: "async function run() { const { setTimeout: delay } = await import('node:timers/promises'); await delay(10); }\nvoid run;\n",
      timing: 1,
      rawFs: 0,
    },
    {
      name: '静态模板字面量 await import(`timers/promises`)',
      rel: 'tests/dyn-tpl-timers.test.mjs',
      src: "async function run() { const { setInterval: tick } = await import(`timers/promises`); tick(10); }\nvoid run;\n",
      timing: 1,
      rawFs: 0,
    },
    {
      name: '直接成员调用 (await import(node:fs/promises)).rm() 与 (await import(node:fs)).promises.rm()',
      rel: 'tools/dyn-chain-fs.mjs',
      src: "export async function run() { await (await import('node:fs/promises')).rm('a'); await (await import('node:fs')).promises.rm('b'); (await import('node:fs')).rmSync('c'); }\n",
      timing: 0,
      rawFs: 3,
    },
    {
      name: '直接成员调用 (await import(node:timers/promises)).setTimeout() 与 (await import(node:timers)).promises.setTimeout()',
      rel: 'tests/dyn-chain-timers.test.mjs',
      src: "async function run() { await (await import('node:timers/promises')).setTimeout(10); await (await import('node:timers')).promises.setTimeout(5); }\nvoid run;\n",
      timing: 2,
      rawFs: 0,
    },
    {
      name: '内联 require(node:timers/promises).setTimeout() 与 require(node:timers).promises.setTimeout()',
      rel: 'tests/inline-req-timers.test.mjs',
      src: "require('node:timers/promises').setTimeout(10);\nrequire('timers/promises').setInterval(5);\nrequire('node:timers').promises.setTimeout(1);\nconst { setTimeout: t } = require('node:timers/promises');\nt(2);\n",
      timing: 4,
      rawFs: 0,
    },
    {
      name: '内联 require(node:fs/promises).rm() / require(node:fs).rmSync() / require(node:fs).promises.rm()',
      rel: 'tools/inline-req-fs.mjs',
      src: "require('node:fs/promises').rm('a');\nrequire('node:fs').rmSync('b');\nrequire('node:fs').promises.rm('c');\n",
      timing: 0,
      rawFs: 3,
    },
    {
      name: '精确度正例：非 builtin 动态 import 与本地 promises 对象零误报',
      rel: 'tests/dyn-non-builtin.test.mjs',
      src: "async function run() { const m = await import('./local-helper.mjs'); m.rm('a'); m.setTimeout(1); const fake = { promises: { rm() {} } }; fake.promises.rm('b'); }\nvoid run;\n",
      timing: 0,
      rawFs: 0,
    },
  ];

  for (const c of cases) {
    const res = scan(c.rel, c.src);
    assert.deepEqual(res.parseErrors, [], `${c.name} 不应有解析错误`);
    assert.equal(res.timing, c.timing, `${c.name} timing 计数不符`);
    assert.equal(res.rawFs, c.rawFs, `${c.name} rawFs 计数不符`);
  }
  recordSamples('R2-P1-2-dynamic-import-require', cases.length);
});

test('R2-P1-3：node:perf_hooks / perf_hooks performance 绑定与本地对象零误报', () => {
  const cases = [
    {
      name: 'import { performance } from node:perf_hooks 命中墙钟检查',
      rel: 'tests/perf-named.test.mjs',
      src: "import { performance } from 'node:perf_hooks';\nconst started = performance.now();\nconst dt = performance.now() - started;\nvoid dt;\n",
      timing: 2,
    },
    {
      name: 'import { performance as perf } from perf_hooks 别名命中',
      rel: 'tests/perf-alias.test.mjs',
      src: "import { performance as perf } from 'perf_hooks';\nconst t0 = perf.now();\nconst ok = perf.now() - t0 > 5;\nvoid ok;\n",
      timing: 2,
    },
    {
      name: 'import * as perfHooks from node:perf_hooks 命中 perfHooks.performance.now()',
      rel: 'tests/perf-ns.test.mjs',
      src: "import * as perfHooks from 'node:perf_hooks';\nconst start = perfHooks.performance.now();\nconst elapsed = perfHooks.performance.now() - start;\nvoid elapsed;\n",
      timing: 2,
    },
    {
      name: 'import perfHooks from node:perf_hooks 默认导入命中 perfHooks.performance.now()',
      rel: 'tests/perf-default.test.mjs',
      src: "import perfHooks from 'node:perf_hooks';\nconst start = perfHooks.performance.now();\nvoid start;\n",
      timing: 1,
    },
    {
      name: 'await import(node:perf_hooks) 解构与链式调用命中',
      rel: 'tests/perf-dyn.test.mjs',
      src: "async function run() { const { performance } = await import('node:perf_hooks'); const started = performance.now(); const dt = (await import('node:perf_hooks')).performance.now() - started; void dt; }\nvoid run;\n",
      timing: 2,
    },
    {
      name: 'require(node:perf_hooks) 解构与内联调用命中',
      rel: 'tests/perf-req.test.mjs',
      src: "const { performance } = require('node:perf_hooks');\nconst started = performance.now();\nconst dt = require('node:perf_hooks').performance.now() - started;\nvoid dt;\n",
      timing: 2,
    },
    {
      name: 'import { performance } from node:perf_hooks 不受 mock.timers.enable() 豁免',
      rel: 'tests/perf-mock.test.mjs',
      src: "import { performance } from 'node:perf_hooks';\nimport test from 'node:test';\ntest('p', t => { t.mock.timers.enable(); const dt = performance.now() - t0; void dt; });\n",
      timing: 1,
    },
    {
      name: '精确度正例：非 perf_hooks 本地自定义 performance 对象零误报',
      rel: 'tests/perf-local.test.mjs',
      src: "const performance = { now() { return 0; } };\nconst start = performance.now();\nconst dt = performance.now() - start;\nvoid dt;\n",
      timing: 0,
    },
    {
      name: '精确度正例：非 perf_hooks 模块导入的 performance 零误报',
      rel: 'tests/perf-custom-mod.test.mjs',
      src: "import { performance } from './custom-perf.mjs';\nconst start = performance.now();\nconst dt = performance.now() - start;\nvoid dt;\n",
      timing: 0,
    },
  ];

  for (const c of cases) {
    const res = scan(c.rel, c.src);
    assert.deepEqual(res.parseErrors, [], `${c.name} 不应有解析错误`);
    assert.equal(res.timing, c.timing, `${c.name} timing 计数不符`);
  }
  recordSamples('R2-P1-3-perf-hooks', cases.length);
});

test('R3-P1-4：1/2/3 跳 symlink 逃逸、循环、悬空与仓内合法 symlink', async t => {
  const outside = makeTempDir('beiming-tfs-out-');
  const repo = makeRepo({
    [BASELINE_FILE]: baselineJson(),
    'tools/real.mjs': 'export const ok = 1;\n',
  });
  let checked = 0;
  try {
    const extTarget = path.join(outside, 'secret.mjs');
    fs.writeFileSync(extTarget, 'export const s = 1;\n');

    // 1-hop 逃逸
    if (!trySymlink(extTarget, path.join(repo.root, 'tools/hop1.mjs'), t)) return;
    // 2-hop 逃逸（第 1 跳在仓内，第 2 跳逃逸）
    if (!trySymlink(path.join(repo.root, 'tools/hop1.mjs'), path.join(repo.root, 'tools/hop2.mjs'), t)) return;
    // 3-hop 逃逸（前 2 跳均在仓内，第 3 跳逃逸）
    if (!trySymlink(path.join(repo.root, 'tools/hop2.mjs'), path.join(repo.root, 'tools/hop3.mjs'), t)) return;
    // 循环 symlink（ELOOP）
    if (!trySymlink(path.join(repo.root, 'tools/loop-b.mjs'), path.join(repo.root, 'tools/loop-a.mjs'), t)) return;
    if (!trySymlink(path.join(repo.root, 'tools/loop-a.mjs'), path.join(repo.root, 'tools/loop-b.mjs'), t)) return;
    // 悬空 symlink（ENOENT）
    if (!trySymlink(path.join(repo.root, 'tools/missing-target.mjs'), path.join(repo.root, 'tools/dead.mjs'), t)) return;
    // 仓内合法 symlink（仅 info，不报错不跟随）
    if (!trySymlink(path.join(repo.root, 'tools/real.mjs'), path.join(repo.root, 'tools/inrepo.mjs'), t)) return;

    const findings = await runRule(repo.root);
    const errs = errorsOf(findings);
    const expectedEscapes = ['tools/hop1.mjs', 'tools/hop2.mjs', 'tools/hop3.mjs', 'tools/loop-a.mjs', 'tools/loop-b.mjs', 'tools/dead.mjs'];
    for (const rel of expectedEscapes) {
      const hit = errs.find(f => f.file && toPosix(f.file) === rel);
      assert.ok(hit, `${rel} 必须触发 fail-closed error，实际：${JSON.stringify(errs, null, 2)}`);
      checked += 1;
    }
    assert.ok(!errs.some(f => f.file && toPosix(f.file) === 'tools/inrepo.mjs'), '仓内合法 symlink 不应报错');
    assert.ok(
      findings.some(f => f.level === 'info' && f.file && toPosix(f.file) === 'tools/inrepo.mjs'),
      '仓内合法 symlink 应记录 info',
    );
    checked += 1;
    recordSamples('R3-P1-4-symlink', checked);
  } finally {
    await repo.cleanup();
    await removeTempDir(outside);
  }
});

test('R2-P1-1：仓内 symlink 指向跳过目录/排除文件/豁免文件/非测试目标全部 fail-closed 报 error', async t => {
  const repo = makeRepo({
    [BASELINE_FILE]: baselineJson(),
    'docs/hidden-dir/evil.test.mjs': 'setTimeout(() => {}, 10);\n',
    'packages/r3d/src/hidden.mjs': "import fs from 'node:fs';\nfs.rmSync('x');\n",
    'cases/vendor/lib.mjs': "import fs from 'node:fs';\nfs.rmSync('x');\n",
    'core/foundation/atomic-fs.mjs': "import fs from 'node:fs';\nexport function rm() { fs.rmSync('x'); }\n",
    'tools/helper.mjs': 'export const ok = 1;\n',
    'tests/real.test.mjs': 'export const ok = 1;\n',
  });
  try {
    // 1. 仓内 symlink 指向跳过前缀目录内文件（docs/ 与 packages/r3d/）
    if (!trySymlink(path.join(repo.root, 'docs/hidden-dir/evil.test.mjs'), path.join(repo.root, 'tests/via-docs-file.test.mjs'), t)) return;
    if (!trySymlink(path.join(repo.root, 'packages/r3d/src/hidden.mjs'), path.join(repo.root, 'tools/via-r3d-file.mjs'), t)) return;
    // 2. 仓内 symlink 指向跳过目录本身与普通仓内目录
    if (!trySymlink(path.join(repo.root, 'docs/hidden-dir'), path.join(repo.root, 'tests/via-docs-dir'), t)) return;
    if (!trySymlink(path.join(repo.root, 'tools'), path.join(repo.root, 'tests/via-tools-dir'), t)) return;
    // 3. 仓内 symlink 指向豁免文件（HELPER_EXEMPT_FILES 与 archive）
    if (!trySymlink(path.join(repo.root, 'core/foundation/atomic-fs.mjs'), path.join(repo.root, 'tools/via-exempt.mjs'), t)) return;
    if (!trySymlink(path.join(repo.root, 'cases/vendor/lib.mjs'), path.join(repo.root, 'tools/via-archive.mjs'), t)) return;
    // 4. 匹配 TEST_FILE_RE 的 symlink 指向仓内非测试文件
    if (!trySymlink(path.join(repo.root, 'tools/helper.mjs'), path.join(repo.root, 'tests/alias.test.mjs'), t)) return;
    // 正例：匹配 TEST_FILE_RE 的 symlink 指向同为测试文件的仓内目标仍合法（仅 info）
    if (!trySymlink(path.join(repo.root, 'tests/real.test.mjs'), path.join(repo.root, 'tests/same-kind.test.mjs'), t)) return;

    const findings = await runRule(repo.root);
    const errs = errorsOf(findings);
    const mustError = [
      'tests/via-docs-file.test.mjs',
      'tools/via-r3d-file.mjs',
      'tests/via-docs-dir',
      'tests/via-tools-dir',
      'tools/via-exempt.mjs',
      'tools/via-archive.mjs',
      'tests/alias.test.mjs',
    ];
    for (const rel of mustError) {
      assert.ok(
        errs.some(f => f.file && toPosix(f.file) === rel),
        `${rel} 必须触发 fail-closed error，实际：${JSON.stringify(errs, null, 2)}`,
      );
      assert.ok(
        !findings.some(f => f.level === 'info' && f.file && toPosix(f.file) === rel),
        `${rel} 不得静默降级为 info`,
      );
    }
    assert.ok(!errs.some(f => f.file && toPosix(f.file) === 'tests/same-kind.test.mjs'), '合法测试到测试 symlink 不应报错');
    assert.ok(
      findings.some(f => f.level === 'info' && f.file && toPosix(f.file) === 'tests/same-kind.test.mjs'),
      '合法测试到测试 symlink 应记录 info',
    );

    // CLI 端到端确认退出码非 0（exitCode === 4）
    const rCli = spawnSync(process.execPath, [CHECK, '--root', repo.root, '--only', 'core.timing-fs-hygiene', '--json'], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 120_000,
    });
    assert.equal(rCli.status, 4, rCli.stdout || rCli.stderr);
    const env = JSON.parse(rCli.stdout);
    assert.equal(env.ok, false);
    assert.equal(errorsOf(env.data.findings).length, mustError.length);

    recordSamples('R2-P1-1-symlink-target-validation', mustError.length + 1);
  } finally {
    await repo.cleanup();
  }
});

test('R3-P1-4：不可读目录 fail-closed（非 win32 且非 root）', { skip: !canTestPosixPerms ? 'win32 或 root 环境无法验证 chmod 0o000' : false }, async () => {
  const repo = makeRepo({
    [BASELINE_FILE]: baselineJson(),
    'tools/ok.mjs': 'export const ok = 1;\n',
    'tools/locked/hidden.mjs': 'export const h = 1;\n',
  });
  const lockedDir = path.join(repo.root, 'tools/locked');
  try {
    fs.chmodSync(lockedDir, 0o000);
    const errs = errorsOf(await runRule(repo.root));
    assert.ok(
      errs.some(f => f.file && toPosix(f.file).includes('tools/locked') && /不可读|EACCES|EPERM/.test(f.message)),
      `不可读目录必须 fail-closed 报错，实际：${JSON.stringify(errs, null, 2)}`,
    );
    recordSamples('R3-P1-4-unreadable-dir', 1);
  } finally {
    fs.chmodSync(lockedDir, 0o755);
    await repo.cleanup();
  }
});

test('Gate 7 负样本：缺失基线与损坏/非法/重复键基线全部 fail-closed', async () => {
  // 1. 缺失基线
  const missingRepo = makeRepo({ 'tools/ok.mjs': 'export const ok = 1;\n' });
  try {
    const ctx = createContext({ root: missingRepo.root });
    assert.equal(loadBaseline(ctx).ok, false, '缺失基线 loadBaseline 应返回 ok:false');
    const errs = errorsOf(await runRule(missingRepo.root));
    assert.ok(errs.length >= 1, '缺失基线必须报 fail-closed error');
  } finally {
    await missingRepo.cleanup();
  }

  // 2. 各种非法基线文本
  const badBaselines = [
    ['语法错误', '{ broken'],
    ['schemaVersion 错误', JSON.stringify({ schemaVersion: 2, rule: 'core.timing-fs-hygiene', files: {} })],
    ['rule 字段错误', JSON.stringify({ schemaVersion: 1, rule: 'core.other', files: {} })],
    ['files 为数组', JSON.stringify({ schemaVersion: 1, rule: 'core.timing-fs-hygiene', files: [] })],
    ['负计数', JSON.stringify({ schemaVersion: 1, rule: 'core.timing-fs-hygiene', files: { 'tests/a.test.mjs': { timing: -1 } } })],
    ['零计数', JSON.stringify({ schemaVersion: 1, rule: 'core.timing-fs-hygiene', files: { 'tests/a.test.mjs': { timing: 0 } } })],
    ['浮点计数', JSON.stringify({ schemaVersion: 1, rule: 'core.timing-fs-hygiene', files: { 'tests/a.test.mjs': { timing: 1.5 } } })],
    ['空条目对象', JSON.stringify({ schemaVersion: 1, rule: 'core.timing-fs-hygiene', files: { 'tests/a.test.mjs': {} } })],
    ['未知指标键', JSON.stringify({ schemaVersion: 1, rule: 'core.timing-fs-hygiene', files: { 'tests/a.test.mjs': { extra: 1 } } })],
    ['顶层重复键', '{"schemaVersion":1,"schemaVersion":1,"rule":"core.timing-fs-hygiene","files":{}}'],
    ['files 重复路径键', '{"schemaVersion":1,"rule":"core.timing-fs-hygiene","files":{"tests/a.test.mjs":{"timing":1},"tests/a.test.mjs":{"timing":2}}}'],
    ['条目重复指标键', '{"schemaVersion":1,"rule":"core.timing-fs-hygiene","files":{"tests/a.test.mjs":{"timing":1,"timing":2}}}'],
    ['路径含 ..', JSON.stringify({ schemaVersion: 1, rule: 'core.timing-fs-hygiene', files: { '../evil.test.mjs': { timing: 1 } } })],
    ['路径含 . 段', JSON.stringify({ schemaVersion: 1, rule: 'core.timing-fs-hygiene', files: { './tests/a.test.mjs': { timing: 1 } } })],
    ['绝对路径', JSON.stringify({ schemaVersion: 1, rule: 'core.timing-fs-hygiene', files: { '/etc/passwd': { rawFs: 1 } } })],
    ['盘符路径', JSON.stringify({ schemaVersion: 1, rule: 'core.timing-fs-hygiene', files: { [`${String.fromCharCode(67)}:/a.test.mjs`]: { timing: 1 } } })],
    ['反斜杠路径', JSON.stringify({ schemaVersion: 1, rule: 'core.timing-fs-hygiene', files: { 'tests\\a.test.mjs': { timing: 1 } } })],
    ['尾斜杠路径', JSON.stringify({ schemaVersion: 1, rule: 'core.timing-fs-hygiene', files: { 'tests/a/': { timing: 1 } } })],
    ['双斜杠路径', JSON.stringify({ schemaVersion: 1, rule: 'core.timing-fs-hygiene', files: { 'tests//a.test.mjs': { timing: 1 } } })],
    ['NUL 字节路径', JSON.stringify({ schemaVersion: 1, rule: 'core.timing-fs-hygiene', files: { 'tests/a\u0000.test.mjs': { timing: 1 } } })],
  ];

  for (const [label, raw] of badBaselines) {
    const repo = makeRepo({
      [BASELINE_FILE]: raw,
      'tools/ok.mjs': 'export const ok = 1;\n',
    });
    try {
      const ctx = createContext({ root: repo.root });
      assert.equal(loadBaseline(ctx).ok, false, `非法基线（${label}）loadBaseline 应返回 ok:false`);
      const errs = errorsOf(await runRule(repo.root));
      assert.ok(errs.length >= 1, `非法基线（${label}）必须报 fail-closed error`);
    } finally {
      await repo.cleanup();
    }
  }
  recordSamples('gate7-baselines', badBaselines.length + 1);
});

test('Gate 7 负样本：语法损坏、重复运行确定性、0 样本防护与不可读文件', async () => {
  // 语法损坏（.mjs）
  const brokenRepo = makeRepo({
    [BASELINE_FILE]: baselineJson(),
    'tools/broken.mjs': "export const x = 'unterminated\n",
  });
  try {
    const errs = errorsOf(await runRule(brokenRepo.root));
    assert.ok(
      errs.some(f => f.file && toPosix(f.file) === 'tools/broken.mjs'),
      `语法损坏文件必须 fail-closed 报错，实际：${JSON.stringify(errs, null, 2)}`,
    );
  } finally {
    await brokenRepo.cleanup();
  }

  // 重复运行 3 次结果完全一致（零状态泄漏）
  const detRepo = makeRepo({
    [BASELINE_FILE]: baselineJson(),
    'tests/flaky.test.mjs': 'setTimeout(() => {}, 10);\n',
    'tools/raw.mjs': "import fs from 'node:fs';\nfs.renameSync('a', 'b');\n",
  });
  try {
    const runs = [];
    for (let i = 0; i < 3; i += 1) runs.push(JSON.stringify(await runRule(detRepo.root)));
    assert.equal(runs[0], runs[1], '第 1 与第 2 次运行输出必须一致');
    assert.equal(runs[1], runs[2], '第 2 与第 3 次运行输出必须一致');
  } finally {
    await detRepo.cleanup();
  }

  // 0 样本防护
  const emptyRepo = makeRepo({
    [BASELINE_FILE]: baselineJson(),
    'README.md': '# empty\n',
  });
  try {
    const errs = errorsOf(await runRule(emptyRepo.root));
    assert.ok(errs.length >= 1 && errs.some(f => /0 样本|未扫描到/.test(f.message)), `0 样本仓库必须 fail-closed 报错，实际：${JSON.stringify(errs, null, 2)}`);
  } finally {
    await emptyRepo.cleanup();
  }

  let testedCount = 3;
  // 不可读文件
  if (canTestPosixPerms) {
    const unreadRepo = makeRepo({
      [BASELINE_FILE]: baselineJson(),
      'tools/ok.mjs': 'export const ok = 1;\n',
      'tools/secret.mjs': 'export const s = 1;\n',
    });
    const secretAbs = path.join(unreadRepo.root, 'tools/secret.mjs');
    try {
      fs.chmodSync(secretAbs, 0o000);
      const errs = errorsOf(await runRule(unreadRepo.root));
      assert.ok(
        errs.some(f => f.file && toPosix(f.file) === 'tools/secret.mjs'),
        `不可读文件必须 fail-closed 报错，实际：${JSON.stringify(errs, null, 2)}`,
      );
      testedCount += 1;
    } finally {
      fs.chmodSync(secretAbs, 0o644);
      await unreadRepo.cleanup();
    }
  }
  recordSamples('gate7-runtime', testedCount);
});

test('棘轮门禁：新增/超标/回落待下调（含清零）均报错，精确匹配通过，atomic-fs.mjs 豁免 rawFs', async () => {
  // 1. 新增未登记、超标、待下调、清零
  const ratchetRepo = makeRepo({
    [BASELINE_FILE]: baselineJson({
      'tests/over.test.mjs': { timing: 1 },
      'tests/under.test.mjs': { timing: 2 },
      'tests/zero.test.mjs': { timing: 1 },
      'tests/exact.test.mjs': { timing: 1 },
    }),
    'tests/new.test.mjs': 'setTimeout(() => {}, 1);\n',
    'tests/over.test.mjs': 'setTimeout(() => {}, 1);\nsetInterval(() => {}, 2);\n',
    'tests/under.test.mjs': 'setTimeout(() => {}, 1);\n',
    'tests/zero.test.mjs': 'export const ok = true;\n',
    'tests/exact.test.mjs': 'setTimeout(() => {}, 1);\n',
  });
  try {
    const errs = errorsOf(await runRule(ratchetRepo.root));
    assert.ok(errs.some(f => toPosix(f.file ?? '') === 'tests/new.test.mjs' && /新增/.test(f.message)), '新增文件违规应报错');
    assert.ok(errs.some(f => toPosix(f.file ?? '') === 'tests/over.test.mjs' && /超过棘轮基线/.test(f.message)), '超标文件违规应报错');
    assert.ok(errs.some(f => toPosix(f.file ?? '') === BASELINE_FILE && f.message.includes('tests/under.test.mjs') && /下调/.test(f.message)), '回落文件应提示下调基线');
    assert.ok(errs.some(f => toPosix(f.file ?? '') === BASELINE_FILE && f.message.includes('tests/zero.test.mjs') && /清零/.test(f.message)), '清零文件应提示移出基线');
    assert.ok(!errs.some(f => (f.file ?? '').includes('tests/exact.test.mjs') || f.message.includes('tests/exact.test.mjs')), '精确匹配项不应报错');
  } finally {
    await ratchetRepo.cleanup();
  }

  // 2. core/foundation/atomic-fs.mjs 豁免 rawFs，但其他文件仍受检
  const exemptRepo = makeRepo({
    [BASELINE_FILE]: baselineJson(),
    'core/foundation/atomic-fs.mjs': "import fs from 'node:fs';\nexport function f() { fs.renameSync('a', 'b'); fs.rmSync('c'); }\n",
    'tools/other.mjs': "import fs from 'node:fs';\nexport function g() { fs.renameSync('x', 'y'); }\n",
  });
  try {
    const errs = errorsOf(await runRule(exemptRepo.root));
    assert.ok(!errs.some(f => toPosix(f.file ?? '') === 'core/foundation/atomic-fs.mjs'), 'atomic-fs.mjs 应豁免 rawFs');
    assert.ok(errs.some(f => toPosix(f.file ?? '') === 'tools/other.mjs' && /裸 rename\/rm/.test(f.message)), '非豁免文件仍应报 rawFs');
  } finally {
    await exemptRepo.cleanup();
  }
  recordSamples('ratchet-and-exempt', 6);
});

test('CLI 端到端：--only core.timing-fs-hygiene 在干净仓退出 0、在违规仓退出 4', async () => {
  const clean = makeRepo({
    [BASELINE_FILE]: baselineJson(),
    'tools/ok.mjs': 'export const ok = 1;\n',
  });
  const dirty = makeRepo({
    [BASELINE_FILE]: baselineJson(),
    'tools/bad.mjs': "import fs from 'node:fs';\nfs.renameSync('a', 'b');\n",
  });
  try {
    const r0 = spawnSync(process.execPath, [CHECK, '--root', clean.root, '--only', 'core.timing-fs-hygiene', '--json'], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 120_000,
    });
    assert.equal(r0.status, 0, r0.stdout || r0.stderr);
    assert.equal(JSON.parse(r0.stdout).ok, true);

    const r4 = spawnSync(process.execPath, [CHECK, '--root', dirty.root, '--only', 'core.timing-fs-hygiene', '--json'], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 120_000,
    });
    assert.equal(r4.status, 4, r4.stdout || r4.stderr);
    const env = JSON.parse(r4.stdout);
    assert.equal(env.ok, false);
    assert.ok(errorsOf(env.data.findings).some(f => f.rule === 'core.timing-fs-hygiene'));
  } finally {
    await clean.cleanup();
    await dirty.cleanup();
  }
  recordSamples('cli-e2e', 2);
});

test('本仓库：core.timing-fs-hygiene 棘轮门禁全绿（0 新增、0 超标、0 待下调）', () => {
  const r = spawnSync(process.execPath, [CHECK, '--only', 'core.timing-fs-hygiene', '--json'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 120_000,
  });
  assert.equal(r.status, 0, r.stdout || r.stderr);
  const env = JSON.parse(r.stdout);
  assert.equal(env.ok, true);
  assert.deepEqual(errorsOf(env.data.findings), []);
});
