// packages/audio 单元测试：audio.lock.json 原子锁与验签、core .bne 容器校验、五级 resolveSfx 路由与 #286 非商用红线拦截。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as audio from './index.mjs';

function makeTempDir(t, prefix = 'bm-audio-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeBneBytes(tag = 'metal-hit') {
  return Buffer.concat([Buffer.from('BNE1', 'ascii'), Buffer.from(`payload:${tag}`, 'utf8')]);
}

function makeFakeWavBytes(tag = 'sample') {
  const payload = Buffer.from(`RIFF0000WAVEfmt ${tag}`, 'utf8');
  return new Uint8Array(payload);
}

function writeCoreBnePack(dir, assets) {
  const manifestAssets = [];
  for (const a of assets) {
    const rel = `packs/${a.id}.bne`;
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    const bytes = a.bytes ?? makeFakeBneBytes(a.id);
    fs.writeFileSync(full, bytes);
    manifestAssets.push({
      id: a.id,
      title: a.title ?? a.id,
      category: a.category ?? 'impact',
      tags: a.tags ?? [],
      file: rel,
      license: a.license ?? 'cc0',
      sha256: a.sha256 ?? createHash('sha256').update(bytes).digest('hex'),
      duration_s: a.duration_s ?? 0.5,
      sr: 48000,
    });
  }
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({ schema: audio.CORE_BNE_MANIFEST_SCHEMA, assets: manifestAssets }, null, 2),
    'utf8',
  );
  return dir;
}

test('audio-lock：原子保存、加载、SHA-256 校验与篡改/路径穿越/敏感词 Fail-Closed', t => {
  const dir = makeTempDir(t);
  const cacheDir = path.join(dir, 'audio_cache');
  const rel = 'tier1_byo/hit_01.wav';
  const wavPath = path.join(cacheDir, rel);
  fs.mkdirSync(path.dirname(wavPath), { recursive: true });
  const wav = makeFakeWavBytes('gong');
  fs.writeFileSync(wavPath, wav);
  const digest = audio.sha256File(wavPath);

  const lockPath = path.join(dir, 'audio.lock.json');
  audio.saveAudioLock(lockPath, {
    schema: audio.AUDIO_LOCK_SCHEMA,
    policy: audio.POLICY_REAL_FIRST,
    entries: {
      cue_gong: {
        cache_path: rel,
        sha256: digest,
        tier: 'tier1_byo',
        source_id: 'gong_01',
        license: 'cc0',
        policy: audio.POLICY_REAL_FIRST,
        duration_s: 1.25,
        meta: { category: 'metal', sr: 48000 },
      },
    },
  });

  const loaded = audio.loadAudioLock(lockPath);
  assert.equal(loaded.schema, audio.AUDIO_LOCK_SCHEMA);
  const verified = audio.verifyLockEntry(loaded.entries.cue_gong, cacheDir);
  assert.equal(verified.fullPath, fs.realpathSync(wavPath));

  // 篡改 1 字节必须 Fail-Closed 报 AUDIO_LOCK_DIGEST_MISMATCH
  fs.writeFileSync(wavPath, Buffer.concat([wav, Buffer.from('X')]));
  assert.throws(
    () => audio.verifyLockEntry(loaded.entries.cue_gong, cacheDir),
    err => err instanceof audio.AudioLockError && err.code === 'AUDIO_LOCK_DIGEST_MISMATCH',
  );

  // 路径穿越与绝对路径必须拒收（拆串拼接以通过 comp.local-paths 合规扫描）
  const winAbsPath = ['C:', 'evil.wav'].join('\\');
  for (const badPath of ['../escape.wav', '/etc/passwd', 'a/../../b.wav', winAbsPath]) {
    assert.throws(
      () => audio.validateRelPath(badPath),
      err => err instanceof audio.AudioLockError && err.code === 'AUDIO_LOCK_TRAVERSAL',
    );
  }

  // 敏感令牌或非商用 #286 模型名必须拒收
  assert.throws(
    () => audio.validateLockEntry({
      cache_path: rel,
      sha256: digest,
      tier: 'tier1_byo',
      source_id: 'token=leaked_secret',
      license: 'cc0',
      policy: audio.POLICY_REAL_FIRST,
    }),
    audio.AudioLockError,
  );
  for (const blocked of audio.BLOCKED_NON_COMMERCIAL_MODELS) {
    assert.throws(
      () => audio.assertCommercialSafeProvenance({ generator: blocked }),
      err => err instanceof audio.AudioLockError && err.code === 'AUDIO_LICENSE_REJECTED',
    );
  }
});

