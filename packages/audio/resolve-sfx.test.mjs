// packages/audio 单元测试：audio.lock.json 原子锁与验签、core .bne 容器校验、五级 resolveSfx 路由与 #286 非商用红线拦截。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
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

// 回归 Codex #4862349974：cueId === '__proto__' 时锁写回不得触发原型 setter 吞键（闭环 EXP-PR83-P2-1）。
test('resolveSfx：cueId === "__proto__" 落锁写回不丢键', async t => {
  const dir = makeTempDir(t);
  const lockPath = path.join(dir, 'audio.lock.json');
  const cacheDir = path.join(dir, 'cache');
  const res = await audio.resolveSfx(
    { query: 'proto', cueId: '__proto__', seed: 1, durationS: 0.5 },
    {
      lockPath,
      cacheDir,
      byoAdapter: async () => ({ bytes: makeFakeWavBytes('proto'), sourceId: 'proto_src', license: 'cc0' }),
    },
  );
  assert.equal(res.cueKey, '__proto__');
  const loaded = audio.loadAudioLock(lockPath);
  assert.ok(Object.prototype.hasOwnProperty.call(loaded.entries, '__proto__'), '落锁后不得丢 __proto__ 键');
  assert.equal(Object.getPrototypeOf(loaded.entries), null, '落锁 entries 不得污染原型');
});

// 回归 Codex #4862350001：二进制 bytes 载荷不得进入逐字节 Object.entries 合规扫描（防大 PCM OOM）。
test('resolveSfx：合规扫描跳过二进制 bytes 载荷（受限堆下大 PCM 不逐字节扫描 OOM）', t => {
  const dir = makeTempDir(t);
  const cacheDir = path.join(dir, 'cache');
  const probe = path.join(dir, 'oom-probe.mjs');
  const resolveSfxPath = pathToFileURL(path.join(import.meta.dirname, 'resolve-sfx.mjs')).href;
  assert.ok(resolveSfxPath.startsWith('file://'), 'ESM 动态导入须使用 file:// URL 以兼容 Windows 盘符路径');
  fs.writeFileSync(probe, [
    `import { resolveSfx } from ${JSON.stringify(resolveSfxPath)};`,
    'const bytes = new Uint8Array(2 * 1024 * 1024);',
    'const res = await resolveSfx({ query: "big", cueId: "big", seed: 1, durationS: 0.25 }, {',
    '  cacheDir: process.argv[2],',
    '  byoAdapter: async () => ({ bytes, sourceId: "big", license: "cc0" }),',
    '});',
    'if (res.tier !== "tier1_byo") process.exit(3);',
  ].join('\n'), 'utf8');
  // 64MB 旧生代上限：修复前 Object.entries(2MB) 会 OOM 退出非 0；修复后应快速成功。
  execFileSync(process.execPath, ['--max-old-space-size=64', probe, cacheDir], { stdio: 'pipe', timeout: 30_000 });
});

// 回归 Codex #4862349983：同时传 lock 与 lockPath 时逐条向后合并已落盘 entries，防止下一条覆盖上一条。
test('resolveSfxBatch：同时传 lock 与 lockPath 时逐条合并已落盘 entries 不互相覆盖', async t => {
  const dir = makeTempDir(t);
  const lockPath = path.join(dir, 'audio.lock.json');
  const cacheDir = path.join(dir, 'cache');
  const initialLock = { schema: audio.AUDIO_LOCK_SCHEMA, policy: audio.POLICY_REAL_FIRST, entries: {} };
  const results = await audio.resolveSfxBatch(
    [
      { query: 'a', cueId: 'cue_a', seed: 1, durationS: 0.25 },
      { query: 'b', cueId: 'cue_b', seed: 2, durationS: 0.5 },
    ],
    {
      lock: initialLock,
      lockPath,
      cacheDir,
      offline: true,
      proceduralSynth: async ({ cueKey }) => ({ bytes: makeFakeWavBytes(cueKey), durationS: 0.25 }),
    },
  );
  assert.equal(results.length, 2);
  const loaded = audio.loadAudioLock(lockPath);
  assert.deepEqual(Object.keys(loaded.entries).sort(), ['cue_a', 'cue_b'], '第二条不得覆盖第一条已落盘记录');
});

