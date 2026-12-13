// 离屏出片 · AMD h264_amf 硬件编码器与 farm --daemon / --qp 透传回归测试（无 GPU 亦可全量运行纯契约部分）
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AMF_MASTER_QP,
  AMF_MIN_HEIGHT,
  AMF_MIN_WIDTH,
  ENCODERS,
  ENCODER_CHOICES,
  FAST_PIX_FMT,
  H264_BT709_METADATA_BSF,
  H264_PROFILE,
  HW_ENCODERS,
  PRO_PIX_FMT,
  amfArgs,
  encoderArgs,
  probeAmf,
  probeAmfAsync,
  resolveEncode,
  resolveEncodeAsync,
  startEncoder,
} from '../../engine/offscreen/encode.mjs';
import { parseBatchJobs } from '../../engine/offscreen/batch.mjs';
import { probe } from '../../engine/render/lib/ffmpeg.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CLI = join(ROOT, 'engine/offscreen/cli.mjs');
const FARM = join(ROOT, 'tools/offscreen/farm.mjs');
const BENCH = join(ROOT, 'tools/offscreen/bench.mjs');
const WORK = 'tests/offscreen/fixtures/demo-ink.mjs';
const yes = () => true;
const no = () => false;

const runNode = (script, args) => spawnSync(process.execPath, [script, ...args], {
  cwd: ROOT, encoding: 'utf8', timeout: 60000,
});
const envelope = r => JSON.parse(r.stdout);

test('常量与声明式硬件编码器表：优先级 nvenc > amf，AMF 门槛 128×128、默认 qp=12', () => {
  assert.deepEqual(ENCODERS, ['x264', 'nvenc', 'amf', 'vaapi', 'videotoolbox']);
  assert.deepEqual(ENCODER_CHOICES, ['auto', ...ENCODERS]);
  assert.equal(AMF_MASTER_QP, 12);
  assert.equal(AMF_MIN_WIDTH, 128);
  assert.equal(AMF_MIN_HEIGHT, 128);
  assert.deepEqual(HW_ENCODERS.map(h => h.name), ENCODERS.slice(1));
  const amf = HW_ENCODERS.find(h => h.name === 'amf');
  assert.equal(amf.minWidth, 128);
  assert.equal(amf.minHeight, 128);
  assert.equal(typeof amf.probe, 'function');
  assert.equal(typeof amf.probeAsync, 'function');
});

test('amfArgs 与 encoderArgs：cqp 参数、BT.709 BSF、非法 qp 拒绝、绝不拼 -x264-params', () => {
  assert.deepEqual(amfArgs(), [
    '-c:v', 'h264_amf', '-quality', 'quality', '-rc', 'cqp',
    '-qp_i', '12', '-qp_p', '12', '-profile:v', H264_PROFILE,
  ]);
  assert.deepEqual(amfArgs({ qp: 16 }), [
    '-c:v', 'h264_amf', '-quality', 'quality', '-rc', 'cqp',
    '-qp_i', '16', '-qp_p', '16', '-profile:v', H264_PROFILE,
  ]);
  for (const bad of [-1, 52, 12.5, '12', NaN]) {
    assert.throws(() => amfArgs({ qp: bad }), { code: 'usage.bad-value' });
  }

  const args = encoderArgs({
    width: 1920, height: 1080, fps: 24, out: 'out.mp4',
    encoder: 'amf', qp: 14, pixFmt: 'yuv420p', gop: 240, timescale: 12288,
  });
  assert.ok(args.includes('h264_amf'));
  assert.equal(args[args.indexOf('-qp_i') + 1], '14');
  assert.equal(args[args.indexOf('-qp_p') + 1], '14');
  assert.equal(args[args.indexOf('-bsf:v') + 1], H264_BT709_METADATA_BSF);
  assert.equal(args[args.indexOf('-g') + 1], '240');
  assert.equal(args[args.indexOf('-video_track_timescale') + 1], '12288');
  assert.equal(args.includes('-x264-params'), false);

  assert.throws(
    () => encoderArgs({ width: 1920, height: 1080, fps: 24, out: 'out.mp4', encoder: 'amf', stitchable: true }),
    { code: 'usage.bad-value' },
  );
  assert.throws(
    () => encoderArgs({ width: 1920, height: 1080, fps: 24, out: 'out.mp4', encoder: 'nvenc', stitchable: true }),
    { code: 'usage.bad-value' },
  );
});

