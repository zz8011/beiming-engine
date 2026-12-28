// 北冥引擎 · ext.gen-video/1.0 & ext.gen-image/1.0 开放插件契约与 L2 必红负测。
// 覆盖 PrevisWorld refClass 机械防呆、retake_budget<=3 熔断、单镜 Shot-CAS 隔离、
// 路径穿越/符号链接逃逸拦截及 ipc-jsonl 子进程往返。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { fsRetryRm } from '../../foundation/atomic-fs.mjs';
import { CoreError } from '../../kernel/errors.mjs';
import { PLUGIN_MANIFEST_FORMAT } from '../plugin-manifest.mjs';
import {
  GEN_IMAGE_BACKEND_ID,
  GEN_IMAGE_CONTRACT_FORMAT,
  GEN_MEDIA_SCHEMA,
  GEN_VIDEO_BACKEND_ID,
  GEN_VIDEO_CONTRACT_FORMAT,
  MAX_GEN_MEDIA_FILE_BYTES,
  VALID_REF_CLASSES,
  buildGenImageRequest,
  buildGenVideoRequest,
  computeGenShotHash,
  hashWorkspaceFileSync,
  validateGenImageRequest,
  validateGenVideoRequest,
} from './contract.mjs';
import {
  createGenMediaAdapter,
  validateGenMediaPluginManifest,
  validateGenMediaResponse,
} from './adapter.mjs';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const SHA_C = 'c'.repeat(64);

const MOCK_WORKER_SRC = `
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.op === 'caps') {
    const id = process.argv[2] || 'ext.gen-video';
    process.stdout.write(JSON.stringify({
      id: msg.id,
      ok: true,
      result: { format: 'caps/1.0', backendId: id, renderMode: 'external', deviceClass: 'gpu', transport: 'ipc-jsonl' },
    }) + '\\n');
    return;
  }
  if (msg.op === 'gen_video' || msg.op === 'gen_image') {
    const { request, shot_hash } = msg.params;
    const isVideo = msg.op === 'gen_video';
    const fault = process.argv[3] || '';
    const relOut = isVideo ? 'out/' + request.shot_id + '.mp4' : 'out/' + request.shot_id + '.png';
    if (request.proxy_video?.path) fs.readFileSync(request.proxy_video.path);
    if (request.reference_pack?.[0]?.path) fs.readFileSync(request.reference_pack[0].path);
    const payload = Buffer.from('rendered:' + request.shot_id + ':' + shot_hash);
    let sha = createHash('sha256').update(payload).digest('hex');
    let bytes = payload.length;
    if (fault !== 'missing') {
      fs.mkdirSync(path.dirname(relOut), { recursive: true });
      fs.writeFileSync(relOut, payload);
    }
    if (fault === 'bad-bytes') bytes = payload.length + 17;
    if (fault === 'bad-sha') sha = '${SHA_C}';
    process.stdout.write(JSON.stringify({
      id: msg.id,
      ok: true,
      result: {
        format: request.format,
        ok: true,
        shot_id: request.shot_id,
        shot_hash,
        artifact: {
          path: fault === 'symlink' ? 'out/escape-out.mp4' : relOut,
          sha256: sha,
          bytes,
          mime: isVideo ? 'video/mp4' : 'image/png',
        },
        meta: { worker: 'mock-stub', cwd: process.cwd() },
      },
    }) + '\\n');
    return;
  }
  if (msg.op === 'close') {
    process.stdout.write(JSON.stringify({ id: msg.id, ok: true, result: { closed: true } }) + '\\n');
    process.exit(0);
  }
});
`;

function validVideoBase(overrides = {}) {
  return {
    format: GEN_VIDEO_CONTRACT_FORMAT,
    shot_id: 'S01_ambient',
    mode: 'i2v',
    ref_class: 'l1_blockout',
    render_tier: 'hybrid_l1_ref',
    target_style: 'photoreal_ambient',
    proxy_video: {
      path: 'proxy/S01_l1.mp4',
      depth_path: 'proxy/S01_depth.mp4',
      normal_path: 'proxy/S01_normal.mp4',
      mask_path: 'proxy/S01_mask.mp4',
      sha256: SHA_A,
    },
    reference_pack: [
      { id: 'ref_env_01', ref_class: 'still_frame', path: 'refs/env_01.png', sha256: SHA_B, role: 'driving_plate' },
    ],
    shot_card: {
      prompt: 'misty mountain ridge at dawn, slow dolly forward',
      camera_motion: 'dolly_in_slow',
      focal_length_mm: 35,
      action: 'clouds drifting across valley',
      duration_sec: 4,
      fps: 24,
      resolution: [1920, 1080],
      seed: 42,
    },
    retake_budget: 3,
    attempt: 1,
    ...overrides,
  };
}

