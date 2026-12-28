// 3D 角色排练 0-LLM 物理硬门禁：脚部贴地与滑步 / 有向双面夹持与腕角 / 双瞳遮挡 / 局部材质游泳 /
// FNV-1a 逆序帧签名。骨长漂移与轨迹回归一律直接复用 motion-av-gate.mjs（零双份铁律）。
// 确定性、Fail-Closed、MIT。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { detectRigidBoneDrift, compareTracks } from './motion-av-gate.mjs';

export const REHEARSAL_GATE_SCHEMA_VERSION = '1.0.0';
export const REHEARSAL_GATE_EXIT_CODES = Object.freeze({
  E_INVALID_INPUT: 'E_INVALID_INPUT', E_FNV_MISMATCH: 'E_FNV_MISMATCH', E_FOOT_SLIDE: 'E_FOOT_SLIDE',
  E_GRASP_MISALIGN: 'E_GRASP_MISALIGN', E_WRIST_ANGLE: 'E_WRIST_ANGLE', E_EYE_OCCLUSION: 'E_EYE_OCCLUSION',
  E_TEXTURE_SWIM: 'E_TEXTURE_SWIM', E_TRACK_REGRESSION: 'E_TRACK_REGRESSION',
});
const C = REHEARSAL_GATE_EXIT_CODES;
const fail = (code, message, extra = {}) => ({ status: 'FAIL', error_code: code, message, ...extra });
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const isVec = (v) => Array.isArray(v) && v.length === 3 && v.every(isNum);
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const unit = (v) => { const n = Math.hypot(...v); return n > 1e-9 ? v.map((x) => x / n) : null; };
const pass = (r) => ({ status: 'PASS', ...r });
// 帧表公共守卫：非空数组，每帧是带非负安全整数帧号的对象（帧号进哈希与定位，缺失即 Fail-Closed）。
// 各分检一律收 (input) 再从对象安全解构：null 或原始值入参不抛 TypeError，按坏证据返回 E_INVALID_INPUT。
function framesOf(frames) {
  if (!Array.isArray(frames) || frames.length === 0) return 'frames must be a non-empty array';
  for (const [i, f] of frames.entries()) {
    if (!isObj(f) || !Number.isSafeInteger(f.index) || f.index < 0) return `frames[${i}] must be an object with a non-negative safe integer index`;
  }
  return null;
}
// 物理分检还要求帧号严格递增（同时保证唯一与时间单调）：乱序或重复帧号能清掉接触起点、稀释眨眼占比、
// 把漂移帧挪去当参考、把同 id 的夹持拆进两个同帧号的帧，必须在判定之前拒掉。签名分检不吃这条，它的职责正是用哈希暴露乱序。
const orderedFramesOf = (frames) => {
  const bad = framesOf(frames);
  if (bad) return bad;
  for (let i = 1; i < frames.length; i++) if (frames[i].index <= frames[i - 1].index) return `frames[${i}] index must be strictly increasing`;
  return null;
};
const inputFail = (bad) => fail(C.E_INVALID_INPUT, bad);

// ---- 1. FNV-1a 32 位逆序帧签名 ----
// 从末帧倒着把「帧号:几何摘要」喂进同一条哈希链：乱序复用、丢帧、改几何都会改签名。
export function fnv1aReverseFrameSignature(frames) {
  let h = 0x811c9dc5;
  const mix = (c) => { h = Math.imul(h ^ c, 0x01000193) >>> 0; };
  for (let i = frames.length - 1; i >= 0; i--) {
    const s = String(frames[i].index) + ':' + String(frames[i].poseDigest ?? '');
    for (let j = s.length - 1; j >= 0; j--) mix(s.charCodeAt(j));
    mix(0x7c);
  }
  return h.toString(16).padStart(8, '0').split('').reverse().join('');
}
export function verifyFrameSignature(input) {
  const { frames, expected } = isObj(input) ? input : {};
  const bad = framesOf(frames);
  if (bad) return inputFail(bad);
  // 帧在哈希流里按「帧号:摘要|」编码，摘要里再出现 : 或 | 就能跨帧坍缩：单帧 p0|1:p1|2:p2 与三帧 p0/p1/p2 同哈希
  if (frames.some((f) => typeof f.poseDigest !== 'string' || f.poseDigest.length === 0 || /[|:]/.test(f.poseDigest))) return inputFail('every frame needs a non-empty poseDigest without | or :');
  if (typeof expected !== 'string' || !/^[0-9a-f]{8}$/.test(expected)) return inputFail('expected signature must be 8 lowercase hex chars');
  const signature = fnv1aReverseFrameSignature(frames);
  return signature === expected ? pass({ signature }) : fail(C.E_FNV_MISMATCH, 'frame signature mismatch (tampered or out-of-order reuse)', { signature, expected });
}

