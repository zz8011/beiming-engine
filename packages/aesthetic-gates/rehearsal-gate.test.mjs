// rehearsal-gate 单测：复用铁律 + 5 类物理负样本必红 + 7 类损坏输入 Fail-Closed + CLI 非零退出。
// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as gate from './rehearsal-gate.mjs';
import * as index from './index.mjs';
import { compareTracks, detectRigidBoneDrift } from './motion-av-gate.mjs';

const {
  REHEARSAL_GATE_EXIT_CODES: E, REHEARSAL_GATE_CHECKS, REHEARSAL_GATE_SCHEMA_VERSION,
  fnv1aReverseFrameSignature, verifyFrameSignature, detectFootSlide, detectGraspAndWrist, detectEyeOcclusion, detectTextureSwim, runRehearsalGate,
} = gate;
const ROOT = fileURLToPath(new URL('.', import.meta.url));
const cli = (input, args = ['-']) => spawnSync(process.execPath, [join(ROOT, 'rehearsal-gate.mjs'), ...args], { input, encoding: 'utf8' });
const fr = (n, f) => Array.from({ length: n }, (_, i) => ({ index: i, ...f(i) }));
const clone = (x) => JSON.parse(JSON.stringify(x));
const SIG = fr(3, (i) => ({ poseDigest: `p${i}` }));
const face = (o = {}) => ({ handNormal: [1, 0, 0], objectNormal: [-1, 0, 0], gapM: 0.002, ...o });
const GRASP = { wristAngleDeg: 20, faces: [face(), face({ handNormal: [-1, 0, 0], objectNormal: [1, 0, 0] })] };
const FEET = [{ id: 'L', position: [0, 0, 0], contact: true }, { id: 'R', position: [0.2, 0.05, 0], contact: false }];
const EYES = [{ id: 'L', occludedRatio: 0.1 }, { id: 'R', occludedRatio: 0.2 }];
const POINTS = [{ id: 'v1', space: 'skinned', uv: [0.1, 0.2] }, { id: 'v2', space: 'rigid', uv: [0.5, 0.5] }];
const clean = (over = {}) => ({
  restLengths: { upper: 10 }, boneFrames: fr(3, () => ({ bones: { upper: 10 } })),
  targetTrack: { 0: 0, 1: 1, 2: 2 }, beforeTrack: { 0: 1, 1: 2, 2: 3 }, afterTrack: { 0: 0, 1: 1, 2: 2 },
  signatureFrames: SIG, expectedSignature: fnv1aReverseFrameSignature(SIG),
  footSlide: { frames: fr(3, () => ({ feet: clone(FEET) })) },
  grasp: { frames: fr(3, () => ({ grasps: [clone(GRASP)] })) },
  eyes: { frames: fr(3, () => ({ eyes: clone(EYES) })) },
  texture: { frames: fr(3, () => ({ points: clone(POINTS) })) },
  ...over,
});

let pos = 0, neg = 0;
const catOK = new Set();
const negCase = (cat, fn) => { neg++; catOK.add(cat); return fn; };
// 门禁级必红断言：总门 open、指定分检带指定错误码
const mustOpen = (input, check, code) => {
  const r = runRehearsalGate(input);
  assert.equal(r.status, 'FAIL'); assert.equal(r.gate_state, 'open');
  assert.equal(r.checks[check].status, 'FAIL');
  if (r.checks[check].error_code !== undefined) assert.equal(r.checks[check].error_code, code); // 被复用的检测器超阈时不带 error_code，由总门补
  assert.ok(r.failed_checks.some((f) => f.check === check && f.error_code === code));
  return r;
};

// ---------- 正例 ----------
test('排练门禁：贴地、夹持、双瞳、材质、签名、骨长、轨迹全绿才 close', () => {
  const r = runRehearsalGate(clean());
  assert.equal(r.schema_version, REHEARSAL_GATE_SCHEMA_VERSION);
  assert.equal(r.status, 'PASS'); assert.equal(r.gate_state, 'closed'); assert.deepEqual(r.failed_checks, []);
  assert.deepEqual(Object.keys(r.checks), [...REHEARSAL_GATE_CHECKS]);
  for (const c of Object.values(r.checks)) assert.equal(c.status, 'PASS');
  for (const k of ['fnv1aReverseFrameSignature', 'verifyFrameSignature', 'detectFootSlide', 'detectGraspAndWrist', 'detectEyeOcclusion', 'detectTextureSwim', 'runRehearsalGate', 'REHEARSAL_GATE_EXIT_CODES', 'REHEARSAL_GATE_CHECKS']) {
    assert.equal(index[k], gate[k], `index.mjs 必须导出 ${k}`);
  }
  pos += 9;
});
test('阈值内微动不误报：接触期累计滑步 0.01m / 抬脚 0.005m / 压地 0.003m / U 回绕 / 单眼遮挡 / 眨眼帧', () => {
  const micro = clean({
    footSlide: { frames: fr(3, (i) => ({ feet: [{ id: 'L', position: [i * 0.005, i * 0.005 - 0.003, 0], contact: true }] })) },
    eyes: { frames: fr(5, (i) => ({ blink: i === 4, eyes: i === 4 ? EYES.map((e) => ({ ...e, occludedRatio: 1 })) : [{ id: 'L', occludedRatio: 0.95 }, { id: 'R', occludedRatio: 0 }] })) },
    texture: { frames: fr(3, (i) => ({ points: [{ id: 'v1', space: 'rigid', uv: [i === 2 ? 1.1 : 0.1, 0.2] }] })) },
  });
  const r = runRehearsalGate(micro);
  assert.equal(r.gate_state, 'closed'); assert.equal(r.checks.eye_occlusion.blink_frames, 1); assert.equal(r.checks.texture_swim.max_uv_drift, 0);
  pos++;
});

