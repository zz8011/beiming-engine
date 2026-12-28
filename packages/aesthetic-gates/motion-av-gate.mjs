// 动态帧间穿帮检测原语 + av-review-gate-report v1.0.0 校验器（确定性、Fail-Closed、MIT）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
export const AV_REVIEW_GATE_SCHEMA_VERSION = '1.0.0';
export const MOTION_AV_GATE_EXIT_CODES = {
  E_INVALID_INPUT: 'E_INVALID_INPUT', E_TRACK_REGRESSION: 'E_TRACK_REGRESSION',
  E_STALE_REPORT_MISMATCH: 'E_STALE_REPORT_MISMATCH', E_REPORT_INVALID: 'E_REPORT_INVALID',
  E_INVALID_SCREEN_JUMP: 'E_INVALID_SCREEN_JUMP', E_UNKNOWN_FLAG: 'E_UNKNOWN_FLAG',
  E_DUPLICATE_FRAME_INDEX: 'E_DUPLICATE_FRAME_INDEX', E_INCOMPARABLE_CADENCE_EVIDENCE: 'E_INCOMPARABLE_CADENCE_EVIDENCE',
  E_REVIEWER_ROUTING_DEGRADED: 'E_REVIEWER_ROUTING_DEGRADED',
};
const fail = (code, message, extra = {}) => ({ status: 'FAIL', error_code: code, message, ...extra });
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
// ---- 1. 子帧率步进错配 / 快摇单帧跳变 ----
export function detectCadenceMismatch(input) {
  const { masterFps, frames, maxProjectedLeapPx = 80, minEffectiveRatio = 0.75 } = input ?? {};
  if (!isNum(masterFps) || masterFps <= 0) return fail(MOTION_AV_GATE_EXIT_CODES.E_INVALID_INPUT, 'masterFps must be a positive finite number');
  if (!Array.isArray(frames) || frames.length < 2) return fail(MOTION_AV_GATE_EXIT_CODES.E_INVALID_INPUT, 'frames must be an array of >= 2 frames');
  if (!isNum(maxProjectedLeapPx) || maxProjectedLeapPx < 0 || !isNum(minEffectiveRatio) || minEffectiveRatio < 0) return fail(MOTION_AV_GATE_EXIT_CODES.E_INVALID_INPUT, 'maxProjectedLeapPx/minEffectiveRatio must be non-negative finite numbers');
  const EPS = 1e-6; const flagged = [];
  const hasPose = (fr) => typeof fr.poseHash === 'string' && fr.poseHash.length > 0;
  const hasDelta = (fr) => isNum(fr.deltaMagnitude) && fr.deltaMagnitude >= 0;
  let changed = 0, hold = 0, maxHold = 0;
  // 从 i = 0 全量校验每一帧，杜绝 frames[0] 为 null/空对象或非有限 screenJumpPx 静默逃逸
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    if (!f || typeof f !== 'object' || Array.isArray(f)) return fail(MOTION_AV_GATE_EXIT_CODES.E_INVALID_INPUT, `frames[${i}] invalid`);
    if (f.timestamp_s !== undefined && (!isNum(f.timestamp_s) || f.timestamp_s < 0)) return fail(MOTION_AV_GATE_EXIT_CODES.E_INVALID_INPUT, `frames[${i}].timestamp_s invalid`);
    if (f.screenJumpPx !== undefined && (!isNum(f.screenJumpPx) || f.screenJumpPx < 0)) {
      return fail(MOTION_AV_GATE_EXIT_CODES.E_INVALID_SCREEN_JUMP, `frames[${i}].screenJumpPx must be a non-negative finite number`);
    }
    if (f.poseHash !== undefined && !(typeof f.poseHash === 'string' && f.poseHash.length > 0)) {
      return fail(MOTION_AV_GATE_EXIT_CODES.E_INVALID_INPUT, `frames[${i}].poseHash must be a non-empty string`);
    }
    if (f.deltaMagnitude !== undefined && (!isNum(f.deltaMagnitude) || f.deltaMagnitude < 0)) {
      return fail(MOTION_AV_GATE_EXIT_CODES.E_INVALID_INPUT, `frames[${i}].deltaMagnitude must be a non-negative finite number`);
    }
    const hasEvidence = hasPose(f) || hasDelta(f);
    if (!hasEvidence) return fail(MOTION_AV_GATE_EXIT_CODES.E_INVALID_INPUT, `frames[${i}] lacks poseHash/deltaMagnitude evidence`);
    if (i > 0) {
      const p = frames[i - 1];
      // 相邻帧对必须具备同源可比证据（双端 poseHash 或当前帧合法 deltaMagnitude），避免混合证据误判为 changed 放行 PASS
      const comparablePose = hasPose(p) && hasPose(f);
      const hasCurrDelta = hasDelta(f);
      if (!comparablePose && !hasCurrDelta) {
        return fail(MOTION_AV_GATE_EXIT_CODES.E_INCOMPARABLE_CADENCE_EVIDENCE, `frames[${i - 1}..${i}] lack comparable poseHash pair or current deltaMagnitude`);
      }
      const still = (comparablePose && f.poseHash === p.poseHash) || (hasCurrDelta && f.deltaMagnitude <= EPS);
      if (still) { hold++; maxHold = Math.max(maxHold, hold); if (hold === 1) flagged.push(f.timestamp_s ?? i); }
      else { hold = 0; changed++; }
    }
    if (isNum(f.screenJumpPx) && f.screenJumpPx > maxProjectedLeapPx) {
      return fail('E_PROJECTED_LEAP', 'projected single-frame leap detected',
        { flagged_timestamps_s: [f.timestamp_s ?? i], screen_jump_px: f.screenJumpPx, max_hold_frames: maxHold });
    }
  }
  const intervals = frames.length - 1;
  const effectiveFps = (masterFps * changed) / intervals;
  const stepped = maxHold >= 1 && (effectiveFps / masterFps) < minEffectiveRatio;
  return { status: stepped ? 'FAIL' : 'PASS', effective_fps: Number(effectiveFps.toFixed(4)), max_hold_frames: maxHold, flagged_timestamps_s: stepped ? flagged : [] };
}
// ---- 2. 刚体骨骼长度漂移 ----
export function detectRigidBoneDrift(input) {
  const { restLengths, frames, maxDriftPct = 1.0, allowedSquashStretchBones = [] } = input ?? {};
  const rest = restLengths ?? {};
  const bones = Object.keys(rest);
  if (bones.length === 0 || !Array.isArray(frames) || frames.length === 0) return fail(MOTION_AV_GATE_EXIT_CODES.E_INVALID_INPUT, 'restLengths and frames must be non-empty');
  if (!isNum(maxDriftPct)) return fail(MOTION_AV_GATE_EXIT_CODES.E_INVALID_INPUT, 'maxDriftPct must be a finite number');
  for (const [id, len] of Object.entries(rest)) {
    if (!isNum(len) || len <= 0) return fail(MOTION_AV_GATE_EXIT_CODES.E_INVALID_INPUT, `rest length of ${id} invalid`);
  }
  const skip = new Set(allowedSquashStretchBones);
  // 浮点容差：drift 与阈值比较统一加 1e-9，使 1 vs 1.01 与 100 vs 101 判定一致（尺度无关）
  const limit = maxDriftPct + 1e-9;
  const flagged = []; let worst = 0, worstBone = null, checked = 0;
  for (const f of frames) {
    for (const id of bones) {
      if (skip.has(id)) continue;
      checked++;
      const len = f?.bones?.[id];
      if (!isNum(len) || len < 0) return fail(MOTION_AV_GATE_EXIT_CODES.E_INVALID_INPUT, `bone ${id} length invalid at frame ${f?.index}`);
      const drift = (Math.abs(len - rest[id]) / rest[id]) * 100;
      if (drift > worst) { worst = drift; worstBone = id; }
      if (drift > limit) flagged.push(f.timestamp_s ?? f.index);
    }
  }
  if (checked === 0) return fail(MOTION_AV_GATE_EXIT_CODES.E_INVALID_INPUT, 'no rigid bones checked (all bones exempted)');
  return { status: worst > limit ? 'FAIL' : 'PASS', max_bone_drift_pct: Number(worst.toFixed(4)), worst_bone: worstBone, flagged_timestamps_s: worst > limit ? flagged : [] };
}
// ---- 3. 帧间单点回退 compare_tracks ----
// 严格守卫：帧号必须安全整数、样本必须 typeof number 且有限，绝不 Number() 强转（Number(null)===0 会掩盖缺失）。
const SAFE_KEY = /^(?:0|[1-9]\d*)$/;
const toPairs = (t) => {
  const raw = Array.isArray(t) ? t.map(p => [p?.frame, p?.value]) : (t && typeof t === 'object' ? Object.entries(t) : []);
  return raw.map(([f, v]) => [typeof f === 'string' && SAFE_KEY.test(f) ? Number(f) : f, v]);
};
const toTrackMap = (name, pairs) => {
  const map = new Map();
  for (const [f, v] of pairs) {
    if (!(Number.isSafeInteger(f) && f >= 0)) return { error: fail(MOTION_AV_GATE_EXIT_CODES.E_INVALID_INPUT, `${name} has unsafe frame number or non-number sample at frame ${f}`, { track_regression_detected: true }) };
    // 数组轨迹若含重复帧号（含 '1' 与 1 归一化冲突），禁止 Map 后值静默覆盖前值
    if (map.has(f)) return { error: fail(MOTION_AV_GATE_EXIT_CODES.E_DUPLICATE_FRAME_INDEX, `${name} has duplicate frame index ${f}`, { track_regression_detected: true }) };
    if (!isNum(v)) return { error: fail(MOTION_AV_GATE_EXIT_CODES.E_INVALID_INPUT, `${name} has unsafe frame number or non-number sample at frame ${f}`, { track_regression_detected: true }) };
    map.set(f, v);
  }
  return { map };
};
export function compareTracks(input) {
  const { target, before, after, decisiveFrames = [], maxRegression = 0 } = input ?? {};
  if (!isNum(maxRegression)) return fail(MOTION_AV_GATE_EXIT_CODES.E_INVALID_INPUT, 'maxRegression must be a finite number', { track_regression_detected: true });
  const tgtPairs = toPairs(target), befPairs = toPairs(before), aftPairs = toPairs(after);
  if (tgtPairs.length === 0 || befPairs.length === 0 || aftPairs.length === 0) return fail(MOTION_AV_GATE_EXIT_CODES.E_INVALID_INPUT, 'target/before/after tracks must all be non-empty', { track_regression_detected: true });
  const maps = {};
  for (const [name, pairs] of [['target', tgtPairs], ['before', befPairs], ['after', aftPairs]]) {
    const built = toTrackMap(name, pairs);
    if (built.error) return built.error;
    maps[name] = built.map;
  }
  const { target: tgt, before: bef, after: aft } = maps;
  const paired = [...aft.keys()].filter(f => tgt.has(f));
  if (paired.length === 0) return fail(MOTION_AV_GATE_EXIT_CODES.E_INVALID_INPUT, 'no paired frames', { track_regression_detected: true });
  // 三轨重叠基线：必须至少存在 1 个同时落在 target/before/after 的配对帧，否则中位数/回退量无定义（NaN/-Infinity），Fail-Closed
  if (!paired.some(f => bef.has(f))) return fail(MOTION_AV_GATE_EXIT_CODES.E_INVALID_INPUT, 'no frames common to target/before/after tracks', { track_regression_detected: true });
  const abs = paired.map(f => Math.abs(aft.get(f) - tgt.get(f))).sort((a, b) => a - b);
  const median = (a) => a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2;
  const bAbs = [...bef.keys()].filter(f => tgt.has(f)).map(f => Math.abs(bef.get(f) - tgt.get(f))).sort((a, b) => a - b);
  let worst = { frame: paired[0], abs_error: 0 }, worstStep = { frame: paired[0], step_delta: 0 }, reg = { frame: paired[0], delta_abs_error: -Infinity, before_abs: 0, after_abs: 0 }, signed = [];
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
  if (sortedAft[sortedAft.length - 1] - sortedAft[0] > 100000) return fail('E_SPAN_EXCEEDED', 'frame span exceeds 100000', { track_regression_detected: true });
  for (let i = 1; i < sortedAft.length; i++) {
    const d = Math.abs(aft.get(sortedAft[i]) - aft.get(sortedAft[i - 1]));
    if (d > worstStep.step_delta) worstStep = { frame: sortedAft[i], step_delta: d };
  }
  // decisiveFrames 必须落在 target/before/after 三轨均存在的有效配对集合内
  const unpaired = decisiveFrames.filter(f => !(Number.isSafeInteger(f) && f >= 0 && aft.has(f) && bef.has(f) && tgt.has(f)));
  const listed = new Set(aft.keys());
  const unlistedBetween = [];
  for (let f = sortedAft[0] + 1; f < sortedAft[sortedAft.length - 1]; f++) if (!listed.has(f)) unlistedBetween.push(f);
  signed.sort((a, b) => a - b);
  const decisiveRegress = decisiveFrames.some(f => aft.has(f) && bef.has(f) && tgt.has(f) && Math.abs(aft.get(f) - tgt.get(f)) > Math.abs(bef.get(f) - tgt.get(f)));
  const bad = reg.delta_abs_error > maxRegression || unpaired.length > 0 || decisiveRegress;
  return { status: bad ? 'FAIL' : 'PASS', track_regression_detected: bad, paired_count: paired.length, median_abs: median(abs), before_median_abs: median(bAbs),
    p90_abs: abs[Math.min(abs.length - 1, Math.floor(abs.length * 0.9))], median_signed: median(signed),
    worst, worst_step_ending: worstStep, largest_regression: reg, unpaired, unlisted_between: unlistedBetween };
}
// ---- 4. av-review-gate-report v1.0.0 校验器（零外部依赖，与 schema JSON 100% 同步）----
const SHA256_RE = /^[0-9a-f]{64}$/;
const RES_RE = /^\d+x\d+$/;
// 与 schema additionalProperties: false 100% 对齐的白名单键表
const RANGE_KINDS = ['contiguous_av', 'source_cadence_native_frames', 'audio_only'];
const VISUAL_SWEEP_KEYS = ['cadence_mismatch', 'foot_sliding', 'hand_key_contact_and_rig'];
const ALLOWED_KEYS = {
  '': ['schema_version', 'shot_or_film_id', 'exact_export', 'reviewer_integrity', 'stage_a_audio_triage', 'stage_b_dynamic_sweeps', 'approved_shot_protection', 'dimension_verdicts', 'strongest_objection', 'final_verdict'],
  exact_export: ['file_path', 'sha256', 'fps', 'duration_s', 'resolution', 'audio_streams', 'lufs_integrated', 'true_peak_dbtp', 'inspected_ranges'],
  inspected_range: ['start_s', 'end_s', 'kind'], reviewer_integrity: ['model_id', 'reading_mode', 'video_received', 'audio_received', 'silent_downgrade', 'tooling_gaps'],
  stage_a_audio_triage: ['performed_picture_hidden', 'first_impression_summary', 'suspect_windows'], stage_b_dynamic_sweeps: ['cadence_mismatch', 'foot_sliding', 'hand_key_contact_and_rig', 'audio_visual_sync'],
  dimension_verdicts: ['story', 'photography', 'performance', 'sound', 'exact_export'], suspect_window: ['start_s', 'end_s', 'kind', 'reason', 'note'],
  sweep: ['status', 'evidence', 'flagged_timestamps_s'],
  rig_sweep: ['status', 'evidence', 'max_bone_drift_pct', 'flagged_timestamps_s'],
  approved_shot_protection: ['prior_snapshot_saved', 'adjoining_joins_checked', 'neighbor_approved_shots_checked', 'owner_preserved_qualities', 'track_regression_detected'], preserved_quality: ['quality', 'preserved'],
  dimension: ['verdict'],
  objection: ['timestamp_s', 'dimension', 'severity', 'description'],
};
// ---- 4b. 审片模型异构路由（配置化、厂商中立）----
// 期望模型与等价模型族由调用方声明；这里不认识任何厂商，只比对「声明」与「报告里的实况」。
export const AV_GATE_STATES = Object.freeze({ OPEN: 'open', CLOSED: 'closed' });
const DEGRADED = { status: 'FAIL', final_verdict: 'UNVERIFIED', gate_state: 'open' };
// 目标审片模型缺失、被换成未声明的模型、或只拿到静帧：一律 UNVERIFIED + open，绝不放行
export function resolveReviewerModelRouting(routing) {
  const declared = routing && typeof routing === 'object' && !Array.isArray(routing) ? routing : {};
  const { expectedModelId, allowedModelIds = [], expectedModality, observedModelId, observedModality } = declared;
  if (typeof expectedModelId !== 'string' || !expectedModelId) return { ...DEGRADED, reason: 'expected_model_undeclared' };
  if (typeof observedModelId !== 'string' || !observedModelId) return { ...DEGRADED, reason: 'model_unavailable' };
  if (observedModelId !== expectedModelId && !(Array.isArray(allowedModelIds) && allowedModelIds.includes(observedModelId))) return { ...DEGRADED, reason: 'model_mismatch' };
  // 动态审片是唯一能关门的证据：只拿到静帧（或模态未知）一律按降级处理，不看调用方有没有声明 expectedModality
  if (observedModality !== 'video' || (expectedModality !== undefined && expectedModality !== observedModality)) return { ...DEGRADED, reason: 'modality_downgraded' };
  return { status: 'PASS', final_verdict: null, gate_state: null, model_id: observedModelId, modality: observedModality ?? null };
}
// observed* 取自报告实况：video_received 不为 true 即只拿到静帧（或什么都没拿到）
const routingOf = (report, declared) => resolveReviewerModelRouting({ ...(declared && typeof declared === 'object' ? declared : {}),
  observedModelId: report?.reviewer_integrity?.model_id, observedModality: report?.reviewer_integrity?.video_received === true ? 'video' : 'still_frames' });