test('resolveEncode / resolveEncodeAsync：nvenc > amf > x264 优先级与画幅边界矩阵', async () => {
  // 1) nvenc 与 amf 同时可用：优先 nvenc，且不触发 amf 探测
  let amfCalled = 0;
  const bothSync = resolveEncode({
    mode: 'fast', width: 1920, height: 1080,
    probes: { nvenc: yes, amf: () => { amfCalled++; return true; } },
  });
  assert.equal(bothSync.encoder, 'nvenc');
  assert.equal(bothSync.mode, 'fast');
  assert.equal(bothSync.pixFmt, FAST_PIX_FMT);
  assert.equal(amfCalled, 0);

  const bothAsync = await resolveEncodeAsync({
    mode: 'fast', width: 1920, height: 1080,
    probes: { nvenc: async () => true, amf: async () => { amfCalled++; return true; } },
  });
  assert.equal(bothAsync.encoder, 'nvenc');
  assert.equal(amfCalled, 0);

  // 2) nvenc 不可用、amf 可用：命中 amf + yuv420p
  const amfSync = resolveEncode({ mode: 'fast', width: 1920, height: 1080, probes: { nvenc: no, amf: yes } });
  assert.deepEqual(amfSync, { mode: 'fast', encoder: 'amf', pixFmt: FAST_PIX_FMT, profile: H264_PROFILE, reason: null });
  const amfAsync = await resolveEncodeAsync({
    mode: 'fast', width: 1920, height: 1080,
    probes: { nvenc: async () => false, amf: async () => true },
  });
  assert.deepEqual(amfAsync, amfSync);

  // 3) 均不可用：回退 Pro/x264/rgba
  const noneSync = resolveEncode({ mode: 'fast', width: 1920, height: 1080, probes: { nvenc: no, amf: no } });
  assert.equal(noneSync.mode, 'pro');
  assert.equal(noneSync.encoder, 'x264');
  assert.equal(noneSync.pixFmt, PRO_PIX_FMT);
  assert.match(noneSync.reason, /NVENC.*AMF/);

  // 4) 144×1080：小于 NVENC 145×49 但满足 AMF 128×128 → 跳过 NVENC 探测直接命中 AMF
  let nvencCalled = 0;
  const amfWinsSmallW = resolveEncode({
    mode: 'fast', width: 144, height: 1080,
    probes: { nvenc: () => { nvencCalled++; return true; }, amf: yes },
  });
  assert.equal(amfWinsSmallW.encoder, 'amf');
  assert.equal(nvencCalled, 0);

  // 5) 128×128：刚好满足 AMF 门槛
  const amfMin = resolveEncode({ mode: 'fast', width: 128, height: 128, probes: { nvenc: no, amf: yes } });
  assert.equal(amfMin.encoder, 'amf');

  // 6) 126×128、128×126、160×120：低于 AMF 128×128（且 160×120 虽满足 NVENC 门槛但若 NVENC 不可用则回退 Pro）
  for (const [w, h] of [[126, 128], [128, 126], [160, 120]]) {
    let amfHits = 0;
    const r = resolveEncode({
      mode: 'fast', width: w, height: h,
      probes: { nvenc: no, amf: () => { amfHits++; return true; } },
    });
    assert.equal(r.mode, 'pro', `${w}×${h} 应回退 pro`);
    assert.equal(r.encoder, 'x264', `${w}×${h} 应回退 x264`);
    assert.equal(amfHits, 0, `${w}×${h} 不应调用 AMF 探测`);
    assert.match(r.reason, /128×128/);
  }

  // 7) 显式 --encoder amf：不触发探测、不回退
  let anyProbe = 0;
  const explicit = resolveEncode({
    mode: 'pro', encoder: 'amf', width: 120, height: 120,
    probes: { nvenc: () => { anyProbe++; return false; }, amf: () => { anyProbe++; return false; } },
  });
  assert.deepEqual(explicit, { mode: 'pro', encoder: 'amf', pixFmt: FAST_PIX_FMT, profile: H264_PROFILE, reason: null });
  assert.equal(anyProbe, 0);

  // 8) 向后兼容旧单探测注入：只传 probe: no 时不触发真实 AMF 探测，直接回退 Pro
  const legacy = resolveEncode({ mode: 'fast', width: 1920, height: 1080, probe: no });
  assert.equal(legacy.mode, 'pro');
  assert.equal(legacy.encoder, 'x264');
  assert.match(legacy.reason, /NVENC/);
});

