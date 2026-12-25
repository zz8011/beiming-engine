// core.timing-fs-hygiene 治理负测与正测：
// 1. 测试新增裸 setTimeout / 墙钟差值断言被阻断（exit 4）；
// 2. 新文件裸 renameSync / rmSync / promises.rm 被阻断（exit 4）；
// 3. 存量基线超标被阻断、低于基线（含清零）强制提示下调锁死战果（exit 4）；
// 4. watchdog 注解正例放行、空理由负例被阻断；字符串内子进程脚本不误报。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fsRetryRmSync } from '../../core/foundation/atomic-fs.mjs';
import rule, { BASELINE_FILE, scanTimingAndFs } from '../../tools/repo-check/rules/core/timing-fs-hygiene.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CHECK = path.join(ROOT, 'tools/repo-check.mjs');
const made = [];
after(() => { for (const d of made) fsRetryRmSync(d, { recursive: true, force: true }); });

function makeFixture(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-timing-gov-'));
  made.push(dir);
  for (const [rel, text] of Object.entries(files)) {
    const abs = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
  }
  return dir;
}

function fakeCtx(dir, files) {
  return {
    root: dir,
    abs: (r) => (r === '.' || r === '' ? dir : path.join(dir, ...r.split('/'))),
    exists: (r) => fs.existsSync(path.join(dir, r)),
    readJson: (r) => JSON.parse(fs.readFileSync(path.join(dir, r), 'utf8')),
    read: (r) => fs.readFileSync(path.join(dir, r), 'utf8'),
    walk: () => files,
    git: () => ({ ok: false, stdout: '' }),
    memo: (_k, fn) => fn(),
  };
}

const scan = (src, rel = 'tests/a.test.mjs') => scanTimingAndFs(rel, src);

function runCheck(dir) {
  const r = spawnSync(process.execPath, [CHECK, '--root', dir, '--only', 'core.timing-fs-hygiene', '--json'], {
    cwd: ROOT, encoding: 'utf8', timeout: 60_000,
  });
  return { code: r.status, json: JSON.parse(r.stdout), err: r.stderr };
}

test('负测 1：新测试文件新增裸 setTimeout 与墙钟差值断言被阻断', () => {
  const dir = makeFixture({
    'tests/new-bad.test.mjs': [
      "import test from 'node:test';",
      "test('bad', async () => {",
      "  const t0 = performance.now();",
      "  await new Promise(r => setTimeout(r, 10));",
      "  if (performance.now() - t0 > 500) throw new Error('slow');",
      "});",
    ].join('\n'),
  });
  const r = runCheck(dir);
  assert.equal(r.code, 4, r.err);
  const errs = r.json.data.findings.filter(f => f.rule === 'core.timing-fs-hygiene' && f.level === 'error');
  assert.ok(errs.some(f => f.file === 'tests/new-bad.test.mjs' && /裸定时器\/墙钟差值/.test(f.message)));
});

test('负测 2：新源码与测试文件新增裸 renameSync/rmSync/promises.rm 被阻断', () => {
  const dir = makeFixture({
    'tools/bad-fs.mjs': "import fs from 'node:fs';\nexport function clean(p) { fs.renameSync('a', 'b'); fs.rmSync(p); }\n",
    'tests/bad-fs.test.mjs': "import fs from 'node:fs/promises';\nexport const x = () => fs.rm('a');\n",
  });
  const r = runCheck(dir);
  assert.equal(r.code, 4, r.err);
  const errs = r.json.data.findings.filter(f => f.rule === 'core.timing-fs-hygiene' && f.level === 'error');
  assert.deepEqual(errs.map(f => f.file).sort(), ['tests/bad-fs.test.mjs', 'tools/bad-fs.mjs']);
});

