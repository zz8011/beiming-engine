// blender-skips：CI 的 blender 任务读回 TAP 报告判跳过。没写原因的跳过不过；名单内的原因放行；名单外的原因不过；报告读不到或零用例不过。
// TAP 由 node --test 对临时目录里现写的小测试文件真跑出来（零用例那条除外，见用例里的说明）。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { REPO } from './helpers.mjs';
import { checkBlenderTap } from './blender-skips.mjs';

const CLI = path.join(REPO, 'tests/ci/blender-skips.mjs');

function tmp(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-blender-skips-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

// 现写一个测试文件，用 node --test 的 TAP 报告跑出来，返回报告路径
function tapOf(t, body) {
  const dir = tmp(t);
  fs.writeFileSync(path.join(dir, 'x.test.mjs'), `import test from 'node:test';\n${body}\n`);
  const tap = path.join(dir, 'x.tap');
  // 去掉 NODE_TEST_CONTEXT：带着它，子进程的 node --test 会把结果交回外层测试，不写报告文件
  const { NODE_TEST_CONTEXT: _ctx, ...env } = process.env;
  spawnSync(process.execPath, ['--test', '--test-reporter=tap', `--test-reporter-destination=${tap}`, 'x.test.mjs'], { cwd: dir, env, encoding: 'utf8' });
  return tap;
}

const cli = file => spawnSync(process.execPath, [CLI, file], { encoding: 'utf8' });

test('没写原因的跳过（{ skip: !BLENDER } 这类）不过；用例名里转义的 \\# SKIP 不算原因', (t) => {
  const tap = tapOf(t, "test('名字里有 # SKIP 本机没有 Blender', { skip: true }, () => {});\ntest('真跑', () => {});");
  const r = checkBlenderTap(fs.readFileSync(tap, 'utf8'));
  assert.equal(r.ok, false);
  assert.equal(r.total, 2);
  assert.equal(r.bad.length, 1);
  assert.equal(r.bad[0].reason, '');
  const c = cli(tap);
  assert.equal(c.status, 1);
  assert.match(c.stdout, /::error::跳过没写原因/);
});

test('名单内的原因放行：核心渲染程序没编好、起不来，标准答案目录没配，只在 Windows 测，场景脚本不在仓库里', (t) => {
  const tap = tapOf(t, [
    "test('a', (t) => { t.skip('没有编好的核心渲染程序：没有编好的渲染程序 core-render（core-render-x）'); });",
    "test('b', (t) => { t.skip('core-render 无法初始化 GPU：第一行\\n第二行'); });",
    "test('c', (t) => { t.skip('找不到 cargo（PATH 与 ~/.cargo/bin 里都没有）'); });",
    "test('d', (t) => { t.skip('没有上游的缓存（x，打场景包要用）'); });",
    "test('e', { skip: 'BEIMING_L17_TRUTH_DIR is not configured' }, () => {});",
    "test('f', { skip: '仅在 Windows 验证原生空目录覆盖行为' }, () => {});",
    "test('g', { skip: '缺少本机场景脚本' }, () => {});",
    "test('h', () => {});",
  ].join('\n'));
  const r = checkBlenderTap(fs.readFileSync(tap, 'utf8'));
  assert.deepEqual(r.problems, []);
  assert.equal(r.skips.length, 7);
  assert.equal(r.total, 8);
  const c = cli(tap);
  assert.equal(c.status, 0, c.stdout);
  assert.match(c.stdout, /共 8 个用例，跳过 7 个，其中不放行 0 个/);
});

test('名单外的原因不过：找不到 Blender、版本不对、没有 Python 都算', (t) => {
  for (const reason of ['本机没有 Blender', '本机没有 Blender 5.2', 'Blender 5.1.0', '本机没有 Python 3.8 以上', '没有编好的核心渲染程序']) {
    const tap = tapOf(t, `test('a', { skip: ${JSON.stringify(reason)} }, () => {});\ntest('b', () => {});`);
    const r = checkBlenderTap(fs.readFileSync(tap, 'utf8'));
    assert.equal(r.ok, false, reason);
    assert.equal(r.bad.length, 1, reason);
    assert.equal(cli(tap).status, 1, reason);
  }
});

test('报告读不到、没有用例都不过', (t) => {
  const dir = tmp(t);
  const missing = cli(path.join(dir, '不存在.tap'));
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /::error::读不到 TAP 报告/);
  assert.equal(cli('').status, 1);
  fs.writeFileSync(path.join(dir, 'empty.tap'), '');
  assert.equal(cli(path.join(dir, 'empty.tap')).status, 1);
  // 空的测试文件 node --test 也记 1 个用例，零用例的报告只能手写汇总行
  fs.writeFileSync(path.join(dir, 'zero.tap'), 'TAP version 13\n1..0\n# tests 0\n# pass 0\n');
  assert.equal(checkBlenderTap(fs.readFileSync(path.join(dir, 'zero.tap'), 'utf8')).total, 0);
  assert.equal(cli(path.join(dir, 'zero.tap')).status, 1);
});
