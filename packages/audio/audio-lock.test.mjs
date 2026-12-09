// packages/audio 单元测试：确定性音频资产锁（audio.lock.json）与 core .bne 清单容器校验、匹配的 Fail-Closed 边界。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  ALLOWED_LICENSES, AUDIO_LOCK_SCHEMA, AudioLockError, BLOCKED_NON_COMMERCIAL_MODELS, POLICY_GPU_BNE_FIRST,
  POLICY_REAL_FIRST, VALID_POLICIES, VALID_TIERS, assertCommercialSafeProvenance, computeCueKey, loadAudioLock,
  safeUnderDir, saveAudioLock, validateLockEntry, validateRelPath, verifyLockEntry,
} from './audio-lock.mjs';
import {
  BNE_MAGIC, BNE_MAGIC_BYTES, CORE_BNE_MANIFEST_SCHEMA, CoreBneError,
  inspectBneHeader, loadCoreBneManifest, matchCoreBneAsset,
} from './core-bne.mjs';

const sha = data => createHash('sha256').update(data).digest('hex');
const withTmp = fn => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'audio-lock-'));
  try { return fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
};
const bne = (fill, len = 8) => Uint8Array.from({ length: len }, (_, i) => (i < 4 ? BNE_MAGIC_BYTES[i] : fill));
const entry = (over = {}) => ({ cache_path: 'sfx/click.wav', sha256: 'a'.repeat(64), tier: 'tier0_lock',
  source_id: 'cue:click', license: 'cc0', policy: 'real_first', duration_s: 0.5, ...over });
const lockDoc = entries => ({ schema: AUDIO_LOCK_SCHEMA, policy: POLICY_REAL_FIRST, entries });

test('audio-lock 常量：schema、策略、层级与许可白名单冻结且自洽', () => {
  assert.equal(AUDIO_LOCK_SCHEMA, 'beiming.audio-lock/1');
  assert.ok(VALID_POLICIES.includes(POLICY_REAL_FIRST) && VALID_POLICIES.includes(POLICY_GPU_BNE_FIRST));
  assert.ok(VALID_TIERS.includes('tier0_lock') && VALID_TIERS.includes('tier3_procedural'));
  assert.ok(ALLOWED_LICENSES.includes('cc0') && ALLOWED_LICENSES.includes('owner-confirmed'));
  assert.ok(BLOCKED_NON_COMMERCIAL_MODELS.includes('tangoflux'));
  assert.ok(Object.isFrozen(VALID_POLICIES) && Object.isFrozen(VALID_TIERS) && Object.isFrozen(ALLOWED_LICENSES));
});

test('validateRelPath：归一化 Windows 分隔符并拦截绝对路径、盘符与穿越', () => {
  assert.equal(validateRelPath('sfx/click.wav'), 'sfx/click.wav');
  assert.equal(validateRelPath('sfx\\sub\\click.wav'), 'sfx/sub/click.wav');
  assert.equal(validateRelPath('a//b/c.wav'), 'a/b/c.wav');
  const drive = 'C:';
  for (const bad of ['', ' ', '../up.wav', '/abs/up.wav', `${drive}\\up.wav`, `${drive}/up.wav`, 'a/../up.wav', 'a\\..\\up.wav', 'x\0y.wav', './dot.wav']) {
    assert.throws(() => validateRelPath(bad), err => err instanceof AudioLockError && err.code === 'AUDIO_LOCK_TRAVERSAL', bad);
  }
});

test('assertCommercialSafeProvenance：拦截非商用音频生成模型来源（#286 红线）', () => {
  assert.throws(() => assertCommercialSafeProvenance('生成器 tangoflux 变体'), err => err.code === 'AUDIO_LICENSE_REJECTED');
  assert.throws(() => assertCommercialSafeProvenance({ generator: 'hunyuanvideo-foley' }), AudioLockError);
  assert.doesNotThrow(() => assertCommercialSafeProvenance({ generator: 'procedural' }));
});