test('负测 3：存量基线超标被阻断；基线虚高（含已清零）强制报错要求下调', () => {
  const overDir = makeFixture({
    'tests/legacy.test.mjs': "setTimeout(() => {}, 1);\nsetTimeout(() => {}, 2);\n",
    [BASELINE_FILE]: JSON.stringify({ schemaVersion: 1, files: { 'tests/legacy.test.mjs': { timing: 1 } } }),
  });
  const over = runCheck(overDir);
  assert.equal(over.code, 4, over.err);
  assert.ok(over.json.data.findings.some(f => /超过棘轮基线：当前 2 > 基线 1/.test(f.message)));

  const staleDir = makeFixture({
    'tests/legacy.test.mjs': "export const ok = true;\n",
    [BASELINE_FILE]: JSON.stringify({ schemaVersion: 1, files: { 'tests/legacy.test.mjs': { timing: 1 } } }),
  });
  const stale = runCheck(staleDir);
  assert.equal(stale.code, 4, stale.err);
  assert.ok(stale.json.data.findings.some(f => /已降至 0 < 基线 1/.test(f.message) && /清零项须移出/.test(f.message)));
});

test('正测与边界：watchdog 注解需写明非空原因；mock.timers 与字符串子进程脚本不误报', () => {
  const annotated = "// watchdog: 子进程防挂死强杀看门狗，非断言尺子\nsetTimeout(() => {}, 1000);\n";
  assert.deepEqual(scanTimingAndFs('tests/a.test.mjs', annotated), { timing: 0, rawFs: 0, firstTimingLine: 0, firstFsLine: 0, lexErrors: [] });

  const emptyReason = "// watchdog: \nsetTimeout(() => {}, 1000);\n";
  assert.equal(scanTimingAndFs('tests/a.test.mjs', emptyReason).timing, 1);

  const mockAndChildStr = [
    "test('m', (t) => { t.mock.timers.enable({ apis: ['setTimeout'] }); });",
    "const code = 'setTimeout(() => {}, 60000);';",
    "const tpl = `ok ${setTimeout(() => {}, 1)}`;",
  ].join('\n');
  assert.equal(scanTimingAndFs('tests/a.test.mjs', mockAndChildStr).timing, 1, '仅模板表达式内的真实未 mock 调用应计入违规');
});

test('mock.timers 作用域识别：已启用对应 API 的 setTimeout + tick 放行，未启用/已重置/兄弟用例/未 mock 的 API 仍必红', () => {
  const mockedSingle = [
    "test('mocked', (t) => {",
    "  t.mock.timers.enable({ apis: ['setTimeout'] });",
    "  setTimeout(() => {}, 100);",
    "  t.mock.timers.tick(100);",
    "});",
  ].join('\n');
  assert.equal(scanTimingAndFs('tests/mock.test.mjs', mockedSingle).timing, 0);

  const mockedAll = [
    "mock.timers.enable();",
    "setTimeout(() => {}, 50);",
    "const now = Date.now() - 10;",
    "mock.timers.tick(50);",
  ].join('\n');
  assert.equal(scanTimingAndFs('tests/mock-all.test.mjs', mockedAll).timing, 0);

  const siblingLeak = [
    "test('a', (t) => {",
    "  t.mock.timers.enable({ apis: ['setTimeout'] });",
    "  setTimeout(() => {}, 100);",
    "  t.mock.timers.tick(100);",
    "});",
    "test('b', () => {",
    "  setTimeout(() => {}, 10);",
    "});",
  ].join('\n');
  assert.equal(scanTimingAndFs('tests/sibling.test.mjs', siblingLeak).timing, 1, '兄弟用例未启用 mock.timers 必须被拦截');

  const wrongApi = [
    "test('date-only', (t) => {",
    "  t.mock.timers.enable({ apis: ['Date'] });",
    "  setTimeout(() => {}, 10);",
    "});",
  ].join('\n');
  assert.equal(scanTimingAndFs('tests/wrong-api.test.mjs', wrongApi).timing, 1, '仅 mock Date 时裸 setTimeout 必须被拦截');

  const afterReset = [
    "test('reset', (t) => {",
    "  t.mock.timers.enable({ apis: ['setTimeout'] });",
    "  setTimeout(() => {}, 10);",
    "  t.mock.timers.reset();",
    "  setTimeout(() => {}, 10);",
    "});",
  ].join('\n');
  assert.equal(scanTimingAndFs('tests/reset.test.mjs', afterReset).timing, 1, 'mock.timers.reset() 后的裸 setTimeout 必须被拦截');

  const unmockedPerf = [
    "test('perf', (t) => {",
    "  t.mock.timers.enable({ apis: ['setTimeout'] });",
    "  const t0 = performance.now();",
    "  if (performance.now() - t0 > 50) throw new Error('slow');",
    "});",
  ].join('\n');
  assert.equal(scanTimingAndFs('tests/perf.test.mjs', unmockedPerf).timing, 2, 'performance.now 不受 mock.timers 豁免');
});

