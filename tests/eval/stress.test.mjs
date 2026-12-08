// 网格整备压力评测：生成的网格、单个网格的结果规则、整批统计、确定性、判定、对照组和命令行。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashMesh, makeMesh, meshStats } from '../../engine/form/bvh.js';
import { FAMILIES, STEPS, conditionMesh, makeStressCase, runStress, runStressCase, stressVerdict } from '../../tools/eval/stress.mjs';

const ENTRY = fileURLToPath(new URL('../../tools/eval/stress.mjs', import.meta.url));
const r4 = x => Math.round(x * 1e4) / 1e4;
const step = (report, name) => report.steps.find(s => s.step === name);
const counts = s => ({ runs: s.runs, ok: s.ok, unmet: s.unmet, error: s.error, skipped: s.skipped });
function cli(args) {
  const env = { ...process.env };
  delete env.BNE_COND_BIN;
  delete env.BNE_ALLOW_VERSION;
  return spawnSync(process.execPath, [ENTRY, ...args], { encoding: 'utf8', env, timeout: 120000 });
}

test('种子 1 的前九个网格：每族的原始状态和整备后的状态', () => {
  const table = [
    [0, 'clean', 'torus', 320, 160, true, 1, 320, true, 1, 0.4351],
    [1, 'holes', 'sphere', 319, 162, false, 1, 320, true, 1, 3.0436],
    [2, 'flipped', 'cylinder', 48, 26, false, 1, 48, true, 1, 0.6053],
    [3, 'nonmanifold', 'sphere', 82, 43, false, 1, 80, true, 1, 1.0548],
    [4, 'degenerate', 'cylinder', 35, 19, false, 2, 32, true, 1, 1.2701],
    [5, 'debris', 'torus', 204, 108, true, 4, 192, true, 1, 0.2809],
    [6, 'soup', 'box', 192, 576, false, 192, 192, true, 1, 2.3694],
    [7, 'selfx', 'box', 192, 98, true, 1, 192, true, 1, 1.0687],
    [8, 'scan', 'sphere', 90, 55, false, 4, 80, true, 1, 122230.0295],
  ];
  for (const [i, family, shape, nTris, nVerts, watertight, components, tris2, watertight2, components2, volume2] of table) {
    const cs = makeStressCase(1, i), a = meshStats(cs.mesh), b = meshStats(conditionMesh(cs.mesh));
    assert.deepEqual([cs.index, cs.family, cs.shape, a.nTris, a.nVerts, a.watertight, a.components, b.nTris, b.watertight, b.components, r4(b.volume)],
      [i, family, shape, nTris, nVerts, watertight, components, tris2, watertight2, components2, volume2], `第 ${i} 个`);
    assert.equal(hashMesh(makeStressCase(1, i).mesh), hashMesh(cs.mesh));
  }
  assert.notEqual(hashMesh(makeStressCase(2, 0).mesh), hashMesh(makeStressCase(1, 0).mesh));
});

test('单个网格：未达标照样往下走，报错让下游跳过，只给指定族的步骤不出现', () => {
  const { steps } = runStressCase({ index: 0, family: 'clean', shape: 'box', mesh: makeMesh({ verts: [0, 0, 0, 1, 0, 0, 0, 0, -1], tris: [0, 1, 2] }) });
  assert.deepEqual(steps.orient, { outcome: 'unmet', detail: '体积不为正' });
  assert.ok(steps.topology);
  assert.notEqual(steps.topology.outcome, 'skipped');
  assert.ok(!Object.hasOwn(steps, 'voxel'));
  assert.equal(steps.physics.outcome, 'error');
  assert.match(steps.physics.detail, /^RangeError: /);
  assert.equal(steps.quantize.outcome, 'ok');
  assert.deepEqual(steps.lod, { outcome: 'unmet', detail: '面数没有减少' });
});

function checkNine(r, k) {
  assert.equal(r.path, 'js');
  assert.equal(r.cond, null);
  assert.deepEqual(r.unexpected, []);
  assert.deepEqual(r.steps.map(s => s.step), STEPS.map(s => s.name));
  assert.equal(r.steps.length, 18);
  for (const s of r.steps) {
    if (['topology', 'subdiv', 'glb', 'quantize'].includes(s.step)) continue;
    const n = s.step === 'voxel' ? 2 * k : 9 * k;
    assert.deepEqual(counts(s), { runs: n, ok: n, unmet: 0, error: 0, skipped: 0 }, s.step);
    assert.deepEqual(s.failures, [], s.step);
  }
  for (const [name, detail] of [['topology', '有自交'], ['subdiv', '有翻面']]) {
    assert.deepEqual(counts(step(r, name)), { runs: 9 * k, ok: 8 * k, unmet: k, error: 0, skipped: 0 }, name);
    assert.deepEqual(step(r, name).failures, [{ detail, count: k, families: ['selfx'] }], name);
  }
  const glb = step(r, 'glb');
  assert.deepEqual(counts(glb), { runs: 9 * k, ok: 8 * k, unmet: 0, error: k, skipped: 0 });
  assert.equal(glb.failures.length, 1);
  assert.equal(glb.failures[0].count, k);
  assert.deepEqual(glb.failures[0].families, ['selfx']);
  assert.match(glb.failures[0].detail, /^Error: /);
  assert.deepEqual(counts(step(r, 'quantize')), { runs: 9 * k, ok: 8 * k, unmet: 0, error: 0, skipped: k });
  assert.deepEqual(step(r, 'quantize').failures, [{ detail: '前一步没有结果', count: k, families: ['selfx'] }]);
  assert.deepEqual(r.families.map(f => f.family), FAMILIES);
  for (const f of r.families) {
    const selfx = f.family === 'selfx';
    assert.deepEqual(f, { family: f.family, cases: k, clean: selfx ? 0 : k, expected: selfx ? 4 * k : 0, unexpected: 0 }, f.family);
  }
}