// ---- 2. 脚部贴地与滑步 ----
// 接触期（contact=true）足底相对接触起点的水平位移（整段连续接触累计）不得超阈、不得离地；任何帧足底穿透地面都红。同帧 foot id 必须唯一，各帧 foot id 集合必须一致。
export function detectFootSlide(input) {
  const { frames, groundY = 0, maxContactSlideM = 0.02, maxLiftM = 0.01, maxPenetrationM = 0.005 } = isObj(input) ? input : {};
  const bad = orderedFramesOf(frames);
  if (bad) return inputFail(bad);
  if (![groundY, maxContactSlideM, maxLiftM, maxPenetrationM].every(isNum) || [maxContactSlideM, maxLiftM, maxPenetrationM].some((t) => t < 0)) {
    return inputFail('groundY and thresholds must be finite numbers (thresholds >= 0)');
  }
  // anchors 记每只脚当前这段「未中断接地接触」的起点。滑步量的是相对起点的总位移而不是逐帧差，
  // 否则每帧挪一点、101 帧挪出 1m 也能过；离地即清掉起点，下一段接触重新起算。
  const anchors = new Map(); const flagged = { slide: [], lift: [], penetration: [] };
  let samples = 0, worstSlideM = 0, worstLiftM = 0, worstPenM = 0, firstIds = null;
  // 第一遍只校验，第二遍才判定：同帧重复 foot ID 必须在任何 contact anchor 被改写之前拒掉。
  // 两个样本共用一个 anchor，后一个样本每帧删掉前一个的起点，能把整段滑步藏起来；重复 ID 每帧都出现时，跨帧集合校验拦不住。
  // id 集合按真集合比对，不靠拼接字符串：含分隔符的 id（'a|b' 与 'a'、'b|c'）会撞出同一个串。
  for (const f of frames) {
    if (!Array.isArray(f.feet)) return inputFail(`frame ${f.index} lacks feet array`);
    for (const foot of f.feet) {
      if (!isObj(foot) || typeof foot.id !== 'string' || !foot.id || !isVec(foot.position) || typeof foot.contact !== 'boolean') {
        return inputFail(`frame ${f.index} has a malformed foot`);
      }
    }
    const ids = new Set(f.feet.map((x) => x.id));
    if (ids.size !== f.feet.length) return inputFail(`frame ${f.index} has duplicate foot ids`);
    firstIds ??= ids;
    if (ids.size !== firstIds.size || [...firstIds].some((id) => !ids.has(id))) return inputFail(`frame ${f.index} foot id set differs from the first frame`);
  }
  for (const f of frames) {
    for (const foot of f.feet) {
      samples++;
      const y = foot.position[1] - groundY;
      worstPenM = Math.max(worstPenM, -y);
      if (-y > maxPenetrationM + 1e-9) flagged.penetration.push(f.index);
      if (!foot.contact) { anchors.delete(foot.id); continue; }
      worstLiftM = Math.max(worstLiftM, y);
      if (y > maxLiftM + 1e-9) flagged.lift.push(f.index);
      const anchor = anchors.get(foot.id);
      if (!anchor) { anchors.set(foot.id, foot.position); continue; }
      const d = Math.hypot(foot.position[0] - anchor[0], foot.position[2] - anchor[2]);
      worstSlideM = Math.max(worstSlideM, d);
      if (d > maxContactSlideM + 1e-9) flagged.slide.push(f.index);
    }
  }
  if (samples === 0) return inputFail('no foot samples');
  const hit = Object.values(flagged).flat().length > 0;
  return { status: hit ? 'FAIL' : 'PASS', ...(hit ? { error_code: C.E_FOOT_SLIDE } : {}),
    max_contact_slide_m: +worstSlideM.toFixed(6), max_lift_m: Math.max(0, +worstLiftM.toFixed(6)), max_penetration_m: +worstPenM.toFixed(6), flagged };
}