test('负测 4：不可读文件触发 fail-closed 报错（真实 chmod 000 与注入读失败双路径，0 skip）', () => {
  const dir = makeFixture({ 'tests/secret.test.mjs': "setTimeout(() => {}, 1);\n" });
  const rel = 'tests/secret.test.mjs';
  const abs = path.join(dir, 'tests', 'secret.test.mjs');
  const injected = rule.run(fakeCtx(dir, [rel]), {
    readFile: () => { const err = new Error('permission denied'); err.code = 'EACCES'; throw err; },
  });
  assert.ok(injected.some(f => f.level === 'error' && f.file === rel && /fail-closed/.test(f.message) && /EACCES/.test(f.message)), JSON.stringify(injected));

  let unreadable = false;
  try {
    fs.chmodSync(abs, 0o000);
    try { fs.readFileSync(abs, 'utf8'); } catch { unreadable = true; }
    if (unreadable) {
      const r = runCheck(dir);
      assert.equal(r.code, 4, r.err);
      assert.ok(r.json.data.findings.some(f => f.level === 'error' && f.file === rel && /fail-closed/.test(f.message)));
    } else {
      // root/Windows 下 chmod 000 不拦读，改由上面的注入路径断言同一 fail-closed 行为。
      assert.ok(injected.some(f => f.level === 'error' && f.file === rel));
    }
  } finally {
    fs.chmodSync(abs, 0o644);
  }
});

test('负测 5：字符串字面量内的伪 watchdog 注释不得豁免同行或下一行的裸 setTimeout', () => {
  const prevLine = "const s = '// watchdog: valid reason here';\nsetTimeout(() => {}, 10);\n";
  assert.equal(scan(prevLine).timing, 1, '字符串内伪注释不得豁免下一行');
  const sameLine = "const s = '/* watchdog: valid reason here */'; setTimeout(() => {}, 10);\n";
  assert.equal(scan(sameLine).timing, 1, '字符串内伪注释不得豁免同行');
  const tpl = "const s = `// watchdog: valid reason here`;\nsetTimeout(() => {}, 10);\n";
  assert.equal(scan(tpl).timing, 1, '模板字符串内伪注释不得豁免下一行');
});

test('负测 6：上一行代码的行尾注释不得串扰豁免下一行', () => {
  const src = "const x = 1; // watchdog: valid reason here\nsetTimeout(() => {}, 10);\n";
  assert.equal(scan(src).timing, 1);
});

test('负测 7：空白/单字符/纯符号理由不得豁免', () => {
  for (const reason of ['   a', '----', '....', 'x', '     ']) {
    const src = `// watchdog: ${reason}\nsetTimeout(() => {}, 10);\n`;
    assert.equal(scan(src).timing, 1, `理由「${reason}」必须被拒`);
  }
});

test('正测：合法同行注释与上一行纯注释行仍正常豁免', () => {
  const sameLine = "setTimeout(() => {}, 10); // watchdog: 子进程防挂死强杀看门狗\n";
  assert.equal(scan(sameLine).timing, 0);
  const prevLine = "/* watchdog: 子进程防挂死强杀看门狗 */\nsetTimeout(() => {}, 10);\n";
  assert.equal(scan(prevLine).timing, 0);
});