function validImageBase(overrides = {}) {
  return {
    format: GEN_IMAGE_CONTRACT_FORMAT,
    shot_id: 'S01_keyframe',
    mode: 'control_i2i',
    ref_class: 'l1_blockout',
    render_tier: 'hybrid_l1_ref',
    target_style: 'photoreal_ambient',
    reference_pack: [
      { id: 'ref_pal_01', ref_class: 'palette_ref', path: 'refs/palette.png', sha256: SHA_A },
    ],
    shot_card: {
      prompt: 'architectural courtyard dusk light',
      focal_length_mm: 50,
      resolution: [1920, 1080],
      seed: 7,
    },
    retake_budget: 2,
    ...overrides,
  };
}

function expectCoreCode(fn, expectedCode, expectedPath = null) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof CoreError, `期望 CoreError，收到 ${err}`);
    assert.equal(err.code, expectedCode, `期望错误码 ${expectedCode}，收到 ${err.code}: ${err.message}`);
    if (expectedPath !== null) assert.equal(err.path, expectedPath);
    return true;
  });
}

test('L2-1: PrevisWorld refClass 机械防呆 — l3_hero 喂写实空镜 I2V / hybrid_l1_ref 必红拦截且绝不启子进程', async () => {
  assert.equal(VALID_REF_CLASSES.length, 7);
  assert.ok(GEN_MEDIA_SCHEMA.$defs.gen_video_request && GEN_MEDIA_SCHEMA.$defs.gen_image_request);

  const cases = [
    ['顶层 l3_hero + photoreal_ambient I2V', validVideoBase({ ref_class: 'l3_hero', render_tier: undefined }), '/request/ref_class'],
    ['顶层 l3_hero + hybrid_l1_ref', validVideoBase({ ref_class: 'l3_hero', mode: 'v2v', target_style: 'stylized_3d', render_tier: 'hybrid_l1_ref' }), '/request/ref_class'],
    ['顶层 l3_hero + forbid_l3_hero_i2v=true', validVideoBase({ ref_class: 'l3_hero', render_tier: 'webgpu_final', target_style: 'neutral', forbid_l3_hero_i2v: true }), '/request/ref_class'],
    ['reference_pack 藏匿 l3_hero 驱动底图', validVideoBase({
      ref_class: 'l1_blockout',
      reference_pack: [
        { id: 'ok_ref', ref_class: 'still_frame', path: 'refs/ok.png', sha256: SHA_A },
        { id: 'bad_hero', ref_class: 'l3_hero', path: 'refs/hero.png', sha256: SHA_B, role: 'driving_plate' },
      ],
    }), '/request/reference_pack/1/ref_class'],
    ['gen-image hybrid_l1_ref 拦截 l3_hero', validImageBase({ ref_class: 'l3_hero' }), '/request/ref_class'],
  ];
  assert.ok(cases.length > 0, '样本分母不得为 0');

  let spawnCalls = 0;
  const adapter = createGenMediaAdapter({
    id: GEN_VIDEO_BACKEND_ID,
    command: process.execPath,
    spawnFn: () => { spawnCalls++; throw new Error('不应启动子进程'); },
  });

  for (const [label, payload, expectedPath] of cases) {
    if (payload.format === GEN_IMAGE_CONTRACT_FORMAT) {
      expectCoreCode(() => validateGenImageRequest(payload), 'PREVISWORLD_L3_HERO_I2V_FORBIDDEN', expectedPath);
    } else {
      expectCoreCode(() => validateGenVideoRequest(payload), 'PREVISWORLD_L3_HERO_I2V_FORBIDDEN', expectedPath);
      await assert.rejects(
        () => adapter.generate(payload),
        (err) => err instanceof CoreError && err.code === 'PREVISWORLD_L3_HERO_I2V_FORBIDDEN' && err.httpStatus === 422,
        `${label} 必须硬拦截`,
      );
    }
  }
  assert.equal(spawnCalls, 0, '被 PrevisWorld 拦截的请求绝不可派生插件子进程');
  console.log(`[L2-1] PrevisWorld l3_hero block samples=${cases.length}/${cases.length} spawnCalls=${spawnCalls}`);
});

