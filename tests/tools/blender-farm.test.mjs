// tools/blender-farm 的测试（工单 #405，路径 D 跨机异构 Blender 5.2.3 Cycles 联渲编排器）：
//   ① 权重分片覆盖率：无漏帧、无重叠、动态摘除忙节点后重排；② Cycles 硬契约校验，违约抛退出码 4；
//   ③ Windows PowerShell UTF-16LE EncodedCommand 生成解码自验 + Linux nice / ionice 命令生成；
//   ④ 沙盒里跑 cli.mjs plan --check-guards --json：忙节点被跳过并重排，全部忙时退出 5（busy.fleet-empty）；
//   外加 check-seams 的纯 Node 路径（PNG 预览）与 --blender 桩、oidn_denoise.py 的语法与 numpy 指标和 Node 同口径（没有 Python / numpy 时跳过）。
// 节点清单、门禁与桩都造在临时沙盒里；仓库内不出现任何真实主机名、账号与个人路径。
//   node --test tests/tools/blender-farm.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { exitCodeFor } from '../../core/foundation/cli.mjs';
import { encodePng } from '../../core/foundation/png.mjs';
import { pythonEnv, resolvePython } from '../../tools/env/py.mjs';
import { PREVIEW_CACHE_LIMIT, resolveBlender } from '../../tools/blender-farm/cli.mjs';
import {
  allocateFrames, buildRemoteBlenderCommand, estimatePlan, evaluateSeamReport, fleetFile, judgeSeam, missingFrames, neighborBaseline,
  planWeightedShards, runNodeGuard, seamBoundaries, seamMetrics, sortFrames, validateCyclesContract,
} from '../../tools/blender-farm/plan.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const IS_WIN = process.platform === 'win32';
const STUB_SKIP = IS_WIN ? 'Windows 上 PATH 里的桩脚本要靠 shebang，只在 POSIX 跑' : false;

// E4 实测的两台机器：Linux RTX 4070（OptiX，4.55 s/帧）与 Win11 AMD RX 7650 GRE（HIP-RT，8.57 s/帧）
const E4_NODES = [
  { id: 'node-a', os: 'linux', backend: 'OPTIX', spf: 4.55, blender: 'blender' },
  { id: 'node-b', os: 'windows', backend: 'HIP-RT', spf: 8.57, blender: 'blender.exe' },
];
const CONTRACT_OK = { adaptiveSampling: false, localDenoise: false, exrFormat: 'OPEN_EXR_MULTILAYER', colorDepth: 16, exrCodec: 'ZIP', denoisingPasses: true, seed: 42, useAnimatedSeed: true };

/** 覆盖保证：首尾相接、去掉 overlap 之后无空洞无重叠、核心帧数之和等于区间长度。 */
function assertCoverage(shards, from, to) {
  assert.ok(shards.length, '至少一片');
  assert.equal(shards[0].from, from, '首片从 from 开始');
  assert.equal(shards.at(-1).to, to, '末片到 to 结束（不含）');
  for (let i = 1; i < shards.length; i++) {
    const prev = shards[i - 1], cur = shards[i];
    assert.equal(cur.from, prev.to - prev.overlap, `第 ${i} 片要紧接前一片的核心末尾：${JSON.stringify([prev, cur])}`);
    assert.ok(cur.from < cur.to, '每片非空');
  }
  assert.equal(shards.reduce((n, s) => n + s.frames - s.overlap, 0), to - from, '核心帧数之和等于区间长度');
  for (const s of shards) assert.equal(s.frames, s.to - s.from, 'frames = to - from');
}

// ───────────────────────── ① 权重分片 ─────────────────────────

test('allocateFrames：最大余数法份额之和恰为总数，帧够时每个节点至少 1 帧', () => {
  assert.deepEqual(allocateFrames(240, [1 / 4.55, 1 / 8.57]), [157, 83]);
  assert.deepEqual(allocateFrames(10, [1, 1, 1]), [4, 3, 3]);
  assert.deepEqual(allocateFrames(3, [1, 1, 1]), [1, 1, 1]);
  assert.deepEqual(allocateFrames(2, [1, 1, 1]), [1, 1, 0], '帧不够时靠后的节点分不到');
  assert.deepEqual(allocateFrames(5, [0.2, 0.2, 0.2, 0.2, 0.2]), [1, 1, 1, 1, 1]);
  assert.deepEqual(allocateFrames(7, [100, 1]), [6, 1]);
  for (const [total, w] of [[0, [1, 2]], [1, [3]], [97, [2, 3, 5, 7]], [240, [0.22, 0.12, 0.2]]]) {
    const c = allocateFrames(total, w);
    assert.equal(c.reduce((a, b) => a + b, 0), total);
    if (total >= w.length) assert.ok(c.every(x => x >= 1), '帧够时每节点至少 1 帧');
  }
});

test('planWeightedShards：按权重切 [from, to)，覆盖全区间无漏帧无错序，enabled === false 的节点不参与', () => {
  const shards = planWeightedShards({ from: 0, to: 240, nodes: E4_NODES });
  assert.deepEqual(shards, [
    { nodeId: 'node-a', backend: 'OPTIX', from: 0, to: 157, frames: 157, overlap: 0 },
    { nodeId: 'node-b', backend: 'HIP-RT', from: 157, to: 240, frames: 83, overlap: 0 },
  ]);
  assertCoverage(shards, 0, 240);
  assert.ok(Math.abs(shards[0].frames / 240 - (1 / 4.55) / (1 / 4.55 + 1 / 8.57)) < 1 / 240, '份额按实测速度分');

  const nodes = [...E4_NODES, { id: 'node-c', os: 'linux', backend: 'OPTIX', weight: 2 }, { id: 'node-off', enabled: false, weight: 50 }];
  for (const [from, to] of [[0, 240], [100, 101], [7, 9], [0, 1000], [5, 6]]) {
    const s = planWeightedShards({ from, to, nodes });
    assertCoverage(s, from, to);
    assert.ok(!s.some(x => x.nodeId === 'node-off'), '停用的节点不出现');
    assert.deepEqual(s.map(x => x.nodeId), ['node-a', 'node-b', 'node-c'].filter(id => s.some(x => x.nodeId === id)), '按清单次序排列，分不到帧的节点省略');
  }
  // 节点数多于帧数：只有前几片有帧，区间仍然完整覆盖
  const few = planWeightedShards({ from: 0, to: 2, nodes: [{ id: 'node-a' }, { id: 'node-b' }, { id: 'node-c' }] });
  assert.deepEqual(few.map(s => [s.nodeId, s.from, s.to]), [['node-a', 0, 1], ['node-b', 1, 2]]);
  assertCoverage(few, 0, 2);
});

test('planWeightedShards：overlap > 0 时每个交界多渲染 overlap 帧（前一片向后延伸），核心区间仍首尾相接', () => {
  const shards = planWeightedShards({ from: 0, to: 240, nodes: E4_NODES, overlap: 3 });
  assert.deepEqual(shards, [
    { nodeId: 'node-a', backend: 'OPTIX', from: 0, to: 160, frames: 160, overlap: 3 },
    { nodeId: 'node-b', backend: 'HIP-RT', from: 157, to: 240, frames: 83, overlap: 0 },
  ]);
  assertCoverage(shards, 0, 240);
  // overlap 不能伸过下一片的核心末尾
  const tiny = planWeightedShards({ from: 0, to: 4, nodes: [{ id: 'a' }, { id: 'b' }, { id: 'c' }], overlap: 10 });
  assert.deepEqual(tiny.map(s => [s.nodeId, s.from, s.to, s.overlap]), [['a', 0, 3, 1], ['b', 2, 4, 1], ['c', 3, 4, 0]]);
  assertCoverage(tiny, 0, 4);
});

test('planWeightedShards：摘掉门禁拦截的忙节点后用剩余节点重排，区间仍完整覆盖', () => {
  const nodes = [{ id: 'fast', weight: 3 }, { id: 'mid', weight: 2 }, { id: 'slow', weight: 1 }];
  const before = planWeightedShards({ from: 0, to: 120, nodes });
  assert.deepEqual(before.map(s => [s.nodeId, s.frames]), [['fast', 60], ['mid', 40], ['slow', 20]]);

  const busy = new Set(['mid']);
  const after = planWeightedShards({ from: 0, to: 120, nodes: nodes.filter(n => !busy.has(n.id)) });
  assert.deepEqual(after.map(s => [s.nodeId, s.from, s.to]), [['fast', 0, 90], ['slow', 90, 120]]);
  assertCoverage(after, 0, 120);
  assert.ok(!after.some(s => busy.has(s.nodeId)), '忙节点不出现');
  // 再摘一台：只剩一个节点时整段交给它
  const last = planWeightedShards({ from: 0, to: 120, nodes: nodes.filter(n => n.id === 'slow') });
  assert.deepEqual(last.map(s => [s.nodeId, s.from, s.to]), [['slow', 0, 120]]);
  // 重排后两台同时收工：按实测秒/帧算，两台的秒数只差取整的一帧
  const est = estimatePlan(after, nodes.filter(n => !busy.has(n.id)).map(n => ({ ...n, spf: 10 / n.weight })));
  assert.ok(Math.abs(est.perNode[0].seconds - est.perNode[1].seconds) <= 10, JSON.stringify(est.perNode));
});

test('planWeightedShards / estimatePlan：用法错误抛 usage.*（退出 2），没有可用节点抛 usage.no-nodes；负载与墙钟预估', () => {
  const throws = (fn, code) => assert.throws(fn, e => e.code === code && e.exitCode === 2, `应抛 ${code}`);
  throws(() => planWeightedShards({ from: 10, to: 10, nodes: E4_NODES }), 'usage.bad-frames');
  throws(() => planWeightedShards({ from: 0, to: 10, nodes: E4_NODES, overlap: -1 }), 'usage.bad-overlap');
  throws(() => planWeightedShards({ from: 0, to: 10, nodes: [] }), 'usage.no-nodes');
  throws(() => planWeightedShards({ from: 0, to: 10, nodes: [{ id: 'a', enabled: false }] }), 'usage.no-nodes');
  throws(() => planWeightedShards({ from: 0, to: 10, nodes: [{ id: 'a', spf: 0 }] }), 'usage.bad-weight');
  throws(() => planWeightedShards({ from: 0, to: 10, nodes: [{ id: 'a' }, { id: 'a' }] }), 'usage.bad-node');

  const est = estimatePlan(planWeightedShards({ from: 0, to: 240, nodes: E4_NODES }), E4_NODES);
  assert.deepEqual(est, {
    perNode: [
      { nodeId: 'node-a', backend: 'OPTIX', frames: 157, coreFrames: 157, overlapFrames: 0, seconds: 714.35 },
      { nodeId: 'node-b', backend: 'HIP-RT', frames: 83, coreFrames: 83, overlapFrames: 0, seconds: 711.31 },
    ],
    idle: [], wallClockSeconds: 714.35, bottleneckNodeId: 'node-a',
  });
  const unknown = estimatePlan(planWeightedShards({ from: 0, to: 10, nodes: [{ id: 'a' }, { id: 'b' }] }), [{ id: 'a' }, { id: 'b' }]);
  assert.equal(unknown.wallClockSeconds, null, '没写实测值时估不出墙钟');
  assert.equal(unknown.bottleneckNodeId, null);
  const idle = estimatePlan(planWeightedShards({ from: 0, to: 1, nodes: [{ id: 'a', fps: 1 }, { id: 'b' }] }), [{ id: 'a', fps: 1 }, { id: 'b' }]);
  assert.deepEqual(idle.idle.map(n => n.nodeId), ['b'], '没分到帧的节点列为空闲');
  assert.equal(idle.perNode[0].seconds, 1, 'fps 换算成秒/帧');
  assert.equal(fleetFile({ XDG_CONFIG_HOME: '/xdg' }), path.join('/xdg', 'beiming', 'blender-farm.json'));
  assert.equal(fleetFile({}), path.join(os.homedir(), '.config', 'beiming', 'blender-farm.json'));
});

// ───────────────────────── ② Cycles 硬契约 ─────────────────────────

test('validateCyclesContract：六项硬契约通过时返回归一化契约', () => {
  const r = validateCyclesContract(CONTRACT_OK);
  assert.equal(r.ok, true);
  assert.deepEqual(r.contract, CONTRACT_OK);
  const bare = validateCyclesContract({ adaptiveSampling: false, localDenoise: false, exrFormat: 'OPEN_EXR_MULTILAYER', colorDepth: 16, exrCodec: 'ZIP', denoisingPasses: true });
  assert.deepEqual(Object.keys(bare.contract).sort(), ['adaptiveSampling', 'colorDepth', 'denoisingPasses', 'exrCodec', 'exrFormat', 'localDenoise']);
});

test('validateCyclesContract：开自适应采样 / 开本地降噪 / 非多层 16-bit ZIP EXR / 不存降噪辅助层，每项违约都抛 contract.cycles-heterogeneous（退出 4）', () => {
  assert.equal(exitCodeFor('contract.cycles-heterogeneous'), 4);
  const cases = [
    ['adaptiveSampling', true], ['localDenoise', true], ['exrFormat', 'OPEN_EXR'], ['colorDepth', 32], ['exrCodec', 'PIZ'], ['denoisingPasses', false],
  ];
  for (const [field, value] of cases) {
    assert.throws(() => validateCyclesContract({ ...CONTRACT_OK, [field]: value }), e => {
      assert.equal(e.code, 'contract.cycles-heterogeneous');
      assert.equal(e.exitCode, 4);
      assert.deepEqual(e.data.violations.map(v => v.field), [field], `只报 ${field}`);
      assert.equal(e.data.violations[0].received, value);
      assert.ok(e.data.violations[0].why.length > 10, '违约项带原因');
      assert.ok(e.message.includes(field) && e.message.includes('1 项'), e.message);
      assert.ok(e.hint.includes('README'), '提示指向 README');
      return true;
    }, `${field}=${value} 应违约`);
  }
  // 缺省也算违约；一次报全
  assert.throws(() => validateCyclesContract({}), e => e.code === 'contract.cycles-heterogeneous' && e.data.violations.length === 6 && e.data.violations.every(v => v.received === undefined));
  assert.throws(() => validateCyclesContract({ ...CONTRACT_OK, adaptiveSampling: true, localDenoise: true }), e => e.data.violations.length === 2);
  assert.throws(() => validateCyclesContract(null), e => e.code === 'contract.cycles-heterogeneous' && e.exitCode === 4);
  assert.throws(() => validateCyclesContract([]), e => e.code === 'contract.cycles-heterogeneous' && e.exitCode === 4);
  // 种子两项只在写了时核对
  assert.throws(() => validateCyclesContract({ ...CONTRACT_OK, seed: -1 }), e => e.data.violations.map(v => v.field).join() === 'seed');
  assert.throws(() => validateCyclesContract({ ...CONTRACT_OK, seed: 1.5 }), e => e.data.violations.map(v => v.field).join() === 'seed');
  assert.throws(() => validateCyclesContract({ ...CONTRACT_OK, useAnimatedSeed: false }), e => e.data.violations.map(v => v.field).join() === 'useAnimatedSeed');
});