// ---------- ① 复用铁律：骨长漂移与轨迹比对只有 motion-av-gate.mjs 一份实现 ----------
test('① 复用断言：直接 import detectRigidBoneDrift/compareTracks，源码无第二份骨长/轨迹比对', negCase('Cat4', () => {
  const src = readFileSync(join(ROOT, 'rehearsal-gate.mjs'), 'utf8');
  assert.match(src, /^import \{ detectRigidBoneDrift, compareTracks \} from '\.\/motion-av-gate\.mjs';$/m);
  assert.doesNotMatch(src, /^export function (detectRigidBoneDrift|compareTracks|toTrackMap|toPairs)\b/m);
  assert.doesNotMatch(src, /max_bone_drift_pct|median_abs|toTrackMap|unlisted_between:/); // 没有私抄的骨长/轨迹比对产物
  const input = clean();
  const r = runRehearsalGate(input);
  assert.deepEqual(r.checks.bone_drift, detectRigidBoneDrift({ restLengths: input.restLengths, frames: input.boneFrames }));
  assert.deepEqual(r.checks.track_regression, compareTracks({ target: input.targetTrack, before: input.beforeTrack, after: input.afterTrack }));
  // 总门对 1% 骨长漂移与空洞敏感回归同样敏感（来自被复用的实现，而不是本地复刻）
  assert.equal(runRehearsalGate(clean({ boneFrames: fr(3, () => ({ bones: { upper: 10.05 } })) })).checks.bone_drift.max_bone_drift_pct, 0.5); // 0.5% < 1% 不红
  const drift = mustOpen(clean({ boneFrames: fr(3, () => ({ bones: { upper: 10.11 } })) }), 'bone_drift', 'E_THRESHOLD_EXCEEDED');
  assert.equal(drift.checks.bone_drift.max_bone_drift_pct, 1.1);
  const regressed = mustOpen(clean({ afterTrack: { 0: 0, 1: 1, 2: 9 }, decisiveFrames: [2] }), 'track_regression', E.E_TRACK_REGRESSION);
  assert.equal(regressed.checks.track_regression.track_regression_detected, true);
  const holey = mustOpen(clean({ afterTrack: { 0: 0, 1: 1, 5: 2 } }), 'track_regression', E.E_TRACK_REGRESSION);
  assert.deepEqual(holey.checks.track_regression.unlisted_between, [2, 3, 4]); // 空洞：帧 2..4 缺样本
  pos += 4;
}));

// ---------- ② 脚部贴地与滑步 ----------
test('② 滑步 / 接触期离地 / 穿透必红', negCase('Cat5', () => {
  const L = (p, contact = true) => [{ id: 'L', position: p, contact }, { id: 'R', position: [0.2, 0.05, 0], contact: false }];
  const slide = mustOpen(clean({ footSlide: { frames: fr(3, (i) => ({ feet: L([i * 0.05, 0, 0]) })) } }), 'foot_slide', E.E_FOOT_SLIDE);
  assert.deepEqual(slide.checks.foot_slide.flagged.slide, [1, 2]); assert.ok(slide.checks.foot_slide.max_contact_slide_m > 0.049);
  const lift = mustOpen(clean({ footSlide: { frames: fr(3, (i) => ({ feet: L([0, i === 2 ? 0.03 : 0, 0]) })) } }), 'foot_slide', E.E_FOOT_SLIDE);
  assert.deepEqual(lift.checks.foot_slide.flagged.lift, [2]);
  const pen = mustOpen(clean({ footSlide: { frames: fr(3, (i) => ({ feet: L([0, i === 1 ? -0.02 : 0, 0], i !== 1) })) } }), 'foot_slide', E.E_FOOT_SLIDE);
  assert.deepEqual(pen.checks.foot_slide.flagged.penetration, [1]); // 摆动期穿地同样红
  assert.equal(detectFootSlide({ frames: fr(3, (i) => ({ feet: L([0, 0.03, 0], false) })) }).status, 'PASS'); // 非接触期抬脚合法
}));

// ---------- ③ 有向双面夹持与腕角 ----------
test('③ 法向反向 / 两面同侧 / 穿模 / 悬空 / 腕角越界必红', negCase('Cat5', () => {
  const withGrasp = (g) => ({ frames: fr(2, () => ({ grasps: [g] })) });
  const reversed = mustOpen(clean({ grasp: withGrasp({ ...GRASP, faces: [face({ objectNormal: [1, 0, 0] }), GRASP.faces[1]] }) }), 'grasp_wrist', E.E_GRASP_MISALIGN);
  assert.ok(reversed.checks.grasp_wrist.worst_normal_misalign_deg > 179);
  // 两面仍分居物体两侧，但每只手的手面法向与物面同向（手从内侧贴上来）：只由「对向」规则抓住
  mustOpen(clean({ grasp: withGrasp({ ...GRASP, faces: [face({ handNormal: [-1, 0, 0] }), face({ handNormal: [1, 0, 0], objectNormal: [1, 0, 0] })] }) }), 'grasp_wrist', E.E_GRASP_MISALIGN);
  mustOpen(clean({ grasp: withGrasp({ ...GRASP, faces: [face({ handNormal: [0, 1, 0] }), GRASP.faces[1]] }) }), 'grasp_wrist', E.E_GRASP_MISALIGN); // 垂直相扣 = 90° 错位
  mustOpen(clean({ grasp: withGrasp({ ...GRASP, faces: [face(), face()] }) }), 'grasp_wrist', E.E_GRASP_MISALIGN); // 两面同侧：不是双面夹持
  mustOpen(clean({ grasp: withGrasp({ ...GRASP, faces: [face({ gapM: -0.02 }), GRASP.faces[1]] }) }), 'grasp_wrist', E.E_GRASP_MISALIGN); // 穿模
  mustOpen(clean({ grasp: withGrasp({ ...GRASP, faces: [face({ gapM: 0.05 }), GRASP.faces[1]] }) }), 'grasp_wrist', E.E_GRASP_MISALIGN); // 悬空
  const wrist = mustOpen(clean({ grasp: withGrasp({ ...GRASP, wristAngleDeg: 95 }) }), 'grasp_wrist', E.E_WRIST_ANGLE);
  assert.deepEqual(wrist.checks.grasp_wrist.flagged.wrist, [0, 1]);
  assert.equal(detectGraspAndWrist({ frames: withGrasp({ ...GRASP, wristAngleDeg: 60 }).frames }).status, 'PASS'); // 恰在阈值为合法
}));