test('L2-2: 正常 l1_blockout / still_frame + reference_pack + retake_budget:3 通过并完成 mock IPC 插件往返', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-gen-media-ipc-'));
  try {
    const workerPath = path.join(tmpDir, 'mock-gen-worker.mjs');
    fs.writeFileSync(workerPath, MOCK_WORKER_SRC, 'utf8');
    fs.mkdirSync(path.join(tmpDir, 'proxy'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'refs'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'out'), { recursive: true });
    const refBytes = Buffer.from('deterministic-still-plate-v1');
    const refSha = createHash('sha256').update(refBytes).digest('hex');
    const proxyBytes = Buffer.from('proxy-l1');
    const proxySha = createHash('sha256').update(proxyBytes).digest('hex');
    fs.writeFileSync(path.join(tmpDir, 'refs', 'env_01.png'), refBytes);
    fs.writeFileSync(path.join(tmpDir, 'proxy', 'S01_l1.mp4'), proxyBytes);
    fs.writeFileSync(path.join(tmpDir, 'proxy', 'S01_depth.mp4'), Buffer.from('depth-v1'));
    fs.writeFileSync(path.join(tmpDir, 'proxy', 'S01_normal.mp4'), Buffer.from('normal-v1'));
    fs.writeFileSync(path.join(tmpDir, 'proxy', 'S01_mask.mp4'), Buffer.from('mask-v1'));

    // plugin-manifest/1.0 子进程隔离清单校验
    const validManifest = validateGenMediaPluginManifest({
      format: PLUGIN_MANIFEST_FORMAT,
      id: 'ext.gen-video-stub',
      version: '1.0.0',
      kind: 'render-backend',
      backendId: GEN_VIDEO_BACKEND_ID,
      license: 'MIT',
      isolation: 'subprocess',
      entry: 'worker.mjs',
      executorDigest: `sha256:${SHA_A}`,
    });
    assert.equal(validManifest.isolation, 'subprocess');
    expectCoreCode(() => validateGenMediaPluginManifest({
      format: PLUGIN_MANIFEST_FORMAT,
      id: 'ext.gen-video-bad',
      version: '1.0.0',
      kind: 'render-backend',
      backendId: GEN_VIDEO_BACKEND_ID,
      license: 'MIT',
      isolation: 'in-process',
      entry: 'worker.mjs',
      executorDigest: `sha256:${SHA_A}`,
    }), 'INVALID_VALUE', '/manifest/isolation');

    const videoReq = buildGenVideoRequest({
      ...validVideoBase({
        ref_class: 'l1_blockout',
        proxy_video: {
          path: 'proxy/S01_l1.mp4',
          depth_path: 'proxy/S01_depth.mp4',
          normal_path: 'proxy/S01_normal.mp4',
          mask_path: 'proxy/S01_mask.mp4',
          sha256: proxySha,
        },
        reference_pack: [{ id: 'ref_env_01', ref_class: 'still_frame', path: 'refs/env_01.png', sha256: refSha }],
      }),
    }, { workspaceRoot: tmpDir, verifyDigests: true });

    const videoAdapter = createGenMediaAdapter({
      id: GEN_VIDEO_BACKEND_ID,
      command: process.execPath,
      args: [workerPath, GEN_VIDEO_BACKEND_ID],
      workspaceRoot: tmpDir,
      timeoutMs: 10_000,
    });
    const videoRes = await videoAdapter.generate(videoReq);
    assert.equal(videoRes.caps.backendId, GEN_VIDEO_BACKEND_ID);
    assert.equal(videoRes.response.ok, true);
    assert.equal(videoRes.response.shot_id, 'S01_ambient');
    assert.equal(videoRes.response.shot_hash, computeGenShotHash(videoReq));
    assert.equal(videoRes.response.artifact.path, 'out/S01_ambient.mp4');

    const imageReq = buildGenImageRequest({
      ...validImageBase({
        ref_class: 'still_frame',
        reference_pack: [{ id: 'ref_env_01', ref_class: 'still_frame', path: 'refs/env_01.png', sha256: refSha }],
      }),
    }, { workspaceRoot: tmpDir, verifyDigests: true });
    const imageAdapter = createGenMediaAdapter({
      id: GEN_IMAGE_BACKEND_ID,
      command: process.execPath,
      args: [workerPath, GEN_IMAGE_BACKEND_ID],
      workspaceRoot: tmpDir,
      timeoutMs: 10_000,
    });
    const imageRes = await imageAdapter.generate(imageReq);
    assert.equal(imageRes.caps.backendId, GEN_IMAGE_BACKEND_ID);
    assert.equal(imageRes.response.format, GEN_IMAGE_CONTRACT_FORMAT);
    assert.equal(imageRes.response.shot_hash, computeGenShotHash(imageReq));
    assert.equal(imageRes.response.artifact.mime, 'image/png');
    console.log('[L2-2] IPC roundtrip samples=2/2 (ext.gen-video/1.0 + ext.gen-image/1.0)');
  } finally {
    await fsRetryRm(tmpDir, { recursive: true, force: true });
  }
});

