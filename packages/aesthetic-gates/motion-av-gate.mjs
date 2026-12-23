// 动态帧间穿帮检测原语 + av-review-gate-report v1.0.0 校验器（确定性、Fail-Closed、MIT）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const AV_REVIEW_GATE_SCHEMA_VERSION = '1.0.0';
export const MOTION_AV_GATE_EXIT_CODES = {
  E_INVALID_INPUT: 'E_INVALID_INPUT',
  E_TRACK_REGRESSION: 'E_TRACK_REGRESSION',
  E_STALE_REPORT_MISMATCH: 'E_STALE_REPORT_MISMATCH',
  E_REPORT_INVALID: 'E_REPORT_INVALID',
};

const fail = (code, message, extra = {}) => ({ status: 'FAIL', error_code: code, message, ...extra });

// ---- 1. 子帧率步进错配 / 快摇单帧跳变 ----
export function detectCadenceMismatch(input) {
  const { masterFps, frames, maxProjectedLeapPx = 80, minEffectiveRatio = 0.75 } = input ?? {};
  if (!Number.isFinite(masterFps) || masterFps <= 0) {
    return fail(MOTION_AV_GATE_EXIT_CODES.E_INVALID_INPUT, 'masterFps must be a positive finite number');
  }
  if (!Array.isArray(frames) || frames.length === 0) {
    return fail(MOTION_AV_GATE_EXIT_CODES.E_INVALID_INPUT, 'frames must be a non-empty array');
  }
  const EPS = 1e-6;
  const flagged = [];
  let changed = 0, hold = 0, maxHold = 0;
  for (let i = 1; i < frames.length; i++) {
    const f = frames[i], p = frames[i - 1];
    if (!f || typeof f !== 'object') return fail(MOTION_AV_GATE_EXIT_CODES.E_INVALID_INPUT, `frames[${i}] invalid`);
    // 每个间隔必须具备有效运动证据，缺失即 Fail-Closed（绝不把无证据帧算作姿态变化）
    const hasEvidence = typeof f.poseHash === 'string' || Number.isFinite(f.deltaMagnitude);
    if (!hasEvidence) return fail(MOTION_AV_GATE_EXIT_CODES.E_INVALID_INPUT, `frames[${i}] lacks poseHash/deltaMagnitude evidence`);    const still = (f.poseHash !== undefined && f.poseHash === p.poseHash) ||
      (Number.isFinite(f.deltaMagnitude) && f.deltaMagnitude <= EPS);
    if (still) { hold++; maxHold = Math.max(maxHold, hold); if (hold === 1) flagged.push(f.timestamp_s ?? i); }
    else { hold = 0; changed++; }
    if (Number.isFinite(f.screenJumpPx) && f.screenJumpPx > maxProjectedLeapPx) {
      return fail('E_PROJECTED_LEAP', 'projected single-frame leap detected',
        { flagged_timestamps_s: [f.timestamp_s ?? i], screen_jump_px: f.screenJumpPx, max_hold_frames: maxHold });
    }
  }
  const intervals = Math.max(1, frames.length - 1);
  const effectiveFps = (masterFps * changed) / intervals;
  const stepped = maxHold >= 1 && (effectiveFps / masterFps) < minEffectiveRatio;
  return {
    status: stepped ? 'FAIL' : 'PASS',
    effective_fps: Number(effectiveFps.toFixed(4)),
    max_hold_frames: maxHold,
    flagged_timestamps_s: stepped ? flagged : [],
  };
}

// ---- 2. 刚体骨骼长度漂移 ----
export function detectRigidBoneDrift(input) {
  const { restLengths, frames, maxDriftPct = 1.0, allowedSquashStretchBones = [] } = input ?? {};
  const rest = restLengths ?? {};
  const bones = Object.keys(rest);
  if (bones.length === 0 || !Array.isArray(frames) || frames.length === 0) {
    return fail(MOTION_AV_GATE_EXIT_CODES.E_INVALID_INPUT, 'restLengths and frames must be non-empty');
  }
  for (const [id, len] of Object.entries(rest)) {
    if (!Number.isFinite(len) || len <= 0) return fail(MOTION_AV_GATE_EXIT_CODES.E_INVALID_INPUT, `rest length of ${id} invalid`);
  }
  const skip = new Set(allowedSquashStretchBones);
  const flagged = []; let worst = 0, worstBone = null;
  for (const f of frames) {
    for (const id of bones) {
      if (skip.has(id)) continue;
      const len = f?.bones?.[id];
      if (!Number.isFinite(len) || len < 0) return fail(MOTION_AV_GATE_EXIT_CODES.E_INVALID_INPUT, `bone ${id} length invalid at frame ${f?.index}`);
      const drift = (Math.abs(len - rest[id]) / rest[id]) * 100;
      if (drift > worst) { worst = drift; worstBone = id; }
      if (drift > maxDriftPct) flagged.push(f.timestamp_s ?? f.index);
    }
  }
  const bad = worst > maxDriftPct;
  return { status: bad ? 'FAIL' : 'PASS', max_bone_drift_pct: Number(worst.toFixed(4)), worst_bone: worstBone, flagged_timestamps_s: bad ? flagged : [] };
}