// ---------- ④ 双瞳遮挡 ----------
test('④ 非眨眼关键帧双眼同时遮挡 / 视线被挡必红', negCase('Cat5', () => {
  const both = mustOpen(clean({ eyes: { frames: fr(3, (i) => ({ eyes: i === 1 ? EYES.map((e) => ({ ...e, occludedRatio: 0.6 })) : EYES })) } }), 'eye_occlusion', E.E_EYE_OCCLUSION);
  assert.deepEqual(both.checks.eye_occlusion.flagged_frame_indexes, [1]); assert.equal(both.checks.eye_occlusion.worst_frame, 1);
  mustOpen(clean({ eyes: { frames: fr(2, (i) => ({ eyes: i ? EYES.map((e) => ({ ...e, gazeBlocked: true })) : EYES })) } }), 'eye_occlusion', E.E_EYE_OCCLUSION);
  assert.equal(detectEyeOcclusion({ frames: fr(5, (i) => ({ eyes: i === 4 ? EYES.map((e) => ({ ...e, occludedRatio: 0.6 })) : EYES, blink: i === 4 })) }).status, 'PASS'); // 眨眼帧豁免
}));

// ---------- ⑤ 局部材质游泳 ----------
test('⑤ 刚体/蒙皮参考点 UV 漂移必红', negCase('Cat5', () => {
  const swim = mustOpen(clean({ texture: { frames: fr(3, (i) => ({ points: [{ id: 'v1', space: 'skinned', uv: [0.1 + (i === 2 ? 0.05 : 0), 0.2] }, POINTS[1]] })) } }), 'texture_swim', E.E_TEXTURE_SWIM);
  assert.deepEqual(swim.checks.texture_swim.flagged_frame_indexes, [2]); assert.equal(swim.checks.texture_swim.worst_point, 'v1');
  const vDrift = detectTextureSwim({ frames: fr(2, (i) => ({ points: [{ id: 'v1', space: 'rigid', uv: [0.5, i * 0.02] }] })) });
  assert.equal(vDrift.status, 'FAIL'); assert.equal(vDrift.error_code, E.E_TEXTURE_SWIM); // V 方向不回绕
}));

// ---------- ⑥ FNV-1a 逆序哈希：篡改 / 乱序复用 / 丢帧必红 ----------
test('⑥ FNV-1a 逆序签名不匹配必红，且确为标准 FNV-1a 的逆序喂入', negCase('Cat4', () => {
  const refFnv = (s) => { let h = 0x811c9dc5; for (const c of s) { h = Math.imul(h ^ c.charCodeAt(0), 0x01000193) >>> 0; } return h.toString(16).padStart(8, '0'); };
  assert.equal(fnv1aReverseFrameSignature(SIG), refFnv('2p:2|1p:1|0p:0|').split('').reverse().join(''));
  const expect = fnv1aReverseFrameSignature(SIG);
  assert.equal(verifyFrameSignature({ frames: SIG, expected: expect }).signature, expect);
  const mismatch = (frames) => { const r = verifyFrameSignature({ frames, expected: expect }); assert.equal(r.status, 'FAIL'); assert.equal(r.error_code, E.E_FNV_MISMATCH); return r; };
  mismatch([...SIG].reverse());                       // 乱序复用
  mismatch(SIG.map((f, i) => (i === 1 ? { ...f, poseDigest: 'tampered' } : f))); // 静默篡改几何
  mismatch(SIG.slice(0, 2)); mismatch([...SIG, { index: 3, poseDigest: 'p3' }]); // 丢帧 / 多帧
  mismatch(SIG.map((f) => ({ ...f, index: f.index + 1 }))); // 几何不变但帧号平移
  mustOpen(clean({ expectedSignature: '00000000' }), 'signature', E.E_FNV_MISMATCH);
}));

