// tools/eval/bench-kernels.mjs：合成场景、比对函数与命令行的退出码和输出。不断言时间。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { diff, digest, scenes } from '../../tools/eval/bench-kernels.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SCRIPT = join(ROOT, 'tools', 'eval', 'bench-kernels.mjs');
const run = args => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', windowsHide: true, timeout: 120_000 });
const NAMES = ['gate', 'critic', 'validate'];

function runJson(args) {
  const r = run([...args, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const env = JSON.parse(r.stdout);
  assert.equal(env.ok, true);
  return env.data.kernels;
}

test('默认计时：三个算法依次给出耗时和摘要，两次摘要相同', () => {
  const first = runJson(['--size', '32', '--reps', '1']);
  assert.deepEqual(first.map(k => k.name), NAMES);
  for (const k of first) {
    assert.ok(Number.isFinite(k.bestMs) && k.bestMs >= 0);
    assert.match(k.digest, /^[0-9a-f]{64}$/);
    assert.equal('identical' in k, false);
  }
  const second = runJson(['--size', '32', '--reps', '1']);
  assert.deepEqual(second.map(k => k.digest), first.map(k => k.digest));
});

test('和本仓库自己对拍时三个算法都相同', () => {
  const kernels = runJson(['--size', '32', '--reps', '1', '--baseline', ROOT]);
  assert.deepEqual(kernels.map(k => k.name), NAMES);
  for (const k of kernels) {
    assert.equal(k.identical, true);
    assert.equal(k.baselineDigest, k.digest);
  }
});

test('边长越界与对拍目录缺文件按用法错退出', () => {
  assert.equal(run(['--size', '8']).status, 2);
  const dir = mkdtempSync(join(tmpdir(), 'bench-kernels-'));
  try {
    const r = run(['--baseline', dir]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /对拍目录里缺/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('对拍仓库的输出不同时退出 4，报出是哪个算法、第一处不同在哪', () => {
  // 对拍目录里放三个同名的替身算法：放行判定只回一个结论，和本仓库的输出在 decision 之前的键上就不同。
  const dir = mkdtempSync(join(tmpdir(), 'bench-kernels-'));
  try {
    mkdirSync(join(dir, 'engine', 'look'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), '{ "type": "module" }');
    writeFileSync(join(dir, 'engine', 'look', 'proj-gate.js'), 'export const gateProjection = () => ({ decision: "stub", weighted: [] });\n');
    writeFileSync(join(dir, 'engine', 'look', 'proj-critic.js'), 'export const critiqueProjection = () => ({});\n');
    writeFileSync(join(dir, 'engine', 'look', 'proj-validate.js'), 'export const crossViewAgreement = () => ({});\n');
    const r = run(['--size', '32', '--reps', '1', '--baseline', dir, '--json']);
    assert.equal(r.status, 4, r.stderr);
    const env = JSON.parse(r.stdout);
    assert.equal(env.ok, false);
    assert.equal(env.error.code, 'contract.bench-diff');
    assert.match(env.error.message, /^gate 的输出与对拍仓库不同，第一处在 \S+$/);
    assert.match(r.stderr, /gate 最快 .* ms（对拍 .* ms，不同于 \S+）/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('diff 给出第一处不同的路径', () => {
  assert.equal(diff({ a: [1, 2] }, { a: [1, 3] }), 'a[1]');
  assert.equal(diff({ t: new Float32Array([1, 2]) }, { t: new Float32Array([1, 2]) }), null);
  assert.equal(diff({ x: 1 }, { x: 1, y: 2 }), 'y');
  assert.equal(diff([NaN], [NaN]), null);
});

test('digest 分段算出的摘要等于整份规范 JSON 的 sha256', () => {
  const sha = text => createHash('sha256').update(text).digest('hex');
  assert.equal(digest({ b: new Float32Array([1, NaN, 0.5]), a: [1, { z: undefined, y: 'x' }, null] }), sha('{"a":[1,{"y":"x"},null],"b":[1,null,0.5]}'));
  assert.equal(digest({ empty: new Uint32Array(0), list: [] }), sha('{"empty":[],"list":[]}'));
  // 比一段长：段与段之间的逗号不多不少
  const long = Float32Array.from({ length: 70000 }, (_, i) => (i % 97) / 8);
  assert.equal(digest(long), sha(JSON.stringify(Array.from(long))));
});

test('scenes(16) 的引导、视角与画面尺寸', () => {
  const s = scenes(16);
  assert.equal(s.guide.width, 16);
  assert.equal(s.views.length, 8);
  assert.deepEqual(s.frames.map(f => [f.width, f.height]), [[16, 12], [12, 16], [16, 16]]);
});
