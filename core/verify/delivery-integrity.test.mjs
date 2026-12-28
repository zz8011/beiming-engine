// AI 生成内容标识：无。
// core/verify/delivery-audit.mjs 的单元测试：BigInt 有理数逐包 PTS 审计、单声道相位抵消、ffprobe 入口与 7 类负样本 fail-closed。
// 全部用纯数据与注入的假 ffprobe，不依赖本机是否装了 FFmpeg。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import syncFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fsRetryRm } from '../foundation/atomic-fs.mjs';
import {
  DELIVERY_AUDIT_CODES as C, MONO_PHASE_MIN_DB, artifactStamp, auditAvDuration, auditMonoPhase, auditMonoWav,
  auditPacketTimestamps, auditWavFile, deliveryVerdict, probePacketTimestamps,
} from './delivery-audit.mjs';

const passes = (r) => r.ok === true && r.verdict === 'pass' && r.code === null;
const failsWith = (code, pattern) => (r) => r.ok === false && r.verdict === 'fail' && r.code === C[code] && (!pattern || pattern.test(r.message));
const near = (actual, expected, eps = 1e-9) => assert.ok(Math.abs(actual - expected) < eps, `${actual} ≠ ${expected}`);
/** 恒定帧率流：`count` 个包，每个包 `step` 刻度。 */
const cfr = (count, step = 512, timeBase = '1/15360') => auditPacketTimestamps({ timeBase, packets: Array.from({ length: count }, (_, i) => ({ pts: i * step, dts: i * step, duration: step })) });
/** 左右声道「同相分量 a + 反相分量 r·b」：a 与 b 正交，mono 只剩 a，理论比值 10·log10(1 / (1 + r²)) dB。 */
function split(r, frames = 4000, scale = 0.25) {
  const s = new Float32Array(frames * 2);
  for (let i = 0; i < frames; i++) {
    const a = (i % 2 ? 1 : -1) * scale;
    const b = (i % 4 < 2 ? 1 : -1) * scale * r;
    s[2 * i] = a + b;
    s[2 * i + 1] = a - b;
  }
  return s;
}
function wav({ channels = 2, sampleRate = 48000, bits = 16, format = 1, frames = 0, write = null, extra = Buffer.alloc(0), extensible = false } = {}) {
  const bytes = bits / 8;
  const block = channels * bytes;
  const fmtSize = extensible ? 40 : 16;
  const head = Buffer.alloc(12 + 8 + fmtSize + extra.length + 8);
  head.write('RIFF', 0);
  head.writeUInt32LE(head.length - 8 + frames * block, 4);
  head.write('WAVE', 8);
  head.write('fmt ', 12);
  head.writeUInt32LE(fmtSize, 16);
  head.writeUInt16LE(extensible ? 0xfffe : format, 20);
  head.writeUInt16LE(channels, 22);
  head.writeUInt32LE(sampleRate, 24);
  head.writeUInt32LE(sampleRate * block, 28);
  head.writeUInt16LE(block, 32);
  head.writeUInt16LE(bits, 34);
  head.writeUInt16LE(22, 36); // cbSize
  if (extensible) head.writeUInt16LE(format, 44); // WAVE_FORMAT_EXTENSIBLE 的 SubFormat 前两个字节才是真实格式
  extra.copy(head, 20 + fmtSize);
  head.write('data', 20 + fmtSize + extra.length);
  head.writeUInt32LE(frames * block, 24 + fmtSize + extra.length);
  const data = Buffer.alloc(frames * block);
  write?.(data, bytes);
  return Buffer.concat([head, data]);
}

async function tmp(t) {
  const dir = syncFs.realpathSync(syncFs.mkdtempSync(path.join(os.tmpdir(), 'bm-delivery-')));
  t.after(() => fsRetryRm(dir, { recursive: true, force: true }));
  return dir;
}
// Windows 没有建符号链接的特权时 EPERM：这一条样本如实打印后不跑，其余断言照常，不 skip 整个用例。
async function symlinkOrSkip(target, file, type) {
  try { await fs.symlink(target, file, type); return true; } catch (err) {
    if (process.platform === 'win32' && (err.code === 'EPERM' || err.code === 'ENOENT')) { console.log('[symlink-unavailable] 本机无法建符号链接，该样本未跑'); return false; }
    throw err;
  }
}

test('逐包 PTS 审计：恒定帧率、29.97 的 3002/3003 交替、负起点、超出 2^53 的字符串刻度都通过，秒数是精确有理数', () => {
  const ok = cfr(250);
  assert.ok(passes(ok), ok.message);
  assert.equal(ok.metrics.packets, 250);
  assert.equal(ok.metrics.timeBase, '1/15360');
  assert.equal(ok.metrics.frameSec, '1/30');
  assert.equal(ok.metrics.durationSec, '25/3');
  const ntsc = auditPacketTimestamps({ timeBase: '1/90000', packets: [0, 3003, 6005, 9008, 12010].map((p) => ({ pts: p })) });
  assert.ok(passes(ntsc), ntsc.message);
  assert.equal(ntsc.metrics.nominalGapTicks, '3002');
  assert.equal(ntsc.metrics.frameSec, '1501/45000');
  const shifted = auditPacketTimestamps({ timeBase: [1, 48000], packets: [{ pts: -1024n, dts: -1024n, duration: 1024 }, { pts: 0n, dts: 0n, duration: 1024 }] });
  assert.ok(passes(shifted), shifted.message);
  assert.equal(shifted.metrics.durationSec, '16/375');
  // 相邻两个整数都在 2^53 之外：Number 已分不出它们，字符串刻度照样逐刻度精确
  const edge = '9007199254740992';
  const huge = auditPacketTimestamps({ timeBase: '1/1000000000', packets: [{ pts: edge, duration: '1' }, { pts: '9007199254740993', duration: '1' }] });
  assert.ok(passes(huge), huge.message);
  assert.equal(huge.metrics.lastPts, '9007199254740993');
  assert.equal(huge.metrics.durationSec, '1/500000000', '有理数约到最简');
  const offByOne = auditPacketTimestamps({ timeBase: '1/1000000000', packets: [{ pts: '9007199254740993' }, { pts: '9007199254740994' }, { pts: '9007199254740993' }] });
  assert.ok(failsWith('PTS_NON_MONOTONIC')(offByOne), `2^53 之外差一个刻度的倒退也要抓住：${offByOne.message}`);
  for (const r of [ok, ntsc, shifted, huge]) assert.doesNotThrow(() => JSON.parse(JSON.stringify(r)));
});

