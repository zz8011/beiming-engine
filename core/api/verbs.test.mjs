// AI 生成内容标识：无。
// core/api 5 动词的真实 SQLite + LocalExecutor 集成与算法验收。
// SPDX-License-Identifier: MIT
export const BEIMING_TEST_SERIAL = '包含 compile/preview/inspect/diff 墙钟 SLO 上界，避免并发调度噪声';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { compile, preview, render, inspect, diff, applyJsonPatchFix, mapCanonicalErrorCode, mapLegacyErrorCode } from './verbs.mjs';
import { createRenderBackendRegistry } from '../kernel/spi.mjs';
import { createSqliteJobStore } from '../jobs/index.mjs';

const spec = (extra = {}) => ({ irVersion: '1.0', id: 'api-demo', seed: 7,
  output: { size: [32, 32], fps: '24/1', frames: 8 },
  shots: [{ id: 'intro', in: 0, out: 8, backend: 'page', module: 'memory.mjs', colorRef: 'srgb', extensions: { 'test.suite': { passed: true } } }],
  events: [{ id: 'beat', at: 2, audio: { sfx: 'tick' }, data: { errorMs: 0.5 } }], ...extra });
async function tmp(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bm-api-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}
function memoryBackend(id = 'memory', onFrame = () => {}) {
  const seen = { plans: [], frames: [] };
  const backend = { id, deviceClass: 'cpu', async open(plan) {
    seen.plans.push(plan);
    return { async renderFrame(frame) {
      seen.frames.push(frame); await onFrame(frame);
      const pixels = new Uint8Array(plan.output.size[0] * plan.output.size[1] * 4);
      for (let i = 0; i < pixels.length; i += 4) { pixels[i] = 32 + frame; pixels[i + 1] = 80; pixels[i + 2] = 120; pixels[i + 3] = 255; }
      return { frame, width: plan.output.size[0], height: plan.output.size[1], colorSpace: 'srgb', format: 'rgba8', pixels };
    }, async close() {} };
  } };
  return { backend, seen };
}