// ---------- ⑧ 7 类负样本：任何分检拿到坏输入都 E_INVALID_INPUT，门保持 open ----------
const INPUT_CASES = [
  // Cat1 缺字段
  ['Cat1', () => detectFootSlide({ frames: fr(2, () => ({})) })],
  ['Cat1', () => detectFootSlide({ frames: fr(2, () => ({ feet: [{ id: 'L', position: [0, 0, 0] }] })) })],
  ['Cat1', () => detectGraspAndWrist({ frames: fr(2, () => ({ grasps: [{ faces: GRASP.faces }] })) })],
  ['Cat1', () => detectEyeOcclusion({ frames: fr(2, () => ({ eyes: [{ id: 'L' }, { id: 'R' }] })) })],
  ['Cat1', () => verifyFrameSignature({ frames: [{ index: 0 }, { index: 1 }], expected: '00000000' })],
  ['Cat1', () => detectTextureSwim({ frames: [{ points: POINTS }, { points: POINTS }] })], // 缺帧号
  ['Cat1', () => { const r = runRehearsalGate({}); return { status: r.status, error_code: r.failed_checks.every((f) => f.error_code === E.E_INVALID_INPUT) ? E.E_INVALID_INPUT : 'MIXED', message: r.failed_checks.map((f) => f.check).join(',') }; }],
  ['Cat1', () => { const r = runRehearsalGate({ ...clean(), grasp: undefined }); return { ...r.checks.grasp_wrist, failed: r.failed_checks.map((f) => f.check).join(',') }; }],
  // Cat2 空帧 / 0 样本
  ['Cat2', () => detectFootSlide({ frames: [] })],
  ['Cat2', () => detectFootSlide({ frames: fr(2, () => ({ feet: [] })) })],
  ['Cat2', () => detectGraspAndWrist({ frames: [{ index: 0, grasps: [] }] })],
  ['Cat2', () => detectTextureSwim({ frames: [{ index: 0, points: POINTS }] })],
  ['Cat2', () => detectTextureSwim({ frames: fr(3, () => ({ points: [] })) })], // 全程 0 个参考点
  ['Cat2', () => detectEyeOcclusion({ frames: fr(3, () => ({ blink: true, eyes: EYES })) })], // 全标眨眼 = 0 证据
  // Cat3 NaN / Infinity / 损坏数值
  ['Cat3', () => detectFootSlide({ frames: fr(2, () => ({ feet: [{ id: 'L', position: [NaN, 0, 0], contact: true }] })) })],
  ['Cat3', () => detectFootSlide({ frames: fr(2, () => ({ feet: [{ id: 'L', position: [0, 0, 0], contact: true }] })), maxContactSlideM: NaN })],
  ['Cat3', () => detectGraspAndWrist({ frames: fr(2, () => ({ grasps: [{ ...GRASP, faces: [face({ gapM: Infinity }), GRASP.faces[1]] }] })) })],
  ['Cat3', () => detectEyeOcclusion({ frames: fr(2, () => ({ eyes: [{ id: 'L', occludedRatio: NaN }, EYES[1]] })) })],
  ['Cat3', () => detectTextureSwim({ frames: fr(2, () => ({ points: [{ id: 'v1', space: 'rigid', uv: [0, NaN] }] })) })],
  // Cat5 物理越界 / 非法取值
  ['Cat5', () => detectEyeOcclusion({ frames: fr(2, () => ({ eyes: [{ id: 'L', occludedRatio: 1.5 }, EYES[1]] })) })],
  ['Cat5', () => detectGraspAndWrist({ frames: fr(2, () => ({ grasps: [{ ...GRASP, wristAngleDeg: -5 }] })) })],
  ['Cat5', () => detectGraspAndWrist({ frames: fr(2, () => ({ grasps: [{ ...GRASP, faces: [face(), GRASP.faces[1], face()] }] })) })], // 不是恰好两面
  ['Cat5', () => detectGraspAndWrist({ frames: fr(2, () => ({ grasps: [{ ...GRASP, faces: [face({ handNormal: [0, 0, 0] }), GRASP.faces[1]] }] })) })],
  ['Cat5', () => detectTextureSwim({ frames: fr(2, () => ({ points: [{ id: 'v1', space: 'cloth', uv: [0, 0] }] })) })],
  // Cat6 错类型 / 采样集合漂移
  ['Cat6', () => detectFootSlide({ frames: null })],
  ['Cat6', () => detectFootSlide({ frames: [null, { index: 1, feet: FEET }] })],
  ['Cat6', () => detectFootSlide({ frames: [{ index: 0, feet: FEET }, { index: 1, feet: [{ id: 'L', position: [0, 0, 0], contact: 'yes' }] }] })],
  ['Cat6', () => detectFootSlide({ frames: [fr(1, () => ({ feet: FEET }))[0], ...fr(1, () => ({ feet: [FEET[0]] })).map((f) => ({ ...f, index: 1 }))] })],
  ['Cat6', () => detectEyeOcclusion({ frames: fr(2, () => ({ blink: 'true', eyes: EYES })) })],
  ['Cat6', () => detectEyeOcclusion({ frames: fr(2, () => ({ eyes: [EYES[0], EYES[0]] })) })],
  ['Cat6', () => detectEyeOcclusion({ frames: fr(2, () => ({ eyes: [EYES[0]] })) })],
  ['Cat6', () => detectTextureSwim({ frames: [{ index: 0, points: POINTS }, { index: 1, points: [POINTS[0]] }] })],
  ['Cat6', () => detectTextureSwim({ frames: [{ index: 0, points: POINTS }, { index: 1, points: [POINTS[0], { id: 'v9', space: 'rigid', uv: [0, 0] }] }] })],
  ['Cat6', () => detectFootSlide({ frames: fr(3, (i) => ({ feet: [{ id: 'L', position: [i * 0.5, 0, 0], contact: true }, { id: 'L', position: [0, 0.1, 0], contact: false }] })) })], // 同帧重复 foot ID（Codex #5077670171）
  ['Cat6', () => detectGraspAndWrist({ frames: [{ index: 0, grasps: [{ ...GRASP, id: 'h1' }, { ...GRASP, id: 'h1' }] }] })], // 同帧两只手共用一个 id
  // Cat7 阈值非法
  ['Cat7', () => detectFootSlide({ frames: fr(2, () => ({ feet: FEET })), maxContactSlideM: -1 })],
  ['Cat7', () => detectGraspAndWrist({ frames: fr(2, () => ({ grasps: [GRASP] })), maxNormalMisalignDeg: 120 })],
  ['Cat7', () => detectEyeOcclusion({ frames: fr(2, () => ({ eyes: EYES })), maxBlinkRatio: 1 })],
  ['Cat7', () => detectTextureSwim({ frames: fr(2, () => ({ points: POINTS })), maxUvDrift: '0.1' })],
  ['Cat7', () => verifyFrameSignature({ frames: SIG, expected: 'NoHex!!' })],
];
for (const cat of ['Cat1', 'Cat2', 'Cat3', 'Cat5', 'Cat6', 'Cat7']) {
  test(`⑧ ${cat}：${INPUT_CASES.filter(([c]) => c === cat).length} 条坏输入全部 E_INVALID_INPUT`, negCase(cat, () => {
    for (const run of INPUT_CASES.filter(([k]) => k === cat).map(([, fn]) => fn)) {
      const r = run();
      assert.equal(r.status, 'FAIL', `${cat}: ${JSON.stringify(r).slice(0, 120)}`);
      assert.equal(r.error_code, E.E_INVALID_INPUT);
      assert.ok(typeof r.message === 'string' && r.message.length > 0);
      if (r.failed !== undefined) assert.equal(r.failed, 'grasp_wrist');
    }
  }));
}