// ---- 3. 帧间单点回退 compare_tracks ----
// 数值样本一律 Number() 收敛；任一非有限值即 Fail-Closed，绝不静默跳过。
const toPairs = (t) => {
  const raw = Array.isArray(t)
    ? t.map(p => [Number(p.frame), p.value])
    : (t && typeof t === 'object' ? Object.entries(t).map(([f, v]) => [Number(f), v]) : []);
  return raw.map(([f, v]) => [f, Number(v)]);
};
export function compareTracks(input) {
  const { target, before, after, decisiveFrames = [], maxRegression = 0 } = input ?? {};
  const tgt = new Map(toPairs(target)), bef = new Map(toPairs(before)), aft = new Map(toPairs(after));
  if (tgt.size === 0 || aft.size === 0) {
    return fail(MOTION_AV_GATE_EXIT_CODES.E_INVALID_INPUT, 'target and after tracks must be non-empty', { track_regression_detected: true });
  }
  for (const [name, map] of [['target', tgt], ['before', bef], ['after', aft]]) {
    for (const [f, v] of map) if (!Number.isFinite(f) || !Number.isFinite(v)) return fail(MOTION_AV_GATE_EXIT_CODES.E_INVALID_INPUT, `${name} has non-numeric/non-finite sample at frame ${f}`, { track_regression_detected: true });
  }
  const paired = [...aft.keys()].filter(f => tgt.has(f));
  if (paired.length === 0) return fail(MOTION_AV_GATE_EXIT_CODES.E_INVALID_INPUT, 'no paired frames', { track_regression_detected: true });
  const abs = paired.map(f => Math.abs(aft.get(f) - tgt.get(f))).sort((a, b) => a - b);
  const median = (a) => a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2;
  const bAbs = [...bef.keys()].filter(f => tgt.has(f)).map(f => Math.abs(bef.get(f) - tgt.get(f))).sort((a, b) => a - b);
  let worst = { frame: paired[0], abs_error: 0 }, worstStep = { frame: paired[0], step_delta: 0 }, reg = { frame: paired[0], delta_abs_error: -Infinity, before_abs: 0, after_abs: 0 };
  let signed = [];
  for (const f of paired) {
    const e = Math.abs(aft.get(f) - tgt.get(f));
    signed.push(aft.get(f) - tgt.get(f));
    if (e > worst.abs_error) worst = { frame: f, abs_error: e };
    if (bef.has(f)) {
      const d = e - Math.abs(bef.get(f) - tgt.get(f));
      if (d > reg.delta_abs_error) reg = { frame: f, delta_abs_error: d, before_abs: Math.abs(bef.get(f) - tgt.get(f)), after_abs: e };
    }
  }
  const sortedAft = [...aft.keys()].sort((a, b) => a - b);
  for (let i = 1; i < sortedAft.length; i++) {
    const d = Math.abs(aft.get(sortedAft[i]) - aft.get(sortedAft[i - 1]));
    if (d > worstStep.step_delta) worstStep = { frame: sortedAft[i], step_delta: d };
  }
  const unpaired = decisiveFrames.filter(f => !aft.has(f));
  const listed = new Set(aft.keys());
  const unlistedBetween = [];
  for (let f = sortedAft[0] + 1; f < sortedAft[sortedAft.length - 1]; f++) if (!listed.has(f)) unlistedBetween.push(f);
  signed.sort((a, b) => a - b);
  const decisiveRegress = decisiveFrames.some(f => aft.has(f) && bef.has(f) && Math.abs(aft.get(f) - tgt.get(f)) > Math.abs(bef.get(f) - tgt.get(f)));
  const bad = reg.delta_abs_error > maxRegression || unpaired.length > 0 || decisiveRegress;
  return {
    status: bad ? 'FAIL' : 'PASS', track_regression_detected: bad,
    paired_count: paired.length, median_abs: median(abs), before_median_abs: bAbs.length ? median(bAbs) : null,
    p90_abs: abs[Math.min(abs.length - 1, Math.floor(abs.length * 0.9))], median_signed: median(signed),
    worst, worst_step_ending: worstStep, largest_regression: reg, unpaired, unlisted_between: unlistedBetween,
  };
}

