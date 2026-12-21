// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// tools/blender-farm 新增模块测试：
//   1) 同构流式极速模式（HTJ2K / 单上下文 GPU OIDN / float32 OCIO dither=0）与 A/B 避坑护栏（含负向必红）
//   2) stream_pipeline.py：OpenEXR 文件头校验、float32 OCIO dither 拦截、流式有序编码、中途失败清理与尾延迟
//   3) 7 类 Fail-Closed 负样本门禁测试（7/7 FAIL-CLOSED PASS，打印真实样本分母）
//   4) cli.mjs --profile streaming 端到端集成（默认 heterogeneous 100% 向后兼容）
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolvePython, pythonEnv } from '../../env/py.mjs';
import {
  ALLOWED_STREAM_CODECS,
  FORBIDDEN_LOSSY_CODECS,
  STREAM_PROFILE_DEFAULTS,
  buildStreamBlenderConfig,
  computeTailLatencySec,
  isHomogeneousPool,
  resolveStreamOverlap,
  validateStreamProfile,
} from '../stream-profile.mjs';
import {
  NEGATIVE_GATE_CLASSES,
  checkCorruptOrIllegalExr,
  checkMidRunNonzeroExit,
  checkMissingArtifactOrFrame,
  checkMissingRuntimeOrGpu,
  checkMustPassPresent,
  checkStaleResidue,
  checkZeroSamplesOrAllSkipped,
  evaluateNegativeGates,
  inspectExrBuffer,
  resolveWithinRoot,
} from '../negative-gates.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FARM_DIR = path.resolve(HERE, '..');
const CLI = path.join(FARM_DIR, 'cli.mjs');
const STREAM_PY = path.join(FARM_DIR, 'stream_pipeline.py');

/** 构造最小合法 OpenEXR 二进制（含真实 dataWindow、offset table 与 chunk 载荷；支持负测注入坏版本/标志/重复属性/垃圾尾/越界偏移/截断块）。 */
const TEST_LPC = { 0: 1, 1: 1, 2: 1, 3: 16, 5: 16, 4: 32, 6: 32, 7: 32, 8: 32, 11: 128, 9: 256, 10: 256 };
function makeExrHeader({ width = 16, height = 9, codecByte = 11 /* HTJ2K32 */, channels = ['R', 'G', 'B'], version = 2, flags = 0, dupCompression = false, includeBody = true, bodyOverride = null, corruptOffset = null, declaredChunkSize = 4 } = {}) {
  const hdr = Buffer.alloc(8);
  Buffer.from([0x76, 0x2f, 0x31, 0x01]).copy(hdr, 0);
  hdr.writeUInt32LE((version & 0xff) | (flags & ~0xff), 4);
  const parts = [hdr];
  const attr = (name, type, payload) => {
    const len = Buffer.alloc(4);
    len.writeInt32LE(payload.length, 0);
    parts.push(Buffer.from(`${name}\0${type}\0`, 'latin1'), len, payload);
  };
  const dw = Buffer.alloc(16);
  dw.writeInt32LE(0, 0);
  dw.writeInt32LE(0, 4);
  dw.writeInt32LE(width - 1, 8);
  dw.writeInt32LE(height - 1, 12);
  attr('dataWindow', 'box2i', dw);
  attr('compression', 'compression', Buffer.from([codecByte]));
  if (dupCompression) attr('compression', 'compression', Buffer.from([3 /* ZIP */]));
  const chChunks = [];
  for (const ch of channels) {
    const meta = Buffer.alloc(16);
    meta.writeInt32LE(1, 0); // HALF
    meta.writeInt32LE(1, 8); // xSampling
    meta.writeInt32LE(1, 12); // ySampling
    chChunks.push(Buffer.from(`${ch}\0`, 'utf8'), meta);
  }
  chChunks.push(Buffer.from([0]));
  attr('channels', 'chlist', Buffer.concat(chChunks));
  parts.push(Buffer.from([0])); // end of header
  if (bodyOverride !== null) {
    parts.push(bodyOverride);
  } else if (includeBody) {
    const isTiled = Boolean(flags & 0x200), lpc = TEST_LPC[codecByte] ?? 1;
    const chunkCount = isTiled ? 1 : Math.ceil(height / lpc), chunkHdr = isTiled ? 20 : 8;
    const headerLen = Buffer.concat(parts).length, tableEnd = headerLen + chunkCount * 8;
    const offTable = Buffer.alloc(chunkCount * 8), chunks = [];
    let cursor = tableEnd;
    for (let i = 0; i < chunkCount; i++) {
      offTable.writeBigUInt64LE(corruptOffset !== null && i === 0 ? corruptOffset : BigInt(cursor), i * 8);
      const ch = Buffer.alloc(chunkHdr);
      if (isTiled) ch.writeUInt32LE(declaredChunkSize, 16);
      else { ch.writeInt32LE(i * lpc, 0); ch.writeUInt32LE(declaredChunkSize, 4); }
      const data = Buffer.from([1, 2, 3, 4]);
      chunks.push(ch, data);
      cursor += chunkHdr + data.length;
    }
    parts.push(offTable, ...chunks);
  }
  return Buffer.concat(parts);
}