test('九个网格：只有自交族在预期的步骤失败', async () => {
  const r = await runStress({ count: 9, seed: 1 });
  checkNine(r, 1);
  assert.deepEqual(Object.keys(r.timing), STEPS.map(s => s.name));
  for (const s of r.steps) assert.equal(r.timing[s.step].runs, s.runs - s.skipped, s.step);
  assert.equal(r.timing.voxel.runs, 2);
  assert.equal(r.timing.quantize.runs, 8);
});

test('十八个网格：每族两个，数字都翻倍', async () => {
  checkNine(await runStress({ count: 18, seed: 1 }), 2);
});

test('同样的参数跑两次，除耗时外逐位相同', async () => {
  const a = await runStress({ count: 9, seed: 7 }), b = await runStress({ count: 9, seed: 7 });
  delete a.timing;
  delete b.timing;
  assert.deepEqual(a, b);
});

test('判定：没有不该失败的失败时为空，否则指出第一处', () => {
  assert.equal(stressVerdict({ unexpected: [] }), null);
  const e = stressVerdict({ unexpected: [{ index: 3, family: 'nonmanifold', shape: 'box', step: 'holes', outcome: 'unmet', detail: '仍有边界边' }, { index: 5 }] });
  assert.equal(e.code, 'contract.stress-unexpected');
  assert.equal(e.exitCode, 4);
  assert.equal(e.message, '2 处不该失败的失败，第一处：第 3 个网格（nonmanifold）的 holes：仍有边界边');
});

test('对照组用替身外置工具：只记错误码，不影响不该失败的失败', async () => {
  const cond = { exe: 'fake', version: '9.9.9', verified: false };
  const after = (args, flag) => args[args.indexOf(flag) + 1];
  const copy = async (exe, args) => { copyFileSync(after(args, '--in'), after(args, '--out')); return { code: 0, stdout: '{}', stderr: '' }; };
  const r = await runStress({ count: 9, seed: 1, condPipe: '| weld()', cond, spawn: copy });
  assert.equal(r.path, 'js+cond');
  assert.equal(r.cond.pipe, '| weld()');
  assert.equal(r.cond.version, '9.9.9');
  assert.equal(r.cond.verified, false);
  assert.deepEqual(r.cond.families.map(f => f.family), FAMILIES);
  for (const f of r.cond.families) {
    assert.deepEqual(f, f.family === 'selfx'
      ? { family: 'selfx', runs: 1, ok: 0, failures: [{ code: 'contract.cond-glb', count: 1 }] }
      : { family: f.family, runs: 1, ok: 1, failures: [] }, f.family);
  }
  assert.equal(r.timing.cond.runs, 9);
  assert.deepEqual(r.unexpected, []);

  const rollback = await runStress({ count: 9, seed: 1, condPipe: '| weld()', cond, spawn: async () => ({ code: 3, stdout: '{}', stderr: '' }) });
  for (const f of rollback.cond.families) assert.deepEqual(f.failures, [{ code: 'contract.cond-rollback', count: 1 }], f.family);

  const crash = await runStress({ count: 2, seed: 1, condPipe: '| weld()', cond,
    spawn: async () => ({ code: 9, stdout: '', stderr: 'boom ' + join(tmpdir(), 'x') }) });
  for (const f of crash.cond.families.slice(0, 2)) assert.deepEqual(f.failures, [{ code: 'failure.cond-run', count: 1 }], f.family);
  const text = JSON.stringify(crash);
  assert.ok(!text.includes('boom'));
  assert.ok(!text.includes(tmpdir()));
});

test('命令行：信封、范围检查、缺外置工具和人读输出', () => {
  const ok = cli(['--count', '9', '--strict', '--json']);
  assert.equal(ok.status, 0, ok.stderr);
  const env = JSON.parse(ok.stdout);
  assert.equal(env.ok, true);
  assert.equal(env.command, 'eval:stress');
  assert.equal(env.data.count, 9);
  assert.equal(env.data.path, 'js');
  assert.deepEqual(env.data.unexpected, []);

  for (const args of [['--count', '0'], ['--count', '10001'], ['--seed', '2147483648']]) {
    const r = cli([...args, '--json']);
    assert.equal(r.status, 2, args.join(' '));
    const { error } = JSON.parse(r.stdout);
    assert.equal(error.code, 'usage.bad-value', args.join(' '));
    if (args[1] === '10001') assert.equal(error.message, '--count 要在 1 到 10000 之间：10001');
  }

  const noTool = cli(['--count', '1', '--cond-pipe', '| weld()', '--json']);
  assert.equal(noTool.status, 3, noTool.stderr);
  assert.equal(JSON.parse(noTool.stdout).error.code, 'env.no-cond');

  const human = cli(['--count', '9']);
  assert.equal(human.status, 0, human.stderr);
  assert.equal(human.stdout.trimEnd().split('\n').at(-1), '不该失败的失败 0 处（9 个网格，种子 1，路径 js）');
});