test('L2-3: retake_budget 越界（4 / 0 / -1 / 1.5 / attempt>budget）必红拦截 RETAKE_BUDGET_EXCEEDED', () => {
  const badBudgets = [
    ['retake_budget=4', { retake_budget: 4, attempt: 1 }, '/request/retake_budget'],
    ['retake_budget=0', { retake_budget: 0, attempt: 1 }, '/request/retake_budget'],
    ['retake_budget=-1', { retake_budget: -1, attempt: 1 }, '/request/retake_budget'],
    ['retake_budget=1.5', { retake_budget: 1.5, attempt: 1 }, '/request/retake_budget'],
    ['retake_budget=NaN', { retake_budget: Number.NaN, attempt: 1 }, '/request/retake_budget'],
    ['retake_budget="3"', { retake_budget: '3', attempt: 1 }, '/request/retake_budget'],
    ['attempt=4 > budget=3', { retake_budget: 3, attempt: 4 }, '/request/attempt'],
    ['attempt=3 > budget=2', { retake_budget: 2, attempt: 3 }, '/request/attempt'],
    ['attempt=0', { retake_budget: 3, attempt: 0 }, '/request/attempt'],
    ['attempt=1.5', { retake_budget: 3, attempt: 1.5 }, '/request/attempt'],
  ];
  assert.ok(badBudgets.length > 0, '样本分母不得为 0');
  for (const [, override, expectedPath] of badBudgets) {
    expectCoreCode(() => validateGenVideoRequest(validVideoBase(override)), 'RETAKE_BUDGET_EXCEEDED', expectedPath);
    expectCoreCode(() => validateGenImageRequest(validImageBase(override)), 'RETAKE_BUDGET_EXCEEDED', expectedPath);
  }
  console.log(`[L2-3] retake_budget block samples=${badBudgets.length * 2}/${badBudgets.length * 2}`);
});