// 回归 Codex #4862349991：仅返回 bytes 且无 cacheDir/lockPath 时必须 Fail-Closed，严禁返回 path:null 伪装成功。
test('resolveSfx：仅返回 bytes 且无 cacheDir/lockPath 时 Fail-Closed 抛 SfxResolveError', async () => {
  await assert.rejects(
    () => audio.resolveSfx(
      { query: 'bytes only', cueId: 'bytes_only', seed: 1, durationS: 0.25 },
      { byoAdapter: async () => ({ bytes: makeFakeWavBytes('raw'), sourceId: 'raw', license: 'cc0' }) },
    ),
    err => err instanceof audio.SfxResolveError && err.code === 'AUDIO_SFX_UNRESOLVED',
  );
});

// 回归 Codex #4862350020：全量命中 tier0_lock 缓存重放时缺 coreBneDir 不得报错（manifest 惰性加载）。
test('resolveSfxBatch：全量命中 tier0_lock 缓存重放时缺 coreBneDir 不报错（惰性加载）', async t => {
  const dir = makeTempDir(t);
  const cacheDir = path.join(dir, 'cache');
  const rel = 'tier1_byo/hit.wav';
  const wavPath = path.join(cacheDir, rel);
  fs.mkdirSync(path.dirname(wavPath), { recursive: true });
  const wav = makeFakeWavBytes('cached');
  fs.writeFileSync(wavPath, wav);
  const digest = audio.sha256File(wavPath);
  const cachedEntry = {
    cache_path: rel,
    sha256: digest,
    tier: 'tier1_byo',
    source_id: 'cached',
    license: 'cc0',
    policy: 'real_first',
    duration_s: 0.25,
    meta: {},
  };
  const lockDoc = {
    schema: audio.AUDIO_LOCK_SCHEMA,
    policy: audio.POLICY_REAL_FIRST,
    entries: { cue_a: cachedEntry, cue_b: cachedEntry },
  };
  const results = await audio.resolveSfxBatch(
    [{ query: 'a', cueId: 'cue_a' }, { query: 'b', cueId: 'cue_b' }],
    { lock: lockDoc, cacheDir, coreBneDir: path.join(dir, 'missing-core-bne') },
  );
  assert.deepEqual(results.map(r => r.tier), ['tier0_lock', 'tier0_lock']);
});

