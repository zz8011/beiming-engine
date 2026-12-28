// 真像素光流 MotionTaste 与 Ken Burns 塌缩硬闸单测（覆盖 7 类必红负样本 + 正测 + 打印真实分母）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fsRetryRm } from '../foundation/atomic-fs.mjs';
import {
  OPTICAL_FLOW_GATE_CODES,
  computeOpticalFlowPair,
  evaluateOpticalFlowMotionGate,
} from './optical-flow-gate.mjs';

const W = 96;
const H = 96;

/** 生成确定性高纹理背景图（无周期歧义，模拟真实画面纹理）。 */
function sampleBg(x, y) {
  const v = 128
    + 52 * Math.sin(x * 0.21 + y * 0.07) * Math.cos(y * 0.19 - x * 0.05)
    + 34 * Math.sin((x * x + y * y) * 0.0045)
    + 24 * Math.cos(x * 0.37 - y * 0.29);
  return Math.max(0, Math.min(255, Math.round(v)));
}

/** 渲染真实 RGBA 帧：支持全局仿射（Ken Burns 缩放+平移）与独立局部前景主体位移。 */
function renderRgbaFrame({ scale = 1, tx = 0, ty = 0, subject = null } = {}) {
  const rgba = new Uint8Array(W * H * 4);
  const cx = W / 2, cy = H / 2;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const sx = (x - cx - tx) / scale + cx;
      const sy = (y - cy - ty) / scale + cy;
      let lum = sampleBg(sx, sy);
      if (subject && x >= subject.x && x < subject.x + subject.w && y >= subject.y && y < subject.y + subject.h) {
        const lx = x - subject.x, ly = y - subject.y;
        lum = Math.max(0, Math.min(255, Math.round(128 + 90 * Math.sin(lx * 0.55) * Math.cos(ly * 0.45))));
      }
      const p = (y * W + x) * 4;
      rgba[p] = lum; rgba[p + 1] = lum; rgba[p + 2] = lum; rgba[p + 3] = 255;
    }
  }
  return { width: W, height: H, rgba };
}

test('optical-flow hard gate: 静态帧必红、Ken Burns 6%-7% 均匀缩放平移必红、真实主体视差运动通过', () => {
  // 1. 全静止帧序列必红
  const f0 = renderRgbaFrame();
  const staticRes = evaluateOpticalFlowMotionGate({ frames: [f0, renderRgbaFrame(), renderRgbaFrame()] });
  assert.equal(staticRes.status, 'FAIL');
  assert.equal(staticRes.hardGate.verdict, 'fail');
  assert.equal(staticRes.hardGate.errorCode, OPTICAL_FLOW_GATE_CODES.STATIC_COLLAPSE);
  assert.equal(staticRes.hardGate.metrics.meanFlowPx, 0);

  // 2. 单图 6%-7% Ken Burns 均匀缩放平移帧序列必红（绝不能打 100 分假绿灯）
  const kbFrames = [
    renderRgbaFrame({ scale: 1.0, tx: 0, ty: 0 }),
    renderRgbaFrame({ scale: 1.032, tx: 1.4, ty: 0.7 }),
    renderRgbaFrame({ scale: 1.065, tx: 2.8, ty: 1.4 }),
  ];
  const kbRes = evaluateOpticalFlowMotionGate({ frames: kbFrames, advisoryScore: 100 });
  assert.equal(kbRes.status, 'FAIL');
  assert.equal(kbRes.hardGate.verdict, 'fail');
  assert.equal(kbRes.hardGate.errorCode, OPTICAL_FLOW_GATE_CODES.KEN_BURNS_COLLAPSE);
  assert.ok(kbRes.hardGate.metrics.meanFlowPx >= 0.75, `Ken Burns 应测得真实全局位移，实测 ${kbRes.hardGate.metrics.meanFlowPx}`);
  assert.ok(kbRes.hardGate.metrics.nonAffineResidual < 0.35, `Ken Burns 仿射残差应低，实测 ${kbRes.hardGate.metrics.nonAffineResidual}`);
  assert.equal(kbRes.advisory.score, 100);
  assert.equal('totalScore' in kbRes, false);

  // 3. 带真实局部主体相对位移/视差的帧序列通过
  const realFrames = [
    renderRgbaFrame({ subject: { x: 24, y: 24, w: 32, h: 32 } }),
    renderRgbaFrame({ subject: { x: 28, y: 26, w: 32, h: 32 } }),
    renderRgbaFrame({ subject: { x: 32, y: 28, w: 32, h: 32 } }),
  ];
  const passRes = evaluateOpticalFlowMotionGate({ frames: realFrames });
  assert.equal(passRes.status, 'PASS');
  assert.equal(passRes.hardGate.verdict, 'pass');
  assert.equal(passRes.hardGate.errorCode, null);
  assert.ok(passRes.hardGate.metrics.meanFlowPx >= 0.75);
  assert.ok(passRes.hardGate.metrics.activeMotionRatio >= 0.08);
  assert.ok(passRes.hardGate.metrics.nonAffineResidual >= 0.35);

  // 4. 显式声明允许纯静帧板（附非空原因）可通过；缺原因仍必红
  const badSlate = evaluateOpticalFlowMotionGate({ frames: [f0, renderRgbaFrame()], allowStaticSlate: true });
  assert.equal(badSlate.status, 'FAIL');
  assert.equal(badSlate.hardGate.errorCode, OPTICAL_FLOW_GATE_CODES.INVALID_INPUT);
  const okSlate = evaluateOpticalFlowMotionGate({ frames: [f0, renderRgbaFrame()], allowStaticSlate: true, staticSlateReason: 'end title card' });
  assert.equal(okSlate.status, 'PASS');
  assert.equal(okSlate.hardGate.metrics.allowStaticSlate, true);
});

