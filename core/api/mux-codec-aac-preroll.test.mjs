// PR-E2：core/api/mux-codec.mjs AAC 1024 样本前置延迟补偿、零尾缀门禁与真实 FFmpeg 端到端回归。
// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fsRetryRm } from '../foundation/atomic-fs.mjs';
import {
  AAC_PREROLL_SAMPLES,
  assertZeroAacTail,
  buildAacPrerollTrimArgs,
  containerCodecArgs,
  encodeStereoFloatWav,
  probeFfmpegEncoders,
} from './mux-codec.mjs';

const hasFfmpeg = (() => {
  const r = spawnSync('ffmpeg', ['-version'], { windowsHide: true });
  return !r.error && r.status === 0;
})();

const hasFfprobe = (() => {
  const r = spawnSync('ffprobe', ['-version'], { windowsHide: true });
  return !r.error && r.status === 0;
})();

function measureSineAlignment(pcmBuffer, refMono, prerollSamples) {
  const f = new Float32Array(pcmBuffer.buffer, pcmBuffer.byteOffset, pcmBuffer.byteLength / 4);
  const sampleCount = f.length / 2;
  let headEnergy = 0;
  for (let i = 0; i < prerollSamples; i++) {
    const s = f[i * 2];
    headEnergy += s * s;
  }
  let dot = 0, normA = 0, normB = 0;
  for (let i = prerollSamples; i < sampleCount - prerollSamples; i++) {
    const a = f[i * 2];
    const b = refMono[i];
    dot += a * b;
    normA += a * a;
    normB += b * b;
  }
  return {
    headRms: Math.sqrt(headEnergy / prerollSamples),
    correlation: dot / Math.sqrt(normA * normB),
  };
}

/** 枚举 ISO BMFF [from,to) 内的盒子 { type, payload, end }；size<8、越界、截断到此为止（core/comp/faststart.mjs 只扫顶层且回盒型，下钻不到 trak 内） */
function* mp4Boxes(buf, from, to) {
  let at = from;
  while (at + 8 <= to) {
    let size = buf.readUInt32BE(at);
    let header = 8;
    if (size === 1) {
      if (at + 16 > to) return;
      size = Number(buf.readBigUInt64BE(at + 8));
      header = 16;
    } else if (size === 0) {
      size = to - at;
    }
    if (size < header || size > to - at) return;
    yield { type: buf.toString('latin1', at + 4, at + 8), payload: at + header, end: at + size };
    at += size;
  }
}

/** 沿盒型路径逐层下钻，产出全部命中盒（每层只在该层的直接子盒里找） */
function* mp4BoxesAt(buf, box, [type, ...rest]) {
  for (const child of mp4Boxes(buf, box.payload, box.end)) {
    if (child.type !== type) continue;
    if (rest.length === 0) yield child;
    else yield* mp4BoxesAt(buf, child, rest);
  }
}

const firstMp4Box = (buf, box, path) => mp4BoxesAt(buf, box, path).next().value ?? null;

/**
 * 读 MP4 首个音频轨（hdlr=soun）的 edit list：{ movieTimescale, timescale, entries: [{ segmentDuration, mediaTime }] }。
 * 必须按 hdlr 选轨：视频轨同样带 elst 且 media_time=0，取「第一个 elst」会读错轨。
 * mvhd/mdhd、音频轨 edts/elst 任一缺失、elst 版本非 0/1 或条目越界，一律返回 null（fail-closed）。
 */