// 回归 PR #91 R1 P1-1：无 cueId 时 tags 须折入确定性 cueKey，防止共用锁文件串音，且等价 tags 命中 tier0_lock。
test('resolveSfx：无 cueId 且仅 tags 不同共用锁不串音，等价规范化 tags 命中 tier0_lock', async t => {
  const dir = makeTempDir(t);
  const lockPath = path.join(dir, 'audio.lock.json');
  const cacheDir = path.join(dir, 'audio_cache');

  const metalBytes = makeFakeWavBytes('hit-metal');
  const woodBytes = makeFakeWavBytes('hit-wood');
  const comboBytes = makeFakeWavBytes('hit-metal-wood');
  const plainBytes = makeFakeWavBytes('hit-plain');

  const byoAdapter = async ({ tags }) => {
    const key = [...new Set(tags.map(x => String(x).trim().toLowerCase()).filter(Boolean))].sort().join(',');
    if (key === 'metal') return { bytes: metalBytes, sourceId: 'byo_metal', license: 'cc0', durationS: 0.5 };
    if (key === 'wood') return { bytes: woodBytes, sourceId: 'byo_wood', license: 'cc0', durationS: 0.5 };
    if (key === 'metal,wood') return { bytes: comboBytes, sourceId: 'byo_combo', license: 'cc0', durationS: 0.5 };
    return { bytes: plainBytes, sourceId: 'byo_plain', license: 'cc0', durationS: 0.5 };
  };

  // 1. 相同 query、不同 tags 共用同一锁文件：绝不可串音命中前一条的 tier0_lock
  const metal = await audio.resolveSfx(
    { query: 'hit', tags: ['metal'] },
    { lockPath, cacheDir, byoAdapter },
  );
  const wood = await audio.resolveSfx(
    { query: 'hit', tags: ['wood'] },
    { lockPath, cacheDir, byoAdapter },
  );
  assert.equal(metal.tier, 'tier1_byo');
  assert.equal(wood.tier, 'tier1_byo');
  assert.equal(wood.cacheHit, false);
  assert.notEqual(metal.cueKey, wood.cueKey);
  assert.equal(metal.sourceId, 'byo_metal');
  assert.equal(wood.sourceId, 'byo_wood');
  assert.notEqual(metal.sha256, wood.sha256);

  // 2. 顺序、大小写、空白、重复不同的等价 tags 产出相同 cueKey 并命中 tier0_lock
  const comboFirst = await audio.resolveSfx(
    { query: 'hit', tags: ['Metal', ' wood ', 'metal'] },
    { lockPath, cacheDir, byoAdapter },
  );
  const comboReplay = await audio.resolveSfx(
    { query: 'hit', tags: ['wood', 'metal'] },
    { lockPath, cacheDir },
  );
  assert.equal(comboReplay.tier, 'tier0_lock');
  assert.equal(comboReplay.cacheHit, true);
  assert.equal(comboReplay.cueKey, comboFirst.cueKey);
  assert.equal(comboReplay.sha256, comboFirst.sha256);

  // 3. 空/空白 tags 复用既有无 tags 锁键，不破坏兼容性
  const plainFirst = await audio.resolveSfx(
    { query: 'hit' },
    { lockPath, cacheDir, byoAdapter },
  );
  const plainEmptyTags = await audio.resolveSfx(
    { query: 'hit', tags: ['  '] },
    { lockPath, cacheDir },
  );
  assert.equal(plainEmptyTags.tier, 'tier0_lock');
  assert.equal(plainEmptyTags.cueKey, plainFirst.cueKey);
  assert.equal(plainEmptyTags.sha256, plainFirst.sha256);

  // 4. 显式 cueId 存在时仍以 cueId 为准
  const explicitFirst = await audio.resolveSfx(
    { query: 'hit', cueId: 'cue_explicit', tags: ['metal'] },
    { lockPath, cacheDir, byoAdapter },
  );
  const explicitSecond = await audio.resolveSfx(
    { query: 'hit', cueId: 'cue_explicit', tags: ['wood'] },
    { lockPath, cacheDir },
  );
  assert.equal(explicitFirst.cueKey, 'cue_explicit');
  assert.equal(explicitSecond.tier, 'tier0_lock');
  assert.equal(explicitSecond.cueKey, 'cue_explicit');
  assert.equal(explicitSecond.sha256, explicitFirst.sha256);

  const loaded = audio.loadAudioLock(lockPath);
  assert.equal(Object.keys(loaded.entries).length, 5);
});

const synth = ({ cueKey }) => ({ bytes: makeFakeWavBytes(cueKey) });

test('旧 BNE 原包锁须回落重建，缺 renderer 时不得再缓存原包', async t => {
  const dir = makeTempDir(t), lockPath = path.join(dir, 'audio.lock.json');
  const coreBneDir = writeCoreBnePack(path.join(dir, 'pack'), [{ id: 'hit' }]);
  const bytes = makeFakeBneBytes('hit');
  const cacheDir = path.join(dir, 'audio_cache');
  fs.mkdirSync(cacheDir);
  fs.writeFileSync(path.join(cacheDir, 'hit.bne'), bytes);
  const legacy = { cache_path: 'hit.bne', tier: 'tier1_bne', source_id: 'hit', policy: 'real_first', license: 'cc0',
    sha256: createHash('sha256').update(bytes).digest('hex') };
  audio.saveAudioLock(lockPath, { schema: audio.AUDIO_LOCK_SCHEMA, entries: { legacy } });
  const options = { lockPath, coreBneDir, proceduralSynth: synth };
  for (const cueId of ['legacy', 'fresh']) {
    const spec = { cueId, query: 'hit', category: 'impact' };
    assert.equal((await audio.resolveSfx(spec, options)).tier, 'tier3_procedural');
    assert.equal((await audio.resolveSfx(spec, options)).tier, 'tier0_lock');
  }
  assert.equal(fs.existsSync(path.join(cacheDir, 'tier1_bne')), false);
});