test('PTS 倒退、重复、帧间隔越界（丢帧 / 挤帧）、dts 倒退：必红并指到出问题的包', () => {
  const at = (pts, dts = pts) => ({ pts, dts });
  const backward = auditPacketTimestamps({ timeBase: '1/15360', packets: [at(0, 0), at(512, 512), at(1536, 1024), at(1024, 1536)] });
  assert.ok(failsWith('PTS_NON_MONOTONIC', /packets\[3\]\.pts=1024 倒退到前一个包的 1536 之前/)(backward), backward.message);
  assert.equal(backward.metrics.index, 3);
  assert.ok(failsWith('PTS_DUPLICATE', /packets\[2\]\.pts=512/)(auditPacketTimestamps({ timeBase: '1/15360', packets: [at(0, 0), at(512, 512), at(512, 1024)] })), 'dts 单调、pts 重复');
  assert.ok(failsWith('DTS_NON_MONOTONIC', /packets\[2\]\.dts=1024 不大于前一个包的 1536/)(auditPacketTimestamps({ timeBase: '1/15360', packets: [at(0), at(1536), at(1024), at(2048)] })));
  assert.ok(failsWith('PTS_GAP_OUT_OF_RANGE', /packets\[2\]\.pts 与前一包相差 1024 刻度/)(auditPacketTimestamps({ timeBase: '1/15360', packets: [at(0), at(512), at(1536), at(2048)] })), '丢一帧');
  assert.ok(failsWith('PTS_GAP_OUT_OF_RANGE', /相差 512 刻度/)(auditPacketTimestamps({ timeBase: '1/15360', packets: [at(0), at(256), at(768)] })), '挤帧：间隔翻倍于最小间隔');
  // 有 B 帧的流按 dts 顺序出包、pts 乱序合法：dts 单调且 pts 不重复即通过；pts 重复仍必红
  const bframes = [{ pts: 0, dts: 0 }, { pts: 1024, dts: 512 }, { pts: 512, dts: 1024 }, { pts: 2048, dts: 1536 }, { pts: 1536, dts: 2048 }];
  const legal = auditPacketTimestamps({ timeBase: '1/15360', packets: bframes }, { allowReorder: true });
  assert.ok(passes(legal), legal.message);
  assert.equal(legal.metrics.durationSec, '1/6');
  assert.ok(failsWith('PTS_NON_MONOTONIC')(auditPacketTimestamps({ timeBase: '1/15360', packets: bframes })), '不开 allowReorder 时乱序就是倒退');
  assert.ok(failsWith('PTS_DUPLICATE')(auditPacketTimestamps({ timeBase: '1/15360', packets: [{ pts: 0, dts: 0 }, { pts: 512, dts: 512 }, { pts: 512, dts: 1024 }] }, { allowReorder: true })));
  // 变帧率流：调用方给出名义间隔并放宽上界，丢帧检测仍按新口径生效
  const vfr = { timeBase: '1/15360', packets: [at(0), at(512), at(1024), at(3072)] };
  assert.ok(passes(auditPacketTimestamps(vfr, { nominalGap: 512, maxGapRatio: 5 })));
  assert.ok(failsWith('PTS_GAP_OUT_OF_RANGE')(auditPacketTimestamps(vfr, { nominalGap: 512, maxGapRatio: 3 })));
});

test('音视频时长失配：有理数精确相减，恰好等于容差算通过（浮点会误判成超限），多两个刻度必红', () => {
  const video = auditPacketTimestamps({ timeBase: '1/15360', packets: [{ pts: '0', duration: '16' }, { pts: '16', duration: '16' }] });
  const audio = (tail) => auditPacketTimestamps({ timeBase: '1/48000', packets: [{ pts: 0, duration: 75 }, { pts: 75, duration: tail }] });
  assert.equal(video.metrics.durationSec, '1/480');
  assert.equal(audio(75).metrics.durationSec, '1/320');
  assert.ok(Math.abs(150 / 48000 - 32 / 15360) > 16 / 15360, '样本前提：浮点算会把「恰好等于容差」判成超限');
  const exact = auditAvDuration(video, audio(75));
  assert.ok(passes(exact), exact.message);
  assert.equal(exact.metrics.driftSec, '1/960');
  assert.equal(exact.metrics.toleranceSec, '1/960');
  const over = auditAvDuration(video, audio(77));
  assert.ok(failsWith('AV_DURATION_MISMATCH', /13\/12000 秒，超过容差 1\/960 秒/)(over), over.message);
  assert.ok(failsWith('AV_DURATION_MISMATCH', /相差 1\/1 秒/)(auditAvDuration(cfr(30 * 61), cfr(24 * 60, 2000, '1/48000'))), '整差一秒');
  const same = auditAvDuration(cfr(30 * 61), cfr(61, 44100, '1/44100'));
  assert.ok(passes(same), same.message);
  assert.equal(same.metrics.driftSec, '0/1');
  assert.equal(same.metrics.toleranceSec, '1/30');
  assert.ok(failsWith('INVALID_INPUT')(auditAvDuration({ ok: false }, cfr(5))));
  assert.ok(failsWith('INVALID_INPUT', /maxDrift/)(auditAvDuration(cfr(1), cfr(5))), '视频只有一个包时定不出容差');
  assert.ok(failsWith('INVALID_INPUT')(auditAvDuration(cfr(5), cfr(5), { maxDrift: '1/0' })));
  assert.ok(passes(auditAvDuration(cfr(1), cfr(5), { maxDrift: 1 })));
  assert.ok(passes(auditAvDuration(cfr(5), cfr(5), { maxDrift: [0, 1] })), '容差为 0 时完全相等也放行');
  assert.ok(failsWith('AV_DURATION_MISMATCH')(auditAvDuration(cfr(5), cfr(6), { maxDrift: [0, 1] })), '容差为 0 时差一刻度也红');
});

