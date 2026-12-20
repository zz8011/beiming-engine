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
import { Worker } from 'node:worker_threads';
import { AtomicWriteError } from '../../core/foundation/atomic-fs.mjs';
import { importSqlite, openSqliteWalSync } from '../../core/foundation/sqlite-runtime.mjs';
import * as audio from './index.mjs';

function makeTempDir(t, prefix = 'bm-audio-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// 递归列出目录下全部文件（含原子写临时文件）的相对路径；目录不存在时视为空
function listFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? listFiles(full).map(rel => path.join(entry.name, rel)) : [entry.name];
  });
}

// 建文件符号链接。只有 Windows 缺「创建符号链接」特权（EPERM / ENOTSUP）时返回 false，由调用方退回到不依赖链接的断言；
// 其它平台与其它错误一律如实抛出，不把真实故障吞成「平台不支持」。
function symlinkFile(target, linkPath) {
  try {
    fs.symlinkSync(target, linkPath, 'file');
    return true;
  } catch (err) {
    if (process.platform === 'win32' && (err.code === 'EPERM' || err.code === 'ENOTSUP')) return false;
    throw err;
  }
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

async function runConcurrentNodeWorkers(script, argLists, { timeoutMs = 30_000 } = {}) {
  const execAsync = promisify(execFile);
  const settled = await Promise.allSettled(
    argLists.map(args => execAsync(
      process.execPath,
      ['--input-type=module', '-e', script, ...args],
      { timeout: timeoutMs, killSignal: 'SIGKILL', windowsHide: true },
    )),
  );
  const failed = settled.filter(item => item.status === 'rejected');
  if (failed.length > 0) {
    throw failed[0].reason;
  }
  return settled.map(item => item.value);
}

test('多个 Node 进程并发向同一锁发布各自条目', async t => {
  const dir = makeTempDir(t), lockPath = path.join(dir, 'audio.lock.json');
  const script = `import { resolveSfx } from ${JSON.stringify(new URL('./resolve-sfx.mjs', import.meta.url).href)};
    const [lockPath, prefix] = process.argv.slice(1);
    for (let i = 0; i < 8; i++) await resolveSfx({ cueId: prefix + i }, { lockPath,
      proceduralSynth: () => ({ bytes: Uint8Array.of(1) }) });`;
  await runConcurrentNodeWorkers(script, ['a', 'b', 'c', 'd'].map(prefix => [lockPath, prefix]));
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

// 回归 PR #130 复核 R1 P1-1：guard 库路径曾未经校验直接交给 SQLite，符号链接（含悬空）会让它在受控目录之外建库或改写外部库。
test('音频锁 guard 是符号链接时拒收：外部既有库零改写、悬空链接的目标不被创建、伴生 -wal/-shm/-journal 同样拒收', async t => {
  const dir = makeTempDir(t), outside = makeTempDir(t, 'bm-audio-outside-');
  const lockPath = path.join(dir, 'audio.lock.json');
  const guardPath = `${lockPath}.guard.sqlite`;
  const options = { lockPath, byoAdapter: () => ({ bytes: makeFakeWavBytes('guard'), license: 'cc0' }) };
  const rejected = cueId => assert.rejects(audio.resolveSfx({ cueId }, options),
    err => err instanceof audio.AudioLockError && err.code === 'AUDIO_LOCK_TRAVERSAL');

  const externalDb = path.join(outside, 'external.sqlite');
  const { DatabaseSync } = await importSqlite();
  const writer = new DatabaseSync(externalDb);
  writer.exec("CREATE TABLE marker (value TEXT); INSERT INTO marker VALUES ('untouched');");
  writer.close();
  const before = audio.sha256File(externalDb);

  if (symlinkFile(externalDb, guardPath)) {
    // (a) 指向目录外既有 SQLite 库：拒收，外部库字节不变、日志模式仍是 delete，也没有伴生 -wal / -shm
    await rejected('guard_symlink');
    assert.equal(audio.sha256File(externalDb), before, '外部库一个字节都不能被改写');

    // (b) 指向目录外不存在路径的悬空链接：同样拒收，且外部目标文件没有被创建
    const danglingTarget = path.join(outside, 'not-created.sqlite');
    fs.unlinkSync(guardPath);
    symlinkFile(danglingTarget, guardPath);
    await rejected('guard_dangling');
    assert.equal(fs.lstatSync(guardPath).isSymbolicLink(), true, '悬空链接原样留着，不被本次调用动');
    assert.equal(fs.existsSync(danglingTarget), false, '悬空链接的目标不得被创建');

    // (c) guard 本体不存在但伴生 -wal / -shm / -journal 是符号链接：SQLite 会顺着它往外写，同样拒收
    fs.unlinkSync(guardPath);
    let sidecars = 0;
    for (const suffix of ['-wal', '-shm', '-journal']) {
      symlinkFile(path.join(outside, `sidecar${suffix}.sqlite`), guardPath + suffix);
      await rejected('guard_sidecar');
      assert.equal(fs.existsSync(path.join(outside, `sidecar${suffix}.sqlite`)), false);
      fs.unlinkSync(guardPath + suffix);
      sidecars += 1;
    }
    t.diagnostic(`拒收用例=${2 + sidecars} 既有库symlink=1 悬空symlink=1 伴生symlink=${sidecars}`);

    // 整个过程中锁与缓存都没有落任何产物
    assert.equal(fs.existsSync(lockPath), false);
    assert.deepEqual(listFiles(dir), []);
  } else {
    // 该平台建不了文件符号链接：链接式攻击面在本地不存在，退回到「普通文件 guard」照常发布的正向断言
    t.diagnostic('符号链接不可用（Windows EPERM/ENOTSUP）：拒收用例=0，退回普通文件 guard 正向断言');
    const res = await audio.resolveSfx({ cueId: 'guard_plain' }, options);
    assert.equal(res.tier, 'tier1_byo');
    assert.equal(fs.lstatSync(guardPath).isSymbolicLink(), false);
    assert.deepEqual(Object.keys(audio.loadAudioLock(lockPath).entries), ['guard_plain']);
    assert.deepEqual(listFiles(path.join(dir, 'audio_cache')), [path.relative(path.join(dir, 'audio_cache'), res.path)]);
  }

  // 目录外只有原来那个库，内容原样、日志模式未被改成 WAL
  assert.equal(audio.sha256File(externalDb), before, '外部库一个字节都不能被改写');
  assert.deepEqual(fs.readdirSync(outside), ['external.sqlite']);
  const reader = new DatabaseSync(externalDb, { readOnly: true });
  assert.equal(reader.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
  assert.deepEqual(reader.prepare('SELECT value FROM marker').all().map(row => ({ ...row })), [{ value: 'untouched' }]);
  reader.close();
});

// 回归 PR #130 复核 R1 P1-2：最终音频曾在拿写锁之前就落盘，并发败者与发布失败的文件会永久孤立在 audio_cache/。
test('同 cueKey 并发两路产出不同字节：仅胜者入锁，败者不留孤儿，双方拿到同一 sha256', async t => {
  const dir = makeTempDir(t), lockPath = path.join(dir, 'audio.lock.json');
  const cacheDir = path.join(dir, 'audio_cache');
  // 闸门：两路都过了 tier0_lock miss、各自产出不同字节后一起放行，保证真的同时进入发布
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let arrived = 0;
  const byoAdapter = tag => async () => {
    if (++arrived === 2) release();
    await gate;
    return { bytes: makeFakeWavBytes(tag), license: 'cc0' };
  };
  const spec = { cueId: 'race' };

  const racers = await Promise.all(['left', 'right'].map(tag => audio.resolveSfx(spec, { lockPath, cacheDir, byoAdapter: byoAdapter(tag) })));
  const [loser] = racers.filter(res => res.tier === 'tier0_lock');
  const [winner] = racers.filter(res => res.tier === 'tier1_byo');
  assert.equal(loser.cacheHit, true);
  assert.equal(loser.sha256, winner.sha256);
  assert.equal(loser.path, winner.path);
  assert.equal(audio.sha256File(winner.path), winner.sha256);
  const files = listFiles(cacheDir);
  t.diagnostic(`并发路数=2 audio_cache 文件数=${files.length}`);
  assert.deepEqual(files, [path.relative(cacheDir, winner.path)], '最终音频严格只有一个文件：零败者孤儿、零临时残留');
  const loaded = audio.loadAudioLock(lockPath);
  assert.deepEqual(Object.keys(loaded.entries), ['race']);
  assert.equal(loaded.entries.race.sha256, winner.sha256);
  const replay = await audio.resolveSfx(spec, { lockPath });
  assert.equal(replay.tier, 'tier0_lock');
  assert.equal(replay.sha256, winner.sha256);
  assert.deepEqual(listFiles(cacheDir), [path.relative(cacheDir, winner.path)]);
});

test('多个 Node 进程对同一 cueKey 并发发布不同字节：各进程拿到同一 sha256，最终音频仍只有一个文件', async t => {
  const dir = makeTempDir(t), lockPath = path.join(dir, 'audio.lock.json');
  const cacheDir = path.join(dir, 'audio_cache');
  const script = `import { resolveSfx } from ${JSON.stringify(new URL('./resolve-sfx.mjs', import.meta.url).href)};
    const [lockPath, tag] = process.argv.slice(1);
    const res = await resolveSfx({ cueId: 'race' }, { lockPath,
      proceduralSynth: () => ({ bytes: new TextEncoder().encode(tag) }) });
    process.stdout.write(res.sha256);`;
  const outputs = await runConcurrentNodeWorkers(script, ['a', 'b', 'c', 'd'].map(tag => [lockPath, tag]));
  const digests = new Set(outputs.map(out => out.stdout));
  assert.equal(digests.size, 1);
  const files = listFiles(cacheDir);
  t.diagnostic(`并发进程数=4 audio_cache 文件数=${files.length}`);
  assert.equal(files.length, 1);
  assert.equal(createHash('sha256').update(fs.readFileSync(path.join(cacheDir, files[0]))).digest('hex'), [...digests][0]);
  assert.deepEqual(Object.keys(audio.loadAudioLock(lockPath).entries), ['race']);
});

test('guard 路径被目录占用致发布抛错：audio_cache 零残留（无最终音频、无临时文件），锁文件不落', async t => {
  const dir = makeTempDir(t), lockPath = path.join(dir, 'audio.lock.json');
  const cacheDir = path.join(dir, 'audio_cache');
  fs.mkdirSync(`${lockPath}.guard.sqlite`);
  await assert.rejects(audio.resolveSfx({ cueId: 'blocked' }, { lockPath, cacheDir,
    byoAdapter: () => ({ bytes: makeFakeWavBytes('blocked'), license: 'cc0' }) }));
  assert.equal(fs.existsSync(lockPath), false);
  assert.deepEqual(listFiles(cacheDir), []);
});

test('候选被评审否决：audio_cache 既无最终音频也无临时文件，锁文件不落', async t => {
  const dir = makeTempDir(t), lockPath = path.join(dir, 'audio.lock.json');
  const cacheDir = path.join(dir, 'audio_cache');
  await assert.rejects(audio.resolveSfx({ cueId: 'rejected' }, { lockPath, cacheDir, offline: true,
    byoAdapter: () => ({ bytes: makeFakeWavBytes('rejected'), license: 'cc0' }),
    judge: () => ({ ok: false }) }), audio.SfxResolveError);
  assert.equal(fs.existsSync(lockPath), false);
  assert.deepEqual(listFiles(cacheDir), []);
});

test('持锁提交后落锁失败：撤回本次新提交的音频，既有同哈希内容文件不被误删', async t => {
  const dir = makeTempDir(t), lockPath = path.join(dir, 'audio.lock.json');
  const cacheDir = path.join(dir, 'audio_cache');
  // 第一条 cue 正常发布：它的内容文件已被锁条目引用，之后任何回滚都不得删掉它
  const first = await audio.resolveSfx({ cueId: 'kept' }, { lockPath, cacheDir,
    byoAdapter: () => ({ bytes: makeFakeWavBytes('shared'), license: 'cc0', sourceId: 'same' }) });
  const lockBefore = fs.readFileSync(lockPath, 'utf8');

  // 只让「写锁文件」这一步的 rename 失败：音频提交本身照常成功，逼出提交之后的回滚路径
  const realRename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (to === lockPath) throw Object.assign(new Error('simulated lock write failure'), { code: 'EIO' });
    return realRename(from, to);
  };
  try {
    // (a) 同字节同来源：最终路径与第一条 cue 相同、早已存在，回滚不得误删
    await assert.rejects(audio.resolveSfx({ cueId: 'same-file' }, { lockPath, cacheDir,
      byoAdapter: () => ({ bytes: makeFakeWavBytes('shared'), license: 'cc0', sourceId: 'same' }) }),
    err => err instanceof AtomicWriteError && err.stage === 'rename');
    // (b) 新内容：最终路径由本次新提交，回滚必须删掉，缓存里只剩第一条 cue 的文件
    await assert.rejects(audio.resolveSfx({ cueId: 'orphan' }, { lockPath, cacheDir,
      byoAdapter: () => ({ bytes: makeFakeWavBytes('orphan'), license: 'cc0', sourceId: 'other' }) }),
    err => err instanceof AtomicWriteError && err.stage === 'rename');
  } finally {
    fs.renameSync = realRename;
  }

  const files = listFiles(cacheDir);
  t.diagnostic(`落锁失败次数=2 audio_cache 文件数=${files.length}`);
  assert.deepEqual(files, [path.relative(cacheDir, first.path)]);
  assert.equal(fs.readFileSync(lockPath, 'utf8'), lockBefore, '落锁失败后锁文件保持原样');
  const loaded = audio.loadAudioLock(lockPath);
  assert.deepEqual(Object.keys(loaded.entries), ['kept']);
  assert.equal(audio.verifyLockEntry(loaded.entries.kept, cacheDir).entry.sha256, first.sha256);

  // 恢复后重试全部成功：三条 cue 指向两个内容文件，重试不留任何残留
  for (const [cueId, bytes, sourceId] of [['same-file', 'shared', 'same'], ['orphan', 'orphan', 'other']]) {
    const res = await audio.resolveSfx({ cueId }, { lockPath, cacheDir,
      byoAdapter: () => ({ bytes: makeFakeWavBytes(bytes), license: 'cc0', sourceId }) });
    assert.equal(res.tier, 'tier1_byo');
  }
  assert.deepEqual(Object.keys(audio.loadAudioLock(lockPath).entries), ['kept', 'orphan', 'same-file']);
  assert.equal(listFiles(cacheDir).length, 2);
});

// 回归 Codex #4873949959：judge 必须拿到已落盘可读的暂存路径，同时最终缓存落盘严格推迟到 judge 通过并提交之后。
test('resolveSfx：judge 可同步读取 candidate.path 校验内容，拒绝回落且无最终缓存残留', async t => {
  const dir = makeTempDir(t);
  const lockPath = path.join(dir, 'audio.lock.json');
  const cacheDir = path.join(dir, 'audio_cache');
  const rejectedBytes = makeFakeWavBytes('reject-me');
  const acceptedBytes = makeFakeWavBytes('accept-me');
  const seen = [];

  const res = await audio.resolveSfx(
    { cueId: 'judge-reads-staged', query: 'metal hit' },
    {
      lockPath,
      cacheDir,
      offline: true,
      byoAdapter: () => ({ bytes: rejectedBytes, sourceId: 'bad_bytes', license: 'cc0' }),
      proceduralSynth: () => ({ bytes: acceptedBytes, sourceId: 'good_bytes' }),
      judge: cand => {
        const buf = fs.readFileSync(cand.path);
        const expectedFinal = path.join(cacheDir, cand.cachePath);
        seen.push({
          tier: cand.tier,
          judgePath: cand.path,
          expectedFinal,
          finalExistsDuringJudge: fs.existsSync(expectedFinal),
          matchesRejected: Buffer.compare(buf, rejectedBytes) === 0,
          matchesAccepted: Buffer.compare(buf, acceptedBytes) === 0,
        });
        return { ok: Buffer.compare(buf, acceptedBytes) === 0 };
      },
    },
  );

  assert.equal(seen.length, 2);
  assert.equal(seen[0].tier, 'tier1_byo');
  assert.equal(seen[0].matchesRejected, true);
  assert.equal(seen[0].finalExistsDuringJudge, false, 'judge 时最终缓存文件尚未提交');
  assert.notEqual(seen[0].judgePath, seen[0].expectedFinal);
  assert.equal(seen[1].tier, 'tier3_procedural');
  assert.equal(seen[1].matchesAccepted, true);
  assert.equal(seen[1].finalExistsDuringJudge, false, 'judge 时最终缓存文件尚未提交');
  assert.notEqual(seen[1].judgePath, seen[1].expectedFinal);

  assert.equal(res.tier, 'tier3_procedural');
  assert.equal(fs.existsSync(res.path), true);
  assert.equal(audio.sha256File(res.path), res.sha256);
  assert.deepEqual(listFiles(cacheDir), [path.relative(cacheDir, res.path)], '仅保留通过层最终文件，临时文件与被拒层零残留');
  assert.equal(fs.existsSync(seen[0].judgePath), false);
  assert.equal(fs.existsSync(seen[1].judgePath), false);

  // 全层级被可读 judge 拒绝时 Fail-Closed 且缓存零残留
  const failDir = makeTempDir(t, 'bm-audio-judge-fail-');
  const failLock = path.join(failDir, 'audio.lock.json');
  const failCache = path.join(failDir, 'audio_cache');
  await assert.rejects(
    () => audio.resolveSfx(
      { cueId: 'all-rejected' },
      {
        lockPath: failLock,
        cacheDir: failCache,
        offline: true,
        byoAdapter: () => ({ bytes: rejectedBytes, sourceId: 'only_bad', license: 'cc0' }),
        judge: cand => ({ ok: fs.readFileSync(cand.path).includes('never-match') }),
      },
    ),
    err => err instanceof audio.SfxResolveError && err.code === 'AUDIO_SFX_UNRESOLVED',
  );
  assert.equal(fs.existsSync(failLock), false);
  assert.deepEqual(listFiles(failCache), []);
});

// 回归 Codex #4873949985：saveAudioLock 在 rename 之后失败（如 fsyncDir）时保留已引用音频，避免制造 AUDIO_LOCK_MISSING 坏锁。
test('saveAudioLock 在 rename 之后失败（fsyncDir / 落盘后异常）：保留已引用音频，后续不报 AUDIO_LOCK_MISSING', async t => {
  const dir = makeTempDir(t);
  const lockPath = path.join(dir, 'audio.lock.json');
  const cacheDir = path.join(dir, 'audio_cache');
  const realOpen = fs.openSync;
  const realRename = fs.renameSync;

  // (a) 模拟 rename 之后目录 fsyncDir 阶段失败（非 Windows 走真实 atomicWriteFileSync 的 fsyncDir 阶段；Windows 走已 rename 后抛错）
  if (process.platform !== 'win32') {
    fs.openSync = (target, flags, mode) => {
      if (target === dir && flags === 'r') {
        throw Object.assign(new Error('simulated dir fsync open failure'), { code: 'EIO' });
      }
      return realOpen(target, flags, mode);
    };
  } else {
    fs.renameSync = (from, to) => {
      if (to === lockPath) {
        realRename(from, to);
        throw Object.assign(new Error('simulated post-rename failure'), { code: 'EIO' });
      }
      return realRename(from, to);
    };
  }
  try {
    await assert.rejects(
      () => audio.resolveSfx(
        { cueId: 'after-rename-fsyncdir' },
        { lockPath, cacheDir, byoAdapter: () => ({ bytes: makeFakeWavBytes('fsyncdir-kept'), license: 'cc0', sourceId: 'fsyncdir_src' }) },
      ),
      err => err instanceof AtomicWriteError && (process.platform === 'win32' || err.stage === 'fsyncDir'),
    );
  } finally {
    fs.openSync = realOpen;
    fs.renameSync = realRename;
  }

  // (b) 即使异常 stage 不是 'fsyncDir'，只要锁文件 rename 已生效且包含本次条目，同样保留已引用音频
  fs.renameSync = (from, to) => {
    if (to === lockPath) {
      realRename(from, to);
      throw Object.assign(new Error('simulated post-rename error'), { code: 'EIO' });
    }
    return realRename(from, to);
  };
  try {
    await assert.rejects(
      () => audio.resolveSfx(
        { cueId: 'after-rename-disk' },
        { lockPath, cacheDir, byoAdapter: () => ({ bytes: makeFakeWavBytes('disk-kept'), license: 'cc0', sourceId: 'disk_src' }) },
      ),
      err => err instanceof AtomicWriteError,
    );
  } finally {
    fs.renameSync = realRename;
  }

  const loaded = audio.loadAudioLock(lockPath);
  assert.deepEqual(Object.keys(loaded.entries), ['after-rename-disk', 'after-rename-fsyncdir']);
  assert.equal(listFiles(cacheDir).length, 2, '已生效锁条目的音频文件必须全部保留');

  for (const cueId of ['after-rename-fsyncdir', 'after-rename-disk']) {
    const replay = await audio.resolveSfx({ cueId }, { lockPath, cacheDir });
    assert.equal(replay.tier, 'tier0_lock');
    assert.equal(replay.cacheHit, true);
    assert.equal(fs.existsSync(replay.path), true);
  }
});

test('同目录默认 audio_cache 暂存与 commit 遇 fsyncDir/写入 EIO 时不残留 .tmp 或孤儿文件', async t => {
  const dir = makeTempDir(t);
  const lockPath = path.join(dir, 'audio.lock.json');
  const cacheDir = path.join(dir, 'audio_cache');
  const tierDir = path.join(cacheDir, 'tier1_byo');

  // 1. 暂存落盘阶段 fsyncSync 抛 EIO：临时文件立即清理，不残留 .tmp。
  const realFsync = fs.fsyncSync;
  let trippedStage = false;
  fs.fsyncSync = fd => {
    if (!trippedStage) {
      trippedStage = true;
      throw Object.assign(new Error('simulated staging fsync EIO'), { code: 'EIO' });
    }
    return realFsync(fd);
  };
  try {
    await assert.rejects(
      () => audio.resolveSfx(
        { cueId: 'stage-eio' },
        { lockPath, byoAdapter: () => ({ bytes: makeFakeWavBytes('stage-eio'), license: 'cc0' }) },
      ),
      { code: 'EIO' },
    );
  } finally {
    fs.fsyncSync = realFsync;
  }
  assert.equal(fs.existsSync(lockPath), false);
  assert.deepEqual(listFiles(cacheDir), []);

  // 2. commit 阶段目录 fsyncDir（Windows 走 post-rename）抛 EIO：清掉本次新建目标与 .tmp，不写锁文件。
  const realOpen = fs.openSync;
  const realRename = fs.renameSync;
  if (process.platform !== 'win32') {
    fs.openSync = (target, flags, mode) => {
      if (target === tierDir && flags === 'r') {
        throw Object.assign(new Error('simulated cache fsyncDir EIO'), { code: 'EIO' });
      }
      return realOpen(target, flags, mode);
    };
  } else {
    fs.renameSync = (from, to) => {
      if (path.dirname(to) === tierDir) {
        realRename(from, to);
        throw Object.assign(new Error('simulated cache commit EIO'), { code: 'EIO' });
      }
      return realRename(from, to);
    };
  }
  try {
    await assert.rejects(
      () => audio.resolveSfx(
        { cueId: 'commit-eio' },
        { lockPath, byoAdapter: () => ({ bytes: makeFakeWavBytes('commit-eio'), license: 'cc0' }) },
      ),
      err => err instanceof AtomicWriteError && (process.platform === 'win32' || err.stage === 'fsyncDir'),
    );
  } finally {
    fs.openSync = realOpen;
    fs.renameSync = realRename;
  }
  assert.equal(fs.existsSync(lockPath), false);
  assert.deepEqual(listFiles(cacheDir), []);
});

// 回归 main CI windows-paths (tests-api-prod) SQLITE_BUSY：publishEntry 此前沿用 5s BUSY_TIMEOUT_MS，
// Windows 多进程并发排队超过 5s 即在 withSqliteTxSync BEGIN IMMEDIATE 抛 errcode 5。
test('publishEntry 外部持有 guard.sqlite 写锁超过旧 5s 阈值后仍确定性收敛且零孤儿文件', async t => {
  const dir = makeTempDir(t);
  const lockPath = path.join(dir, 'audio.lock.json');
  const cacheDir = path.join(dir, 'audio_cache');
  const guardPath = `${lockPath}.guard.sqlite`;
  const init = openSqliteWalSync(guardPath);
  init.close();

  const sqliteEntry = new URL('../../core/foundation/sqlite-runtime.mjs', import.meta.url).href;
  const worker = new Worker(`
    import { parentPort, workerData } from 'node:worker_threads';
    import { openSqliteWalSync } from ${JSON.stringify(sqliteEntry)};
    const guard = openSqliteWalSync(workerData.guardPath);
    guard.db.exec('BEGIN IMMEDIATE');
    parentPort.postMessage('locked');
    setTimeout(() => {
      try { guard.db.exec('COMMIT'); } finally { guard.close(); }
      parentPort.postMessage('released');
    }, workerData.holdMs);
  `, { eval: true, workerData: { guardPath, holdMs: 5_200 } });

  try {
    const locked = new Promise((resolve, reject) => {
      worker.once('error', reject);
      worker.once('message', msg => resolve(msg));
    });
    assert.equal(await locked, 'locked');

    const released = new Promise((resolve, reject) => {
      worker.once('error', reject);
      worker.once('message', msg => resolve(msg));
    });

    const res = await audio.resolveSfx(
      { cueId: 'after-long-guard-lock' },
      { lockPath, cacheDir, proceduralSynth: () => ({ bytes: makeFakeWavBytes('after-long-lock') }) },
    );
    assert.equal(await released, 'released');
    assert.equal(res.tier, 'tier3_procedural');
    assert.equal(res.cueKey, 'after-long-guard-lock');
    assert.deepEqual(Object.keys(audio.loadAudioLock(lockPath).entries), ['after-long-guard-lock']);
    assert.deepEqual(listFiles(cacheDir), [path.relative(cacheDir, res.path)]);
  } finally {
    await worker.terminate();
  }
});