test('负测 8：跨 >4 行 apis 列表（含内部注释与嵌套括号）只豁免列出的 API', () => {
  const src = [
    'mock.timers.enable({',
    '  // 只 mock Date',
    '  apis: [',
    "    'Date',",
    '  ],',
    '  now: 1000,',
    '});',
    'setTimeout(() => {}, 10);',
    'const t = Date.now() - 10;',
  ].join('\n');
  assert.equal(scan(src).timing, 1, '仅 Date 被 mock 时裸 setTimeout 必红，Date.now 差值放行');
});

test('负测 9：动态或不可解析的 enable 参数 fail-closed 返回空集', () => {
  for (const line of [
    'mock.timers.enable(opts);',
    'mock.timers.enable({ apis: getApis() });',
    'mock.timers.enable({ apis: [',
  ]) {
    const src = `${line}\nsetTimeout(() => {}, 10);\n`;
    assert.equal(scan(src).timing, 1, `「${line}」必须 fail-closed`);
  }
});

test('负测 10：同行 enable(); reset(); 之后零作用域泄漏（按源码偏移顺序）', () => {
  const sameLine = 'mock.timers.enable(); mock.timers.reset(); setTimeout(() => {}, 10);\n';
  assert.equal(scan(sameLine).timing, 1, '同行 reset 之后不得泄漏豁免');
  const nextLine = 'mock.timers.enable(); mock.timers.reset();\nsetTimeout(() => {}, 10);\n';
  assert.equal(scan(nextLine).timing, 1, '下一行不得泄漏豁免');
  const ordered = 'mock.timers.enable(); setTimeout(() => {}, 1); mock.timers.reset(); setTimeout(() => {}, 2);\n';
  assert.equal(scan(ordered).timing, 1, '仅 reset 之前的调用豁免');
});

test('负测 11：mock.timers.enable 引号键 apis 与 spread/未知/不可识别属性均 fail-closed（PRRT_kwDOVq_rlM7I9SeF）', () => {
  for (const call of [
    "mock.timers.enable({ 'apis': ['Date'] });",
    'mock.timers.enable({ "apis": [\'Date\'] });',
    "mock.timers.enable({ /* c */ 'apis' /* c */ : ['Date'], now: 0 });",
    'mock.timers.enable({ ...opts });',
    "mock.timers.enable({ apis: ['setTimeout'], ...opts });",
    'mock.timers.enable({ unknownProp: 1 });',
    "mock.timers.enable({ 'unknownProp': 1 });",
    "mock.timers.enable({ apis: ['setTimeout'], extra: 1 });",
    "mock.timers.enable({ apis: ['setTimeout'], 'apis': ['Date'] });",
    "mock.timers.enable({ ['apis']: ['Date'] });",
    'mock.timers.enable({ apis });',
    "mock.timers.enable({ 'ap\\x69s': ['Date'] });",
    "mock.timers.enable({ apis: ['Date'] } || {});",
  ]) {
    const src = `${call}\nsetTimeout(() => {}, 10);\n`;
    assert.equal(scan(src).timing, 1, `「${call}」后的裸 setTimeout 必须被拦截`);
  }

  for (const valid of [
    "mock.timers.enable({ apis: ['setTimeout'] });",
    "mock.timers.enable({ 'apis': ['setTimeout'], now: 0 });",
    'mock.timers.enable({ now: 0 });',
    "mock.timers.enable({ 'now': new Date(2020, 0, 1) });",
    'mock.timers.enable({ now: 1000, });',
  ]) {
    const src = `${valid}\nsetTimeout(() => {}, 10);\n`;
    assert.equal(scan(src).timing, 0, `合法调用「${valid}」应放行 setTimeout`);
  }
});

test('本仓库：core.timing-fs-hygiene 棘轮门禁全绿（0 新增、0 超标、0 待下调）', () => {
  const r = runCheck(ROOT);
  assert.equal(r.code, 0, JSON.stringify(r.json?.data?.findings?.filter(f => f.level === 'error'), null, 2));
});