test('单声道相位抵消：反相必红；硬声像（单边）与轻度相消在 −10 dB 以内通过；阈值是 MONO_PHASE_MIN_DB', () => {
  assert.equal(MONO_PHASE_MIN_DB, -10);
  const anti = new Float32Array(4096);
  for (let i = 0; i < anti.length; i += 2) { anti[i] = Math.sin(i / 7) * 0.5; anti[i + 1] = -anti[i]; }
  const r = auditMonoPhase(anti);
  assert.ok(failsWith('MONO_PHASE_COLLAPSE', /阈值 10 dB/)(r), r.message);
  assert.ok(r.metrics.ratioDb < -200, `完全抵消：${r.metrics.ratioDb}`);
  near(auditMonoPhase(split(0)).metrics.ratioDb, 0);
  near(auditMonoPhase(split(2.5)).metrics.ratioDb, 10 * Math.log10(1 / 7.25)); // −8.60 dB
  assert.ok(passes(auditMonoPhase(split(0))));
  assert.ok(passes(auditMonoPhase(split(2.5))));
  const strong = auditMonoPhase(split(7, 4000, 0.125)); // 0.125 / 0.875 在 Float32 里精确，比值不沾存储舍入
  near(strong.metrics.ratioDb, 10 * Math.log10(1 / 50)); // −16.99 dB
  assert.ok(failsWith('MONO_PHASE_COLLAPSE')(strong), strong.message);
  assert.equal(strong.metrics.frames, 4000);
  assert.equal(strong.metrics.silent, false);
  const hardPan = new Float32Array(4096);
  for (let i = 0; i < hardPan.length; i += 2) hardPan[i] = Math.sin(i / 5) * 0.5;
  near(auditMonoPhase(hardPan).metrics.ratioDb, 20 * Math.log10(0.5)); // −6.02 dB
  assert.ok(passes(auditMonoPhase(hardPan)));
  const wide = auditMonoPhase(split(7, 4000, 0.1), { thresholdDb: -20 });
  assert.ok(failsWith('MONO_PHASE_COLLAPSE')(wide), '调用方放宽不了阈值');
});

test('静音帧 / 全零 / 单声道边界：不产生 NaN 或 ±Infinity，结果可直接 JSON 序列化', () => {
  const mono = new Float32Array(1000);
  for (let i = 0; i < mono.length; i++) mono[i] = Math.sin(i / 3) * 0.4;
  const m = auditMonoPhase(mono, { channels: 1 });
  assert.ok(passes(m), m.message);
  assert.equal(m.metrics.ratioDb, 0);
  assert.equal(m.metrics.silent, false);
  const silent = auditMonoPhase(new Float32Array(48000));
  assert.ok(passes(silent), silent.message);
  assert.equal(silent.metrics.silent, true);
  assert.equal(silent.metrics.ratioDb, null);
  // 一秒反相后接一秒静音：静音帧不贡献能量，也不把比值稀释成 NaN
  const padded = new Float32Array(48000);
  for (let i = 0; i < 48000; i += 2) { padded[i] = 0.5; padded[i + 1] = -0.5; }
  const mix = new Float32Array(96000);
  mix.set(padded);
  const mixed = auditMonoPhase(mix);
  assert.ok(failsWith('MONO_PHASE_COLLAPSE')(mixed), mixed.message);
  assert.equal(mixed.metrics.silent, false);
  assert.ok(mixed.metrics.ratioDb < -200);
  for (const x of [m, silent, mixed, auditMonoPhase(split(7, 4000, 0.125)), auditMonoPhase(new Float64Array([0.5, 0.25]))]) {
    assert.doesNotThrow(() => JSON.parse(JSON.stringify(x)));
  }
});

test('PCM/WAV 直接计算：8/16/24/32 位整数、32/64 位浮点、EXTENSIBLE 头、fmt 与 data 之间的其他块都认', () => {
  const cases = [
    { bits: 8, write: (d) => { d[0] = 200; d[1] = 56; } }, // 8 位是无符号：56 = 200 关于 128 的镜像
    { bits: 16, write: (d) => { d.writeInt16LE(8192, 0); d.writeInt16LE(-8192, 2); } },
    { bits: 24, write: (d) => { d.writeIntLE(4194304, 0, 3); d.writeIntLE(-4194304, 3, 3); } },
    { bits: 32, write: (d) => { d.writeInt32LE(1073741824, 0); d.writeInt32LE(-1073741824, 4); } },
    { bits: 32, format: 3, write: (d) => { d.writeFloatLE(0.25, 0); d.writeFloatLE(-0.25, 4); } },
    { bits: 64, format: 3, write: (d) => { d.writeDoubleLE(0.25, 0); d.writeDoubleLE(-0.25, 8); } },
    { bits: 16, extensible: true, write: (d) => { d.writeInt16LE(8192, 0); d.writeInt16LE(-8192, 2); } },
    { bits: 16, extra: Buffer.from('4C4953540400000078787878', 'hex'), write: (d) => { d.writeInt16LE(8192, 0); d.writeInt16LE(-8192, 2); } },
  ];
  for (const [i, c] of cases.entries()) {
    const r = auditMonoWav(wav({ frames: 1, ...c }));
    assert.ok(failsWith('MONO_PHASE_COLLAPSE')(r), `样本 ${i} 应判反相：${r.message}`);
  }
  const inPhase = auditMonoWav(wav({ frames: 300, write: (d) => { for (let i = 0; i < 300; i++) { const v = Math.round(Math.sin(i / 9) * 12000); d.writeInt16LE(v, i * 4); d.writeInt16LE(v, i * 4 + 2); } } }));
  assert.ok(passes(inPhase), inPhase.message);
  near(inPhase.metrics.ratioDb, 0);
  assert.equal(inPhase.metrics.channels, 2);
  assert.equal(inPhase.metrics.frames, 300);
});