test('compile 纯内存哈希锁 < 5ms，未知字段给出可机械应用补丁', () => {
  const result = compile(spec());
  assert.equal(result.ok, true); assert.match(result.lockHash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(result.compileMs < 5, true, `compileMs=${result.compileMs}`);
  assert.equal(result.plan.events[0].sampleIndex, 4000n);
  const bad = spec(); bad.output.framerate = 24; Reflect.deleteProperty(bad.output, 'fps');
  assert.throws(() => compile(bad), error => {
    assert.equal(error.code, 'UNKNOWN_FIELD');
    const fixed = applyJsonPatchFix(bad, error.fix);
    assert.equal(compile(fixed).ok, true); return true;
  });
});

test('preview 4 帧 <= 1s：真实 RGBA、哈希、包围盒、文字框、曝光', async () => {
  const result = await preview(spec(), { frames: 4, scale: 0.5 });
  assert.deepEqual(result.frames.map(frame => frame.frame), [0, 2, 5, 7]);
  assert.equal(result.previewMs <= 1000, true, `previewMs=${result.previewMs}`);
  for (const frame of result.frames) {
    assert.equal(frame.width, 16); assert.equal(frame.height, 16); assert.equal(frame.format, 'rgba8');
    assert.equal(frame.pixels.length, 1024); assert.match(frame.sha256, /^[0-9a-f]{64}$/);
    assert.equal(frame.meta.bbox2d.length, 4); assert.equal(frame.meta.textBoxes.length, 1);
    assert.equal(frame.meta.exposure.isBlack, false); assert.ok(frame.meta.exposure.meanLuma > 0);
  }
});

test('render 零中间帧落盘 + 动态后端 + extensions + SqliteJobStore/LocalExecutor + 音频母带 + 自动 inspect', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bm-api-store-')), store = await createSqliteJobStore(':memory:');
  const close = async () => { await store.close(); await fs.rm(dir, { recursive: true, force: true }); };
  t.after(close);
  const { backend, seen } = memoryBackend(), backendRegistry = createRenderBackendRegistry({ builtins: false, backends: [backend] });
  const input = spec({ shots: [{ ...spec().shots[0], backend: 'memory' }] });
  const n = 4800, left = new Float32Array(n), right = new Float32Array(n);
  for (let i = 0; i < n; i++) left[i] = right[i] = Math.sin(i / 20) * 0.1;
  const chunks = [];
  const result = await render(input, { backendRegistry, jobStore: store, runDir: dir, out: path.join(dir, 'stream.rgba'),
    audio: { left, right, sampleRate: 48000 }, muxFn: packet => { chunks.push(packet.frame); return Buffer.from(packet.pixels); } });
  assert.equal(result.frames.length, 8); assert.deepEqual(chunks, [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(seen.plans[0].extensions['test.suite'].passed, true);
  assert.equal(result.inspection.ok, true); assert.equal(result.inspection.video.blackFrames.length, 0);
  assert.equal(result.audio.left.length, n); assert.ok(Number.isFinite(result.audio.truePeak));
  assert.equal((await fs.stat(result.out)).size, 8 * 32 * 32 * 4);
  const shards = await store.listShards(result.job.jobId);
  assert.equal(shards.length, 1); assert.equal(shards[0].state, 'succeeded');
  await store.close();
  assert.equal(await fs.readdir(dir).then(list => list.includes('jobs.sqlite')), false, '内存 JobStore 不产生数据库文件');
});

test('inspect <500ms 且 diff <1s：相同帧 Infinity/1，变化区间、参数差与音频差精确', async () => {
  const a = await preview(spec(), { frames: 4, scale: 0.5 });
  const report = await inspect(a);
  assert.equal(report.inspectMs < 500, true); assert.equal(report.specs.frames, 8);
  assert.equal(report.beats.maxErrorMs, 0.5); assert.equal(report.video.frameHashes.length, 4);
  const b = structuredClone(a, { transfer: [] });
  b.plan = { ...a.plan, seed: 8 };
  b.frames[2].pixels[0] ^= 0xff; b.frames[3].pixels[0] ^= 0xff;
  b.frames[2].sha256 = 'changed-2'; b.frames[3].sha256 = 'changed-3';
  a.audio = { left: Float32Array.from([0, 0.25]), right: Float32Array.from([0, -0.25]), sampleRate: 48000 };
  b.audio = { left: Float32Array.from([0, 0.5]), right: Float32Array.from([0, -0.25]), sampleRate: 48000 };
  const compared = diff(a, b);
  assert.equal(compared.diffMs < 1000, true);
  assert.equal(compared.frames[0].psnr, Infinity); assert.equal(compared.frames[0].ssim, 1); assert.equal(compared.frames[0].identical, true);
  assert.equal(compared.frames[2].identical, false); assert.deepEqual(compared.changedRanges, [{ start: 5, end: 5 }, { start: 7, end: 7 }]);
  assert.ok(compared.paramDiff.some(change => change.path === '/seed'));
  assert.equal(compared.maxAudioDelta, 0.25);
});

test('inspect 磁盘 WAV PCM 与 MP4 faststart', async t => {
  const dir = await tmp(t), wav = path.join(dir, 'tone.wav'), mp4 = path.join(dir, 'fast.mp4');
  const pcm = Buffer.alloc(4800 * 4); for (let i = 0; i < 4800; i++) { pcm.writeInt16LE(Math.round(Math.sin(i / 20) * 3000), i * 4); pcm.writeInt16LE(Math.round(Math.sin(i / 20) * 3000), i * 4 + 2); }
  const header = Buffer.alloc(44); header.write('RIFF', 0); header.writeUInt32LE(36 + pcm.length, 4); header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(2, 22); header.writeUInt32LE(48000, 24);
  header.writeUInt32LE(192000, 28); header.writeUInt16LE(4, 32); header.writeUInt16LE(16, 34); header.write('data', 36); header.writeUInt32LE(pcm.length, 40);
  await fs.writeFile(wav, Buffer.concat([header, pcm]));
  const box = (type, size = 16) => { const b = Buffer.alloc(size); b.writeUInt32BE(size, 0); b.write(type, 4); return b; };
  await fs.writeFile(mp4, Buffer.concat([box('ftyp'), box('moov'), box('mdat')]));
  const audio = await inspect(wav); assert.equal(audio.audio.sampleRate, 48000); assert.equal(audio.audio.channels, 2);
  const video = await inspect(mp4); assert.equal(video.specs.faststart, true); assert.deepEqual(video.specs.boxes, ['ftyp', 'moov', 'mdat']);
});

test('P0 后端崩溃自动写可执行 repro.sh，子进程实跑 exit 0', async t => {
  const dir = await tmp(t), { backend } = memoryBackend('crash', frame => { if (frame === 1) throw new Error('fixture P0 crash'); });
  const backendRegistry = createRenderBackendRegistry({ builtins: false, backends: [backend] });
  const input = spec({ shots: [{ ...spec().shots[0], backend: 'crash' }] });
  let failure;
  try { await render(input, { backendRegistry, runDir: dir, runId: 'run_p0' }); } catch (error) { failure = error; }
  assert.ok(failure); assert.equal(failure.code, 'INTERNAL_BUG');
  const reproDir = path.join(dir, 'runs', 'run_p0', 'repro');
  assert.equal(failure.reproDir, reproDir, failure.reproError?.message);
  const script = path.join(reproDir, 'repro.sh');
  const text = await fs.readFile(script, 'utf8');
  const repoRoot = path.resolve(import.meta.dirname, '../..');
  assert.ok(!text.includes(repoRoot) && !text.includes(dir));
  // 仓外产物回退到自身根目录，仓内产物可以逐级回到仓根。
  const replayRoot = dir.startsWith(repoRoot + path.sep) ? repoRoot : dir;
  const expectedUp = path.relative(reproDir, replayRoot).split(path.sep).join('/');
  assert.ok(text.split('\n').includes(`cd -- "$(dirname -- "$0")/"'${expectedUp}'`));
  const execLine = text.trimEnd().split('\n').at(-1);
  assert.equal(execLine, "exec 'node' 'core/jobs/local-executor.mjs' '--run-id' 'run_p0'");
  let replay;
  if (process.platform === 'win32') {
    // Windows CI 没有 sh，直接在仓根执行脚本记录的参数。
    const [command, ...args] = [...execLine.matchAll(/'([^']*)'/g)].map(match => match[1]);
    assert.equal(command, 'node');
    replay = spawnSync(process.execPath, args, { cwd: repoRoot, encoding: 'utf8' });
  } else {
    assert.ok((await fs.stat(script)).mode & 0o100);
    // 仓外回退从产物根重放，在夹具里提供它依赖的 core/ 入口。
    if (replayRoot === dir) await fs.symlink(path.join(repoRoot, 'core'), path.join(dir, 'core'));
    replay = spawnSync('sh', [script], { encoding: 'utf8' });
  }
  assert.equal(replay.status, 0, replay.stderr || String(replay.error));
  assert.deepEqual(JSON.parse(replay.stdout), { runId: 'run_p0', repro: null });
});

test('Canonical/Legacy 双向映射与 RFC 6902 原型污染拒绝', () => {
  for (const code of ['UNKNOWN_FIELD', 'AUTH_MISSING', 'AUTH_INVALID_TOKEN', 'AUTH_SCOPE_DENIED', 'ENV_BACKEND_MISSING', 'VERIFY_DIGEST_MISMATCH', 'CONFLICT_REV', 'CONFLICT_LEASE_STALE', 'TIMEOUT_LEASE_EXPIRED', 'INTERNAL_BUG']) {
    const mapped = mapCanonicalErrorCode(code); assert.equal(mapCanonicalErrorCode(mapLegacyErrorCode(mapped.legacyCode).code).legacyCode, mapped.legacyCode);
  }
  assert.equal(mapCanonicalErrorCode('INVALID_SIZE').exitCode, 2); assert.equal(mapCanonicalErrorCode('TIMEOUT_X').exitCode, 124);
  const source = { output: { fps: 24 }, list: [1, 2] };
  const changed = applyJsonPatchFix(source, [{ op: 'replace', path: '/output/fps', value: '24/1' }, { op: 'add', path: '/list/-', value: 3 }, { op: 'remove', path: '/list/0' }]);
  assert.deepEqual(changed, { output: { fps: '24/1' }, list: [2, 3] }); assert.deepEqual(source.list, [1, 2]);
  for (const key of ['__proto__', 'constructor', 'prototype']) assert.throws(() => applyJsonPatchFix({}, [{ op: 'add', path: `/${key}/x`, value: 1 }]));
  assert.equal({}.x, undefined);
});