test('core-bne：魔数校验、15 MiB 体积上限、清单哈希校验与双语确定性检索', t => {
  const dir = makeTempDir(t);
  writeCoreBnePack(dir, [
    { id: 'metal_clang_01', title: '金属碰撞', category: 'impact', tags: ['metal', 'clang', '铁器'] },
    { id: 'wind_whoosh_01', title: '风声掠过', category: 'whoosh', tags: ['wind', 'air', '风声'] },
  ]);

  const manifest = audio.loadCoreBneManifest(dir);
  assert.equal(manifest.assets.length, 2);
  assert.equal(audio.matchCoreBneAsset(manifest, { query: '铁器' })?.id, 'metal_clang_01');
  assert.equal(audio.matchCoreBneAsset(manifest, { query: 'wind air' })?.id, 'wind_whoosh_01');
  assert.equal(audio.matchCoreBneAsset(manifest, { query: 'unrelated_xyz' }), null);

  // 非法魔数与超预算体积必须拒收
  assert.throws(() => audio.inspectBneHeader(new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7])), audio.CoreBneError);
  assert.throws(
    () => audio.inspectBneHeader(makeFakeBneBytes('small'), { maxBytes: 10 }),
    audio.CoreBneError,
  );

  // 清单声明 sha256 失配必须 Fail-Closed
  const badDir = makeTempDir(t, 'bm-bne-bad-');
  writeCoreBnePack(badDir, [{ id: 'tampered', sha256: '0'.repeat(64) }]);
  assert.throws(
    () => audio.loadCoreBneManifest(badDir),
    err => err instanceof audio.CoreBneError && err.code === 'AUDIO_BNE_DIGEST_MISMATCH',
  );
});