// ───────────────────────── ③ 远端执行命令与门禁 ─────────────────────────

test('buildRemoteBlenderCommand：Windows 生成 powershell -NoProfile -EncodedCommand，UTF-16LE Base64 解码后与原脚本一致', () => {
  const w = buildRemoteBlenderCommand({ node: E4_NODES[1], sceneScript: 'render\\场景.py', startFrame: 157, endFrame: 240, outDir: 'farm out', extraArgs: ['--samples', '256'] });
  assert.equal(w.os, 'windows');
  assert.equal(w.shell, 'powershell');
  assert.deepEqual(w.argv, ['powershell', '-NoProfile', '-EncodedCommand', w.encoded]);
  assert.equal(w.command, `powershell -NoProfile -EncodedCommand ${w.encoded}`);
  // 自验：Base64 → UTF-16LE 字节 → 脚本，再编回去必须得到同一个 Base64
  const decoded = Buffer.from(w.encoded, 'base64');
  assert.equal(decoded.length % 2, 0, 'UTF-16LE 每字符两字节');
  assert.equal(decoded.readUInt16LE(0), 0x24, "第一个字符是 '$'（没有 BOM）");
  assert.equal(decoded.toString('utf16le'), w.script);
  assert.equal(Buffer.from(w.script, 'utf16le').toString('base64'), w.encoded, '重新编码必须一致');
  assert.equal(w.encoded.slice(0, 8), 'JABFAHIA', "UTF-16LE 的 '$Err' 开头");
  assert.equal(w.encoded.length % 4, 0);
  assert.ok(w.script.startsWith("$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.Encoding]::UTF8; & "), w.script);
  assert.ok(w.script.endsWith('; exit $LASTEXITCODE'), w.script);
  assert.ok(w.script.includes("& 'blender.exe' '--factory-startup' '--disable-autoexec' '-b' '--python-exit-code' '1' '--python' 'render\\场景.py' '--' '--start' '157' '--end' '240' '--out' 'farm out' '--samples' '256'"), w.script);
  assert.equal(w.script.includes('场景'), true, '中文路径原样保留（不走 SSH → cmd → PowerShell 三层引号）');
  // 路径里的单引号按 PowerShell 规则写成两个
  const quoted = buildRemoteBlenderCommand({ node: E4_NODES[1], sceneScript: "it's.py", startFrame: 1, endFrame: 2, outDir: 'o' });
  assert.ok(quoted.script.includes("& 'blender.exe' '--factory-startup' '--disable-autoexec' '-b' '--python-exit-code' '1' '--python' 'it''s.py' '--'"), quoted.script);
  assert.equal(quoted.priority, undefined);
});

test('buildRemoteBlenderCommand：Linux 生成 nice -n 15 ionice -c 3，macOS 默认不加 ionice，.blend 用 -b 打开', () => {
  const l = buildRemoteBlenderCommand({ node: E4_NODES[0], sceneScript: '/srv/scene.py', startFrame: 0, endFrame: 160, outDir: '/srv/out dir' });
  assert.equal(l.os, 'linux');
  assert.equal(l.shell, 'posix');
  assert.equal(l.command, 'nice -n 15 ionice -c 3 blender --factory-startup --disable-autoexec -b --python-exit-code 1 --python /srv/scene.py -- --start 0 --end 160 --out \'/srv/out dir\'');
  assert.deepEqual(l.argv, ['nice', '-n', '15', 'ionice', '-c', '3', 'blender', '--factory-startup', '--disable-autoexec', '-b', '--python-exit-code', '1', '--python', '/srv/scene.py', '--', '--start', '0', '--end', '160', '--out', '/srv/out dir']);
  assert.deepEqual(l.priority, { nice: 15, ioniceClass: 3 });

  const blend = buildRemoteBlenderCommand({ node: { id: 'm', os: 'macos', blender: '/Applications/Blender.app/Contents/MacOS/Blender', niceLevel: 10 }, sceneScript: '/tmp/a.blend', startFrame: 1, endFrame: 2, outDir: 'o' });
  assert.equal(blend.command, "nice -n 10 /Applications/Blender.app/Contents/MacOS/Blender --factory-startup --disable-autoexec -b /tmp/a.blend -o 'o/frame_######' -s 1 -e 1 -a");
  assert.deepEqual(blend.priority, { nice: 10, ioniceClass: null }, 'macOS 没有 ionice');
  // .blend 在 Linux / Windows 下生成真实原生 CLI 渲染命令：半开转闭区间，去尾斜杠，extraArgs 放在 -a 前，-- 及后续放 -a 后
  const blendLinux = buildRemoteBlenderCommand({
    node: E4_NODES[0], sceneScript: '/srv/shot.blend', startFrame: 10, endFrame: 25, outDir: '/srv/out/',
    extraArgs: ['-F', 'OPEN_EXR_MULTILAYER', '--', '--custom', '1'],
  });
  assert.equal(blendLinux.command, "nice -n 15 ionice -c 3 blender --factory-startup --disable-autoexec -b /srv/shot.blend -o '/srv/out/frame_######' -s 10 -e 24 -F OPEN_EXR_MULTILAYER -a -- --custom 1");
  const blendWin = buildRemoteBlenderCommand({
    node: E4_NODES[1], sceneScript: 'scenes\\shot.blend', startFrame: 10, endFrame: 25, outDir: 'farm\\out\\',
    extraArgs: ['-F', 'OPEN_EXR_MULTILAYER'],
  });
  assert.equal(blendWin.os, 'windows');
  assert.ok(blendWin.command.startsWith('powershell -NoProfile -EncodedCommand '));
  assert.ok(blendWin.script.includes("& 'blender.exe' '--factory-startup' '--disable-autoexec' '-b' 'scenes\\shot.blend' '-o' 'farm\\out\\frame_######' '-s' '10' '-e' '24' '-F' 'OPEN_EXR_MULTILAYER' '-a'"), blendWin.script);
  const forced = buildRemoteBlenderCommand({ node: { id: 'm', os: 'macos', ionice: true, ioniceClass: 2 }, sceneScript: 's.py', startFrame: 1, endFrame: 2, outDir: 'o' });
  assert.ok(forced.command.startsWith('nice -n 15 ionice -c 2 '), 'node.ionice 可显式开');
  const plain = buildRemoteBlenderCommand({ node: { id: 'l', os: 'linux', nice: false }, sceneScript: 's.py', startFrame: 1, endFrame: 2, outDir: 'o' });
  assert.ok(plain.command.startsWith('ionice -c 3 blender '), 'node.nice === false 去掉 nice');
  assert.deepEqual(plain.priority, { nice: null, ioniceClass: 3 });
  assert.equal(buildRemoteBlenderCommand({ node: { id: 'w', os: 'win32' }, sceneScript: 's.py', startFrame: 1, endFrame: 2, outDir: 'o' }).os, 'windows', 'os 别名 win32 归一为 windows');
  assert.throws(() => buildRemoteBlenderCommand({ node: { id: 'x', os: 'solaris' }, sceneScript: 's.py', startFrame: 1, endFrame: 2, outDir: 'o' }), e => e.code === 'usage.bad-node');
  assert.throws(() => buildRemoteBlenderCommand({ node: E4_NODES[0], sceneScript: ' ', startFrame: 1, endFrame: 2, outDir: 'o' }), e => e.code === 'usage.bad-scene-script');
  assert.throws(() => buildRemoteBlenderCommand({ node: E4_NODES[0], sceneScript: 's.py', startFrame: 2, endFrame: 2, outDir: 'o' }), e => e.code === 'usage.bad-frames');
  assert.throws(() => buildRemoteBlenderCommand({ node: E4_NODES[0], sceneScript: 's.py', startFrame: 1, endFrame: 2, outDir: '' }), e => e.code === 'usage.bad-out-dir');
  assert.throws(() => buildRemoteBlenderCommand({ node: E4_NODES[0], sceneScript: 's.py', startFrame: 1, endFrame: 2, outDir: 'o', extraArgs: [1] }), e => e.code === 'usage.bad-extra-args');
});

test('runNodeGuard：退出码 0 判 idle，非零判 busy，超时判忙并杀掉，起不来判 error；没配 guard 直接 idle', async () => {
  const node = (guard, extra = {}) => ({ id: 'n', guard, ...extra });
  assert.deepEqual(await runNodeGuard(node(undefined)), { nodeId: 'n', status: 'idle', ok: true, exitCode: null, reason: 'no-guard', ms: 0 });
  const idle = await runNodeGuard(node([process.execPath, '-e', 'process.exit(0)']));
  assert.equal(idle.status, 'idle');
  assert.equal(idle.reason, 'guard-pass');
  assert.equal(idle.ok, true);
  assert.equal(idle.exitCode, 0);
  const busy = await runNodeGuard(node({ cmd: process.execPath, args: ['-e', 'process.exit(3)'] }));
  assert.equal(busy.status, 'busy');
  assert.equal(busy.reason, 'guard-exit');
  assert.equal(busy.exitCode, 3);
  const slow = await runNodeGuard(node([process.execPath, '-e', 'setTimeout(() => {}, 5000)']), { timeoutMs: 300 }); // wall-clock: expect-timeout：子进程常驻 5 秒，必超时，冷启动再慢也是同一结局
  assert.equal(slow.status, 'busy');
  assert.equal(slow.reason, 'guard-timeout');
  assert.ok(slow.ms < 4000, '超时后杀掉，不等子进程自然结束');
  const err = await runNodeGuard(node([path.join(os.tmpdir(), 'beiming-no-such-guard'), '--x']));
  assert.equal(err.status, 'error');
  assert.equal(err.reason, 'guard-error');
  assert.equal(err.error, 'ENOENT');
  const out = await runNodeGuard(node([process.execPath, '-e', 'console.log("gpu 97%"); console.error("warn"); process.exit(1)']));
  assert.equal(out.stdout, 'gpu 97%');
  assert.equal(out.stderr, 'warn');
  assert.throws(() => runNodeGuard(node({ nope: 1 })), e => e.code === 'usage.bad-guard');
  assert.throws(() => runNodeGuard(node(['x']), { timeoutMs: -1 }), e => e.code === 'usage.bad-guard-timeout');
  // timeoutMs === 0 立即按超时返回，不无限等待
  const zero = await runNodeGuard(node([process.execPath, '-e', 'setTimeout(() => {}, 5000)']), { timeoutMs: 0 });
  assert.equal(zero.status, 'busy');
  assert.equal(zero.reason, 'guard-timeout');
});

function isTerminated(pid, {
  kill = (targetPid, signal) => process.kill(targetPid, signal),
  readFile = fs.readFileSync,
  platform = process.platform,
} = {}) {
  try {
    kill(pid, 0);
  } catch (e) {
    if (e?.code === 'ESRCH') return true;
    throw e;
  }
  if (platform === 'linux') {
    try {
      const status = readFile(`/proc/${pid}/status`, 'utf8');
      return /^State:\s*[ZX]/m.test(status);
    } catch (e) {
      // Linux procfs TOCTOU：open() 后内核收割进程时 read() 可能返回 ESRCH 而非 ENOENT。
      if (e?.code === 'ENOENT' || e?.code === 'ESRCH') return true;
      throw e;
    }
  }
  return false;
}

test('isTerminated：Linux 读 /proc/<pid>/status 遇到 ESRCH/ENOENT 判已终止，非预期错误照常抛出', t => {
  const makeErr = (code, syscall) => Object.assign(new Error(`${code}: ${syscall ?? 'mock'}`), { code, ...(syscall ? { syscall } : {}) });
  const samples = [
    { name: 'ESRCH on read', readFile: () => { throw makeErr('ESRCH', 'read'); }, expected: true },
    { name: 'ENOENT on open', readFile: () => { throw makeErr('ENOENT', 'open'); }, expected: true },
    { name: 'zombie state Z', readFile: () => 'Name:\tnode\nState:\tZ (zombie)\n', expected: true },
    { name: 'sleeping state S', readFile: () => 'Name:\tnode\nState:\tS (sleeping)\n', expected: false },
    { name: 'EACCES rethrow', readFile: () => { throw makeErr('EACCES', 'open'); }, expectedCode: 'EACCES' },
  ];
  let samplesChecked = 0;
  for (const sample of samples) {
    const run = () => isTerminated(424242, { kill: () => true, readFile: sample.readFile, platform: 'linux' });
    if (sample.expectedCode) {
      assert.throws(run, e => e.code === sample.expectedCode, sample.name);
    } else {
      assert.equal(run(), sample.expected, sample.name);
    }
    samplesChecked++;
  }
  assert.ok(samplesChecked >= 5);
  t.diagnostic(`samples_checked=${samplesChecked}`);
});

test('runNodeGuard：超时杀掉整个进程组（含占住 stdout/stderr 的孙进程），孙进程 PID 消失且不写标记文件', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-guard-tree-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pidTmp = path.join(dir, 'grandchild.pid.tmp');
  const pidFile = path.join(dir, 'grandchild.pid');
  const marker = path.join(dir, 'grandchild-ran.txt');
  const grandchildCode = `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(pidTmp)}, String(process.pid)); fs.renameSync(${JSON.stringify(pidTmp)}, ${JSON.stringify(pidFile)}); setTimeout(() => { fs.writeFileSync(${JSON.stringify(marker)}, 'alive'); }, 2000);`;
  const parentCode = `const { spawn } = require('node:child_process'); spawn(process.execPath, ['-e', ${JSON.stringify(grandchildCode)}], { stdio: 'inherit' }); setTimeout(() => {}, 5000);`;
  const r = await runNodeGuard({ id: 'g', guard: [process.execPath, '-e', parentCode] }, { timeoutMs: 600 }); // wall-clock: expect-timeout：父子进程常驻，必超时；孙进程没起来就跳过 pid 断言，冷启动再慢也是同一结局
  assert.equal(r.status, 'busy');
  assert.equal(r.reason, 'guard-timeout');
  if (fs.existsSync(pidFile)) {
    const grandchildPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0, `应记录有效孙进程 PID，收到 ${grandchildPid}`);
    for (let i = 0; i < 20 && !isTerminated(grandchildPid); i++) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(isTerminated(grandchildPid), true, '孙进程应已被整棵进程树终止（ESRCH 或 Z/X 态）');
  }
  await new Promise(resolve => setTimeout(resolve, 1800));
  assert.equal(fs.existsSync(marker), false, '孙进程应已被杀死，不写标记文件');
});

// ───────────────────────── 沙盒：cli.mjs ─────────────────────────