// ---------- 总门 Fail-Closed：任一分检缺证据/超阈，门保持 open ----------
test('⑦ 总门：七项分检逐一注入空证据或越界，门都必须 open 且点名分检', negCase('Cat2', () => {
  const SECTION = { footSlide: ['foot_slide', E.E_INVALID_INPUT], grasp: ['grasp_wrist', E.E_INVALID_INPUT], eyes: ['eye_occlusion', E.E_INVALID_INPUT],
    texture: ['texture_swim', E.E_INVALID_INPUT], signatureFrames: ['signature', E.E_INVALID_INPUT], boneFrames: ['bone_drift', E.E_INVALID_INPUT], afterTrack: ['track_regression', E.E_INVALID_INPUT] };
  for (const [key, [check, code]] of Object.entries(SECTION)) {
    const empty = key === 'signatureFrames' ? [] : key === 'boneFrames' ? [] : key === 'afterTrack' ? {} : { frames: [] };
    const r = mustOpen(clean({ [key]: empty }), check, code);
    assert.equal(r.failed_checks.length, 1, `${key} 为空时只应红 ${check}`);
    assert.equal(r.checks[check].message.length > 0, true);
  }
  const drifted = fr(3, () => ({ bones: { upper: 10.15 } })); // 1.5% 漂移：默认 1% 阈值必红，调用方显式放宽到 2% 才放行
  assert.equal(runRehearsalGate(clean({ boneFrames: drifted })).gate_state, 'open');
  assert.equal(runRehearsalGate(clean({ boneFrames: drifted, maxDriftPct: 2 })).gate_state, 'closed');
  pos++;
}));

// ---------- CLI：exit 0 仅当 gate_state === closed（负向必非零） ----------
test('CLI：全绿 exit 0；滑步 / 空输入 / 损坏 JSON / 多余参数 / 缺文件都 exit 1', negCase('Cat7', () => {
  const okRun = cli(JSON.stringify(clean()));
  assert.equal(okRun.status, 0); assert.equal(JSON.parse(okRun.stdout).gate_state, 'closed');
  const slide = clean({ footSlide: { frames: fr(3, (i) => ({ feet: [{ id: 'L', position: [i * 0.05, 0, 0], contact: true }] })) } });
  const bad = cli(JSON.stringify(slide));
  assert.equal(bad.status, 1); assert.deepEqual(JSON.parse(bad.stdout).failed_checks.map((f) => f.error_code), [E.E_FOOT_SLIDE]);
  assert.equal(cli('{}').status, 1); assert.equal(JSON.parse(cli('{}').stdout).gate_state, 'open');
  const corrupt = cli('{not json');
  assert.equal(corrupt.status, 1); assert.equal(JSON.parse(corrupt.stderr).error_code, E.E_INVALID_INPUT);
  const extra = cli(JSON.stringify(clean()), ['-', '--extra']);
  assert.equal(extra.status, 1); assert.equal(JSON.parse(extra.stderr).error_code, E.E_INVALID_INPUT);
  assert.equal(cli('', [join(ROOT, 'no-such-rehearsal-input.json')]).status, 1);
}));

// ---------- Codex R1（#5077447197）：纹理参考点集合在首帧冻结 ----------
test('R1 参考点集合首帧冻结：首帧为空后补点 / 后续帧新增未知 ID 必红', negCase('Cat6', () => {
  const pt = (id, u = 0.1) => ({ id, space: 'rigid', uv: [u, 0.2] });
  for (const frames of [
    [{ index: 0, points: [] }, { index: 1, points: [pt('v1')] }], // 首帧为空、后补点：根本没有首帧基线
    [{ index: 0, points: [pt('v1')] }, { index: 1, points: [pt('v1'), pt('v9')] }], // 后续帧新增未知 ID
    [{ index: 0, points: [pt('v1')] }, { index: 1, points: [pt('v1')] }, { index: 2, points: [pt('v9')] }], // 中途换点
    [{ index: 0, points: [pt('v1')] }, { index: 1, points: [pt('v9', 0.9)] }], // 未知 ID 且 UV 偏移 0.8：不得因「新点入基线」而零漂移
  ]) {
    const r = detectTextureSwim({ frames });
    assert.equal(r.status, 'FAIL', JSON.stringify(r)); assert.equal(r.error_code, E.E_INVALID_INPUT);
  }
  const late = mustOpen(clean({ texture: { frames: [{ index: 0, points: POINTS }, { index: 1, points: [...POINTS, { id: 'v3', space: 'rigid', uv: [4, 4] }] }] } }), 'texture_swim', E.E_INVALID_INPUT);
  assert.match(late.checks.texture_swim.message, /first frame/);
  assert.equal(detectTextureSwim({ frames: [{ index: 0, points: [pt('v1')] }, { index: 1, points: [pt('v1', 0.8)] }] }).error_code, E.E_TEXTURE_SWIM); // 对照：集合不变时仍由漂移规则抓住
}));