function readMp4AudioEditList(buf) {
  // mvhd 与 mdhd 同构：version+flags 后是 creation、modification，v0 各 4 字节、v1 各 8 字节，再才是 timescale
  const timescaleOf = (box) => {
    const at = box.payload + (buf[box.payload] === 1 ? 20 : 12);
    return at + 4 <= box.end ? buf.readUInt32BE(at) : NaN;
  };
  const root = { payload: 0, end: buf.length };
  const mvhd = firstMp4Box(buf, root, ['moov', 'mvhd']);
  for (const trak of mp4BoxesAt(buf, root, ['moov', 'trak'])) {
    const hdlr = firstMp4Box(buf, trak, ['mdia', 'hdlr']);
    if (!hdlr || hdlr.payload + 12 > hdlr.end || buf.toString('latin1', hdlr.payload + 8, hdlr.payload + 12) !== 'soun') continue;
    const mdhd = firstMp4Box(buf, trak, ['mdia', 'mdhd']);
    const elst = firstMp4Box(buf, trak, ['edts', 'elst']);
    if (!mvhd || !mdhd || !elst || elst.end - elst.payload < 8) return null;
    const version = buf[elst.payload];
    const entrySize = version === 1 ? 20 : 12;
    const count = buf.readUInt32BE(elst.payload + 4);
    if (version > 1 || elst.payload + 8 + count * entrySize > elst.end) return null;
    const entries = [];
    for (let i = 0, at = elst.payload + 8; i < count; i++, at += entrySize) {
      entries.push(version === 1
        ? { segmentDuration: Number(buf.readBigUInt64BE(at)), mediaTime: Number(buf.readBigInt64BE(at + 8)) }
        : { segmentDuration: buf.readUInt32BE(at), mediaTime: buf.readInt32BE(at + 4) });
    }
    return { movieTimescale: timescaleOf(mvhd), timescale: timescaleOf(mdhd), entries };
  }
  return null;
}

/** 容器级硬断言：音频轨 elst 恰有一条，media_time 恰为 AAC preroll，segment_duration 折算到采样率后恰为目标样本数 */
function assertMp4AudioPrerollEditList(buf, { sampleRate, targetSamples, aacPrerollSamples }) {
  const editList = readMp4AudioEditList(buf);
  assert.ok(editList, 'MP4 必须给音频轨写 moov/trak(soun)/edts/elst');
  assert.equal(editList.timescale, sampleRate, '音频轨 mdhd timescale 必须等于采样率');
  assert.deepEqual(editList.entries.map((e) => e.mediaTime), [aacPrerollSamples], `音频轨 elst.media_time 必须恰好声明 ${aacPrerollSamples} 样本 AAC preroll`);
  assert.equal(editList.entries[0].segmentDuration * sampleRate, targetSamples * editList.movieTimescale, '音频轨 elst.segment_duration 必须精确等于目标样本数');
  return editList;
}

function box(type, body = Buffer.alloc(0)) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + body.length, 0);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, body]);
}

const u32 = (...values) => {
  const b = Buffer.alloc(values.length * 4);
  values.forEach((v, i) => b.writeInt32BE(v, i * 4));
  return b;
};

/** 合成 elst：FullBox 的 version 是 1 字节 + 3 字节 flags；v0 条目 12 字节、v1 条目 20 字节，media_rate 恒 1.0 */
function elstBox(version, ...entries) {
  const head = Buffer.alloc(8);
  head[0] = version;
  head.writeUInt32BE(entries.length, 4);
  return box('elst', Buffer.concat([head, ...entries.map(([duration, mediaTime]) => {
    const b = Buffer.alloc(version === 1 ? 20 : 12);
    if (version === 1) { b.writeBigUInt64BE(BigInt(duration)); b.writeBigInt64BE(BigInt(mediaTime), 8); }
    else { b.writeUInt32BE(duration); b.writeInt32BE(mediaTime, 4); b.writeUInt32BE(0x00010000, 8); }
    return b;
  })]));
}

function trakBox(handler, timescale, editList = null) {
  return box('trak', Buffer.concat([
    ...(editList ? [box('edts', editList)] : []),
    box('mdia', Buffer.concat([
      // 与真实布局一致：hdlr = version/flags(4) + pre_defined(4) + handler_type(4) + reserved(12)
      box('mdhd', u32(0, 0, 0, timescale)),
      box('hdlr', Buffer.concat([u32(0, 0), Buffer.from(handler, 'latin1'), u32(0, 0, 0)])),
    ])),
  ]));
}

const mp4File = (...tracks) => Buffer.concat([box('ftyp'), box('moov', Buffer.concat([box('mvhd', u32(0, 0, 0, 1000)), ...tracks]))]);