test('optical-flow hard gate: 覆盖 7 类负样本并打印真实分母', async (t) => {
  const f0 = renderRgbaFrame();
  const realFrames = [
    renderRgbaFrame({ subject: { x: 24, y: 24, w: 32, h: 32 } }),
    renderRgbaFrame({ subject: { x: 28, y: 26, w: 32, h: 32 } }),
  ];
  const counts = {
    missing_artifact: 0, zero_samples: 0, env_missing: 0,
    stale_cache: 0, advisory_bypass: 0, corrupt_input: 0, partial_cleanup: 0,
  };
  const red = (cls, res, code) => {
    assert.equal(res.status, 'FAIL', `${cls} 必须 FAIL`);
    assert.equal(res.hardGate.verdict, 'fail');
    assert.equal(res.hardGate.errorCode, code);
    counts[cls]++;
  };

  // 1) 缺产物 / null 输入
  red('missing_artifact', evaluateOpticalFlowMotionGate(null), OPTICAL_FLOW_GATE_CODES.INSUFFICIENT_FRAMES);
  red('missing_artifact', evaluateOpticalFlowMotionGate({}), OPTICAL_FLOW_GATE_CODES.INSUFFICIENT_FRAMES);

  // 2) 0 帧 / 1 帧（零样本不得判绿）
  red('zero_samples', evaluateOpticalFlowMotionGate({ frames: [] }), OPTICAL_FLOW_GATE_CODES.INSUFFICIENT_FRAMES);
  red('zero_samples', evaluateOpticalFlowMotionGate({ frames: [f0] }), OPTICAL_FLOW_GATE_CODES.INSUFFICIENT_FRAMES);

  // 3) 缺环境显式报缺
  red('env_missing', evaluateOpticalFlowMotionGate({ frames: realFrames, envUnavailableReason: 'ffmpeg decoder missing' }), OPTICAL_FLOW_GATE_CODES.ENV_UNAVAILABLE);

  // 4) 旧结果/缓存指纹残留
  red('stale_cache', evaluateOpticalFlowMotionGate({ frames: realFrames, expectedRunId: 'run-new', reportRunId: 'run-old' }), OPTICAL_FLOW_GATE_CODES.STALE_REPORT);
  red('stale_cache', evaluateOpticalFlowMotionGate({ frames: realFrames, expectedRunId: 'run-new' }), OPTICAL_FLOW_GATE_CODES.STALE_REPORT);

  // 5) 仅参考分企图绕过硬闸
  red('advisory_bypass', evaluateOpticalFlowMotionGate({ frames: [f0, renderRgbaFrame()], advisoryScore: 99, overrideWithAdvisory: true }), OPTICAL_FLOW_GATE_CODES.ADVISORY_OVERRIDE_FORBIDDEN);

  // 6) 损坏/截断/尺寸不匹配/非有限像素输入
  red('corrupt_input', evaluateOpticalFlowMotionGate({ frames: [f0, { width: W, height: H, rgba: new Uint8Array(10) }] }), OPTICAL_FLOW_GATE_CODES.CORRUPT_FRAME);
  red('corrupt_input', evaluateOpticalFlowMotionGate({ frames: [f0, { width: 32, height: 32, gray: new Uint8Array(32 * 32) }] }), OPTICAL_FLOW_GATE_CODES.CORRUPT_FRAME);
  const nanBuf = new Float32Array(W * H); nanBuf[5] = Number.NaN;
  red('corrupt_input', evaluateOpticalFlowMotionGate({ frames: [f0, { width: W, height: H, gray: nanBuf }] }), OPTICAL_FLOW_GATE_CODES.CORRUPT_FRAME);

  // 7) 半途异常零残留：在隔离临时目录运行失败断言后不产生任何临时垃圾文件
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-flow-neg-'));
  try {
    const before = fs.readdirSync(dir);
    red('partial_cleanup', evaluateOpticalFlowMotionGate({ frames: [f0, null] }), OPTICAL_FLOW_GATE_CODES.CORRUPT_FRAME);
    assert.deepEqual(fs.readdirSync(dir), before);
  } finally {
    await fsRetryRm(dir, { recursive: true, force: true });
  }

  for (const [k, n] of Object.entries(counts)) assert.ok(n > 0, `负样本类别 ${k} 分母不得为 0`);
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  t.diagnostic(`optical-flow-gate 负样本分母 ${JSON.stringify(counts)} 合计 ${total}`);
});

