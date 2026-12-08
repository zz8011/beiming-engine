import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { formatPolicyTables, POLICY_TABLES } from '../../engine/form/policy-mlp.js';
import { writeTable } from '../../tools/policy/distill.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const runtime = join(root, 'engine', 'form', 'policy-mlp.js');
const cli = join(root, 'tools', 'policy', 'distill.mjs');
const small = ['hull', '--train-from', '10000', '--train-count', '1', '--val-from', '20000', '--val-count', '1', '--epochs', '3'];
const section = /^\/\/ === POLICY_WEIGHTS_START ===\r?\n[\s\S]*?^\/\/ === POLICY_WEIGHTS_END ===\r?\n/m;
function run(...args) {
  // 给慢速机器留足多轮精确切分时间，超时只用于清理卡住的子进程。
  const result = spawnSync(process.execPath, [cli, ...args, '--json'], { encoding: 'utf8', timeout: 300_000 });
  assert.ifError(result.error);
  const envelope = JSON.parse(result.stdout);
  assert.equal(result.status, envelope.exitCode, result.stderr);
  return envelope;
}
function workspaceCopy(t) {
  const dir = mkdtempSync(join(root, '.policy-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const target = join(dir, 'policy-mlp.js');
  copyFileSync(runtime, target);
  return target;
}

test('小规模蒸馏在线程数变化后逐字节一致，未通过验收时保留原文件', t => {
  const a = workspaceCopy(t), b = workspaceCopy(t);
  const before = readFileSync(a, 'utf8');
  const first = run(...small, '--jobs', '1', '--target', a);
  const second = run(...small, '--jobs', '2', '--target', b);
  assert.ok([0, 4].includes(first.exitCode));
  assert.equal(second.exitCode, first.exitCode);
  assert.deepStrictEqual(first.data, second.data);
  const data = first.data;
  assert.equal(data.groups, 7);
  assert.equal(data.rows, 294);
  assert.equal(data.bytes, 1248);
  assert.deepStrictEqual(data.table.dims, [16, 32, 16, 1]);
  assert.equal(data.gates.find(g => g.name === 'ringConcavity').value, null);
  assert.deepStrictEqual(readFileSync(a), readFileSync(b));
  const after = readFileSync(a, 'utf8');
  if (first.exitCode === 0) {
    assert.equal(data.written, true);
    assert.equal(after.replace(section, ''), before.replace(section, ''));
    assert.equal(after.match(section)[0], formatPolicyTables({ hull: data.table }));
  } else {
    assert.equal(data.written, false);
    assert.equal(first.error.code, 'contract.policy-gate');
    assert.equal(after, before);
  }
});

test('未知策略、损坏的标记与空训练数据给出各自的退出码', t => {
  const unknown = run('foo');
  assert.equal(unknown.exitCode, 2);
  assert.equal(unknown.error.code, 'usage.unknown-policy');
  const target = workspaceCopy(t);
  const empty = run('hull', '--train-count', '0', '--jobs', '1', '--target', target);
  assert.equal(empty.exitCode, 4);
  assert.equal(empty.error.code, 'contract.policy-no-data');
  const original = readFileSync(target, 'utf8');
  for (const bad of [original.replace('// === POLICY_WEIGHTS_END ===', ''), original + '// === POLICY_WEIGHTS_START ===\n']) {
    writeFileSync(target, bad);
    const broken = run(...small, '--target', target);
    assert.equal(broken.exitCode, 4);
    assert.equal(broken.error.code, 'contract.policy-markers');
    assert.equal(readFileSync(target, 'utf8'), bad);
  }
});

test('仓库内只有凸包表，权重区间符合运行库的逐字节格式', () => {
  assert.deepStrictEqual(Object.keys(POLICY_TABLES), ['hull']);
  assert.equal(readFileSync(runtime, 'utf8').match(section)[0], formatPolicyTables(POLICY_TABLES));
});

test('写回只把目标文件当文本读：不执行其中的代码，区间外的代码原样保留', async t => {
  const target = workspaceCopy(t);
  const extra = "\nimport { writeFileSync } from 'node:fs';\nwriteFileSync(new URL('./ran.txt', import.meta.url), 'x');\n";
  const before = readFileSync(target, 'utf8') + extra;
  writeFileSync(target, before);
  await writeTable(target, POLICY_TABLES.hull);
  assert.equal(existsSync(join(dirname(target), 'ran.txt')), false);
  assert.equal(readFileSync(target, 'utf8'), before);
});

test('区间里混进别的代码、区间外另有同名声明时拒绝写回，文件不变', async t => {
  const target = workspaceCopy(t);
  const original = readFileSync(target, 'utf8');
  const end = '// === POLICY_WEIGHTS_END ===';
  for (const bad of [
    original.replace(end, 'export const keep = 1;\n' + end),
    original.replace('  hull: Object.freeze(', '  hull: Object.freeze(/* 手改 */'),
    original + 'const POLICY_TABLES = 1;\n',
  ]) {
    writeFileSync(target, bad);
    await assert.rejects(async () => writeTable(target, POLICY_TABLES.hull), { code: 'contract.policy-section' });
    const refused = run(...small, '--target', target);
    assert.equal(refused.exitCode, 4);
    assert.equal(refused.error.code, 'contract.policy-section');
    assert.equal(readFileSync(target, 'utf8'), bad);
  }
});

test('目标文件不是合法 UTF-8 时拒绝写回，区间外的原始字节不变', async t => {
  const target = workspaceCopy(t);
  const bad = Buffer.concat([readFileSync(target), Buffer.from('const caf', 'latin1'), Buffer.of(0xe9), Buffer.from(' = 1;\n', 'latin1')]);
  writeFileSync(target, bad);
  await assert.rejects(async () => writeTable(target, POLICY_TABLES.hull), { code: 'contract.policy-encoding' });
  const refused = run(...small, '--target', target);
  assert.equal(refused.exitCode, 4);
  assert.equal(refused.error.code, 'contract.policy-encoding');
  assert.deepStrictEqual(readFileSync(target), bad);
});