test('PR-E2 mux-codec：AAC_PREROLL_SAMPLES=1024 参数、libx264 -bf 0 与 +faststart 保持', () => {
  assert.equal(AAC_PREROLL_SAMPLES, 1024);
  const enc = { available: true, h264: 'libx264', vp: null, aac: 'aac', webmAudio: null };
  const args = containerCodecArgs('.mp4', 'out.mp4', enc, 'in.wav', 48000, { targetSamples: 48000 });
  const joined = args.join(' ');
  assert.ok(joined.includes('-bf 0'), '必须保留 libx264 -bf 0 确定性主带编码');
  assert.ok(joined.includes('-movflags +faststart'), '必须保留 -movflags +faststart');
  assert.ok(joined.includes('apad,atrim=start_sample=0:end_sample=48000,asetpts=PTS-STARTPTS'), '必须包含精确样本裁剪滤镜');
  assert.ok(!joined.includes('make_zero'), '不得加 -avoid_negative_ts make_zero 破坏 MP4 AAC elst 1024 样本前置延迟补偿');

  const trim = buildAacPrerollTrimArgs(48000);
  assert.equal(trim.plan.aacPrerollSamples, 1024);
  assert.equal(trim.containerDecodeTrimFilter, 'atrim=start_sample=0:end_sample=48000,asetpts=PTS-STARTPTS');
  assert.equal(trim.decodeTrimFilter, 'atrim=start_sample=1024:end_sample=49024,asetpts=PTS-STARTPTS');

  const ok = assertZeroAacTail({ actualSamples: 48000, targetSamples: 48000 });
  assert.equal(ok.ok, true);
  assert.equal(ok.tailErrorSamples, 0);
  assert.equal(ok.aacPrerollSamples, 1024);
});

test('PR-E2 mux-codec 负测：尾缀 > 0 样本、截断 < 0 样本或非法 aacPrerollSamples 一律 fail-closed', () => {
  const enc = { available: true, h264: 'libx264', vp: null, aac: 'aac', webmAudio: null };
  // 尾缀 > 0 样本必红
  assert.throws(
    () => assertZeroAacTail({ actualSamples: 48000 + 1024, targetSamples: 48000 }),
    (err) => err.code === 'VERIFY_DELIVERY' && err.received.tailErrorSamples === 1024,
  );
  assert.throws(
    () => assertZeroAacTail({ actualSamples: 48001, targetSamples: 48000 }),
    (err) => err.code === 'VERIFY_DELIVERY' && err.received.tailErrorSamples === 1,
  );
  // 截断 < 0 样本必红
  assert.throws(
    () => assertZeroAacTail({ actualSamples: 47999, targetSamples: 48000 }),
    (err) => err.code === 'VERIFY_DELIVERY' && err.received.tailErrorSamples === -1,
  );
  // 非法 aacPrerollSamples 必红
  for (const bad of [-1, 1.5, NaN, Infinity, '1024', 999999]) {
    assert.throws(() => assertZeroAacTail({ actualSamples: 48000, targetSamples: 48000, aacPrerollSamples: bad }), { code: 'INVALID_ARGUMENT' });
    assert.throws(() => buildAacPrerollTrimArgs(48000, { aacPrerollSamples: bad }), { code: 'INVALID_ARGUMENT' });
    assert.throws(() => containerCodecArgs('.mp4', 'out.mp4', enc, 'in.wav', 48000, { targetSamples: 48000, aacPrerollSamples: bad }), { code: 'INVALID_ARGUMENT' });
  }
});

test('PR-E2 mux-codec 负测：MP4 音频轨 elst 缺失、被改写或时长不符，二进制校验必红', () => {
  const expect = { sampleRate: 48000, targetSamples: 48000, aacPrerollSamples: AAC_PREROLL_SAMPLES };
  // 视频轨自带 media_time=0 的 elst（FFmpeg 8.1 实测如此）：取「第一个 elst」会读错轨
  const video = trakBox('vide', 12288, elstBox(0, [1000, 0]));
  const audio = (editList = null, rate = 48000) => trakBox('soun', rate, editList);
  const check = (...tracks) => assertMp4AudioPrerollEditList(mp4File(...tracks), expect);
  const good = { segmentDuration: 1000, mediaTime: 1024 };

  // 正向：视频轨在前也读到音频轨；v0 与 v1 两种条目宽度都认
  assert.deepEqual(check(video, audio(elstBox(0, [1000, 1024]))).entries, [good]);
  assert.deepEqual(check(audio(elstBox(1, [1000, 1024]))).entries, [good]);
  // 缺失：无 elst、无音频轨、空文件
  assert.throws(() => check(video, audio()), /edts\/elst/);
  assert.throws(() => check(video), /edts\/elst/);
  assert.throws(() => assertMp4AudioPrerollEditList(Buffer.alloc(0), expect), /edts\/elst/);
  // 改写：media_time 归零（-avoid_negative_ts make_zero 的实测形态）、条目数不为 1
  assert.throws(() => check(audio(elstBox(0, [1022, 0]))), /media_time/);
  assert.throws(() => check(audio(elstBox(0, [21, -1], [1000, 1024]))), /media_time/);
  // 时长与采样率：segment_duration 多 1 个 movie tick 即红
  assert.throws(() => check(audio(elstBox(0, [1001, 1024]))), /segment_duration/);
  assert.throws(() => check(audio(elstBox(0, [1000, 1024]), 44100)), /timescale/);
  // 截断与未知版本：条目数超出盒身、version=2 一律当作缺失
  assert.throws(() => check(audio(box('elst', u32(0, 2)))), /edts\/elst/);
  assert.throws(() => check(audio(elstBox(2, [1000, 1024]))), /edts\/elst/);
});