// ---- 4. av-review-gate-report v1.0.0 校验器（零外部依赖，与 schema JSON 100% 同步）----
const SHA256_RE = /^[0-9a-f]{64}$/;
const RES_RE = /^\d+x\d+$/;
export function validateAvReviewGateReport(report, opts = {}) {
  const errors = [];
  const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
  const req = (cond, msg) => { if (!cond) errors.push(msg); return cond; };
  if (!req(isObj(report), 'report must be an object')) return { valid: false, errors };
  const r = report;
  req(r.schema_version === AV_REVIEW_GATE_SCHEMA_VERSION, 'schema_version must be "1.0.0"');
  req(typeof r.shot_or_film_id === 'string' && r.shot_or_film_id.length > 0, 'shot_or_film_id required');
  const ex = r.exact_export;
  if (req(isObj(ex), 'exact_export required')) {
    req(typeof ex.file_path === 'string' && ex.file_path.length > 0, 'exact_export.file_path required');
    req(SHA256_RE.test(ex.sha256), 'exact_export.sha256 must be 64 lowercase hex');
    req(Number.isFinite(ex.fps) && ex.fps > 0, 'exact_export.fps > 0');
    req(Number.isFinite(ex.duration_s) && ex.duration_s > 0, 'exact_export.duration_s > 0');
    req(RES_RE.test(ex.resolution), 'exact_export.resolution must match ^\\d+x\\d+$');
    req(Number.isInteger(ex.audio_streams) && ex.audio_streams >= 0, 'exact_export.audio_streams >= 0');
    req(Number.isFinite(ex.lufs_integrated), 'exact_export.lufs_integrated required');
    req(ex.true_peak_dbtp === null || Number.isFinite(ex.true_peak_dbtp), 'exact_export.true_peak_dbtp must be number or null');
    req(Array.isArray(ex.inspected_ranges) && ex.inspected_ranges.length > 0 && ex.inspected_ranges.every(g => isObj(g) && Number.isFinite(g.start_s) && Number.isFinite(g.end_s) && g.end_s > g.start_s), 'exact_export.inspected_ranges must be non-empty with end_s > start_s');
  }
  const ri = r.reviewer_integrity;
  if (req(isObj(ri), 'reviewer_integrity required')) {
    req(typeof ri.model_id === 'string' && ri.model_id.length > 0, 'reviewer_integrity.model_id required');
    req(ri.reading_mode === 'cold' || ri.reading_mode === 'informed', 'reading_mode must be cold|informed');
    req(typeof ri.video_received === 'boolean', 'video_received must be boolean');
    req(typeof ri.audio_received === 'boolean', 'audio_received must be boolean');
    req(Array.isArray(ri.tooling_gaps), 'tooling_gaps must be an array');
  }
  const sa = r.stage_a_audio_triage;
  if (req(isObj(sa), 'stage_a_audio_triage required')) {
    req(typeof sa.performed_picture_hidden === 'boolean', 'performed_picture_hidden required');
    req(typeof sa.first_impression_summary === 'string', 'first_impression_summary required');
    req(Array.isArray(sa.suspect_windows), 'suspect_windows must be an array');
  }
  const dyn = r.stage_b_dynamic_sweeps;
  const DYN_KEYS = ['cadence_mismatch', 'foot_sliding', 'hand_key_contact_and_rig', 'audio_visual_sync'];
  if (req(isObj(dyn), 'stage_b_dynamic_sweeps required')) {
    for (const k of DYN_KEYS) {
      const d = dyn[k];
      if (!req(isObj(d), `stage_b_dynamic_sweeps.${k} required`)) continue;
      req(['PASS', 'FAIL', 'N/A', 'UNVERIFIED'].includes(d.status), `${k}.status invalid`);
      req(typeof d.evidence === 'string', `${k}.evidence required`);
    }
  }
  const asp = r.approved_shot_protection;
  if (req(isObj(asp), 'approved_shot_protection required')) {
    req(typeof asp.prior_snapshot_saved === 'boolean', 'prior_snapshot_saved required');
    req(typeof asp.adjoining_joins_checked === 'boolean', 'adjoining_joins_checked required');
    req(Array.isArray(asp.neighbor_approved_shots_checked), 'neighbor_approved_shots_checked must be an array');
    req(Array.isArray(asp.owner_preserved_qualities) && asp.owner_preserved_qualities.every(q => isObj(q) && typeof q.quality === 'string' && typeof q.preserved === 'boolean'), 'owner_preserved_qualities invalid');
    req(asp.track_regression_detected === false, 'track_regression_detected must be false');
  }
  const dv = r.dimension_verdicts;
  if (req(isObj(dv), 'dimension_verdicts required')) {
    for (const k of ['story', 'photography', 'performance', 'sound', 'exact_export']) {
      const d = dv[k];
      if (req(isObj(d), `dimension_verdicts.${k} required`)) req(typeof d.verdict === 'string' && d.verdict.length > 0, `${k}.verdict required`);
    }
  }
  const so = r.strongest_objection;
  req(so === null || (isObj(so) && Number.isFinite(so.timestamp_s) && typeof so.dimension === 'string' && ['P0', 'P1', 'P2'].includes(so.severity) && typeof so.description === 'string'), 'strongest_objection invalid');
  req(['KEEP', 'REVISE', 'RETHINK', 'UNVERIFIED'].includes(r.final_verdict), 'final_verdict invalid');

  // 语义 Fail-Closed 铁律
  const keep = r.final_verdict === 'KEEP';
  if (ri && ri.silent_downgrade !== false) errors.push('silent_downgrade must be false');
  if (keep && ri && (ri.video_received !== true || (ex?.audio_streams > 0 && ri.audio_received !== true) || ri.tooling_gaps.length > 0)) {
    errors.push('KEEP forbidden with missing modality or tooling gaps (must be UNVERIFIED)');
  }
  if (keep && ex?.inspected_ranges?.length) {
    const dynKinds = new Set(ex.inspected_ranges.map(g => g.kind));
    req(dynKinds.has('contiguous_av') || dynKinds.has('source_cadence_native_frames'), 'KEEP requires contiguous_av or source_cadence_native_frames coverage');
  }
  if (keep && dyn) {
    for (const k of DYN_KEYS) if (dyn[k] && (dyn[k].status === 'FAIL' || dyn[k].status === 'UNVERIFIED')) errors.push(`KEEP forbidden: stage_b ${k} is ${dyn[k].status}`);
    const rig = dyn.hand_key_contact_and_rig;
    if (rig && Number.isFinite(rig.max_bone_drift_pct) && rig.max_bone_drift_pct > 1.0) errors.push('KEEP forbidden: max_bone_drift_pct > 1.0');
  }
  if (keep && ex?.true_peak_dbtp != null && ex.true_peak_dbtp > -1.0) errors.push('KEEP forbidden: true_peak_dbtp > -1.0');
  if (keep && asp && (asp.prior_snapshot_saved !== true || asp.adjoining_joins_checked !== true || !asp.owner_preserved_qualities.every(q => q.preserved))) {
    errors.push('KEEP forbidden: approved-shot protection incomplete');
  }
  if (keep && so && (so.severity === 'P0' || so.severity === 'P1')) errors.push('KEEP forbidden: strongest_objection P0/P1');
  if (keep && dv) for (const k of ['story', 'photography', 'performance', 'sound', 'exact_export']) {
    if (dv[k] && ['REVISE', 'RETHINK', 'UNVERIFIED'].includes(dv[k].verdict)) errors.push(`KEEP forbidden: dimension_verdicts.${k} is ${dv[k].verdict}`);
  }
  // 防陈旧残留
  if (opts.expectedExportSha256 && ex?.sha256 !== opts.expectedExportSha256) errors.push(`E_STALE_REPORT_MISMATCH: exact_export.sha256 mismatch`);
  if (opts.expectedShotId && r.shot_or_film_id !== opts.expectedShotId) errors.push('E_STALE_REPORT_MISMATCH: shot_or_film_id mismatch');
  return { valid: errors.length === 0, errors };
}

