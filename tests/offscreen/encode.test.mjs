// 离屏出片 · FFmpeg 编码器（engine/offscreen/encode.mjs）：RGBA 裸帧经管道 → 有限范围 BT.709 yuv420p 的 H.264。只要 FFmpeg，不要 GPU。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  DEFAULT_MODE, H264_PROFILE, MASTER_CQ, NVENC_BUFSIZE, NVENC_MAXRATE, PRO_PIX_FMT,
  CHUNK_HW_ENCODERS, encoderArgs, ffmpegFailureLines, nvencArgs, probeNvencAsync, resolveEncode, resolveEncodeAsync,
  resolveEncoder, startEncoder, verifyMp4Chunk,
} from '../../engine/offscreen/encode.mjs';
import { COLOR, FFMPEG, FFPROBE, TAGS, probe } from '../../engine/render/lib/ffmpeg.mjs';

const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
const posix = process.platform !== 'win32';
const tmp = () => mkdtempSync(join(tmpdir(), 'beiming-offscreen-'));
const solid = (w, h, [r, g, b]) => { const buf = Buffer.alloc(w * h * 4); for (let i = 0; i < w * h; i++) buf.set([r, g, b, 255], i * 4); return buf; };

test('encoderArgs：gop/timescale 缺省不加任何参数（与合入前逐字节同）；显式给才加 -g 与 -video_track_timescale，非法值拒绝', () => {
  const plain = encoderArgs({ width: 64, height: 32, fps: 24, out: '/x/o.mp4' });
  assert.ok(!plain.includes('-g'), '缺省不应有 -g');
  assert.ok(!plain.includes('-video_track_timescale'), '缺省不应有 -video_track_timescale');
  for (const encoder of ['x264', 'nvenc']) {
    const a = encoderArgs({ width: 64, height: 32, fps: 24, out: '/x/o.mp4', encoder, gop: 240, timescale: 12288 });
    assert.equal(a[a.indexOf('-g') + 1], '240', encoder);
    assert.equal(a[a.indexOf('-video_track_timescale') + 1], '12288', encoder);
    assert.equal(a.at(-1), '/x/o.mp4', 'timescale 是混流参数，必须在输出文件之前');
    assert.ok(a.indexOf('-video_track_timescale') < a.length - 1);
  }
  assert.throws(() => encoderArgs({ width: 64, height: 32, fps: 24, out: '/x/o.mp4', gop: 0 }), e => e?.code === 'usage.bad-value');
  assert.throws(() => encoderArgs({ width: 64, height: 32, fps: 24, out: '/x/o.mp4', timescale: 1.5 }), e => e?.code === 'usage.bad-value');
});

test('encoderArgs：RGBA 裸帧输入、页面渲染器同款色彩换算、四项色彩标记、High profile、输出在最后', () => {
  const a = encoderArgs({ width: 64, height: 32, fps: 24, out: '/x/o.mp4' });
  const s = a.join(' ');
  assert.match(s, /-f rawvideo -pix_fmt rgba -s 64x32 -framerate 24 -i -/);
  assert.equal(a[a.indexOf('-vf') + 1], COLOR.png);
  assert.ok(s.includes(TAGS.join(' ')));
  assert.match(s, /-c:v libx264 -preset medium -crf 14/);
  assert.match(s, /-profile:v high/);
  assert.equal(a.at(-1), '/x/o.mp4');
});

test('encoderArgs：--encoder nvenc 换成 h264_nvenc + High + 合规 bufsize；默认仍是 libx264 High', () => {
  const n = encoderArgs({ width: 64, height: 32, fps: 24, out: '/x/o.mp4', encoder: 'nvenc', cq: 20 });
  const s = n.join(' ');
  assert.match(s, /-c:v h264_nvenc -preset p5 -rc vbr -cq 20 -b:v 0 -profile:v high -maxrate 240M -bufsize 240M/);
  assert.ok(!s.includes('libx264'));
  assert.ok(!s.includes('480M'), '旧的 480M bufsize 超了 H.264 High@5.1 MaxCPB');
  assert.equal(n[n.indexOf('-vf') + 1], COLOR.png);
  assert.ok(s.includes(TAGS.join(' ')));
  assert.equal(n.at(-1), '/x/o.mp4');
  assert.match(encoderArgs({ width: 64, height: 32, fps: 24, out: 'o.mp4' }).join(' '), /-c:v libx264/);
});

