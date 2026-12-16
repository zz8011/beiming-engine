// 离屏出片 · FFmpeg 编码器（engine/offscreen/encode.mjs）：RGBA 裸帧经管道 → 有限范围 BT.709 yuv420p 的 H.264。只要 FFmpeg，不要 GPU。
import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess, { execFileSync, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs, { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import {
  DEFAULT_MODE, H264_BT709_METADATA_BSF, H264_PROFILE, MASTER_CQ, NVENC_BUFSIZE, NVENC_MAXRATE, PRO_PIX_FMT,
  VAAPI_MASTER_QP, VIDEOTOOLBOX_MASTER_Q, encoderArgs, ffmpegFailureLines, nvencArgs, probeNvencAsync,
  probeVaapi, probeVaapiAsync, probeVideotoolbox, probeVideotoolboxAsync, resolvePinnedVaapiDevice, vaapiDevices,
  CHUNK_HW_ENCODERS, resolveEncode, resolveEncodeAsync, resolveEncoder, startEncoder, verifyMp4Chunk,
} from '../../engine/offscreen/encode.mjs';
import { COLOR, FFMPEG, FFPROBE, TAGS, frameMd5, probe, streamSignature } from '../../engine/render/lib/ffmpeg.mjs';

const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
const posix = process.platform !== 'win32';
const tmp = () => mkdtempSync(join(tmpdir(), 'beiming-offscreen-'));
const solid = (w, h, [r, g, b]) => { const buf = Buffer.alloc(w * h * 4); for (let i = 0; i < w * h; i++) buf.set([r, g, b, 255], i * 4); return buf; };
const argValue = (args, key) => args.includes(key) ? args[args.indexOf(key) + 1] : undefined;

test('Fast 自动探测遵守平台顺序，命中即停，缺卡或过小退回 Pro，显式选择直接生效', async () => {
  for (const resolve of [resolveEncode, resolveEncodeAsync]) {
    for (const [platform, order] of [
      ['linux', ['nvenc', 'amf', 'vaapi']], ['win32', ['nvenc', 'amf']], ['darwin', ['videotoolbox']], ['other', []],
    ]) {
      for (const winner of [...order, 'x264']) {
        const calls = [];
        const probes = Object.fromEntries(['nvenc', 'amf', 'vaapi', 'videotoolbox'].map(name => [name, () => {
          calls.push(name);
          return winner === name;
        }]));
        const picked = await resolve({ platform, probes, mode: 'fast', encoder: 'auto', width: 1920, height: 1080 });
        const fallback = winner === 'x264';
        assert.deepEqual(calls, fallback ? order : order.slice(0, order.indexOf(winner) + 1));
        assert.equal(picked.encoder, winner);
        assert.equal(picked.mode, fallback ? 'pro' : 'fast');
        assert.equal(picked.pixFmt, fallback ? 'rgba' : 'yuv420p');
        if (fallback) {
          assert.match(picked.reason, /退回 Pro/);
          for (const name of order) assert.ok(picked.reason.toLowerCase().includes(name));
        } else assert.equal(picked.reason, null);
      }
    }
    for (const [platform, encoder] of [['linux', 'vaapi'], ['darwin', 'videotoolbox']]) {
      const options = { mode: 'fast', platform, width: 128, height: 128, probes: { [encoder]: () => true } };
      assert.equal((await resolve(options)).encoder, encoder);
      const probes = { [encoder]: () => assert.fail('不应探测') };
      for (const size of [{ width: 126 }, { height: 126 }]) {
        const small = await resolve({ ...options, ...size, probes, pixFmt: 'yuv420p' });
        assert.equal(small.encoder, 'x264');
        assert.equal(small.pixFmt, 'yuv420p');
        assert.match(small.reason, new RegExp(`${encoder} 最小尺寸 128×128`, 'i'));
      }
      assert.deepEqual(await resolve({ ...options, probes, encoder, width: 64, pixFmt: 'rgba' }),
        { mode: 'fast', encoder, pixFmt: 'rgba', profile: 'high', reason: null });
      assert.equal((await resolve({ ...options, probes, mode: 'pro' })).encoder, 'x264');
    }
  }
});

test('VAAPI / VideoToolbox 输入色彩、硬件质量档、封闭 GOP 与 MP4 时间基', () => {
  assert.equal(VAAPI_MASTER_QP, 12);
  assert.equal(VIDEOTOOLBOX_MASTER_Q, 75);
  for (const encoder of ['vaapi', 'videotoolbox']) {
    const opts = { encoder, vaapiDevice: 'picked-node', width: 1920, height: 1080, fps: 24, out: 'part.mp4' };
    for (const pixFmt of ['rgba', 'yuv420p']) {
      const args = encoderArgs({ ...opts, pixFmt, stitchable: true, gop: 48, timescale: 90000, level: '5.1' });
      assert.equal(argValue(args, '-pix_fmt'), pixFmt);
      assert.equal(argValue(args, '-c:v'), `h264_${encoder}`);
      assert.equal(argValue(args, '-bsf:v'), H264_BT709_METADATA_BSF);
      assert.deepEqual(args.slice(-TAGS.length - 3, -3), TAGS);
      assert.equal(args.at(-1), opts.out);
      assert.deepEqual(['-profile:v', '-level:v', '-g', '-bf', '-video_track_timescale'].map(key => argValue(args, key)),
        ['high', '5.1', '48', '0', '90000']);
      assert.ok(!args.includes('-x264-params'));
      const filter = pixFmt === 'rgba' ? COLOR.png : COLOR.yuv420;
      if (encoder === 'vaapi') {
        assert.equal(argValue(args, '-vaapi_device'), opts.vaapiDevice);
        assert.ok(args.indexOf('-vaapi_device') < args.indexOf('-i'));
        assert.equal(argValue(args, '-vf'), `${filter},format=nv12,hwupload`);
        assert.equal(argValue(args, '-rc_mode'), 'CQP');
        assert.equal(argValue(args, '-qp'), '12');
        assert.equal(argValue(args, '-idr_interval'), '0');
      } else {
        assert.ok(!args.includes('-vaapi_device'));
        assert.equal(argValue(args, '-vf'), filter);
        assert.equal(argValue(args, '-q:v'), '75');
        assert.equal(argValue(args, '-allow_sw'), '0');
      }
    }
    const locked = encoderArgs({ ...opts, stitchable: true });
    assert.deepEqual(['-level:v', '-g', '-video_track_timescale'].map(key => argValue(locked, key)), ['4.1', '240', '12288']);
    const plain = encoderArgs(opts);
    assert.ok(!plain.includes('-bf') && !plain.includes('-video_track_timescale'));
    assert.equal(argValue(encoderArgs({ ...opts, gop: 60 }), '-g'), '60');
    assert.throws(() => encoderArgs({ ...opts, stitchable: true, fps: 60, level: '4.1' }), { code: 'usage.bad-value' });
    if (encoder === 'vaapi') {
      for (const level of ['5.0', '6.0']) {
        assert.equal(argValue(encoderArgs({ ...opts, stitchable: true, level }), '-level:v'), level.replace('.', ''));
      }
    } else {
      assert.throws(() => encoderArgs({ ...opts, stitchable: true, level: '6.0' }), { code: 'usage.bad-value' });
    }
  }
});

test('VAAPI 只在 encode 和落盘时上传，receive 保留软件像素滤镜', () => {
  for (const pixFmt of ['rgba', 'yuv420p']) {
    const opts = { encoder: 'vaapi', vaapiDevice: 'picked-node', width: 320, height: 180, fps: 24, pixFmt };
    const receive = encoderArgs({ ...opts, nullOut: 'receive' });
    const encode = encoderArgs({ ...opts, nullOut: 'encode' });
    const file = encoderArgs({ ...opts, out: 'out.mp4' });
    const filter = pixFmt === 'rgba' ? COLOR.png : COLOR.yuv420;
    assert.equal(argValue(receive, '-vf'), filter);
    assert.ok(!receive.includes('-vaapi_device') && !receive.includes('-c:v'));
    assert.deepEqual(receive.slice(-3), ['-f', 'null', '-']);
    assert.equal(argValue(encode, '-vf'), `${filter},format=nv12,hwupload`);
    assert.equal(argValue(encode, '-vaapi_device'), opts.vaapiDevice);
    assert.equal(argValue(encode, '-c:v'), 'h264_vaapi');
    assert.deepEqual(encode, [...file.slice(0, -1), '-f', 'null', '-']);
  }
});

test('stitchable 拒绝不能精确表示每帧的 timescale，保留兼容的默认时间基', () => {
  for (const encoder of ['vaapi', 'videotoolbox', 'x264']) {
    const opts = { encoder, vaapiDevice: 'picked-node', width: 320, height: 180, fps: 24, stitchable: true, out: 'part.mp4' };
    for (const timescale of [1, 25, 12289, 0, -24, 24.5, '24', NaN, Infinity, 0x80000010]) {
      assert.throws(() => encoderArgs({ ...opts, timescale }), { code: 'usage.bad-value' }, `${encoder} timescale=${timescale}`);
    }
    for (const timescale of [24, 12288, 90000]) {
      assert.equal(argValue(encoderArgs({ ...opts, timescale }), '-video_track_timescale'), String(timescale));
    }
    assert.equal(argValue(encoderArgs(opts), '-video_track_timescale'), '12288');
    assert.equal(argValue(encoderArgs({ ...opts, fps: 30 }), '-video_track_timescale'), '30000');
  }
});

test('VAAPI 同步探针按编号试编，首个成功节点供异步与出片复用', { skip: process.platform !== 'linux' }, async context => {
  const dir = tmp();
  const previous = process.env.FFMPEG;
  context.after(() => {
    if (previous === undefined) delete process.env.FFMPEG; else process.env.FFMPEG = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  const fake = join(dir, 'ffmpeg');
  process.env.FFMPEG = fake;
  const readDirectory = fs.readdirSync;
  let nodes = ['card1', 'renderD899', 'renderD251', 'renderD99', 'renderD101.old', 'renderD'];
  context.mock.method(fs, 'readdirSync', (path, ...options) => {
    if (path !== '/dev/dri') return readDirectory(path, ...options);
    if (!nodes) throw new Error('ENOENT');
    return nodes;
  });
  writeFileSync(fake, '#!/bin/sh\nprintf "%s\\n" "$*" >> "$0.calls"\ncase "$*" in *"/renderD251 "*) exit 0;; *) exit 1;; esac\n', { mode: 0o755 });
  assert.equal(probeVaapi(), true);
  assert.equal(await probeVaapiAsync(), true);
  const args = encoderArgs({ encoder: 'vaapi', width: 256, height: 256, fps: 24, out: 'out.mp4' });
  assert.equal(argValue(args, '-vaapi_device'), '/dev/dri/renderD251');
  const calls = readFileSync(`${fake}.calls`, 'utf8').trim().split('\n');
  assert.deepEqual(calls.map(line => argValue(line.split(' '), '-vaapi_device')), ['/dev/dri/renderD99', '/dev/dri/renderD251']);
  for (const line of calls) {
    assert.match(line, /^-nostdin -v error -abort_on empty_output -vaapi_device /);
    assert.match(line, /-f lavfi -i color=s=256x256 -frames:v 1 -vf format=nv12,hwupload -c:v h264_vaapi -rc_mode CQP -qp 12 -profile:v high -f null -$/);
  }
  const failing = join(dir, 'ffmpeg-failing');
  writeFileSync(failing, '#!/bin/sh\nprintf x >> "$0.calls"\nkill -TERM $$\n', { mode: 0o755 });
  assert.equal(probeVaapi(failing), false);
  assert.equal(await probeVaapiAsync(failing), false);
  assert.equal(readFileSync(`${failing}.calls`, 'utf8'), 'xxx');
  nodes = null;
  assert.equal(await probeVaapiAsync(join(dir, 'no-dri')), false);
});

test('显式 VAAPI 并发探测四个慢节点，按编号选卡并复用，限制同步兜底总时长', { skip: process.platform !== 'linux' }, async context => {
  const previous = process.env.FFMPEG;
  process.env.FFMPEG = 'ffmpeg-four-nodes';
  context.after(() => {
    if (previous === undefined) delete process.env.FFMPEG; else process.env.FFMPEG = previous;
    context.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const nodes = ['renderD131', 'renderD128', 'renderD130', 'renderD129'];
  const readDirectory = fs.readdirSync;
  context.mock.method(fs, 'readdirSync', (path, ...options) => path === '/dev/dri' ? nodes : readDirectory(path, ...options));
  const pending = new Map();
  context.mock.method(childProcess, 'spawn', (bin, args) => {
    const child = new EventEmitter();
    pending.set(argValue(args, '-vaapi_device'), child);
    return child;
  });
  let elapsed = 0;
  const timeouts = [];
  context.mock.method(process.hrtime, 'bigint', () => BigInt(elapsed) * 1_000_000n);
  context.mock.method(childProcess, 'spawnSync', (bin, args, { timeout }) => {
    timeouts.push(timeout);
    elapsed += timeout;
    return { status: null, error: { code: 'ETIMEDOUT' } };
  });
  syncBuiltinESMExports();
  const options = { encoder: 'vaapi', width: 256, height: 256 };
  const resolving = resolveEncodeAsync(options);
  assert.equal(pending.size, 4, '首个节点返回前，四次试编都应已启动');
  const probing = probeVaapiAsync();
  assert.strictEqual(probeVaapiAsync(), probing);
  for (const [device, child] of [...pending].reverse()) child.emit('close', /130|131/.test(device) ? 0 : 1);
  const picked = await resolving;
  assert.equal(picked.encoder, 'vaapi');
  assert.equal(await probing, true);
  assert.equal(probeVaapi(), true);
  const args = encoderArgs({ ...options, ...picked, fps: 24, out: 'out.mp4' });
  assert.equal(argValue(args, '-vaapi_device'), '/dev/dri/renderD130');
  assert.deepEqual(timeouts, []);
  assert.equal(childProcess.spawn.mock.callCount(), 4);
  assert.equal(probeVaapi('ffmpeg-sync-only'), false);
  assert.deepEqual(timeouts, [750, 750, 500]);
  assert.equal(probeVaapi('ffmpeg-sync-only'), false);
  assert.equal(elapsed, 2000);
});

test('VAAPI 共享探针只在最后一个消费者取消时终止，等全部 close 后可重新探测', { skip: process.platform !== 'linux' }, async context => {
  context.after(() => {
    context.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const readDirectory = fs.readdirSync;
  context.mock.method(fs, 'readdirSync', (path, ...options) => path === '/dev/dri'
    ? ['renderD128', 'renderD129', 'renderD130', 'renderD131'] : readDirectory(path, ...options));
  const children = [];
  context.mock.method(childProcess, 'spawn', (bin, args, { signal, killSignal }) => {
    const child = new EventEmitter();
    children.push({ child, signal, killSignal });
    return child;
  });
  syncBuiltinESMExports();
  const bin = 'ffmpeg-shared-cancel';
  const first = new AbortController(), last = new AbortController();
  const firstResult = assert.rejects(probeVaapiAsync(bin, { signal: first.signal }), { name: 'AbortError' });
  let settled = false;
  const lastResult = assert.rejects(probeVaapiAsync(bin, { signal: last.signal }).finally(() => { settled = true; }), { name: 'AbortError' });
  assert.equal(children.length, 4);
  first.abort();
  await firstResult;
  assert.ok(children.every(({ signal }) => !signal.aborted));
  last.abort();
  assert.ok(children.every(({ signal, killSignal }) => signal.aborted && killSignal === 'SIGKILL'));
  for (const { child } of children) child.emit('error', new Error('aborted'));
  for (const { child } of children.slice(1)) child.emit('close', null);
  await delay(0);
  assert.equal(settled, false);
  children[0].child.emit('close', null);
  await lastResult;

  const retry = probeVaapiAsync(bin);
  const other = new AbortController();
  const cancelled = assert.rejects(probeVaapiAsync(bin, { signal: other.signal }), { name: 'AbortError' });
  other.abort();
  await cancelled;
  assert.equal(children.length, 8);
  assert.ok(children.slice(4).every(({ signal }) => !signal.aborted));
  for (const { child } of children.slice(4)) child.emit('close', 0);
  assert.equal(await retry, true);
  assert.equal(probeVaapi(bin), true);
});

test('VideoToolbox 仅在 macOS 真试编，禁用软件回退，复用 Promise 与失败结果', { skip: !posix }, async context => {
  const dir = tmp();
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  context.after(() => {
    Object.defineProperty(process, 'platform', descriptor);
    rmSync(dir, { recursive: true, force: true });
  });
  const fake = join(dir, 'ffmpeg');
  writeFileSync(fake, '#!/bin/sh\nprintf "%s\\n" "$*" >> "$0.calls"\n', { mode: 0o755 });
  Object.defineProperty(process, 'platform', { value: 'linux' });
  assert.equal(await probeVideotoolboxAsync(fake), false);
  assert.equal(probeVideotoolbox(fake), false);
  assert.equal(existsSync(`${fake}.calls`), false);
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  const pending = probeVideotoolboxAsync(fake);
  assert.strictEqual(probeVideotoolboxAsync(fake), pending);
  assert.equal(await pending, true);
  assert.equal(probeVideotoolbox(fake), true);
  const calls = readFileSync(`${fake}.calls`, 'utf8').trim().split('\n');
  assert.equal(calls.length, 1);
  assert.match(calls[0], /^-nostdin -v error -abort_on empty_output -f lavfi -i color=s=256x256 -frames:v 1 -pix_fmt yuv420p -c:v h264_videotoolbox -allow_sw 0 -q:v 75 -profile:v high -f null -$/);
  const missing = join(dir, 'missing');
  assert.equal(await probeVideotoolboxAsync(missing), false);
  assert.equal(probeVideotoolbox(missing), false);
});

async function hardwareFrameAvailable(encoder) {
  const vaapi = encoder === 'vaapi';
  if (process.platform !== (vaapi ? 'linux' : 'darwin')) return false;
  const devices = vaapi ? (await fs.promises.readdir('/dev/dri').catch(() => [])).filter(name => /^renderD\d+$/.test(name)) : [null];
  const encode = promisify(childProcess.execFile);
  const results = await Promise.all(devices.map(device =>
    encode(FFMPEG(), [
      '-v', 'error', ...(device ? ['-vaapi_device', `/dev/dri/${device}`] : []),
      '-f', 'lavfi', '-i', 'color=s=256x256', '-frames:v', '1',
      ...(vaapi ? ['-vf', 'format=nv12,hwupload', '-c:v', 'h264_vaapi', '-rc_mode', 'CQP', '-qp', '12']
        : ['-c:v', 'h264_videotoolbox', '-allow_sw', '0', '-q:v', '75']),
      '-profile:v', 'high', '-f', 'h264', '-',
    ], { encoding: 'buffer', timeout: 10000, killSignal: 'SIGKILL' }).then(({ stdout }) => stdout.length > 0, () => false)));
  return results.includes(true);
}

for (const [encoder, available] of [['vaapi', probeVaapiAsync], ['videotoolbox', probeVideotoolboxAsync]]) {
  test(`${encoder} 真机：RGBA 与 YUV 两段复制拼接，保留逐帧哈希、时间戳与 BT.709`, async context => {
    const supported = await hardwareFrameAvailable(encoder);
    assert.equal(await available(), supported, `h264_${encoder} 探针与独立 H.264 单帧输出不一致`);
    if (!supported) return context.skip(`本机无可用的 h264_${encoder}`);
    const dir = tmp();
    context.after(() => rmSync(dir, { recursive: true, force: true }));
    const width = 320, height = 180, fps = 24, gop = 12;
    const rgb = [232, 91, 32];
    const files = [];
    const options = { encoder, width, height, fps, gop, stitchable: true };
    let invalidStream;
    try {
      assert.throws(() => {
        invalidStream = startEncoder({ ...options, out: join(dir, 'invalid.mp4'), timescale: 1 });
      }, { code: 'usage.bad-value' });
    } finally {
      await invalidStream?.abort();
    }
    for (const pixFmt of ['rgba', 'yuv420p']) {
      const out = join(dir, `${pixFmt}.mp4`);
      const stream = startEncoder({ ...options, pixFmt, out, timescale: 12288 });
      try {
        const frames = pixFmt === 'rgba' ? Array(gop).fill(solid(width, height, rgb)) : gradientYuv(width, height, gop);
        for (const frame of frames) await stream.write(frame);
        await stream.finish();
      } catch (err) {
        await stream.abort();
        throw err;
      }
      files.push(out);
    }
    const luma = execFileSync(FFMPEG(), ['-v', 'error', '-i', files[0], '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-'])[0];
    const expected = Math.round(16 + 219 * (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255);
    assert.ok(Math.abs(luma - expected) <= 2, `Y=${luma}，参考 ${expected}`);
    const joined = join(dir, 'joined.mp4');
    writeFileSync(join(dir, 'parts.txt'), 'file rgba.mp4\nfile yuv420p.mp4\n');
    const concat = spawnSync(FFMPEG(), ['-v', 'error', '-xerror', '-f', 'concat', '-i', 'parts.txt', '-c:v', 'copy', joined], { cwd: dir, encoding: 'utf8' });
    assert.equal(concat.status, 0, concat.stderr);
    assert.equal(concat.stderr, '');
    for (const file of [...files, joined]) {
      assert.deepEqual(await streamSignature(file), {
        codec: 'h264', profile: 'High', pixFmt: 'yuv420p', size: '320x180', rate: '24/1',
        timeBase: '1/12288', range: 'tv', space: 'bt709', primaries: 'bt709', transfer: 'bt709',
      });
      const { packets, streams } = JSON.parse(execFileSync(FFPROBE(), ['-v', 'error', '-select_streams', 'v:0',
        '-show_entries', 'packet=pts,dts,duration,flags:stream=level,has_b_frames', '-of', 'json', file]));
      assert.equal(streams[0].level, 41);
      assert.equal(streams[0].has_b_frames, 0);
      assert.equal(packets.length, file === joined ? 2 * gop : gop);
      for (const [index, packet] of packets.entries()) {
        assert.deepEqual([packet.pts, packet.dts, packet.duration], [index * 512, index * 512, 512]);
        if (index % gop === 0) assert.match(packet.flags, /K/);
      }
    }
    const hashes = (await Promise.all(files.map(file => frameMd5(file)))).flat();
    assert.equal(hashes.length, 2 * gop);
    assert.deepEqual(await frameMd5(joined), hashes);
  });
}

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
      const args = encoderArgs({ ...chunk, encoder: name, vaapiDevice: 'picked-node', shardFrames, out: 'shard.mp4' });
      const value = flag => args[args.indexOf(flag) + 1];
      assert.equal(value('-c:v'), `h264_${name}`);
      assert.equal(value('-pix_fmt'), 'yuv420p');
      assert.equal(value('-g'), shardFrames === 1 ? '2' : '120', name);
      assert.equal(value('-keyint_min'), value('-g'));
      assert.equal(value('-bf'), '0');
      assert.equal(value('-video_track_timescale'), '90000');
      assert.equal(value('-movflags'), '+faststart');
      if (name === 'vaapi') {
        assert.equal(value('-vaapi_device'), 'picked-node');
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
  // 显式 gop 在 MP4 分段模式下透传到 -g / -keyint_min，NVENC gop=1 显式拒绝
  for (const encoder of ['x264', 'nvenc', 'amf', 'vaapi', 'videotoolbox']) {
    const withGop = encoderArgs({ ...chunk, encoder, vaapiDevice: 'picked-node', shardFrames: 4, gop: 60, out: 'shard.mp4' });
    assert.equal(argValue(withGop, '-g'), '60', encoder);
    assert.equal(argValue(withGop, '-keyint_min'), '60', encoder);
  }
  const x264Gop1 = encoderArgs({ ...chunk, encoder: 'x264', shardFrames: 1, gop: 1, out: 'shard.mp4' });
  assert.equal(argValue(x264Gop1, '-g'), '1');
  assert.equal(argValue(x264Gop1, '-keyint_min'), '1');
  assert.throws(() => encoderArgs({ ...chunk, encoder: 'nvenc', shardFrames: 1, gop: 1, out: 'shard.mp4' }), { code: 'usage.bad-value' });
  assert.throws(() => encoderArgs({ ...chunk, encoder: 'x264', shardFrames: 4, gop: 0x80000000, out: 'shard.mp4' }), { code: 'usage.bad-value' });
});

test('startEncoder：非法时间基校验失败时不残留 FFmpeg 进程，兜底清理安全', async context => {
  const dir = tmp();
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  let invalidStream;
  try {
    assert.throws(() => {
      invalidStream = startEncoder({ width: 160, height: 96, fps: 24, out: join(dir, 'invalid.mp4'), stitchable: true, timescale: 1 });
    }, { code: 'usage.bad-value' });
  } finally {
    await invalidStream?.abort();
  }
  assert.equal(invalidStream, undefined);
});

test('verifyMp4Chunk：伪 ffprobe 覆盖首帧非 K、PTS 跳变、DTS 错位与包数不符四类负测', { skip: !posix && '需要 POSIX 可执行脚本' }, async context => {
  const dir = tmp();
  const prevFfprobe = process.env.FFPROBE;
  const prevPayload = process.env.FAKE_FFPROBE_JSON;
  context.after(() => {
    if (prevFfprobe === undefined) delete process.env.FFPROBE; else process.env.FFPROBE = prevFfprobe;
    if (prevPayload === undefined) delete process.env.FAKE_FFPROBE_JSON; else process.env.FAKE_FFPROBE_JSON = prevPayload;
    rmSync(dir, { recursive: true, force: true });
  });
  const fakeMp4 = join(dir, 'fake.mp4');
  writeFileSync(fakeMp4, Buffer.from([0, 0, 0, 8, ...Buffer.from('moov'), 0, 0, 0, 8, ...Buffer.from('mdat')]));
  const fakeProbe = join(dir, 'ffprobe');
  writeFileSync(fakeProbe, '#!/bin/sh\nprintf "%s" "$FAKE_FFPROBE_JSON"\n', { mode: 0o755 });
  process.env.FFPROBE = fakeProbe;

  const opts = { width: 160, height: 96, fps: 30, timescale: 90000, shardFrames: 3 };
  const baseStream = {
    codec_name: 'h264', pix_fmt: 'yuv420p', width: 160, height: 96,
    avg_frame_rate: '30/1', time_base: '1/90000', has_b_frames: 0, start_time: '0.000000', nb_read_frames: '3',
  };
  const validPackets = [
    { pts: 0, dts: 0, flags: 'K_' },
    { pts: 3000, dts: 3000, flags: '__' },
    { pts: 6000, dts: 6000, flags: '__' },
  ];
  process.env.FAKE_FFPROBE_JSON = JSON.stringify({ streams: [baseStream], packets: validPackets });
  await verifyMp4Chunk(fakeMp4, opts);

  // 首帧非关键帧（PTS/DTS 均连续同步，仅隔离首帧 K 标志校验）
  process.env.FAKE_FFPROBE_JSON = JSON.stringify({
    streams: [baseStream],
    packets: [{ pts: 0, dts: 0, flags: '__' }, validPackets[1], validPackets[2]],
  });
  await assert.rejects(verifyMp4Chunk(fakeMp4, opts), /关键帧/);

  // PTS 跳变（pts === dts，仅隔离单调步进校验）
  process.env.FAKE_FFPROBE_JSON = JSON.stringify({
    streams: [baseStream],
    packets: [validPackets[0], { pts: 4500, dts: 4500, flags: '__' }, validPackets[2]],
  });
  await assert.rejects(verifyMp4Chunk(fakeMp4, opts), /PTS\/DTS/);

  // DTS 错位（pts 精确对齐步进，仅隔离 pts === dts 校验）
  process.env.FAKE_FFPROBE_JSON = JSON.stringify({
    streams: [baseStream],
    packets: [validPackets[0], { pts: 3000, dts: 2999, flags: '__' }, validPackets[2]],
  });
  await assert.rejects(verifyMp4Chunk(fakeMp4, opts), /PTS\/DTS/);

  // 包数量与 shardFrames 不符
  process.env.FAKE_FFPROBE_JSON = JSON.stringify({
    streams: [baseStream],
    packets: validPackets.slice(0, 2),
  });
  await assert.rejects(verifyMp4Chunk(fakeMp4, opts), /PTS\/DTS|关键帧/);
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
    let leaked;
    try {
      assert.throws(() => { leaked = startEncoder(options); }, { name: 'AbortError' });
    } finally {
      await leaked?.abort();
    }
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

test('BEIMING_VAAPI_DEVICE：合法钉选锁定设备、非法值 Fail-Closed、未设保持自动探测', context => {
  const prev = process.env.BEIMING_VAAPI_DEVICE, prevFf = process.env.FFMPEG, readDir = fs.readdirSync;
  context.after(() => {
    if (prev === undefined) delete process.env.BEIMING_VAAPI_DEVICE; else process.env.BEIMING_VAAPI_DEVICE = prev;
    if (prevFf === undefined) delete process.env.FFMPEG; else process.env.FFMPEG = prevFf;
  });
  process.env.FFMPEG = 'missing-ffmpeg-vaapi-pin-test';
  context.mock.method(fs, 'readdirSync', (p, ...o) => (p === '/dev/dri' ? ['renderD129', 'renderD128'] : readDir(p, ...o)));
  for (const unset of [undefined, '']) {
    if (unset === undefined) delete process.env.BEIMING_VAAPI_DEVICE; else process.env.BEIMING_VAAPI_DEVICE = unset;
    assert.equal(resolvePinnedVaapiDevice(), null);
    assert.deepEqual(vaapiDevices(), ['/dev/dri/renderD128', '/dev/dri/renderD129']);
    assert.equal(argValue(encoderArgs({ encoder: 'vaapi', width: 256, height: 256, fps: 24, out: 'o.mp4' }), '-vaapi_device'), '/dev/dri/renderD128');
  }
  for (const dev of ['/dev/dri/renderD128', '/dev/dri/renderD129']) {
    process.env.BEIMING_VAAPI_DEVICE = dev;
    assert.equal(resolvePinnedVaapiDevice(), dev);
    assert.deepEqual(vaapiDevices(), [dev]);
    assert.equal(argValue(encoderArgs({ encoder: 'vaapi', width: 256, height: 256, fps: 24, out: 'o.mp4' }), '-vaapi_device'), dev);
    assert.equal(argValue(encoderArgs({ encoder: 'vaapi', vaapiDevice: '/dev/dri/renderD130', width: 256, height: 256, fps: 24, out: 'o.mp4' }), '-vaapi_device'), '/dev/dri/renderD130');
  }
  for (const bad of ['/tmp/x', '../renderD128', '/dev/dri/card0', '/dev/dri/renderD128;id', '/dev/dri/renderD128 x', ' ', '/dev/dri/renderD128\n']) {
    process.env.BEIMING_VAAPI_DEVICE = bad;
    assert.throws(() => resolvePinnedVaapiDevice(), { code: 'usage.bad-value' }, bad);
    assert.throws(() => vaapiDevices(), { code: 'usage.bad-value' }, bad);
    assert.throws(() => encoderArgs({ encoder: 'vaapi', width: 256, height: 256, fps: 24, out: 'o.mp4' }), { code: 'usage.bad-value' }, bad);
  }
});

test('probeVaapiAsync：在途修改 BEIMING_VAAPI_DEVICE 后取消只删原始键，非法值不阻断 controller.abort', { skip: process.platform !== 'linux' }, async context => {
  const prevDev = process.env.BEIMING_VAAPI_DEVICE;
  context.after(() => {
    if (prevDev === undefined) delete process.env.BEIMING_VAAPI_DEVICE; else process.env.BEIMING_VAAPI_DEVICE = prevDev;
    context.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const spawned = [];
  context.mock.method(childProcess, 'spawn', (bin, args, { signal }) => {
    const child = new EventEmitter();
    spawned.push({ bin, device: argValue(args, '-vaapi_device'), child, signal });
    return child;
  });
  syncBuiltinESMExports();

  // 场景 1：探测 renderD128 在途时切换环境变量到 renderD129 并取消，不得误删 renderD129 的已缓存条目，且必须清理 renderD128 原键
  const binA = 'ffmpeg-vaapi-cancel-switch';
  process.env.BEIMING_VAAPI_DEVICE = '/dev/dri/renderD129';
  const p129 = probeVaapiAsync(binA);
  assert.equal(spawned.length, 1);
  spawned[0].child.emit('close', 0);
  assert.equal(await p129, true);

  process.env.BEIMING_VAAPI_DEVICE = '/dev/dri/renderD128';
  const ac1 = new AbortController();
  const p128 = assert.rejects(probeVaapiAsync(binA, { signal: ac1.signal }), { name: 'AbortError' });
  assert.equal(spawned.length, 2);
  assert.equal(spawned[1].device, '/dev/dri/renderD128');

  process.env.BEIMING_VAAPI_DEVICE = '/dev/dri/renderD129';
  ac1.abort();
  assert.equal(spawned[1].signal.aborted, true, '必须中止原 renderD128 探测子进程');
  spawned[1].child.emit('close', null);
  await p128;

  // renderD129 的缓存结果未被误删（不重新 spawn）
  assert.equal(await probeVaapiAsync(binA), true);
  assert.equal(spawned.length, 2, 'renderD129 缓存不应被 renderD128 取消误删');

  // 切回 renderD128 应重新发起探测（证明原键已正确删除）
  process.env.BEIMING_VAAPI_DEVICE = '/dev/dri/renderD128';
  const retry128 = probeVaapiAsync(binA);
  assert.equal(spawned.length, 3, 'renderD128 原始键被取消后应允许重新探测');
  spawned[2].child.emit('close', 0);
  assert.equal(await retry128, true);

  // 场景 2：在途把 BEIMING_VAAPI_DEVICE 改为非法值后取消，cancel 不得抛 usage.bad-value，仍须触发 controller.abort
  const binB = 'ffmpeg-vaapi-cancel-invalid';
  process.env.BEIMING_VAAPI_DEVICE = '/dev/dri/renderD128';
  const ac2 = new AbortController();
  const pInvalid = assert.rejects(probeVaapiAsync(binB, { signal: ac2.signal }), { name: 'AbortError' });
  assert.equal(spawned.length, 4);
  process.env.BEIMING_VAAPI_DEVICE = 'not-a-valid-dri-node';
  assert.doesNotThrow(() => ac2.abort());
  assert.equal(spawned[3].signal.aborted, true, '环境变量非法时仍须触发 controller.abort');
  spawned[3].child.emit('close', null);
  await pInvalid;
});
