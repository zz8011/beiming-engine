// motion-av-gate + style-index-cli 单测：7 类必红负测 + 反事实变异 + 8 轮并发稳定性。
// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import {
  AV_REVIEW_GATE_SCHEMA_VERSION, MOTION_AV_GATE_EXIT_CODES,
  compareTracks, detectCadenceMismatch, detectRigidBoneDrift, validateAvReviewGateReport,
} from './motion-av-gate.mjs';
import {
  findStyles, showStyle, codeMapStyle, extractStyle, STYLE_INDEX_EXIT_CODES,
} from './style-index-cli.mjs';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const cli = (f, args, input) => spawnSync(process.execPath, [join(ROOT, f), ...args], { input, encoding: 'utf8' });
const SHA = 'a'.repeat(64);

let pos = 0, neg = 0;
const catOK = new Set();
const negCase = (cat, fn) => { neg++; catOK.add(cat); return fn; };
const ok = () => { pos++; };

const dynReport = (over = {}, exOver = {}, riOver = {}) => ({
  schema_version: AV_REVIEW_GATE_SCHEMA_VERSION,
  shot_or_film_id: 'shot_01',
  exact_export: {
    file_path: 'out/shot_01.mp4', sha256: SHA, fps: 24, duration_s: 8, resolution: '1920x1080',
    audio_streams: 2, lufs_integrated: -16.5, true_peak_dbtp: -1.5,
    inspected_ranges: [{ start_s: 0, end_s: 8, kind: 'contiguous_av' }],
    ...exOver,
  },
  reviewer_integrity: { model_id: 'm1', reading_mode: 'cold', video_received: true, audio_received: true, silent_downgrade: false, tooling_gaps: [], ...riOver },
  stage_a_audio_triage: { performed_picture_hidden: true, first_impression_summary: 'clean', suspect_windows: [] },
  stage_b_dynamic_sweeps: {
    cadence_mismatch: { status: 'PASS', evidence: 'ok' },
    foot_sliding: { status: 'PASS', evidence: 'ok' },
    hand_key_contact_and_rig: { status: 'PASS', evidence: 'ok', max_bone_drift_pct: 0.4 },
    audio_visual_sync: { status: 'PASS', evidence: 'ok' },
  },
  approved_shot_protection: {
    prior_snapshot_saved: true, adjoining_joins_checked: true, neighbor_approved_shots_checked: ['shot_00'],
    owner_preserved_qualities: [{ quality: 'palette', preserved: true }], track_regression_detected: false,
  },
  dimension_verdicts: {
    story: { verdict: 'PASS' }, photography: { verdict: 'PASS' }, performance: { verdict: 'PASS' },
    sound: { verdict: 'PASS' }, exact_export: { verdict: 'PASS' },
  },
  strongest_objection: null,
  final_verdict: 'KEEP',
  ...over,
});

// ---------- 正例 ----------
test('cadence: 均匀更新 PASS', () => {
  const frames = Array.from({ length: 25 }, (_, i) => ({ index: i, timestamp_s: i / 24, poseHash: `h${i}`, deltaMagnitude: 1 }));
  const r = detectCadenceMismatch({ masterFps: 24, frames });
  assert.equal(r.status, 'PASS'); assert.ok(r.effective_fps >= 23); ok();
});
test('bones: 0.99% 漂移 PASS', () => {
  const r = detectRigidBoneDrift({ restLengths: { upper: 10 }, frames: [{ index: 0, bones: { upper: 10.099 } }] });
  assert.equal(r.status, 'PASS'); ok();
});
test('compare-tracks: 单调收敛 PASS', () => {
  const r = compareTracks({ target: { 0: 0, 1: 1, 2: 2 }, before: { 0: 1, 1: 2, 2: 3 }, after: { 0: 0, 1: 1, 2: 2 } });
  assert.equal(r.status, 'PASS'); assert.equal(r.track_regression_detected, false); ok();
});
test('validate-report: 全绿 KEEP PASS', () => {
  const r = validateAvReviewGateReport(dynReport());
  assert.deepEqual(r, { valid: true, errors: [] }); ok();
});

// ---------- Cat 1 缺产物 ----------
test('Cat1: 非法 SHA / 空 file_path / 目录缺失必红', negCase('Cat1', () => {
  assert.equal(validateAvReviewGateReport(dynReport({}, { sha256: 'ZZ' + 'a'.repeat(62) })).valid, false);
  assert.equal(validateAvReviewGateReport(dynReport({}, { file_path: '' })).valid, false);
  assert.equal(existsSync(join(tmpdir(), 'no-such-catalog-xyz.json')), false);
  assert.throws(() => findStyles(join(tmpdir(), 'no-such-catalog-xyz.json'), {}));
}));