// ---------- Codex R2（#5077447212）：连续接触期的累积滑步 ----------
test('R2 连续接触期累积滑步：每帧 0.01m×101 帧（共 1m）必红；离地重置基线与不超阈蠕变不误报', negCase('Cat5', () => {
  const L = (x, contact = true) => [{ id: 'L', position: [x, 0, 0], contact }];
  const creep = mustOpen(clean({ footSlide: { frames: fr(101, (i) => ({ feet: L(i * 0.01) })) } }), 'foot_slide', E.E_FOOT_SLIDE);
  assert.ok(creep.checks.foot_slide.max_contact_slide_m > 0.99, `reported ${creep.checks.foot_slide.max_contact_slide_m}`); // 报的是整段接触期的总位移
  assert.equal(creep.checks.foot_slide.flagged.slide[0], 3); // 第 3 帧累计 0.03m 超过 0.02m
  assert.equal(detectFootSlide({ frames: fr(101, (i) => ({ feet: L(i * 0.01, i % 2 === 0) })) }).status, 'PASS'); // 对照：每步之间离地，接触区间被打断、基线重置
  assert.equal(detectFootSlide({ frames: fr(101, (i) => ({ feet: L(i * 0.0001) })) }).status, 'PASS'); // 对照：总位移 0.01m 不超阈值
}));

// ---------- Codex R4（#5077447237）：首尾截断的轨迹证据 ----------
test('R4 轨迹证据首尾截断必红：before/after 未覆盖 target 全部帧号时不得 close', negCase('Cat4', () => {
  for (const [over, missing] of [
    [{ afterTrack: { 0: 0 } }, { before_missing_frames: [], after_missing_frames: ['1', '2'] }], // 尾部截断：帧 1、2 没有回归证据
    [{ afterTrack: { 2: 2 } }, { after_missing_frames: ['0', '1'] }], // 头部截断
    [{ beforeTrack: { 0: 1 } }, { before_missing_frames: ['1', '2'] }], // 比较基线尾部截断
    [{ beforeTrack: { 1: 2, 2: 3 } }, { before_missing_frames: ['0'] }],
    [{ afterTrack: [{ frame: 0, value: 0 }] }, { after_missing_frames: ['1', '2'] }], // 数组写法同样截断
    [{ targetTrack: { 0: 0, 1: 1, 2: 2, 3: 3 } }, { before_missing_frames: ['3'], after_missing_frames: ['3'] }], // target 多出一帧而两轨都没跟上
    // 首尾都覆盖了，但 after 自己列出的帧 2..9 之间有洞：照样是缺证据
    [{ afterTrack: { 0: 0, 1: 1, 2: 2, 9: 2 } }, { before_missing_frames: [], after_missing_frames: [] }],
  ]) {
    const r = mustOpen(clean(over), 'track_regression', E.E_TRACK_REGRESSION);
    for (const [k, v] of Object.entries(missing)) assert.deepEqual(r.checks.track_regression[k], v, `${k}: ${JSON.stringify(r.checks.track_regression.message)}`);
    if (over.afterTrack?.[9] !== undefined) assert.match(r.checks.track_regression.message, /holes \[3,4,5,6,7,8\]/);
  }
  assert.equal(runRehearsalGate(clean()).gate_state, 'closed'); // 对照：三轨逐帧覆盖才 close
}));

// ---------- Codex R5（#5077447245）：显式 null 节 ----------
test('R5 显式 null 节必须结构化 E_INVALID_INPUT + open，绝不抛 TypeError', negCase('Cat1', () => {
  const SECTION = { footSlide: 'foot_slide', grasp: 'grasp_wrist', eyes: 'eye_occlusion', texture: 'texture_swim', signatureFrames: 'signature', boneFrames: 'bone_drift', beforeTrack: 'track_regression', afterTrack: 'track_regression' };
  for (const [key, check] of Object.entries(SECTION)) {
    const r = mustOpen(clean({ [key]: null }), check, E.E_INVALID_INPUT);
    assert.equal(r.failed_checks.length, 1, `${key}: null 只应红 ${check}`);
  }
  for (const key of ['restLengths', 'targetTrack', 'decisiveFrames', 'expectedSignature', 'maxDriftPct', 'allowedSquashStretchBones']) {
    assert.ok(['open', 'closed'].includes(runRehearsalGate(clean({ [key]: null })).gate_state), `${key}: null 不得抛`);
  }
  mustOpen(clean({ maxDriftPct: null }), 'bone_drift', E.E_INVALID_INPUT); // null 阈值是坏输入
  assert.equal(runRehearsalGate(clean({ decisiveFrames: null, allowedSquashStretchBones: null })).gate_state, 'closed'); // null 的可选列表等同未提供：不设决定帧、不豁免骨骼
  for (const garbage of ['none', 0, false, []]) assert.equal(runRehearsalGate(clean({ footSlide: garbage, grasp: garbage, eyes: garbage, texture: garbage })).gate_state, 'open', JSON.stringify(garbage));
}));