test('probeAmf / probeAmfAsync：不存在的可执行文件返回 false 并复用 Promise', async () => {
  const missingBin = join(tmpdir(), `beiming-no-such-ffmpeg-${process.pid}`);
  assert.equal(probeAmf(missingBin), false);
  const missingBinAsync = `${missingBin}-async`;
  const p1 = probeAmfAsync(missingBinAsync);
  const p2 = probeAmfAsync(missingBinAsync);
  assert.equal(p1, p2);
  assert.equal(await p1, false);
  assert.equal(await probeAmfAsync(missingBinAsync), false);
});

test('parseBatchJobs：支持 encoder=amf 与 qp 默认/覆盖/范围校验', () => {
  const dir = mkdtempSync(join(tmpdir(), 'beiming-amf-batch-'));
  try {
    const jobs = parseBatchJobs([
      { id: 'a', work: WORK, out: join(dir, 'a.mp4'), frames: '0:4', encoder: 'amf' },
      { id: 'b', work: WORK, out: join(dir, 'b.mp4'), frames: '0:4', encoder: 'amf', qp: 16 },
    ], { cwd: ROOT });
    assert.equal(jobs[0].encoder, 'amf');
    assert.equal(jobs[0].qp, AMF_MASTER_QP);
    assert.equal(jobs[1].qp, 16);

    assert.throws(
      () => parseBatchJobs([{ id: 'bad', work: WORK, out: join(dir, 'c.mp4'), frames: '0:4', encoder: 'amf', qp: 52 }], { cwd: ROOT }),
      { code: 'usage.bad-value' },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cli.mjs / farm.mjs / bench.mjs 参数校验与帮助输出', () => {
  const dir = mkdtempSync(join(tmpdir(), 'beiming-amf-cli-'));
  const out = join(dir, 'o.mp4');
  try {
    // cli.mjs --qp 越界
    for (const badQp of ['-1', '52']) {
      const r = runNode(CLI, ['render', WORK, '--out', out, '--frames', '0:2', '--encoder', 'amf', '--qp', badQp, '--json']);
      assert.equal(r.status, 2, r.stderr);
      assert.equal(envelope(r).error.code, 'usage.bad-value');
    }

    // farm.mjs 互斥与越界校验
    for (const [args, code] of [
      [['render', WORK, '--out', out, '--frames', '0:4', '--stitchable', '--encoder', 'amf'], 'usage.bad-value'],
      [['render', WORK, '--out', out, '--frames', '0:4', '--stitchable', '--daemon', 'auto'], 'usage.bad-value'],
      [['render', WORK, '--out', out, '--frames', '0:4', '--stitchable', '--socket', join(dir, 'd.sock')], 'usage.bad-value'],
      [['render', WORK, '--out', out, '--frames', '0:4', '--socket', join(dir, 'd.sock')], 'usage.socket-without-daemon'],
      [['render', WORK, '--out', out, '--frames', '0:4', '--qp', '52'], 'usage.bad-value'],
    ]) {
      const r = runNode(FARM, [...args, '--json']);
      assert.equal(r.status, 2, `${args.join(' ')}\n${r.stderr}`);
      assert.equal(envelope(r).error.code, code, args.join(' '));
    }

    // --help 包含新选项
    const farmHelp = runNode(FARM, ['--help']);
    assert.equal(farmHelp.status, 0, farmHelp.stderr);
    assert.match(farmHelp.stdout, /--qp/);
    assert.match(farmHelp.stdout, /--daemon/);
    assert.match(farmHelp.stdout, /--socket/);
    assert.match(farmHelp.stdout, /amf/);

    const benchHelp = runNode(BENCH, ['--help']);
    assert.equal(benchHelp.status, 0, benchHelp.stderr);
    assert.match(benchHelp.stdout, /amf/);
    assert.match(benchHelp.stdout, /--qp/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('真机 h264_amf 编码 2 帧：帧数精确且写入限范围 BT.709 VUI', { skip: !probeAmf() && '本机 FFmpeg 无可用 h264_amf 硬件编码器' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'beiming-amf-real-'));
  try {
    const out = join(dir, 'amf.mp4');
    const w = 128, h = 128;
    const frame = new Uint8Array(w * h * 3 / 2);
    frame.fill(128);
    const enc = startEncoder({ width: w, height: h, fps: 24, out, encoder: 'amf', qp: AMF_MASTER_QP, pixFmt: 'yuv420p' });
    await enc.write(frame);
    await enc.write(frame);
    await enc.finish();
    const info = await probe(out);
    assert.equal(info.video.frames, 2);
    assert.deepEqual(info.video.color, { range: 'tv', space: 'bt709', primaries: 'bt709', transfer: 'bt709' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