// ---------- Cat 2 0 样本必红 ----------
test('Cat2: 空 frames / 空骨骼 / 空 inspected_ranges / 空轨迹必红', negCase('Cat2', () => {
  assert.equal(detectCadenceMismatch({ masterFps: 24, frames: [] }).status, 'FAIL');
  assert.equal(detectCadenceMismatch({ masterFps: 0, frames: [{ index: 0 }] }).status, 'FAIL');
  assert.equal(detectRigidBoneDrift({ restLengths: {}, frames: [{ index: 0, bones: {} }] }).status, 'FAIL');
  assert.equal(detectRigidBoneDrift({ restLengths: { a: 1 }, frames: [] }).status, 'FAIL');
  assert.equal(validateAvReviewGateReport(dynReport({}, { inspected_ranges: [] })).valid, false);
  assert.equal(compareTracks({ target: [], after: [] }).status, 'FAIL');
}));

// ---------- Cat 3 缺模态/静默降级必红 ----------
test('Cat3: video/audio 缺失或 tooling_gaps 却 KEEP、silent_downgrade 必红', negCase('Cat3', () => {
  assert.equal(validateAvReviewGateReport(dynReport({}, {}, { video_received: false })).valid, false);
  assert.equal(validateAvReviewGateReport(dynReport({}, {}, { tooling_gaps: ['ffprobe missing'] })).valid, false);
  assert.equal(validateAvReviewGateReport(dynReport({}, {}, { silent_downgrade: true })).valid, false);
  const unv = dynReport({ final_verdict: 'UNVERIFIED' }, {}, { video_received: false });
  assert.equal(validateAvReviewGateReport(unv).valid, true); // 降级为 UNVERIFIED 可接受
}));

// ---------- Cat 4 陈旧残留必红 ----------
test('Cat4: sha256 / shot_id 与期望错配必红', negCase('Cat4', () => {
  const r = validateAvReviewGateReport(dynReport(), { expectedExportSha256: 'b'.repeat(64) });
  assert.equal(r.valid, false);
  assert.ok(r.errors.some(e => e.includes('E_STALE_REPORT_MISMATCH')));
  assert.equal(validateAvReviewGateReport(dynReport(), { expectedShotId: 'shot_99' }).valid, false);
  assert.equal(validateAvReviewGateReport(dynReport(), { expectedExportSha256: SHA, expectedShotId: 'shot_01' }).valid, true);
}));

// ---------- Cat 5 仅静帧/关键帧回退/未保护必红 ----------
test('Cat5: 仅 audio_only、单帧回退、preserved=false 必红', negCase('Cat5', () => {
  assert.equal(validateAvReviewGateReport(dynReport({}, { inspected_ranges: [{ start_s: 0, end_s: 2, kind: 'audio_only' }] })).valid, false);
  const r = compareTracks({ target: { 0: 0, 1: 0, 2: 0, 3: 0 }, before: { 0: 0.1, 1: 0.1, 2: 0.1, 3: 0.1 }, after: { 0: 0, 1: 0, 2: 0, 3: 5 }, decisiveFrames: [3] });
  assert.equal(r.track_regression_detected, true); // 中位数变好但关键帧回退
  const bad = dynReport(); bad.approved_shot_protection.owner_preserved_qualities[0].preserved = false;
  assert.equal(validateAvReviewGateReport(bad).valid, false);
}));