function makeTmp(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bm-farm-stream-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ───────────────────────── 1. 流式同构极速配置与 A/B 避坑护栏 ─────────────────────────

test('stream-profile：默认值对齐实测红利且无损编码列表正确', () => {
  assert.equal(STREAM_PROFILE_DEFAULTS.exrCodec, 'HTJ2K');
  assert.equal(STREAM_PROFILE_DEFAULTS.colorDepth, 16);
  assert.equal(STREAM_PROFILE_DEFAULTS.persistentData, true);
  assert.equal(STREAM_PROFILE_DEFAULTS.singleContextGpuOidn, true);
  assert.equal(STREAM_PROFILE_DEFAULTS.ocioFloat32, true);
  assert.equal(STREAM_PROFILE_DEFAULTS.ditherIntensity, 0.0);
  assert.equal(STREAM_PROFILE_DEFAULTS.volumeBiased, false);
  assert.equal(STREAM_PROFILE_DEFAULTS.useLightTree, true);
  assert.equal(STREAM_PROFILE_DEFAULTS.denoiser, 'OIDN');
  assert.equal(STREAM_PROFILE_DEFAULTS.denoiseQuality, 'HIGH');
  assert.equal(STREAM_PROFILE_DEFAULTS.denoisePrefilter, 'ACCURATE');
  assert.deepEqual(ALLOWED_STREAM_CODECS, ['HTJ2K', 'PIZ', 'ZIP']);
  assert.deepEqual(FORBIDDEN_LOSSY_CODECS, ['DWAA', 'DWAB']);

  const ok = validateStreamProfile({});
  assert.equal(ok.ok, true);
  assert.equal(ok.profile.useTextureCache, false, '纯程序化默认关纹理缓存');
  const withTex = validateStreamProfile({ hasExternalImageTextures: true });
  assert.equal(withTex.profile.useTextureCache, true, '带外部贴图场景默认开纹理缓存');

  const cfg = buildStreamBlenderConfig({ exrCodec: 'PIZ' });
  assert.equal(cfg.use_persistent_data, true);
  assert.equal(cfg.exr_codec, 'PIZ');
  assert.equal(cfg.denoising_use_gpu, true);
  assert.equal(cfg.dither_intensity, 0);
  assert.equal(cfg.denoising_input_passes, 'RGB_ALBEDO_NORMAL');
});

test('stream-profile：同构后端池自动归零 overlap，异构池保留 overlap', () => {
  const optixPool = [{ id: 'a', backend: 'OPTIX' }, { id: 'b', backend: 'optix' }];
  const mixedPool = [{ id: 'a', backend: 'OPTIX' }, { id: 'b', backend: 'HIP-RT' }];
  const unknownPool = [{ id: 'a', backend: 'UNKNOWN' }, { id: 'b', backend: 'UNKNOWN' }];
  assert.equal(isHomogeneousPool(optixPool), true);
  assert.equal(isHomogeneousPool(mixedPool), false);
  assert.equal(isHomogeneousPool(unknownPool), false);
  assert.equal(resolveStreamOverlap(optixPool, 4), 0);
  assert.equal(resolveStreamOverlap(mixedPool, 4), 4);
  assert.equal(resolveStreamOverlap(unknownPool, 3), 3);
  assert.throws(() => resolveStreamOverlap(optixPool, -1), e => e.code === 'usage.bad-overlap');
});

test('stream-profile（负向必红）：A/B 避坑护栏严格拒收 DWAA/DWAB、volumeBiased、lightTree=false、OPTIX 降噪、dither>0、无贴图开缓存', () => {
  const badCases = [
    [{ exrCodec: 'DWAA' }, 'exrCodec'],
    [{ exrCodec: 'DWAB', strictQualityGuard: false }, 'exrCodec'], // 即便关 strict 也硬禁有损
    [{ exrCodec: 'B44' }, 'exrCodec'],
    [{ exrCodec: null }, 'exrCodec'],
    [{ exrFormat: 'OPEN_EXR' }, 'exrFormat'],
    [{ colorDepth: 8 }, 'colorDepth'],
    [{ singleContextGpuOidn: false }, 'singleContextGpuOidn'],
    [{ ocioFloat32: false }, 'ocioFloat32'],
    [{ ditherIntensity: 0.5 }, 'ditherIntensity'],
    [{ ditherIntensity: -0.1 }, 'ditherIntensity'],
    [{ hasExternalImageTextures: false, useTextureCache: true }, 'useTextureCache'],
    [{ volumeBiased: true }, 'volumeBiased'],
    [{ volumeBiased: null }, 'volumeBiased'],
    [{ useLightTree: false }, 'useLightTree'],
    [{ denoiser: 'OPTIX' }, 'denoiser'],
    [{ denoiser: null }, 'denoiser'],
    [{ denoiseQuality: 'FAST' }, 'denoiseQuality/Prefilter'],
    [{ denoisePrefilter: 'FAST' }, 'denoiseQuality/Prefilter'],
  ];
  for (const [cfg, expectedField] of badCases) {
    assert.throws(
      () => validateStreamProfile(cfg),
      e => e.code === 'contract.stream-profile' && e.exitCode === 4 && e.data.violations.some(v => v.field === expectedField),
      `应拒收 ${JSON.stringify(cfg)}`,
    );
  }
  assert.throws(() => validateStreamProfile(null), e => e.code === 'contract.stream-profile' && e.exitCode === 4);
  assert.equal(isHomogeneousPool([{ id: 'a', backend: '' }, { id: 'b', backend: '' }]), false);
  assert.equal(computeTailLatencySec(100.0, 100.465), 0.465);
  assert.throws(() => computeTailLatencySec(10.0, 9.0), e => e.code === 'contract.tail-latency');
  assert.throws(() => computeTailLatencySec(-1.0, 2.0), e => e.code === 'contract.tail-latency');
});

// ───────────────────────── 2. 7 类 Fail-Closed 负样本门禁（7/7） ─────────────────────────

test('7 类负样本门禁：每类至少 1–2 个负样本全部 fail-closed 拦截，并输出真实分母 7/7', t => {
  const dir = makeTmp(t);
  const runId = 'run_ok_001';
  const goodDir = path.join(dir, 'good');
  const staleDir = path.join(dir, 'stale');
  fs.mkdirSync(goodDir, { recursive: true });
  fs.mkdirSync(staleDir, { recursive: true });

  const goodMp4 = path.join(goodDir, `${runId}_final.mp4`);
  fs.writeFileSync(goodMp4, Buffer.alloc(64, 1));
  const goodExr = path.join(goodDir, `${runId}_f0000.exr`);
  fs.writeFileSync(goodExr, makeExrHeader({ codecByte: 11, channels: ['R', 'G', 'B'] }));

  const validInput = {
    artifact: { rootDir: goodDir, expectedFrom: 0, expectedTo: 4, frames: [0, 1, 2, 3], mp4Path: goodMp4 },
    samples: { totalSamples: 192, passed: 192, skipped: 0, failed: 0 },
    runtime: { requiredTools: ['blender', 'ffmpeg', 'oiiotool'], probeTool: () => true, backends: ['OPTIX'] },
    residue: { dir: goodDir, expectedRunId: runId },
    rubric: { reference: '高定布料光泽顺滑', mustPass: [{ metric: 'psnrDb', threshold: 38, actual: 41.533 }] },
    exr: { filePath: goodExr, requiredChannels: ['R', 'G', 'B'] },
    process: { exitCode: 0, stage: 'encode' },
  };
  const allPass = evaluateNegativeGates(validInput);
  assert.equal(allPass.ok, true);
  assert.equal(allPass.denominator, 7);
  assert.equal(allPass.passed, 7);
  assert.equal(allPass.failed, 0);
  assert.equal(allPass.exitCode, 0);

  // 逐类负样本验证（全部返回 ok:false 与非 0 exitCode）
  const classResults = {};

  // 1) missing_artifact_or_frame：192 帧缺第 77 帧 + 重复帧 + 越界帧 + 非整数帧 + 缺 MP4 + symlink 逃逸
  const f192 = Array.from({ length: 192 }, (_, i) => i).filter(i => i !== 77);
  const g1a = checkMissingArtifactOrFrame({ rootDir: goodDir, expectedFrom: 0, expectedTo: 192, frames: f192, mp4Path: goodMp4 });
  const g1b = checkMissingArtifactOrFrame({ rootDir: goodDir, expectedFrom: 0, expectedTo: 2, frames: [0, 1], mp4Path: path.join(goodDir, 'nope.mp4') });
  const g1c = checkMissingArtifactOrFrame({ rootDir: path.join(dir, 'no_such_root'), expectedFrom: 0, expectedTo: 2, frames: [0, 1], mp4Path: 'out.mp4' });
  const g1Dup = checkMissingArtifactOrFrame({ rootDir: goodDir, expectedFrom: 0, expectedTo: 2, frames: [0, 0, 1], mp4Path: goodMp4 });
  const g1OobHi = checkMissingArtifactOrFrame({ rootDir: goodDir, expectedFrom: 0, expectedTo: 2, frames: [0, 1, 2], mp4Path: goodMp4 });
  const g1OobLo = checkMissingArtifactOrFrame({ rootDir: goodDir, expectedFrom: 0, expectedTo: 2, frames: [-1, 0, 1], mp4Path: goodMp4 });
  const g1Float = checkMissingArtifactOrFrame({ rootDir: goodDir, expectedFrom: 0, expectedTo: 2, frames: [0, 1.5, 1], mp4Path: goodMp4 });
  const g1Str = checkMissingArtifactOrFrame({ rootDir: goodDir, expectedFrom: 0, expectedTo: 2, frames: [0, '1', 1], mp4Path: goodMp4 });
  const g1NonArr = checkMissingArtifactOrFrame({ rootDir: goodDir, expectedFrom: 0, expectedTo: 2, frames: '0,1', mp4Path: goodMp4 });
  const outsideFile = path.join(dir, 'outside.mp4');
  fs.writeFileSync(outsideFile, Buffer.alloc(16, 2));
  const linkMp4 = path.join(goodDir, `${runId}_escape.mp4`);
  let g1EscapeOk = true;
  if (process.platform !== 'win32') {
    fs.symlinkSync(outsideFile, linkMp4);
    assert.equal(resolveWithinRoot(goodDir, linkMp4).ok, false);
    g1EscapeOk = !checkMissingArtifactOrFrame({ rootDir: goodDir, expectedFrom: 0, expectedTo: 2, frames: [0, 1], mp4Path: linkMp4 }).ok;
    fs.unlinkSync(linkMp4);
  }
  const g1FrameGuards = !g1Dup.ok && g1Dup.exitCode === 4 && g1Dup.details.reason === 'duplicate_frame_record' && g1Dup.details.duplicates.includes(0)
    && !g1OobHi.ok && g1OobHi.exitCode === 4 && g1OobHi.details.reason === 'out_of_range_frame_record'
    && !g1OobLo.ok && g1OobLo.exitCode === 4 && g1OobLo.details.reason === 'out_of_range_frame_record'
    && !g1Float.ok && g1Float.exitCode === 4 && g1Float.details.reason === 'invalid_frame_record'
    && !g1Str.ok && g1Str.exitCode === 4 && g1Str.details.reason === 'invalid_frame_record'
    && !g1NonArr.ok && g1NonArr.exitCode === 4 && g1NonArr.details.reason === 'invalid_frame_record';
  // P1-3 补充：不可读 MP4（chmod 000 非 root 或 EACCES）必须由 openSync fail-closed 拒收
  let g1UnreadableOk = true;
  if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
    const lockedMp4 = path.join(goodDir, `${runId}_locked.mp4`);
    fs.writeFileSync(lockedMp4, Buffer.alloc(64, 1));
    fs.chmodSync(lockedMp4, 0o000);
    t.after(() => { if (fs.existsSync(lockedMp4)) fs.chmodSync(lockedMp4, 0o600); });
    const g1Locked = checkMissingArtifactOrFrame({ rootDir: goodDir, expectedFrom: 0, expectedTo: 2, frames: [0, 1], mp4Path: lockedMp4 });
    g1UnreadableOk = !g1Locked.ok && g1Locked.exitCode === 4 && g1Locked.details.reason === 'unreadable_mp4';
    fs.chmodSync(lockedMp4, 0o600);
    fs.unlinkSync(lockedMp4);
  }
  classResults.missing_artifact_or_frame = !g1a.ok && g1a.exitCode !== 0 && g1a.details.missing.includes(77) && !g1b.ok && g1b.exitCode !== 0 && !g1c.ok && g1c.exitCode === 4 && g1FrameGuards && g1EscapeOk && g1UnreadableOk;

  // 2) all_tests_skipped_or_zero_samples：0 样本 + 全部 skipped + 计数器不守恒 + 负数/小数/非安全整数
  const g2a = checkZeroSamplesOrAllSkipped({ totalSamples: 0, passed: 0, skipped: 0 });
  const g2b = checkZeroSamplesOrAllSkipped({ totalSamples: 10, passed: 0, skipped: 10 });
  const g2Unaccounted = checkZeroSamplesOrAllSkipped({ totalSamples: 100, passed: 1, skipped: 0, failed: 0 });
  const g2Over = checkZeroSamplesOrAllSkipped({ totalSamples: 10, passed: 8, skipped: 3, failed: 0 });
  const g2FailOver = checkZeroSamplesOrAllSkipped({ totalSamples: 10, passed: 10, skipped: 0, failed: 1 });
  const g2BadCounters = [
    { totalSamples: 10, passed: 11, skipped: -1, failed: 0 },
    { totalSamples: 10, passed: 10, skipped: 0, failed: -1 },
    { totalSamples: 10, passed: 9.5, skipped: 0.5, failed: 0 },
    { totalSamples: 10.5, passed: 10.5, skipped: 0, failed: 0 },
    { totalSamples: -1, passed: 0, skipped: 0, failed: 0 },
    { totalSamples: Number.MAX_SAFE_INTEGER + 2, passed: Number.MAX_SAFE_INTEGER + 2, skipped: 0, failed: 0 },
    { totalSamples: 10, passed: '10', skipped: 0, failed: 0 },
  ].map(c => checkZeroSamplesOrAllSkipped(c));
  const g2Guards = !g2Unaccounted.ok && g2Unaccounted.exitCode === 4 && g2Unaccounted.details.reason === 'inconsistent_sample_counters'
    && !g2Over.ok && g2Over.exitCode === 4 && g2Over.details.reason === 'inconsistent_sample_counters'
    && !g2FailOver.ok && g2FailOver.exitCode === 4 && g2FailOver.details.reason === 'inconsistent_sample_counters'
    && g2BadCounters.every(r => !r.ok && r.exitCode === 4 && r.details.reason === 'invalid_sample_counter');
  classResults.all_tests_skipped_or_zero_samples = !g2a.ok && g2a.exitCode !== 0 && !g2b.ok && g2b.exitCode !== 0 && g2Guards;

  // 3) missing_runtime_or_gpu：缺工具 + 无可用后端 + P1-5 占位符拒绝与大小写规范化
  const g3a = checkMissingRuntimeOrGpu({ requiredTools: ['blender', 'ffmpeg', 'oiiotool'], probeTool: t => t !== 'oiiotool', backends: ['OPTIX'] });
  const g3b = checkMissingRuntimeOrGpu({ requiredTools: ['blender'], probeTool: () => true, backends: [] });
  const g3Placeholders = checkMissingRuntimeOrGpu({ requiredTools: ['blender'], probeTool: () => true, backends: ['unknown', ' none ', 'NULL', 'N/A', 'undefined', 'disabled', ''] });
  const g3Norm = checkMissingRuntimeOrGpu({ requiredTools: ['blender'], probeTool: () => true, backends: [' optix ', 'none'] });
  classResults.missing_runtime_or_gpu = !g3a.ok && g3a.exitCode === 3 && !g3b.ok && g3b.exitCode === 3
    && !g3Placeholders.ok && g3Placeholders.exitCode === 3
    && g3Norm.ok && g3Norm.details.backends.length === 1 && g3Norm.details.backends[0] === 'OPTIX';

  // 4) stale_residue：残留旧 run_id + P1-3 精确边界（run_1 拦截 run_10/run_1_dryrun）+ checkpoint/state + fingerprint + 不可读目录
  fs.writeFileSync(path.join(staleDir, `${runId}_f0000.exr`), makeExrHeader());
  fs.writeFileSync(path.join(staleDir, 'run_old_999_f0001.exr'), makeExrHeader());
  const g4a = checkStaleResidue({ dir: staleDir, expectedRunId: runId });
  const g4b = checkStaleResidue({ dir: path.join(dir, 'missing_dir'), expectedRunId: runId });
  const prefixDir = path.join(dir, 'prefix_collision');
  fs.mkdirSync(prefixDir, { recursive: true });
  fs.writeFileSync(path.join(prefixDir, 'run_1_f0000.exr'), makeExrHeader());
  fs.writeFileSync(path.join(prefixDir, 'run_10_f0000.exr'), makeExrHeader());
  fs.writeFileSync(path.join(prefixDir, 'run_1_dryrun_f0000.exr'), makeExrHeader());
  const g4Prefix = checkStaleResidue({ dir: prefixDir, expectedRunId: 'run_1' });
  const ckptDir = path.join(dir, 'ckpt_stale');
  fs.mkdirSync(ckptDir, { recursive: true });
  fs.writeFileSync(path.join(ckptDir, 'run_1_f0000.exr'), makeExrHeader());
  fs.writeFileSync(path.join(ckptDir, 'old.ckpt'), 'stale');
  fs.writeFileSync(path.join(ckptDir, 'checkpoint_old.json'), '{}');
  fs.writeFileSync(path.join(ckptDir, 'state_prev.tmp'), 'stale');
  const g4Ckpt = checkStaleResidue({ dir: ckptDir, expectedRunId: 'run_1' });
  const fpDir = path.join(dir, 'fp_check');
  fs.mkdirSync(fpDir, { recursive: true });
  fs.writeFileSync(path.join(fpDir, 'run_1_checkpoint.json'), JSON.stringify({ runId: 'run_1', fingerprint: 'fp_old' }));
  const g4FpBad = checkStaleResidue({ dir: fpDir, expectedRunId: 'run_1', expectedFingerprint: 'fp_new' });
  fs.writeFileSync(path.join(fpDir, 'run_1_checkpoint.json'), JSON.stringify({ runId: 'run_1', fingerprint: 'fp_new' }));
  const g4FpOk = checkStaleResidue({ dir: fpDir, expectedRunId: 'run_1', expectedFingerprint: 'fp_new' });
  let g4UnreadableOk = true;
  if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
    const lockedDir = path.join(dir, 'locked_sub');
    fs.mkdirSync(path.join(lockedDir, 'secret'), { recursive: true });
    fs.chmodSync(path.join(lockedDir, 'secret'), 0o000);
    t.after(() => { if (fs.existsSync(path.join(lockedDir, 'secret'))) fs.chmodSync(path.join(lockedDir, 'secret'), 0o700); });
    const g4Locked = checkStaleResidue({ dir: lockedDir, expectedRunId: 'run_1' });
    g4UnreadableOk = !g4Locked.ok && g4Locked.details.reason === 'unreadable_artifact_dir';
    fs.chmodSync(path.join(lockedDir, 'secret'), 0o700);
  }
  classResults.stale_residue = !g4a.ok && g4a.details.stale.includes('run_old_999_f0001.exr') && !g4b.ok
    && !g4Prefix.ok && g4Prefix.details.stale.includes('run_10_f0000.exr') && g4Prefix.details.stale.includes('run_1_dryrun_f0000.exr')
    && !g4Ckpt.ok && g4Ckpt.details.stale.includes('old.ckpt') && g4Ckpt.details.stale.includes('checkpoint_old.json') && g4Ckpt.details.stale.includes('state_prev.tmp')
    && !g4FpBad.ok && g4FpOk.ok && g4UnreadableOk;

  // 5) reference_only_missing_must_pass：仅 reference 文字，缺 mustPass、未达阈值 + P1-1 硬拒审美/VLM/reference 混入与 totalScore
  const g5a = checkMustPassPresent({ reference: '看起来不错，高级感强' });
  const g5b = checkMustPassPresent({ mustPass: [{ metric: 'psnrDb', threshold: 38, actual: NaN }] });
  const g5Below = checkMustPassPresent({ mustPass: [{ metric: 'psnrDb', threshold: 38, actual: 35.2 }] });
  const g5LeFail = checkMustPassPresent({ mustPass: [{ metric: 'tailSec', op: '<=', threshold: 0.5, actual: 0.8 }] });
  const g5LePass = checkMustPassPresent({ mustPass: [{ metric: 'tailSec', lane: 'must_pass', op: '<=', threshold: 0.5, actual: 0.465 }] });
  const g5GtEq = checkMustPassPresent({ mustPass: [{ metric: 'psnrDb', op: '>', threshold: 38, actual: 38 }] });
  const g5LtEq = checkMustPassPresent({ mustPass: [{ metric: 'tailSec', op: '<', threshold: 0.5, actual: 0.5 }] });
  const g5BadOp = checkMustPassPresent({ mustPass: [{ metric: 'psnrDb', op: 'toString', threshold: 38, actual: 40 }] });
  const g5EqOp = checkMustPassPresent({ mustPass: [{ metric: 'psnrDb', op: '==', threshold: 38, actual: 38 }] });
  const g5RefMixCases = [
    { totalScore: 95, mustPass: [{ metric: 'psnrDb', threshold: 38, actual: 42 }] },
    { combinedScore: 95, mustPass: [{ metric: 'psnrDb', threshold: 38, actual: 42 }] },
    { mixReferenceIntoMustPass: true, mustPass: [{ metric: 'psnrDb', threshold: 38, actual: 42 }] },
    { mustPass: [{ metric: 'criticScore', threshold: 8, actual: 9.5 }] },
    { mustPass: [{ metric: 'aesthetic_quality', threshold: 8, actual: 9.5 }] },
    { mustPass: [{ metric: 'vlmScore', threshold: 8, actual: 9.5 }] },
    { mustPass: [{ metric: 'dream_critic_l5', threshold: 8, actual: 9.5 }] },
    { mustPass: [{ metric: 'beauty_rank', threshold: 8, actual: 9.5 }] },
    { mustPass: [{ metric: 'subjective', threshold: 8, actual: 9.5 }] },
    { mustPass: [{ metric: 'blind_score', threshold: 8, actual: 9.5 }] },
    { mustPass: [{ metric: 'psnrDb', lane: 'reference', threshold: 38, actual: 42 }] },
    { mustPass: [{ metric: 'psnrDb', kind: 'reference_only', threshold: 38, actual: 42 }] },
    { mustPass: [{ metric: 'psnrDb', lane: 'other_lane', threshold: 38, actual: 42 }] },
  ].map(r => checkMustPassPresent(r));
  classResults.reference_only_missing_must_pass = !g5a.ok && g5a.exitCode !== 0 && !g5b.ok && g5b.exitCode !== 0
    && !g5Below.ok && g5Below.exitCode === 4 && g5Below.details.reason === 'must_pass_threshold_failed' && g5Below.message.includes('psnrDb')
    && !g5LeFail.ok && g5LePass.ok && !g5GtEq.ok && !g5LtEq.ok
    && !g5BadOp.ok && g5BadOp.details.reason === 'invalid_metric_op'
    && !g5EqOp.ok && g5EqOp.details.reason === 'invalid_metric_op'
    && g5RefMixCases.every(r => !r.ok && r.exitCode === 4);

  // 6) corrupt_or_illegal_exr：截断 + DWAA/DWAB/PXR24 + 缺通道 + P1-4 version/flags/重复属性/空载荷 + P1-2 rootDir 防逃逸
  const badMagic = path.join(dir, 'bad.exr');
  fs.writeFileSync(badMagic, Buffer.from('not-an-exr-file-bytes'));
  const dwaaExr = path.join(dir, 'dwaa.exr');
  fs.writeFileSync(dwaaExr, makeExrHeader({ codecByte: 8 /* DWAA */ }));
  const pxr24Exr = path.join(dir, 'pxr24.exr');
  fs.writeFileSync(pxr24Exr, makeExrHeader({ codecByte: 5 /* PXR24 */ }));
  const missingChExr = path.join(dir, 'no_normal.exr');
  fs.writeFileSync(missingChExr, makeExrHeader({ codecByte: 11, channels: ['R', 'G'] }));
  const g6a = checkCorruptOrIllegalExr({ filePath: badMagic });
  const g6b = checkCorruptOrIllegalExr({ filePath: dwaaExr });
  const g6c = checkCorruptOrIllegalExr({ filePath: missingChExr, requiredChannels: ['R', 'G', 'B'] });
  const g6d = inspectExrBuffer(makeExrHeader({ codecByte: 9 /* DWAB */ }));
  const g6Pxr = checkCorruptOrIllegalExr({ filePath: pxr24Exr });
  const g6AllowLossy = inspectExrBuffer(makeExrHeader({ codecByte: 5 /* PXR24 */ }), { forbidLossy: false });
  const g6Unknown = inspectExrBuffer(makeExrHeader({ codecByte: 99 }), { forbidLossy: false });
  const g6BadVer = inspectExrBuffer(makeExrHeader({ version: 1 }));
  const g6BadFlags = inspectExrBuffer(makeExrHeader({ flags: 0x8000 }));
  const g6BadCombo = inspectExrBuffer(makeExrHeader({ flags: 0x1200 }));
  const g6DupAttr = inspectExrBuffer(makeExrHeader({ dupCompression: true }));
  const g6EmptyBody = inspectExrBuffer(makeExrHeader({ includeBody: false }));
  const g6OneByteGarbage = inspectExrBuffer(makeExrHeader({ bodyOverride: Buffer.from([0x7f]) }));
  const g6BadOffset = inspectExrBuffer(makeExrHeader({ corruptOffset: 999999n }));
  const g6ZeroOffset = inspectExrBuffer(makeExrHeader({ corruptOffset: 0n }));
  const g6TruncChunk = inspectExrBuffer(makeExrHeader({ declaredChunkSize: 1024 }));
  const g6ZeroChunk = inspectExrBuffer(makeExrHeader({ declaredChunkSize: 0 }));
  const g6MultiChunkOk = inspectExrBuffer(makeExrHeader({ width: 8, height: 4, codecByte: 0 /* NONE -> 4 chunks */ }));
  const outsideExr = path.join(dir, 'outside_valid.exr');
  fs.writeFileSync(outsideExr, makeExrHeader({ codecByte: 11 }));
  const g6RootEscape = checkCorruptOrIllegalExr({ rootDir: goodDir, filePath: outsideExr });
  const g6RootOk = checkCorruptOrIllegalExr({ rootDir: goodDir, filePath: goodExr });
  classResults.corrupt_or_illegal_exr = !g6a.ok && !g6b.ok && g6b.details.reason.includes('DWAA') && !g6c.ok && !g6d.ok
    && !g6Pxr.ok && g6Pxr.details.reason === 'forbidden-lossy-codec:PXR24'
    && g6AllowLossy.ok && g6AllowLossy.codec === 'PXR24' && !g6Unknown.ok
    && !g6BadVer.ok && !g6BadFlags.ok && !g6BadCombo.ok
    && !g6DupAttr.ok && g6DupAttr.reason === 'duplicate-attr:compression'
    && !g6EmptyBody.ok && g6EmptyBody.reason === 'incomplete-header-or-empty-body'
    && !g6OneByteGarbage.ok && g6OneByteGarbage.reason === 'truncated-offset-table'
    && !g6BadOffset.ok && g6BadOffset.reason === 'invalid-chunk-offset'
    && !g6ZeroOffset.ok && g6ZeroOffset.reason === 'invalid-chunk-offset'
    && !g6TruncChunk.ok && g6TruncChunk.reason === 'truncated-chunk-payload'
    && !g6ZeroChunk.ok && g6ZeroChunk.reason === 'truncated-chunk-payload'
    && g6MultiChunkOk.ok && g6MultiChunkOk.codec === 'NONE'
    && !g6RootEscape.ok && g6RootOk.ok;

  // 7) mid_run_nonzero_exit：非 0 退出 / 信号中止 / 超时
  const g7a = checkMidRunNonzeroExit({ exitCode: 137, stage: 'render' });
  const g7b = checkMidRunNonzeroExit({ exitCode: 0, signal: 'SIGKILL', stage: 'encode' });
  const g7c = checkMidRunNonzeroExit({ exitCode: 0, timedOut: true, stage: 'denoise' });
  classResults.mid_run_nonzero_exit = !g7a.ok && !g7b.ok && !g7c.ok && g7c.exitCode === 124;

  // 汇总校验：严格 7/7
  const passedClasses = NEGATIVE_GATE_CLASSES.filter(k => classResults[k] === true);
  assert.equal(NEGATIVE_GATE_CLASSES.length, 7);
  assert.equal(passedClasses.length, 7, `负样本拦截未满 7/7：${JSON.stringify(classResults)}`);

  // 总入口 evaluateNegativeGates 遇到任意失败必返 ok:false & exitCode:4
  const combinedFail = evaluateNegativeGates({ ...validInput, rubric: { reference: 'only prose' } });
  assert.equal(combinedFail.ok, false);
  assert.equal(combinedFail.denominator, 7);
  assert.equal(combinedFail.failed, 1);
  assert.equal(combinedFail.exitCode, 4);

  const dupFrameCombined = evaluateNegativeGates({ ...validInput, artifact: { ...validInput.artifact, expectedTo: 2, frames: [0, 0, 1] } });
  assert.equal(dupFrameCombined.ok, false);
  assert.equal(dupFrameCombined.exitCode, 4);
  const badSumCombined = evaluateNegativeGates({ ...validInput, samples: { totalSamples: 100, passed: 1, skipped: 0, failed: 0 } });
  assert.equal(badSumCombined.ok, false);
  assert.equal(badSumCombined.exitCode, 4);
  const belowThresholdCombined = evaluateNegativeGates({ ...validInput, rubric: { mustPass: [{ metric: 'psnrDb', threshold: 38, actual: 37.9 }] } });
  assert.equal(belowThresholdCombined.ok, false);
  assert.equal(belowThresholdCombined.exitCode, 4);

  // 2b) 多层 EXR 通道匹配回归：合法多层放行，跨层拼凑与真缺通道必红拒收（含 evaluateNegativeGates）
  const mlCombinedExr = path.join(goodDir, `${runId}_ml_combined.exr`);
  const mlShortExr = path.join(goodDir, `${runId}_ml_short.exr`);
  const mlAlbedoExr = path.join(goodDir, `${runId}_ml_albedo.exr`);
  const mlCrossLayerExr = path.join(dir, 'ml_cross_layer.exr');
  const mlPartialCrossExr = path.join(dir, 'ml_partial_cross.exr');
  const mlMissingBExr = path.join(dir, 'ml_missing_b.exr');
  const mlDepthOnlyExr = path.join(dir, 'ml_depth_only.exr');
  fs.writeFileSync(mlCombinedExr, makeExrHeader({ codecByte: 11, channels: ['ViewLayer.Combined.R', 'ViewLayer.Combined.G', 'ViewLayer.Combined.B'] }));
  fs.writeFileSync(mlShortExr, makeExrHeader({ codecByte: 11, channels: ['Combined.R', 'Combined.G', 'Combined.B'] }));
  fs.writeFileSync(mlAlbedoExr, makeExrHeader({ codecByte: 11, channels: ['ViewLayer.Denoising Albedo.R', 'ViewLayer.Denoising Albedo.G', 'ViewLayer.Denoising Albedo.B'] }));
  fs.writeFileSync(mlCrossLayerExr, makeExrHeader({ codecByte: 11, channels: ['A.R', 'B.G', 'B.B'] }));
  fs.writeFileSync(mlPartialCrossExr, makeExrHeader({ codecByte: 11, channels: ['ViewLayer.Combined.R', 'ViewLayer.Combined.G', 'ViewLayer.Other.B'] }));
  fs.writeFileSync(mlMissingBExr, makeExrHeader({ codecByte: 11, channels: ['ViewLayer.Combined.R', 'ViewLayer.Combined.G'] }));
  fs.writeFileSync(mlDepthOnlyExr, makeExrHeader({ codecByte: 11, channels: ['ViewLayer.Depth.Z'] }));

  assert.equal(checkCorruptOrIllegalExr({ filePath: mlCombinedExr }).ok, true);
  assert.equal(checkCorruptOrIllegalExr({ filePath: mlShortExr }).ok, true);
  assert.equal(checkCorruptOrIllegalExr({ filePath: mlAlbedoExr }).ok, true);
  assert.equal(checkCorruptOrIllegalExr({ filePath: mlCombinedExr, requiredChannels: ['Combined.R', 'Combined.G', 'Combined.B'] }).ok, true);
  const evalMlOk = evaluateNegativeGates({ ...validInput, exr: { filePath: mlCombinedExr } });
  assert.equal(evalMlOk.ok, true);
  assert.equal(evalMlOk.exitCode, 0);

  for (const badExrPath of [mlCrossLayerExr, mlPartialCrossExr, mlMissingBExr, mlDepthOnlyExr]) {
    const rSingle = checkCorruptOrIllegalExr({ filePath: badExrPath });
    assert.equal(rSingle.ok, false, `应拒收 ${path.basename(badExrPath)}`);
    assert.equal(rSingle.exitCode, 4);
    assert.match(rSingle.details.reason, /^missing-channels:/);
    const rEval = evaluateNegativeGates({ ...validInput, exr: { filePath: badExrPath } });
    assert.equal(rEval.ok, false, `evaluateNegativeGates 应拒收 ${path.basename(badExrPath)}`);
    assert.equal(rEval.exitCode, 4);
  }
  const crossQual = inspectExrBuffer(makeExrHeader({ codecByte: 11, channels: ['LayerA.Combined.R', 'LayerB.Combined.G', 'LayerB.Combined.B'] }), {
    requiredChannels: ['Combined.R', 'Combined.G', 'Combined.B'],
  });
  assert.equal(crossQual.ok, false);

  // 2c) 外部非法输入（null/array/非字符串/目录/悬空软链）全部 fail-closed 不抛异常
  assert.equal(evaluateNegativeGates(null).ok, false);
  assert.equal(evaluateNegativeGates([]).ok, false);
  for (const fn of [checkMissingArtifactOrFrame, checkZeroSamplesOrAllSkipped, checkMissingRuntimeOrGpu, checkStaleResidue, checkMustPassPresent, checkCorruptOrIllegalExr, checkMidRunNonzeroExit]) {
    assert.equal(fn(null).ok, false);
    assert.equal(fn([]).ok, false);
  }
  assert.equal(checkCorruptOrIllegalExr({ filePath: goodDir }).ok, false);
  assert.equal(checkStaleResidue({ dir: goodMp4, expectedRunId: runId }).ok, false);
  assert.equal(checkMissingRuntimeOrGpu({ requiredTools: [], probeTool: () => true, backends: ['OPTIX'] }).ok, false);
  assert.equal(resolveWithinRoot(goodDir, null).ok, false);
  if (process.platform !== 'win32') {
    const danglingLink = path.join(goodDir, `${runId}_dangling.mp4`);
    fs.symlinkSync(path.join(dir, 'nonexistent_outside.mp4'), danglingLink);
    assert.equal(resolveWithinRoot(goodDir, danglingLink).ok, false);
    fs.unlinkSync(danglingLink);
    const subEscape = path.join(goodDir, 'sub_escape');
    fs.symlinkSync(dir, subEscape);
    assert.equal(resolveWithinRoot(goodDir, path.join(subEscape, 'future.mp4')).ok, false);
    fs.unlinkSync(subEscape);
    // P1-2：悬空中间父目录软链必须逐段 lstat 拦截
    const danglingParent = path.join(goodDir, 'dangling_parent');
    fs.symlinkSync(path.join(dir, 'no_such_outside_dir'), danglingParent);
    assert.equal(resolveWithinRoot(goodDir, path.join(danglingParent, 'nonexistent.exr')).ok, false);
    assert.equal(checkCorruptOrIllegalExr({ rootDir: goodDir, filePath: path.join(danglingParent, 'nonexistent.exr') }).ok, false);
    fs.unlinkSync(danglingParent);
  }
});