test('L2-4: 非法 shot_id、unknown key、残缺/伪造 sha256、路径穿越 ../ 与 symlink 逃逸必红拦截', async () => {
  let samples = 0;

  // 1) 非法 shot_id（复用 isValidShotId SSOT）
  for (const badId of ['', '1shot', '../S01', '__proto__', 'constructor', 'S 01', 'A'.repeat(65)]) {
    expectCoreCode(() => validateGenVideoRequest(validVideoBase({ shot_id: badId })), 'INVALID_VALUE', '/request/shot_id');
    samples++;
  }

  // 2) unknown key fail-closed（顶层 / proxy_video / reference_pack / shot_card / response）
  expectCoreCode(() => validateGenVideoRequest({ ...validVideoBase(), extra_secret: true }), 'UNKNOWN_FIELD', '/request/extra_secret');
  expectCoreCode(() => validateGenVideoRequest(validVideoBase({ proxy_video: { path: 'proxy/a.mp4', bogus: 1 } })), 'UNKNOWN_FIELD', '/request/proxy_video/bogus');
  expectCoreCode(() => validateGenVideoRequest(validVideoBase({
    reference_pack: [{ id: 'r1', ref_class: 'still_frame', path: 'refs/a.png', sha256: SHA_A, leak: 1 }],
  })), 'UNKNOWN_FIELD', '/request/reference_pack/0/leak');
  expectCoreCode(() => validateGenVideoRequest(validVideoBase({
    shot_card: { prompt: 'ok', undocumented_flag: true },
  })), 'UNKNOWN_FIELD', '/request/shot_card/undocumented_flag');
  expectCoreCode(() => validateGenMediaResponse({
    format: GEN_VIDEO_CONTRACT_FORMAT, ok: true, shot_id: 'S01', shot_hash: SHA_A,
    artifact: { path: 'out/a.mp4', sha256: SHA_B, bytes: 10, mime: 'video/mp4' }, extra: 1,
  }, { expectedFormat: GEN_VIDEO_CONTRACT_FORMAT, expectedShotId: 'S01', expectedShotHash: SHA_A }), 'UNKNOWN_FIELD', '/response/extra');
  samples += 5;

  // 3) 残缺/伪造 sha256
  for (const badSha of ['', 'abcd', 'A'.repeat(64), `sha256:${SHA_A}`, 'g'.repeat(64)]) {
    expectCoreCode(() => validateGenVideoRequest(validVideoBase({
      reference_pack: [{ id: 'r1', ref_class: 'still_frame', path: 'refs/a.png', sha256: badSha }],
    })), 'INVALID_VALUE', '/request/reference_pack/0/sha256');
    samples++;
  }

  // 4) 词法路径穿越
  for (const badPath of ['../secret.mp4', 'proxy/../../etc/passwd', '/etc/passwd', 'C:\\Windows\\win.ini', 'proxy/a\0b.mp4', '']) {
    expectCoreCode(() => validateGenVideoRequest(validVideoBase({ proxy_video: { path: badPath } })), 'INVALID_PATH_TRAVERSAL', '/request/proxy_video/path');
    samples++;
  }

  // 5) 磁盘符号链接逃逸 + 伪造内容哈希比对
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-gen-ws-'));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-gen-out-'));
  try {
    const outsideFile = path.join(outsideDir, 'escape.mp4');
    fs.writeFileSync(outsideFile, 'outside-secret');
    fs.mkdirSync(path.join(rootDir, 'proxy'), { recursive: true });
    fs.mkdirSync(path.join(rootDir, 'refs'), { recursive: true });
    const symlinkPath = path.join(rootDir, 'proxy', 'escape-link.mp4');
    fs.symlinkSync(outsideFile, symlinkPath);

    expectCoreCode(
      () => validateGenVideoRequest(validVideoBase({ proxy_video: { path: 'proxy/escape-link.mp4' } }), { workspaceRoot: rootDir }),
      'INVALID_PATH_TRAVERSAL',
      '/request/proxy_video/path',
    );
    samples++;

    // 真实文件存在但声明的 sha256 伪造（与文件内容不符）
    fs.writeFileSync(path.join(rootDir, 'refs', 'real.png'), 'real-bytes');
    expectCoreCode(
      () => validateGenVideoRequest(validVideoBase({
        proxy_video: undefined,
        reference_pack: [{ id: 'r1', ref_class: 'still_frame', path: 'refs/real.png', sha256: SHA_A }],
      }), { workspaceRoot: rootDir, verifyDigests: true }),
      'VERIFY_ASSET_DIGEST_MISMATCH',
      '/request/reference_pack/0/sha256',
    );
    samples++;
  } finally {
    await fsRetryRm(rootDir, { recursive: true, force: true });
    await fsRetryRm(outsideDir, { recursive: true, force: true });
  }

  assert.ok(samples >= 20, `样本数不足: ${samples}`);
  console.log(`[L2-4] Negative security & schema samples=${samples}/${samples}`);
});

test('L2-5: 3 镜切片 Shot-CAS 增量隔离 — 仅改第 2 镜输入时第 1、3 镜 shot_hash 100% 不变', () => {
  const s1 = buildGenVideoRequest(validVideoBase({ shot_id: 'S01', shot_card: { prompt: 'opening shot', seed: 101 } }));
  const s2 = buildGenVideoRequest(validVideoBase({ shot_id: 'S02', shot_card: { prompt: 'middle shot', seed: 202 } }));
  const s3 = buildGenVideoRequest(validVideoBase({ shot_id: 'S03', shot_card: { prompt: 'closing shot', seed: 303 } }));

  const before = [computeGenShotHash(s1), computeGenShotHash(s2), computeGenShotHash(s3)];
  assert.equal(new Set(before).size, 3, '3 镜初始哈希必须互异');

  // 仅修改第 2 镜 prompt 与 seed
  const s2MutPrompt = buildGenVideoRequest(validVideoBase({ shot_id: 'S02', shot_card: { prompt: 'middle shot revised', seed: 202 } }));
  const s2MutSeed = buildGenVideoRequest(validVideoBase({ shot_id: 'S02', shot_card: { prompt: 'middle shot', seed: 999 } }));
  const afterPrompt = [computeGenShotHash(s1), computeGenShotHash(s2MutPrompt), computeGenShotHash(s3)];
  const afterSeed = [computeGenShotHash(s1), computeGenShotHash(s2MutSeed), computeGenShotHash(s3)];

  assert.equal(afterPrompt[0], before[0], '第 1 镜 shot_hash 必须 100% 不变');
  assert.equal(afterPrompt[2], before[2], '第 3 镜 shot_hash 必须 100% 不变');
  assert.notEqual(afterPrompt[1], before[1], '第 2 镜改 prompt 后 shot_hash 必须变化');

  assert.equal(afterSeed[0], before[0], '第 1 镜 shot_hash 必须 100% 不变');
  assert.equal(afterSeed[2], before[2], '第 3 镜 shot_hash 必须 100% 不变');
  assert.notEqual(afterSeed[1], before[1], '第 2 镜改 seed 后 shot_hash 必须变化');

  // 键序与传输层 timeout_ms 不影响 Shot-CAS 确定性
  const s2Reordered = {
    retake_budget: s2.retake_budget,
    shot_card: { seed: 202, prompt: 'middle shot' },
    reference_pack: s2.reference_pack,
    proxy_video: s2.proxy_video,
    target_style: s2.target_style,
    render_tier: s2.render_tier,
    ref_class: s2.ref_class,
    mode: s2.mode,
    shot_id: s2.shot_id,
    format: s2.format,
    timeout_ms: 99_000,
  };
  assert.equal(computeGenShotHash(s2Reordered), before[1], '键序重排与 timeout_ms 变化不得改变 shot_hash');
  console.log('[L2-5] 3-shot Shot-CAS isolation samples=3/3 (S01 unchanged, S02 mutated, S03 unchanged)');
});