// ---- 3. 有向双面夹持与腕角 ----
// 每次夹持给两个接触面：手面法向与物面法向必须对向，两个物面法向必须分居物体两侧，
// 间隙不得为负（穿模）也不得悬空；腕角是实际与生理中立位的偏角，超阈即红。
export function detectGraspAndWrist(input) {
  const { frames, maxNormalMisalignDeg = 15, maxGapM = 0.01, maxPenetrationM = 0.005, maxWristAngleDeg = 60 } = isObj(input) ? input : {};
  const bad = orderedFramesOf(frames);
  if (bad) return inputFail(bad);
  if ([maxNormalMisalignDeg, maxGapM, maxPenetrationM, maxWristAngleDeg].some((t) => !isNum(t) || t < 0) || maxNormalMisalignDeg > 90) {
    return inputFail('thresholds must be finite numbers >= 0 (maxNormalMisalignDeg <= 90)');
  }
  const cosOpp = Math.cos(((180 - maxNormalMisalignDeg) * Math.PI) / 180); // 对向夹角下限的余弦
  const flagged = { misalign: [], penetration: [], floating: [], wrist: [] };
  let samples = 0, worstMisalignDeg = 0, worstWristDeg = 0;
  for (const f of frames) {
    if (!Array.isArray(f.grasps)) return inputFail(`frame ${f.index} lacks grasps array`);
    const ids = new Set();
    for (const g of f.grasps) {
      const faces = g?.faces;
      if (!isObj(g) || !Array.isArray(faces) || faces.length !== 2 || !isNum(g.wristAngleDeg) || g.wristAngleDeg < 0) {
        return inputFail(`frame ${f.index} has a malformed grasp (needs exactly 2 faces and wristAngleDeg >= 0)`);
      }
      // 夹持样本可以带 id（如左手）；带了就必须是同帧唯一的非空字符串，同帧两只手共用一个 id 属于坏证据
      if (g.id !== undefined && (typeof g.id !== 'string' || !g.id || ids.has(g.id))) return inputFail(`frame ${f.index} has a malformed or duplicate grasp id`);
      if (g.id !== undefined) ids.add(g.id);
      samples++;
      worstWristDeg = Math.max(worstWristDeg, g.wristAngleDeg);
      if (g.wristAngleDeg > maxWristAngleDeg + 1e-9) flagged.wrist.push(f.index);
      const normals = [];
      for (const face of faces) {
        if (!isObj(face) || !isVec(face.handNormal) || !isVec(face.objectNormal) || !isNum(face.gapM)) return inputFail(`frame ${f.index} has a malformed grasp face`);
        const h = unit(face.handNormal), o = unit(face.objectNormal);
        if (!h || !o) return inputFail(`frame ${f.index} grasp face normal must be non-zero`);
        normals.push(o);
        const misalign = (Math.acos(Math.max(-1, Math.min(1, -dot(h, o)))) * 180) / Math.PI; // 0 = 完全对向
        worstMisalignDeg = Math.max(worstMisalignDeg, misalign);
        if (misalign > maxNormalMisalignDeg + 1e-9) flagged.misalign.push(f.index);
        if (face.gapM < -maxPenetrationM - 1e-9) flagged.penetration.push(f.index);
        if (face.gapM > maxGapM + 1e-9) flagged.floating.push(f.index);
      }
      if (dot(normals[0], normals[1]) > cosOpp + 1e-9) flagged.misalign.push(f.index); // 两面同侧：不是双面夹持
    }
  }
  if (samples === 0) return inputFail('no grasp samples');
  const hit = Object.values(flagged).flat().length > 0;
  return { status: hit ? 'FAIL' : 'PASS', ...(hit ? { error_code: flagged.wrist.length ? C.E_WRIST_ANGLE : C.E_GRASP_MISALIGN } : {}),
    worst_normal_misalign_deg: +worstMisalignDeg.toFixed(4), worst_wrist_angle_deg: +worstWristDeg.toFixed(4), flagged };
}

