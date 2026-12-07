// 离屏出片 · profile 的出片链分段：渲染 / 读回 / 管道写入加收帧 / 编码各段的拆分算法、不落盘的 FFmpeg 计时参数与真实计时。只要 FFmpeg，不要 GPU。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encoderArgs, timeEncoderPipe } from '../../engine/offscreen/encode.mjs';
import { chainBreakdown } from '../../engine/offscreen/daemon.mjs';

const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;

test('chainBreakdown：渲染与读回取中位数，管道与编码按 N 帧减 1 帧的墙钟差摊到每帧，编码扣掉管道，门槛三项合计与占比', () => {
  const b = chainBreakdown({
    renderMs: [10, 30, 12], readbackMs: [4, 3, 50],
    receive: { all: 26, one: 20 },   // (26 − 20) / 2 = 3 ms/帧
    encode: { all: 60, one: 30 },    // (60 − 30) / 2 = 15 ms/帧，扣掉管道 3 → 编码 12
  });
  assert.deepEqual(b.segments.map(s => [s.label, s.ms]), [['render', 12], ['readback', 4], ['pipe', 3], ['encode', 12]]);
  assert.equal(b.perFrameMs, 31);
  assert.equal(b.thresholdMs, 7);
  assert.equal(b.thresholdShare, 0.226);
  assert.equal(b.segments.reduce((a, s) => a + s.share, 0).toFixed(2), '1.00');
});

test('chainBreakdown：斜率为负（噪声）记 0，不报负数；少于 2 帧拒绝', () => {
  const b = chainBreakdown({ renderMs: [5, 5], readbackMs: [1, 1], receive: { all: 10, one: 12 }, encode: { all: 11, one: 12 } });
  assert.deepEqual(b.segments.map(s => s.ms), [5, 1, 0, 0]);
  assert.throws(() => chainBreakdown({ renderMs: [5], readbackMs: [1], receive: { all: 1, one: 1 }, encode: { all: 1, one: 1 } }), RangeError);
});

test('encoderArgs nullOut：receive 只收帧过滤不编码，encode 照出片参数编码，两者都丢弃输出；缺省仍以成片路径结尾', () => {
  for (const pixFmt of ['rgba', 'yuv420p']) {
    const file = encoderArgs({ width: 64, height: 32, fps: 24, out: '/x/o.mp4', encoder: 'nvenc', pixFmt });
    const recv = encoderArgs({ width: 64, height: 32, fps: 24, encoder: 'nvenc', pixFmt, nullOut: 'receive' });
    const enc = encoderArgs({ width: 64, height: 32, fps: 24, encoder: 'nvenc', pixFmt, nullOut: 'encode' });
    assert.equal(file.at(-1), '/x/o.mp4');
    assert.deepEqual(recv.slice(-3), ['-f', 'null', '-']);
    assert.deepEqual(enc.slice(-3), ['-f', 'null', '-']);
    assert.ok(!recv.includes('-c:v'), 'receive 不应编码');
    assert.deepEqual(recv.slice(0, -3), file.slice(0, file.indexOf('-vf') + 2), 'receive 与出片同一套输入与像素格式滤镜');
    assert.deepEqual(enc.slice(0, -3), file.slice(0, -1), 'encode 与出片同一套编码参数');
  }
  assert.throws(() => encoderArgs({ width: 64, height: 32, fps: 24, nullOut: 'disk' }), e => e?.code === 'usage.bad-value');
});

test('timeEncoderPipe：x264 收帧与编码都返回正的墙钟毫秒，不在工作目录留任何文件', { skip: !hasFfmpeg && '没有 FFmpeg' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'beiming-profile-chain-'));
  const cwd = process.cwd();
  try {
    process.chdir(dir);
    const frames = [0, 1, 2].map(i => Buffer.alloc(64 * 32 * 1.5, 16 + i * 40));
    for (const nullOut of ['receive', 'encode']) {
      const ms = await timeEncoderPipe(frames, { width: 64, height: 32, fps: 24, encoder: 'x264', pixFmt: 'yuv420p', nullOut });
      assert.ok(ms > 0, `${nullOut}: ${ms}`);
    }
    assert.deepEqual(readdirSync(dir), []);
    await assert.rejects(timeEncoderPipe(frames, { width: 64, height: 32, fps: 24, encoder: 'x264', pixFmt: 'yuv420p' }), e => e?.code === 'usage.bad-value');
  } finally {
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  }
});
