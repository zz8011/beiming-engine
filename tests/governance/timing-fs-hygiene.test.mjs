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
import { BASELINE_FILE, scanTimingAndFs } from '../../tools/repo-check/rules/core/timing-fs-hygiene.mjs';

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
  assert.deepEqual(scanTimingAndFs('tests/a.test.mjs', annotated), { timing: 0, rawFs: 0, firstTimingLine: 0, firstFsLine: 0 });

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

test('本仓库：core.timing-fs-hygiene 棘轮门禁全绿（0 新增、0 超标、0 待下调）', () => {
  const r = runCheck(ROOT);
  assert.equal(r.code, 0, JSON.stringify(r.json?.data?.findings?.filter(f => f.level === 'error'), null, 2));
});