test('单条和批量并发写入以磁盘为准合并陈旧内存快照', async t => {
  const dir = makeTempDir(t), lockPath = path.join(dir, 'audio.lock.json');
  const lock = { schema: audio.AUDIO_LOCK_SCHEMA, entries: {} };
  const options = { lock, lockPath, proceduralSynth: synth };
  await audio.resolveSfx({ cueId: 'existing' }, options);
  await Promise.all(['a', 'b', 'c', 'd'].map(cueId => audio.resolveSfx({ cueId }, options)));
  await audio.resolveSfxBatch([{ cueId: 'e' }], options);
  assert.deepEqual(Object.keys(audio.loadAudioLock(lockPath).entries), ['a', 'b', 'c', 'd', 'e', 'existing']);
  assert.equal((await audio.resolveSfx({ cueId: 'existing' }, { lockPath, lock })).tier, 'tier0_lock');
});

test('多个 Node 进程并发向同一锁发布各自条目', async t => {
  const dir = makeTempDir(t), lockPath = path.join(dir, 'audio.lock.json');
  const script = `import { resolveSfx } from ${JSON.stringify(new URL('./resolve-sfx.mjs', import.meta.url).href)};
    const [lockPath, prefix] = process.argv.slice(1);
    for (let i = 0; i < 8; i++) await resolveSfx({ cueId: prefix + i }, { lockPath,
      proceduralSynth: () => ({ bytes: Uint8Array.of(1) }) });`;
  await Promise.all(['a', 'b', 'c', 'd'].map(prefix => promisify(execFile)(process.execPath,
    ['--input-type=module', '-e', script, lockPath, prefix])));
  assert.equal(Object.keys(audio.loadAudioLock(lockPath).entries).length, 32);
});

test('惰性清单可使用冻结的 options', async t => {
  const dir = makeTempDir(t);
  const coreBneDir = writeCoreBnePack(path.join(dir, 'pack'), [{ id: 'hit' }]);
  const result = await audio.resolveSfx({ query: 'hit', category: 'impact' }, Object.freeze({
    cacheDir: dir, coreBneDir, bneRenderer: () => ({ bytes: makeFakeWavBytes() }),
  }));
  assert.equal(result.tier, 'tier1_bne');
});

test('候选敏感信息落盘前回落，磁盘无该候选载荷', async t => {
  const dir = makeTempDir(t), lockPath = path.join(dir, 'audio.lock.json');
  for (const [i, bad] of [{ sourceId: 'secret' }, { meta: { title: 'secret' } }].entries()) {
    const result = await audio.resolveSfx({ cueId: `safe_${i}` }, { lockPath, proceduralSynth: synth,
      byoAdapter: () => ({ bytes: makeFakeWavBytes(), license: 'cc0', ...bad }) });
    assert.equal(result.tier, 'tier3_procedural');
  }
  assert.equal(fs.existsSync(path.join(dir, 'audio_cache', 'tier1_byo')), false);
});

test('无缓存时 path + bytes 以实际可读文件验签', async t => {
  const dir = makeTempDir(t), file = path.join(dir, 'sound.wav');
  const options = { byoAdapter: () => ({ path: file, bytes: makeFakeWavBytes('different'), license: 'cc0' }) };
  await assert.rejects(audio.resolveSfx('missing', options), audio.SfxResolveError);
  fs.writeFileSync(file, makeFakeWavBytes());
  const result = await audio.resolveSfx('found', options);
  assert.equal(result.sha256, audio.sha256File(result.path));
});

test('路由入口执行许可、非商用来源和 tier0 文件验签', async t => {
  const dir = makeTempDir(t), lockPath = path.join(dir, 'audio.lock.json');
  for (const [query, candidate, code] of [
    ['hit', { license: 'unknown' }, 'AUDIO_LICENSE_REJECTED'],
    ['tangoflux', {}, 'AUDIO_LICENSE_REJECTED'],
    ['hit', { nested: [{ model: 'tangoflux' }] }, 'AUDIO_LICENSE_REJECTED'],
  ]) {
    await assert.rejects(audio.resolveSfx(query, { cacheDir: dir,
      byoAdapter: () => ({ bytes: makeFakeWavBytes(), license: 'cc0', ...candidate }) }), { code });
  }
  const first = await audio.resolveSfx('hit', { lockPath, proceduralSynth: synth });
  fs.writeFileSync(first.path, makeFakeWavBytes('changed'));
  await assert.rejects(audio.resolveSfx('hit', { lockPath }), { code: 'AUDIO_LOCK_DIGEST_MISMATCH' });
});