test('L2-6: 产物落盘真验闭环 — 缺失/截断 bytes/错误 sha256/symlink 逃逸产物一律 fail-closed', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-gen-art-'));
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-gen-art-ext-'));
  try {
    const workerPath = path.join(tmpDir, 'mock-gen-worker.mjs');
    fs.writeFileSync(workerPath, MOCK_WORKER_SRC, 'utf8');
    fs.mkdirSync(path.join(tmpDir, 'proxy'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'refs'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'out'), { recursive: true });
    const refBytes = Buffer.from('ref-plate');
    const refSha = createHash('sha256').update(refBytes).digest('hex');
    fs.writeFileSync(path.join(tmpDir, 'refs', 'env_01.png'), refBytes);
    fs.writeFileSync(path.join(tmpDir, 'proxy', 'S01_l1.mp4'), Buffer.from('proxy-bytes'));
    const extFile = path.join(outDir, 'evil.mp4');
    fs.writeFileSync(extFile, 'outside-artifact');
    fs.symlinkSync(extFile, path.join(tmpDir, 'out', 'escape-out.mp4'));

    const req = buildGenVideoRequest(validVideoBase({
      proxy_video: { path: 'proxy/S01_l1.mp4' },
      reference_pack: [{ id: 'ref_env_01', ref_class: 'still_frame', path: 'refs/env_01.png', sha256: refSha }],
    }), { workspaceRoot: tmpDir });

    const faults = [
      ['missing', 'VERIFY_ASSET_MISSING', '/response/artifact/path'],
      ['bad-bytes', 'VERIFY_DIGEST_MISMATCH', '/response/artifact/bytes'],
      ['bad-sha', 'VERIFY_ASSET_DIGEST_MISMATCH', '/response/artifact/sha256'],
      ['symlink', 'INVALID_PATH_TRAVERSAL', '/response/artifact/path'],
    ];
    for (const [fault, code, expectedPath] of faults) {
      const adapter = createGenMediaAdapter({
        id: GEN_VIDEO_BACKEND_ID,
        command: process.execPath,
        args: [workerPath, GEN_VIDEO_BACKEND_ID, fault],
        workspaceRoot: tmpDir,
        timeoutMs: 10_000,
      });
      await assert.rejects(
        () => adapter.generate(req),
        (err) => err instanceof CoreError && err.code === code && err.path === expectedPath,
        `fault=${fault} 必须 fail-closed 抛 ${code}`,
      );
    }
    console.log(`[L2-6] Artifact on-disk verification negative samples=${faults.length}/${faults.length}`);
  } finally {
    await fsRetryRm(tmpDir, { recursive: true, force: true });
    await fsRetryRm(outDir, { recursive: true, force: true });
  }
});

