// motion-av-gate + style-index-cli 单测：7 类必红负测 + 反事实变异 + 8 轮并发稳定性。
// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import {
  AV_REVIEW_GATE_SCHEMA_VERSION, MOTION_AV_GATE_EXIT_CODES,
  compareTracks, detectCadenceMismatch, detectRigidBoneDrift, validateAvReviewGateReport,
  evaluateAvReviewGate, resolveReviewerModelRouting, AV_GATE_STATES,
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
test('Cat6: NaN 骨长、损坏 JSON/不可读文件 CLI 必红、symlink、路径逃逸、排除素材、外部视频包必红', negCase('Cat6', () => {
  assert.equal(detectRigidBoneDrift({ restLengths: { a: 1 }, frames: [{ index: 0, bones: { a: NaN } }] }).status, 'FAIL');
  const dir = mkdtempSync(join(tmpdir(), 'style-cat6-'));
  try {
    const brokenPath = join(dir, 'broken.json');
    writeFileSync(brokenPath, '{broken');
    const brokenOut = cli('motion-av-gate.mjs', ['validate-report', brokenPath]);
    assert.notEqual(brokenOut.status, 0);
    assert.equal(JSON.parse(brokenOut.stderr).error_code, MOTION_AV_GATE_EXIT_CODES.E_INVALID_INPUT);
    // 不可读文件 / 目录输入真实走过 CLI 读盘失败路径（跨平台 + 非 root POSIX chmod 0o000）
    const dirOut = cli('motion-av-gate.mjs', ['validate-report', dir]);
    assert.notEqual(dirOut.status, 0);
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      const unreadable = join(dir, 'unreadable.json');
      writeFileSync(unreadable, JSON.stringify(dynReport()));
      chmodSync(unreadable, 0o000);
      try {
        const noPermOut = cli('motion-av-gate.mjs', ['validate-report', unreadable]);
        assert.notEqual(noPermOut.status, 0);
      } finally { chmodSync(unreadable, 0o600); }
    }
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
// Schema/JS 校验器 KEEP 契约一致性：动态加载仓内 core/kernel SchemaRegistry（分段拼接不形成 TIA 静态路径字面量）
let compiledSchemaCheck = null;
async function getSchemaValidator() {
  if (!compiledSchemaCheck) {
    const repoRoot = join(ROOT, '..', '..');
    const mod = await import(pathToFileURL(join(repoRoot, 'core', 'kernel', 'schema.mjs')).href);
    const schemaDoc = JSON.parse(readFileSync(join(ROOT, 'av-review-gate-report.schema.json'), 'utf8'));
    compiledSchemaCheck = new mod.SchemaRegistry().compile(schemaDoc);
  }
  return compiledSchemaCheck;
}
const schemaCheck = async (report) => Boolean((await getSchemaValidator())(report));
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
test('R3: max_bone_drift_pct 字符串/布尔/null/NaN/负数必红，>1.0 KEEP 必红', async () => {
  for (const bad of ['10', true, null, NaN, -0.5]) {
    const r = dynReport(); r.stage_b_dynamic_sweeps.hand_key_contact_and_rig.max_bone_drift_pct = bad;
    assert.equal(validateAvReviewGateReport(r).valid, false, `js drift=${String(bad)}`);
    assert.equal(await schemaCheck(r), false, `schema drift=${String(bad)}`);
  }
  const over = dynReport(); over.stage_b_dynamic_sweeps.hand_key_contact_and_rig.max_bone_drift_pct = 1.01;
  assert.equal(validateAvReviewGateReport(over).valid, false);
  assert.equal(await schemaCheck(over), false);
  ok();
});
test('R3: Schema 与 JS 校验器 KEEP 契约 100% 一致（静音/动态 sweep/条件峰值）', async () => {
  const silent = dynReport({}, { audio_streams: 0, true_peak_dbtp: null }, { audio_received: false });
  silent.stage_b_dynamic_sweeps.audio_visual_sync = { status: 'N/A', evidence: 'no audio track' };
  assert.equal(validateAvReviewGateReport(silent).valid, true);
  assert.equal(await schemaCheck(silent), true);
  const keepWithP2 = dynReport({ strongest_objection: { timestamp_s: 1.5, dimension: 'sound', severity: 'P2', description: 'minor ambience' } });
  keepWithP2.stage_a_audio_triage.suspect_windows = [{ start_s: 1.0, end_s: 2.0, reason: 'breath', note: 'checked' }];
  keepWithP2.stage_b_dynamic_sweeps.cadence_mismatch.flagged_timestamps_s = [0.5];
  assert.equal(validateAvReviewGateReport(keepWithP2).valid, true);
  assert.equal(await schemaCheck(keepWithP2), true);
  const failSweep = dynReport(); failSweep.stage_b_dynamic_sweeps.foot_sliding = { status: 'FAIL', evidence: 'slide' };
  assert.equal(validateAvReviewGateReport(failSweep).valid, false);
  assert.equal(await schemaCheck(failSweep), false);
  const unverified = dynReport(); unverified.stage_b_dynamic_sweeps.cadence_mismatch = { status: 'UNVERIFIED', evidence: '?' };
  assert.equal(validateAvReviewGateReport(unverified).valid, false);
  assert.equal(await schemaCheck(unverified), false);
  const allNa = dynReport();
  for (const k of Object.keys(allNa.stage_b_dynamic_sweeps)) allNa.stage_b_dynamic_sweeps[k] = { status: 'N/A', evidence: 'x' };
  assert.equal(validateAvReviewGateReport(allNa).valid, false);
  assert.equal(await schemaCheck(allNa), false);
  const revise = dynReport({ final_verdict: 'REVISE', strongest_objection: { timestamp_s: 2, dimension: 'sound', severity: 'P1', description: 'clip' } }, { true_peak_dbtp: 0 });
  revise.approved_shot_protection.prior_snapshot_saved = false;
  revise.approved_shot_protection.track_regression_detected = true;
  revise.approved_shot_protection.owner_preserved_qualities[0].preserved = false;
  revise.stage_b_dynamic_sweeps.foot_sliding = { status: 'FAIL', evidence: 'slide' };
  revise.stage_b_dynamic_sweeps.hand_key_contact_and_rig.max_bone_drift_pct = 2.5;
  revise.dimension_verdicts.sound = { verdict: 'FAIL' };
  assert.equal(validateAvReviewGateReport(revise).valid, true);
  assert.equal(await schemaCheck(revise), true);
  const unv = dynReport({ final_verdict: 'UNVERIFIED' }, {}, { video_received: false, tooling_gaps: ['ffprobe missing'] });
  assert.equal(validateAvReviewGateReport(unv).valid, true);
  assert.equal(await schemaCheck(unv), true);
  ok();
});
// ---------- Cycle-3 5 条阻塞 P1 全量闭合测试 ----------
test('C3-P1-1: SchemaRegistry 编译级 9 类非法载荷双向必红（击杀 CM6/M7）', async () => {
  const cases = [
    ['1.suspect_windows参考分注入', (() => { const r = dynReport(); r.stage_a_audio_triage.suspect_windows = [{ hpsv3_score: 0.99, vlm_judge: 'PASS' }]; return r; })()],
    ['1b.suspect_windows合法字段+参考分混入', (() => { const r = dynReport(); r.stage_a_audio_triage.suspect_windows = [{ start_s: 0, end_s: 1, reason: 'pop', hpsv3_score: 0.99 }]; return r; })()],
    ['2.KEEP缺video_received', dynReport({}, {}, { video_received: false })],
    ['3.KEEP含音轨却audio_received=false', dynReport({}, { audio_streams: 1 }, { audio_received: false })],
    ['4.KEEP含tooling_gaps', dynReport({}, {}, { tooling_gaps: ['ffprobe missing'] })],
    ['5.KEEP维度sound=FAIL', (() => { const r = dynReport(); r.dimension_verdicts.sound = { verdict: 'FAIL' }; return r; })()],
    ['6a.KEEP强异议P0', dynReport({ strongest_objection: { timestamp_s: 1, dimension: 'sound', severity: 'P0', description: 'clip' } })],
    ['6b.KEEP强异议P1', dynReport({ strongest_objection: { timestamp_s: 1, dimension: 'sound', severity: 'P1', description: 'sync' } })],
    ['7.KEEP仅audio_only覆盖', dynReport({}, { inspected_ranges: [{ start_s: 0, end_s: 2, kind: 'audio_only' }] })],
    ['8a.KEEP三视觉sweep全N/A(有音轨)', (() => {
      const r = dynReport();
      r.stage_b_dynamic_sweeps.cadence_mismatch = { status: 'N/A', evidence: 'x' };
      r.stage_b_dynamic_sweeps.foot_sliding = { status: 'N/A', evidence: 'x' };
      r.stage_b_dynamic_sweeps.hand_key_contact_and_rig = { status: 'N/A', evidence: 'x' };
      return r;
    })()],
    ['8b.KEEP无音轨且4sweep全N/A(CM2/M3)', (() => {
      const r = dynReport({}, { audio_streams: 0, true_peak_dbtp: null }, { audio_received: false });
      for (const k of Object.keys(r.stage_b_dynamic_sweeps)) r.stage_b_dynamic_sweeps[k] = { status: 'N/A', evidence: 'x' };
      return r;
    })()],
    ['9a.KEEP负数max_bone_drift_pct', (() => { const r = dynReport(); r.stage_b_dynamic_sweeps.hand_key_contact_and_rig.max_bone_drift_pct = -0.5; return r; })()],
    ['9b.KEEP超限max_bone_drift_pct', (() => { const r = dynReport(); r.stage_b_dynamic_sweeps.hand_key_contact_and_rig.max_bone_drift_pct = 1.01; return r; })()],
  ];
  for (const [name, payload] of cases) {
    assert.equal(await schemaCheck(payload), false, `SchemaRegistry must reject ${name}`);
    assert.equal(validateAvReviewGateReport(payload).valid, false, `JS validator must reject ${name}`);
  }
  console.log(`schema_registry_9class_rejected=${cases.length}/${cases.length}`);
  ok();
});
test('C3-P1-2: JS 与 Schema 5 类畸形载荷双向必红（含非 KEEP 报告）', async () => {
  const bothFail = async (name, payload) => {
    assert.equal(validateAvReviewGateReport(payload).valid, false, `JS must reject ${name}`);
    assert.equal(await schemaCheck(payload), false, `Schema must reject ${name}`);
  };
  // 1. inspected_ranges 非法 kind / 负 start_s / 多余键
  await bothFail('inspected_ranges invalid kind', dynReport({ final_verdict: 'REVISE' }, { inspected_ranges: [{ start_s: 0, end_s: 2, kind: 'still_frame' }] }));
  await bothFail('inspected_ranges negative start_s', dynReport({ final_verdict: 'REVISE' }, { inspected_ranges: [{ start_s: -1, end_s: 2, kind: 'contiguous_av' }] }));
  assert.equal(validateAvReviewGateReport(dynReport({ final_verdict: 'REVISE' }, { inspected_ranges: [{ start_s: 0, end_s: 99, kind: 'contiguous_av' }] })).valid, false);
  // 2. suspect_windows 非对象元素 / 缺必填 reason
  const swStr = dynReport({ final_verdict: 'REVISE' }); swStr.stage_a_audio_triage.suspect_windows = ['not-an-obj'];
  await bothFail('suspect_windows string item', swStr);
  const swNoReason = dynReport({ final_verdict: 'REVISE' }); swNoReason.stage_a_audio_triage.suspect_windows = [{ start_s: 0, end_s: 1 }];
  await bothFail('suspect_windows missing reason', swNoReason);
  // 3. flagged_timestamps_s 非数字/负数
  const ftBad = dynReport({ final_verdict: 'REVISE' }); ftBad.stage_b_dynamic_sweeps.cadence_mismatch.flagged_timestamps_s = ['1.0'];
  await bothFail('flagged_timestamps_s string item', ftBad);
  const ftNeg = dynReport({ final_verdict: 'REVISE' }); ftNeg.stage_b_dynamic_sweeps.foot_sliding.flagged_timestamps_s = [-0.1];
  await bothFail('flagged_timestamps_s negative item', ftNeg);
  // 4. 非 rig sweep 携带 max_bone_drift_pct（KEEP 与 REVISE 均必红）及非 KEEP 的非法 rig drift
  for (const verdict of ['KEEP', 'REVISE']) {
    for (const key of ['cadence_mismatch', 'foot_sliding', 'audio_visual_sync']) {
      const r = dynReport({ final_verdict: verdict }); r.stage_b_dynamic_sweeps[key].max_bone_drift_pct = 0.2;
      await bothFail(`${verdict} ${key} with max_bone_drift_pct`, r);
    }
  }
  for (const bad of ['0.5', null, -0.1]) {
    const r = dynReport({ final_verdict: 'REVISE' }); r.stage_b_dynamic_sweeps.hand_key_contact_and_rig.max_bone_drift_pct = bad;
    await bothFail(`REVISE rig drift=${String(bad)}`, r);
  }
  // 5. tooling_gaps 与 neighbor_approved_shots_checked 非字符串/空字符串元素
  await bothFail('tooling_gaps number item', dynReport({ final_verdict: 'UNVERIFIED' }, {}, { tooling_gaps: [123] }));
  await bothFail('tooling_gaps empty string', dynReport({ final_verdict: 'UNVERIFIED' }, {}, { tooling_gaps: [''] }));
  const badNb = dynReport({ final_verdict: 'REVISE' }); badNb.approved_shot_protection.neighbor_approved_shots_checked = [42];
  await bothFail('neighbor_approved_shots_checked number item', badNb);
  ok();
});
test('C3-P1-3: detectCadenceMismatch i=0 帧全检 + 非有限/非数字 screenJumpPx Fail-Closed', () => {
  const nullFirst = detectCadenceMismatch({ masterFps: 24, frames: [null, { poseHash: 'a' }] });
  assert.equal(nullFirst.status, 'FAIL');
  assert.equal(nullFirst.error_code, MOTION_AV_GATE_EXIT_CODES.E_INVALID_INPUT);
  const emptyFirst = detectCadenceMismatch({ masterFps: 24, frames: [{}, { poseHash: 'a' }] });
  assert.equal(emptyFirst.status, 'FAIL');
  assert.equal(emptyFirst.error_code, MOTION_AV_GATE_EXIT_CODES.E_INVALID_INPUT);
  for (const badJump of [NaN, Infinity, -1, '500', null]) {
    const r = detectCadenceMismatch({ masterFps: 24, frames: [{ poseHash: 'a' }, { poseHash: 'b', screenJumpPx: badJump }] });
    assert.equal(r.status, 'FAIL', `screenJumpPx=${String(badJump)}`);
    assert.equal(r.error_code, MOTION_AV_GATE_EXIT_CODES.E_INVALID_SCREEN_JUMP);
  }
  const leapOnZero = detectCadenceMismatch({ masterFps: 24, frames: [{ poseHash: 'a', screenJumpPx: 500 }, { poseHash: 'b' }] });
  assert.equal(leapOnZero.status, 'FAIL');
  assert.equal(leapOnZero.error_code, 'E_PROJECTED_LEAP');
  ok();
});
test('C3-P1-4: motion-av-gate CLI 严格支持 --flag=val 并拒收未知/拼写错误/空值 flag', () => {
  const rep = JSON.stringify(dynReport());
  assert.equal(cli('motion-av-gate.mjs', ['validate-report', '-', `--expected-sha256=${SHA}`], rep).status, 0);
  assert.notEqual(cli('motion-av-gate.mjs', ['validate-report', '-', `--expected-sha256=${'b'.repeat(64)}`], rep).status, 0);
  assert.notEqual(cli('motion-av-gate.mjs', ['validate-report', '-', '--expected-sha256='], rep).status, 0);
  assert.equal(cli('motion-av-gate.mjs', ['validate-report', '-', '--expected-shot-id=shot_01'], rep).status, 0);
  assert.notEqual(cli('motion-av-gate.mjs', ['validate-report', '-', '--expected-shot-id=shot_99'], rep).status, 0);
  assert.notEqual(cli('motion-av-gate.mjs', ['validate-report', '-', '--expected-shot-id='], rep).status, 0);
  const typoSpace = cli('motion-av-gate.mjs', ['validate-report', '-', '--expected-sha265', SHA], rep);
  assert.notEqual(typoSpace.status, 0);
  assert.equal(JSON.parse(typoSpace.stderr).error_code, MOTION_AV_GATE_EXIT_CODES.E_UNKNOWN_FLAG);
  const typoEq = cli('motion-av-gate.mjs', ['validate-report', '-', `--expected-sha265=${SHA}`], rep);
  assert.notEqual(typoEq.status, 0);
  assert.equal(JSON.parse(typoEq.stderr).error_code, MOTION_AV_GATE_EXIT_CODES.E_UNKNOWN_FLAG);
  const dup = cli('motion-av-gate.mjs', ['validate-report', '-', `--expected-sha256=${SHA}`, `--expected-sha256=${SHA}`], rep);
  assert.notEqual(dup.status, 0);
  const bogusCad = cli('motion-av-gate.mjs', ['cadence', '-', '--bogus'], JSON.stringify({ masterFps: 24, frames: [{ poseHash: 'a' }, { poseHash: 'b' }] }));
  assert.notEqual(bogusCad.status, 0);
  assert.equal(JSON.parse(bogusCad.stderr).error_code, MOTION_AV_GATE_EXIT_CODES.E_UNKNOWN_FLAG);
  ok();
});
test('C3-P1-5: extractStyle 无 allowedBaseDir 阻断祖先 symlink + --allowed-base-dir + 无裸 ENOENT 泄漏', () => {
  const dir = mkdtempSync(join(tmpdir(), 'style-c3p15-'));
  try {
    const base = join(dir, 'base'); mkdirSync(base);
    const outside = join(dir, 'outside'); mkdirSync(outside);
    const outsideSub = join(outside, 'sub'); mkdirSync(outsideSub);
    writeFileSync(join(outsideSub, 'secret.mjs'), 'export const s = 1;');
    const linkDir = join(base, 'linkdir');
    symlinkSync(outside, linkDir, 'dir');
    const nestedViaSymlink = join(linkDir, 'sub');
    // 1. 不传 allowedBaseDir 时，API 与 CLI 均必须阻断 base/linkdir/sub 祖先 symlink
    assert.throws(() => extractStyle({ styles: [{ id: 's1', source_dir: nestedViaSymlink }] }, 's1', join(dir, 'out-api')),
      (e) => e.code === STYLE_INDEX_EXIT_CODES.E_SYMLINK_FORBIDDEN);
    const catPath = join(dir, 'cat.json');
    const validSrc = join(base, 'real_style'); mkdirSync(validSrc);
    writeFileSync(join(validSrc, 'r.mjs'), 'export const r = 1;');
    writeFileSync(catPath, JSON.stringify({
      styles: [
        { id: 'sym', source_dir: nestedViaSymlink },
        { id: 'out', source_dir: outsideSub },
        { id: 'ok', source_dir: validSrc },
        { id: 'missing', source_dir: join(base, 'does-not-exist') },
      ],
    }));
    const cliSym = cli('style-index-cli.mjs', ['extract', 'sym', join(dir, 'out-cli-sym'), '--catalog', catPath]);
    assert.notEqual(cliSym.status, 0);
    assert.equal(JSON.parse(cliSym.stderr).error_code, STYLE_INDEX_EXIT_CODES.E_SYMLINK_FORBIDDEN);
    // 2. CLI --allowed-base-dir 越界必抛 E_PATH_ESCAPE，合法子目录必过
    const cliEsc = cli('style-index-cli.mjs', ['extract', 'out', join(dir, 'out-cli-esc'), '--catalog', catPath, '--allowed-base-dir', base]);
    assert.notEqual(cliEsc.status, 0);
    assert.equal(JSON.parse(cliEsc.stderr).error_code, STYLE_INDEX_EXIT_CODES.E_PATH_ESCAPE);
    const cliOk = cli('style-index-cli.mjs', ['extract', 'ok', join(dir, 'out-cli-ok'), `--catalog=${catPath}`, `--allowed-base-dir=${base}`]);
    assert.equal(cliOk.status, 0, cliOk.stderr);
    assert.equal(JSON.parse(cliOk.stdout).files, 1);
    // 3. 不存在的 source_dir 必须返回规范 E_NOT_FOUND（绝不泄漏裸 Node ENOENT）
    assert.throws(() => extractStyle(catPath, 'missing', join(dir, 'out-miss')),
      (e) => e.code === STYLE_INDEX_EXIT_CODES.E_NOT_FOUND && e.code !== 'ENOENT');
    assert.throws(() => extractStyle(catPath, 'missing', join(dir, 'out-miss2'), { allowedBaseDir: base }),
      (e) => e.code === STYLE_INDEX_EXIT_CODES.E_NOT_FOUND && e.code !== 'ENOENT');
    // 4. targetDir 祖先链含 symlink 必抛 E_SYMLINK_FORBIDDEN
    const targetLinkParent = join(dir, 'tgt-link');
    symlinkSync(outside, targetLinkParent, 'dir');
    assert.throws(() => extractStyle(catPath, 'ok', join(targetLinkParent, 'escape-out')),
      (e) => e.code === STYLE_INDEX_EXIT_CODES.E_SYMLINK_FORBIDDEN);
    // 5. CLI 未知 flag 必抛 E_UNKNOWN_FLAG
    const cliUnknown = cli('style-index-cli.mjs', ['extract', 'ok', join(dir, 'out-unk'), '--catalog', catPath, '--unknown-flag', '1']);
    assert.notEqual(cliUnknown.status, 0);
    assert.equal(JSON.parse(cliUnknown.stderr).error_code, STYLE_INDEX_EXIT_CODES.E_UNKNOWN_FLAG);
    ok();
  } finally { rmSync(dir, { recursive: true, force: true }); }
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

// ---------- PR #345 C3-P2-1 / C3-P2-2 契约边界回归 ----------
test('C3-P2-1: compareTracks 数组重复帧号（target/before/after、字符串归一化、同值重复）Fail-Closed', () => {
  const validTrack = [{ frame: 0, value: 0 }, { frame: 1, value: 0 }];
  for (const field of ['target', 'before', 'after']) {
    const dup = [{ frame: 0, value: 0 }, { frame: 1, value: 0 }, { frame: 1, value: 5 }];
    const input = { target: validTrack, before: validTrack, after: validTrack, [field]: dup };
    const r = compareTracks(input);
    assert.equal(r.status, 'FAIL', `${field} duplicate frame must fail`);
    assert.equal(r.error_code, MOTION_AV_GATE_EXIT_CODES.E_DUPLICATE_FRAME_INDEX, `${field} error_code`);
    assert.equal(r.track_regression_detected, true, `${field} track_regression_detected`);
  }
  const strNumDup = compareTracks({
    target: [{ frame: '1', value: 0 }, { frame: 1, value: 5 }],
    before: [{ frame: 1, value: 0 }],
    after: [{ frame: 1, value: 0 }],
  });
  assert.equal(strNumDup.status, 'FAIL');
  assert.equal(strNumDup.error_code, MOTION_AV_GATE_EXIT_CODES.E_DUPLICATE_FRAME_INDEX);
  const sameValDup = compareTracks({
    target: validTrack,
    before: validTrack,
    after: [{ frame: 0, value: 0 }, { frame: 1, value: 0 }, { frame: 1, value: 0 }],
  });
  assert.equal(sameValDup.status, 'FAIL');
  assert.equal(sameValDup.error_code, MOTION_AV_GATE_EXIT_CODES.E_DUPLICATE_FRAME_INDEX);
  const dupBeforeBadVal = compareTracks({
    target: validTrack,
    before: validTrack,
    after: [{ frame: 1, value: 0 }, { frame: 1, value: 'bad' }],
  });
  assert.equal(dupBeforeBadVal.status, 'FAIL');
  assert.equal(dupBeforeBadVal.error_code, MOTION_AV_GATE_EXIT_CODES.E_DUPLICATE_FRAME_INDEX);
  const badValBeforeDup = compareTracks({
    target: validTrack,
    before: validTrack,
    after: [{ frame: 1, value: 'bad' }, { frame: 1, value: 0 }],
  });
  assert.equal(badValBeforeDup.status, 'FAIL');
  assert.equal(badValBeforeDup.error_code, MOTION_AV_GATE_EXIT_CODES.E_INVALID_INPUT);
  const uniqueArr = compareTracks({
    target: validTrack,
    before: [{ frame: 0, value: 1 }, { frame: 1, value: 2 }],
    after: validTrack,
  });
  assert.equal(uniqueArr.status, 'PASS');
  assert.equal(uniqueArr.track_regression_detected, false);
  const cliDup = cli('motion-av-gate.mjs', ['compare-tracks', '-'], JSON.stringify({
    target: [{ frame: 1, value: 0 }, { frame: 1, value: 5 }],
    before: [{ frame: 1, value: 0 }],
    after: [{ frame: 1, value: 0 }],
  }));
  assert.equal(cliDup.status, 1);
  assert.equal(JSON.parse(cliDup.stdout).error_code, MOTION_AV_GATE_EXIT_CODES.E_DUPLICATE_FRAME_INDEX);
  ok();
});

test('C3-P2-2: detectCadenceMismatch 混合证据相邻帧不可比 Fail-Closed + 同源正测', () => {
  for (const frames of [
    [{ deltaMagnitude: 0 }, { poseHash: 'h1' }],
    [{ deltaMagnitude: 1 }, { poseHash: 'h1' }],
    [{ poseHash: 'h0' }, { poseHash: 'h1' }, { deltaMagnitude: 1 }, { poseHash: 'h2' }],
  ]) {
    const r = detectCadenceMismatch({ masterFps: 24, frames });
    assert.equal(r.status, 'FAIL');
    assert.equal(r.error_code, MOTION_AV_GATE_EXIT_CODES.E_INCOMPARABLE_CADENCE_EVIDENCE);
  }
  const poseOnly = detectCadenceMismatch({ masterFps: 24, frames: [{ poseHash: 'h0' }, { poseHash: 'h1' }, { poseHash: 'h2' }] });
  assert.equal(poseOnly.status, 'PASS');
  const deltaOnly = detectCadenceMismatch({ masterFps: 24, frames: [{ deltaMagnitude: 0 }, { deltaMagnitude: 1 }, { deltaMagnitude: 1 }] });
  assert.equal(deltaOnly.status, 'PASS');
  const poseToDeltaChanged = detectCadenceMismatch({ masterFps: 24, frames: [{ poseHash: 'h0' }, { deltaMagnitude: 1 }] });
  assert.equal(poseToDeltaChanged.status, 'PASS');
  const poseToDeltaHold = detectCadenceMismatch({ masterFps: 24, frames: [{ poseHash: 'h0' }, { deltaMagnitude: 0 }] });
  assert.equal(poseToDeltaHold.status, 'FAIL');
  assert.equal(poseToDeltaHold.error_code, undefined);
  assert.equal(poseToDeltaHold.max_hold_frames, 1);
  const cliMixed = cli('motion-av-gate.mjs', ['cadence', '-'], JSON.stringify({
    masterFps: 24,
    frames: [{ deltaMagnitude: 0 }, { poseHash: 'h1' }],
  }));
  assert.equal(cliMixed.status, 1);
  assert.equal(JSON.parse(cliMixed.stdout).error_code, MOTION_AV_GATE_EXIT_CODES.E_INCOMPARABLE_CADENCE_EVIDENCE);
  ok();
});

// ---------- PR-E6 审片模型异构路由：配置化、厂商中立、Fail-Closed ----------
const ROUTING = { expectedModelId: 'reviewer-a', allowedModelIds: ['reviewer-b'], expectedModality: 'video' };
test('routing: 期望模型原生执行 / 等价模型族路由 PASS，门随报告结论关闭', () => {
  const native = validateAvReviewGateReport(dynReport({}, {}, { model_id: 'reviewer-a' }), { reviewerRouting: ROUTING });
  assert.equal(native.valid, true); assert.equal(native.final_verdict, 'KEEP'); assert.equal(native.gate_state, 'closed'); assert.equal(native.routing.status, 'PASS');
  const equivalent = evaluateAvReviewGate(dynReport({}, {}, { model_id: 'reviewer-b' }), { reviewerRouting: ROUTING });
  assert.equal(equivalent.gate_state, 'closed'); assert.equal(equivalent.routing.model_id, 'reviewer-b'); assert.equal(equivalent.routing.modality, 'video');
  assert.deepEqual(resolveReviewerModelRouting({ expectedModelId: 'reviewer-a', observedModelId: 'reviewer-a', observedModality: 'video' }), { status: 'PASS', final_verdict: null, gate_state: null, model_id: 'reviewer-a', modality: 'video' });
  assert.equal(AV_GATE_STATES.OPEN, 'open'); assert.equal(AV_GATE_STATES.CLOSED, 'closed');
  const revise = evaluateAvReviewGate(dynReport({ final_verdict: 'REVISE' }, {}, { model_id: 'reviewer-a' }), { reviewerRouting: ROUTING });
  assert.equal(revise.gate_state, 'open'); assert.equal(revise.final_verdict, 'REVISE'); // 模型可信但结论不是 KEEP：门照样 open
  ok();
});
test('Cat3: 审片模型缺失 / 被静默换模 / 仅静帧替代动态审片 → 强制 UNVERIFIED + open', negCase('Cat3', () => {
  for (const [riOver, reason] of [
    [{ model_id: '' }, 'model_unavailable'],
    [{ model_id: 'weaker-model' }, 'model_mismatch'],           // 静默降级到弱模型
    [{ model_id: 'reviewer-a', video_received: false }, 'modality_downgraded'], // 静帧替代动态审片
  ]) {
    const claimed = validateAvReviewGateReport(dynReport({}, {}, riOver), { reviewerRouting: ROUTING });
    assert.equal(claimed.valid, false); assert.equal(claimed.final_verdict, 'UNVERIFIED'); assert.equal(claimed.gate_state, 'open'); assert.equal(claimed.routing.reason, reason);
    assert.ok(claimed.errors.some((e) => e.startsWith(MOTION_AV_GATE_EXIT_CODES.E_REVIEWER_ROUTING_DEGRADED)));
    const honest = evaluateAvReviewGate(dynReport({ final_verdict: 'UNVERIFIED' }, {}, riOver), { reviewerRouting: ROUTING });
    assert.equal(honest.gate_state, 'open'); assert.equal(honest.final_verdict, 'UNVERIFIED'); // 报告如实写 UNVERIFIED：合法，但门不放行
  }
  assert.equal(evaluateAvReviewGate(dynReport()).gate_state, 'open'); // 路由未声明 = 没有可信审片证据
  assert.equal(evaluateAvReviewGate(dynReport()).routing.reason, 'routing_undeclared');
  assert.equal(evaluateAvReviewGate(dynReport(), { reviewerRouting: null }).final_verdict, 'UNVERIFIED');
  assert.equal(evaluateAvReviewGate(dynReport({}, {}, { model_id: 'reviewer-a' }), { reviewerRouting: { expectedModelId: 'reviewer-a' } }).gate_state, 'closed');
  assert.equal(evaluateAvReviewGate(dynReport({}, {}, { model_id: 'reviewer-b' }), { reviewerRouting: { ...ROUTING, allowedModelIds: 'reviewer-b' } }).gate_state, 'open'); // 等价族必须是数组
}));
test('Cat3: 只拿到静帧即降级，不依赖调用方是否声明 expectedModality（Codex #5077447224）', negCase('Cat3', () => {
  const still = dynReport({}, {}, { video_received: false });
  for (const reviewerRouting of [{ expectedModelId: 'm1' }, { expectedModelId: 'm1', allowedModelIds: ['m2'] }, { expectedModelId: 'm1', expectedModality: 'still_frames' }]) {
    const r = validateAvReviewGateReport(still, { reviewerRouting });
    assert.equal(r.routing.status, 'FAIL', JSON.stringify(r.routing)); assert.equal(r.routing.reason, 'modality_downgraded');
    assert.equal(r.final_verdict, 'UNVERIFIED'); assert.equal(r.gate_state, 'open'); assert.equal(r.valid, false);
    const g = evaluateAvReviewGate(dynReport({ final_verdict: 'REVISE' }, {}, { video_received: false }), { reviewerRouting });
    assert.equal(g.final_verdict, 'UNVERIFIED'); assert.equal(g.gate_state, 'open'); // 静帧审片连 REVISE 都不能自称
  }
  assert.equal(resolveReviewerModelRouting({ expectedModelId: 'm1', observedModelId: 'm1' }).status, 'FAIL'); // 模态未知同样不算动态审片证据
  assert.equal(resolveReviewerModelRouting({ expectedModelId: 'm1', observedModelId: 'm1', observedModality: 'video' }).status, 'PASS');
  assert.equal(evaluateAvReviewGate(dynReport(), { reviewerRouting: { expectedModelId: 'm1' } }).gate_state, 'closed'); // 对照：真拿到视频才 close
}));
test('Cat3: gate 子命令降级必非零退出、原生执行才 0；validate-report 不带路由 flag 返回形状不变', negCase('Cat3', () => {
  const run = (args, report) => cli('motion-av-gate.mjs', [...args, '-'], JSON.stringify(report));
  const degraded = run(['gate', '--expected-reviewer-model', 'reviewer-a', '--expected-reviewer-modality', 'video'], dynReport({}, {}, { model_id: 'weaker-model' }));
  assert.equal(degraded.status, 1); assert.equal(JSON.parse(degraded.stdout).gate_state, 'open'); assert.equal(JSON.parse(degraded.stdout).final_verdict, 'UNVERIFIED');
  assert.equal(JSON.parse(run(['gate'], dynReport()).stdout).routing.reason, 'routing_undeclared'); // 未声明期望模型
  assert.equal(run(['gate', '--expected-reviewer-model', 'reviewer-a'], dynReport({}, {}, { model_id: 'reviewer-a', video_received: false })).status, 1);
  const native = run(['gate', '--expected-reviewer-model', 'reviewer-a'], dynReport({}, {}, { model_id: 'reviewer-a' }));
  assert.equal(native.status, 0); assert.equal(JSON.parse(native.stdout).gate_state, 'closed');
  assert.equal(run(['gate', '--expected-reviewer-model', 'reviewer-a', '--allow-reviewer-model', 'reviewer-b'], dynReport({}, {}, { model_id: 'reviewer-b' })).status, 0);
  const legacy = run(['validate-report'], dynReport());
  assert.equal(legacy.status, 0); assert.deepEqual(Object.keys(JSON.parse(legacy.stdout)).sort(), ['errors', 'valid']);
  const swapped = run(['validate-report', '--expected-reviewer-model', 'reviewer-a'], dynReport({}, {}, { model_id: 'weaker-model' }));
  assert.equal(swapped.status, 1); assert.equal(JSON.parse(swapped.stdout).final_verdict, 'UNVERIFIED');
}));

// ---------- 统计 ----------
test('stats', () => {
  assert.equal(catOK.size, 7, `negative categories: ${[...catOK].sort().join(',')}`);
  console.log(`pos_cases=${pos} neg_cases=${neg} negative_categories_verified=${catOK.size}/7`);
  assert.ok(pos > 0 && neg >= 7);
});