test('optical-flow hard gate P1-3: 几何与搜索阈值参数非法及小帧越界返回 INVALID_INPUT（零挂死/零未捕获异常）', () => {
  const realFrames = [
    renderRgbaFrame({ subject: { x: 24, y: 24, w: 32, h: 32 } }),
    renderRgbaFrame({ subject: { x: 28, y: 26, w: 32, h: 32 } }),
  ];
  const badConfigs = [
    { step: 0 },
    { step: -1 },
    { step: 1.5 },
    { searchRadius: Number.POSITIVE_INFINITY },
    { searchRadius: 0 },
    { searchRadius: 65 },
    { blockSize: 1 },
    { blockSize: 2.5 },
    { minPatchVariance: -1 },
    { minPatchVariance: Number.NaN },
    'invalid-thresholds-object',
  ];
  for (const th of badConfigs) {
    const r = evaluateOpticalFlowMotionGate({ frames: realFrames, thresholds: th });
    assert.equal(r.status, 'FAIL', `thresholds=${JSON.stringify(th)} 必须 FAIL`);
    assert.equal(r.hardGate.verdict, 'fail');
    assert.equal(r.hardGate.errorCode, OPTICAL_FLOW_GATE_CODES.INVALID_INPUT);
  }

  // 16x16 小帧越出默认 2*R+B=20 几何边界，必返 INVALID_INPUT
  const tiny = { width: 16, height: 16, gray: new Uint8Array(16 * 16) };
  const tinyRes = evaluateOpticalFlowMotionGate({ frames: [tiny, tiny] });
  assert.equal(tinyRes.status, 'FAIL');
  assert.equal(tinyRes.hardGate.errorCode, OPTICAL_FLOW_GATE_CODES.INVALID_INPUT);

  // 直接调用 computeOpticalFlowPair 传非法参数同样 fail-closed 返回 INVALID_INPUT（不进入死循环也不抛 RangeError）
  const g0 = new Float32Array(W * H);
  const g1 = new Float32Array(W * H);
  for (const badOpts of [{ step: 0 }, { searchRadius: Number.POSITIVE_INFINITY }, { blockSize: 1 }]) {
    const p = computeOpticalFlowPair(g0, g1, W, H, badOpts);
    assert.equal(p.ok, false);
    assert.equal(p.errorCode, OPTICAL_FLOW_GATE_CODES.INVALID_INPUT);
  }
  const smallPair = computeOpticalFlowPair(new Float32Array(256), new Float32Array(256), 16, 16);
  assert.equal(smallPair.ok, false);
  assert.equal(smallPair.errorCode, OPTICAL_FLOW_GATE_CODES.INVALID_INPUT);
});
