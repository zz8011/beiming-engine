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
test('阈值内微动不误报：滑步 0.01m / 抬脚 0.005m / 压地 0.003m / U 回绕 / 单眼遮挡 / 眨眼帧', () => {
  const micro = clean({
    footSlide: { frames: fr(3, (i) => ({ feet: [{ id: 'L', position: [i * 0.01, i * 0.005 - 0.003, 0], contact: true }] })) },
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

// ---------- 统计 ----------
test('stats', () => {
  assert.deepEqual([...catOK].sort(), ['Cat1', 'Cat2', 'Cat3', 'Cat4', 'Cat5', 'Cat6', 'Cat7'], `negative categories: ${[...catOK].sort().join(',')}`);
  console.log(`rehearsal-gate pos_cases=${pos} neg_cases=${neg} negative_cases_total=${INPUT_CASES.length} negative_categories_verified=${catOK.size}/7`);
  assert.ok(pos > 0 && neg >= 8 && INPUT_CASES.length >= 30);
});