test('负测 12：chmod 000 不可读目录 fail-closed 报错（真实 POSIX + 注入 readdirSync EACCES 双路径，0 skip）', () => {
  const dir = makeFixture({
    'tests/ok.test.mjs': 'export const ok = true;\n',
    'vault/hidden.test.mjs': 'export const hidden = true;\n',
  });
  // 注入路径：跨平台确定性（Windows / root UID 0 下 chmod 不拦读也能覆盖）。
  const injected = rule.run(fakeCtx(dir, []), {
    fs: {
      ...fs,
      readdirSync: (p, o) => {
        if (String(p).includes(`${path.sep}vault`)) {
          const err = new Error('permission denied');
          err.code = 'EACCES';
          throw err;
        }
        return fs.readdirSync(p, o);
      },
    },
  });
  assert.ok(
    injected.some(f => f.level === 'error' && f.file === 'vault' && /fail-closed/.test(f.message) && /EACCES/.test(f.message)),
    JSON.stringify(injected),
  );

  const abs = path.join(dir, 'vault');
  fs.chmodSync(abs, 0o000);
  let unreadable = false;
  try { fs.readdirSync(abs); } catch { unreadable = true; }
  try {
    if (unreadable) {
      const r = runCheck(dir);
      assert.equal(r.code, 4, r.err);
      assert.ok(r.json.data.findings.some(f => f.level === 'error' && f.file === 'vault' && /fail-closed/.test(f.message)));
    } else {
      assert.ok(injected.some(f => f.level === 'error' && f.file === 'vault'));
    }
  } finally {
    fs.chmodSync(abs, 0o755);
  }
});

test('负测 13：仓外与悬空 symlink 报 error，仓库内 symlink 记 info 且不跟随读取（真实 symlink + 注入双路径）', () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-timing-out-'));
  made.push(outside);
  fs.writeFileSync(path.join(outside, 'ext.mjs'), 'export const e = 1;\n');
  const dir = makeFixture({ 'tests/real.mjs': "import fs from 'node:fs';\nfs.rmSync('a');\n" });
  const linkDefs = [
    ['ext.mjs', path.join(outside, 'ext.mjs')],
    ['dangling.mjs', path.join(outside, 'gone.mjs')],
    ['inlink.mjs', 'real.mjs'],
    ['placeholder.mjs', 'missing-inside.mjs'],
  ];
  let realLinks = false;
  try {
    for (const [name, target] of linkDefs) fs.symlinkSync(target, path.join(dir, 'tests', name));
    realLinks = true;
  } catch {
    // Windows 无 symlink 特权：改放实体文件并用注入 fs 伪装 lstat/realpath，覆盖同一判定路径。
    for (const [name] of linkDefs) fs.writeFileSync(path.join(dir, 'tests', name), 'export const s = 1;\n');
  }
  const res = realLinks
    ? rule.run(fakeCtx(dir, []), {})
    : rule.run(fakeCtx(dir, []), {
      fs: {
        ...fs,
        lstatSync: (p) => {
          if (linkDefs.some(([name]) => String(p).endsWith(`${path.sep}${name}`))) {
            return { isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false };
          }
          return fs.lstatSync(p);
        },
        realpathSync: (p) => {
          if (String(p).endsWith(`${path.sep}dangling.mjs`)) {
            const err = new Error('no such file');
            err.code = 'ENOENT';
            throw err;
          }
          if (String(p).endsWith(`${path.sep}ext.mjs`)) return path.join(outside, 'ext.mjs');
          return path.join(dir, 'tests', 'real.mjs');
        },
      },
    });
  const errs = res.filter(f => f.level === 'error');
  assert.ok(errs.some(f => f.file === 'tests/ext.mjs' && /仓库外部/.test(f.message)), JSON.stringify(res));
  assert.ok(errs.some(f => f.file === 'tests/dangling.mjs' && /悬空/.test(f.message)), JSON.stringify(res));
  assert.ok(res.some(f => f.level === 'info' && f.file === 'tests/inlink.mjs'), JSON.stringify(res));
  assert.ok(res.some(f => f.level === 'info' && f.file === 'tests/placeholder.mjs'), JSON.stringify(res), '仓库内占位悬空链接记 info 不误伤');
  // 真实路径上的 real.mjs 仍被正常扫描（裸 rmSync 被计数）。
  assert.ok(errs.some(f => f.file === 'tests/real.mjs' && /裸 rename\/rm/.test(f.message)), JSON.stringify(res));
});