test('L2-7: 默认工作目录对齐 workspaceRoot — 未显式传 cwd 时子进程按 workspaceRoot 解析相对输入与输出', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-gen-cwd-'));
  try {
    const workerPath = path.join(tmpDir, 'mock-gen-worker.mjs');
    fs.writeFileSync(workerPath, MOCK_WORKER_SRC, 'utf8');
    fs.mkdirSync(path.join(tmpDir, 'proxy'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'refs'), { recursive: true });
    const refBytes = Buffer.from('cwd-ref-plate');
    const refSha = createHash('sha256').update(refBytes).digest('hex');
    fs.writeFileSync(path.join(tmpDir, 'refs', 'env_01.png'), refBytes);
    fs.writeFileSync(path.join(tmpDir, 'proxy', 'S01_l1.mp4'), Buffer.from('cwd-proxy'));

    assert.notEqual(fs.realpathSync(process.cwd()), fs.realpathSync(tmpDir), '宿主 cwd 必须与 workspaceRoot 不同');
    const adapter = createGenMediaAdapter({
      id: GEN_VIDEO_BACKEND_ID,
      command: process.execPath,
      args: [workerPath, GEN_VIDEO_BACKEND_ID],
      workspaceRoot: tmpDir,
      timeoutMs: 10_000,
    });
    const res = await adapter.generate(validVideoBase({
      proxy_video: { path: 'proxy/S01_l1.mp4' },
      reference_pack: [{ id: 'ref_env_01', ref_class: 'still_frame', path: 'refs/env_01.png', sha256: refSha }],
    }));
    assert.equal(fs.realpathSync(res.response.meta.cwd), fs.realpathSync(tmpDir));
    assert.equal(fs.existsSync(path.join(tmpDir, res.response.artifact.path)), true);
    console.log('[L2-7] Default cwd aligned with workspaceRoot samples=1/1');
  } finally {
    await fsRetryRm(tmpDir, { recursive: true, force: true });
  }
});

test('L2-8: control_v2v / proxy_video 条件通道全量内容摘要入 Shot-CAS（同名原地重渲必变哈希）', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-gen-cond-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'proxy'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'refs'), { recursive: true });
    const refBytes = Buffer.from('cond-ref');
    const refSha = createHash('sha256').update(refBytes).digest('hex');
    fs.writeFileSync(path.join(tmpDir, 'refs', 'env_01.png'), refBytes);
    fs.writeFileSync(path.join(tmpDir, 'proxy', 'S01_l1.mp4'), Buffer.from('l1-v1'));
    fs.writeFileSync(path.join(tmpDir, 'proxy', 'S01_depth.mp4'), Buffer.from('depth-v1'));
    fs.writeFileSync(path.join(tmpDir, 'proxy', 'S01_normal.mp4'), Buffer.from('normal-v1'));
    fs.writeFileSync(path.join(tmpDir, 'proxy', 'S01_mask.mp4'), Buffer.from('mask-v1'));

    const base = validVideoBase({
      mode: 'control_v2v',
      proxy_video: {
        path: 'proxy/S01_l1.mp4',
        depth_path: 'proxy/S01_depth.mp4',
        normal_path: 'proxy/S01_normal.mp4',
        mask_path: 'proxy/S01_mask.mp4',
      },
      reference_pack: [{ id: 'ref_env_01', ref_class: 'still_frame', path: 'refs/env_01.png', sha256: refSha }],
    });

    const opts = { workspaceRoot: tmpDir, verifyDigests: true };
    const h0 = computeGenShotHash(base, opts);

    // 原地覆盖同名 depth / normal / mask 文件，每次 Shot-CAS 哈希必须变化
    fs.writeFileSync(path.join(tmpDir, 'proxy', 'S01_depth.mp4'), Buffer.from('depth-v2-rerendered'));
    const hDepth = computeGenShotHash(base, opts);
    assert.notEqual(hDepth, h0, '原地改写 depth_path 后 Shot-CAS 必须变化');

    fs.writeFileSync(path.join(tmpDir, 'proxy', 'S01_normal.mp4'), Buffer.from('normal-v2-rerendered'));
    const hNormal = computeGenShotHash(base, opts);
    assert.notEqual(hNormal, hDepth, '原地改写 normal_path 后 Shot-CAS 必须变化');

    fs.writeFileSync(path.join(tmpDir, 'proxy', 'S01_mask.mp4'), Buffer.from('mask-v2-rerendered'));
    const hMask = computeGenShotHash(base, opts);
    assert.notEqual(hMask, hNormal, '原地改写 mask_path 后 Shot-CAS 必须变化');

    // 显式传错 depth_sha256 或孤立传 depth_sha256（无 depth_path）必红拦截
    expectCoreCode(
      () => validateGenVideoRequest({ ...base, proxy_video: { ...base.proxy_video, depth_sha256: SHA_A } }, opts),
      'VERIFY_ASSET_DIGEST_MISMATCH',
      '/request/proxy_video/depth_sha256',
    );
    expectCoreCode(
      () => validateGenVideoRequest(validVideoBase({ proxy_video: { path: 'proxy/S01_l1.mp4', depth_sha256: SHA_A } })),
      'INVALID_VALUE',
      '/request/proxy_video/depth_sha256',
    );
    console.log('[L2-8] Condition channel content digests in Shot-CAS samples=5/5');
  } finally {
    await fsRetryRm(tmpDir, { recursive: true, force: true });
  }
});