// ---- 独立 CLI ----
const readJson = (p) => JSON.parse(p === '-' ? readFileSync(0, 'utf8') : readFileSync(p, 'utf8'));
export function runCli(argv) {
  const [cmd, ...rest] = argv;
  try {
    if (cmd === 'cadence') { const r = detectCadenceMismatch(readJson(rest[0] ?? '-')); console.log(JSON.stringify(r, null, 2)); return r.status === 'PASS' ? 0 : 1; }
    if (cmd === 'bones') { const r = detectRigidBoneDrift(readJson(rest[0] ?? '-')); console.log(JSON.stringify(r, null, 2)); return r.status === 'PASS' ? 0 : 1; }
    if (cmd === 'compare-tracks') { const r = compareTracks(readJson(rest[0] ?? '-')); console.log(JSON.stringify(r, null, 2)); return r.status === 'PASS' ? 0 : 1; }
    if (cmd === 'validate-report') {
      const opts = {};
      const i = rest.indexOf('--expected-sha256'); if (i >= 0) opts.expectedExportSha256 = rest[i + 1];
      const j = rest.indexOf('--expected-shot-id'); if (j >= 0) opts.expectedShotId = rest[j + 1];
      const r = validateAvReviewGateReport(readJson(rest[0] ?? '-'), opts);
      console.log(JSON.stringify(r, null, 2));
      return r.valid ? 0 : 1;
    }
    console.error('usage: motion-av-gate.mjs <cadence|bones|compare-tracks|validate-report> <json-file|->');
    return 2;
  } catch (e) {
    console.error(JSON.stringify({ status: 'FAIL', error_code: 'E_INVALID_INPUT', message: String(e.message ?? e) }));
    return 1;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exit(runCli(process.argv.slice(2)));
