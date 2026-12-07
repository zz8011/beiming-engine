// 光栅求法三道门机读校验与纯函数判定器（fail-closed）；规范见 beiming/sources/core/RASTER-GATES.md。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { types } from 'node:util';
const HERE = path.dirname(fileURLToPath(import.meta.url)), NO_ARG = Symbol('no-arg'), freeze = (o) => { if (o && typeof o === 'object') { for (const v of Object.values(o)) freeze(v); Object.freeze(o); } return o; };
const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v), isNum = (v) => typeof v === 'number' && Number.isFinite(v), isIntGe = (v, min) => isNum(v) && Number.isInteger(v) && v >= min;
const fmt = (v) => (v === null || v === undefined || typeof v === 'number' || typeof v === 'boolean' || typeof v === 'string' ? String(v) : types.isProxy(v) ? '[Proxy]' : Array.isArray(v) ? '[Array]' : typeof v === 'object' ? '[Object]' : `[${typeof v}]`);
const getAt = (obj, p) => p.split('.').reduce((c, k) => (isObj(c) && Object.hasOwn(c, k) ? c[k] : undefined), obj);
export const RASTER_GATES = freeze(JSON.parse(fs.readFileSync(path.join(HERE, 'raster-gate.json'), 'utf8'))), DEFAULT_M4_GATES = freeze(JSON.parse(fs.readFileSync(path.join(HERE, 'gates-m4.json'), 'utf8')));
function snapshot(val, seen = new WeakSet(), p = '$', depth = 0) {
  if (depth > 32) return { ok: false, error: `${p} 嵌套深度超过上限 32` };
  if (val === null || val === undefined || typeof val === 'number' || typeof val === 'boolean' || typeof val === 'string') return { ok: true, value: val };
  if (typeof val !== 'object' || types.isProxy(val)) return { ok: false, error: `${p} 含不支持的类型或 Proxy` };
  if (seen.has(val)) return { ok: false, error: `${p} 存在循环引用` };
  const isArr = Array.isArray(val), proto = Object.getPrototypeOf(val);
  if ((isArr ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) || Object.getOwnPropertySymbols(val).length) return { ok: false, error: `${p} 必须是无 Symbol 键的普通对象或普通数组` };
  seen.add(val);
  try {
    const out = isArr ? new Array(val.length) : Object.create(null);
    for (const k of Object.getOwnPropertyNames(val)) {
      if (isArr && k === 'length') continue;
      if (k === '__proto__' || (isArr && (!/^(0|[1-9]\d*)$/.test(k) || Number(k) >= val.length))) return { ok: false, error: `${p} 含非法键 ${k}` };
      const d = Object.getOwnPropertyDescriptor(val, k); if (!d || !('value' in d) || d.get || d.set) return { ok: false, error: `${p}.${k} 禁止使用访问器` };
      const child = snapshot(d.value, seen, `${p}.${k}`, depth + 1); if (!child.ok) return child; out[k] = child.value;
    }
    if (isArr) for (let i = 0; i < val.length; i++) if (!Object.hasOwn(val, i)) return { ok: false, error: `${p}[${i}] 禁止稀疏数组` };
    return { ok: true, value: out };
  } finally { seen.delete(val); }
}
const DOMAINS = { count0: (v) => isIntGe(v, 0), psnr: (v) => isNum(v) && v >= 0, unit: (v) => isNum(v) && v >= 0 && v <= 1, pct: (v) => isNum(v) && v >= 0 && v <= 100, nonNeg: (v) => isNum(v) && v >= 0, deg: (v) => isNum(v) && v >= 0 && v <= 180 };
const SS = 'stepping_stone_1_post_chain.', FS = 'full_shot_fire_breath.', VM = ['default', 'rest', 'noid-translucent', 'hooks'];
const SPECS = freeze({
  gate1: [['determinismDiffCount', 'determinismDiffCountMax', '<=', 'count0', [0, 0]], ['unitScenes.psnrDb', 'unitScenes.psnrMinDb', '>=', 'psnr', [45, 100]], ['unitScenes.ssim', 'unitScenes.ssimMin', '>=', 'unit', [0.992, 1]], ['unitScenes.diffGt5Pct', 'unitScenes.diffGt5PctMax', '<=', 'pct', [0, 0.2]], ['keyframes.psnrDb', 'keyframes.psnrMinDb', '>=', 'psnr', [42, 100]], ['keyframes.ssim', 'keyframes.ssimMin', '>=', 'unit', [0.99, 1]], ['keyframes.diffGt5Pct', 'keyframes.diffGt5PctMax', '<=', 'pct', [0, 0.5]], ['keyframes.inkMaskIou', 'keyframes.inkMaskIouMin', '>=', 'unit', [0.95, 1]]],
  gate2: [['color.psnrDb', 'color.psnrMinDb', '>=', 'psnr', [45, 100]], ['color.ssim', 'color.ssimMin', '>=', 'unit', [0.992, 1]], ['color.diffGt5Pct', 'color.diffGt5PctMax', '<=', 'pct', [0, 0.2]], ['skinning.bbox2dIou', 'skinning.bbox2dIouMin', '>=', 'unit', [0.95, 1]], ['skinning.depthRelError', 'skinning.depthRelErrorMax', '<=', 'nonNeg', [0, 0.001]], ['skinning.normalAngleRmsDeg', 'skinning.normalAngleRmsDegMax', '<=', 'deg', [0, 1]], ['orderRunsDiffCount', 'orderRunsDiffCountMax', '<=', 'count0', [0, 0]]],
  gate3: [['finalSrgb.psnrDb', 'finalSrgb.psnrMinDb', '>=', 'psnr', [50, 100], `${SS}finalSrgbPsnrMinDb`], ['finalSrgb.rmse', 'finalSrgb.rmseMax', '<=', 'nonNeg', [0, 0.00316228], `${SS}finalSrgbRmseMax`], ['finalSrgb.diffGe5Pct', 'finalSrgb.diffGe5PctMax', '<=', 'pct', [0, 0.1], `${SS}finalSrgbDiffGe5PxRatioMaxPct`], ['intermediate.aoRmse', 'intermediate.aoRmseMax', '<=', 'nonNeg', [0, 0.002]], ['intermediate.shaftRmse', 'intermediate.shaftRmseMax', '<=', 'nonNeg', [0, 0.003]], ['intermediate.hdrSceneRelError', 'intermediate.hdrSceneRelErrorMax', '<=', 'nonNeg', [0, 0.01]], ['intermediate.hdrFxRelError', 'intermediate.hdrFxRelErrorMax', '<=', 'nonNeg', [0, 0.01]], ['semantic.peakPositionRelError', 'semantic.peakPositionMaxRelError', '<=', 'nonNeg', [0, 0.03], `${FS}peakPositionMaxRelError`], ['semantic.plumeLengthRelError', 'semantic.plumeLengthMaxRelError', '<=', 'nonNeg', [0, 0.1], `${FS}plumeLengthMaxRelError`], ['semantic.bloomRadiusRelError', 'semantic.bloomRadiusMaxRelError', '<=', 'nonNeg', [0, 0.15], `${FS}bloomRadiusMaxRelError`], ['semantic.fireVigorRelError', 'semantic.fireVigorMaxRelError', '<=', 'nonNeg', [0, 0.2], `${FS}fireVigorMaxRelError`]],
});
export const GATE1_VARIANTS_BY_SCENE = freeze({ 'bands-rim-fill-sky': VM.map((m) => `tint-rim-sky/${m}`), 'shadow-deform': VM.map((m) => `custom/${m}`), 'surface-layers': VM.map((m) => `layers/${m}`), 'instanced-tints': VM.map((m) => `plain/${m}`) });
const COV = freeze({ g1Scenes: Object.keys(GATE1_VARIANTS_BY_SCENE), g1Frames: [0, 40, 73, 120, 200, 239], g2Frames: Array.from({ length: 48 }, (_, i) => i), g2Channels: ['color', 'objectId', 'depth', 'normal'], g2Modes: ['sequential', 'single', 'shuffled'], g3Stages: ['post.ao', 'particle.soft', 'post.bloom', 'post.volumetric', 'post.grade-cl', 'post.lens-fx'] });
export const GATE_IDS = Object.freeze(Object.keys(SPECS));
export const HARD_BOUNDS = freeze(Object.fromEntries(GATE_IDS.map((id) => [id, Object.fromEntries(SPECS[id].map(([, t, , , b]) => [t, b]))])));
export const REQUIRED_NEGATIVE_CONTROLS = freeze({ gate1: ['disable-ink', 'disable-kuwahara', 'shift-step1-0.15'], gate2: ['freeze-bind-pose', 'skip-skinning-aux-or-shadow'], gate3: ['ablate-post-ao', 'ablate-particle-soft', 'ablate-post-bloom', 'ablate-post-volumetric', 'ablate-post-grade-cl', 'ablate-post-lens-fx', 'zero-depth-texture'] });
function exactSet(arr, want, label, errs) {
  if (!Array.isArray(arr)) { errs.push(`${label} 必须是数组`); return false; }
  const got = new Set(arr), wantSet = new Set(want); if (arr.length !== got.size) errs.push(`${label} 存在重复项`);
  for (const x of want) if (!got.has(x)) errs.push(`${label} 缺少 ${fmt(x)}`); for (const x of got) if (!wantSet.has(x)) errs.push(`${label} 含未登记项 ${fmt(x)}`);
  return arr.length === want.length && got.size === want.length && want.every((x) => got.has(x));
}
function reduceRows(rows, cols, label, errs) {
  const out = Object.create(null); if (!Array.isArray(rows) || !rows.length) return out;
  for (const [key, agg, dom] of cols) {
    let acc = agg === 'min' ? Infinity : -Infinity, ok = true;
    for (let i = 0; i < rows.length; i++) { const v = isObj(rows[i]) && Object.hasOwn(rows[i], key) ? rows[i][key] : undefined; if (!DOMAINS[dom](v)) { ok = false; errs.push(`${label}[${i}].${key} 缺失或非法（收到 ${fmt(v)}）`); } else acc = agg === 'min' ? Math.min(acc, v) : Math.max(acc, v); }
    if (ok) out[key] = acc;
  }
  return out;
}
function validateConfigSnap(cfg, m4) {
  const errs = []; if (!isObj(cfg)) return ['配置根对象缺失或不是对象'];
  if (cfg.format !== 'beiming.verify.raster-gate/1') errs.push(`format 必须为 "beiming.verify.raster-gate/1"，收到 ${fmt(cfg.format)}`);
  if (!isObj(cfg.gates) || !isObj(cfg.safetyBounds)) errs.push('gates 或 safetyBounds 缺失');
  for (const id of GATE_IDS) {
    const gate = getAt(cfg, `gates.${id}`), bounds = getAt(cfg, `safetyBounds.${id}`); if (!isObj(gate)) { errs.push(`gates.${id} 缺失或不是对象`); continue; }
    if (gate.id !== id || typeof gate.name !== 'string' || !gate.name.trim()) errs.push(`gates.${id}.id 或 name 非法`);
    if (!isObj(gate.thresholds) || !isObj(bounds)) errs.push(`gates.${id}.thresholds 或 safetyBounds.${id} 缺失`);
    for (const [, tPath, , , [lo, hi]] of SPECS[id]) {
      const val = getAt(gate.thresholds, tPath), b = isObj(bounds) && Object.hasOwn(bounds, tPath) ? bounds[tPath] : undefined;
      if (!isNum(val)) errs.push(`gates.${id}.thresholds.${tPath} 必须是有限数值`); else if (val < lo || val > hi) errs.push(`gates.${id}.thresholds.${tPath}=${val} 超出硬性安全上下界 [${lo}, ${hi}]`);
      if (!Array.isArray(b) || b.length !== 2 || !isNum(b[0]) || !isNum(b[1]) || b[0] > b[1]) errs.push(`safetyBounds.${id}.${tPath} 必须是合法数值对`);
      else { if (b[0] < lo || b[1] > hi) errs.push(`safetyBounds.${id}.${tPath}=[${b[0]}, ${b[1]}] 放宽了硬性安全上下界 [${lo}, ${hi}]`); if (isNum(val) && (val < b[0] || val > b[1])) errs.push(`gates.${id}.thresholds.${tPath}=${val} 超出 safetyBounds [${b[0]}, ${b[1]}]`); }
    }
    if (!Array.isArray(gate.negativeControls)) { errs.push(`gates.${id}.negativeControls 必须是数组`); continue; }
    const seen = new Set();
    for (const it of gate.negativeControls) { if (!isObj(it) || typeof it.id !== 'string' || !it.id.trim() || it.id === '__proto__' || typeof it.description !== 'string' || !it.description.trim()) { errs.push(`gates.${id}.negativeControls 条目非法`); continue; } if (seen.has(it.id)) errs.push(`gates.${id}.negativeControls 重复 id: ${it.id}`); else seen.add(it.id); }
    for (const reqId of REQUIRED_NEGATIVE_CONTROLS[id]) if (!seen.has(reqId)) errs.push(`gates.${id}.negativeControls 缺少必测负对照 "${reqId}"`);
  }
  const vbs = getAt(cfg, 'gates.gate1.targets.unitScenes.variantsByScene');
  if (!isObj(vbs)) errs.push('gates.gate1.targets.unitScenes.variantsByScene 缺失'); else if (exactSet(Object.keys(vbs), COV.g1Scenes, 'gate1.variantsByScene', errs)) for (const sc of COV.g1Scenes) exactSet(vbs[sc], GATE1_VARIANTS_BY_SCENE[sc], `gate1.variantsByScene.${sc}`, errs);
  if (!isObj(m4)) errs.push('缺少 gates-m4.json 锚定对象');
  else for (const [, tPath, , , , m4Path] of SPECS.gate3) if (m4Path) {
    const anchor = getAt(m4, m4Path), actual = getAt(cfg, `gates.gate3.thresholds.${tPath}`);
    if (!isNum(anchor)) errs.push(`gates-m4.json 缺少有效数值 ${m4Path}`); else { if (isObj(m4.gates) && getAt(m4.gates, m4Path) !== anchor) errs.push(`gates-m4.json 顶层与 gates.${m4Path} 不一致`); if (actual !== anchor) errs.push(`gates.gate3.thresholds.${tPath}=${fmt(actual)} 与 gates-m4.json (${m4Path}=${anchor}) 脱钩`); }
  }
  return errs;
}
function evalSampleSnap(gateId, s, thresholds) {
  const cov = [], m = Object.create(null);
  if (gateId === 'gate1') {
    if (!isObj(s.determinism) || !isIntGe(s.determinism.runs, 2)) cov.push('determinism.runs 必须是 >= 2 的整数');
    m.determinismDiffCount = getAt(s, 'determinism.diffCount'); const allVars = [];
    if (exactSet(Array.isArray(s.unitScenes) ? s.unitScenes.map((r) => (isObj(r) ? r.scene : undefined)) : null, COV.g1Scenes, 'unitScenes.scene', cov)) for (const r of s.unitScenes) if (exactSet(Array.isArray(r.variants) ? r.variants.map((v) => (isObj(v) ? v.id : undefined)) : null, GATE1_VARIANTS_BY_SCENE[r.scene], `unitScenes(${r.scene}).variants`, cov)) allVars.push(...r.variants);
    m.unitScenes = reduceRows(allVars, [['psnrDb', 'min', 'psnr'], ['ssim', 'min', 'unit'], ['diffGt5Pct', 'max', 'pct']], 'unitScenes.variants', cov);
    exactSet(Array.isArray(s.keyframes) ? s.keyframes.map((r) => (isObj(r) ? r.frame : undefined)) : null, COV.g1Frames, 'keyframes.frame', cov);
    m.keyframes = reduceRows(s.keyframes, [['psnrDb', 'min', 'psnr'], ['ssim', 'min', 'unit'], ['diffGt5Pct', 'max', 'pct'], ['inkMaskIou', 'min', 'unit']], 'keyframes', cov);
  } else if (gateId === 'gate2') {
    if (s.width !== 1920 || s.height !== 1080 || s.fps !== 24) cov.push(`镜头规格必须为 1920x1080@24fps（收到 ${fmt(s.width)}x${fmt(s.height)}@${fmt(s.fps)}）`);
    exactSet(s.channels, COV.g2Channels, 'channels', cov); exactSet(getAt(s, 'orderRuns.modes'), COV.g2Modes, 'orderRuns.modes', cov); m.orderRunsDiffCount = getAt(s, 'orderRuns.diffCount');
    exactSet(Array.isArray(s.frames) ? s.frames.map((r) => (isObj(r) ? r.frame : undefined)) : null, COV.g2Frames, 'frames.frame', cov);
    const f = reduceRows(s.frames, [['psnrDb', 'min', 'psnr'], ['ssim', 'min', 'unit'], ['diffGt5Pct', 'max', 'pct'], ['bbox2dIou', 'min', 'unit'], ['depthRelError', 'max', 'nonNeg'], ['normalAngleRmsDeg', 'max', 'deg']], 'frames', cov);
    m.color = { psnrDb: f.psnrDb, ssim: f.ssim, diffGt5Pct: f.diffGt5Pct }; m.skinning = { bbox2dIou: f.bbox2dIou, depthRelError: f.depthRelError, normalAngleRmsDeg: f.normalAngleRmsDeg };
  } else {
    exactSet(s.stages, COV.g3Stages, 'stages', cov);
    if (!Array.isArray(s.frames) || !s.frames.length) cov.push('frames 必须是非空帧数组');
    else { const seen = new Set(); for (const r of s.frames) if (!isObj(r) || !isIntGe(r.frame, 0)) cov.push('frames 须含非负整数 frame'); else if (seen.has(r.frame)) cov.push(`frames 重复帧号 ${r.frame}`); else seen.add(r.frame); }
    const f = reduceRows(s.frames, [['psnrDb', 'min', 'psnr'], ['rmse', 'max', 'nonNeg'], ['diffGe5Pct', 'max', 'pct'], ['aoRmse', 'max', 'nonNeg'], ['shaftRmse', 'max', 'nonNeg'], ['hdrSceneRelError', 'max', 'nonNeg'], ['hdrFxRelError', 'max', 'nonNeg']], 'frames', cov);
    m.finalSrgb = { psnrDb: f.psnrDb, rmse: f.rmse, diffGe5Pct: f.diffGe5Pct }; m.intermediate = { aoRmse: f.aoRmse, shaftRmse: f.shaftRmse, hdrSceneRelError: f.hdrSceneRelError, hdrFxRelError: f.hdrFxRelError }; m.semantic = isObj(s.semantic) ? s.semantic : Object.create(null);
  }
  const checks = [], mFails = [];
  for (const [mPath, tPath, op, dom] of SPECS[gateId]) {
    const value = getAt(m, mPath), threshold = getAt(thresholds, tPath), validInput = DOMAINS[dom](value), pass = validInput && (op === '>=' ? value >= threshold : value <= threshold);
    const reason = !validInput ? `指标 ${mPath} 缺失或非法（收到 ${fmt(value)}）` : pass ? null : `指标 ${mPath}=${value} 未满足 ${op} ${threshold}`;
    checks.push({ metric: mPath, op, value, threshold, validInput, pass, ...(reason ? { reason } : {}) }); if (reason) mFails.push(reason);
  }
  return { pass: !cov.length && !mFails.length, coverageOk: !cov.length, validInputs: checks.every((c) => c.validInput), metricsPass: !mFails.length, checks, failures: [...cov, ...mFails] };
}
const snapPair = (cfg, m4) => { const sCfg = snapshot(cfg, new WeakSet(), 'cfg'), sM4 = snapshot(m4, new WeakSet(), 'm4Gates'); return !sCfg.ok || !sM4.ok ? { errors: [...(sCfg.ok ? [] : [sCfg.error]), ...(sM4.ok ? [] : [sM4.error])] } : { errors: validateConfigSnap(sCfg.value, sM4.value), cfg: sCfg.value }; };
function prepareInput(gateId, input, label, cfg, m4) {
  if (!GATE_IDS.includes(gateId)) return { errors: [`未知闸门 id: ${fmt(gateId)}`] };
  const v = snapPair(cfg, m4); if (v.errors.length) return { errors: v.errors.map((e) => `配置非法: ${e}`) };
  const s = snapshot(input, new WeakSet(), label); return !s.ok || !isObj(s.value) ? { errors: [s.ok ? `${label} 必须是对象` : s.error] } : { errors: [], gate: v.cfg.gates[gateId], data: s.value };
}
export function validateRasterGateConfig(cfg, m4Gates = DEFAULT_M4_GATES) { const r = snapPair(cfg, m4Gates); return { ok: !r.errors.length, errors: r.errors }; }
export function evaluateRasterSample(gateId, sample, cfg = RASTER_GATES, m4Gates = DEFAULT_M4_GATES) {
  const p = prepareInput(gateId, sample, 'sample', cfg, m4Gates); if (p.errors.length) return { gateId, pass: false, checks: [], failures: p.errors };
  const r = evalSampleSnap(gateId, p.data, p.gate.thresholds); return { gateId, pass: r.pass, coverageOk: r.coverageOk, checks: r.checks, failures: r.failures };
}
export function evaluateRasterGate(gateId, submission, ...extra) {
  if (extra.some((arg, i) => arg !== undefined && arg !== (i === 0 ? RASTER_GATES : i === 1 ? DEFAULT_M4_GATES : NO_ARG))) return { gateId, pass: false, checks: [], failures: ['正式验收入口禁止覆盖仓库锁定的闸配置或锚点'] };
  const p = prepareInput(gateId, submission, 'submission', RASTER_GATES, DEFAULT_M4_GATES); if (p.errors.length) return { gateId, pass: false, checks: [], failures: p.errors };
  const primary = evalSampleSnap(gateId, p.data, p.gate.thresholds), failures = [...primary.failures], results = Object.create(null);
  const reqIds = [...new Set([...REQUIRED_NEGATIVE_CONTROLS[gateId], ...p.gate.negativeControls.map((c) => c.id)])], reqSet = new Set(reqIds); let allCaught = true;
  if (!Object.hasOwn(p.data, 'negativeControls') || !isObj(p.data.negativeControls)) { allCaught = false; failures.push('缺少必测 negativeControls 对象'); }
  else {
    for (const k of Object.keys(p.data.negativeControls)) if (!reqSet.has(k)) { allCaught = false; failures.push(`negativeControls 含未登记项 "${k}"`); }
    for (const negId of reqIds) {
      const ns = Object.hasOwn(p.data.negativeControls, negId) ? p.data.negativeControls[negId] : undefined;
      if (!isObj(ns)) { allCaught = false; results[negId] = { caught: false, reason: '缺少负对照样本' }; failures.push(`负对照 ${negId} 缺失或不是对象`); continue; }
      const neg = evalSampleSnap(gateId, ns, p.gate.thresholds), valid = neg.coverageOk && neg.validInputs, caught = valid && !neg.metricsPass;
      results[negId] = { caught, validInputs: valid, failures: neg.failures }; if (!caught) { allCaught = false; failures.push(valid ? `负对照 ${negId} 未判红（必须被闸门拦下）` : `负对照 ${negId} 缺覆盖或含非法读数，不能作为有效负对照`); }
    }
  }
  return { gateId, pass: !failures.length, coverageOk: primary.coverageOk, checks: primary.checks, negativeControls: { checked: true, pass: allCaught, results }, failures };
}