test('L2-9: fd 绑定流式校验 — 超限稀疏文件（>2.2 GiB）拒收、非普通文件/符号链接拒收、>1 MiB 多分块流式哈希通过', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-gen-stream-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'out'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'out', 'not-a-file'), { recursive: true });

    // 1) 2.2 GiB 稀疏文件（不占真实磁盘）触发 CoreError VERIFY_ASSET_TOO_LARGE，绝不抛 ERR_FS_FILE_TOO_LARGE / OOM
    const sparsePath = path.join(tmpDir, 'out', 'huge-sparse.mp4');
    fs.writeFileSync(sparsePath, '');
    const HUGE_BYTES = 2_300_000_000;
    fs.truncateSync(sparsePath, HUGE_BYTES);
    assert.ok(HUGE_BYTES > MAX_GEN_MEDIA_FILE_BYTES);
    expectCoreCode(
      () => hashWorkspaceFileSync(tmpDir, 'out/huge-sparse.mp4', '/response/artifact/path', { bytesAt: '/response/artifact/bytes' }),
      'VERIFY_ASSET_TOO_LARGE',
      '/response/artifact/bytes',
    );
    expectCoreCode(
      () => validateGenMediaResponse({
        format: GEN_VIDEO_CONTRACT_FORMAT, ok: true, shot_id: 'S01', shot_hash: SHA_A,
        artifact: { path: 'out/huge-sparse.mp4', sha256: SHA_B, bytes: HUGE_BYTES, mime: 'video/mp4' },
      }, { expectedFormat: GEN_VIDEO_CONTRACT_FORMAT, expectedShotId: 'S01', expectedShotHash: SHA_A, workspaceRoot: tmpDir }),
      'VERIFY_ASSET_TOO_LARGE',
      '/response/artifact/bytes',
    );

    // 2) 非普通文件（目录）与符号链接目标（O_NOFOLLOW / fstatSync）触发 CoreError 拒收
    expectCoreCode(
      () => hashWorkspaceFileSync(tmpDir, 'out/not-a-file', '/response/artifact/path'),
      'VERIFY_ASSET_MISSING',
      '/response/artifact/path',
    );
    const targetFile = path.join(tmpDir, 'out', 'target.mp4');
    fs.writeFileSync(targetFile, 'regular-bytes');
    fs.symlinkSync(targetFile, path.join(tmpDir, 'out', 'local-link.mp4'));
    expectCoreCode(
      () => hashWorkspaceFileSync(tmpDir, 'out/local-link.mp4', '/response/artifact/path'),
      'INVALID_PATH_TRAVERSAL',
      '/response/artifact/path',
    );

    // 3) >1 MiB 多分块（2.5 MiB）流式 SHA-256 哈希精确匹配
    const bigBuf = Buffer.alloc(2 * 1024 * 1024 + 512 * 1024, 0x5a);
    bigBuf[0] = 0x11;
    bigBuf[bigBuf.length - 1] = 0x99;
    const expectedBigSha = createHash('sha256').update(bigBuf).digest('hex');
    fs.writeFileSync(path.join(tmpDir, 'out', 'multi-chunk.mp4'), bigBuf);
    const hashed = hashWorkspaceFileSync(tmpDir, 'out/multi-chunk.mp4', '/response/artifact/path', {
      expectedBytes: bigBuf.length, bytesAt: '/response/artifact/bytes',
    });
    assert.equal(hashed.bytes, bigBuf.length);
    assert.equal(hashed.sha256, expectedBigSha);
    console.log('[L2-9] Streaming fd-safe verify samples=5/5 (2.2GiB sparse block, dir/symlink block, 2.5MiB multi-chunk pass)');
  } finally {
    await fsRetryRm(tmpDir, { recursive: true, force: true });
  }
});