// ───────────────────────── 3. cli.mjs --profile streaming 集成 ─────────────────────────

test('cli.mjs --profile streaming：同构池自动归零 overlap，validate-contract 拦截 DWAA', t => {
  const dir = makeTmp(t);
  const fleet = path.join(dir, 'fleet.json');
  fs.writeFileSync(fleet, JSON.stringify({
    nodes: [
      { id: 'n1', backend: 'OPTIX', spf: 1.5 },
      { id: 'n2', backend: 'OPTIX', spf: 1.5 },
    ],
  }));
  const planRes = spawnSync(process.execPath, [CLI, 'plan', '--from', '0', '--to', '20', '--fleet', fleet, '--overlap', '3', '--profile', 'streaming', '--json'], { encoding: 'utf8' });
  assert.equal(planRes.status, 0, planRes.stderr);
  const planEnv = JSON.parse(planRes.stdout);
  assert.equal(planEnv.data.overlap, 0, '同构 OPTIX 池 overlap 自动归零');
  assert.ok(planEnv.data.shards.every(s => s.overlap === 0));

  const badContract = path.join(dir, 'bad-stream.json');
  fs.writeFileSync(badContract, JSON.stringify({ exrCodec: 'DWAA', volumeBiased: true }));
  const badRes = spawnSync(process.execPath, [CLI, 'validate-contract', '--config', badContract, '--profile', 'streaming', '--json'], { encoding: 'utf8' });
  assert.equal(badRes.status, 4);
  const badEnv = JSON.parse(badRes.stdout);
  assert.equal(badEnv.error.code, 'contract.stream-profile');

  const okContract = path.join(dir, 'ok-stream.json');
  fs.writeFileSync(okContract, JSON.stringify({ exrCodec: 'HTJ2K', hasExternalImageTextures: false }));
  const okRes = spawnSync(process.execPath, [CLI, 'validate-contract', '--config', okContract, '--profile', 'streaming', '--json'], { encoding: 'utf8' });
  assert.equal(okRes.status, 0, okRes.stderr);

  const nullWrapped = path.join(dir, 'null-wrapped.json');
  fs.writeFileSync(nullWrapped, JSON.stringify({ contract: null }));
  const nullWrappedRes = spawnSync(process.execPath, [CLI, 'validate-contract', '--config', nullWrapped, '--profile', 'streaming', '--json'], { encoding: 'utf8' });
  assert.equal(nullWrappedRes.status, 4);
});