function makeSandbox(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-blender-farm-test-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const repo = path.join(base, 'repo');
  const xdgDir = path.join(base, 'xdg');
  for (const rel of ['core/foundation/cli.mjs', 'core/foundation/config.mjs', 'core/foundation/logger.mjs', 'core/foundation/redact-json.mjs', 'core/foundation/png.mjs', 'tools/env/lib/proc.mjs', 'tools/env/lib/cli.mjs', 'tools/remote/lib/shell.mjs', 'tools/blender-farm/cli.mjs', 'tools/blender-farm/plan.mjs']) {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    fs.copyFileSync(path.join(ROOT, rel), path.join(repo, rel));
  }
  fs.mkdirSync(path.join(xdgDir, 'beiming'), { recursive: true });
  return { base, repo, xdgDir };
}

const guard = code => [process.execPath, '-e', `process.exit(${code})`];
const GUARD_BUSY = guard(1);
const GUARD_IDLE = guard(0);

function writeFleet(sb, nodes, { file = path.join(sb.xdgDir, 'beiming', 'blender-farm.json'), defaults } = {}) {
  fs.writeFileSync(file, JSON.stringify({ defaults: { os: 'linux', ...defaults }, nodes }, null, 2));
  return file;
}

function runCli(sb, args, { env = {} } = {}) {
  return spawnSync(process.execPath, [path.join(sb.repo, 'tools/blender-farm/cli.mjs'), ...args], {
    cwd: sb.repo, encoding: 'utf8', timeout: 60_000,
    env: { ...process.env, XDG_CONFIG_HOME: sb.xdgDir, BEIMING_BLENDER: '', ...env },
  });
}

/** --json 信封：stdout 只有一个 JSON 对象，信封里的 exitCode 与进程退出码一致。 */
function envelopeOf(r) {
  assert.match(r.stdout, /^\{\n[\s\S]*\n\}\n?$/, 'stdout 只有一个 JSON 对象');
  const env = JSON.parse(r.stdout);
  assert.equal(env.schemaVersion, 1);
  assert.equal(env.exitCode, r.status, `信封 exitCode 要与进程退出码一致\n${r.stdout}\n${r.stderr}`);
  assert.equal(env.ok, r.status === 0);
  return env;
}

test('沙盒 plan --check-guards --json：门禁非零的忙节点被跳过并用剩余节点重排；输出只有仓库相对路径、不带清单里的主机信息', t => {
  const sb = makeSandbox(t);
  writeFleet(sb, [
    { id: 'node-a', backend: 'OPTIX', spf: 4.55, guard: GUARD_IDLE, host: 'controller-only.example.org', user: 'operator' },
    { id: 'node-b', backend: 'HIP-RT', spf: 8.57, guard: GUARD_IDLE },
    { id: 'node-c', backend: 'OPTIX', spf: 1.0, guard: GUARD_BUSY },
    { id: 'node-off', backend: 'OPTIX', enabled: false },
  ]);
  const r = runCli(sb, ['plan', '--from', '0', '--to', '240', '--check-guards', '--json']);
  assert.equal(r.status, 0, `${r.stderr}\n${r.stdout}`);
  const env = envelopeOf(r);
  assert.equal(env.command, 'blender-farm plan');
  assert.equal(env.data.fleetFile, 'blender-farm.json', '仓库外的清单（$XDG_CONFIG_HOME 下）只写文件名');
  assert.equal(env.data.checkGuards, true);
  assert.deepEqual(env.data.nodes.enabled, ['node-a', 'node-b', 'node-c']);
  assert.deepEqual(env.data.nodes.disabled, ['node-off']);
  assert.deepEqual(env.data.nodes.skipped.map(s => [s.nodeId, s.status, s.reason, s.exitCode]), [['node-c', 'busy', 'guard-exit', 1]]);
  assert.deepEqual(env.data.shards, [
    { nodeId: 'node-a', backend: 'OPTIX', from: 0, to: 157, frames: 157, overlap: 0 },
    { nodeId: 'node-b', backend: 'HIP-RT', from: 157, to: 240, frames: 83, overlap: 0 },
  ], '忙节点 node-c（最快）摘掉后，剩下的两台按权重重排');
  assertCoverage(env.data.shards, 0, 240);
  assert.equal(env.data.estimate.wallClockSeconds, 714.35);
  assert.equal(env.data.estimate.bottleneckNodeId, 'node-a');
  assert.deepEqual(env.data.guards.map(g => [g.nodeId, g.status]), [['node-a', 'idle'], ['node-b', 'idle'], ['node-c', 'busy']]);
  assert.deepEqual(env.warnings.map(w => w.code), ['busy.node']);
  assert.ok(env.warnings[0].message.includes('node-c'));
  assert.match(r.stderr, /警告\[busy\.node\]：节点 node-c 判忙（门禁退出码 1），不派发，用剩余节点重排/);
  // 安全红线：主机名、账号、沙盒绝对路径都不进输出
  for (const text of [r.stdout, r.stderr]) {
    assert.ok(!text.includes(sb.base), '输出不含沙盒绝对路径');
    assert.ok(!text.includes('controller-only'), '输出不含清单里的 host');
    assert.ok(!text.includes('operator'), '输出不含清单里的 user');
    assert.doesNotMatch(text, /"host"|"user"|"guard"|"password"/, '输出不含清单里的连接字段');
  }
});