test('7 类负样本 ① 缺产物 ③ 缺运行环境 ⑦ 半途出错：ffprobe 入口一律 fail-closed，绝不静默放行', async (t) => {
  const root = await tmp(t);
  const film = path.join(root, 'out', 'final.mp4');
  await fs.mkdir(path.dirname(film));
  await fs.writeFile(film, 'not really a film');
  const never = async () => assert.fail('产物不存在时不应起 ffprobe');
  assert.ok(failsWith('MISSING_ARTIFACT')(await probePacketTimestamps(path.join(root, 'out', 'gone.mp4'), { root, run: never })));
  // 真 spawn 一个不存在的可执行文件：不依赖本机有没有 ffprobe，各平台都稳定得到 ENOENT
  const noProbe = await probePacketTimestamps(film, { root, ffprobePath: path.join(root, 'no-such-dir', 'ffprobe') });
  assert.ok(failsWith('ENV_UNAVAILABLE', /找不到 ffprobe/)(noProbe), noProbe.message);
  const feed = (stdout) => async () => ({ stdout, stderr: '' });
  const document = { streams: [{ time_base: '1/15360' }], packets: [0, 1, 2].map((i) => ({ pts: i * 512, dts: i * 512, duration: 512 })) };
  const good = await probePacketTimestamps(film, { root, run: feed(JSON.stringify(document)) });
  assert.ok(passes(good), good.message);
  assert.equal(good.metrics.durationSec, '1/10');
  assert.ok(failsWith('PROBE_FAILED', /半途出错/)(await probePacketTimestamps(film, { root, run: feed(JSON.stringify(document).slice(0, 40)) })), '输出半途截断');
  const dying = async () => { throw Object.assign(new Error('Killed'), { killed: true, code: null, signal: 'SIGTERM' }); };
  assert.ok(failsWith('PROBE_FAILED')(await probePacketTimestamps(film, { root, run: dying })), '超时被杀');
  assert.ok(failsWith('PROBE_FAILED')(await probePacketTimestamps(film, { root, run: async () => { throw Object.assign(new Error('boom'), { code: 1 }); } })), '非零退出');
  assert.ok(failsWith('PROBE_FAILED')(await probePacketTimestamps(film, { root, run: feed('{"streams": [], "packets": []}') })), '没有流');
  assert.ok(failsWith('EMPTY_INPUT')(await probePacketTimestamps(film, { root, run: feed('{"streams": [{"time_base": "1/15360"}], "packets": []}') })), '空流');
  assert.ok(failsWith('PTS_NON_MONOTONIC')(await probePacketTimestamps(film, { root, run: feed('{"streams": [{"time_base": "1/15360"}], "packets": [{"pts": 512}, {"pts": 0}]}') })));
  const calls = [];
  await probePacketTimestamps(film, { root, ffprobePath: 'ffprobe-x', run: async (bin, args, opts) => { calls.push({ bin, args, opts }); return { stdout: JSON.stringify(document) }; } });
  assert.equal(calls[0].bin, 'ffprobe-x');
  assert.equal(calls[0].args.at(-1), await fs.realpath(film), '传给 ffprobe 的是过完围栏的真实路径');
  assert.ok(calls[0].args.includes('-of') && calls[0].opts.timeout > 0 && calls[0].opts.maxBuffer > 1 << 20);
});