test('validateLockEntry：归一化、冻结并负向拦截非法 sha/tier/license/policy/duration/穿越', () => {
  const e = validateLockEntry(entry(), 'cue_1');
  assert.equal(e.cache_path, 'sfx/click.wav');
  assert.equal(e.duration_s, 0.5);
  assert.deepEqual(e.meta, {});
  assert.ok(Object.isFrozen(e) && Object.isFrozen(e.meta));
  assert.deepEqual(validateLockEntry(entry({ meta: { tags: ['soft'], sr: 48000, dropped: 'x' } })).meta, { sr: 48000, tags: ['soft'] });
  assert.throws(() => validateLockEntry(entry({ sha256: 'xyz' })), AudioLockError);
  assert.throws(() => validateLockEntry(entry({ tier: 'nope' })), AudioLockError);
  assert.throws(() => validateLockEntry(entry({ license: 'gpl-3.0' })), err => err.code === 'AUDIO_LICENSE_REJECTED');
  assert.throws(() => validateLockEntry(entry({ policy: 'nope' })), AudioLockError);
  assert.throws(() => validateLockEntry(entry({ duration_s: -1 })), AudioLockError);
  assert.throws(() => validateLockEntry(entry({ cache_path: '../escape.wav' })), err => err.code === 'AUDIO_LOCK_TRAVERSAL');
  assert.throws(() => validateLockEntry(entry({ source_id: 'http://user@secret.example' })), AudioLockError);
});

test('saveAudioLock 原子写回（建目录、无临时残留）并原样 loadAudioLock 读回、按键排序', () => {
  withTmp(dir => {
    const doc = lockDoc({ cue_b: entry({ cache_path: 'b.wav', source_id: 'cue_b' }), cue_a: entry({ cache_path: 'a.wav', source_id: 'cue_a' }) });
    const lockPath = path.join(dir, 'locks', 'audio.lock.json');
    assert.equal(saveAudioLock(lockPath, doc), path.resolve(lockPath));
    assert.ok(readFileSync(lockPath, 'utf8').endsWith('\n'));
    assert.deepEqual(readdirSync(path.dirname(lockPath)).filter(f => f.includes('.tmp')), []);
    const loaded = loadAudioLock(lockPath);
    assert.deepEqual(Object.keys(loaded.entries), ['cue_a', 'cue_b']);
    assert.throws(() => loadAudioLock(path.join(dir, 'nope', 'audio.lock.json')), err => err.code === 'AUDIO_LOCK_MISSING');
  });
});

test('verifyLockEntry：缓存文件缺失、非空与 sha256 一致性', () => {
  withTmp(dir => {
    const data = Buffer.from('click-audio-bytes');
    writeFileSync(path.join(dir, 'click.wav'), data);
    const good = sha(data);
    assert.equal(verifyLockEntry(entry({ cache_path: 'click.wav', sha256: good }), dir).fullPath, path.join(dir, 'click.wav'));
    assert.throws(() => verifyLockEntry(entry({ cache_path: 'missing.wav', sha256: good }), dir), err => err.code === 'AUDIO_LOCK_MISSING');
    assert.throws(() => verifyLockEntry(entry({ cache_path: 'click.wav', sha256: 'b'.repeat(64) }), dir), err => err.code === 'AUDIO_LOCK_DIGEST_MISMATCH');
  });
});

test('computeCueKey：确定性、参数敏感，敏感 cueId 打码', () => {
  assert.equal(computeCueKey({ query: 'click', seed: 1 }), computeCueKey({ query: 'click', seed: 1 }));
  assert.notEqual(computeCueKey({ query: 'click', seed: 1 }), computeCueKey({ query: 'click', seed: 2 }));
  assert.equal(computeCueKey({ cueId: 'plain-cue' }), 'plain-cue');
  assert.notEqual(computeCueKey({ cueId: 'http://user@secret' }), 'http://user@secret');
  assert.throws(() => computeCueKey({ seed: 1.5 }), RangeError);
  assert.throws(() => computeCueKey({ cueId: '  ' }), RangeError);
});

test('safeUnderDir：拒绝经符号链接逃逸目录', () => {
  withTmp(dir => {
    const inside = path.join(dir, 'pack');
    const outside = path.join(dir, 'outside');
    mkdirSync(inside);
    mkdirSync(outside);
    writeFileSync(path.join(inside, 'a.wav'), 'x');
    writeFileSync(path.join(outside, 'leak.wav'), 'secret');
    let linked = true;
    try { symlinkSync(outside, path.join(inside, 'link'), 'dir'); } catch { linked = false; }
    if (linked) assert.throws(() => safeUnderDir(inside, 'link/leak.wav'), err => err.code === 'AUDIO_LOCK_TRAVERSAL');
    assert.equal(safeUnderDir(inside, 'a.wav'), path.join(inside, 'a.wav'));
  });
});