test('沙盒 plan：不跑门禁时全部启用节点参与；--overlap 与 --scene-script 给每片附上节点上的执行命令', t => {
  const sb = makeSandbox(t);
  const fleet = writeFleet(sb, [
    { id: 'node-a', backend: 'OPTIX', spf: 4.55, guard: GUARD_BUSY },
    { id: 'node-b', os: 'windows', backend: 'HIP-RT', spf: 8.57, blender: 'blender.exe' },
  ]);
  const r = runCli(sb, ['plan', '--from', '10', '--to', '34', '--fleet', fleet, '--overlap', '2', '--scene-script', '/srv/scene.py', '--out-dir', '/srv/out', '--json']);
  assert.equal(r.status, 0, `${r.stderr}\n${r.stdout}`);
  const { data } = envelopeOf(r);
  assert.equal(data.fleetFile, 'blender-farm.json');
  assert.equal(data.checkGuards, false);
  assert.deepEqual(data.guards, []);
  assert.deepEqual(data.nodes.skipped, []);
  assert.deepEqual(data.shards.map(s => [s.nodeId, s.from, s.to, s.overlap]), [['node-a', 10, 28, 2], ['node-b', 26, 34, 0]]);
  assertCoverage(data.shards, 10, 34);
  assert.equal(data.shards[0].os, 'linux');
  assert.match(data.shards[0].command, /^nice -n 15 ionice -c 3 blender --factory-startup --disable-autoexec -b --python-exit-code 1 --python \/srv\/scene\.py -- --start 10 --end 28 --out \/srv\/out$/);
  assert.deepEqual(data.shards[0].priority, { nice: 15, ioniceClass: 3 });
  assert.equal(data.shards[1].os, 'windows');
  assert.ok(data.shards[1].command.startsWith('powershell -NoProfile -EncodedCommand '));
  assert.equal(data.shards[1].priority, null);
  const script = Buffer.from(data.shards[1].command.split(' ')[3], 'base64').toString('utf16le');
  assert.ok(script.includes("& 'blender.exe' '--factory-startup' '--disable-autoexec' '-b' '--python-exit-code' '1' '--python' '/srv/scene.py' '--' '--start' '26' '--end' '34' '--out' '/srv/out'"), script);
  assert.equal(data.estimate.perNode[0].overlapFrames, 2);
  assert.equal(data.estimate.perNode[0].coreFrames, 16);
  // 人读模式不打 JSON，退出 0
  const h = runCli(sb, ['plan', '--from', '10', '--to', '34', '--fleet', fleet]);
  assert.equal(h.status, 0, h.stderr);
  assert.match(h.stdout, /节点清单 blender-farm\.json：2 个节点，启用 2\n/);
  assert.match(h.stdout, /node-a\s+OPTIX\s+\[\s*10, 26\s*\)\s+16 帧/);
  assert.match(h.stdout, /墙钟预估 72\.80 s（瓶颈 node-a；/);
  assert.doesNotMatch(h.stdout, /^\{/);
  assert.equal(h.stderr, '');
  // --scene-script 没给输出目录、清单里也没写 → usage.bad-out-dir（退出 2）
  const noOut = runCli(sb, ['plan', '--from', '0', '--to', '2', '--fleet', fleet, '--scene-script', '/srv/scene.py', '--json']);
  assert.equal(noOut.status, 2);
  assert.equal(envelopeOf(noOut).error.code, 'usage.bad-out-dir');
  // 清单 defaults.outDir 可以统一给；--extra-arg 追加到 `--` 之后（以 - 开头的写成 --extra-arg=--samples）
  const withDefault = writeFleet(sb, [{ id: 'node-a' }, { id: 'node-b', os: 'windows' }], { file: path.join(sb.base, 'out.json'), defaults: { outDir: '/srv/farm', blender: 'b' } });
  const d = runCli(sb, ['plan', '--from', '0', '--to', '2', '--fleet', withDefault, '--scene-script', 's.py', '--extra-arg=--samples', '--extra-arg', '256', '--json']);
  assert.equal(d.status, 0, d.stderr);
  assert.equal(envelopeOf(d).data.shards[0].command, 'nice -n 15 ionice -c 3 b --factory-startup --disable-autoexec -b --python-exit-code 1 --python s.py -- --start 0 --end 1 --out /srv/farm --samples 256');
});

test('沙盒 plan --check-guards：全部节点忙时退出 5（busy.fleet-empty），门禁超时、起不来都按忙处理', t => {
  const sb = makeSandbox(t);
  writeFleet(sb, [
    { id: 'node-a', backend: 'OPTIX', guard: GUARD_BUSY },
    { id: 'node-b', backend: 'HIP-RT', guard: { cmd: process.execPath, args: ['-e', 'setTimeout(() => {}, 5000)'] } },
    { id: 'node-c', backend: 'OPTIX', guard: [path.join(sb.base, 'no-such-guard')] },
  ]);
  const r = runCli(sb, ['plan', '--from', '0', '--to', '24', '--check-guards', '--guard-timeout', '500', '--json']);
  assert.equal(r.status, 5, r.stderr);
  const env = envelopeOf(r);
  assert.equal(env.error.code, 'busy.fleet-empty');
  assert.equal(exitCodeFor(env.error.code), 5);
  assert.match(env.error.message, /全部 3 个启用节点都在忙/);
  assert.deepEqual(env.data.guards.map(g => [g.nodeId, g.status, g.reason]), [['node-a', 'busy', 'guard-exit'], ['node-b', 'busy', 'guard-timeout'], ['node-c', 'error', 'guard-error']]);
  assert.deepEqual(env.warnings.map(w => w.code), ['busy.node', 'busy.node', 'env.guard']);
  assert.equal(env.data.shards, undefined);
  assert.match(r.stderr, /错误\[busy\.fleet-empty\]：/);
  // 不带 --check-guards 时门禁不跑，照常规划
  const ok = runCli(sb, ['plan', '--from', '0', '--to', '24', '--json']);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(envelopeOf(ok).data.shards.length, 3);
});

test('沙盒 plan / validate-contract / check-seams：用法错误退出 2，错误里只写文件名', t => {
  const sb = makeSandbox(t);
  const code = r => { assert.equal(r.status, 2, r.stderr); return envelopeOf(r).error.code; };
  const fleetAt = (name, nodes, defaults) => writeFleet(sb, nodes, { file: path.join(sb.base, name), defaults });
  writeFleet(sb, [{ id: 'node-a', enabled: false }]);
  assert.equal(code(runCli(sb, ['plan', '--from', '0', '--to', '24', '--json'])), 'usage.no-nodes');
  assert.equal(code(runCli(sb, ['plan', '--from', '0', '--to', '24', '--fleet', fleetAt('empty.json', []), '--json'])), 'usage.bad-fleet');
  assert.equal(code(runCli(sb, ['plan', '--from', '0', '--to', '24', '--fleet', fleetAt('dup.json', [{ id: 'a' }, { id: 'a' }]), '--json'])), 'usage.bad-fleet');
  assert.equal(code(runCli(sb, ['plan', '--from', '0', '--to', '24', '--fleet', fleetAt('noid.json', [{ backend: 'OPTIX' }]), '--json'])), 'usage.bad-fleet');
  assert.equal(code(runCli(sb, ['plan', '--from', '0', '--to', '24', '--fleet', fleetAt('os.json', [{ id: 'a', os: 'solaris' }]), '--json'])), 'usage.bad-fleet');
  assert.equal(code(runCli(sb, ['plan', '--from', '24', '--to', '12', '--fleet', fleetAt('one.json', [{ id: 'a' }]), '--json'])), 'usage.bad-frames');
  assert.equal(code(runCli(sb, ['plan', '--from', '0', '--fleet', fleetAt('one.json', [{ id: 'a' }]), '--json'])), 'usage.missing-value');
  assert.equal(code(runCli(sb, ['plan', '--from', '0', '--to', '24', '--fleet', fleetAt('one.json', [{ id: 'a' }]), '--bogus', '--json'])), 'usage.unknown-option');
  assert.equal(code(runCli(sb, ['plan', '--from', '0', '--to', '24', '--fleet', fleetAt('one.json', [{ id: 'a' }]), '--scene-script', 's.py', '--extra-arg', '--samples', '--json'])), 'usage.missing-value', '以 - 开头的值要写成 --extra-arg=--samples');
  assert.equal(code(runCli(sb, ['plan', '--from', '-1', '--to', '24', '--fleet', fleetAt('one.json', [{ id: 'a' }]), '--json'])), 'usage.bad-value');
  assert.equal(code(runCli(sb, ['plan', '--from', '0.5', '--to', '24', '--fleet', fleetAt('one.json', [{ id: 'a' }]), '--json'])), 'usage.bad-value');
  const noFile = runCli(sb, ['plan', '--from', '0', '--to', '24', '--fleet', path.join(sb.base, 'nope.json'), '--json']);
  assert.equal(code(noFile), 'usage.bad-fleet');
  assert.match(noFile.stderr, /读不了节点清单 nope\.json：ENOENT/);
  assert.equal(code(runCli(sb, ['validate-contract', '--json'])), 'usage.missing-value');
  assert.equal(code(runCli(sb, ['check-seams', '--frames-dir', 'out', '--json'])), 'usage.missing-value');
  assert.equal(code(runCli(sb, ['check-seams', '--evaluate', '--json'])), 'usage.missing-value');
});

test('沙盒 validate-contract --config：合格退出 0；开自适应采样 / 本地降噪 / 单层 32-bit PIZ EXR 时退出 4 并列出全部违约项', t => {
  const sb = makeSandbox(t);
  const good = path.join(sb.repo, 'contract-ok.json');
  fs.writeFileSync(good, JSON.stringify({ contract: CONTRACT_OK }));
  const g = runCli(sb, ['validate-contract', '--config', 'contract-ok.json', '--json']);
  assert.equal(g.status, 0, g.stderr);
  const ge = envelopeOf(g);
  assert.equal(ge.data.config, 'contract-ok.json', '仓库内文件写仓库相对路径');
  assert.deepEqual(ge.data.contract, CONTRACT_OK);
  const bad = path.join(sb.base, 'contract-bad.json');
  fs.writeFileSync(bad, JSON.stringify({ ...CONTRACT_OK, adaptiveSampling: true, localDenoise: true, exrFormat: 'OPEN_EXR', colorDepth: 32, exrCodec: 'PIZ', denoisingPasses: false }));
  const b = runCli(sb, ['validate-contract', '--config', bad, '--json']);
  assert.equal(b.status, 4, b.stderr);
  const be = envelopeOf(b);
  assert.equal(be.error.code, 'contract.cycles-heterogeneous');
  assert.deepEqual(be.data.violations.map(v => v.field), ['adaptiveSampling', 'localDenoise', 'exrFormat', 'colorDepth', 'exrCodec', 'denoisingPasses']);
  assert.ok(!b.stdout.includes(sb.base) && !b.stderr.includes(sb.base), '仓库外的配置文件不写绝对路径');
  const human = runCli(sb, ['validate-contract', '--config', bad]);
  assert.equal(human.status, 4);
  assert.match(human.stderr, /错误\[contract\.cycles-heterogeneous\]：Cycles 异构联渲硬契约不通过（6 项）：adaptiveSampling 应为 false，收到 true；/);
  const humanOk = runCli(sb, ['validate-contract', '--config', 'contract-ok.json']);
  assert.equal(humanOk.status, 0);
  assert.match(humanOk.stdout, /Cycles 异构联渲硬契约通过：.*seed=42，useAnimatedSeed=true/);
});

// ───────────────────────── check-seams ─────────────────────────

/** 造 n 帧 8 位 PNG 预览：逐像素 ±2 的采样噪声；seamAt 起（另一节点渲的）整体抬 jump 级 → 可控的接缝跳变。 */
function writePreviews(dir, { frames, seamAt, jump = 0, width = 48, height = 32, seed = 7 }) {
  fs.mkdirSync(dir, { recursive: true });
  const rnd = () => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const manifest = { schemaVersion: 1, frames: [], overlap: [] };
  for (let f = 0; f < frames; f++) {
    const other = seamAt !== undefined && f >= seamAt;
    const lift = other ? jump : 0;
    const data = new Uint8Array(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      const n = Math.round((rnd() - 0.5) * 4);
      data[i * 4] = 96 + n + lift; data[i * 4 + 1] = 128 + n + lift; data[i * 4 + 2] = 160 + n + lift; data[i * 4 + 3] = 255;
    }
    const name = `f${String(f).padStart(4, '0')}.png`;
    fs.writeFileSync(path.join(dir, name), encodePng({ width, height, data, channels: 4 }));
    manifest.frames.push({ frame: f, nodeId: other ? 'node-b' : 'node-a', backend: other ? 'HIP-RT' : 'OPTIX', file: `raw/f${String(f).padStart(4, '0')}.exr`, preview: `preview/${name}` });
  }
  return manifest;
}

test('seamBoundaries / seamMetrics / neighborBaseline / judgeSeam / evaluateSeamReport：接缝位置、指标、邻域基准与判定', () => {
  const img = (v, w = 2, h = 2) => ({ width: w, height: h, channels: 4, data: Uint8Array.from(Array.from({ length: w * h }, () => [v, v, v, 255]).flat()) });
  const frames = Array.from({ length: 8 }, (_, f) => ({ frame: f, nodeId: f < 4 ? 'a' : 'b', backend: f < 4 ? 'OPTIX' : 'HIP-RT' }));
  assert.deepEqual(seamBoundaries(frames), [{ frame: 3, next: 4, left: { nodeId: 'a', backend: 'OPTIX' }, right: { nodeId: 'b', backend: 'HIP-RT' } }]);
  assert.deepEqual(seamBoundaries(frames.map(f => ({ ...f, nodeId: 'a' }))), [{ frame: 3, next: 4, left: { nodeId: 'a', backend: 'OPTIX' }, right: { nodeId: 'a', backend: 'HIP-RT' } }], '同节点不同后端也算接缝');
  assert.deepEqual(seamBoundaries(frames.map(f => ({ ...f, nodeId: 'a', backend: 'OPTIX' }))), [], '同一节点同一后端没有接缝');
  assert.deepEqual(seamBoundaries([frames[3], { ...frames[4], frame: 9 }]), [], '断帧处不算接缝');
  assert.deepEqual(seamBoundaries([{ frame: 0 }, { frame: 1, nodeId: 'b' }]), [{ frame: 0, next: 1, left: { nodeId: '', backend: 'UNKNOWN' }, right: { nodeId: 'b', backend: 'UNKNOWN' } }], '没登记的字段归一为空串 / UNKNOWN');
  assert.deepEqual(missingFrames([{ ...frames[0] }, { ...frames[1], frame: 5 }, { ...frames[2], frame: 6 }]), [[1, 4]]);
  assert.deepEqual(missingFrames(frames), []);
  assert.throws(() => seamBoundaries([frames[0], frames[0]]), e => e.code === 'usage.bad-manifest');
  assert.throws(() => sortFrames([]), e => e.code === 'usage.bad-manifest');
  assert.throws(() => sortFrames([{ frame: 'x' }]), e => e.code === 'usage.bad-manifest');

  const m = seamMetrics(img(100, 4, 4), img(110, 4, 4));
  assert.deepEqual(m, { meanAbs: 10, p999: 10, ge15Pct: 0, le2Pct: 0, mse: 100, psnrDb: 28.131 });
  const same = seamMetrics(img(100), img(100));
  assert.equal(same.meanAbs, 0);
  assert.equal(same.le2Pct, 100);
  assert.equal(same.psnrDb, null, '完全相同时 PSNR 无定义');
  assert.throws(() => seamMetrics(img(100, 2, 2), img(100, 3, 3)), e => e.code === 'failure.seam-size');
  // 每像素取三通道差的平均；≥ 15 与 ≤ 2 都按这个平均数计
  const tri = (r, g, b) => ({ width: 1, height: 1, channels: 4, data: Uint8Array.from([r, g, b, 255]) });
  assert.equal(seamMetrics(tri(0, 0, 0), tri(30, 15, 0)).meanAbs, 15);
  assert.equal(seamMetrics(tri(0, 0, 0), tri(30, 15, 0)).ge15Pct, 100);
  const two = seamMetrics({ width: 2, height: 1, channels: 4, data: Uint8Array.from([0, 0, 0, 255, 0, 0, 0, 255]) }, { width: 2, height: 1, channels: 4, data: Uint8Array.from([3, 3, 3, 255, 45, 45, 45, 255]) });
  assert.deepEqual([two.meanAbs, two.p999, two.ge15Pct, two.le2Pct, two.mse, two.psnrDb], [24, 45, 50, 0, 1017, 18.058], 'p999 取第 floor(0.999 · n) 个次序统计量');

  const seam = seamBoundaries(frames)[0];
  const metricsOf = () => ({ meanAbs: 1, ge15Pct: 0 });
  assert.deepEqual(neighborBaseline(frames, seam, metricsOf), { neighborPairs: 6, neighborMedian: 1, ge15Baseline: 0 }, '两侧各 3 对同节点相邻帧');
  assert.deepEqual(neighborBaseline([frames[3], frames[4]], seam, metricsOf), { neighborPairs: 0, neighborMedian: null, ge15Baseline: null }, '旁边没有同节点相邻帧');
  assert.deepEqual(neighborBaseline(frames.slice(0, 6), seam, metricsOf), { neighborPairs: 4, neighborMedian: 1, ge15Baseline: 0 }, '右侧只有 2 对时取到 2 对');

  assert.deepEqual(judgeSeam({ meanAbs: 0.992, ge15Pct: 0, neighborMedian: 1, ge15Baseline: 0 }), { seamRatio: 0.992, ge15Delta: 0, status: 'pass', ratioOnly: false });
  assert.deepEqual(judgeSeam({ meanAbs: 9, ge15Pct: 12, neighborMedian: 1.36, ge15Baseline: 0 }), { seamRatio: 6.6176, ge15Delta: 12, status: 'fail', ratioOnly: false });
  assert.deepEqual(judgeSeam({ meanAbs: 10, ge15Pct: 0, neighborMedian: 1, ge15Baseline: 0 }), { seamRatio: 10, ge15Delta: 0, status: 'pass', ratioOnly: true }, '只超跳变比、ge15 没超：整幅亮度偏移一类，不判闪跳');
  assert.deepEqual(judgeSeam({ meanAbs: 2, ge15Pct: 20, neighborMedian: 1, ge15Baseline: 0 }), { seamRatio: 2, ge15Delta: 20, status: 'pass', ratioOnly: false }, '只超 ge15、跳变比没超');
  assert.deepEqual(judgeSeam({ meanAbs: 3, ge15Pct: 20, neighborMedian: 0, ge15Baseline: 0 }), { seamRatio: null, ge15Delta: 20, status: 'inconclusive', ratioOnly: false }, '基准为 0 算不出跳变比');
  assert.equal(judgeSeam({ meanAbs: 3, ge15Pct: 20, neighborMedian: null, ge15Baseline: null }).status, 'inconclusive');
  assert.equal(judgeSeam({ meanAbs: 2.5, ge15Pct: 0.5, neighborMedian: 1, ge15Baseline: 0 }).status, 'pass', '等于阈值不算超');
  assert.equal(judgeSeam({ meanAbs: 3, ge15Pct: 20, neighborMedian: 1, ge15Baseline: 0 }, { maxSeamRatio: 2, maxGe15Delta: 0.5 }).status, 'fail', '阈值可调');

  const rep = { seams: [{ status: 'pass' }, { status: 'fail' }, { meanAbs: 9, ge15Pct: 12, neighborMedian: 1.36, ge15Baseline: 0 }, { status: 'inconclusive' }] };
  const v = evaluateSeamReport(rep);
  assert.deepEqual([v.ok, v.checked, v.failures.length, v.inconclusive.length, v.thresholds], [false, 4, 2, 1, { maxSeamRatio: 2.5, maxGe15Delta: 0.5 }], '没写 status 的按指标现算');
  // 仅含 inconclusive 时也必须判 ok: false
  const incOnly = evaluateSeamReport({ seams: [{ frame: 0, next: 1, left: { nodeId: 'a', backend: 'OPTIX' }, right: { nodeId: 'b', backend: 'HIP-RT' }, meanAbs: 3, ge15Pct: 0, neighborMedian: null, ge15Baseline: null, status: 'inconclusive' }] });
  assert.equal(incOnly.ok, false, '含 inconclusive 的报告不得判 ok: true');
  assert.equal(incOnly.inconclusive.length, 1);
  // 传入更严 / 更宽阈值时忽略旧 status，按实测指标重算并翻转结果
  const savedPass = { thresholds: { maxSeamRatio: 2.5, maxGe15Delta: 0.5 }, seams: [{ meanAbs: 20, neighborMedian: 10, ge15Pct: 30, ge15Baseline: 0, status: 'pass' }] };
  const stricter = evaluateSeamReport(savedPass, { maxSeamRatio: 1, maxGe15Delta: 0.5 });
  assert.equal(stricter.ok, false, '更严阈值忽略旧 status=pass 判 fail');
  assert.equal(stricter.seams[0].status, 'fail');
  assert.equal(stricter.seams[0].seamRatio, 2);
  const savedFail = { thresholds: { maxSeamRatio: 1, maxGe15Delta: 0.5 }, seams: [{ meanAbs: 20, neighborMedian: 10, ge15Pct: 30, ge15Baseline: 0, status: 'fail' }] };
  const looser = evaluateSeamReport(savedFail, { maxSeamRatio: 5, maxGe15Delta: 0.5 });
  assert.equal(looser.ok, true, '放宽阈值忽略旧 status=fail 翻 pass');
  assert.equal(looser.seams[0].status, 'pass');
  assert.equal(evaluateSeamReport({ seams: [] }).ok, true, '整段同一节点没有接缝也算通过');
  const raw = { thresholds: { maxSeamRatio: 1, maxGe15Delta: 1 }, seams: [{ meanAbs: 9, ge15Pct: 12, neighborMedian: 1.36, ge15Baseline: 0 }] };
  assert.equal(evaluateSeamReport(raw).ok, false, '阈值优先用报告里记的');
  assert.equal(evaluateSeamReport(raw, { maxSeamRatio: 100, maxGe15Delta: 100 }).ok, true, '参数给的阈值优先');
  assert.throws(() => evaluateSeamReport({}), e => e.code === 'usage.bad-seam-report');
});

test('沙盒 check-seams（纯 Node）：读 PNG 预览核验接缝，报告写仓库相对路径；闪跳退出 4、缺帧退出 4、缺预览退出 3', t => {
  const sb = makeSandbox(t);
  const farm = path.join(sb.repo, 'films', 'demo', 'out', 'farm');
  const clean = writePreviews(path.join(farm, 'preview'), { frames: 24, seamAt: 16 });
  fs.writeFileSync(path.join(farm, 'manifest.json'), JSON.stringify(clean));
  const r = runCli(sb, ['check-seams', '--frames-dir', 'films/demo/out/farm', '--manifest', 'films/demo/out/farm/manifest.json', '--json']);
  assert.equal(r.status, 0, `${r.stderr}\n${r.stdout}`);
  const env = envelopeOf(r);
  assert.equal(env.data.ok, true);
  assert.equal(env.data.source, 'node');
  assert.equal(env.outputs[0].path, 'films/demo/out/farm/seam-report.json', '产物写仓库相对路径');
  assert.equal(env.outputs[0].kind, 'seam-report');
  assert.equal(env.data.report, 'films/demo/out/farm/seam-report.json');
  assert.equal(env.data.seams.length, 1);
  const s = env.data.seams[0];
  assert.deepEqual([s.frame, s.next, s.left.nodeId, s.right.backend], [15, 16, 'node-a', 'HIP-RT']);
  assert.equal(s.status, 'pass');
  assert.ok(Math.abs(s.seamRatio - 1) < 0.1, `同级噪声的接缝跳变比应接近 1，收到 ${s.seamRatio}`);
  assert.equal(s.ge15Delta, 0);
  assert.equal(s.neighborPairs, 8);
  assert.deepEqual(env.data.summary, { frames: 24, seams: 1, seamsFailed: 0, seamsInconclusive: 0, missingFrames: 0, errors: 0 });
  assert.equal(env.warnings.length, 0);
  assert.ok(!r.stdout.includes(sb.base) && !r.stderr.includes(sb.base), '不写本机绝对路径');
  const report = JSON.parse(fs.readFileSync(path.join(farm, 'seam-report.json'), 'utf8'));
  assert.equal(report.ok, true);
  assert.deepEqual(report.thresholds, { maxSeamRatio: 2.5, maxGe15Delta: 0.5 });

  // 闪跳：第二台机器渲的帧整体亮 24 级
  const flicker = path.join(sb.repo, 'films', 'demo', 'out', 'flicker');
  fs.writeFileSync(path.join(flicker, 'manifest.json'), JSON.stringify(writePreviews(path.join(flicker, 'preview'), { frames: 24, seamAt: 16, jump: 24 })));
  const f = runCli(sb, ['check-seams', '--frames-dir', 'films/demo/out/flicker', '--manifest', 'films/demo/out/flicker/manifest.json', '--json']);
  assert.equal(f.status, 4, f.stderr);
  const fe = envelopeOf(f);
  assert.equal(fe.error.code, 'contract.seam-flicker');
  assert.equal(fe.data.ok, false);
  assert.equal(fe.data.seams[0].status, 'fail');
  assert.ok(fe.data.seams[0].seamRatio > 2.5 && fe.data.seams[0].ge15Delta > 0.5);
  assert.match(fe.error.message, /跨端接缝闪跳 1 处：f15→f16（node-a\/OPTIX → node-b\/HIP-RT，跳变比 [\d.]+）/);
  assert.equal(fe.outputs[0].path, 'films/demo/out/flicker/seam-report.json', '不通过时报告照写，便于人看');
  assert.match(f.stderr, /错误\[contract\.seam-flicker\]：/);
  // 阈值放宽到 100 / 100 就通过（报告另存，不覆盖默认那份）
  const lenient = runCli(sb, ['check-seams', '--frames-dir', 'films/demo/out/flicker', '--manifest', 'films/demo/out/flicker/manifest.json', '--report', 'films/demo/out/flicker/lenient.json', '--max-seam-ratio', '100', '--max-ge15-delta', '100', '--json']);
  assert.equal(lenient.status, 0, lenient.stderr);
  const le = envelopeOf(lenient);
  assert.equal(le.data.seams[0].status, 'pass');
  assert.equal(le.outputs[0].path, 'films/demo/out/flicker/lenient.json');

  // 缺帧：清单少了第 5 帧
  const gap = path.join(sb.repo, 'films', 'demo', 'out', 'gap');
  const gm = writePreviews(path.join(gap, 'preview'), { frames: 12, seamAt: 16 });
  gm.frames = gm.frames.filter(x => x.frame !== 5);
  fs.writeFileSync(path.join(gap, 'manifest.json'), JSON.stringify(gm));
  const g = runCli(sb, ['check-seams', '--frames-dir', 'films/demo/out/gap', '--manifest', 'films/demo/out/gap/manifest.json', '--json']);
  assert.equal(g.status, 4);
  const gev = envelopeOf(g);
  assert.equal(gev.error.code, 'contract.frames-missing');
  assert.deepEqual(gev.data.missingFrames, [[5, 5]]);
  assert.match(gev.error.message, /缺帧 f5/);

  // 缺预览：纯 Node 路径报 env.preview-missing（退出 3），提示改用 --blender，不写报告
  const rawDir = path.join(sb.repo, 'films', 'demo', 'out', 'raw');
  fs.mkdirSync(rawDir, { recursive: true });
  fs.writeFileSync(path.join(rawDir, 'manifest.json'), JSON.stringify({ frames: [{ frame: 0, nodeId: 'a', file: 'a.exr' }, { frame: 1, nodeId: 'b', file: 'b.exr' }] }));
  const np = runCli(sb, ['check-seams', '--frames-dir', 'films/demo/out/raw', '--manifest', 'films/demo/out/raw/manifest.json', '--json']);
  assert.equal(np.status, 3);
  const npe = envelopeOf(np);
  assert.equal(npe.error.code, 'env.preview-missing');
  assert.ok(npe.error.hint.includes('--blender'));
  assert.equal(fs.existsSync(path.join(rawDir, 'seam-report.json')), false, '失败时不写报告');
  const repeated = runCli(sb, ['check-seams', '--frames-dir', 'films/demo/out/raw', '--manifest', 'films/demo/out/raw/manifest.json', '--frames-dir', 'x', '--json']);
  assert.equal(repeated.status, 2);
  assert.equal(envelopeOf(repeated).error.code, 'usage.repeated-option');

  // --evaluate：只评判已有报告，换用更严/更宽阈值时重算状态并翻转退出码
  const ev = runCli(sb, ['check-seams', '--frames-dir', 'films/demo/out/flicker', '--report', 'films/demo/out/flicker/seam-report.json', '--evaluate', '--json']);
  assert.equal(ev.status, 4);
  const eve = envelopeOf(ev);
  assert.equal(eve.error.code, 'contract.seam-flicker');
  assert.equal(eve.data.source, 'evaluated');
  const evLooser = runCli(sb, ['check-seams', '--frames-dir', 'films/demo/out/flicker', '--report', 'films/demo/out/flicker/seam-report.json', '--evaluate', '--max-seam-ratio', '100', '--max-ge15-delta', '100', '--json']);
  assert.equal(evLooser.status, 0, evLooser.stderr);
  assert.equal(envelopeOf(evLooser).data.seams[0].status, 'pass');
  const savedBorder = path.join(farm, 'border-report.json');
  fs.writeFileSync(savedBorder, JSON.stringify({
    schemaVersion: 1, ok: true, thresholds: { maxSeamRatio: 2.5, maxGe15Delta: 0.5 }, frames: 8, errors: [], missingFrames: [], overlap: [],
    seams: [{ frame: 3, next: 4, left: { nodeId: 'a', backend: 'OPTIX' }, right: { nodeId: 'b', backend: 'HIP-RT' }, meanAbs: 20, neighborMedian: 10, ge15Pct: 30, ge15Baseline: 0, seamRatio: 2, ge15Delta: 30, status: 'pass', ratioOnly: false }],
  }));
  const evStricter = runCli(sb, ['check-seams', '--frames-dir', 'films/demo/out/farm', '--report', 'films/demo/out/farm/border-report.json', '--evaluate', '--max-seam-ratio', '1', '--json']);
  assert.equal(evStricter.status, 4);
  assert.equal(envelopeOf(evStricter).data.seams[0].status, 'fail');
  // --evaluate 不传阈值 flag 时沿用报告内原存的严格阈值（不得被默认 2.5 洗白）；显式传 --max-seam-ratio 3 时才覆盖并通过
  const strictSaved = path.join(farm, 'strict-saved.json');
  fs.writeFileSync(strictSaved, JSON.stringify({
    schemaVersion: 1, ok: false, thresholds: { maxSeamRatio: 1, maxGe15Delta: 0.5 }, frames: 8, errors: [], missingFrames: [], overlap: [],
    seams: [{ frame: 3, next: 4, left: { nodeId: 'a', backend: 'OPTIX' }, right: { nodeId: 'b', backend: 'HIP-RT' }, meanAbs: 20, neighborMedian: 10, ge15Pct: 30, ge15Baseline: 0, seamRatio: 2, ge15Delta: 30, status: 'fail', ratioOnly: false }],
  }));
  const evKeep = runCli(sb, ['check-seams', '--frames-dir', 'films/demo/out/farm', '--report', 'films/demo/out/farm/strict-saved.json', '--evaluate', '--json']);
  assert.equal(evKeep.status, 4);
  const evKeepEnv = envelopeOf(evKeep);
  assert.equal(evKeepEnv.data.thresholds.maxSeamRatio, 1, '未传 --max-seam-ratio 时保留报告原存阈值 1');
  assert.equal(evKeepEnv.data.seams[0].status, 'fail');
  const evOverride = runCli(sb, ['check-seams', '--frames-dir', 'films/demo/out/farm', '--report', 'films/demo/out/farm/strict-saved.json', '--evaluate', '--max-seam-ratio', '3', '--json']);
  assert.equal(evOverride.status, 0, evOverride.stderr);
  const evOverrideEnv = envelopeOf(evOverride);
  assert.equal(evOverrideEnv.data.thresholds.maxSeamRatio, 3);
  assert.equal(evOverrideEnv.data.seams[0].status, 'pass');
  assert.ok(Number.isInteger(PREVIEW_CACHE_LIMIT) && PREVIEW_CACHE_LIMIT > 0 && PREVIEW_CACHE_LIMIT <= 32, '纯 Node 解码缓存上限严格有界');
  // inconclusive 接缝退出码 4
  const incDir = path.join(sb.repo, 'films', 'demo', 'out', 'inconclusive');
  const incManifest = writePreviews(path.join(incDir, 'preview'), { frames: 2, seamAt: 1 });
  fs.writeFileSync(path.join(incDir, 'manifest.json'), JSON.stringify(incManifest));
  const incRes = runCli(sb, ['check-seams', '--frames-dir', 'films/demo/out/inconclusive', '--manifest', 'films/demo/out/inconclusive/manifest.json', '--json']);
  assert.equal(incRes.status, 4);
  assert.equal(envelopeOf(incRes).error.code, 'contract.seam-inconclusive');
  // 单节点连续帧（无接缝）清单里指向不存在 / 损坏的 preview 也必须报错（不再退出 0）
  const singleMissing = path.join(sb.repo, 'films', 'demo', 'out', 'single-missing');
  const sm = writePreviews(path.join(singleMissing, 'preview'), { frames: 4 });
  sm.frames[2].preview = undefined;
  fs.writeFileSync(path.join(singleMissing, 'manifest.json'), JSON.stringify(sm));
  const smRes = runCli(sb, ['check-seams', '--frames-dir', 'films/demo/out/single-missing', '--manifest', 'films/demo/out/single-missing/manifest.json', '--json']);
  assert.equal(smRes.status, 3);
  assert.equal(envelopeOf(smRes).error.code, 'env.preview-missing');
  const singleCorrupt = path.join(sb.repo, 'films', 'demo', 'out', 'single-corrupt');
  const sc = writePreviews(path.join(singleCorrupt, 'preview'), { frames: 4 });
  fs.writeFileSync(path.join(singleCorrupt, 'preview', 'f0002.png'), 'not-a-png');
  fs.writeFileSync(path.join(singleCorrupt, 'manifest.json'), JSON.stringify(sc));
  const scRes = runCli(sb, ['check-seams', '--frames-dir', 'films/demo/out/single-corrupt', '--manifest', 'films/demo/out/single-corrupt/manifest.json', '--json']);
  assert.equal(scRes.status, 3);
  assert.equal(envelopeOf(scRes).error.code, 'env.preview-unreadable');
  const evOk = runCli(sb, ['check-seams', '--frames-dir', 'films/demo/out/farm', '--evaluate']);
  assert.equal(evOk.status, 0, evOk.stderr);
  assert.match(evOk.stdout, /跨端接缝核验（评判已有报告）：24 帧，接缝 1 处，闪跳 0 处/);
});

test('沙盒 check-seams --blender <桩>：按 Blender 的参数约定起 oidn_denoise.py，成功后报告换名落盘；桩挂掉时不拿旧报告充数', { skip: STUB_SKIP }, t => {
  const sb = makeSandbox(t);
  const farm = path.join(sb.repo, 'films', 'demo', 'out', 'farm');
  fs.mkdirSync(farm, { recursive: true });
  fs.writeFileSync(path.join(farm, 'manifest.json'), JSON.stringify({ schemaVersion: 1, frames: [{ frame: 0, nodeId: 'a', backend: 'OPTIX', file: 'raw/f0000.exr' }, { frame: 1, nodeId: 'b', backend: 'HIP-RT', file: 'raw/f0001.exr' }] }));
  // 桩 Blender：核对参数约定（-b --factory-startup --disable-autoexec --python-exit-code 1 --python oidn_denoise.py -- …），按 --seam-report 写报告，退出码由 STUB_EXIT 决定
  const stub = path.join(sb.base, 'blender-stub');
  fs.writeFileSync(stub, `#!${process.execPath}
const fs = require('node:fs');
const argv = process.argv.slice(2);
const i = argv.indexOf('--');
const after = argv.slice(i + 1);
const opt = k => after[after.indexOf(k) + 1];
const python = argv[argv.indexOf('--python') + 1];
const ok = argv[0] === '-b' && argv[1] === '--factory-startup' && argv[2] === '--disable-autoexec' && argv[3] === '--python-exit-code' && argv[4] === '1' && python.endsWith('oidn_denoise.py') && i === 7;
fs.writeFileSync(process.env.STUB_CAPTURE, JSON.stringify({ ok, after, python }));
if (process.env.STUB_SLEEP_MS) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.STUB_SLEEP_MS));
if (process.env.STUB_EXIT !== '0') { process.stderr.write('stub blender: boom\\n'); process.exit(Number(process.env.STUB_EXIT)); }
const report = { schemaVersion: 1, ok: true, thresholds: { maxSeamRatio: Number(opt('--max-seam-ratio')), maxGe15Delta: Number(opt('--max-ge15-delta')) },
  summary: { frames: 2, denoised: 2, seams: 1, seamsFailed: 0, errors: 0 }, errors: [], denoised: [{ frame: 0, exr: 'denoised/f0000.exr', png: 'denoised/f0000.png' }, { frame: 1, exr: 'denoised/f0001.exr', png: 'denoised/f0001.png' }],
  seams: [{ frame: 0, next: 1, left: { nodeId: 'a', backend: 'OPTIX' }, right: { nodeId: 'b', backend: 'HIP-RT' }, meanAbs: 0.15, p999: 1, ge15Pct: 0, le2Pct: 99.95, psnrDb: 62.1, neighborMedian: 0.15, ge15Baseline: 0, seamRatio: 0.992, ge15Delta: 0, status: 'pass' }], overlap: [] };
fs.writeFileSync(opt('--seam-report'), JSON.stringify(report, null, 2) + '\\n');
process.stdout.write(JSON.stringify(report) + '\\n');
process.exit(0);
`, { mode: 0o755 });
  const args = ['check-seams', '--frames-dir', 'films/demo/out/farm', '--manifest', 'films/demo/out/farm/manifest.json', '--blender', stub];
  const capture = path.join(sb.base, 'capture.json');
  const r = runCli(sb, [...args, '--exposure', '-0.5', '--max-seam-ratio', '3', '--json'], { env: { STUB_EXIT: '0', STUB_CAPTURE: capture } });
  assert.equal(r.status, 0, `${r.stderr}\n${r.stdout}`);
  const env = envelopeOf(r);
  assert.equal(env.data.source, 'blender');
  assert.equal(env.data.blenderExitCode, 0);
  assert.equal(env.data.summary.denoised, 2);
  assert.equal(env.outputs[0].path, 'films/demo/out/farm/seam-report.json');
  assert.equal(env.data.thresholds.maxSeamRatio, 3);
  const cap = JSON.parse(fs.readFileSync(capture, 'utf8'));
  assert.equal(cap.ok, true, `传给 Blender 的参数约定不对：${JSON.stringify(cap)}`);
  assert.ok(cap.python.endsWith(path.join('tools', 'blender-farm', 'oidn_denoise.py')));
  assert.deepEqual(cap.after.filter(a => a.startsWith('--')), ['--manifest', '--out-dir', '--seam-report', '--view-transform', '--look', '--exposure', '--max-seam-ratio', '--max-ge15-delta']);
  assert.equal(cap.after[cap.after.indexOf('--out-dir') + 1], farm, '--out-dir 是回收目录');
  assert.equal(cap.after[cap.after.indexOf('--manifest') + 1], path.join(farm, 'manifest.json'));
  assert.equal(cap.after[cap.after.indexOf('--view-transform') + 1], 'AgX');
  assert.equal(cap.after[cap.after.indexOf('--exposure') + 1], '-0.5');
  assert.ok(cap.after[cap.after.indexOf('--seam-report') + 1].endsWith('.tmp'), '先写临时文件');
  assert.equal(fs.readdirSync(farm).some(f => f.endsWith('.tmp')), false, '成功后临时报告换名，不留 .tmp');
  const onDisk = JSON.parse(fs.readFileSync(path.join(farm, 'seam-report.json'), 'utf8'));
  assert.equal(onDisk.source, 'blender');
  assert.equal(onDisk.ok, true);

  // 桩以 1 退出、没写报告：退出 1（failure.denoise），上一次的报告原样保留、不被当成这次的结果
  const stale = fs.readFileSync(path.join(farm, 'seam-report.json'), 'utf8');
  const crash = runCli(sb, [...args, '--json'], { env: { STUB_EXIT: '1', STUB_CAPTURE: capture } });
  assert.equal(crash.status, 1, crash.stderr);
  const ce = envelopeOf(crash);
  assert.equal(ce.error.code, 'failure.denoise');
  assert.equal(ce.data.exitCode, 1);
  assert.equal(ce.outputs.length, 0);
  assert.equal(fs.readFileSync(path.join(farm, 'seam-report.json'), 'utf8'), stale, '旧报告不动');
  assert.equal(fs.readdirSync(farm).some(f => f.endsWith('.tmp')), false);
  // 脚本判定缺输入（退出 3）→ env.blender-input（退出 3）
  const input = runCli(sb, [...args, '--json'], { env: { STUB_EXIT: '3', STUB_CAPTURE: capture } });
  assert.equal(input.status, 3);
  assert.equal(envelopeOf(input).error.code, 'env.blender-input');
  // 超时 → timeout.denoise（退出 124）
  const slow = runCli(sb, [...args, '--timeout', '300', '--json'], { env: { STUB_EXIT: '0', STUB_CAPTURE: capture, STUB_SLEEP_MS: '20000' } });
  assert.equal(slow.status, 124, slow.stderr);
  assert.equal(envelopeOf(slow).error.code, 'timeout.denoise');
  assert.equal(fs.readdirSync(farm).some(f => f.endsWith('.tmp')), false, '超时的临时报告清掉');
  // 找不到 Blender：退出 3（env.blender-missing）；BEIMING_BLENDER 也能指定
  const noBlender = args.slice(0, -2);
  const missing = runCli(sb, [...noBlender, '--blender', path.join(sb.base, 'no-blender'), '--json']);
  assert.equal(missing.status, 3);
  assert.equal(envelopeOf(missing).error.code, 'env.blender-missing');
  const viaEnv = runCli(sb, [...noBlender, '--json'], { env: { BEIMING_BLENDER: stub, STUB_EXIT: '0', STUB_CAPTURE: capture } });
  assert.equal(viaEnv.status, 0, viaEnv.stderr);
  assert.equal(envelopeOf(viaEnv).data.source, 'blender');
  assert.equal(resolveBlender('/explicit/blender', {}), path.resolve('/explicit/blender'));
  assert.equal(resolveBlender(null, { BEIMING_BLENDER: '/env/blender' }), '/env/blender');
  assert.equal(resolveBlender('no-such-blender', { PATH: '' }), 'no-such-blender', 'PATH 里找不到时原样返回，交给起进程那一步报错');
});

test('沙盒 cli.mjs：--help 无副作用退出 0；子命令拼错给出建议；选项写在子命令前面给出正确写法', t => {
  const sb = makeSandbox(t);
  const h = runCli(sb, ['--help']);
  assert.equal(h.status, 0, h.stderr);
  assert.match(h.stdout, /^blender-farm：路径 D 跨机异构 Blender 5\.2\.3 Cycles 联渲编排器/);
  assert.match(h.stdout, /plan --from <起> --to <止> --fleet <fleet\.json>/);
  assert.match(h.stdout, /validate-contract --config <contract\.json>/);
  assert.match(h.stdout, /check-seams --frames-dir <目录> --manifest <清单\.json>/);
  assert.match(h.stdout, /5 全部节点都在忙（busy\.fleet-empty）/);
  const ph = runCli(sb, ['plan', '--help']);
  assert.equal(ph.status, 0);
  assert.match(ph.stdout, /--check-guards/);
  assert.match(ph.stdout, /--extra-arg/);
  assert.equal(fs.existsSync(path.join(sb.xdgDir, 'beiming', 'blender-farm.json')), false, '--help 不写任何文件');
  const typo = runCli(sb, ['plann', '--from', '0']);
  assert.equal(typo.status, 2);
  assert.match(typo.stderr, /不认识的子命令「plann」/);
  assert.match(typo.stderr, /是不是想写 plan/);
  const bare = runCli(sb, ['--json']);
  assert.equal(bare.status, 2);
  assert.equal(envelopeOf(bare).error.code, 'usage.missing-argument');
  const before = runCli(sb, ['--json', 'plan']);
  assert.equal(before.status, 2);
  assert.match(before.stderr, /选项要写在子命令之后/);
  assert.equal(envelopeOf(before).error.code, 'usage.options-before-subcommand');
});

// ───────────────────────── oidn_denoise.py ─────────────────────────

const py = await resolvePython({});
const PY_SKIP = py.ok ? false : `没有可用的 Python：${py.error}`;
// -B：不往仓库里写 __pycache__
const runPy = args => spawnSync(py.cmd, [...py.args, '-B', ...args], { cwd: ROOT, env: pythonEnv(process.env), encoding: 'utf8', timeout: 120_000 });

test('oidn_denoise.py：语法通过（compile），不在 Blender 里运行时退出 3 并提示改用 check-seams', { skip: PY_SKIP }, () => {
  const r = runPy(['-c', 'import sys; compile(open(sys.argv[1], encoding="utf-8").read(), sys.argv[1], "exec"); print("syntax ok")', 'tools/blender-farm/oidn_denoise.py']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /syntax ok/);
  const direct = runPy(['tools/blender-farm/oidn_denoise.py', '--manifest', 'tools/blender-farm/README.md', '--out-dir', 'out']);
  assert.equal(direct.status, 3, `${direct.stdout}\n${direct.stderr}`);
  assert.match(direct.stderr, /要在 Blender 里运行/);
  assert.match(direct.stderr, /cli\.mjs check-seams/);
  assert.equal(fs.existsSync(path.join(ROOT, 'tools/blender-farm/__pycache__')), false, '不留字节码缓存');
});

test('oidn_denoise.py：numpy 指标、接缝位置、邻域基准与判定和 plan.mjs 同一口径', { skip: PY_SKIP }, t => {
  // 同一组数据两边各算一遍：Python 用固定种子的 numpy 生成 A 与 B = clip(A + U(−30, 30))，以 base64 交给 Node，
  // 各档差值都有样本，六项指标逐一比对
  const H = 12, W = 20;
  const frames = [0, 1, 3, 4, 5, 6, 7, 8, 12].map(f => ({ frame: f, nodeId: f < 4 ? 'a' : 'b', backend: f < 4 ? 'OPTIX' : 'HIP-RT' }));
  const cases = [[0.992, 0, 1, 0], [9, 12, 1.36, 0], [10, 0, 1, 0], [3, 20, null, null]];
  const code = `
import base64, importlib.util, json, sys
import numpy as np
spec = importlib.util.spec_from_file_location("oidn", sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
rng = np.random.default_rng(20261203)
A = rng.integers(0, 256, size=(${H}, ${W}, 3), dtype=np.uint8)
B = np.clip(A.astype(np.int16) + rng.integers(-30, 31, size=A.shape), 0, 255).astype(np.uint8)
frames = json.loads(sys.argv[2])
seams = m.seam_boundaries(frames)
cases = [{"meanAbs": a, "ge15Pct": g, "neighborMedian": n, "ge15Baseline": b} for a, g, n, b in json.loads(sys.argv[3])]
print(json.dumps({"ab": base64.b64encode(np.stack([A, B]).tobytes()).decode(), "metrics": m.seam_metrics(A, B), "same": m.seam_metrics(A, A),
  "seams": seams, "missing": m.missing_frames(frames),
  "base": m.neighbor_baseline(frames, seams[0], lambda p, q: {"meanAbs": 2.0, "ge15Pct": 1.0}),
  "judge": [m.judge_seam(dict(v), {"maxSeamRatio": 2.5, "maxGe15Delta": 0.5}) for v in cases],
  "unnamed": m.seam_boundaries([{"frame": 0, "nodeId": "a"}, {"frame": 1, "nodeId": "b"}])}))
`;
  const r = runPy(['-c', code, path.join(ROOT, 'tools/blender-farm/oidn_denoise.py'), JSON.stringify(frames), JSON.stringify(cases)]);
  if (r.status !== 0 && /No module named ['"]numpy['"]/.test(r.stderr)) { t.skip('这个 Python 没装 numpy'); return; }
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split('\n').at(-1));
  const n = H * W * 3, bytes = Buffer.from(out.ab, 'base64');
  const A = new Uint8Array(bytes.buffer, bytes.byteOffset, n), B = new Uint8Array(bytes.buffer, bytes.byteOffset + n, n);
  const js = seamMetrics({ width: W, height: H, channels: 3, data: A }, { width: W, height: H, channels: 3, data: B });
  for (const k of ['meanAbs', 'p999', 'ge15Pct', 'le2Pct', 'mse', 'psnrDb']) assert.ok(Math.abs(js[k] - out.metrics[k]) < 1e-3, `${k}: Node ${js[k]} vs Python ${out.metrics[k]}`);
  assert.ok(js.meanAbs > 0.5 && js.ge15Pct > 0 && js.ge15Pct < 100 && js.le2Pct > 0, `这组数据各档都有样本：${JSON.stringify(js)}`);
  assert.equal(out.same.psnrDb, null);
  assert.equal(out.same.le2Pct, 100);
  assert.equal(out.same.meanAbs, 0);
  const pick = s => [s.frame, s.next, s.left.nodeId, s.left.backend, s.right.nodeId, s.right.backend];
  assert.deepEqual(out.seams.map(pick), [[3, 4, 'a', 'OPTIX', 'b', 'HIP-RT']]);
  assert.deepEqual(seamBoundaries(frames).map(pick), out.seams.map(pick));
  assert.deepEqual(out.missing, [[2, 2], [9, 11]]);
  assert.deepEqual(missingFrames(frames), [[2, 2], [9, 11]]);
  assert.deepEqual(out.base, { neighborPairs: 4, neighborMedian: 2.0, ge15Baseline: 1.0 });
  assert.deepEqual(neighborBaseline(sortFrames(frames), seamBoundaries(frames)[0], () => ({ meanAbs: 2, ge15Pct: 1 })), { neighborPairs: 4, neighborMedian: 2, ge15Baseline: 1 });
  const verdict = s => [s.seamRatio, s.ge15Delta, s.status, s.ratioOnly];
  assert.deepEqual(out.judge.map(verdict), [[0.992, 0, 'pass', false], [6.6176, 12, 'fail', false], [10, 0, 'pass', true], [null, null, 'inconclusive', false]]);
  const [meanAbs, ge15Pct, neighborMedian, ge15Baseline] = cases[1];
  assert.deepEqual(judgeSeam({ meanAbs, ge15Pct, neighborMedian, ge15Baseline }), { seamRatio: out.judge[1].seamRatio, ge15Delta: 12, status: 'fail', ratioOnly: false });
  assert.deepEqual(out.unnamed.map(pick), [[0, 1, 'a', 'UNKNOWN', 'b', 'UNKNOWN']]);
  assert.deepEqual(seamBoundaries([{ frame: 0, nodeId: 'a' }, { frame: 1, nodeId: 'b' }]).map(pick), out.unnamed.map(pick));
  assert.equal(fs.existsSync(path.join(ROOT, 'tools/blender-farm/__pycache__')), false, '不留字节码缓存');
});

// 假的 bpy：只实现 setup_compositor / denoise_one / composite / write_preview 用到的那几个对象，按 Blender 5.2 的形态
// （Denoise 的选项是输入插口；多层 EXR 懒加载时 ima.size 是 (0, 0)）。下面两条 Python 测试共用，不用装 Blender
const FAKE_BPY_PY = `
class Sock:
    def __init__(self, name, value=None, items=None):
        self.name, self._v, self.items, self.links = name, value, items, []
    @property
    def default_value(self):
        return self._v
    @default_value.setter
    def default_value(self, v):
        if self.items is not None and v not in self.items:
            raise TypeError(f"{self.name}: {v!r} 不在菜单里")
        self._v = v

class Socks(list):
    def __contains__(self, name):
        return any(s.name == name for s in self)
    def __getitem__(self, key):
        if isinstance(key, str):
            for s in self:
                if s.name == key:
                    return s
            raise KeyError(key)
        return super().__getitem__(key)

class Node:
    def __init__(self, typ):
        self.typ, self.location, self.image = typ, (0, 0), None
        self.inputs, self.outputs = Socks(), Socks()
        if typ == "CompositorNodeDenoise":      # Blender 5.2：选项是输入插口，菜单值首字母大写
            self.inputs = Socks([Sock("Image"), Sock("Normal"), Sock("Albedo"), Sock("HDR", value=False),
                                 Sock("Quality", value="High", items=["Fast", "Balanced", "High", "Follow Scene"]),
                                 Sock("Prefilter", value="Fast", items=["Fast", "Accurate"])])
            self.outputs = Socks([Sock("Image")])
        elif typ == "CompositorNodeImage":
            self.outputs = Socks([Sock("Image"), Sock("Alpha"), Sock("Denoising Albedo"), Sock("Denoising Normal")])
        elif typ == "NodeGroupOutput":
            self.inputs = Socks([Sock("Image")])

def menu(name, items):
    def get(self): return getattr(self, "_" + name)
    def set_(self, v):
        if v not in items: raise TypeError(f"{name}: {v!r} 不在菜单里")
        setattr(self, "_" + name, v)
    return property(get, set_)

class LegacyDenoise(Node):                       # 旧版：节点属性，枚举值全大写，没有 HDR / Quality / Prefilter 插口
    def __init__(self):
        super().__init__("CompositorNodeDenoise")
        self.inputs = Socks([Sock("Image"), Sock("Normal"), Sock("Albedo")])
        self.hdr, self.denoiser, self._quality, self._prefilter = False, "OPTIX", "BALANCED", "FAST"
        self.outputs = Socks([Sock("Image")])
    quality = menu("quality", ["FAST", "BALANCED", "HIGH"])
    prefilter = menu("prefilter", ["FAST", "ACCURATE"])

class Bag: pass

class Image(Bag):
    SIZE = (16, 9)
    def __init__(self, p):
        self.filepath, self.size, self.saved = p, Image.SIZE, None
    def save_render(self, p, scene=None):
        self.saved = p

class ImageSettings:
    def __init__(self):
        self.media_type = "MULTI_LAYER_IMAGE"    # 先卡在多层：单层格式要先切回 IMAGE 才设得进去
        self._fmt, self.color_mode, self.color_depth, self.exr_codec, self.compression = "OPEN_EXR_MULTILAYER", None, None, None, None
    @property
    def file_format(self): return self._fmt
    @file_format.setter
    def file_format(self, v):
        if self.media_type != "IMAGE" and v in ("OPEN_EXR", "PNG"): raise TypeError("media_type 不是 IMAGE 时不能设单层格式")
        self._fmt = v

class Links(list):
    def new(self, a, b):
        l = (a, b); self.append(l); b.links.append(l); return l
    def remove(self, l):
        super().remove(l)
        l[1].links.remove(l)                           # socket.links 跟节点树的连线一起变，同一棵树连第二帧才不会拆到旧线

class Nodes(list):
    pass

class Tree:
    def __init__(self):
        self.nodes, self.links = Nodes(), Links()
        self.nodes.new = self.new_node
        self.interface = Bag(); self.interface.outputs = []
        self.interface.new_socket = lambda **kw: self.interface.outputs.append(kw)
    def new_node(self, typ):
        n = Node(typ); self.nodes.append(n); return n

def make_bpy(image_size=(16, 9)):
    calls = []
    bpy, scene, r, tree = Bag(), Bag(), Bag(), Tree()
    scene.name = "Scene"
    r.engine = r.resolution_percentage = r.use_compositing = r.filepath = r.use_file_extension = None
    r.resolution_x = r.resolution_y = 0
    r.compositor_device, r.compositor_denoise_device, r.compositor_denoise_final_quality = "CPU", "CPU", "BALANCED"
    r.image_settings = ImageSettings()
    scene.render = r
    scene.cycles = Bag(); scene.cycles.denoising_use_gpu = False
    scene.view_settings = Bag(); scene.view_settings.look = "None"
    scene.collection = Bag(); scene.collection.objects = Bag(); scene.collection.objects.link = lambda ob: None
    scene.compositing_node_group = None
    bpy.data = Bag()
    Image.SIZE = image_size                       # 模拟 ima.size：Blender 5.2 懒加载多层 EXR 时是 (0, 0)
    bpy.data.images = Bag(); bpy.data.images.load = lambda p, check_existing=False: Image(p)
    bpy.data.images.remove = lambda img: None
    bpy.data.cameras = Bag(); bpy.data.cameras.new = lambda name: Bag()
    bpy.data.objects = Bag(); bpy.data.objects.new = lambda name, data: Bag()
    bpy.data.node_groups = Bag(); bpy.data.node_groups.new = lambda name, typ: tree
    bpy.context = Bag(); bpy.context.scene = scene
    bpy.ops = Bag(); bpy.ops.render = Bag(); bpy.ops.render.render = lambda **kw: calls.append(kw)
    bpy.app = Bag(); bpy.app.version_string = "5.2.3"
    return bpy, scene, tree, calls

ARGS = Bag(); ARGS.view_transform, ARGS.look, ARGS.exposure = "AgX", "None", 0.0
`;

// Blender 5.2 把 Denoise 节点的 HDR / Prefilter / Quality 从节点属性改成了输入插口（devbox 真机抓出的 AttributeError）；
// 这里用一个假的 bpy 把插口路径、旧版属性路径与 media_type 切换都走一遍，不用装 Blender
test('oidn_denoise.py：Denoise 的 HDR / Prefilter / Quality 走 Blender 5.2 的输入插口（菜单值首字母大写），兼容旧版属性；写单层 EXR / PNG 前先切 media_type', { skip: PY_SKIP }, () => {
  const code = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("oidn", sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
${FAKE_BPY_PY}
bpy, scene, tree, calls = make_bpy()
scene, tree, img_node, den, applied = m.setup_compositor(bpy)
values = (den.inputs["HDR"].default_value, den.inputs["Prefilter"].default_value, den.inputs["Quality"].default_value)
scene_settings = (scene.render.compositor_device, scene.render.compositor_denoise_device, scene.render.compositor_denoise_final_quality,
                  scene.cycles.denoising_use_gpu, scene.cycles.use_denoising, scene.compositing_node_group is tree)
group_wiring = sorted((a.name, b.name) for a, b in tree.links)
res = m.denoise_one(bpy, scene, tree, img_node, den, "/raw/f0009.exr", "/out/denoised/f0009", ARGS)
den_wiring = sorted((a.name, sock.name) for sock in den.inputs for a, _ in sock.links)
s = scene.render.image_settings
output = (s.media_type, s.file_format, s.color_depth, scene.render.filepath, calls)
old = LegacyDenoise()
legacy = (m.set_denoise_options(old), old.hdr, old.prefilter, old.quality, old.denoiser)
up = Node("CompositorNodeDenoise"); up.inputs["Prefilter"].items, up.inputs["Quality"].items = ["FAST", "ACCURATE"], ["FOLLOW SCENE", "HIGH"]
uppercase = (m.set_denoise_options(up), up.inputs["Prefilter"].default_value, up.inputs["Quality"].default_value)
bare = m.set_denoise_options(Node("X"))
bpy2, scene2, _, _ = make_bpy()
del scene2.render.compositor_device, scene2.render.compositor_denoise_device, scene2.render.compositor_denoise_final_quality
m.setup_compositor(bpy2)
print(json.dumps({"applied": applied, "values": values, "scene": scene_settings, "group": group_wiring, "res": res, "den": den_wiring,
                  "output": output, "legacy": legacy, "upper": uppercase, "bare": bare,
                  "oldScene": (scene2.render.compositor_device if hasattr(scene2.render, "compositor_device") else None)}))
`;
  const r = runPy(['-c', code, path.join(ROOT, 'tools/blender-farm/oidn_denoise.py')]);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split('\n').at(-1));
  assert.deepEqual(out.applied, { hdr: 'input', quality: 'input', prefilter: 'input' }, '5.2：三个选项都走输入插口');
  assert.deepEqual(out.values, [true, 'Accurate', 'Follow Scene'], 'HDR 开、Prefilter 首字母大写的 Accurate、Quality 跟随场景');
  assert.deepEqual(out.scene, ['GPU', 'GPU', 'HIGH', true, false, true], '合成器与降噪设备 GPU、最终质量 HIGH、合成器节点组挂上、Cycles 自己不降噪');
  assert.deepEqual(out.group, [['Image', 'Image']], 'Denoise.Image → Group Output');
  assert.deepEqual(out.den, [['Denoising Albedo', 'Albedo'], ['Denoising Normal', 'Normal'], ['Image', 'Image']], '每帧把 Combined / Albedo / Normal 接进 Denoise');
  assert.deepEqual(out.res, { exr: '/out/denoised/f0009.exr', png: '/out/denoised/f0009.png', width: 16, height: 9 });
  assert.deepEqual(out.output, ['IMAGE', 'PNG', '8', '/out/denoised/f0009', [{ write_still: true, scene: 'Scene' }]], '写单层 EXR / PNG 前先把 media_type 切回 IMAGE');
  assert.deepEqual(out.legacy, [{ hdr: 'property', quality: 'property', prefilter: 'property' }, true, 'ACCURATE', 'HIGH', 'OPENIMAGEDENOISE'], '旧版节点属性写法仍兼容');
  assert.deepEqual(out.upper, [{ hdr: 'input', quality: 'input', prefilter: 'input' }, 'ACCURATE', 'HIGH'], '菜单值是全大写标识符时退回旧值');
  assert.deepEqual(out.bare, { hdr: null, quality: null, prefilter: null }, '两者都没有时不报错，报告里记 null');
  assert.equal(out.oldScene, null, '旧版没有 compositor_denoise_* 属性也不报错');
});

// Blender 5.2 懒加载多层 EXR：bpy.data.images.load 之后 ima.size 还是 (0, 0)，直接拿去定 resolution 会被静默钳成 4×4
// （devbox 真机报告里 8 帧全是 width 0 / height 0、ge15Pct 81.25 = 13/16 像素）。这里手写最小的 OpenEXR 头验证改读文件头的路径
test('oidn_denoise.py：ima.size 为 0 时从 OpenEXR 头的 dataWindow 读画幅（1920×1080）写进 resolution 与报告；头坏了必抛错，绝不把 0 交给 resolution', { skip: PY_SKIP }, () => {
  const code = `
import importlib.util, json, os, shutil, struct, sys, tempfile
spec = importlib.util.spec_from_file_location("oidn", sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
${FAKE_BPY_PY}
MAGIC = b"\\x76\\x2f\\x31\\x01"
assert m.EXR_MAGIC == MAGIC
def attr(name, typ, data):
    return name + b"\\0" + typ + b"\\0" + struct.pack("<i", len(data)) + data
def exr(w, h, magic=MAGIC, version=0x1402, channels=True, window=None, tail=True):
    head = magic + struct.pack("<i", version)                      # 0x1402 = 版本 2 + 长名 0x400 + 多部件 0x1000，与真机 f0011.exr 一致
    if channels:                                                   # dataWindow 前面先放一个 channels 属性，验证会按长度跳过
        head += attr(b"channels", b"chlist", b"R\\0" + struct.pack("<i", 1) + b"\\0\\0\\0\\0" + struct.pack("<ii", 1, 1) + b"\\0")
    dw = struct.pack("<iiii", 0, 0, w - 1, h - 1) if window is None else window
    head += attr(b"dataWindow", b"box2i", dw)
    if tail:                                                       # 真实文件后面还有 displayWindow 等，这里放两个占位再加头结束符
        head += attr(b"displayWindow", b"box2i", struct.pack("<iiii", 0, 0, w - 1, h - 1)) + attr(b"lineOrder", b"lineOrder", b"\\0")
    return head + b"\\0" + b"\\0" * 64                             # 空属性名 = 头结束；后面的偏移表与像素不读
def write(name, data):
    p = os.path.join(d, name)
    with open(p, "wb") as fh: fh.write(data)
    return p
def raises(path):
    try:
        m.read_exr_size(path); return None
    except RuntimeError as e:
        return str(e)
d = tempfile.mkdtemp(prefix="bf-exr-")
try:
    good = write("f0011.exr", exr(1920, 1080))
    first = write("first.exr", exr(320, 180, version=2, channels=False, tail=False))               # dataWindow 是唯一属性、不带标志位
    offset = write("offset.exr", exr(640, 360, window=struct.pack("<iiii", 100, 200, 739, 559)))   # dataWindow 不从 0 起
    bad = {"magic": write("bad.exr", b"\\x01\\x31\\x2f\\x76" + struct.pack("<i", 2) + b"\\0"),
           "empty": write("empty.exr", b""),
           "header": write("short.exr", MAGIC + b"\\x02\\x00"),                                    # 版本号都没读完
           "noWindow": write("nodw.exr", MAGIC + struct.pack("<i", 2) + attr(b"lineOrder", b"lineOrder", b"\\0") + b"\\0"),
           "type": write("wrongtype.exr", exr(1920, 1080, window=struct.pack("<iii", 0, 0, 10))),    # 长度 12 不是 box2i 的 16
           "rect": write("rect.exr", exr(1920, 1080, window=struct.pack("<iiii", 10, 0, 9, 1079)))}  # xMax < xMin
    errors = {k: raises(p) for k, p in bad.items()}
    # ima.size = (0, 0)：改读文件头，1920×1080 写进 scene.render 与报告
    bpy, scene, tree, calls = make_bpy(image_size=(0, 0))
    scene, tree, img_node, den, _ = m.setup_compositor(bpy)
    res = m.denoise_one(bpy, scene, tree, img_node, den, good, os.path.join(d, "out", "f0011"), ARGS)
    lazy = (res["width"], res["height"], scene.render.resolution_x, scene.render.resolution_y)
    off = m.denoise_one(bpy, scene, tree, img_node, den, offset, os.path.join(d, "out", "f0003"), ARGS)
    # 损坏头：抛 RuntimeError，resolution 保持上一次的值（不写 0，否则 Blender 静默钳成 4×4）
    err = None
    try:
        m.denoise_one(bpy, scene, tree, img_node, den, bad["type"], os.path.join(d, "out", "bad"), ARGS)
    except RuntimeError as e:
        err = str(e)
    kept = (scene.render.resolution_x, scene.render.resolution_y)
    # ima.size 正常时直接用，不碰文件（src 不存在也行）
    bpy3, scene3, tree3, _ = make_bpy(image_size=(640, 360))
    scene3, tree3, img3, den3, _ = m.setup_compositor(bpy3)
    res3 = m.denoise_one(bpy3, scene3, tree3, img3, den3, os.path.join(d, "missing.exr"), os.path.join(d, "out", "f0009"), ARGS)
    out = {"good": m.read_exr_size(good), "first": m.read_exr_size(first), "offset": m.read_exr_size(offset), "errors": errors,
           "lazy": lazy, "off": (off["width"], off["height"]), "err": err, "kept": kept,
           "direct": (res3["width"], res3["height"], scene3.render.resolution_x, scene3.render.resolution_y)}
finally:
    shutil.rmtree(d, ignore_errors=True)
out["cleaned"] = not os.path.isdir(d)
print(json.dumps(out))
`;
  const r = runPy(['-c', code, path.join(ROOT, 'tools/blender-farm/oidn_denoise.py')]);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split('\n').at(-1));
  assert.deepEqual(out.good, [1920, 1080], '真机同款版本位（0x1402）、dataWindow 前有 channels 属性：读到 1920×1080');
  assert.deepEqual(out.first, [320, 180], 'dataWindow 是唯一属性、不带标志位也行');
  assert.deepEqual(out.offset, [640, 360], 'dataWindow 不从 0 起按 xMax − xMin + 1 算');
  assert.ok(out.errors.magic.includes('魔数') && out.errors.empty.includes('魔数'), '魔数不符 / 空文件：抛错');
  assert.ok(out.errors.header.includes('截断'), '版本号都没读完：抛错');
  assert.ok(out.errors.noWindow.includes('没有 dataWindow'), '没有 dataWindow：抛错');
  assert.ok(out.errors.type.includes('长度 12'), 'dataWindow 长度不对：抛错');
  assert.ok(out.errors.rect.includes('不是合法矩形'), 'xMax < xMin：抛错');
  assert.deepEqual(out.lazy, [1920, 1080, 1920, 1080], 'ima.size 为 (0, 0) 时改读 EXR 头：1920×1080 写进 resolution 与报告');
  assert.deepEqual(out.off, [640, 360], '报告里的画幅跟文件头走');
  assert.ok(out.err && out.err.includes('长度 12'), '损坏头：denoise_one 抛 RuntimeError，不静默成功');
  assert.deepEqual(out.kept, [640, 360], '抛错时 resolution 保持上一次的值，绝不写 0（会被 Blender 钳成 4×4）');
  assert.deepEqual(out.direct, [640, 360, 640, 360], 'ima.size 正常时直接用，不读文件');
  assert.equal(out.cleaned, true, '临时目录清掉');
});

test('oidn_denoise.py：find_socket 按候选优先级选 Denoising Normal；同名不同目录 EXR 写独立路径；单帧失败保留报告退出 1；--skip-denoise 加载 overlap 预览', { skip: PY_SKIP }, t => {
  const code = `
import importlib.util, json, os, shutil, sys, tempfile
import numpy as np
spec = importlib.util.spec_from_file_location("oidn", sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
${FAKE_BPY_PY}

# 7) find_socket 按候选优先级选 Denoising Normal，即使 Normal 排在前面
s_norm = Sock("Normal")
s_dnorm = Sock("Denoising Normal")
picked = m.find_socket([s_norm, s_dnorm], ["Denoising Normal", "Normal"], "Normal")
assert picked is s_dnorm, f"应选 Denoising Normal，收到 {picked.name}"

d = tempfile.mkdtemp(prefix="bf-py-reg-")
try:
    # 准备假 bpy：不同输入写不同像素到目标 png_path，read_png_rgb 从磁盘读回 JSON 像素数组
    def make_sim_bpy(fail_files=None):
        fail_files = set(fail_files or [])
        bpy, scene, tree, calls = make_bpy(image_size=(4, 4))
        vals = {}
        def fake_load(p, check_existing=False):
            if p in fail_files:
                raise RuntimeError(f"boom on {os.path.basename(p)}")
            img = Image(p)
            if p.endswith(".png"):
                arr = np.array(json.loads(open(p, "r", encoding="utf-8").read()), dtype=np.float32)
                img.size = (arr.shape[1], arr.shape[0])
                rgba = np.concatenate([arr / 255.0, np.ones((*arr.shape[:2], 1), dtype=np.float32)], axis=2).ravel()
                class Pix:
                    def __len__(self): return len(rgba)
                    def foreach_get(self, buf): buf[:] = rgba
                img.pixels = Pix()
            else:
                def save_render(png_p, scene=None):
                    # exr_path 对应的像素值从 vals 取
                    v = vals.get(p, 0)
                    arr = np.full((4, 4, 3), v, dtype=np.float32)
                    os.makedirs(os.path.dirname(png_p), exist_ok=True)
                    with open(png_p, "w", encoding="utf-8") as fh:
                        json.dump(arr.tolist(), fh)
                img.save_render = save_render
            return img
        bpy.data.images.load = fake_load
        def fake_render(**kw):
            # 把当前 img_node.image.filepath 对应的像素值绑到刚写出的 exr 路径
            src = None
            for n in tree.nodes:
                if n.typ == "CompositorNodeImage":
                    src = n.image.filepath
            exr_p = scene.render.filepath + ".exr"
            vals[exr_p] = vals.get(src, 0)
            os.makedirs(os.path.dirname(exr_p), exist_ok=True)
            with open(exr_p, "wb") as fh: fh.write(b"exr")
        bpy.ops.render.render = fake_render
        return bpy, vals

    # 2) 同名 basename 不同目录 EXR（raw/a/render.exr 与 raw/b/render.exr）写出不同路径、互不覆盖且接缝读回各自画面
    d2 = os.path.join(d, "same-name")
    os.makedirs(os.path.join(d2, "raw", "a"), exist_ok=True)
    os.makedirs(os.path.join(d2, "raw", "b"), exist_ok=True)
    fa = os.path.join(d2, "raw", "a", "render.exr")
    fb = os.path.join(d2, "raw", "b", "render.exr")
    open(fa, "wb").close(); open(fb, "wb").close()
    m2_path = os.path.join(d2, "manifest.json")
    with open(m2_path, "w", encoding="utf-8") as fh:
        json.dump({"schemaVersion": 1, "frames": [
            {"frame": 0, "nodeId": "node-a", "backend": "OPTIX", "file": "raw/a/render.exr"},
            {"frame": 1, "nodeId": "node-b", "backend": "HIP-RT", "file": "raw/b/render.exr"},
        ]}, fh)
    bpy2, vals2 = make_sim_bpy()
    vals2[fa] = 10; vals2[fb] = 50
    sys.modules["bpy"] = bpy2
    rep2_path = os.path.join(d2, "seam-report.json")
    code2 = m.main(["--manifest", m2_path, "--out-dir", d2, "--seam-report", rep2_path])
    rep2 = json.loads(open(rep2_path, "r", encoding="utf-8").read())

    # 6) 接缝帧降噪失败时仍完整写出 --seam-report（含 errors）并返回退出码 1
    d6 = os.path.join(d, "fail-frame")
    os.makedirs(os.path.join(d6, "raw"), exist_ok=True)
    f6_0 = os.path.join(d6, "raw", "f0.exr")
    f6_1 = os.path.join(d6, "raw", "f1.exr")
    open(f6_0, "wb").close(); open(f6_1, "wb").close()
    m6_path = os.path.join(d6, "manifest.json")
    with open(m6_path, "w", encoding="utf-8") as fh:
        json.dump({"schemaVersion": 1, "frames": [
            {"frame": 0, "nodeId": "node-a", "backend": "OPTIX", "file": "raw/f0.exr"},
            {"frame": 1, "nodeId": "node-b", "backend": "HIP-RT", "file": "raw/f1.exr"},
        ]}, fh)
    bpy6, vals6 = make_sim_bpy(fail_files=[f6_1])
    vals6[f6_0] = 20
    sys.modules["bpy"] = bpy6
    rep6_path = os.path.join(d6, "seam-report.json")
    code6 = m.main(["--manifest", m6_path, "--out-dir", d6, "--seam-report", rep6_path])
    rep6 = json.loads(open(rep6_path, "r", encoding="utf-8").read())

    # 8) --skip-denoise 加载 overlap 预览并计算 overlapPairs > 0
    d8 = os.path.join(d, "skip-overlap")
    os.makedirs(os.path.join(d8, "prev"), exist_ok=True)
    def write_fake_png(p, v):
        with open(p, "w", encoding="utf-8") as fh:
            json.dump(np.full((4, 4, 3), v, dtype=np.float32).tolist(), fh)
    write_fake_png(os.path.join(d8, "prev", "f0.png"), 100)
    write_fake_png(os.path.join(d8, "prev", "f1.png"), 101)
    write_fake_png(os.path.join(d8, "prev", "ov_a.png"), 100)
    write_fake_png(os.path.join(d8, "prev", "ov_b.png"), 102)
    m8_path = os.path.join(d8, "manifest.json")
    with open(m8_path, "w", encoding="utf-8") as fh:
        json.dump({"schemaVersion": 1, "frames": [
            {"frame": 0, "nodeId": "node-a", "backend": "OPTIX", "file": "raw/f0.exr", "preview": "prev/f0.png"},
            {"frame": 1, "nodeId": "node-a", "backend": "OPTIX", "file": "raw/f1.exr", "preview": "prev/f1.png"},
        ], "overlap": [
            {"frame": 1, "renders": [
                {"nodeId": "node-a", "backend": "OPTIX", "file": "raw/a/f1.exr", "preview": "prev/ov_a.png"},
                {"nodeId": "node-b", "backend": "HIP-RT", "file": "raw/b/f1.exr", "preview": "prev/ov_b.png"},
            ]}
        ]}, fh)
    bpy8, _ = make_sim_bpy()
    sys.modules["bpy"] = bpy8
    rep8_path = os.path.join(d8, "seam-report.json")
    code8 = m.main(["--manifest", m8_path, "--out-dir", d8, "--seam-report", rep8_path, "--skip-denoise"])
    rep8 = json.loads(open(rep8_path, "r", encoding="utf-8").read())

    # 9) --skip-denoise 下单节点两帧指向不存在或损坏 PNG 时必须返回退出码 3
    d9 = os.path.join(d, "skip-invalid")
    os.makedirs(os.path.join(d9, "prev"), exist_ok=True)
    write_fake_png(os.path.join(d9, "prev", "f0.png"), 100)
    with open(os.path.join(d9, "prev", "corrupt.png"), "w", encoding="utf-8") as fh:
        fh.write("not-json-png")
    m9_missing = os.path.join(d9, "missing.json")
    with open(m9_missing, "w", encoding="utf-8") as fh:
        json.dump({"schemaVersion": 1, "frames": [
            {"frame": 0, "nodeId": "node-a", "backend": "OPTIX", "file": "raw/f0.exr", "preview": "prev/f0.png"},
            {"frame": 1, "nodeId": "node-a", "backend": "OPTIX", "file": "raw/f1.exr", "preview": "prev/does-not-exist.png"},
        ]}, fh)
    code9_missing = m.main(["--manifest", m9_missing, "--out-dir", d9, "--skip-denoise"])
    m9_corrupt = os.path.join(d9, "corrupt.json")
    with open(m9_corrupt, "w", encoding="utf-8") as fh:
        json.dump({"schemaVersion": 1, "frames": [
            {"frame": 0, "nodeId": "node-a", "backend": "OPTIX", "file": "raw/f0.exr", "preview": "prev/f0.png"},
            {"frame": 1, "nodeId": "node-a", "backend": "OPTIX", "file": "raw/f1.exr", "preview": "prev/corrupt.png"},
        ]}, fh)
    code9_corrupt = m.main(["--manifest", m9_corrupt, "--out-dir", d9, "--skip-denoise"])

    # 10) PREVIEW_CACHE_LIMIT == 16 且比对超过 16 张预览时缓存峰值不超过 PREVIEW_CACHE_LIMIT
    d10 = os.path.join(d, "cache-bound")
    os.makedirs(os.path.join(d10, "prev"), exist_ok=True)
    frames10 = []
    for i in range(24):
        p = os.path.join(d10, "prev", f"f{i:04d}.png")
        write_fake_png(p, 100 + (i % 2))
        frames10.append({"frame": i, "nodeId": "node-a" if i % 2 == 0 else "node-b", "backend": "OPTIX" if i % 2 == 0 else "HIP-RT", "file": f"raw/f{i:04d}.exr", "preview": f"prev/f{i:04d}.png"})
    m10_path = os.path.join(d10, "manifest.json")
    with open(m10_path, "w", encoding="utf-8") as fh:
        json.dump({"schemaVersion": 1, "frames": frames10}, fh)
    orig_od = m.OrderedDict
    peak = [0]
    class TrackedOD(orig_od):
        def __setitem__(self, k, v):
            super().__setitem__(k, v)
            if len(self) > peak[0]:
                peak[0] = len(self)
    m.OrderedDict = TrackedOD
    try:
        m.main(["--manifest", m10_path, "--out-dir", d10, "--skip-denoise"])
    finally:
        m.OrderedDict = orig_od

    print(json.dumps({
        "picked": picked.name,
        "code2": code2, "denoised2": [(x["exr"], x["png"]) for x in rep2["denoised"]], "seam2MeanAbs": rep2["seams"][0]["meanAbs"],
        "code6": code6, "rep6Exists": os.path.exists(rep6_path), "rep6Errors": len(rep6["errors"]), "rep6SeamStatus": rep6["seams"][0]["status"],
        "code8": code8, "rep8OverlapPairs": rep8["summary"]["overlapPairs"], "rep8PairMeanAbs": rep8["overlap"][0]["pairs"][0]["meanAbs"],
        "code9Missing": code9_missing, "code9Corrupt": code9_corrupt,
        "cacheLimit": m.PREVIEW_CACHE_LIMIT, "cachePeak": peak[0],
    }))
finally:
    sys.modules.pop("bpy", None)
    shutil.rmtree(d, ignore_errors=True)
`;
  const r = runPy(['-c', code, path.join(ROOT, 'tools/blender-farm/oidn_denoise.py')]);
  if (r.status !== 0 && /No module named ['"]numpy['"]/.test(r.stderr)) { t.skip('这个 Python 没装 numpy'); return; }
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split('\n').at(-1));
  assert.equal(out.picked, 'Denoising Normal', '优先选 Denoising Normal');
  assert.notEqual(out.denoised2[0][0], out.denoised2[1][0], '同名不同目录 EXR 写出不同降噪 EXR 路径');
  assert.notEqual(out.denoised2[0][1], out.denoised2[1][1], '同名不同目录 EXR 写出不同 PNG 预览路径');
  assert.equal(out.seam2MeanAbs, 40, '接缝读回各自独立画面（50 - 10 = 40），未互相覆盖');
  assert.equal(out.code6, 1, '接缝帧降噪失败返回退出码 1');
  assert.equal(out.rep6Exists, true, '降噪失败时仍完整写出 --seam-report');
  assert.equal(out.rep6Errors, 1);
  assert.equal(out.rep6SeamStatus, 'error');
  assert.equal(out.code8, 0, '--skip-denoise 无接缝且 overlap 正常时退出 0');
  assert.equal(out.rep8OverlapPairs, 1, '--skip-denoise 加载并比对 overlap 预览');
  assert.equal(out.rep8PairMeanAbs, 2, 'overlap 预览像素差 102 - 100 = 2');
  assert.equal(out.code9Missing, 3, '--skip-denoise 单节点缺预览文件必须退出 3');
  assert.equal(out.code9Corrupt, 3, '--skip-denoise 单节点损坏预览必须退出 3');
  assert.equal(out.cacheLimit, 16, 'oidn_denoise.py 暴露 PREVIEW_CACHE_LIMIT == 16');
  assert.ok(out.cachePeak <= out.cacheLimit + 1 && out.cachePeak > 0, `LRU 缓存峰值受 PREVIEW_CACHE_LIMIT 约束（插入后立刻驱逐），收到 ${out.cachePeak}`);
});