// ───────────────────────── 4. stream_pipeline.py（mock ffmpeg，无 GPU 可测） ─────────────────────────

const py = await resolvePython({});
const PY_SKIP = py.ok ? false : `没有可用 Python：${py.error}`;

test('stream_pipeline.py：EXR 头校验、dither 阻断、有序流式编码、尾延迟与非 0 退出清理', { skip: PY_SKIP }, t => {
  const dir = makeTmp(t);
  const f0 = path.join(dir, 'f0000.exr');
  const f1 = path.join(dir, 'f0001.exr');
  const dwaa = path.join(dir, 'dwaa.exr');
  const pxr24 = path.join(dir, 'pxr24.exr');
  const big0 = path.join(dir, 'big0.exr');
  const badVer = path.join(dir, 'bad_ver.exr');
  const badFlags = path.join(dir, 'bad_flags.exr');
  const dupAttr = path.join(dir, 'dup_attr.exr');
  const emptyBody = path.join(dir, 'empty_body.exr');
  const oneByteTail = path.join(dir, 'one_byte_tail.exr');
  const badOffset = path.join(dir, 'bad_offset.exr');
  const truncChunk = path.join(dir, 'trunc_chunk.exr');
  const multiChunkOk = path.join(dir, 'multi_chunk_ok.exr');
  fs.writeFileSync(badVer, makeExrHeader({ width: 8, height: 4, version: 1 }));
  fs.writeFileSync(badFlags, makeExrHeader({ width: 8, height: 4, flags: 0x8000 }));
  fs.writeFileSync(dupAttr, makeExrHeader({ width: 8, height: 4, dupCompression: true }));
  fs.writeFileSync(emptyBody, makeExrHeader({ width: 8, height: 4, includeBody: false }));
  fs.writeFileSync(oneByteTail, makeExrHeader({ width: 8, height: 4, bodyOverride: Buffer.from([0x7f]) }));
  fs.writeFileSync(badOffset, makeExrHeader({ width: 8, height: 4, corruptOffset: 999999n }));
  fs.writeFileSync(truncChunk, makeExrHeader({ width: 8, height: 4, declaredChunkSize: 1024 }));
  fs.writeFileSync(multiChunkOk, makeExrHeader({ width: 8, height: 4, codecByte: 0 }));
  const mlCombined = path.join(dir, 'ml_combined.exr');
  const mlShort = path.join(dir, 'ml_short.exr');
  const mlAlbedo = path.join(dir, 'ml_albedo.exr');
  const mlMissingB = path.join(dir, 'ml_missing_b.exr');
  const mlMixed = path.join(dir, 'ml_mixed.exr');
  const mlDepth = path.join(dir, 'ml_depth.exr');
  fs.writeFileSync(f0, makeExrHeader({ width: 8, height: 4, codecByte: 11 }));
  fs.writeFileSync(f1, makeExrHeader({ width: 8, height: 4, codecByte: 4 }));
  fs.writeFileSync(dwaa, makeExrHeader({ width: 8, height: 4, codecByte: 8 }));
  fs.writeFileSync(pxr24, makeExrHeader({ width: 8, height: 4, codecByte: 5 }));
  fs.writeFileSync(big0, makeExrHeader({ width: 64, height: 42, codecByte: 11 }));
  fs.writeFileSync(mlCombined, makeExrHeader({ width: 8, height: 4, codecByte: 11, channels: ['ViewLayer.Combined.R', 'ViewLayer.Combined.G', 'ViewLayer.Combined.B'] }));
  fs.writeFileSync(mlShort, makeExrHeader({ width: 8, height: 4, codecByte: 11, channels: ['Combined.R', 'Combined.G', 'Combined.B'] }));
  fs.writeFileSync(mlAlbedo, makeExrHeader({ width: 8, height: 4, codecByte: 11, channels: ['ViewLayer.Denoising Albedo.R', 'ViewLayer.Denoising Albedo.G', 'ViewLayer.Denoising Albedo.B'] }));
  fs.writeFileSync(mlMissingB, makeExrHeader({ width: 8, height: 4, codecByte: 11, channels: ['ViewLayer.Combined.R', 'ViewLayer.Combined.G'] }));
  fs.writeFileSync(mlMixed, makeExrHeader({ width: 8, height: 4, codecByte: 11, channels: ['ViewLayer.Combined.R', 'ViewLayer.Combined.G', 'ViewLayer.Other.B'] }));
  fs.writeFileSync(mlDepth, makeExrHeader({ width: 8, height: 4, codecByte: 11, channels: ['ViewLayer.Depth.Z'] }));

  const script = `
import importlib.util, io, json, os, struct, subprocess, sys, types
spec = importlib.util.spec_from_file_location("sp", sys.argv[1])
sp = importlib.util.module_from_spec(spec); spec.loader.exec_module(sp)
f0, f1, dwaa, pxr24, big0, out_dir, ml_c, ml_s, ml_a, ml_mb, ml_mx, ml_d, bad_ver, bad_flags, dup_attr, empty_body, one_byte_tail, bad_offset, trunc_chunk, multi_chunk_ok = sys.argv[2:22]

# 合法 HTJ2K32 + PIZ + NONE 多块 + Blender 多层通道名放行
h0 = sp.inspect_exr_header(f0)
assert h0["codec"] == "HTJ2K32" and (h0["width"], h0["height"]) == (8, 4)
assert sp.inspect_exr_header(multi_chunk_ok)["codec"] == "NONE"
assert sp.inspect_exr_header(ml_c)["codec"] == "HTJ2K32"
assert sp.inspect_exr_header(ml_s)["codec"] == "HTJ2K32"
assert sp.inspect_exr_header(ml_a)["codec"] == "HTJ2K32"

# 多层缺通道 / 跨层 / 仅深度 / DWAA / PXR24 / 坏版本/非法标志/重复属性/空载荷/1字节垃圾/越界偏移/截断块 必红 fail-closed
for bad_exr in (ml_mb, ml_mx, ml_d, dwaa, pxr24, bad_ver, bad_flags, dup_attr, empty_body, one_byte_tail, bad_offset, trunc_chunk):
    try:
        sp.inspect_exr_header(bad_exr); raise AssertionError(f"must fail: {bad_exr}")
    except sp.PipelineError as e:
        assert e.code == "corrupt_or_illegal_exr"

# P1-4：chmod 000 不可读 EXR 必须映射为 PipelineError('corrupt_or_illegal_exr') 而非裸抛 PermissionError
if os.name != "nt" and hasattr(os, "geteuid") and os.geteuid() != 0:
    unreadable_exr = os.path.join(out_dir, "unreadable.exr")
    with open(unreadable_exr, "wb") as fh: fh.write(open(f0, "rb").read())
    os.chmod(unreadable_exr, 0o000)
    try:
        sp.inspect_exr_header(unreadable_exr); raise AssertionError("chmod 000 EXR must fail")
    except sp.PipelineError as e:
        assert e.code == "corrupt_or_illegal_exr"
    finally:
        os.chmod(unreadable_exr, 0o600)

# P1-2：inspect_exr_header root_dir 隔离（越界 + 目标软链 + 父目录软链）与软链父目录不删外部文件
safe_root = os.path.join(out_dir, "safe_root")
outside_dir = os.path.join(out_dir, "outside_dir")
os.makedirs(safe_root, exist_ok=True); os.makedirs(outside_dir, exist_ok=True)
inside_exr = os.path.join(safe_root, "in.exr")
with open(inside_exr, "wb") as fh: fh.write(open(f0, "rb").read())
assert sp.inspect_exr_header(inside_exr, root_dir=safe_root)["codec"] == "HTJ2K32"
try:
    sp.inspect_exr_header(f0, root_dir=safe_root); raise AssertionError("outside root_dir must fail")
except sp.PipelineError as e:
    assert e.code == "corrupt_or_illegal_exr"
if hasattr(os, "symlink"):
    exr_link = os.path.join(safe_root, "link.exr")
    os.symlink(inside_exr, exr_link)
    try:
        sp.inspect_exr_header(exr_link, root_dir=safe_root); raise AssertionError("symlink EXR must fail")
    except sp.PipelineError as e:
        assert e.code == "corrupt_or_illegal_exr"
    os.unlink(exr_link)
    victim = os.path.join(outside_dir, "victim.mp4")
    with open(victim, "wb") as fh: fh.write(b"must-not-be-deleted")
    parent_link = os.path.join(safe_root, "escape_parent")
    os.symlink(outside_dir, parent_link)
    try:
        sp.run_streaming_pipeline([{"frame": 0, "path": inside_exr}], os.path.join(parent_link, "victim.mp4"), root_dir=safe_root, decode_fn=lambda i, h: bytes(192), transform_fn=lambda x: x, popen_fn=lambda *a, **k: None)
        raise AssertionError("symlink parent must refuse delete & write")
    except sp.PipelineError:
        pass
    assert os.path.isfile(victim) and open(victim, "rb").read() == b"must-not-be-deleted"
    os.unlink(parent_link)
    # Windows 8.3 短路径前缀映射模拟（root_dir=短路径别名，realpath 展开为长路径）：合法文件放行，内部软链依然拦截
    short_alias_root = os.path.join(out_dir, "RUNNER~1_alias")
    os.symlink(safe_root, short_alias_root)
    try:
        assert sp.inspect_exr_header(os.path.join(short_alias_root, "in.exr"), root_dir=short_alias_root)["codec"] == "HTJ2K32"
        assert sp.inspect_exr_header(inside_exr, root_dir=short_alias_root)["codec"] == "HTJ2K32"
        os.symlink(inside_exr, exr_link)
        try:
            sp.inspect_exr_header(os.path.join(short_alias_root, "link.exr"), root_dir=short_alias_root)
            raise AssertionError("symlink under short-path root must still fail")
        except sp.PipelineError as e:
            assert e.code == "corrupt_or_illegal_exr"
        finally:
            os.unlink(exr_link)
    finally:
        os.unlink(short_alias_root)

# dither != 0.0 必须拒绝
try:
    sp.apply_ocio_float32(b"abc", dither_intensity=0.25, transform_fn=lambda x: x); raise AssertionError("dither must fail")
except sp.PipelineError as e:
    assert e.code == "contract.dither-nonzero"

# apply_ocio_float32：校验非默认 look 真正应用到 OCIO LookTransform + GroupTransform
ocio_log = {}
fake_ocio = types.ModuleType("PyOpenColorIO")
fake_ocio.ROLE_SCENE_LINEAR = "scene_linear"
class _FakeDVT:
    def setSrc(self, s): ocio_log["dvt_src"] = s
    def setDisplay(self, d): ocio_log["display"] = d
    def setView(self, v): ocio_log["view"] = v
    def setLooksBypass(self, b): ocio_log["bypass"] = b
class _FakeLT:
    def setSrc(self, s): ocio_log["lt_src"] = s
    def setDst(self, d): ocio_log["lt_dst"] = d
    def setLooks(self, l): ocio_log["look"] = l
class _FakeGrp:
    def __init__(self): self.items = []
    def appendTransform(self, t): self.items.append(t)
class _FakeCPU:
    def applyRGB(self, buf): ocio_log["applied"] = True
class _FakeProc:
    def getDefaultCPUProcessor(self): return _FakeCPU()
class _FakeCfg:
    def getDefaultDisplay(self): return "sRGB"
    def getProcessor(self, tx): ocio_log["tx"] = tx; return _FakeProc()
fake_ocio.DisplayViewTransform = _FakeDVT
fake_ocio.LookTransform = _FakeLT
fake_ocio.GroupTransform = _FakeGrp
fake_ocio.GetCurrentConfig = lambda: _FakeCfg()
sys.modules["PyOpenColorIO"] = fake_ocio
try:
    sp.apply_ocio_float32([0.5, 0.5, 0.5], view_transform="AgX", look="AgX - Punchy")
    assert ocio_log["look"] == "AgX - Punchy" and ocio_log["bypass"] is True and ocio_log["applied"] is True
    assert isinstance(ocio_log["tx"], _FakeGrp) and len(ocio_log["tx"].items) == 2
finally:
    sys.modules.pop("PyOpenColorIO", None)

class FakeStream(io.BytesIO):
    def close(self): super().close()

class FakeProc:
    def __init__(self, cmd, rc=0, write_mp4=True):
        self.cmd, self.returncode, self._rc = cmd, None, rc
        self.stdin, self.stdout, self.stderr = FakeStream(), FakeStream(), FakeStream()
        self._mp4 = cmd[-1]
        self._write_mp4 = write_mp4
        self.killed = False
    def poll(self): return self.returncode
    def kill(self): self.killed = True; self.returncode = -9
    def wait(self):
        if self.returncode is None:
            self.returncode = self._rc
            if self._rc == 0 and self._write_mp4:
                with open(self._mp4, "wb") as fh: fh.write(b"fake-mp4")
        return self.returncode

# 8x4 RGB：rgb48le 字节长度 8*4*6=192，float32 字节长度 8*4*12=384
VALID_RGB48 = bytes(192)
FLOAT_SAMPLES = [-0.5, 0.0, 0.5, 1.0, 1.5] + [0.25] * (8 * 4 * 3 - 5)
VALID_F32_BYTES = struct.pack(f"<{len(FLOAT_SAMPLES)}f", *FLOAT_SAMPLES)

ticks = iter([100.465])
frames = [{"frame": 1, "path": f1, "done_at_sec": 100.0}, {"frame": 0, "path": f0, "done_at_sec": 99.0}]
seen = []
def fake_popen(cmd, **kw):
    p = FakeProc(cmd, rc=0)
    seen.append(p)
    return p

out_ok = os.path.join(out_dir, "ok.mp4")
res = sp.run_streaming_pipeline(
    frames, out_ok, encoder="h264_nvenc", fallback_encoder="libx264",
    encoder_available_fn=lambda name: name == "libx264",
    decode_fn=lambda item, hdr: VALID_F32_BYTES,
    transform_fn=lambda b: b,
    popen_fn=fake_popen, clock_fn=lambda: next(ticks),
)
assert res["ok"] is True and res["encoder"] == "libx264"
assert res["frameCount"] == 2 and res["tail_latency_sec"] == 0.465
assert os.path.isfile(out_ok) and res["codecs"] == ["HTJ2K32", "PIZ"]
assert seen[0].stdin.closed and seen[0].stdout.closed and seen[0].stderr.closed

# float32 -> rgb48le 精确转换（真实子进程接收 stdin，校验 w*h*6 字节长度与像素值）
out_f32 = os.path.join(out_dir, "f32_to_rgb48.mp4")
def real_popen_capture(cmd, **kw):
    mp4 = cmd[-1]
    py_stub = "import sys; open(sys.argv[1], 'wb').write(sys.stdin.buffer.read())"
    return subprocess.Popen([sys.executable, "-c", py_stub, mp4], **kw)
res_f32 = sp.run_streaming_pipeline(
    [{"frame": 0, "path": f0}], out_f32,
    decode_fn=lambda i, h: VALID_F32_BYTES, transform_fn=lambda b: b, popen_fn=real_popen_capture,
)
assert res_f32["ok"] is True
raw_u16 = open(out_f32, "rb").read()
assert len(raw_u16) == 8 * 4 * 6
unpacked = struct.unpack(f"<{8 * 4 * 3}H", raw_u16)
assert unpacked[:5] == (0, 0, 32768, 65535, 65535) and unpacked[5] == 16384

# Python float 序列、预量化 rgb48le 字节透传、以及 P1-6 类 NumPy ndarray（__bool__ 抛 ValueError）均输出精确 w*h*6 字节
out_list = os.path.join(out_dir, "list_to_rgb48.mp4")
sp.run_streaming_pipeline([{"frame": 0, "path": f0}], out_list, decode_fn=lambda i, h: FLOAT_SAMPLES, transform_fn=lambda x: x, popen_fn=real_popen_capture)
assert open(out_list, "rb").read() == raw_u16
out_pass = os.path.join(out_dir, "pass_rgb48.mp4")
sp.run_streaming_pipeline([{"frame": 0, "path": f0}], out_pass, decode_fn=lambda i, h: raw_u16, transform_fn=lambda x: x, popen_fn=real_popen_capture)
assert open(out_pass, "rb").read() == raw_u16

class _AmbiguousDtype:
    kind = "f"
    itemsize = 4
class _AmbiguousArray:
    dtype = _AmbiguousDtype()
    size = len(FLOAT_SAMPLES)
    def __bool__(self): raise ValueError("The truth value of an array with more than one element is ambiguous")
    def tobytes(self): return VALID_F32_BYTES
out_nd = os.path.join(out_dir, "ambiguous_nd.mp4")
sp.run_streaming_pipeline([{"frame": 0, "path": f0}], out_nd, decode_fn=lambda i, h: _AmbiguousArray(), transform_fn=lambda x: x, popen_fn=real_popen_capture)
assert open(out_nd, "rb").read() == raw_u16
try:
    import numpy as np
    arr_f32 = np.asarray(FLOAT_SAMPLES, dtype=np.float32).reshape((4, 8, 3))
    out_np = os.path.join(out_dir, "real_np.mp4")
    sp.run_streaming_pipeline([{"frame": 0, "path": f0}], out_np, decode_fn=lambda i, h: arr_f32, transform_fn=lambda x: x, popen_fn=real_popen_capture)
    assert open(out_np, "rb").read() == raw_u16
except ImportError:
    pass

# 非法字节长度 / NaN 像素 / 缺 decode_fn 必须 fail-closed
for bad_payload in (b"", b"short", struct.pack(f"<{8 * 4 * 3}f", *([float("nan")] + [0.0] * (8 * 4 * 3 - 1)))):
    try:
        sp.run_streaming_pipeline([{"frame": 0, "path": f0}], os.path.join(out_dir, "bad_pix.mp4"), decode_fn=lambda i, h, p=bad_payload: p, transform_fn=lambda x: x, popen_fn=fake_popen)
        raise AssertionError("bad pixel payload must fail")
    except sp.PipelineError as e:
        assert e.code == "corrupt_or_illegal_exr"
try:
    sp.run_streaming_pipeline([{"frame": 0, "path": f0}], os.path.join(out_dir, "no_dec.mp4"), popen_fn=fake_popen)
    raise AssertionError("missing decode_fn must fail")
except sp.PipelineError as e:
    assert e.code == "missing_runtime_or_gpu" and e.exit_code == 3

# 中途非 0 退出必须清理临时文件并抛 mid_run_nonzero_exit
out_fail = os.path.join(out_dir, "fail.mp4")
try:
    sp.run_streaming_pipeline(
        frames, out_fail, decode_fn=lambda i, h: VALID_RGB48, transform_fn=lambda b: b,
        popen_fn=lambda cmd, **kw: FakeProc(cmd, rc=1),
    )
    raise AssertionError("rc=1 must fail")
except sp.PipelineError as e:
    assert e.code == "mid_run_nonzero_exit"
assert not os.path.exists(out_fail)
assert not [n for n in os.listdir(out_dir) if n.endswith(".tmp.mp4")]

# 缺帧（0 -> 2）必须拒绝
try:
    sp.run_streaming_pipeline([{"frame": 0, "path": f0}, {"frame": 2, "path": f1}], os.path.join(out_dir, "gap.mp4"),
                              decode_fn=lambda i, h: VALID_RGB48, transform_fn=lambda b: b, popen_fn=fake_popen)
    raise AssertionError("gap must fail")
except sp.PipelineError as e:
    assert e.code == "missing_artifact_or_frame"

# 真实 subprocess.Popen：往 stderr 连续写出 > 256 KB 日志同时接收流式 stdin 帧数据（64x42 rgb48le），绝不死锁且正常完成编码
out_real = os.path.join(out_dir, "real.mp4")
def real_popen_heavy_stderr(cmd, **kw):
    mp4 = cmd[-1]
    py_stub = (
        "import sys\\n"
        "chunk_log = (b'frame=progress bitrate=9999kbits/s speed=2.0x ' * 8 + b'\\\\n')\\n"
        "total = 0\\n"
        "buf = bytearray()\\n"
        "while True:\\n"
        "    part = sys.stdin.buffer.read(8192)\\n"
        "    if not part: break\\n"
        "    buf.extend(part)\\n"
        "    for _ in range(32):\\n"
        "        sys.stderr.buffer.write(chunk_log)\\n"
        "        total += len(chunk_log)\\n"
        "    sys.stderr.buffer.flush()\\n"
        "while total < 320 * 1024:\\n"
        "    sys.stderr.buffer.write(chunk_log)\\n"
        "    total += len(chunk_log)\\n"
        "sys.stderr.buffer.flush()\\n"
        "open(sys.argv[1], 'wb').write(buf)\\n"
    )
    return subprocess.Popen([sys.executable, "-c", py_stub, mp4], **kw)
many_frames = [{"frame": i, "path": big0} for i in range(24)]
payload_block = b"A" * (64 * 42 * 6)
res_real = sp.run_streaming_pipeline(
    many_frames, out_real, decode_fn=lambda i, h: payload_block,
    transform_fn=lambda b: b, popen_fn=real_popen_heavy_stderr,
)
assert res_real["ok"] is True and os.path.getsize(out_real) == 24 * len(payload_block)

# 真实 subprocess.Popen：大 stderr 输出后非 0 退出 -> 携带 stderr 尾部信息并清理临时文件
out_heavy_fail = os.path.join(out_dir, "heavy_fail.mp4")
def real_popen_heavy_fail(cmd, **kw):
    py_stub = "import sys; sys.stderr.buffer.write(b'X' * 300000 + b'FATAL_ENCODER_MARKER\\\\n'); sys.stderr.buffer.flush(); sys.exit(2)"
    return subprocess.Popen([sys.executable, "-c", py_stub], **kw)
try:
    sp.run_streaming_pipeline(frames, out_heavy_fail, decode_fn=lambda i, h: VALID_RGB48, transform_fn=lambda b: b, popen_fn=real_popen_heavy_fail)
    raise AssertionError("heavy stderr non-zero exit must fail")
except sp.PipelineError as e:
    assert e.code == "mid_run_nonzero_exit" and e.exit_code == 1
assert not os.path.exists(out_heavy_fail)
assert not [n for n in os.listdir(out_dir) if n.endswith(".tmp.mp4")]

# 真实 subprocess.Popen：子进程中途提前退出触发 BrokenPipeError -> 归一 mid_run_nonzero_exit 且无残留
out_real_pipe = os.path.join(out_dir, "real_pipe.mp4")
def real_popen_early_exit(cmd, **kw):
    return subprocess.Popen([sys.executable, "-c", "import sys; sys.exit(1)"], **kw)
try:
    sp.run_streaming_pipeline(many_frames, out_real_pipe, decode_fn=lambda i, h: payload_block, transform_fn=lambda b: b, popen_fn=real_popen_early_exit)
    raise AssertionError("early exit must fail")
except sp.PipelineError as e:
    assert e.code == "mid_run_nonzero_exit" and e.exit_code == 1
assert not os.path.exists(out_real_pipe)
assert not [n for n in os.listdir(out_dir) if n.endswith(".tmp.mp4")]

# 额外 fail-closed 边界：dither=False / fps<=0 / frames=None / done_at_sec<0 / 负 tail_latency_sec / 缺 ffmpeg
for bad_call in (
    lambda: sp.apply_ocio_float32(b"x", dither_intensity=False, transform_fn=lambda b: b),
    lambda: sp.run_streaming_pipeline(frames, os.path.join(out_dir, "bad_fps.mp4"), fps=0, decode_fn=lambda i, h: VALID_RGB48, popen_fn=fake_popen),
    lambda: sp.run_streaming_pipeline(frames, os.path.join(out_dir, "bad_fps2.mp4"), fps=True, decode_fn=lambda i, h: VALID_RGB48, popen_fn=fake_popen),
    lambda: sp.run_streaming_pipeline(None, os.path.join(out_dir, "none.mp4"), decode_fn=lambda i, h: VALID_RGB48, popen_fn=fake_popen),
    lambda: sp.run_streaming_pipeline([{"frame": True, "path": f0}], os.path.join(out_dir, "bool_f.mp4"), decode_fn=lambda i, h: VALID_RGB48, popen_fn=fake_popen),
    lambda: sp.run_streaming_pipeline([{"frame": 0, "path": f0, "done_at_sec": float("nan")}], os.path.join(out_dir, "nan.mp4"), decode_fn=lambda i, h: VALID_RGB48, transform_fn=lambda b: b, popen_fn=fake_popen),
    lambda: sp.run_streaming_pipeline([{"frame": 0, "path": f0, "done_at_sec": -1.0}], os.path.join(out_dir, "neg_ts.mp4"), decode_fn=lambda i, h: VALID_RGB48, transform_fn=lambda b: b, popen_fn=fake_popen),
    lambda: sp.run_streaming_pipeline(frames, os.path.join(out_dir, "no_bin.mp4"), decode_fn=lambda i, h: VALID_RGB48, transform_fn=lambda b: b, popen_fn=lambda *a, **k: (_ for _ in ()).throw(FileNotFoundError("ffmpeg"))),
):
    try:
        bad_call(); raise AssertionError("bad input must raise PipelineError")
    except sp.PipelineError:
        pass

# P1-4 补充：tail_latency < 0 必须在 os.replace 之前拒收，绝不落盘 out_abs 且清理 tmp_mp4
out_neg_tail = os.path.join(out_dir, "neg_tail_no_replace.mp4")
try:
    sp.run_streaming_pipeline(
        [{"frame": 0, "path": f0, "done_at_sec": 200.0}], out_neg_tail,
        decode_fn=lambda i, h: VALID_RGB48, transform_fn=lambda b: b,
        popen_fn=fake_popen, clock_fn=lambda: 100.0,
    )
    raise AssertionError("negative tail_latency must fail")
except sp.PipelineError as e:
    assert e.code == "contract.tail-latency"
assert not os.path.exists(out_neg_tail)
assert not [n for n in os.listdir(out_dir) if n.endswith(".tmp.mp4")]

# P1-4 补充：BaseException（KeyboardInterrupt）中断时必须终止子进程并清理 tmp_mp4，绝不泄漏
out_kbint = os.path.join(out_dir, "kbint.mp4")
kb_procs = []
def kb_popen(cmd, **kw):
    mp4 = cmd[-1]
    p = subprocess.Popen([sys.executable, "-c", "import sys, time; open(sys.argv[1], 'wb').write(b'partial'); time.sleep(30)", mp4], **kw)
    kb_procs.append(p)
    return p
def kb_decode(item, hdr):
    if item["frame"] == 1:
        raise KeyboardInterrupt("simulated ctrl-c")
    return VALID_RGB48
try:
    sp.run_streaming_pipeline(frames, out_kbint, decode_fn=kb_decode, transform_fn=lambda b: b, popen_fn=kb_popen)
    raise AssertionError("KeyboardInterrupt must propagate")
except KeyboardInterrupt:
    pass
assert len(kb_procs) == 1 and kb_procs[0].poll() is not None
assert not os.path.exists(out_kbint)
assert not [n for n in os.listdir(out_dir) if n.endswith(".tmp.mp4")]

# 写入阶段 BrokenPipeError 必须归一为 PipelineError('mid_run_nonzero_exit') 并清理临时文件
out_pipe = os.path.join(out_dir, "pipe.mp4")
class BrokenPipeProc(FakeProc):
    def __init__(self, cmd):
        super().__init__(cmd, rc=1)
        def boom(_): raise BrokenPipeError("pipe closed")
        self.stdin.write = boom
try:
    sp.run_streaming_pipeline(
        frames, out_pipe, decode_fn=lambda i, h: VALID_RGB48, transform_fn=lambda b: b,
        popen_fn=lambda cmd, **kw: BrokenPipeProc(cmd),
    )
    raise AssertionError("BrokenPipeError must convert to PipelineError")
except sp.PipelineError as e:
    assert e.code == "mid_run_nonzero_exit" and e.exit_code == 1
assert not os.path.exists(out_pipe)
assert not [n for n in os.listdir(out_dir) if n.endswith(".tmp.mp4")]

# 多层 EXR 端到端走默认 required_channels 通过
out_ml = os.path.join(out_dir, "ml.mp4")
res_ml = sp.run_streaming_pipeline(
    [{"frame": 0, "path": ml_c}], out_ml, decode_fn=lambda i, h: VALID_RGB48, transform_fn=lambda b: b, popen_fn=fake_popen,
)
assert res_ml["ok"] is True and os.path.isfile(out_ml)

# 复用已存在旧 MP4 且新运行失败时，旧 MP4 必须被清除防止误认通过
out_stale = os.path.join(out_dir, "stale.mp4")
with open(out_stale, "wb") as fh: fh.write(b"old-valid-mp4")
try:
    sp.run_streaming_pipeline(
        frames, out_stale, decode_fn=lambda i, h: VALID_RGB48, transform_fn=lambda b: b,
        popen_fn=lambda cmd, **kw: FakeProc(cmd, rc=1),
    )
    raise AssertionError("stale rerun rc=1 must fail")
except sp.PipelineError as e:
    assert e.code == "mid_run_nonzero_exit"
assert not os.path.exists(out_stale)

# 软链目标场景：只移除旧软链，不删外部目标文件
ext_target = os.path.join(out_dir, "ext_keep.mp4")
with open(ext_target, "wb") as fh: fh.write(b"keep-me")
link_stale = os.path.join(out_dir, "link_stale.mp4")
if hasattr(os, "symlink"):
    os.symlink(ext_target, link_stale)
    try:
        sp.run_streaming_pipeline(
            frames, link_stale, decode_fn=lambda i, h: VALID_RGB48, transform_fn=lambda b: b,
            popen_fn=lambda cmd, **kw: FakeProc(cmd, rc=1),
        )
        raise AssertionError("link rerun rc=1 must fail")
    except sp.PipelineError as e:
        assert e.code == "mid_run_nonzero_exit"
    assert not os.path.lexists(link_stale) and os.path.isfile(ext_target)

print(json.dumps({"ok": True, "tail": res["tail_latency_sec"]}))
`;
  const r = spawnSync(py.cmd, [...py.args, '-B', '-c', script, STREAM_PY, f0, f1, dwaa, pxr24, big0, dir, mlCombined, mlShort, mlAlbedo, mlMissingB, mlMixed, mlDepth, badVer, badFlags, dupAttr, emptyBody, oneByteTail, badOffset, truncChunk, multiChunkOk], {
    env: pythonEnv(process.env),
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(r.status, 0, `${r.stderr}\n${r.stdout}`);
  const out = JSON.parse(r.stdout.trim().split('\n').at(-1));
  assert.equal(out.ok, true);
  assert.equal(out.tail, 0.465);
});