// ---- 4. 双瞳遮挡 ----
// 眨眼帧跳过判红但必须占少数（全标眨眼等于没有证据）；非眨眼帧双眼同时被遮挡（含视线被挡）即红。
export function detectEyeOcclusion(input) {
  const { frames, maxOccludedRatio = 0.35, maxBlinkRatio = 0.2 } = isObj(input) ? input : {};
  const bad = orderedFramesOf(frames);
  if (bad) return inputFail(bad);
  if (!isNum(maxOccludedRatio) || !isNum(maxBlinkRatio) || maxOccludedRatio < 0 || maxOccludedRatio > 1 || maxBlinkRatio < 0 || maxBlinkRatio >= 1) {
    return inputFail('maxOccludedRatio must be in [0, 1] and maxBlinkRatio in [0, 1)');
  }
  const flagged = []; let blink = 0, worstRatio = 0, worstFrame = null;
  for (const f of frames) {
    const eyes = f.eyes;
    if (!Array.isArray(eyes) || eyes.length !== 2 || (f.blink !== undefined && typeof f.blink !== 'boolean')) return inputFail(`frame ${f.index} needs exactly 2 eyes and an optional boolean blink`);
    for (const e of eyes) {
      if (!isObj(e) || typeof e.id !== 'string' || !e.id || !isNum(e.occludedRatio) || e.occludedRatio < 0 || e.occludedRatio > 1 || (e.gazeBlocked !== undefined && typeof e.gazeBlocked !== 'boolean')) {
        return inputFail(`frame ${f.index} has a malformed eye`);
      }
    }
    if (eyes[0].id === eyes[1].id) return inputFail(`frame ${f.index} has duplicate eye ids`);
    if (f.blink === true) { blink++; continue; }
    const blocked = eyes.map((e) => e.occludedRatio > maxOccludedRatio || e.gazeBlocked === true);
    const worst = Math.max(eyes[0].occludedRatio, eyes[1].occludedRatio);
    if (worst > worstRatio) { worstRatio = worst; worstFrame = f.index; }
    if (blocked.every(Boolean)) flagged.push(f.index);
  }
  if (blink / frames.length > maxBlinkRatio) return inputFail('too many blink frames: no non-blink eye evidence');
  const hit = flagged.length > 0;
  return { status: hit ? 'FAIL' : 'PASS', ...(hit ? { error_code: C.E_EYE_OCCLUSION } : {}), blink_frames: blink, worst_occluded_ratio: worstRatio, worst_frame: worstFrame, flagged_frame_indexes: flagged };
}

// ---- 5. 局部材质游泳 ----
// 刚体/蒙皮表面上的局部参考点，UV 相对首帧参考值不得漂移（U 按 1 周期回绕）。
// 参考点集合在首帧冻结且首帧必须非空：之后各帧出现未知 ID 或缺 ID 都是坏证据，绝不把新点并进基线。
export function detectTextureSwim(input) {
  const { frames, maxUvDrift = 0.01 } = isObj(input) ? input : {};
  const bad = orderedFramesOf(frames);
  if (bad) return inputFail(bad);
  if (frames.length < 2 || !isNum(maxUvDrift) || maxUvDrift < 0) return inputFail('need >= 2 frames and a finite maxUvDrift >= 0');
  const wrap = (d) => Math.abs(d - Math.round(d));
  const flagged = []; let ref = null, worst = 0, worstPoint = null;
  for (const [i, f] of frames.entries()) {
    if (!Array.isArray(f.points)) return inputFail(`frame ${f.index} lacks points array`);
    const seen = new Map();
    for (const p of f.points) {
      if (!isObj(p) || typeof p.id !== 'string' || !p.id || !['rigid', 'skinned'].includes(p.space) || !Array.isArray(p.uv) || p.uv.length !== 2 || !p.uv.every(isNum) || seen.has(p.id)) {
        return inputFail(`frame ${f.index} has a malformed texture reference point`);
      }
      seen.set(p.id, p.uv);
    }
    if (i === 0) {
      if (seen.size === 0) return inputFail('no texture reference points in the first frame');
      ref = seen; continue;
    }
    if (seen.size !== ref.size || [...ref.keys()].some((id) => !seen.has(id))) return inputFail(`frame ${f.index} texture reference point set differs from the first frame`);
    for (const [id, uv] of seen) {
      const first = ref.get(id);
      const d = Math.hypot(wrap(uv[0] - first[0]), uv[1] - first[1]);
      if (d > worst) { worst = d; worstPoint = id; }
      if (d > maxUvDrift + 1e-9) flagged.push(f.index);
    }
  }
  const hit = flagged.length > 0;
  return { status: hit ? 'FAIL' : 'PASS', ...(hit ? { error_code: C.E_TEXTURE_SWIM } : {}), max_uv_drift: +worst.toFixed(6), worst_point: worstPoint, flagged_frame_indexes: flagged };
}