// 门禁总评：路由未声明或降级、报告不合法、结论不是 KEEP，门都保持 open；降级时无视报告自称，强制 UNVERIFIED
export function evaluateAvReviewGate(report, opts = {}) {
  const declared = Object.prototype.hasOwnProperty.call(opts, 'reviewerRouting');
  const routing = declared ? routingOf(report, opts.reviewerRouting) : { ...DEGRADED, reason: 'routing_undeclared' };
  const { reviewerRouting, ...rest } = opts;
  const v = validateAvReviewGateReport(report, declared ? opts : rest);
  const final_verdict = routing.status === 'FAIL' ? 'UNVERIFIED' : report?.final_verdict;
  return { ...v, final_verdict, gate_state: v.valid && routing.status === 'PASS' && final_verdict === 'KEEP' ? AV_GATE_STATES.CLOSED : AV_GATE_STATES.OPEN, routing };
}
export function validateAvReviewGateReport(report, opts = {}) {
  const errors = [];
  const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
  const req = (cond, msg) => { if (!cond) errors.push(msg); return cond; };
  const checkKeys = (obj, key, path) => { if (!isObj(obj)) return; for (const k of Object.keys(obj)) if (!ALLOWED_KEYS[key].includes(k)) errors.push(`unknown key: ${path}${k}`); };
  if (!req(isObj(report), 'report must be an object')) return { valid: false, errors };
  const r = report;
  checkKeys(r, '', '');
  req(r.schema_version === AV_REVIEW_GATE_SCHEMA_VERSION, 'schema_version must be "1.0.0"');
  req(typeof r.shot_or_film_id === 'string' && r.shot_or_film_id.length > 0, 'shot_or_film_id required');
  const keep = r.final_verdict === 'KEEP';
  const ex = r.exact_export;
  if (req(isObj(ex), 'exact_export required')) {
    checkKeys(ex, 'exact_export', 'exact_export.');
    req(typeof ex.file_path === 'string' && ex.file_path.length > 0, 'exact_export.file_path required');
    req(typeof ex.sha256 === 'string' && SHA256_RE.test(ex.sha256), 'exact_export.sha256 must be 64 lowercase hex');
    req(isNum(ex.fps) && ex.fps > 0, 'exact_export.fps > 0');
    req(isNum(ex.duration_s) && ex.duration_s > 0, 'exact_export.duration_s > 0');
    req(typeof ex.resolution === 'string' && RES_RE.test(ex.resolution), 'exact_export.resolution must match ^\\d+x\\d+$');
    req(Number.isSafeInteger(ex.audio_streams) && ex.audio_streams >= 0 && isNum(ex.lufs_integrated), 'exact_export audio_streams/lufs_integrated invalid');
    req(ex.true_peak_dbtp === null || isNum(ex.true_peak_dbtp), 'exact_export.true_peak_dbtp must be number or null');
    req(Array.isArray(ex.inspected_ranges) && ex.inspected_ranges.length > 0, 'exact_export.inspected_ranges must be non-empty');
    if (Array.isArray(ex.inspected_ranges)) for (const [i, g] of ex.inspected_ranges.entries()) {
      if (!req(isObj(g), `inspected_ranges[${i}] must be an object`)) continue;
      checkKeys(g, 'inspected_range', `inspected_ranges[${i}].`);
      req(isNum(g.start_s) && g.start_s >= 0 && isNum(g.end_s) && g.end_s > g.start_s, `inspected_ranges[${i}] start_s/end_s invalid`);
      if (isNum(ex.duration_s) && ex.duration_s > 0 && isNum(g.end_s)) req(g.end_s <= ex.duration_s + 1e-6, `inspected_ranges[${i}].end_s exceeds duration_s`);
      req(RANGE_KINDS.includes(g.kind), `inspected_ranges[${i}].kind invalid`);
    }
  }
  const ri = r.reviewer_integrity;
  if (req(isObj(ri), 'reviewer_integrity required')) {
    checkKeys(ri, 'reviewer_integrity', 'reviewer_integrity.');
    req(typeof ri.model_id === 'string' && ri.model_id.length > 0, 'reviewer_integrity.model_id required');
    req(ri.reading_mode === 'cold' || ri.reading_mode === 'informed', 'reading_mode must be cold|informed');
    req(typeof ri.video_received === 'boolean' && typeof ri.audio_received === 'boolean', 'reviewer_integrity booleans invalid');
    req(Array.isArray(ri.tooling_gaps) && ri.tooling_gaps.every(s => typeof s === 'string' && s.length > 0), 'reviewer_integrity.tooling_gaps must be an array of non-empty strings');
  }
  const sa = r.stage_a_audio_triage;
  if (req(isObj(sa), 'stage_a_audio_triage required')) {
    checkKeys(sa, 'stage_a_audio_triage', 'stage_a_audio_triage.');
    req(typeof sa.performed_picture_hidden === 'boolean' && typeof sa.first_impression_summary === 'string' && Array.isArray(sa.suspect_windows), 'stage_a_audio_triage fields invalid');
    if (Array.isArray(sa.suspect_windows)) for (const [i, w] of sa.suspect_windows.entries()) {
      if (!req(isObj(w), `suspect_windows[${i}] must be an object`)) continue;
      checkKeys(w, 'suspect_window', `suspect_windows[${i}].`);
      req(isNum(w.start_s) && w.start_s >= 0 && isNum(w.end_s) && w.end_s > w.start_s, `suspect_windows[${i}] start_s/end_s invalid`);
      req(typeof w.reason === 'string' && w.reason.length > 0, `suspect_windows[${i}].reason required`);
      if (w.kind !== undefined) req(typeof w.kind === 'string' && w.kind.length > 0, `suspect_windows[${i}].kind invalid`);
      if (w.note !== undefined) req(typeof w.note === 'string', `suspect_windows[${i}].note invalid`);
    }
  }
  const dyn = r.stage_b_dynamic_sweeps;
  const DYN_KEYS = ['cadence_mismatch', 'foot_sliding', 'hand_key_contact_and_rig', 'audio_visual_sync'];
  if (req(isObj(dyn), 'stage_b_dynamic_sweeps required')) {
    checkKeys(dyn, 'stage_b_dynamic_sweeps', 'stage_b_dynamic_sweeps.');
    for (const k of DYN_KEYS) {
      const d = dyn[k];
      if (!req(isObj(d), `stage_b_dynamic_sweeps.${k} required`)) continue;
      checkKeys(d, k === 'hand_key_contact_and_rig' ? 'rig_sweep' : 'sweep', `stage_b_dynamic_sweeps.${k}.`);
      req(['PASS', 'FAIL', 'N/A', 'UNVERIFIED'].includes(d.status) && typeof d.evidence === 'string', `${k}.status/evidence invalid`);
      if (d.flagged_timestamps_s !== undefined) {
        req(Array.isArray(d.flagged_timestamps_s) && d.flagged_timestamps_s.every(t => isNum(t) && t >= 0), `stage_b_dynamic_sweeps.${k}.flagged_timestamps_s must be array of finite numbers >= 0`);
      }
      if (k === 'hand_key_contact_and_rig' && d.max_bone_drift_pct !== undefined) {
        req(isNum(d.max_bone_drift_pct) && d.max_bone_drift_pct >= 0, 'stage_b hand_key_contact_and_rig.max_bone_drift_pct must be a finite number >= 0');
      }
    }
  }
  const asp = r.approved_shot_protection;
  if (req(isObj(asp), 'approved_shot_protection required')) {
    checkKeys(asp, 'approved_shot_protection', 'approved_shot_protection.');
    req(typeof asp.prior_snapshot_saved === 'boolean' && typeof asp.adjoining_joins_checked === 'boolean' && typeof asp.track_regression_detected === 'boolean', 'approved_shot_protection booleans invalid');
    req(Array.isArray(asp.neighbor_approved_shots_checked) && asp.neighbor_approved_shots_checked.every(s => typeof s === 'string' && s.length > 0), 'neighbor_approved_shots_checked must be an array of non-empty strings');
    req(Array.isArray(asp.owner_preserved_qualities), 'owner_preserved_qualities array required');
    if (Array.isArray(asp.owner_preserved_qualities)) for (const [i, q] of asp.owner_preserved_qualities.entries()) {
      if (!req(isObj(q) && typeof q.quality === 'string' && q.quality.length > 0 && typeof q.preserved === 'boolean', `owner_preserved_qualities[${i}] invalid`)) continue;
      checkKeys(q, 'preserved_quality', `owner_preserved_qualities[${i}].`);
    }
  }
  const DIM_KEYS = ['story', 'photography', 'performance', 'sound', 'exact_export'];
  const dv = r.dimension_verdicts;
  if (req(isObj(dv), 'dimension_verdicts required')) {
    checkKeys(dv, 'dimension_verdicts', 'dimension_verdicts.');
    req(Object.keys(dv).length === 5 && DIM_KEYS.every(k => isObj(dv[k])), 'dimension_verdicts must contain exactly the 5 required dimensions');
    for (const k of DIM_KEYS) if (isObj(dv[k])) { checkKeys(dv[k], 'dimension', `dimension_verdicts.${k}.`); req(typeof dv[k].verdict === 'string' && dv[k].verdict.length > 0, `${k}.verdict required`); }
  }
  const so = r.strongest_objection;
  req(so === null || (isObj(so) && isNum(so.timestamp_s) && so.timestamp_s >= 0 && typeof so.dimension === 'string' && so.dimension.length > 0 && ['P0', 'P1', 'P2'].includes(so.severity) && typeof so.description === 'string' && so.description.length > 0), 'strongest_objection invalid');
  if (isObj(so)) checkKeys(so, 'objection', 'strongest_objection.');
  req(['KEEP', 'REVISE', 'RETHINK', 'UNVERIFIED'].includes(r.final_verdict), 'final_verdict invalid');
  // 语义 Fail-Closed 铁律（KEEP-only 阈值）
  if (ri && ri.silent_downgrade !== false) errors.push('silent_downgrade must be false');
  if (keep && ri && (ri.video_received !== true || (ex?.audio_streams > 0 && ri.audio_received !== true) || (Array.isArray(ri.tooling_gaps) && ri.tooling_gaps.length > 0))) {
    errors.push('KEEP forbidden with missing modality or tooling gaps (must be UNVERIFIED)');
  }
  if (keep && ex?.inspected_ranges?.length) {
    const dynKinds = new Set(ex.inspected_ranges.map(g => g?.kind));
    req(dynKinds.has('contiguous_av') || dynKinds.has('source_cadence_native_frames'), 'KEEP requires contiguous_av or source_cadence_native_frames coverage');
  }
  if (keep && dyn) {
    for (const k of DYN_KEYS) if (dyn[k] && (dyn[k].status === 'FAIL' || dyn[k].status === 'UNVERIFIED')) errors.push(`KEEP forbidden: stage_b ${k} is ${dyn[k].status}`);
    if (!VISUAL_SWEEP_KEYS.some(k => dyn[k]?.status === 'PASS')) errors.push('KEEP forbidden: at least one visual dynamic sweep must be PASS');
    if (ex?.audio_streams > 0 && dyn.audio_visual_sync?.status !== 'PASS') {
      errors.push('KEEP forbidden: audio_visual_sync must be PASS when audio_streams > 0');
    }
    const rig = dyn.hand_key_contact_and_rig;
    if (rig && isNum(rig.max_bone_drift_pct) && rig.max_bone_drift_pct > 1.0) {
      errors.push('KEEP forbidden: max_bone_drift_pct > 1.0');
    }
  }
  if (keep && ex?.audio_streams > 0 && !(isNum(ex.true_peak_dbtp) && ex.true_peak_dbtp <= -1.0)) errors.push('KEEP forbidden: true_peak_dbtp must be a finite number <= -1.0 when audio_streams > 0');
  if (keep && asp && (asp.prior_snapshot_saved !== true || asp.adjoining_joins_checked !== true || asp.track_regression_detected !== false || !Array.isArray(asp.owner_preserved_qualities) || !asp.owner_preserved_qualities.every(q => q?.preserved === true))) {
    errors.push('KEEP forbidden: approved-shot protection incomplete');
  }
  if (keep && so && (so.severity === 'P0' || so.severity === 'P1')) errors.push('KEEP forbidden: strongest_objection P0/P1');
  if (keep && dv) for (const k of DIM_KEYS) if (isObj(dv[k]) && dv[k].verdict !== 'PASS') errors.push(`KEEP forbidden: dimension_verdicts.${k} must be PASS`);
  // 防陈旧残留：只要调用方传入了期望值（含空串/非法值）就必须严格匹配，绝不静默跳过
  if (Object.prototype.hasOwnProperty.call(opts, 'expectedExportSha256') && opts.expectedExportSha256 !== undefined && ex?.sha256 !== opts.expectedExportSha256) errors.push('E_STALE_REPORT_MISMATCH: exact_export.sha256 mismatch');
  if (Object.prototype.hasOwnProperty.call(opts, 'expectedShotId') && opts.expectedShotId !== undefined && r.shot_or_film_id !== opts.expectedShotId) errors.push('E_STALE_REPORT_MISMATCH: shot_or_film_id mismatch');
  // 未声明路由时保持纯结构校验（返回形状不变）；声明后按异构路由 Fail-Closed 追加门禁结论
  if (!Object.prototype.hasOwnProperty.call(opts, 'reviewerRouting')) return { valid: errors.length === 0, errors };
  const routing = routingOf(r, opts.reviewerRouting);
  // 路由降级时报告不得自称已验证：结论不是 UNVERIFIED 即为错误
  if (routing.status === 'FAIL' && r.final_verdict !== 'UNVERIFIED') errors.push(`${MOTION_AV_GATE_EXIT_CODES.E_REVIEWER_ROUTING_DEGRADED}(${routing.reason}): final_verdict must be UNVERIFIED`);
  const valid = errors.length === 0;
  return { valid, errors, final_verdict: routing.status === 'FAIL' ? 'UNVERIFIED' : r.final_verdict, gate_state: valid && routing.status === 'PASS' && r.final_verdict === 'KEEP' ? AV_GATE_STATES.CLOSED : AV_GATE_STATES.OPEN, routing };
}
// ---- 独立 CLI ----
const readJson = (p) => JSON.parse(p === '-' ? readFileSync(0, 'utf8') : readFileSync(p, 'utf8'));
const cliErr = (code, message) => { const e = new Error(message); e.code = code; return e; };
const VALIDATE_REPORT_FLAGS = new Map([
  ['--expected-sha256', 'expectedExportSha256'],
  ['--expected-shot-id', 'expectedShotId'],
  ['--expected-reviewer-model', 'expectedReviewerModel'],
  ['--allow-reviewer-model', 'allowedReviewerModels'],
  ['--expected-reviewer-modality', 'expectedReviewerModality'],
]);
// 任一路由 flag 出现才声明路由（gate 子命令未声明即 open）。等价模型族用逗号分隔
const withRouting = (opts) => {
  const keys = ['expectedReviewerModel', 'allowedReviewerModels', 'expectedReviewerModality'];
  if (!keys.some((k) => Object.hasOwn(opts, k))) return opts;
  return { ...opts, reviewerRouting: { expectedModelId: opts.expectedReviewerModel, allowedModelIds: opts.allowedReviewerModels?.split(','), expectedModality: opts.expectedReviewerModality } };
};
function parseCliArgs(rest, allowedFlags) {
  const opts = {};
  const pos = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a.startsWith('-') && a !== '-') {
      const eq = a.indexOf('=');
      const flag = eq === -1 ? a : a.slice(0, eq);
      if (!allowedFlags.has(flag)) throw cliErr(MOTION_AV_GATE_EXIT_CODES.E_UNKNOWN_FLAG, `unknown flag: ${flag}`);
      let val;
      if (eq !== -1) {
        val = a.slice(eq + 1);
      } else {
        const next = rest[i + 1];
        if (typeof next !== 'string' || (next.startsWith('-') && next !== '-')) {
          throw cliErr(MOTION_AV_GATE_EXIT_CODES.E_INVALID_INPUT, `flag ${flag} requires a non-empty value`);
        }
        val = next;
        i++;
      }
      if (val.length === 0) throw cliErr(MOTION_AV_GATE_EXIT_CODES.E_INVALID_INPUT, `flag ${flag} requires a non-empty value`);
      const optKey = allowedFlags.get(flag);
      if (Object.hasOwn(opts, optKey)) throw cliErr(MOTION_AV_GATE_EXIT_CODES.E_INVALID_INPUT, `duplicate flag: ${flag}`);
      opts[optKey] = val;
    } else {
      pos.push(a);
    }
  }
  if (pos.length > 1) throw cliErr(MOTION_AV_GATE_EXIT_CODES.E_INVALID_INPUT, `unexpected extra positional argument: ${pos[1]}`);
  return { inputPath: pos[0] ?? '-', opts };
}
export function runCli(argv) {
  const [cmd, ...rest] = argv;
  try {
    if (cmd === 'cadence') { const { inputPath } = parseCliArgs(rest, new Map()); const r = detectCadenceMismatch(readJson(inputPath)); console.log(JSON.stringify(r, null, 2)); return r.status === 'PASS' ? 0 : 1; }
    if (cmd === 'bones') { const { inputPath } = parseCliArgs(rest, new Map()); const r = detectRigidBoneDrift(readJson(inputPath)); console.log(JSON.stringify(r, null, 2)); return r.status === 'PASS' ? 0 : 1; }
    if (cmd === 'compare-tracks') { const { inputPath } = parseCliArgs(rest, new Map()); const r = compareTracks(readJson(inputPath)); console.log(JSON.stringify(r, null, 2)); return r.status === 'PASS' ? 0 : 1; }
    if (cmd === 'validate-report') {
      const { inputPath, opts } = parseCliArgs(rest, VALIDATE_REPORT_FLAGS);
      const r = validateAvReviewGateReport(readJson(inputPath), withRouting(opts));
      console.log(JSON.stringify(r, null, 2));
      return r.valid ? 0 : 1;
    }
    if (cmd === 'gate') {
      const { inputPath, opts } = parseCliArgs(rest, VALIDATE_REPORT_FLAGS);
      const r = evaluateAvReviewGate(readJson(inputPath), withRouting(opts));
      console.log(JSON.stringify(r, null, 2));
      return r.gate_state === AV_GATE_STATES.CLOSED ? 0 : 1;
    }
    console.error('usage: motion-av-gate.mjs <cadence|bones|compare-tracks|validate-report|gate> <json-file|->');
    return 2;
  } catch (e) {
    console.error(JSON.stringify({ status: 'FAIL', error_code: e.code ?? MOTION_AV_GATE_EXIT_CODES.E_INVALID_INPUT, message: String(e.message ?? e) }));
    return 1;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exit(runCli(process.argv.slice(2)));