test('负测 14：无花括号控制流与单表达式箭头体内的 mock.timers.enable 不授予豁免（P1-2）', () => {
  for (const [label, head] of [
    ['if', 'if (false) mock.timers.enable();'],
    ['else', 'if (x) {} else mock.timers.enable();'],
    ['while', 'while (c) mock.timers.enable();'],
    ['for', 'for (;;) mock.timers.enable();'],
    ['with', 'with (o) mock.timers.enable();'],
    ['do', 'do mock.timers.enable(); while (c);'],
  ]) {
    const src = `${head} { setTimeout(() => {}, 10); }\n`;
    assert.equal(scan(src).timing, 1, `${label} 单语句体 enable 不得豁免后续真实计时调用`);
  }
  assert.equal(scan('const f = () => mock.timers.enable();\n{ setTimeout(() => {}, 10); }\n').timing, 1, '单表达式箭头体 enable 不得豁免');
  assert.equal(scan('const f = () =>\n  mock.timers.enable();\n{ setTimeout(() => {}, 10); }\n').timing, 1, '跨行单表达式箭头体同样不得豁免');

  // 对照组：块体/块级语句内的 enable 仍正常授予同块豁免。
  assert.equal(scan('if (x) { mock.timers.enable(); setTimeout(() => {}, 10); }\n').timing, 0, '块体内 enable 仍豁免同块调用');
  assert.equal(scan('const f = () => { mock.timers.enable(); setTimeout(() => {}, 10); };\n').timing, 0, '箭头块体 enable 仍豁免同块调用');
  assert.equal(scan('mock.timers.enable();\nsetTimeout(() => {}, 10);\n').timing, 0, '裸 enable 语句仍豁免');
});

test('负测 15：控制头 ) 后正则字面量消歧 + EOF 未闭合字符串/模板/块注释/正则 fail-closed（P1-2）', () => {
  // `)` 后 `/` 必须按正则解析：`"` 不得启动字符串吞噬到 EOF，后续 setTimeout 必须正常被抓。
  const disambig = 'if (a) /"/.test(b); setTimeout(() => {}, 10);\n';
  const hit = scan(disambig);
  assert.equal(hit.timing, 1, '正则字面量消歧后 setTimeout 必红');
  assert.deepEqual(hit.lexErrors, [], '合法正则不得产生 EOF 未闭合误报');
  // 除法仍是除法：连续除号表达式不得被误判成正则。
  assert.deepEqual(scan('const q = a / b / c;\nsetTimeout(() => {}, 10);\n').lexErrors, [], '除法表达式不得误报 EOF 未闭合');

  const eofCases = [
    ["'unterminated", 'string'],
    ['`unterminated', 'template'],
    ['/* unterminated', 'block-comment'],
    ['x = /unterminated', 'regex'],
    ['const t = `tpl ${expr', 'template'],
  ];
  for (const [src, kind] of eofCases) {
    const r = scan(src);
    assert.ok(r.lexErrors.some(e => e.kind === kind), `「${src}」必须报 EOF 未闭合 ${kind}：${JSON.stringify(r.lexErrors)}`);
  }

  // run 层 fail-closed：fixture 文件含未闭合字符串 → level:error 违规。
  const dir = makeFixture({ 'tests/broken.test.mjs': "const s = 'oops" });
  const res = rule.run(fakeCtx(dir, []), {});
  assert.ok(res.some(f => f.level === 'error' && f.file === 'tests/broken.test.mjs' && /EOF 未闭合字符串/.test(f.message)), JSON.stringify(res));
});

