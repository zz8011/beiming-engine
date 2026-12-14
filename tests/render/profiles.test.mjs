// 交付档位响度解析测试：验证 engine/production/profiles.mjs 与 engine/render/lib/profiles.mjs
// 按 engine/render/lib/qa-profiles.mjs 的口径读取 audio.loudness.{integrated,tolerance,truePeak} 及别名，
// 广播档不再退回默认响度，且仓库其余全部交付档位解析结果保持不变。
//   node --test tests/render/profiles.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadProfiles as loadRepoProfiles, PROFILES_PATH } from '../../engine/production/profiles.mjs';
import { loadProfiles as loadRenderProfiles, resolveProfile as resolveRenderProfile } from '../../engine/render/lib/profiles.mjs';
import { loadProfiles as loadQaProfiles, resolveProfile as resolveQaProfile } from '../../engine/render/lib/qa-profiles.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function withTempProfiles(doc, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-prof-loud-'));
  try {
    const file = path.join(dir, PROFILES_PATH);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(doc));
    return fn(dir, file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('engine/render/lib/profiles.mjs 广播档 broadcast-1080p25：返回 -23 LUFS / ±0.5 LU / -1 dBTP，不退回默认值', () => {
  const render = resolveRenderProfile('broadcast-1080p25', ROOT);
  const qa = resolveQaProfile(loadQaProfiles({ root: ROOT }), 'broadcast-1080p25', null);

  assert.equal(render.source, PROFILES_PATH);
  assert.deepEqual(render.audio, {
    targetLUFS: -23,
    toleranceLU: 0.5,
    truePeakDbTP: -1,
    sampleRate: 48000,
    channels: 2,
  });

  assert.equal(render.audio.targetLUFS, qa.audio.integratedLufs);
  assert.equal(render.audio.toleranceLU, qa.audio.lufsTolerance);
  assert.equal(render.audio.truePeakDbTP, qa.audio.truePeakMaxDbtp);
});

test('engine/production/profiles.mjs 广播档 broadcast-1080p25：按 qa-profiles 口径读出 -23 LUFS / -1 dBTP，不再为 null', () => {
  const repo = loadRepoProfiles(ROOT);
  const qa = resolveQaProfile(loadQaProfiles({ root: ROOT }), 'broadcast-1080p25', null);

  assert.equal(repo.source, PROFILES_PATH);
  const repoBroadcast = repo.profiles.get('broadcast-1080p25');
  assert.equal(repoBroadcast.targetLUFS, -23);
  assert.equal(repoBroadcast.truePeakDbTP, -1);
  assert.equal(repoBroadcast.targetLUFS, qa.audio.integratedLufs);
  assert.equal(repoBroadcast.truePeakDbTP, qa.audio.truePeakMaxDbtp);
});

test('仓库其余全部交付档位：resolveProfile 解析结果与修复前完全一致，且与 QA 口径对齐', () => {
  const expectedOthers = {
    'web-1080p24': {
      id: 'web-1080p24',
      label: '网页 1080p24（新作品默认）',
      width: 1920,
      height: 1080,
      fps: 24,
      audio: { targetLUFS: -14, toleranceLU: 1, truePeakDbTP: -1, sampleRate: 48000, channels: 2 },
      video: { crf: 14, preset: 'medium' },
      source: 'engine/production/profiles.json',
      warnings: [],
    },
    'master-1080p24': {
      id: 'master-1080p24',
      label: '母版 1080p24',
      width: 1920,
      height: 1080,
      fps: 24,
      audio: { targetLUFS: -14, toleranceLU: 1, truePeakDbTP: -1, sampleRate: 48000, channels: 2 },
      video: { crf: 10, preset: 'slow' },
      source: 'engine/production/profiles.json',
      warnings: [],
    },
    'uhd-2160p24': {
      id: 'uhd-2160p24',
      label: '超高清 2160p24',
      width: 3840,
      height: 2160,
      fps: 24,
      audio: { targetLUFS: -14, toleranceLU: 1, truePeakDbTP: -1, sampleRate: 48000, channels: 2 },
      video: { crf: 14, preset: 'medium' },
      source: 'engine/production/profiles.json',
      warnings: [],
    },
    'vertical-1080x1920-30': {
      id: 'vertical-1080x1920-30',
      label: '竖屏 1080×1920 30 fps',
      width: 1080,
      height: 1920,
      fps: 30,
      audio: { targetLUFS: -14, toleranceLU: 1, truePeakDbTP: -1, sampleRate: 48000, channels: 2 },
      video: { crf: 14, preset: 'medium' },
      source: 'engine/production/profiles.json',
      warnings: [],
    },
    'beiming-1040p24': {
      id: 'beiming-1040p24',
      label: '《北冥》样片专用档 1920×1040 24 fps',
      width: 1920,
      height: 1040,
      fps: 24,
      audio: { targetLUFS: -14, toleranceLU: 1, truePeakDbTP: -1, sampleRate: 48000, channels: 2 },
      video: { crf: 14, preset: 'medium' },
      source: 'engine/production/profiles.json',
      warnings: [],
    },
  };

  const repo = loadRepoProfiles(ROOT);
  const renderAll = loadRenderProfiles(ROOT);
  const qaStore = loadQaProfiles({ root: ROOT });

  assert.deepEqual(
    [...renderAll.profiles.keys()].sort(),
    ['beiming-1040p24', 'broadcast-1080p25', 'master-1080p24', 'uhd-2160p24', 'vertical-1080x1920-30', 'web-1080p24'],
  );

  for (const [id, expected] of Object.entries(expectedOthers)) {
    const actual = resolveRenderProfile(id, ROOT);
    assert.deepEqual(actual, expected, `${id} 的 resolveProfile 解析结果必须与修改前完全一致`);
  }

  for (const id of renderAll.profiles.keys()) {
    const repoItem = repo.profiles.get(id);
    const renderItem = resolveRenderProfile(id, ROOT);
    const qaItem = resolveQaProfile(qaStore, id, null);
    assert.equal(repoItem.targetLUFS, qaItem.audio.integratedLufs, `${id}: tools/lib targetLUFS 与 QA 一致`);
    assert.equal(repoItem.truePeakDbTP, qaItem.audio.truePeakMaxDbtp, `${id}: tools/lib truePeakDbTP 与 QA 一致`);
    assert.equal(renderItem.audio.targetLUFS, qaItem.audio.integratedLufs, `${id}: engine/render targetLUFS 与 QA 一致`);
    assert.equal(renderItem.audio.toleranceLU, qaItem.audio.lufsTolerance, `${id}: engine/render toleranceLU 与 QA 一致`);
    assert.equal(renderItem.audio.truePeakDbTP, qaItem.audio.truePeakMaxDbtp, `${id}: engine/render truePeakDbTP 与 QA 一致`);

    const expectedKeys = id === 'beiming-1040p24'
      ? ['fps', 'height', 'id', 'label', 'reserved', 'targetLUFS', 'truePeakDbTP', 'width']
      : ['fps', 'height', 'id', 'label', 'targetLUFS', 'truePeakDbTP', 'width'];
    assert.deepEqual(Object.keys(repoItem).sort(), expectedKeys, `${id}: tools/lib 返回结构不增减字段`);
  }
});

test('非默认 audio.loudness.{integrated,tolerance,truePeak}（含 0 值）：两处均按实值读取不回退默认', () => {
  const doc = {
    schemaVersion: 2,
    default: 'custom-cinema',
    profiles: {
      'custom-cinema': {
        label: '自定义非默认响度',
        video: { width: 1920, height: 1080, fps: 24 },
        audio: {
          sampleRate: 48000,
          channels: 2,
          loudness: { integrated: -18, tolerance: 0.25, truePeak: -2.5 },
        },
      },
      'custom-zero': {
        label: '显式零值容差与峰值',
        video: { width: 1280, height: 720, fps: 30 },
        audio: {
          sampleRate: 48000,
          channels: 2,
          loudness: { integrated: -20, tolerance: 0, truePeak: 0 },
        },
      },
    },
  };

  withTempProfiles(doc, (dir, file) => {
    const repo = loadRepoProfiles(dir);
    const qaStore = loadQaProfiles({ file });

    for (const [id, want] of [
      ['custom-cinema', { targetLUFS: -18, toleranceLU: 0.25, truePeakDbTP: -2.5 }],
      ['custom-zero', { targetLUFS: -20, toleranceLU: 0, truePeakDbTP: 0 }],
    ]) {
      const rp = repo.profiles.get(id);
      const r = resolveRenderProfile(id, dir);
      const q = resolveQaProfile(qaStore, id, null);

      assert.equal(rp.targetLUFS, want.targetLUFS);
      assert.equal(rp.truePeakDbTP, want.truePeakDbTP);
      assert.equal(r.audio.targetLUFS, want.targetLUFS);
      assert.equal(r.audio.toleranceLU, want.toleranceLU);
      assert.equal(r.audio.truePeakDbTP, want.truePeakDbTP);

      assert.equal(r.audio.targetLUFS, q.audio.integratedLufs);
      assert.equal(r.audio.toleranceLU, q.audio.lufsTolerance);
      assert.equal(r.audio.truePeakDbTP, q.audio.truePeakMaxDbtp);
    }
  });
});

test('qa-profiles.mjs 别名优先级与早期草案写法兼容：三处解析口径一致', () => {
  const doc = {
    schemaVersion: 2,
    profiles: {
      'alias-loud-target': {
        label: 'loud.target + a.tolerance + a.truePeakDbTP',
        video: { width: 1920, height: 1080, fps: 24 },
        audio: {
          loudness: { target: -16 },
          tolerance: 0.75,
          truePeakDbTP: -1.5,
        },
      },
      'alias-audio-flat': {
        label: 'a.targetLUFS + a.lufsTolerance + a.truePeakMaxDbtp',
        video: { width: 1920, height: 1080, fps: 24 },
        audio: {
          targetLUFS: -19,
          lufsTolerance: 0.4,
          truePeakMaxDbtp: -2.2,
        },
      },
      'alias-lufs-short': {
        label: 'a.lufs + a.truePeak',
        video: { width: 1920, height: 1080, fps: 24 },
        audio: {
          lufs: -21,
          truePeak: -3.0,
        },
      },
      'alias-integrated-lufs': {
        label: 'a.integratedLufs',
        video: { width: 1920, height: 1080, fps: 24 },
        audio: {
          integratedLufs: -17,
        },
      },
      'alias-priority': {
        label: 'loudness.integrated/tolerance/truePeak 优先于旧字段',
        video: { width: 1920, height: 1080, fps: 24 },
        audio: {
          integratedLufs: -17,
          loudness: { integrated: -22, tolerance: 0.3, truePeak: -1.8, integratedLUFS: -12, toleranceLU: 2 },
          truePeakMaxDbTP: -0.5,
        },
      },
      'legacy-draft': {
        label: '早期草案写法',
        video: { width: 1920, height: 1080, fps: 24 },
        audio: {
          loudness: { integratedLUFS: -15, toleranceLU: 0.6 },
          truePeakMaxDbTP: -1.6,
        },
      },
    },
  };

  withTempProfiles(doc, (dir, file) => {
    const repo = loadRepoProfiles(dir);
    const qaStore = loadQaProfiles({ file });

    for (const id of ['alias-loud-target', 'alias-audio-flat', 'alias-lufs-short', 'alias-integrated-lufs', 'alias-priority']) {
      const rp = repo.profiles.get(id);
      const r = resolveRenderProfile(id, dir);
      const q = resolveQaProfile(qaStore, id, null);
      assert.equal(rp.targetLUFS, q.audio.integratedLufs, `${id}: tools/lib targetLUFS 与 QA 一致`);
      if (id !== 'alias-integrated-lufs') {
        assert.equal(rp.truePeakDbTP, q.audio.truePeakMaxDbtp, `${id}: tools/lib truePeakDbTP 与 QA 一致`);
      }
      assert.equal(r.audio.targetLUFS, q.audio.integratedLufs, `${id}: engine/render targetLUFS 与 QA 一致`);
      assert.equal(r.audio.toleranceLU, q.audio.lufsTolerance, `${id}: engine/render toleranceLU 与 QA 一致`);
      assert.equal(r.audio.truePeakDbTP, q.audio.truePeakMaxDbtp, `${id}: engine/render truePeakDbTP 与 QA 一致`);
    }

    assert.equal(repo.profiles.get('alias-integrated-lufs').targetLUFS, -17);
    assert.equal(repo.profiles.get('alias-priority').targetLUFS, -22);
    assert.equal(resolveRenderProfile('alias-priority', dir).audio.toleranceLU, 0.3);
    assert.equal(resolveRenderProfile('alias-priority', dir).audio.truePeakDbTP, -1.8);

    const legRepo = repo.profiles.get('legacy-draft');
    const legRender = resolveRenderProfile('legacy-draft', dir);
    assert.equal(legRepo.targetLUFS, -15);
    assert.equal(legRepo.truePeakDbTP, -1.6);
    assert.equal(legRender.audio.targetLUFS, -15);
    assert.equal(legRender.audio.toleranceLU, 0.6);
    assert.equal(legRender.audio.truePeakDbTP, -1.6);
  });
});