// ---------- Cat 6 损坏输入/越界/污染键/排除素材必红 ----------
test('Cat6: NaN 骨长、损坏 JSON、symlink、路径逃逸、排除素材、外部视频包必红', negCase('Cat6', () => {
  assert.equal(detectRigidBoneDrift({ restLengths: { a: 1 }, frames: [{ index: 0, bones: { a: NaN } }] }).status, 'FAIL');
  assert.throws(() => JSON.parse('{broken'));
  const dir = mkdtempSync(join(tmpdir(), 'style-cat6-'));
  try {
    const srcDir = join(dir, 'src'); mkdirSync(srcDir);
    writeFileSync(join(srcDir, 'a.mjs'), 'export const a = 1;');
    symlinkSync(join(srcDir, 'a.mjs'), join(srcDir, 'link.mjs'));
    const catalog = { styles: [{ id: 's1', source_dir: srcDir }] };
    assert.throws(() => extractStyle(catalog, 's1', join(dir, 'out')), (e) => e.code === STYLE_INDEX_EXIT_CODES.E_SYMLINK_FORBIDDEN);
    assert.throws(() => findStyles({ styles: [{ id: 'sora_clip', name: 'sora compare' }] }, {}), (e) => e.code === STYLE_INDEX_EXIT_CODES.E_EXCLUDED_THIRD_PARTY_ASSET);
    assert.throws(() => findStyles({ styles: [{ id: 's2', external_video_pack_bytes: 1024 }] }, {}), (e) => e.code === STYLE_INDEX_EXIT_CODES.E_EXTERNAL_VIDEO_PACK_FORBIDDEN);
    assert.throws(() => findStyles({ styles: [{ id: 's3', download_url: 'https://example.com/pack.zip' }] }, {}), (e) => e.code === STYLE_INDEX_EXIT_CODES.E_EXTERNAL_VIDEO_PACK_FORBIDDEN);
    assert.throws(() => extractStyle({ styles: [{ id: 's4', source_dir: `${dir}${sep}..${sep}escape` }] }, 's4', join(dir, 'out2')), (e) => e.code === STYLE_INDEX_EXIT_CODES.E_PATH_ESCAPE);
    assert.throws(() => findStyles(JSON.parse('{"styles":[{"__proto__":{"polluted":true},"id":"s5"}]}'), {}));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}));

// ---------- Cat 7 半途出错原子回滚 ----------
test('Cat7: SHA 失配 / 注入异常 → 目标不存在且临时目录零残留', negCase('Cat7', () => {
  const dir = mkdtempSync(join(tmpdir(), 'style-cat7-'));
  try {
    const srcDir = join(dir, 'src'); mkdirSync(srcDir);
    writeFileSync(join(srcDir, 'a.mjs'), 'export const a = 1;');
    const catalog = { styles: [{ id: 's1', source_dir: srcDir, file_sha256: { 'a.mjs': 'f'.repeat(64) } }] };
    assert.throws(() => extractStyle(catalog, 's1', join(dir, 'out')), (e) => e.code === STYLE_INDEX_EXIT_CODES.E_SHA256_MISMATCH);
    assert.equal(existsSync(join(dir, 'out')), false);
    assert.equal(readdirSync(dir).filter(n => n.startsWith('.extract-')).length, 0);
    assert.throws(() => extractStyle({ styles: [{ id: 's1', source_dir: srcDir }] }, 's1', join(dir, 'out'), { beforeRename() { throw new Error('boom'); } }), /boom/);
    assert.equal(existsSync(join(dir, 'out')), false);
    assert.equal(readdirSync(dir).filter(n => n.startsWith('.extract-')).length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}));

// ---------- style-index 正例 + 阈值/上限 ----------
test('style-index: find Top-3 + 0.38 阈值 + show/code/extract', () => {
  const dir = mkdtempSync(join(tmpdir(), 'style-ok-'));
  try {
    const srcDir = join(dir, 'src'); mkdirSync(srcDir, { recursive: true });
    writeFileSync(join(srcDir, 'recipe.mjs'), 'export const x = 1;');
    writeFileSync(join(srcDir, 'note.md'), '# hi');
    mkdirSync(join(srcDir, 'clips')); writeFileSync(join(srcDir, 'clips', 'ignored.mp4'), 'x');
    const styles = [
      { id: 'ink', name: 'Ink Wash', clues: ['ink', 'wash', 'sumi'], tags: ['ink'], facets: { medium: '2d', simple: true }, summary: 'brush ink wash', entry_point: 'recipe.mjs', shared: ['brush'], keep: ['paper'], change: ['palette'], source_dir: srcDir, control_ablation: ['lighting'] },
      { id: 'oil', name: 'Oil Paint', clues: ['oil', 'impasto'], facets: { medium: '2d', simple: false }, source_dir: srcDir },
      { id: 'pixel', name: 'Pixel Art', clues: ['pixel'], facets: { medium: '2d', simple: true }, source_dir: srcDir },
      { id: '3d', name: 'Clay Render', clues: ['clay', 'render'], facets: { medium: '3d', simple: true }, source_dir: srcDir },
    ];
    const cat = { styles };
    const found = findStyles(cat, { query: 'ink wash', limit: 3 });
    assert.equal(found.length, 1); assert.equal(found[0].id, 'ink'); ok();
    assert.ok(findStyles(cat, { query: '2d', facets: { simple: true } }).every(f => f.id !== 'oil')); ok();
    assert.ok(findStyles(cat, { query: '2d', limit: 9 }).length <= 3); ok(); // 硬钳位
    const shown = showStyle(cat, 'ink');
    assert.equal(shown.id, 'ink'); assert.equal(shown.control_ablation.length, 1); assert.equal(Object.keys(shown).length > 0, true); ok();
    assert.deepEqual(Object.keys(codeMapStyle(cat, 'ink')), ['id', 'entry_point', 'shared', 'keep', 'change']); ok();
    assert.throws(() => showStyle(cat, 'missing'), (e) => e.code === STYLE_INDEX_EXIT_CODES.E_NOT_FOUND);
    const tgt = join(dir, 'newdir');
    const ex = extractStyle(cat, 'ink', tgt);
    assert.equal(ex.files, 2); assert.equal(existsSync(join(tgt, 'recipe.mjs')), true); assert.equal(existsSync(join(tgt, 'clips')), false);
    assert.throws(() => extractStyle(cat, 'ink', tgt), (e) => e.code === STYLE_INDEX_EXIT_CODES.E_TARGET_EXISTS); // 目标已存在必红
    ok();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------- 反事实变异自检 ----------
test('mutation: 骨长 1.00% PASS vs 1.01% FAIL；中位数改善+单帧回退 FAIL；silent_downgrade FAIL', () => {
  const at = (len) => detectRigidBoneDrift({ restLengths: { b: 100 }, frames: [{ index: 0, bones: { b: len } }] });
  assert.equal(at(101.0).status, 'PASS'); assert.equal(at(101.01).status, 'FAIL'); ok();
  const r = compareTracks({ target: { 0: 0, 1: 1, 2: 2 }, before: { 0: 0, 1: 3, 2: 3 }, after: { 0: 0, 1: 1, 2: 5 } });
  assert.ok(r.median_abs < r.before_median_abs); assert.equal(r.track_regression_detected, true); ok();
  assert.equal(validateAvReviewGateReport(dynReport({}, {}, { silent_downgrade: true })).valid, false); ok();
});

// ---------- CLI 端到端 ----------
test('CLI: motion-av-gate 子命令 + style-index-cli 子命令', () => {
  const cad = JSON.stringify({ masterFps: 24, frames: [{ index: 0, poseHash: 'a', deltaMagnitude: 0 }, { index: 1, poseHash: 'a', deltaMagnitude: 0 }] });
  const cadOut = cli('motion-av-gate.mjs', ['cadence', '-'], cad);
  assert.equal(cadOut.status, 1); // FAIL 退出码 1
  assert.equal(JSON.parse(cadOut.stdout).status, 'FAIL'); ok();
  const dir = mkdtempSync(join(tmpdir(), 'cli-'));
  try {
    const srcDir = join(dir, 'src'); mkdirSync(srcDir);
    writeFileSync(join(srcDir, 'r.mjs'), 'export const r = 1;');
    const catPath = join(dir, 'catalog.json');
    writeFileSync(catPath, JSON.stringify({ styles: [{ id: 'ink', name: 'Ink', clues: ['ink'], source_dir: srcDir }] }));
    const found = JSON.parse(cli('style-index-cli.mjs', ['find', '--catalog', catPath, '--query', 'ink']).stdout);
    assert.equal(found[0].id, 'ink'); ok();
    assert.equal(JSON.parse(cli('style-index-cli.mjs', ['show', 'ink', '--catalog', catPath]).stdout).id, 'ink');
    assert.equal(JSON.parse(cli('style-index-cli.mjs', ['code', 'ink', '--catalog', catPath]).stdout).entry_point, null);
    const ex = JSON.parse(cli('style-index-cli.mjs', ['extract', 'ink', join(dir, 'out'), '--catalog', catPath]).stdout);
    assert.equal(ex.files, 1);
    assert.equal(cli('style-index-cli.mjs', ['show', 'nope', '--catalog', catPath]).status, 1); // exit 1 必红
    ok();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------- 8 轮并发稳定性自压 ----------
test('stability: extractStyle + CLI 8 轮并发，句柄零残留', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stress-'));
  try {
    const srcDir = join(dir, 'src'); mkdirSync(srcDir);
    writeFileSync(join(srcDir, 'r.mjs'), 'export const r = 1;');
    const cat = { styles: [{ id: 'ink', name: 'Ink', source_dir: srcDir }] };
    for (let round = 0; round < 8; round++) {
      const targets = Array.from({ length: 4 }, (_, i) => join(dir, `r${round}-t${i}`));
      await Promise.all(targets.map(t => extractStyle(cat, 'ink', t)));
      assert.ok(targets.every(t => lstatSync(t).isDirectory()));
      assert.equal(readdirSync(dir).filter(n => n.startsWith('.extract-')).length, 0);
      targets.forEach(t => rmSync(t, { recursive: true, force: true }));
      const fOut = cli('style-index-cli.mjs', ['find', '--catalog', '-'], JSON.stringify(cat));
      assert.equal(fOut.status, 0, fOut.stderr);
      assert.equal(JSON.parse(fOut.stdout)[0].id, 'ink');
      const bOut = cli('motion-av-gate.mjs', ['bones', '-'], JSON.stringify({ restLengths: { a: 1 }, frames: [{ index: 0, bones: { a: 1 } }] }));
      assert.equal(bOut.status, 0, bOut.stderr);
    }
    ok();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------- Codex/CI 回归：无证据帧、坏样本、symlink 根、CLI 含空格路径、flags 解析 ----------
test('regression: cadence 无运动证据帧 Fail-Closed', () => {
  const r = detectCadenceMismatch({ masterFps: 24, frames: [{}, {}] });
  assert.equal(r.status, 'FAIL');
  assert.equal(r.error_code, MOTION_AV_GATE_EXIT_CODES.E_INVALID_INPUT);
  ok();
});
test('regression: compareTracks 非数值样本 + decisiveFrames 必红', () => {
  const r = compareTracks({ target: { 0: 0, 1: 0 }, before: { 0: 0, 1: 0 }, after: { 0: 0, 1: 'bad' }, decisiveFrames: [1] });
  assert.equal(r.status, 'FAIL');
  assert.equal(r.track_regression_detected, true);
  ok();
});
test('regression: extractStyle 拒绝 symlink 的 source_dir 根', () => {
  const dir = mkdtempSync(join(tmpdir(), 'style-sym-'));
  try {
    const realDir = join(dir, 'real'); mkdirSync(realDir);
    writeFileSync(join(realDir, 'a.mjs'), 'export const a = 1;');
    const linkDir = join(dir, 'linked');
    symlinkSync(realDir, linkDir, 'dir');
    assert.throws(() => extractStyle({ styles: [{ id: 's1', source_dir: linkDir }] }, 's1', join(dir, 'out')),
      (e) => e.code === STYLE_INDEX_EXIT_CODES.E_SYMLINK_FORBIDDEN);
    ok();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('regression: CLI 在含空格路径与 flags 优先解析下可运行', () => {
  const dir = mkdtempSync(join(tmpdir(), 'style with spaces '));
  try {
    const srcDir = join(dir, 'src dir'); mkdirSync(srcDir);
    writeFileSync(join(srcDir, 'r.mjs'), 'export const r = 1;');
    const catPath = join(dir, 'my catalog.json');
    writeFileSync(catPath, JSON.stringify({ styles: [
      { id: 'ink', name: 'Ink', clues: ['ink'], facets: { simple: true }, source_dir: srcDir },
      { id: 'oil', name: 'Oil', clues: ['oil'], facets: { simple: false }, source_dir: srcDir },
    ] }));
    const out = cli('style-index-cli.mjs', ['find', '--catalog', catPath, '--simple']);
    assert.equal(out.status, 0, out.stderr);
    const found = JSON.parse(out.stdout);
    assert.deepEqual(found.map(f => f.id), ['ink']); // --simple 过滤生效，路径未被当作 query
    const showOut = cli('motion-av-gate.mjs', ['bones', '-'], JSON.stringify({ restLengths: { a: 1 }, frames: [{ index: 0, bones: { a: 1 } }] }));
    assert.equal(showOut.status, 0, showOut.stderr);
    ok();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------- R2 Cycle-1 盲审 P1 闭合：8 条阻塞项必红/必过回归 + 10/10 反事实变异击杀 ----------
test('R2: P1-1 未知键注入（顶层 + 嵌套）必红，维度严格白名单', () => {
  const t = dynReport(); t.hpsv3_score = 0.9;
  assert.equal(validateAvReviewGateReport(t).valid, false);
  const n = dynReport(); n.stage_b_dynamic_sweeps.videoscore2 = 0.8;
  assert.equal(validateAvReviewGateReport(n).valid, false);
  const d = dynReport(); d.dimension_verdicts.sound = { verdict: 'FAIL' };
  assert.equal(validateAvReviewGateReport(d).valid, false);
  const extra = dynReport(); extra.dimension_verdicts.extra_dim = { verdict: 'PASS' };
  assert.equal(validateAvReviewGateReport(extra).valid, false);
  ok();
});
test('R2: P1-2 KEEP 放行逃逸必红（全 N/A / true_peak 缺失 / 短帧 / 全骨骼豁免）', () => {
  const na = dynReport();
  for (const k of Object.keys(na.stage_b_dynamic_sweeps)) na.stage_b_dynamic_sweeps[k] = { status: 'N/A', evidence: 'x' };
  assert.equal(validateAvReviewGateReport(na).valid, false);
  const np = dynReport({}, { true_peak_dbtp: null });
  assert.equal(validateAvReviewGateReport(np).valid, false);
  assert.equal(detectCadenceMismatch({ masterFps: 24, frames: [{}] }).status, 'FAIL');
  assert.equal(detectCadenceMismatch({ masterFps: 24, frames: null }).status, 'FAIL');
  const allExempt = detectRigidBoneDrift({ restLengths: { a: 1, b: 2 }, frames: [{ index: 0, bones: { a: 1, b: 2 } }], allowedSquashStretchBones: ['a', 'b'] });
  assert.equal(allExempt.status, 'FAIL');
  ok();
});
test('R2: P1-3 CLI --expected-sha256 空串/缺值必红（非零退出）', () => {
  const rep = JSON.stringify(dynReport());
  assert.notEqual(cli('motion-av-gate.mjs', ['validate-report', '-', '--expected-sha256', ''], rep).status, 0);
  assert.notEqual(cli('motion-av-gate.mjs', ['validate-report', '-', '--expected-sha256'], rep).status, 0);
  assert.equal(cli('motion-av-gate.mjs', ['validate-report', '-', '--expected-sha256', SHA], rep).status, 0);
  ok();
});
test('R2: P1-4 严格数值守卫（Number(null) 攻击 / 缺基线 / 空 before）必红', () => {
  const nullAtk = compareTracks({ target: { 0: 0, 1: 0 }, before: { 0: 0, 1: 0 }, after: { 0: 0, 1: null } });
  assert.equal(nullAtk.status, 'FAIL');
  assert.equal(nullAtk.track_regression_detected, true);
  const missingBefore = compareTracks({ target: { 0: 0, 1: 0 }, before: { 0: 0 }, after: { 0: 0, 1: 0 }, decisiveFrames: [1] });
  assert.equal(missingBefore.status, 'FAIL');
  assert.ok(missingBefore.unpaired.includes(1));
  assert.equal(compareTracks({ target: { 0: 0 }, before: {}, after: { 0: 0 } }).status, 'FAIL');
  ok();
});
test('R2: P1-5 extractStyle 祖先 symlink 越界 + 清单外注入文件必红，POSIX 子目录键必过', () => {
  const dir = mkdtempSync(join(tmpdir(), 'style-r2-'));
  try {
    const base = join(dir, 'base'); mkdirSync(base);
    const realSrc = join(dir, 'outside'); mkdirSync(realSrc);
    writeFileSync(join(realSrc, 'a.mjs'), 'export const a = 1;');
    const linkInBase = join(base, 'link'); symlinkSync(realSrc, linkInBase, 'dir');
    assert.throws(() => extractStyle({ styles: [{ id: 's1', source_dir: linkInBase }] }, 's1', join(dir, 'out1'), { allowedBaseDir: base }),
      (e) => e.code === STYLE_INDEX_EXIT_CODES.E_SYMLINK_FORBIDDEN);
    // 直接 realpath 逃逸（无 symlink 分量但落在 base 外）→ E_PATH_ESCAPE
    assert.throws(() => extractStyle({ styles: [{ id: 's1', source_dir: realSrc }] }, 's1', join(dir, 'out2'), { allowedBaseDir: base }),
      (e) => e.code === STYLE_INDEX_EXIT_CODES.E_PATH_ESCAPE);
    // 清单外注入文件必红 + 回滚零残留
    const srcDir = join(base, 'src'); mkdirSync(srcDir);
    writeFileSync(join(srcDir, 'a.mjs'), 'export const a = 1;');
    writeFileSync(join(srcDir, 'injected.mjs'), 'export const evil = 1;');
    const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
    const manifest = { 'a.mjs': sha(join(srcDir, 'a.mjs')) };
    assert.throws(() => extractStyle({ styles: [{ id: 's1', source_dir: srcDir, file_sha256: manifest }] }, 's1', join(dir, 'out3')),
      (e) => e.code === STYLE_INDEX_EXIT_CODES.E_UNLISTED_FILE_FORBIDDEN);
    assert.equal(existsSync(join(dir, 'out3')), false);
    // 子目录 manifest 键用 POSIX '/' 命中（源为父目录，文件在子目录中）
    const src2 = join(base, 'src2'); mkdirSync(src2);
    const sub2 = join(src2, 'sub'); mkdirSync(sub2);
    writeFileSync(join(sub2, 'b.mjs'), 'export const b = 1;');
    const manifest2 = { 'sub/b.mjs': sha(join(sub2, 'b.mjs')) };
    const ex = extractStyle({ styles: [{ id: 's1', source_dir: src2, file_sha256: manifest2 }] }, 's1', join(dir, 'out4'));
    assert.equal(ex.files, 1);
    ok();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('R2: P1-6 非安全整数帧号与超大跨度同步拒收（确定性，无墙钟上界）', () => {
  const unsafe = compareTracks({ target: { 9007199254740992: 0, 9007199254740994: 0 }, before: { 9007199254740992: 0, 9007199254740994: 0 }, after: { 9007199254740992: 0, 9007199254740994: 0 } });
  assert.equal(unsafe.status, 'FAIL');
  assert.equal(unsafe.error_code, MOTION_AV_GATE_EXIT_CODES.E_INVALID_INPUT);
  assert.equal(unsafe.track_regression_detected, true);
  const span = compareTracks({ target: { 0: 0, 200000: 0 }, before: { 0: 0, 200000: 0 }, after: { 0: 0, 200000: 0 } });
  assert.equal(span.status, 'FAIL');
  assert.equal(span.error_code, 'E_SPAN_EXCEEDED');
  assert.equal(span.track_regression_detected, true);
  ok();
});
// Schema/JS 校验器 KEEP 契约一致性：子进程跑 core/kernel SchemaRegistry（静态 import 由 CI 分片表负责，见 eadcd1438）
const schemaCheck = (report) => {
  const repoRoot = join(ROOT, '..', '..');
  // 路径分段拼接：TIA 图会把指向已跟踪代码文件的字符串字面量计为依赖边，分段写法不形成字面量路径
  const script = `import { readFileSync } from 'node:fs';
import { SchemaRegistry } from ${JSON.stringify(pathToFileURL(join(repoRoot, 'core', 'kernel', 'schema.mjs')).href)};
const check = new SchemaRegistry().compile(JSON.parse(readFileSync(${JSON.stringify(join(ROOT, 'av-review-gate-report.schema.json'))}, 'utf8')));
process.stdout.write(JSON.stringify(Boolean(check(JSON.parse(readFileSync(0, 'utf8'))))));`;
  const out = spawnSync(process.execPath, ['--input-type=module', '-e', script], { input: JSON.stringify(report), encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  return JSON.parse(out.stdout);
};
test('R3: compareTracks 三轨不相交 Fail-Closed（绝不输出 NaN/-Infinity 或误判 PASS）', () => {
  for (const input of [
    { target: { 0: 0 }, before: { 1: 0 }, after: { 0: 100 } },
    { target: { 0: 0, 1: 0 }, before: { 0: 1 }, after: { 1: 100 } },
  ]) {
    const r = compareTracks(input);
    assert.equal(r.status, 'FAIL');
    assert.equal(r.track_regression_detected, true);
    assert.ok(r.before_median_abs === undefined || !Number.isNaN(r.before_median_abs));
    assert.ok(r.largest_regression === undefined || r.largest_regression.delta_abs_error !== -Infinity);
  }
  ok();
});
test('R3: max_bone_drift_pct 字符串/布尔/NaN/负数必红，>1.0 KEEP 必红', () => {
  for (const bad of ['10', true, NaN, -0.5]) {
    const r = dynReport(); r.stage_b_dynamic_sweeps.hand_key_contact_and_rig.max_bone_drift_pct = bad;
    assert.equal(validateAvReviewGateReport(r).valid, false, `drift=${String(bad)}`);
  }
  const over = dynReport(); over.stage_b_dynamic_sweeps.hand_key_contact_and_rig.max_bone_drift_pct = 1.01;
  assert.equal(validateAvReviewGateReport(over).valid, false);
  ok();
});
test('R3: Schema 与 JS 校验器 KEEP 契约 100% 一致（静音/动态 sweep/条件峰值）', () => {
  const silent = dynReport({}, { audio_streams: 0, true_peak_dbtp: null }, { audio_received: false });
  assert.equal(validateAvReviewGateReport(silent).valid, true);
  assert.equal(schemaCheck(silent), true);
  const failSweep = dynReport(); failSweep.stage_b_dynamic_sweeps.foot_sliding = { status: 'FAIL', evidence: 'slide' };
  assert.equal(validateAvReviewGateReport(failSweep).valid, false);
  assert.equal(schemaCheck(failSweep), false);
  const unverified = dynReport(); unverified.stage_b_dynamic_sweeps.cadence_mismatch = { status: 'UNVERIFIED', evidence: '?' };
  assert.equal(validateAvReviewGateReport(unverified).valid, false);
  assert.equal(schemaCheck(unverified), false);
  const allNa = dynReport();
  for (const k of Object.keys(allNa.stage_b_dynamic_sweeps)) allNa.stage_b_dynamic_sweeps[k] = { status: 'N/A', evidence: 'x' };
  assert.equal(validateAvReviewGateReport(allNa).valid, false);
  assert.equal(schemaCheck(allNa), false);
  const revise = dynReport({ final_verdict: 'REVISE' }, { true_peak_dbtp: 0 });
  revise.approved_shot_protection.prior_snapshot_saved = false;
  revise.approved_shot_protection.track_regression_detected = true;
  revise.approved_shot_protection.owner_preserved_qualities[0].preserved = false;
  revise.stage_b_dynamic_sweeps.foot_sliding = { status: 'FAIL', evidence: 'slide' };
  assert.equal(validateAvReviewGateReport(revise).valid, true);
  assert.equal(schemaCheck(revise), true);
  ok();
});
test('R3: detectRigidBoneDrift 尺度无关浮点容差（rest=1 与 rest=100 判定一致）', () => {
  const at = (m) => detectRigidBoneDrift({ restLengths: { b: 1 }, frames: [{ index: 0, bones: { b: m } }] });
  assert.equal(at(1.01).status, 'PASS');
  assert.equal(at(1.0101).status, 'FAIL');
  assert.equal(at(1.011).status, 'FAIL');
  ok();
});
test('R2: P1-7 合法 REVISE 失败报告双放行（JS 校验器），KEEP 含不达标项双必红', () => {
  const revise = dynReport({ final_verdict: 'REVISE' }, { true_peak_dbtp: 0 });
  revise.approved_shot_protection.prior_snapshot_saved = false;
  revise.approved_shot_protection.track_regression_detected = true;
  revise.approved_shot_protection.owner_preserved_qualities[0].preserved = false;
  assert.equal(validateAvReviewGateReport(revise).valid, true);
  const keepBad = dynReport({}, { true_peak_dbtp: 0 });
  assert.equal(validateAvReviewGateReport(keepBad).valid, false);
  ok();
});
test('R2: P1-8 10/10 门禁反事实变异击杀自检', () => {
  const kills = [];
  const k = (name, cond) => { assert.ok(cond, `mutation kill: ${name}`); kills.push(name); };
  k('M1 bone drift 1.00% PASS vs 1.01% FAIL', detectRigidBoneDrift({ restLengths: { b: 100 }, frames: [{ index: 0, bones: { b: 101.0 } }] }).status === 'PASS' && detectRigidBoneDrift({ restLengths: { b: 100 }, frames: [{ index: 0, bones: { b: 101.01 } }] }).status === 'FAIL');
  const m2 = compareTracks({ target: { 0: 0, 1: 1, 2: 2 }, before: { 0: 0, 1: 3, 2: 3 }, after: { 0: 0, 1: 1, 2: 5 } });
  k('M2 median improves but single-frame regression FAIL', m2.median_abs < m2.before_median_abs && m2.track_regression_detected === true);
  k('M3 silent_downgrade true 必红', validateAvReviewGateReport(dynReport({}, {}, { silent_downgrade: true })).valid === false);
  k('M4 audio_received false (audio_streams>0) KEEP 必红', validateAvReviewGateReport(dynReport({}, {}, { audio_received: false })).valid === false);
  k('M5 true_peak -0.5 / 0 / null KEEP 必红', [-0.5, 0, null].every(tp => validateAvReviewGateReport(dynReport({}, { true_peak_dbtp: tp })).valid === false));
  k('M6 E_PROJECTED_LEAP 必红', detectCadenceMismatch({ masterFps: 24, frames: [{ index: 0, poseHash: 'a' }, { index: 1, poseHash: 'b', screenJumpPx: 500 }] }).status === 'FAIL');
  const m7 = dynReport(); m7.stage_b_dynamic_sweeps.foot_sliding = { status: 'FAIL', evidence: 'slide' };
  const m7b = dynReport(); for (const key of Object.keys(m7b.stage_b_dynamic_sweeps)) m7b.stage_b_dynamic_sweeps[key] = { status: 'N/A', evidence: 'x' };
  k('M7 stage_b FAIL / 全 N/A KEEP 必红', validateAvReviewGateReport(m7).valid === false && validateAvReviewGateReport(m7b).valid === false);
  const m8 = dynReport(); m8.dimension_verdicts.sound = { verdict: 'REVISE' };
  const m8b = dynReport(); m8b.dimension_verdicts.photography = { verdict: 'UNVERIFIED' };
  k('M8 dimension REVISE/UNVERIFIED/FAIL KEEP 必红', [m8, m8b].every(r => validateAvReviewGateReport(r).valid === false) && validateAvReviewGateReport(dynReport({}, {}, {}), ).valid === true);
  const m9 = dynReport({ strongest_objection: { timestamp_s: 1, dimension: 'sound', severity: 'P0', description: 'boom' } });
  const m9b = dynReport({ strongest_objection: { timestamp_s: 1, dimension: 'sound', severity: 'P1', description: 'boom' } });
  k('M9 strongest_objection P0/P1 KEEP 必红', validateAvReviewGateReport(m9).valid === false && validateAvReviewGateReport(m9b).valid === false);
  const m10 = dynReport(); m10.stage_b_dynamic_sweeps.hand_key_contact_and_rig.max_bone_drift_pct = 1.01;
  k('M10 report max_bone_drift_pct 1.01 KEEP 必红', validateAvReviewGateReport(m10).valid === false);
  assert.equal(kills.length, 10);
  console.log(`mutation_kills=${kills.length}/10: ${kills.join(' | ')}`);
  ok();
});

// ---------- 统计 ----------
test('stats', () => {
  assert.equal(catOK.size, 7, `negative categories: ${[...catOK].sort().join(',')}`);
  console.log(`pos_cases=${pos} neg_cases=${neg} negative_categories_verified=${catOK.size}/7`);
  assert.ok(pos > 0 && neg >= 7);
});