test('7 类负样本 ② 零样本/空流 ⑥ 损坏/不可读/NaN ⑦ 路径逃逸：空流、坏 WAV、NaN、越界文件都不算通过', async (t) => {
  const base = await tmp(t);
  const root = path.join(base, 'film');
  await fs.mkdir(path.join(root, 'out'), { recursive: true });
  assert.ok(failsWith('EMPTY_INPUT', /空流/)(auditPacketTimestamps({ timeBase: '1/15360', packets: [] })));
  assert.ok(failsWith('EMPTY_INPUT', /零样本/)(auditMonoPhase(new Float32Array(0))));
  assert.ok(failsWith('EMPTY_INPUT')(auditMonoWav(wav({ frames: 0 }))));
  for (const stream of [null, {}, { timeBase: '1/15360', packets: 'x' }, { timeBase: '0/15360', packets: [{ pts: 0 }] }, { timeBase: '1/0', packets: [{ pts: 0 }] }, { timeBase: 'x', packets: [{ pts: 0 }] }, { packets: [{ pts: 0 }] }]) {
    assert.ok(failsWith('INVALID_INPUT')(auditPacketTimestamps(stream)), `应拒绝 ${JSON.stringify(stream)}`);
  }
  for (const bad of [undefined, null, 'N/A', NaN, 1.5, Number.MAX_SAFE_INTEGER + 2, '1e3', {}, Infinity]) {
    assert.ok(failsWith('INVALID_INPUT', /pts/)(auditPacketTimestamps({ timeBase: '1/15360', packets: [{ pts: 0 }, { pts: bad }] })), `pts=${String(bad)} 应拒绝`);
  }
  assert.ok(failsWith('INVALID_INPUT', /dts 缺失/)(auditPacketTimestamps({ timeBase: '1/15360', packets: [{ pts: 0, dts: 0 }, { pts: 512 }] })));
  const corrupt = [Buffer.alloc(0), Buffer.from('RIFFxxxxWAVE'), Buffer.alloc(11), wav({ frames: 2 }).subarray(0, 50), Buffer.from('RIFx'), wav({ bits: 12 }), wav({ bits: 16, format: 3 }), wav({ channels: 0 }), wav({ frames: 1, bits: 16, extra: Buffer.from('4C495354FFFFFFFF', 'hex') })];
  for (const [i, buf] of corrupt.entries()) assert.ok(failsWith('CORRUPT_INPUT')(auditMonoWav(buf)), `坏样本 ${i} 应判损坏`);
  assert.ok(failsWith('INVALID_INPUT')(auditMonoWav('RIFF')), '不是字节缓冲');
  assert.ok(failsWith('INVALID_INPUT', /NaN/)(auditMonoPhase(new Float32Array([0.5, 0.5, NaN, 0.5]))));
  assert.ok(failsWith('INVALID_INPUT', /Infinity/)(auditMonoPhase(new Float32Array([0.5, 0.5, 0.5, Infinity]))));
  assert.ok(failsWith('INVALID_INPUT')(auditMonoWav(wav({ bits: 32, format: 3, frames: 1, write: (d) => { d.writeFloatLE(NaN, 0); d.writeFloatLE(0.5, 4); } }))), '浮点 WAV 里的 NaN');
  assert.ok(failsWith('INVALID_INPUT')(auditMonoPhase(new Float32Array([0.5, 0.5, 0.5]))), '半帧');
  assert.ok(failsWith('INVALID_INPUT')(auditMonoPhase([0.5, 0.5])), '普通数组不是采样缓冲');
  assert.ok(failsWith('INVALID_INPUT')(auditMonoPhase(split(0), { channels: 0 })));
  const antiWav = wav({ frames: 1, write: (d) => { d.writeInt16LE(8192, 0); d.writeInt16LE(-8192, 2); } });
  const sound = path.join(root, 'out', 'stems.wav');
  await fs.writeFile(sound, antiWav);
  assert.ok(failsWith('MONO_PHASE_COLLAPSE')(await auditWavFile(sound, { root })));
  assert.ok(failsWith('MISSING_ARTIFACT')(await auditWavFile(path.join(root, 'out', 'gone.wav'), { root })));
  assert.ok(failsWith('PATH_ESCAPE')(await auditWavFile(sound, {})), '没有围栏就不读');
  assert.ok(failsWith('PATH_ESCAPE')(await auditWavFile(sound)), '没有围栏就不读');
  const outside = path.join(base, 'outside.wav');
  await fs.writeFile(outside, antiWav);
  assert.ok(failsWith('PATH_ESCAPE')(await auditWavFile(outside, { root })));
  assert.ok(failsWith('PATH_ESCAPE')(await auditWavFile(path.join(root, 'out', '..', '..', 'outside.wav'), { root })), '.. 逃逸');
  if (await symlinkOrSkip(outside, path.join(root, 'out', 'alias.wav'), 'file')) {
    assert.ok(failsWith('PATH_ESCAPE')(await auditWavFile(path.join(root, 'out', 'alias.wav'), { root })), '围栏内的符号链接指向围栏外');
  }
  assert.ok(failsWith('MISSING_ARTIFACT')(await auditWavFile(sound, { root: path.join(base, 'no-root') })), '围栏目录不存在');
  if (process.platform !== 'win32' && (typeof process.getuid !== 'function' || process.getuid() !== 0)) {
    await fs.chmod(sound, 0o000);
    try { assert.ok(failsWith('READ_FAILED', /EACCES/)(await auditWavFile(sound, { root })), '不可读'); }
    finally { await fs.chmod(sound, 0o644); }
  }
});

test('7 类负样本 ④ 旧结果残留 ⑤ 仅参考项：汇总裁决不认旧报告、不认没有硬门禁项的报告', async (t) => {
  const root = await tmp(t);
  const film = path.join(root, 'final.mp4');
  await fs.writeFile(film, 'v1');
  const stamp = await artifactStamp(film);
  assert.equal(stamp.size, 2);
  assert.ok(Object.isFrozen(stamp));
  const entry = (id, r) => ({ id, enforced: true, verdict: r.verdict, code: r.code });
  const report = { artifact: stamp, checks: [entry('video-pts', cfr(5)), entry('mono-phase', auditMonoPhase(split(0)))] };
  const ok = deliveryVerdict(report, await artifactStamp(film));
  assert.ok(passes(ok), ok.message);
  assert.deepEqual(ok.metrics, { checks: 2, enforced: 2 });
  await fs.writeFile(film, 'v2 — re-rendered');
  assert.ok(failsWith('STALE_REPORT', /旧结果残留/)(deliveryVerdict(report, await artifactStamp(film))), '产物已重渲，旧报告作废');
  assert.ok(failsWith('STALE_REPORT')(deliveryVerdict({ checks: report.checks }, stamp)), '报告没绑产物');
  assert.ok(failsWith('STALE_REPORT')(deliveryVerdict(report)), '没给当前产物');
  assert.ok(failsWith('STALE_REPORT')(deliveryVerdict(report, Promise.resolve(stamp))), '身份戳没 await');
  const ref = (id) => ({ id, enforced: false, verdict: 'pass', code: null });
  assert.ok(failsWith('REFERENCE_ONLY')(deliveryVerdict({ artifact: stamp, checks: [ref('psnr')] }, stamp)));
  assert.ok(failsWith('REFERENCE_ONLY')(deliveryVerdict({ artifact: stamp, checks: [{ ...ref('psnr'), enforced: 'yes' }] }, stamp)), 'enforced 只认真的 true');
  assert.ok(failsWith('EMPTY_INPUT')(deliveryVerdict({ artifact: stamp, checks: [] }, stamp)));
  assert.ok(failsWith('INVALID_INPUT')(deliveryVerdict(null, stamp)));
  const broken = auditPacketTimestamps({ timeBase: '1/15360', packets: [{ pts: 1 }, { pts: 0 }] });
  assert.ok(failsWith('PTS_NON_MONOTONIC', /video-pts/)(deliveryVerdict({ artifact: stamp, checks: [entry('mono-phase', auditMonoPhase(split(0))), entry('video-pts', broken)] }, stamp)), '参考项通过不能替硬门禁项背书');
  assert.ok(failsWith('INVALID_INPUT', /未通过/)(deliveryVerdict({ artifact: stamp, checks: [{ id: 'x', enforced: true, verdict: 'fail' }] }, stamp)), '失败项没给 code');
});