// ---------- Codex R2（#5077670171）：同帧重复实体 ID ----------
// 复现：每帧先是一个接地的 L（每帧挪 0.5m），后是一个不接地的 L。两个样本共用一个 contact anchor，
// 第二个样本每帧删掉第一个的起点，1m 滑步被藏起来；重复 ID 在每帧都出现，跨帧集合校验也拦不住。
const dupFeet = (i) => [{ id: 'L', position: [i * 0.5, 0, 0], contact: true }, { id: 'L', position: [0, 0.1, 0], contact: false }];
test('R6 同帧重复 foot ID 必红：必须在改写任何 contact anchor 之前 E_INVALID_INPUT', negCase('Cat6', () => {
  for (const frames of [
    fr(3, (i) => ({ feet: dupFeet(i) })),
    fr(3, (i) => ({ feet: [...dupFeet(i)].reverse() })), // 不接地的样本在前
    [{ index: 0, feet: [{ id: 'L', position: [0, 0, 0], contact: true }] }, { index: 1, feet: [{ id: 'L', position: [0, 0, 0], contact: true }, { id: 'L', position: [0, 0, 0], contact: false }] }], // 只在一帧重复
  ]) {
    const r = detectFootSlide({ frames });
    assert.equal(r.status, 'FAIL', JSON.stringify(r)); assert.equal(r.error_code, E.E_INVALID_INPUT); assert.match(r.message, /duplicate foot id/);
  }
  const g = mustOpen(clean({ footSlide: { frames: fr(3, (i) => ({ feet: dupFeet(i) })) } }), 'foot_slide', E.E_INVALID_INPUT);
  assert.equal(g.checks.foot_slide.max_contact_slide_m, undefined); // 不得再报出 max_contact_slide_m: 0
  // id 集合按真集合比对：['a|b','c'] 与 ['a','b|c'] 拼接后同为 a|b|c，但集合并不相同
  const collide = [{ index: 0, feet: [{ id: 'a|b', position: [0, 0, 0], contact: true }, { id: 'c', position: [0, 0, 0], contact: true }] }, { index: 1, feet: [{ id: 'a', position: [0, 0, 0], contact: true }, { id: 'b|c', position: [0, 0, 0], contact: true }] }];
  assert.equal(detectFootSlide({ frames: collide }).error_code, E.E_INVALID_INPUT);
  mustOpen(clean({ footSlide: { frames: collide } }), 'foot_slide', E.E_INVALID_INPUT);
}));
test('R6 举一反三：其余逐帧实体数组的同帧重复 ID 一律 E_INVALID_INPUT', negCase('Cat6', () => {
  const two = (a, b) => ({ frames: [{ index: 0, grasps: [{ ...GRASP, id: a }, { ...GRASP, id: b }] }, { index: 1, grasps: [{ ...GRASP, id: 'h1' }] }] });
  assert.equal(detectGraspAndWrist(two('h1', 'h1')).error_code, E.E_INVALID_INPUT); // 同帧两只手共用一个 id
  assert.equal(detectGraspAndWrist(two(7, 'h1')).error_code, E.E_INVALID_INPUT); // id 不是非空字符串
  assert.equal(detectGraspAndWrist(two(null, 'h1')).error_code, E.E_INVALID_INPUT);
  // 合法：同一只手跨帧同名；不带 id 的样本各自独立判定，谁也藏不了谁
  assert.equal(detectGraspAndWrist({ frames: fr(2, () => ({ grasps: [{ ...GRASP, id: 'h1' }, { ...GRASP, id: 'h2' }] })) }).status, 'PASS');
  assert.equal(detectGraspAndWrist({ frames: fr(2, () => ({ grasps: [GRASP, GRASP] })) }).status, 'PASS');
  assert.equal(detectGraspAndWrist({ frames: fr(2, () => ({ grasps: [GRASP, { ...GRASP, wristAngleDeg: 95 }] })) }).error_code, E.E_WRIST_ANGLE); // 匿名样本里有一个越界照样红
  mustOpen(clean({ eyes: { frames: fr(2, () => ({ eyes: [EYES[0], { ...EYES[0], occludedRatio: 0.9 }] })) } }), 'eye_occlusion', E.E_INVALID_INPUT); // 双眼共用一个 id
  mustOpen(clean({ texture: { frames: fr(2, () => ({ points: [POINTS[0], { ...POINTS[0], uv: [0.9, 0.2] }] })) } }), 'texture_swim', E.E_INVALID_INPUT); // 同帧两个参考点同名
}));

// ---------- L2-S+ R1 P1-1：4 个物理分检的帧号必须严格递增 ----------
// 帧号乱序或重复不是「另一种写法」，而是能改写判定的坏证据：接触起点被清、眨眼占比被稀释、漂移帧被挪去当参考。
test('P1-1 乱序 / 重复帧号必红：4 个物理分检先拒 E_INVALID_INPUT；签名分检仍用 E_FNV_MISMATCH 表达乱序', negCase('Cat4', () => {
  const L = (x, contact = true) => [{ id: 'L', position: [x, 0, 0], contact }];
  const normal = { blink: false, eyes: EYES };
  const pt = (u) => [{ id: 'v1', space: 'rigid', uv: [u, 0] }];
  const CHECK = { footSlide: ['foot_slide', detectFootSlide], grasp: ['grasp_wrist', detectGraspAndWrist], eyes: ['eye_occlusion', detectEyeOcclusion], texture: ['texture_swim', detectTextureSwim] };
  const CASES = {
    footSlide: [
      // 重复帧号穿插 contact:false：每帧挪 0.5m、共 1.0m 的滑步被接触起点的反复重置藏起来
      [{ index: 0, feet: L(0) }, { index: 0, feet: L(0, false) }, { index: 1, feet: L(0.5) }, { index: 1, feet: L(0.5, false) }, { index: 2, feet: L(1.0) }],
      // 乱序：帧 1 排到帧 0 之前，接触起点被排在其后的离地帧清掉
      [{ index: 1, feet: L(0.5) }, { index: 0, feet: L(0, false) }, { index: 2, feet: L(1.0) }],
    ],
    grasp: [
      // 同 id 的两次夹持拆进两个同帧号的帧，躲开「同帧 id 唯一」
      [{ index: 0, grasps: [{ ...GRASP, id: 'h1' }] }, { index: 0, grasps: [{ ...GRASP, id: 'h1' }] }],
      [{ index: 1, grasps: [GRASP] }, { index: 0, grasps: [GRASP] }],
    ],
    eyes: [
      // 重复正常帧把眨眼占比从 2/3 稀释到 2/10
      [{ index: 0, blink: true, eyes: EYES }, { index: 1, blink: true, eyes: EYES }, ...Array.from({ length: 8 }, () => ({ index: 2, ...normal }))],
      [{ index: 1, ...normal }, { index: 0, ...normal }],
    ],
    texture: [
      [{ index: 0, points: POINTS }, { index: 0, points: POINTS }, { index: 1, points: POINTS }],
      // 中点前置：UV 为 0 / 0.015 / 0.0075，正序时帧 1 漂移 0.015 必红；把中点帧挪到最前当参考，另两帧都只差 0.0075
      [{ index: 2, points: pt(0.0075) }, { index: 0, points: pt(0) }, { index: 1, points: pt(0.015) }],
    ],
  };
  for (const [key, [check, detect]] of Object.entries(CHECK)) {
    for (const frames of CASES[key]) {
      const r = detect({ frames });
      assert.equal(r.status, 'FAIL', `${key}: ${JSON.stringify(r)}`); assert.equal(r.error_code, E.E_INVALID_INPUT, key); assert.match(r.message, /strictly increasing/);
      mustOpen(clean({ [key]: { frames } }), check, E.E_INVALID_INPUT);
    }
  }
  // 对照：同样的数据帧号唯一且正序时，被绕过的判定本身成立
  assert.equal(detectFootSlide({ frames: [0, 0.5, 1.0].map((x, index) => ({ index, feet: L(x) })) }).error_code, E.E_FOOT_SLIDE);
  assert.equal(detectGraspAndWrist({ frames: [{ index: 0, grasps: [{ ...GRASP, id: 'h1' }, { ...GRASP, id: 'h1' }] }] }).error_code, E.E_INVALID_INPUT);
  assert.equal(detectEyeOcclusion({ frames: [{ index: 0, blink: true, eyes: EYES }, { index: 1, blink: true, eyes: EYES }, { index: 2, ...normal }] }).error_code, E.E_INVALID_INPUT);
  assert.equal(detectTextureSwim({ frames: [0, 0.015, 0.0075].map((u, index) => ({ index, points: pt(u) })) }).error_code, E.E_TEXTURE_SWIM);
  // 签名分检不吃这条规则：乱序照样走到哈希比对，用 E_FNV_MISMATCH 暴露
  assert.equal(verifyFrameSignature({ frames: [...SIG].reverse(), expected: fnv1aReverseFrameSignature(SIG) }).error_code, E.E_FNV_MISMATCH);
  assert.equal(verifyFrameSignature({ frames: SIG, expected: fnv1aReverseFrameSignature(SIG) }).status, 'PASS');
}));