test('PR-E2 mux-codec 真 FFmpeg 端到端：MP4 AAC 封装 + 解码回读严格 0 尾缀误差', { skip: !hasFfmpeg }, async (t) => {
  const encoders = probeFfmpegEncoders('ffmpeg');
  if (!encoders.h264 || !encoders.aac) return;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bm-pr-e2-aac-'));
  try {
    const sampleRate = 48000;
    const targetSamples = 48000; // 1.0s @ 48 kHz（24 帧 @ 24fps）
    const left = new Float32Array(targetSamples);
    const right = new Float32Array(targetSamples);
    for (let i = 0; i < targetSamples; i++) {
      const s = Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 0.25;
      left[i] = s;
      right[i] = s;
    }
    const wavPath = path.join(dir, 'in.wav');
    const mp4Path = path.join(dir, 'out.mp4');
    await fs.writeFile(wavPath, encodeStereoFloatWav({ sampleRate, left, right }));

    // 末位是输出路径：负向封装把破坏 elst 的 muxer 选项插在它前面，其余参数与正式封装同源
    const muxTo = (outPath, harmful = []) => spawnSync('ffmpeg', [
      '-hide_banner', '-nostdin', '-v', 'error',
      '-f', 'lavfi', '-i', 'color=c=black:s=32x32:r=24:d=1',
      ...containerCodecArgs('.mp4', outPath, encoders, wavPath, sampleRate, { targetSamples, aacPrerollSamples: AAC_PREROLL_SAMPLES }).slice(0, -1),
      ...harmful, outPath,
    ], { encoding: 'utf8', timeout: 30000, windowsHide: true });
    const encRun = muxTo(mp4Path);
    assert.equal(encRun.status, 0, encRun.stderr);

    const { containerDecodeTrimFilter, decodeTrimFilter } = buildAacPrerollTrimArgs(targetSamples, { aacPrerollSamples: AAC_PREROLL_SAMPLES, sampleRate });

    // 1) 容器级校验 + 解码（MP4 elst 跳过 1024 preroll，containerDecodeTrimFilter 跨 FFmpeg 版本精确收口末帧补零）
    // ffprobe 的 stream.initial_padding 对 AAC/MP4 恒为 0：FFmpeg 8.1 的 mov 解复用器只在 Opus dOps 盒里给该字段赋值，
    // AAC 前置延迟走 elst → 首包 skip_samples，不透出到这个字段。preroll 的权威证据是二进制 elst 本身。
    const editListExpect = { sampleRate, targetSamples, aacPrerollSamples: AAC_PREROLL_SAMPLES };
    const editList = assertMp4AudioPrerollEditList(await fs.readFile(mp4Path), editListExpect);
    // 负向对拍：真实 FFmpeg 丢掉（-use_editlist 0）或改写（-avoid_negative_ts make_zero）elst 时，同一检查器必须变红
    for (const [harmful, redOn] of [
      [['-use_editlist', '0'], /edts\/elst/],
      [['-avoid_negative_ts', 'make_zero'], /media_time/],
    ]) {
      const badPath = path.join(dir, 'bad.mp4');
      const badRun = muxTo(badPath, harmful);
      assert.equal(badRun.status, 0, badRun.stderr);
      const badMp4 = await fs.readFile(badPath);
      assert.throws(() => assertMp4AudioPrerollEditList(badMp4, editListExpect), redOn);
    }
    if (hasFfprobe) {
      const probeRun = spawnSync('ffprobe', [
        '-hide_banner', '-v', 'error',
        '-select_streams', 'a:0',
        '-show_entries', 'stream=duration_ts,start_pts',
        '-of', 'json',
        mp4Path,
      ], { encoding: 'utf8', timeout: 30000, windowsHide: true });
      assert.equal(probeRun.status, 0, probeRun.stderr);
      const streamInfo = JSON.parse(probeRun.stdout).streams?.[0];
      assert.equal(Number(streamInfo?.duration_ts), targetSamples, 'MP4 elst 时长必须严格等于 48000 样本');
      assert.equal(Number(streamInfo?.start_pts), 0, 'MP4 音频流起点必须对齐 0');
    }
    const decRun = spawnSync('ffmpeg', [
      '-hide_banner', '-nostdin', '-v', 'error',
      '-i', mp4Path,
      '-map', '0:a:0', '-vn', '-af', containerDecodeTrimFilter, '-f', 'f32le', '-ac', '2', '-ar', String(sampleRate), 'pipe:1',
    ], { timeout: 30000, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
    assert.equal(decRun.status, 0, String(decRun.stderr ?? ''));
    const actualSamples = decRun.stdout.byteLength / 8;
    const report = assertZeroAacTail({ actualSamples, targetSamples, aacPrerollSamples: AAC_PREROLL_SAMPLES });
    assert.equal(report.tailErrorSamples, 0);
    const decAlign = measureSineAlignment(decRun.stdout, left, AAC_PREROLL_SAMPLES);
    assert.ok(decAlign.headRms > 0.1, `MP4 elst 生效后首 1024 样本不得为静音前导，实测 headRms=${decAlign.headRms}`);
    assert.ok(decAlign.correlation > 0.999, `MP4 elst 生效后波形必须与源正弦波同相，实测 corr=${decAlign.correlation}`);

    // 2) 裸 AAC 解码（跳过 edit list，无 preroll 补偿）：含 1024 前置延迟+帧尾填充 → 必红
    const rawRun = spawnSync('ffmpeg', [
      '-hide_banner', '-nostdin', '-v', 'error', '-ignore_editlist', '1',
      '-i', mp4Path,
      '-map', '0:a:0', '-vn', '-f', 'f32le', '-ac', '2', '-ar', String(sampleRate), 'pipe:1',
    ], { timeout: 30000, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
    assert.equal(rawRun.status, 0, String(rawRun.stderr ?? ''));
    const rawSamples = rawRun.stdout.byteLength / 8;
    assert.ok(rawSamples > targetSamples, `裸 AAC 帧数应大于目标 ${targetSamples}，实测 ${rawSamples}`);
    assert.throws(
      () => assertZeroAacTail({ actualSamples: rawSamples, targetSamples, aacPrerollSamples: AAC_PREROLL_SAMPLES }),
      { code: 'VERIFY_DELIVERY' },
    );

    // 3) 裸 AAC 解码叠加 buildAacPrerollTrimArgs.decodeTrimFilter（跳过 1024 preroll 并精裁）→ 严格 0 尾缀
    const trimRun = spawnSync('ffmpeg', [
      '-hide_banner', '-nostdin', '-v', 'error', '-ignore_editlist', '1',
      '-i', mp4Path,
      '-map', '0:a:0', '-vn', '-af', decodeTrimFilter, '-f', 'f32le', '-ac', '2', '-ar', String(sampleRate), 'pipe:1',
    ], { timeout: 30000, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
    assert.equal(trimRun.status, 0, String(trimRun.stderr ?? ''));
    const trimmedSamples = trimRun.stdout.byteLength / 8;
    const trimmedReport = assertZeroAacTail({ actualSamples: trimmedSamples, targetSamples, aacPrerollSamples: AAC_PREROLL_SAMPLES });
    assert.equal(trimmedReport.tailErrorSamples, 0);
    const trimAlign = measureSineAlignment(trimRun.stdout, left, AAC_PREROLL_SAMPLES);
    assert.ok(trimAlign.headRms > 0.1, `decodeTrimFilter 裁剪后首 1024 样本不得为静音前导，实测 headRms=${trimAlign.headRms}`);
    assert.ok(trimAlign.correlation > 0.999, `decodeTrimFilter 裁剪后波形必须与源正弦波同相，实测 corr=${trimAlign.correlation}`);
    t.diagnostic(`elst=${JSON.stringify(editList.entries)} 解码样本：容器裁剪=${actualSamples} 裸流=${rawSamples} 裸流裁剪=${trimmedSamples}（目标 ${targetSamples}）`);
  } finally {
    await fsRetryRm(dir, { recursive: true, force: true });
  }
});