test('Codex P2 回归：ffprobe 只审 -select_streams 选中的那条流，别的流的包不混进同一条审计', async (t) => {
  const root = await tmp(t);
  const film = path.join(root, 'final.mp4');
  await fs.writeFile(film, 'x');
  // 视频流 30fps、音频流每包 1024 采样，在文件里交错出现：混在一起按 1/15360 审，音频包就成了重复或倒退
  const video = [0, 1, 2, 3, 4].map((i) => ({ stream_index: 0, pts: i * 512, dts: i * 512, duration: 512 }));
  const audio = [0, 1, 2, 3].map((i) => ({ stream_index: 1, pts: i * 1024, dts: i * 1024, duration: 1024 }));
  const packets = video.flatMap((p, i) => (audio[i] ? [p, audio[i]] : [p]));
  assert.equal(auditPacketTimestamps({ timeBase: '1/15360', packets }).verdict, 'fail', '样本前提：不筛流的混合包确实会被判红');
  const seen = [];
  const feed = (stdout) => async (bin, args) => { seen.push(args); return { stdout, stderr: '' }; };
  const doc = JSON.stringify({ streams: [{ index: 0, time_base: '1/15360' }, { index: 1, time_base: '1/48000' }], packets });
  const r = await probePacketTimestamps(film, { root, run: feed(doc) });
  assert.ok(passes(r), r.message);
  assert.equal(r.metrics.packets, 5);
  assert.equal(r.metrics.durationSec, '1/6');
  assert.equal(seen[0][seen[0].indexOf('-select_streams') + 1], 'v:0');
  assert.ok(seen[0].includes('stream=index,time_base:packet=stream_index,pts,dts,duration'));
  assert.equal(seen[0].at(-1), await fs.realpath(film));
  // 选音频流：按包上的 stream_index 筛
  const a = await probePacketTimestamps(film, { root, run: feed(JSON.stringify({ streams: [{ index: 1, time_base: '1/48000' }, { index: 0, time_base: '1/15360' }], packets })), stream: 'a:0' });
  assert.ok(passes(a), a.message);
  assert.equal(a.metrics.packets, 4);
  assert.equal(seen[1][seen[1].indexOf('-select_streams') + 1], 'a:0');
  // 包上没有 stream_index 或流上没有 index 时不筛（旧版 ffprobe 的输出照样能审）
  const bare = { streams: [{ time_base: '1/15360' }], packets: video.map((p) => ({ pts: p.pts, dts: p.dts, duration: p.duration })) };
  assert.ok(passes(await probePacketTimestamps(film, { root, run: feed(JSON.stringify(bare)) })));
  const noIndex = { streams: [{ index: 0, time_base: '1/15360' }], packets: bare.packets };
  assert.ok(passes(await probePacketTimestamps(film, { root, run: feed(JSON.stringify(noIndex)) })));
  // 选不到流、或筛完一个包都不剩：fail-closed
  assert.ok(failsWith('PROBE_FAILED')(await probePacketTimestamps(film, { root, run: feed('{"streams": [], "packets": []}'), stream: 'a:9' })));
  assert.ok(failsWith('EMPTY_INPUT')(await probePacketTimestamps(film, { root, run: feed(JSON.stringify({ streams: [{ index: 7, time_base: '1/15360' }], packets })) })));
});

test('Codex P2 回归：fmt 块长度不足、任意截断或头翻转的 WAV 字节都返回裁决而不抛异常', () => {
  const head = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVEfmt ')]);
  // RIFF 声明长度如实写，让样本走到 fmt 长度校验这一步（声明长度本身不对的由 RIFF 用例负责）
  const honest = (buf) => { buf.writeUInt32LE(buf.length - 8, 4); return buf; };
  const samples = [honest(Buffer.concat([head, Buffer.from([0, 0, 0, 0])])), honest(Buffer.concat([head, Buffer.from([8, 0, 0, 0]), Buffer.alloc(8)]))];
  for (const [i, buf] of samples.entries()) {
    let r;
    assert.doesNotThrow(() => { r = auditMonoWav(buf); }, `样本 ${i} 不得抛异常`);
    assert.ok(failsWith('CORRUPT_INPUT', /fmt 块长度不足/)(r), r.message);
  }
  const shapes = [wav({ frames: 40 }), wav({ frames: 40, bits: 8 }), wav({ frames: 40, bits: 24 }), wav({ frames: 40, bits: 32 }), wav({ frames: 40, bits: 32, format: 3 }), wav({ frames: 40, bits: 64, format: 3 }), wav({ frames: 40, extensible: true })];
  let truncated = 0;
  let flipped = 0;
  let seed = 20261229;
  const next = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff);
  const verdictOf = (buf, label) => {
    let r;
    assert.doesNotThrow(() => { r = auditMonoWav(buf); }, `${label} 不得抛异常`);
    assert.ok(r && typeof r.verdict === 'string', `${label} 必须返回裁决对象`);
    assert.ok(r.verdict === 'pass' ? r.code === null && r.ok === true : typeof r.code === 'string' && r.code.length > 0 && r.ok === false, `${label} 的 verdict 与 code 不自洽：${JSON.stringify(r)}`);
    return r;
  };
  for (const full of shapes) {
    // 逐字节截断：少一个字节都判损坏，绝不抛 RangeError
    for (let n = 0; n < full.length; n++) {
      assert.ok(failsWith('CORRUPT_INPUT')(verdictOf(full.subarray(0, n), `截到 ${n} 字节`)), `截到 ${n} 字节应判损坏`);
      truncated += 1;
    }
    // 头部任意一个字节翻转：仍要给出裁决
    for (let k = 0; k < 300; k++) {
      const mutated = Buffer.from(full);
      mutated[next() % 48] = next() & 0xff;
      verdictOf(mutated, `第 ${k} 次翻转`);
      flipped += 1;
    }
    assert.ok(passes(verdictOf(full, '完整文件')), '完整文件应通过');
  }
  assert.equal(truncated, shapes.reduce((n, s) => n + s.length, 0));
  assert.equal(flipped, shapes.length * 300);
});