test('负测 16：嵌套块 mock.timers.reset() 同步清掉外层同 controller 豁免（PRRT_kwDOVq_rlM7I9ji2）', () => {
  const finallyCase = 'try { t.mock.timers.enable(); } finally { t.mock.timers.reset(); } setTimeout(() => {}, 10);\n';
  assert.equal(scan(finallyCase).timing, 1, 'finally 内 reset 后外层 setTimeout 必红');
  const innerBlock = 't.mock.timers.enable(); try { t.mock.timers.reset(); } catch {} setTimeout(() => {}, 10);\n';
  assert.equal(scan(innerBlock).timing, 1, '内层块 reset 必须清掉外层 enable 的豁免');
  // 对照：reset 之前同块调用仍豁免，reset 之后才拦截。
  const before = 't.mock.timers.enable(); setTimeout(() => {}, 1); t.mock.timers.reset(); setTimeout(() => {}, 2);\n';
  assert.equal(scan(before).timing, 1, '仅 reset 之前的调用豁免');
});

test('负测 17：ESM 解构/别名/默认/命名空间导入与可选链裸 rm/rename 全部命中（P1-3）', () => {
  assert.equal(scan("import { rm, rename as mv } from 'node:fs/promises';\nawait rm('a');\nawait mv?.('a', 'b');\n", 'tools/x.mjs').rawFs, 2);
  assert.equal(scan("import nodeFs from 'node:fs';\nnodeFs.rmSync('a');\nnodeFs.promises.rm?.('b');\nnodeFs?.rmSync?.('c');\n", 'tools/x.mjs').rawFs, 3);
  assert.equal(scan("import * as fsp from 'node:fs/promises';\nfsp.rm?.('x');\n", 'tools/x.mjs').rawFs, 1);
  assert.equal(scan("import { promises as fsPromises } from 'node:fs';\nfsPromises?.rename?.('a', 'b');\n", 'tools/x.mjs').rawFs, 1);
  assert.equal(scan("import fs from 'node:fs';\nfs.rm?.('a');\nfs.renameSync?.('a', 'b');\n", 'tools/x.mjs').rawFs, 2);
  // 多行花括号子句 + node: 前缀可省。
  assert.equal(scan("import {\n  rm,\n  rename as mv,\n} from 'fs/promises';\nrm('a');\nmv('a', 'b');\n", 'tools/x.mjs').rawFs, 2);
  assert.equal(scan("import syncFs from 'node:fs';\nsyncFs.renameSync('a', 'b');\n", 'tools/x.mjs').rawFs, 1);
});

test('负测 18：timers 命名空间/别名导入与 globalThis/global/window 计时调用全部命中（P1-3）', () => {
  assert.equal(scan("import * as timers from 'node:timers';\ntimers.setTimeout(() => {}, 10);\ntimers?.setTimeout?.(() => {}, 10);\n").timing, 2);
  assert.equal(scan("import timers from 'node:timers';\ntimers.setInterval(() => {}, 10);\n").timing, 1);
  assert.equal(scan("import { setTimeout as nodeSetTimeout } from 'node:timers';\nnodeSetTimeout(() => {}, 1);\n").timing, 1);
  assert.equal(scan("import { setTimeout as delay } from 'node:timers/promises';\ndelay(10);\n").timing, 1);
  assert.equal(scan('globalThis.setTimeout(() => {}, 10);\nglobalThis.setTimeout?.(() => {}, 10);\nglobal?.setTimeout?.(() => {}, 1);\nwindow.setTimeout?.(() => {}, 1);\n').timing, 4);
  assert.equal(scan('setTimeout?.(() => {}, 10);\n').timing, 1, '裸 setTimeout 可选链调用必红');
});

test('正测边界：未导入 fs/timers 的局部同名变量不误报（P1-3 精确性）', () => {
  const local = "function wait() {}\nwait(10);\nconst foo = { rename(p) { return p; } };\nfoo.rename('a');\nconst timers = { setTimeout() {} };\ntimers.setTimeout(() => {}, 1);\n";
  const r = scan(local, 'tools/ok.mjs');
  assert.equal(r.timing, 0, '局部 timers 对象成员不得误报');
  assert.equal(r.rawFs, 0, '非导入 foo.rename 不得误报');
});