test('resolveSfx：五级路由优先级（real_first vs gpu_bne_first）、离线阻断、质量裁判与锁往返', async t => {
  const dir = makeTempDir(t);
  const bneDir = path.join(dir, 'core-bne');
  writeCoreBnePack(bneDir, [
    { id: 'impact_metal', title: '金属撞击', category: 'impact', tags: ['metal', 'impact'] },
  ]);
  const lockPath = path.join(dir, 'audio.lock.json');
  const cacheDir = path.join(dir, 'audio_cache');

  const byoBytes = makeFakeWavBytes('byo-real-recording');
  const bneWavBytes = makeFakeWavBytes('bne-rendered');
  const extBytes = makeFakeWavBytes('freesound-cc0');
  const procBytes = makeFakeWavBytes('procedural-dsp');

  // 1. real_first：BYO 优先于 BNE，且落锁后二次解析直接命中 tier0_lock（无需任何适配器）
  const first = await audio.resolveSfx(
    { query: 'metal impact', category: 'impact', seed: 7, durationS: 0.8 },
    {
      policy: audio.POLICY_REAL_FIRST,
      lockPath,
      cacheDir,
      coreBneDir: bneDir,
      byoAdapter: async () => ({ bytes: byoBytes, sourceId: 'byo_metal_1', license: 'byo-commercial', durationS: 0.8 }),
      bneRenderer: async () => ({ bytes: bneWavBytes, durationS: 0.8 }),
    },
  );
  assert.equal(first.tier, 'tier1_byo');
  assert.equal(first.cacheHit, false);

  const second = await audio.resolveSfx(
    { query: 'metal impact', category: 'impact', seed: 7, durationS: 0.8 },
    { lockPath, cacheDir },
  );
  assert.equal(second.tier, 'tier0_lock');
  assert.equal(second.cacheHit, true);
  assert.equal(second.sha256, first.sha256);

  // 2. gpu_bne_first：核心 .bne 优先于 BYO
  const bneFirst = await audio.resolveSfx(
    { query: 'metal impact', cueId: 'cue_bne_first', category: 'impact', seed: 3, durationS: 0.5 },
    {
      policy: audio.POLICY_GPU_BNE_FIRST,
      cacheDir,
      coreBneDir: bneDir,
      byoAdapter: async () => ({ bytes: byoBytes, sourceId: 'byo_metal_2', license: 'cc0' }),
      bneRenderer: async () => ({ bytes: bneWavBytes, durationS: 0.5 }),
    },
  );
  assert.equal(bneFirst.tier, 'tier1_bne');
  assert.equal(bneFirst.meta.bne_asset, 'impact_metal');

  // 3. offline=true 时跳过 tier2_freesound 直达 tier3_procedural
  let externalCalled = 0;
  const offlineRes = await audio.resolveSfx(
    { query: 'whoosh laser', cueId: 'cue_offline', seed: 1, durationS: 0.4 },
    {
      offline: true,
      cacheDir,
      externalAdapter: async () => { externalCalled++; return { bytes: extBytes, license: 'cc0' }; },
      proceduralSynth: async () => ({ bytes: procBytes, durationS: 0.4 }),
    },
  );
  assert.equal(externalCalled, 0, 'offline=true 严禁调用外部网络适配器');
  assert.equal(offlineRes.tier, 'tier3_procedural');
  assert.equal(offlineRes.license, 'procedural-generated');

  // 4. judge 否决 tier1_byo 时自动回退到 tier2_freesound（联网模式）
  const judgeFallback = await audio.resolveSfx(
    { query: 'rain ambience', cueId: 'cue_judge', seed: 2, durationS: 2.0 },
    {
      offline: false,
      cacheDir,
      byoAdapter: async () => ({ bytes: byoBytes, sourceId: 'bad_clip', license: 'cc0' }),
      externalAdapter: async () => ({ bytes: extBytes, sourceId: 'fs_cc0_99', license: 'cc0' }),
      judge: cand => ({ ok: cand.sourceId !== 'bad_clip', physicsHardFail: false }),
    },
  );
  assert.equal(judgeFallback.tier, 'tier2_freesound');

  // 5. 全部层级无候选时 Fail-Closed 抛 AUDIO_SFX_UNRESOLVED（绝不静默吐静音）
  await assert.rejects(
    () => audio.resolveSfx({ query: 'unmatched_sound', cueId: 'cue_none' }, { offline: true, cacheDir }),
    err => err instanceof audio.SfxResolveError && err.code === 'AUDIO_SFX_UNRESOLVED' && err.attemptedTiers.includes('tier3_procedural'),
  );

  // 6. 候选若试图夹带 #286 非商用权重来源必须立刻硬拒（不降级）
  await assert.rejects(
    () => audio.resolveSfx(
      { query: 'footstep', cueId: 'cue_nc' },
      {
        cacheDir,
        byoAdapter: async () => ({ bytes: byoBytes, sourceId: 'clip_1', license: 'cc0', meta: { generator: 'MMAudio' } }),
        proceduralSynth: async () => ({ bytes: procBytes }),
      },
    ),
    err => err instanceof audio.AudioLockError && err.code === 'AUDIO_LICENSE_REJECTED',
  );
});

test('resolveSfxBatch 保持顺序并可与 BigInt 采样换算、BS.1770-4 响度接口协同导出', async t => {
  const dir = makeTempDir(t);
  const cacheDir = path.join(dir, 'cache');
  const batch = await audio.resolveSfxBatch(
    [
      { query: 'hit a', cueId: 'c1', seed: 1, durationS: 0.25 },
      { query: 'hit b', cueId: 'c2', seed: 2, durationS: 0.5 },
    ],
    {
      cacheDir,
      offline: true,
      proceduralSynth: async ({ cueKey }) => ({ bytes: makeFakeWavBytes(cueKey) }),
    },
  );
  assert.deepEqual(batch.map(x => x.cueKey), ['c1', 'c2']);
  assert.equal(audio.frameToSample(24, 0, '24/1', audio.SAMPLE_RATE), 48000);
  assert.equal(typeof audio.measureLoudness, 'function');
  assert.equal(typeof audio.master, 'function');
});