test('Codex P2 回归：失败的硬门禁项 code 为空串、空白或不是字符串时，汇总裁决仍是失败', () => {
  const stamp = { size: 3, mtimeMs: 1 };
  for (const code of ['', '   ', null, undefined, 0, false, {}, []]) {
    const r = deliveryVerdict({ artifact: stamp, checks: [{ id: 'gate', enforced: true, verdict: 'fail', code }] }, stamp);
    assert.ok(failsWith('INVALID_INPUT', /gate 未通过/)(r), `code=${JSON.stringify(code) ?? String(code)} 必须仍是失败：${JSON.stringify(r)}`);
  }
  const kept = deliveryVerdict({ artifact: stamp, checks: [{ id: 'gate', enforced: true, verdict: 'fail', code: 'SOME_OTHER_GATE_CODE' }] }, stamp);
  assert.equal(kept.code, 'SOME_OTHER_GATE_CODE', '别的门禁给的 code 原样带出');
  assert.match(kept.message, /gate 未通过/);
});

test('复核 P1-1：ffprobe 入口强制 root 围栏，缺 root、.. 穿越、符号链接逃逸一律 PATH_ESCAPE 且绝不执行 ffprobe', async (t) => {
  const base = await tmp(t);
  const root = path.join(base, 'film');
  await fs.mkdir(path.join(root, 'out'), { recursive: true });
  const film = path.join(root, 'out', 'final.mp4');
  const outside = path.join(base, 'outside.mp4');
  await fs.writeFile(film, 'x');
  await fs.writeFile(outside, 'x');
  const document = JSON.stringify({ streams: [{ index: 0, time_base: '1/15360' }], packets: [{ stream_index: 0, pts: 0 }, { stream_index: 0, pts: 512 }] });
  let ran = 0;
  const seen = [];
  const run = async (bin, args) => { ran += 1; seen.push(args); return { stdout: document, stderr: '' }; };
  const escape = failsWith('PATH_ESCAPE');
  // 缺 root：没传、空串、空白
  for (const rootOpt of [undefined, '', '   ']) {
    const r = await probePacketTimestamps(film, { run, ...(rootOpt === undefined ? {} : { root: rootOpt }) });
    assert.ok(failsWith('PATH_ESCAPE', /必须传 root/)(r), `root=${JSON.stringify(rootOpt)} 应在碰文件系统之前就按缺 root 拒绝：${JSON.stringify(r)}`);
  }
  // .. 穿越：拼出围栏的相对写法，以及直接给围栏外的绝对路径
  assert.ok(escape(await probePacketTimestamps(path.join(root, 'out', '..', '..', 'outside.mp4'), { root, run })), '.. 穿越');
  assert.ok(escape(await probePacketTimestamps(outside, { root, run })), '围栏外的绝对路径');
  // 符号链接逃逸：围栏里的文件名或目录名指向围栏外
  if (await symlinkOrSkip(outside, path.join(root, 'out', 'alias.mp4'), 'file')) {
    assert.ok(escape(await probePacketTimestamps(path.join(root, 'out', 'alias.mp4'), { root, run })), '符号链接指向围栏外的文件');
  }
  if (await symlinkOrSkip(base, path.join(root, 'escape'), 'dir')) {
    assert.ok(escape(await probePacketTimestamps(path.join(root, 'escape', 'outside.mp4'), { root, run })), '符号链接目录指向围栏外');
  }
  // 围栏目录不存在：围栏立不住，同样不放行
  assert.ok(escape(await probePacketTimestamps(film, { root: path.join(base, 'no-root'), run })), 'root 不存在');
  assert.equal(ran, 0, '以上任何一种都不得把路径交给 ffprobe');
  assert.deepEqual(seen, []);
  // 对照：同一份产物在合法围栏内放行，ffprobe 拿到的是解析后的真实路径
  const ok = await probePacketTimestamps(film, { root, run });
  assert.ok(passes(ok), ok.message);
  assert.equal(ran, 1);
  assert.equal(seen[0].at(-1), await fs.realpath(film));
  assert.equal(path.isAbsolute(seen[0].at(-1)), true);
  // 产物经符号链接进来但真实位置仍在围栏内：按真实路径比对，正常放行
  if (await symlinkOrSkip(film, path.join(root, 'out', 'inside-link.mp4'), 'file')) {
    ran = 0;
    const viaLink = await probePacketTimestamps(path.join(root, 'out', 'inside-link.mp4'), { root, run });
    assert.ok(passes(viaLink), viaLink.message);
    assert.equal(ran, 1);
    assert.equal(seen.at(-1).at(-1), await fs.realpath(film));
  }
});