test('nvencArgs：Fast 档带 -profile:v high 与合规 bufsize；cq 默认 7（远离会出坏流的 6）', () => {
  const a = nvencArgs();
  const s = a.join(' ');
  assert.equal(MASTER_CQ, 7);
  assert.ok(MASTER_CQ > 6, '生产 cq 必须高于作者见过坏流的 cq 6');
  assert.equal(H264_PROFILE, 'high');
  assert.equal(NVENC_MAXRATE, '240M');
  assert.equal(NVENC_BUFSIZE, '240M');
  assert.match(s, /-profile:v high/);
  assert.match(s, /-maxrate 240M/);
  assert.match(s, /-bufsize 240M/);
  assert.ok(!s.includes('480M'));
  assert.match(s, /-cq 7 /);
  const bits = Number.parseFloat(NVENC_BUFSIZE) * 1e6;
  assert.ok(bits <= 300e6, `bufsize ${NVENC_BUFSIZE} 超过 High@5.1 MaxCPB（300000 kbit）`);
  assert.ok(bits <= 240e6, `bufsize ${NVENC_BUFSIZE} 超过表值 MaxCPB 240000 kbit`);
});

test('probeNvencAsync：并发与后续调用复用同一次真实子进程探测，resolveEncodeAsync 保留 Fast 语义', { skip: !posix && '需要 POSIX 可执行脚本' }, async () => {
  const dir = tmp();
  try {
    const count = join(dir, 'count');
    const fake = join(dir, 'ffmpeg-probe');
    writeFileSync(fake, '#!/bin/sh\nprintf x >> "$PROBE_COUNT"\nsleep 0.1\nexit 0\n', { mode: 0o755 });
    process.env.PROBE_COUNT = count;
    const a = probeNvencAsync(fake), b = probeNvencAsync(fake);
    assert.strictEqual(a, b, '并发调用必须复用同一个 in-flight Promise');
    assert.deepEqual(await Promise.all([a, b]), [true, true]);
    assert.equal(readFileSync(count, 'utf8'), 'x', '并发调用起了一个以上子进程');
    assert.equal(await probeNvencAsync(fake), true);
    assert.equal(readFileSync(count, 'utf8'), 'x', '已完成的探测没有命中缓存');
    const picked = await resolveEncodeAsync({ mode: 'fast', width: 1920, height: 1080, probe: () => a });
    assert.deepEqual(picked, { mode: 'fast', encoder: 'nvenc', pixFmt: 'yuv420p', profile: 'high', reason: null });
  } finally {
    delete process.env.PROBE_COUNT;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveEncode：默认 Pro → x264 High + rgba；Fast 无 NVENC 退回 Pro；Fast 参数含 High 与合规 bufsize', () => {
  const yes = () => true, no = () => false, boom = () => { throw new Error('不该探测'); };
  assert.equal(DEFAULT_MODE, 'pro');
  assert.equal(PRO_PIX_FMT, 'rgba');

  const d = resolveEncode({ width: 1920, height: 1080, probe: boom });
  assert.deepEqual(d, { mode: 'pro', encoder: 'x264', pixFmt: 'rgba', profile: 'high', reason: null });

  const autoPro = resolveEncode({ mode: 'pro', encoder: 'auto', width: 1920, height: 1080, probe: yes });
  assert.equal(autoPro.encoder, 'x264');
  assert.equal(autoPro.pixFmt, 'rgba');

  const fastYes = resolveEncode({ mode: 'fast', width: 1920, height: 1080, probe: yes });
  assert.deepEqual(fastYes, { mode: 'fast', encoder: 'nvenc', pixFmt: 'yuv420p', profile: 'high', reason: null });
  const fastArgs = encoderArgs({ width: 1920, height: 1080, fps: 24, out: 'o.mp4', encoder: fastYes.encoder, pixFmt: fastYes.pixFmt });
  assert.match(fastArgs.join(' '), /-profile:v high/);
  assert.match(fastArgs.join(' '), /-bufsize 240M/);
  assert.match(fastArgs.join(' '), /-pix_fmt yuv420p/);

  const noGpu = resolveEncode({ mode: 'fast', width: 1920, height: 1080, probe: no });
  assert.equal(noGpu.mode, 'pro');
  assert.equal(noGpu.encoder, 'x264');
  assert.equal(noGpu.pixFmt, 'rgba', 'Fast 退回 Pro 时未指定的 pixFmt 也回到 rgba');
  assert.match(noGpu.reason, /NVENC/);

  const small = resolveEncode({ mode: 'fast', width: 144, height: 1080, probe: yes });
  assert.equal(small.encoder, 'x264');
  assert.match(small.reason, /145×49/);

  const keepPix = resolveEncode({ mode: 'fast', pixFmt: 'yuv420p', width: 1920, height: 1080, probe: no });
  assert.equal(keepPix.encoder, 'x264');
  assert.equal(keepPix.pixFmt, 'yuv420p', '用户显式指定的 pixFmt 退回时仍保留');

  assert.deepEqual(resolveEncode({ encoder: 'x264', width: 1920, height: 1080, probe: boom }).encoder, 'x264');
  assert.deepEqual(resolveEncode({ encoder: 'nvenc', width: 1920, height: 1080, probe: boom }), {
    mode: 'pro', encoder: 'nvenc', pixFmt: 'yuv420p', profile: 'high', reason: null,
  });
  assert.throws(() => resolveEncode({ encoder: 'av1', probe: boom }), e => e.code === 'usage.bad-value');
  assert.throws(() => resolveEncode({ mode: 'turbo', probe: boom }), e => e.code === 'usage.bad-value');

  const wrapped = resolveEncoder(undefined, { width: 1920, height: 1080, probe: yes });
  assert.equal(wrapped.encoder, 'x264', 'resolveEncoder 默认 mode=pro，auto 不再选 nvenc');
});

test('Fast 对照交付档位：High 档次匹配；Level 5.1 在 web-1080p24 只软告警，master-1080p24 不告警', () => {
  const table = JSON.parse(readFileSync(new URL('../../engine/production/profiles.json', import.meta.url), 'utf8'));
  const web = table.profiles['web-1080p24'].video;
  const master = table.profiles['master-1080p24'].video;
  assert.ok(web.profiles.includes('High'));
  assert.ok(master.profiles.includes('High'));
  assert.equal(web.maxLevel, 4.1);
  assert.equal(master.maxLevel, 5.1);
  const fastLevel = 5.1;
  assert.ok(fastLevel > web.maxLevel, 'Fast NVENC（maxrate 240M）走 High@5.1，对照 web-1080p24 会触发 delivery.codec level 软告警（warn，不阻断）');
  assert.ok(fastLevel <= master.maxLevel, '对照 master-1080p24 不告警');
  assert.ok(web.profiles.some(p => p.toLowerCase() === H264_PROFILE));
});

test('encoderArgs：不认识的编码器直接报用法错误，不悄悄退回 x264', () => {
  assert.throws(() => encoderArgs({ width: 64, height: 32, fps: 24, out: 'o.mp4', encoder: 'av1' }), e => e.code === 'usage.bad-value' && /x264.*nvenc/.test(e.message));
});

// 机器上有没有能用的 NVENC：试编一帧（没有 NVIDIA 驱动时 ffmpeg 里有编码器名也会失败）
const hasNvenc = hasFfmpeg && spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=256x256', '-frames:v', '1', '-c:v', 'h264_nvenc', '-f', 'null', '-'], { stdio: 'ignore' }).status === 0;

async function encodeFrames(options, frames) {
  const sink = startEncoder(options);
  try {
    for (const frame of frames) await sink.write(frame);
    await sink.finish();
  } catch (error) {
    await sink.abort();
    throw error;
  }
}

async function checkUnavailableNvenc(attempt, out) {
  await assert.rejects(attempt, { code: hasFfmpeg ? 'failure.ffmpeg' : 'env.ffmpeg', message: hasFfmpeg ? /h264_nvenc/ : /FFmpeg/ });
  assert.equal(existsSync(out), false);
}

test(hasNvenc ? 'startEncoder：nvenc 编 8 帧纯色 → 8 帧 yuv420p、BT.709 有限范围标记齐全、High profile、Y 与参考换算相差 ≤ 2'
  : 'startEncoder：本机缺 NVENC，显式请求 RGBA 硬编必须失败且清理输出', async () => {
  const dir = tmp();
  try {
    const out = join(dir, 'n.mp4'), W = 256, H = 256, rgb = [232, 223, 204];
    const attempt = encodeFrames({ width: W, height: H, fps: 24, out, encoder: 'nvenc' }, Array(8).fill(solid(W, H, rgb)));
    if (!hasNvenc) return await checkUnavailableNvenc(attempt, out);
    await attempt;
    const p = await probe(out);
    const tag = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream_tags=encoder', '-of', 'default=nw=1:nk=1', out], { encoding: 'utf8' });
    assert.match(tag, /h264_nvenc/, '成片不是 NVENC 编的');
    assert.equal(p.video.frames, 8);
    assert.equal(p.video.pixFmt, 'yuv420p');
    assert.match(String(p.video.profile), /High/i);
    assert.deepEqual(p.video.color, { range: 'tv', space: 'bt709', primaries: 'bt709', transfer: 'bt709' });
    const y = execFileSync('ffmpeg', ['-v', 'error', '-i', out, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-'])[0];
    const ref = Math.round(16 + 219 * (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255);
    assert.ok(Math.abs(y - ref) <= 2, `Y=${y}，参考 ${ref}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// 平滑渐变 + 少量噪声的 yuv420p 帧（JS 生成，确定）：码率高到会撞上 NVENC 按自动 Level 设的码率上限，又不是纯随机噪声
// （纯噪声在 cq 6 这种极端画质下 NVENC 会出解码报错的码流，真实画面不会这样；生产 Fast 用 cq 7）
function gradientYuv(w, h, n) {
  const frame = f => {
    const b = Buffer.alloc(w * h * 1.5);
    let s = (f + 1) * 2654435761 >>> 0;
    const rnd = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return (s >>> 24) / 255 - 0.5; };
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) b[y * w + x] = Math.max(16, Math.min(235, 16 + ((x + y + f * 3) % 220) + 40 * rnd()));
    for (let i = 0; i < (w * h) / 2; i++) b[w * h + i] = Math.max(16, Math.min(240, 128 + 60 * Math.sin(i / 37 + f) + 20 * rnd()));
    return b;
  };
  return Array.from({ length: n }, (_, f) => frame(f));
}

test(hasNvenc ? 'startEncoder：nvenc 的 --cq 真的控制画质——cq 6 的码流明显大于 cq 14（不被自动 Level 的码率上限截住），两者都能无错解码'
  : 'startEncoder：本机缺 NVENC，I420 的 cq 6 和 14 均拒绝且不回退', { timeout: 60000 }, async () => {
  const dir = tmp();
  try {
    const W = 320, H = 180, frames = gradientYuv(W, H, 24), size = {};
    for (const cq of [6, 14]) {
      const out = join(dir, `cq${cq}.mp4`);
      const attempt = encodeFrames({ width: W, height: H, fps: 24, out, encoder: 'nvenc', cq, pixFmt: 'yuv420p' }, frames);
      if (!hasNvenc) {
        await checkUnavailableNvenc(attempt, out);
        continue;
      }
      await attempt;
      const dec = spawnSync('ffmpeg', ['-nostdin', '-v', 'error', '-i', out, '-f', 'null', '-'], { encoding: 'utf8' });
      assert.equal(dec.stderr.trim(), '', `cq ${cq} 的码流解码报错`);
      size[cq] = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=size', '-of', 'csv=p=0', out], { encoding: 'utf8' }).trim() * 1;
    }
    // 截顶时两档输出字节数完全相同（320×180 自动选 Level 1.2）；不截顶时 cq 6 实测约大 16%
    if (hasNvenc) assert.ok(size[6] > size[14] * 1.05, `cq 6 ${size[6]} 字节，cq 14 ${size[14]} 字节：低 cq 没有换来更高码率，说明被码率上限截住了`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const chunk = { width: 160, height: 96, fps: 30, timescale: 90000, pixFmt: 'yuv420p' };

test('mp4_chunk 硬编参数覆盖四路，单帧 NVENC 禁止 GOP=1 和 B 帧', async context => {
  assert.deepEqual(CHUNK_HW_ENCODERS.map(hw => hw.name).sort(), ['amf', 'nvenc', 'vaapi', 'videotoolbox']);
  let samples = 0;
  for (const { name, probe: syncProbe, probeAsync } of CHUNK_HW_ENCODERS) {
    const missing = join(tmpdir(), `missing-ffmpeg-${name}`);
    const pending = probeAsync(missing);
    assert.equal(probeAsync(missing), pending);
    assert.equal(await pending, false);
    assert.equal(syncProbe(missing), false);
    assert.equal(resolveEncode({ encoder: name }).encoder, name);
    for (const shardFrames of [1, 120]) {
      const args = encoderArgs({ ...chunk, encoder: name, shardFrames, out: 'shard.mp4' });
      const value = flag => args[args.indexOf(flag) + 1];
      assert.equal(value('-c:v'), `h264_${name}`);
      assert.equal(value('-pix_fmt'), 'yuv420p');
      assert.equal(value('-g'), shardFrames === 1 ? '2' : '120', name);
      assert.equal(value('-keyint_min'), value('-g'));
      assert.equal(value('-bf'), '0');
      assert.equal(value('-video_track_timescale'), '90000');
      assert.equal(value('-movflags'), '+faststart');
      if (name === 'vaapi') {
        assert.equal(value('-init_hw_device'), 'vaapi=va');
        assert.match(value('-vf'), /format=nv12,hwupload$/);
      }
      if (name === 'videotoolbox') assert.equal(value('-allow_sw'), '0');
      samples++;
    }
  }
  assert.equal(samples, 8);
  context.diagnostic(`硬编参数 ${samples}/8`);
  for (const bad of [{ shardFrames: 0 }, { stitchable: true }, { timescale: 1 }, { pixFmt: 'rgba' }]) {
    assert.throws(() => encoderArgs({ ...chunk, shardFrames: 1, ...bad }), { code: 'usage.bad-value' });
  }
});

function checkChunk(file, expectedFrames) {
  const binary = readFileSync(file);
  assert.ok(binary.indexOf('moov') >= 0 && binary.indexOf('moov') < binary.indexOf('mdat'));
  const { streams: [video], packets } = JSON.parse(execFileSync(FFPROBE(), [
    '-v', 'error', '-count_frames', '-show_streams', '-show_packets', '-of', 'json', file,
  ]));
  assert.equal(video.codec_name, 'h264');
  assert.equal(video.pix_fmt, 'yuv420p');
  assert.equal(video.has_b_frames, 0);
  assert.ok(Math.abs(Number(video.start_time)) <= 0.001);
  assert.deepEqual([video.width, video.height, video.avg_frame_rate, video.time_base], [160, 96, '30/1', '1/90000']);
  assert.equal(Number(video.nb_read_frames), expectedFrames);
  assert.equal(packets.length, expectedFrames);
  assert.ok(packets.every((packet, index) => packet.pts === packet.dts && packet.pts === index * 3000));
  return execFileSync(FFMPEG(), ['-v', 'error', '-xerror', '-i', file, '-f', 'framemd5', '-'], { encoding: 'utf8' })
    .split(/\r?\n/).filter(line => line && !line.startsWith('#')).map(line => line.split(',').at(-1).trim());
}

test('mp4_chunk 单帧和多帧实编，-c:v copy 拼接保留全部帧与时钟，缺 FFmpeg 时拒绝出片', async context => {
  const dir = tmp();
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const inputs = gradientYuv(chunk.width, chunk.height, 6);
  const hashes = [];
  const files = ['one.mp4', 'many.mp4'];
  let attempts = 0;
  for (const [index, frames] of [[0, inputs.slice(0, 1)], [1, inputs.slice(1)]]) {
    const out = join(dir, files[index]);
    const options = { ...chunk, shardFrames: frames.length, out };
    const attempt = encodeFrames(options, frames);
    if (!hasFfmpeg) {
      await assert.rejects(attempt, { code: 'env.ffmpeg' });
      assert.equal(existsSync(out), false);
    } else {
      await attempt;
      await verifyMp4Chunk(out, options);
      await assert.rejects(verifyMp4Chunk(out, { ...options, shardFrames: frames.length + 1 }), /帧数/);
      hashes.push(...checkChunk(out, frames.length));
    }
    attempts++;
  }
  assert.equal(attempts, 2);
  if (!hasFfmpeg) return context.diagnostic(`无 FFmpeg，缺依赖拒单 ${attempts}/2`);
  assert.equal(hashes.length, 6);
  const list = join(dir, 'list.txt'), out = join(dir, 'joined.mp4');
  writeFileSync(list, files.map(file => `file '${file}'\n`).join(''));
  execFileSync(FFMPEG(), ['-v', 'error', '-xerror', '-f', 'concat', '-i', list, '-c:v', 'copy',
    '-video_track_timescale', String(chunk.timescale), '-movflags', '+faststart', out]);
  assert.deepEqual(checkChunk(out, hashes.length), hashes);
  context.diagnostic(`真实分段 ${attempts}/2，零转码拼接逐帧哈希 ${hashes.length}/6`);
});

test('startEncoder：8 帧纯色 → 8 帧 yuv420p、BT.709 有限范围标记齐全、High profile、Y 与参考换算相差 ≤ 1', { skip: !hasFfmpeg && '没有 FFmpeg' }, async () => {
  const dir = tmp();
  try {
    const out = join(dir, 'o.mp4'), W = 64, H = 64, rgb = [232, 223, 204];
    const enc = startEncoder({ width: W, height: H, fps: 24, out });
    for (let i = 0; i < 8; i++) await enc.write(solid(W, H, rgb));
    await enc.finish();
    const p = await probe(out);
    assert.equal(p.video.frames, 8);
    assert.equal(p.video.pixFmt, 'yuv420p');
    assert.match(String(p.video.profile), /High/i);
    assert.deepEqual(p.video.color, { range: 'tv', space: 'bt709', primaries: 'bt709', transfer: 'bt709' });
    const y = execFileSync('ffmpeg', ['-v', 'error', '-i', out, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-'])[0];
    const ref = Math.round(16 + 219 * (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255);
    assert.ok(Math.abs(y - ref) <= 1, `Y=${y}，参考 ${ref}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('startEncoder：FFmpeg 一启动就退出 1 → write / finish 抛错，不挂住，不留输出', { skip: (!posix && '需要 POSIX 可执行脚本'), timeout: 45000 }, async () => {
  const dir = tmp(), prev = process.env.FFMPEG;
  try {
    const fake = join(dir, 'ffmpeg-exit1');
    writeFileSync(fake, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    process.env.FFMPEG = fake;
    const out = join(dir, 'o.mp4');
    const enc = startEncoder({ width: 64, height: 64, fps: 24, out });
    await assert.rejects((async () => { for (let i = 0; i < 400; i++) await enc.write(solid(64, 64, [0, 0, 0])); await enc.finish(); })(), /FFmpeg/);
    assert.equal(existsSync(out), false);
  } finally {
    if (prev === undefined) delete process.env.FFMPEG; else process.env.FFMPEG = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('startEncoder：中止忽略 SIGTERM 的进程，等到实际退出再删除半成品，finish 保留 AbortError', {
  skip: !posix && '需要 POSIX 信号', timeout: 10000,
}, async () => {
  const dir = tmp(), previous = process.env.FFMPEG;
  const out = join(dir, 'output.partial');
  const fake = join(dir, 'ffmpeg-ignore-term');
  const controller = new AbortController();
  let encoder;
  try {
    writeFileSync(fake, `#!/usr/bin/env node
      process.on('SIGTERM', () => {});
      const fs = require('node:fs');
      const out = process.argv.at(-1);
      fs.writeFileSync(out + '.pid', String(process.pid));
      fs.renameSync(out + '.pid', out);
      setTimeout(() => process.exit(1), 5000);
    `, { mode: 0o755 });
    process.env.FFMPEG = fake;
    const options = { width: 64, height: 64, fps: 24, out, signal: controller.signal };
    encoder = startEncoder(options);
    for (let attempt = 0; attempt < 300 && !existsSync(out); attempt++) await delay(10);
    const pid = Number(readFileSync(out, 'utf8'));
    assert.ok(pid > 0);
    assert.equal(process.kill(pid, 0), true);
    const finishing = assert.rejects(encoder.finish(), { name: 'AbortError' });
    controller.abort();
    await encoder.abort();
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    assert.equal(existsSync(out), false);
    await finishing;
    assert.throws(() => startEncoder(options), { name: 'AbortError' });
  } finally {
    await encoder?.abort();
    if (previous === undefined) delete process.env.FFMPEG; else process.env.FFMPEG = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FFmpeg 失败报错：根因行（CUDA_ERROR_OUT_OF_MEMORY）在前、末行（Nothing was written）在后，不只留末行', () => {
  const oom = '[vost#0:0/h264_nvenc @ 0x55d0] CUDA_ERROR_OUT_OF_MEMORY: a CUDA error was encountered during execution';
  const tailLine = 'Nothing was written into output file "out/o.mp4": the output file is empty';
  assert.deepEqual(ffmpegFailureLines(`${oom}\r\n\r\n  ${tailLine}  \n`), [oom, tailLine]);
  assert.deepEqual(ffmpegFailureLines(`${tailLine}\n${oom}\n`), [oom], '根因在末行时不重复');
  assert.deepEqual(ffmpegFailureLines(`  ${tailLine}  `), [tailLine]);
  assert.deepEqual(ffmpegFailureLines(`${tailLine}\n${tailLine}`), [tailLine]);
  assert.deepEqual(ffmpegFailureLines(''), []);
  assert.deepEqual(ffmpegFailureLines(undefined), []);
  assert.ok(ffmpegFailureLines(`${'x'.repeat(2000)} CUDA_ERROR_OUT_OF_MEMORY`).every(line => line.length <= 300 && line.endsWith('…')), '超长行截断');
});

test('startEncoder：FFmpeg 退出 1 且 stderr 多行 → 报错带出 CUDA_ERROR_OUT_OF_MEMORY，不只剩末行；输出不留', { skip: (!posix && '需要 POSIX 可执行脚本'), timeout: 45000 }, async () => {
  const dir = tmp(), prev = process.env.FFMPEG;
  try {
    const fake = join(dir, 'ffmpeg-oom');
    writeFileSync(fake, '#!/bin/sh\ncat >/dev/null\necho "[vost#0:0/h264_nvenc @ 0x1] CUDA_ERROR_OUT_OF_MEMORY: a CUDA error was encountered during execution" >&2\n'
      + 'echo "Nothing was written into output file: the output file is empty" >&2\nexit 1\n', { mode: 0o755 });
    process.env.FFMPEG = fake;
    const out = join(dir, 'o.mp4');
    const enc = startEncoder({ width: 64, height: 64, fps: 24, out });
    await assert.rejects((async () => { for (let i = 0; i < 4; i++) await enc.write(solid(64, 64, [0, 0, 0])); await enc.finish(); })(),
      e => e.code === 'failure.ffmpeg' && /CUDA_ERROR_OUT_OF_MEMORY[^；]*；Nothing was written/.test(e.message));
    assert.equal(existsSync(out), false);
  } finally {
    if (prev === undefined) delete process.env.FFMPEG; else process.env.FFMPEG = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});