// ---------- L2-S+ R1 P1-2：never-throw ----------
test('P1-2 never-throw：非数组的可选列表、原始值入参都结构化返回 E_INVALID_INPUT，不抛异常', negCase('Cat6', () => {
  for (const [key, check] of [['allowedSquashStretchBones', 'bone_drift'], ['decisiveFrames', 'track_regression']]) {
    for (const bad of [{}, 123, 'upper', '0', true]) {
      const r = mustOpen(clean({ [key]: bad }), check, E.E_INVALID_INPUT);
      assert.equal(r.failed_checks.length, 1, `${key}=${JSON.stringify(bad)}`);
    }
  }
  // 对照：数组本身合法。豁免唯一的刚性骨骼后无骨可检，compareTracks 自己拒；决定帧落在三轨上都干净时关门
  assert.equal(runRehearsalGate(clean({ allowedSquashStretchBones: ['upper'] })).checks.bone_drift.error_code, E.E_INVALID_INPUT);
  assert.equal(runRehearsalGate(clean({ decisiveFrames: [2] })).gate_state, 'closed');
  for (const detect of [verifyFrameSignature, detectFootSlide, detectGraspAndWrist, detectEyeOcclusion, detectTextureSwim]) {
    for (const bad of [null, undefined, 0, 5, NaN, '', 'x', true, false, [], [{ index: 0, feet: [] }]]) {
      const r = detect(bad);
      assert.equal(r.status, 'FAIL', `${detect.name}(${String(bad)}) => ${JSON.stringify(r)}`); assert.equal(r.error_code, E.E_INVALID_INPUT);
    }
  }
  mustOpen(clean({ footSlide: null, grasp: null, eyes: null, texture: null, signatureFrames: null }), 'foot_slide', E.E_INVALID_INPUT);
}));

// ---------- L2-S+ R1 P1-3：poseDigest 不得含帧分隔符 ----------
test('P1-3 poseDigest 含 | 或 : 时跨帧坍缩碰撞必红：1 帧冒充 3 帧', negCase('Cat3', () => {
  const three = fnv1aReverseFrameSignature(SIG);
  assert.equal(three, 'f4dc6337'); // 既有 FNV-1a 正常路径预言器不变
  const forged = [{ index: 0, poseDigest: 'p0|1:p1|2:p2' }];
  assert.equal(fnv1aReverseFrameSignature(forged), three); // 坍缩确实存在：原始哈希分不出这两份输入
  for (const frames of [forged, [{ index: 0, poseDigest: 'a:b' }, { index: 1, poseDigest: 'c' }], [{ index: 0, poseDigest: 'a|b' }], [{ index: 0, poseDigest: 'ok' }, { index: 1, poseDigest: 'x|y:z' }]]) {
    const r = verifyFrameSignature({ frames, expected: three });
    assert.equal(r.status, 'FAIL', JSON.stringify(r)); assert.equal(r.error_code, E.E_INVALID_INPUT);
  }
  mustOpen(clean({ signatureFrames: forged, expectedSignature: three }), 'signature', E.E_INVALID_INPUT);
  // 对照：不含分隔符的摘要照常走哈希比对
  assert.equal(verifyFrameSignature({ frames: SIG, expected: three }).status, 'PASS');
  assert.equal(verifyFrameSignature({ frames: SIG, expected: '00000000' }).error_code, E.E_FNV_MISMATCH);
}));

// ---------- 统计 ----------
test('stats', () => {
  assert.deepEqual([...catOK].sort(), ['Cat1', 'Cat2', 'Cat3', 'Cat4', 'Cat5', 'Cat6', 'Cat7'], `negative categories: ${[...catOK].sort().join(',')}`);
  console.log(`rehearsal-gate pos_cases=${pos} neg_cases=${neg} negative_cases_total=${INPUT_CASES.length} negative_categories_verified=${catOK.size}/7`);
  assert.ok(pos > 0 && neg >= 8 && INPUT_CASES.length >= 30);
});