// ---- 6. 排练门禁总入口 ----
// 七项分检全 PASS 才 close；任何一项缺证据（输入缺失/NaN/0 样本）或超阈都保持 open（拒绝放行）。
// 骨长漂移与空洞敏感轨迹回归只经 motion-av-gate.mjs 的既有实现，这里不做第二份。
// 轨迹证据必须完整才采信 compareTracks 的 PASS：before/after 要逐帧覆盖 target 的全部帧号（首尾截断等于那几帧
// 没有证据），中间缺帧沿用 compareTracks 给出的空洞清单。这里只查「帧号齐不齐」，不做任何数值比对。
const trackFrames = (t) => new Set((Array.isArray(t) ? t.map((p) => p?.frame) : (isObj(t) ? Object.keys(t) : [])).map(String));
const trackGuard = ({ target, before, after }, r) => {
  if (r.status !== 'PASS') return r;
  const need = [...trackFrames(target)];
  const missing = (t) => { const have = trackFrames(t); return need.filter((f) => !have.has(f)); };
  const before_missing_frames = missing(before); const after_missing_frames = missing(after);
  if (!before_missing_frames.length && !after_missing_frames.length && !r.unlisted_between?.length) return r;
  return { ...r, status: 'FAIL', error_code: C.E_TRACK_REGRESSION, before_missing_frames, after_missing_frames,
    message: `track evidence incomplete: before missing [${before_missing_frames}] / after missing [${after_missing_frames}] / holes [${r.unlisted_between ?? []}]` };
};
export const REHEARSAL_GATE_CHECKS = Object.freeze(['bone_drift', 'track_regression', 'signature', 'foot_slide', 'grasp_wrist', 'eye_occlusion', 'texture_swim']);
export function runRehearsalGate(input) {
  // 可选列表只接受「未提供」或数组：数字会让 new Set / .filter 直接抛，字符串会被拆成字符集，都拦在总门这一层。
  // null 节不在这里归一（分检自己把非对象入参当坏证据）；阈值类的 null 照旧 E_INVALID_INPUT（NaN 序列化成 JSON 也是 null）。
  const listOk = (v, name) => (v == null || Array.isArray(v) ? null : inputFail(`${name} must be an array when provided`));
  const exempt = listOk(input?.allowedSquashStretchBones, 'allowedSquashStretchBones'); const decisive = listOk(input?.decisiveFrames, 'decisiveFrames');
  const checks = {
    bone_drift: exempt ?? detectRigidBoneDrift({ restLengths: input?.restLengths, frames: input?.boneFrames, maxDriftPct: input?.maxDriftPct, allowedSquashStretchBones: input?.allowedSquashStretchBones }),
    track_regression: decisive ?? trackGuard({ target: input?.targetTrack, before: input?.beforeTrack, after: input?.afterTrack }, compareTracks({ target: input?.targetTrack, before: input?.beforeTrack, after: input?.afterTrack, decisiveFrames: input?.decisiveFrames ?? undefined })),
    signature: verifyFrameSignature({ frames: input?.signatureFrames, expected: input?.expectedSignature }),
    foot_slide: detectFootSlide(input?.footSlide),
    grasp_wrist: detectGraspAndWrist(input?.grasp),
    eye_occlusion: detectEyeOcclusion(input?.eyes),
    texture_swim: detectTextureSwim(input?.texture),
  };
  const failed_checks = Object.entries(checks).filter(([, r]) => r.status !== 'PASS')
    .map(([name, r]) => ({ check: name, error_code: r.error_code ?? (name === 'track_regression' ? C.E_TRACK_REGRESSION : 'E_THRESHOLD_EXCEEDED'), message: r.message ?? 'regression or threshold exceeded' }));
  const status = failed_checks.length ? 'FAIL' : 'PASS';
  return { schema_version: REHEARSAL_GATE_SCHEMA_VERSION, status, gate_state: status === 'PASS' ? 'closed' : 'open', failed_checks, checks };
}
// ---- 独立 CLI：exit 0 仅当 gate_state === closed ----
export function runRehearsalGateCli(argv) {
  const [p, ...extra] = argv;
  try {
    if (extra.length) throw new Error(`unexpected extra argument: ${extra[0]}`);
    const r = runRehearsalGate(JSON.parse(readFileSync(p && p !== '-' ? p : 0, 'utf8')));
    console.log(JSON.stringify(r, null, 2));
    return r.gate_state === 'closed' ? 0 : 1;
  } catch (e) {
    console.error(JSON.stringify(fail(C.E_INVALID_INPUT, String(e.message ?? e))));
    return 1;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exit(runRehearsalGateCli(process.argv.slice(2)));