test('inspectBneHeader：校验 BNE1 魔数、返回 sha256，拒绝截断/超限/非文件', () => {
  const payload = bne(0x41);
  const header = inspectBneHeader(payload);
  assert.equal(header.magic, BNE_MAGIC);
  assert.equal(header.bytes, 8);
  assert.equal(header.sha256, sha(payload));
  assert.ok(header.valid === true && Object.isFrozen(header));
  assert.throws(() => inspectBneHeader(Uint8Array.from([0, 1, 2, 3, 4, 5, 6, 7])), CoreBneError);
  assert.throws(() => inspectBneHeader(Uint8Array.from(BNE_MAGIC_BYTES)), CoreBneError);
  assert.throws(() => inspectBneHeader(payload, { maxBytes: 4 }), CoreBneError);
  withTmp(dir => {
    const p = path.join(dir, 'x.bne');
    writeFileSync(p, payload);
    assert.equal(inspectBneHeader(p).sha256, sha(payload));
    assert.throws(() => inspectBneHeader(path.join(dir, 'missing.bne')), err => err.code === 'AUDIO_BNE_MISSING');
  });
});

test('loadCoreBneManifest：解析清单、校验 sha256 与总预算、排序并负向拦截', () => {
  withTmp(dir => {
    const a = bne(0x41);
    const b = bne(0x42, 12);
    writeFileSync(path.join(dir, 'a.bne'), a);
    writeFileSync(path.join(dir, 'b.bne'), b);
    const manifest = {
      schema: CORE_BNE_MANIFEST_SCHEMA,
      assets: [
        { id: 'click', path: 'a.bne', license: 'cc0', sha256: sha(a), duration_s: 0.5 },
        { id: 'boom', path: 'b.bne', license: 'cc0', sha256: sha(b), duration_s: 2, sr: 44100, title: '低音爆炸', category: 'sfx', tags: ['boom', 'impact'] },
      ],
    };
    writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
    const m = loadCoreBneManifest(dir);
    assert.deepEqual(m.assets.map(x => x.id), ['boom', 'click']);
    assert.equal(m.totalBytes, a.length + b.length);
    assert.equal(m.assets[0].sampleRate, 44100);
    assert.equal(m.assets[1].sampleRate, 48000);
    assert.ok(m.assets[0].tags.includes('boom'));
    const write = (file, doc) => writeFileSync(path.join(dir, file), JSON.stringify(doc));
    write('bad-digest.json', { assets: [{ id: 'x', path: 'a.bne', license: 'cc0', sha256: 'f'.repeat(64) }] });
    assert.throws(() => loadCoreBneManifest(dir, { manifestFile: 'bad-digest.json' }), err => err.code === 'AUDIO_BNE_DIGEST_MISMATCH');
    write('dup.json', { assets: [{ id: 'x', path: 'a.bne', license: 'cc0' }, { id: 'x', path: 'b.bne', license: 'cc0' }] });
    assert.throws(() => loadCoreBneManifest(dir, { manifestFile: 'dup.json' }), CoreBneError);
    write('lic.json', { assets: [{ id: 'x', path: 'a.bne', license: 'gpl-3.0' }] });
    assert.throws(() => loadCoreBneManifest(dir, { manifestFile: 'lic.json' }), err => err.code === 'AUDIO_LICENSE_REJECTED');
    write('big.json', { assets: [{ id: 'x', path: 'b.bne', license: 'cc0' }] });
    assert.throws(() => loadCoreBneManifest(dir, { manifestFile: 'big.json', maxPackBytes: 8 }), CoreBneError);
  });
});

test('matchCoreBneAsset：按 id 精确、分类与标签命中择优，负向返回 null', () => {
  const manifest = { assets: [
    { id: 'sfx_click', title: '点击', category: 'ui', tags: ['click', 'ui'] },
    { id: 'sfx_boom', title: '爆炸', category: 'sfx', tags: ['boom', 'impact'] },
  ] };
  assert.equal(matchCoreBneAsset(manifest, { query: 'sfx_click' }).id, 'sfx_click');
  assert.equal(matchCoreBneAsset(manifest, { query: 'boom' }).id, 'sfx_boom');
  assert.equal(matchCoreBneAsset(manifest, { category: 'ui' }).id, 'sfx_click');
  assert.equal(matchCoreBneAsset(manifest, { tags: ['impact'] }).id, 'sfx_boom');
  assert.equal(matchCoreBneAsset(manifest, { query: '不存在' }), null);
  assert.equal(matchCoreBneAsset(manifest, {}), null);
  assert.equal(matchCoreBneAsset({ assets: [] }), null);
});