test('复核 P1-2：RIFF 声明长度与 fmt 的 blockAlign 不自洽一律判损坏；奇数块的补齐字节按边界处理', () => {
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
  const chunk = (id, payload) => Buffer.concat([Buffer.from(id, 'latin1'), u32(payload.length), payload, Buffer.alloc(payload.length & 1)]);
  const riff = (riffSize, ...chunks) => Buffer.concat([Buffer.from('RIFF'), u32(riffSize), Buffer.from('WAVE'), ...chunks]);
  const decode = (...parts) => auditMonoWav(riff(...parts));
  const plain = wav({ frames: 4 });
  const fmtChunk = plain.subarray(12, 36); // 'fmt ' + 16 字节
  const dataChunk = plain.subarray(36); // 'data' + 16 字节
  const honest = 4 + fmtChunk.length + dataChunk.length;
  assert.ok(passes(decode(honest, fmtChunk, dataChunk)), '样本前提：如实声明长度的文件应通过');
  // riffSize：至少装得下 WAVE 四字节，且不得超出文件现有字节；后面的块只在声明范围内算数
  for (const [riffSize, label] of [[4, '只有 WAVE 四字节'], [3, '连 WAVE 都装不下'], [0, '为 0'], [honest - 25, '没盖住 data 块'], [honest - 8, '停在 data 头之前'], [99999999, '超出文件现有字节'], [0xffffffff, '溢出成负数也不行']]) {
    assert.ok(failsWith('CORRUPT_INPUT')(decode(riffSize, fmtChunk, dataChunk)), `riffSize=${riffSize}（${label}）应判损坏`);
  }
  assert.ok(failsWith('CORRUPT_INPUT', /缺 fmt 或 data 块/)(decode(4, fmtChunk, dataChunk)), 'riffSize=4：声明范围里一个块都没有');
  assert.ok(failsWith('CORRUPT_INPUT', /RIFF/)(decode(99999999, fmtChunk, dataChunk)), 'riffSize=99999999：截断的容器');
  assert.ok(failsWith('CORRUPT_INPUT', /RIFF/)(decode(3, fmtChunk, dataChunk)), 'riffSize=3：连 WAVE 四字节都装不下');
  assert.ok(failsWith('CORRUPT_INPUT', /RIFF/)(decode(0, fmtChunk, dataChunk)), 'riffSize=0');
  // 声明范围之外的块不算数：data 块被挪到声明长度之外，就当没有 data
  assert.ok(failsWith('CORRUPT_INPUT')(auditMonoWav(Buffer.concat([riff(honest - dataChunk.length, fmtChunk), dataChunk]))), '声明长度之外的 data 块不得被采纳');
  // 声明长度短于文件（后面挂着元数据尾巴）：只认声明范围内的块，照样能解
  const tail = Buffer.concat([riff(honest, fmtChunk, dataChunk), Buffer.from('ID3 garbage')]);
  assert.ok(passes(auditMonoWav(tail)), '声明长度之后的多余字节不参与解析');
  // blockAlign 必须等于 channels × bits/8
  for (const [value, label] of [[0, '为 0'], [5, '多 1'], [3, '少 1'], [0xffff, '乱填']]) {
    const buf = Buffer.from(plain);
    buf.writeUInt16LE(value, 32);
    const r = auditMonoWav(buf);
    assert.ok(failsWith('CORRUPT_INPUT', /blockAlign/)(r), `blockAlign=${value}（${label}）应判损坏：${r.message}`);
  }
  // 多声道、24 位、浮点、8 位单声道：blockAlign 恰为 channels × bits/8 才放行，加一就判损坏
  for (const shape of [{ channels: 3, bits: 24 }, { channels: 2, bits: 64, format: 3 }, { channels: 1, bits: 8 }, { channels: 5, bits: 32 }]) {
    const buf = wav({ frames: 3, ...shape });
    assert.ok(passes(auditMonoWav(buf)), `channels=${shape.channels} bits=${shape.bits} 应通过`);
    buf.writeUInt16LE(shape.channels * shape.bits / 8 + 1, 32);
    assert.ok(failsWith('CORRUPT_INPUT', /blockAlign/)(auditMonoWav(buf)), `channels=${shape.channels} bits=${shape.bits} 的 blockAlign 加一`);
  }
  // 奇数长度的块后面跟一个补齐字节：下一个块从偶数偏移开始，照常解析；声明长度不含这个尾巴上的补齐字节也认
  const junk = chunk('JUNK', Buffer.from([1, 2, 3]));
  assert.equal(junk.length, 12);
  assert.ok(passes(decode(4 + fmtChunk.length + junk.length + dataChunk.length, fmtChunk, junk, dataChunk)), '奇数块已补齐');
  const oddData = chunk('data', Buffer.from([1, 2, 3]));
  assert.ok(failsWith('CORRUPT_INPUT')(decode(4 + fmtChunk.length + oddData.length, fmtChunk, oddData)), '奇数块已补齐但 data 不是整帧');
  // 末尾是奇数长度的 data 块且恰好是整帧（3 声道 × 24 位，一帧 9 字节）：补齐字节在声明长度之外也认，不补也认
  const wide = wav({ channels: 3, bits: 24, frames: 1 });
  const oddFrame = Buffer.concat([Buffer.from('data'), u32(9), Buffer.alloc(9)]);
  assert.ok(passes(decode(4 + 24 + oddFrame.length, wide.subarray(12, 36), oddFrame)), '末尾奇数块没有补齐字节');
  assert.ok(passes(auditMonoWav(Buffer.concat([riff(4 + 24 + oddFrame.length, wide.subarray(12, 36), oddFrame), Buffer.alloc(1)]))), '末尾奇数块的补齐字节落在声明长度之外');
  // 少了补齐字节：下一个块的 id 错位，认不出来就判损坏，绝不错位解读
  const unpadded = decode(4 + fmtChunk.length + 11 + dataChunk.length, fmtChunk, Buffer.concat([Buffer.from('JUNK'), u32(3), Buffer.from([1, 2, 3])]), dataChunk);
  assert.ok(failsWith('CORRUPT_INPUT')(unpadded), '奇数块没补齐');
});
