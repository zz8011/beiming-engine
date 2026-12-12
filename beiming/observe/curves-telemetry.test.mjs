// O5 单测（Red -> Green）：observe/curves（读 tracks/0.1 与 meta/0.1 回退，不渲染）与 observe/telemetry（1/8 分辨率亮度平面 kinematics + 闪烁 + 音频起音帧差）
export const BEIMING_TEST_SERIAL = 'O5-11 对 ffmpeg 挂起回收的 120 秒限时做 110s..130s 墙钟上界断言，须独占处理器不与并发测试抢时间片';
import assert from 'node:assert/strict';
import test from 'node:test';
import childProcess, { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeTracks } from '../kernel/eval/tracks.mjs';
import * as observe from './index.mjs';
import { estimateTokens, withinBudget } from './query.mjs';
import { videoStats } from './telemetry.mjs';
import full from '../kernel/contracts/meta/examples/full.json' with { type: 'json' };

// 以仓库的 meta/0.1 完整样例为底，只换帧号与实体，保证元数据过契约校验
function makeValidMeta(frame, bbox2d, visible = 1) {
  return {
    ...structuredClone(full),
    frame,
    shotFrame: frame,
    entities: [{ id: 1, name: 'hero_card', class: 'card2d', role: 'hero', bbox2d, visible, pxArea: ((bbox2d[2] - bbox2d[0]) * (bbox2d[3] - bbox2d[1])) / (1920 * 1080) }],
    texts: [],
    events: [],
    lights: [],
  };
}

test('O5-1 curves: 从 tracks/0.1 二进制准确识别合成曲线的峰值、零平台、单调段与缓动类型，且 <= 600 token', () => {
  assert.equal(typeof observe.curves, 'function', 'observe 应导出 curves');

  // 49 帧合成标量曲线：0..10 零平台(0) -> 10..24 加速上升到峰值 1.0 (f=24) -> 24..38 单调下降到 0.2 -> 38..48 平台(0.2)
  const samples = [];
  for (let f = 0; f <= 48; f++) {
    if (f <= 10) samples.push(0);
    else if (f <= 24) {
      const u = (f - 10) / 14;
      samples.push(u * u); // ease-in 上升至 1.0
    } else if (f <= 38) {
      const u = (f - 24) / 14;
      samples.push(1 - 0.8 * u); // 线性下降至 0.2
    } else {
      samples.push(0.2);
    }
  }
  const vecSamples = samples.map((v, f) => [f * 0.1, v, 0]);
  const encoded = encodeTracks({
    'hero.lift': { type: 'scalar', samples },
    'hero.pos': { type: 'vec3', samples: vecSamples },
  }, { shot: 's01', fps: 24 });

  const res = observe.curves(encoded, { track: 'hero.lift', range: [0, 48] });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.ok(Array.isArray(res.peaks) && res.peaks.some((p) => p.frame === 24 && Math.abs(p.value - 1.0) < 1e-3), '应在 f=24 检出峰值 1.0');
  assert.ok(
    Array.isArray(res.zeroPlateaus) && res.zeroPlateaus.some((z) => z[0] <= 1 && z[1] >= 9),
    '应检出 0..10 的零平台',
  );
  assert.ok(
    Array.isArray(res.monotonicSegments)
      && res.monotonicSegments.some((s) => s.dir === 'up' && s.start <= 11 && s.end === 24)
      && res.monotonicSegments.some((s) => s.dir === 'down' && s.start === 24 && s.end >= 37),
    '应检出上升段与下降段',
  );

  // 单独测试缓动分类：ease-in、ease-out、linear
  const easeInSamples = Array.from({ length: 25 }, (_, i) => (i / 24) ** 2.4);
  const easeOutSamples = Array.from({ length: 25 }, (_, i) => 1 - (1 - i / 24) ** 2.4);
  const linearSamples = Array.from({ length: 25 }, (_, i) => i / 24);
  const encEase = encodeTracks({
    'm.in': { type: 'scalar', samples: easeInSamples },
    'm.out': { type: 'scalar', samples: easeOutSamples },
    'm.lin': { type: 'scalar', samples: linearSamples },
  });
  assert.equal(observe.curves(encEase, { track: 'm.in' }).easing, 'ease-in');
  assert.equal(observe.curves(encEase, { track: 'm.out' }).easing, 'ease-out');
  assert.equal(observe.curves(encEase, { track: 'm.lin' }).easing, 'linear');

  // vec3 speed 量与超多波动下的 600 token 预算守卫
  const noisy = Array.from({ length: 300 }, (_, i) => Math.sin(i * 0.7) * (1 + (i % 5) * 0.1));
  const encNoisy = encodeTracks({ 'osc.val': { type: 'scalar', samples: noisy } });
  const noisyRes = observe.curves(encNoisy, { track: 'osc.val' });
  assert.equal(noisyRes.ok, true);
  const json = JSON.stringify(noisyRes);
  assert.ok(withinBudget(json, 600), `curves 预算超限：tokens=${estimateTokens(json)}, len=${json.length}`);
});

test('O5-2 curves: 无轨道实体回退读 meta/0.1 屏幕轨迹，非法输入返回 { ok: false } 不抛异常', () => {
  const metas = Array.from({ length: 21 }, (_, f) => {
    const cx = 200 + f * 40;
    return makeValidMeta(f, [cx - 50, 400, cx + 50, 600]);
  });
  const emptyTracks = encodeTracks({});
  const res = observe.curves({ tracks: emptyTracks, metas }, { entity: 'hero_card', quantity: 'screenX', range: [0, 20] });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.source, 'meta');
  assert.equal(res.easing, 'linear');
  assert.ok(res.monotonicSegments.some((s) => s.dir === 'up' && s.start === 0 && s.end === 20));
  assert.ok(withinBudget(JSON.stringify(res), 600));

  const bad = observe.curves(null, { track: 'missing' });
  assert.equal(bad.ok, false);
  assert.equal(typeof bad.error?.code, 'string');
});

test('O5-3 telemetry: 1/8 分辨率亮度平面准确分离硬切、静止段、横向运动重心与已知闪烁序列，且 <= 600 token', () => {
  assert.equal(typeof observe.telemetry, 'function', 'observe 应导出 telemetry');

  const w = 64;
  const h = 36;
  const frames = [];
  // 0..7: 静止暗底 (Y=32)
  // 8..19: 亮块从左向右匀速扫过（横向重心从负到正）
  // 20: 硬切跳变到全亮场景 (Y=210)
  // 21..26: 静止亮底 (Y=210)
  // 27..36: 已知高频闪烁序列（Y 在 45 与 215 之间逐帧交替翻转）
  for (let f = 0; f < 37; f++) {
    const plane = new Uint8Array(w * h);
    if (f <= 7) {
      plane.fill(32);
    } else if (f <= 19) {
      plane.fill(32);
      const u = (f - 8) / 11;
      const xCenter = Math.round(6 + u * (w - 13));
      for (let y = 8; y < 28; y++) {
        for (let x = Math.max(0, xCenter - 5); x <= Math.min(w - 1, xCenter + 5); x++) {
          plane[y * w + x] = 220;
        }
      }
    } else if (f <= 26) {
      plane.fill(210);
    } else {
      plane.fill((f - 27) % 2 === 0 ? 45 : 215);
    }
    frames.push(plane);
  }

  const res = observe.telemetry(
    {
      width: w,
      height: h,
      fps: 24,
      rangeMode: 'tv',
      frames,
      audio: {
        loudnessLufs: -14.1,
        truePeakDbtp: -1.3,
        events: [{ id: 'cut_flash', frame: 20 }],
        onsets: [{ frame: 20.5 }],
      },
    },
    { range: [0, 36] },
  );

  assert.equal(res.ok, true, JSON.stringify(res));
  assert.ok(Array.isArray(res.detectedCuts) && res.detectedCuts.includes(20), `应检出第 20 帧硬切，实测: ${JSON.stringify(res.detectedCuts)}`);
  assert.ok(
    Array.isArray(res.holdSpans) && res.holdSpans.some((s) => s[0] <= 2 && s[1] >= 7),
    `应检出前段静止区间，实测: ${JSON.stringify(res.holdSpans)}`,
  );
  assert.ok(res.motionPan.start < -0.15 && res.motionPan.end > 0.15, `横向运动重心应由左移到右，实测: ${JSON.stringify(res.motionPan)}`);
  assert.equal(res.flicker.detected, true, '已知逐帧交替闪烁序列必须被检出');
  assert.ok(res.flicker.spans.some((s) => s[0] <= 29 && s[1] >= 35), `闪烁区间应覆盖 27..36，实测: ${JSON.stringify(res.flicker)}`);
  assert.ok(res.audio && Math.abs(res.audio.loudnessLufs - (-14.1)) < 1e-3 && Math.abs(res.audio.maxOnsetFrameDelta - 0.5) < 1e-3);

  const json = JSON.stringify(res);
  assert.ok(withinBudget(json, 600), `telemetry 预算超限：tokens=${estimateTokens(json)}, len=${json.length}`);

  // 也支持直接吃 PR 15 生成的 kinematics.json 对象
  const kinRes = observe.telemetry({
    kinematics: {
      fps: 24,
      dur: 1.0,
      sampleSize: [240, 135],
      detectedCuts: [12],
      tracks: {
        screen: {
          luma: Array.from({ length: 24 }, (_, i) => (i >= 16 ? (i % 2 === 0 ? 0.1 : 0.9) : 0.2)),
          contrast: new Array(24).fill(0.3),
          motion: Array.from({ length: 24 }, (_, i) => (i < 6 ? 0 : 0.4)),
          x: Array.from({ length: 24 }, (_, i) => -0.5 + i / 24),
          cut: Array.from({ length: 24 }, (_, i) => (i === 12 ? 1 : 0)),
          hold: Array.from({ length: 24 }, (_, i) => (i > 0 && i < 6 ? 1 : 0)),
        },
      },
    },
  });
  assert.equal(kinRes.ok, true);
  assert.ok(kinRes.detectedCuts.includes(12));
  assert.equal(kinRes.flicker.detected, true);
  assert.ok(withinBudget(JSON.stringify(kinRes), 600));
});

test('O5-4 curves: step / hold / ease-in-out / oscillating、vec3 speed、范围与非法入参', () => {
  const one = (samples, req = { track: 't' }, type = 'scalar') => observe.curves(encodeTracks({ t: { type, samples } }), req);
  assert.equal(one(new Array(30).fill(0.5)).easing, 'hold');
  assert.equal(one(Array.from({ length: 30 }, (_, i) => (i < 15 ? 0 : 1))).easing, 'step');
  const smooth = (u) => u * u * (3 - 2 * u);
  assert.equal(one(Array.from({ length: 31 }, (_, i) => smooth(i / 30))).easing, 'ease-in-out');
  const osc = one(Array.from({ length: 60 }, (_, i) => Math.sin(i / 4)));
  assert.equal(osc.easing, 'oscillating');
  assert.ok(osc.peaks.length >= 3);

  // vec3 速度：匀速直线是 linear 以外的常量，speed 全等 → 无单调段
  const line = one(Array.from({ length: 20 }, (_, i) => [i * 0.2, 0, 0]), { track: 't', quantity: 'speed' }, 'vec3');
  assert.equal(line.ok, true);
  assert.ok(Math.abs(line.max.value - 0.2) < 1e-6 && Math.abs(line.min.value - 0.2) < 1e-6);
  assert.equal(line.easing, 'hold');

  // range 只取一段
  const ranged = one(Array.from({ length: 30 }, (_, i) => i), { track: 't', range: [5, 9] });
  assert.equal(ranged.samples, 5);
  assert.equal(ranged.first, 5);

  // 非法入参一律结构化错误
  for (const [input, req] of [
    [undefined, { track: 't' }], [encodeTracks({}), {}], [encodeTracks({}), { track: 'x' }],
    [encodeTracks({ t: { type: 'scalar', samples: [1, 2] } }), { track: 't', range: [3, 1] }],
    [encodeTracks({ t: { type: 'vec3', samples: [[1, 2, 3], [2, 3, 4]] } }), { track: 't', quantity: 'nope' }],
    [{ indexJson: '{', bin: new Uint8Array(0) }, { track: 't' }],
  ]) {
    const r = observe.curves(input, req);
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.error.code, 'usage.bad-argument');
  }
});

test('O5-5 curves: 1 万帧高频噪声序列化后 <= 600 token 并标记 truncated', () => {
  let seed = 7;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const res = observe.curves(encodeTracks({ n: { type: 'scalar', samples: Array.from({ length: 10000 }, () => rnd() * 2 - 1) } }), { track: 'n' });
  assert.equal(res.ok, true);
  assert.equal(res.truncated, true);
  const json = JSON.stringify(res);
  assert.ok(withinBudget(json, 600), `tokens=${estimateTokens(json)}`);
});

const plane = (w, h, fill) => new Uint8Array(w * h).fill(fill);

test('O5-6 telemetry: 单帧硬切不误报闪烁，1000 帧高频噪声 <= 600 token，非法入参不抛异常', () => {
  const w = 32, h = 18;
  const cutOnly = Array.from({ length: 30 }, (_, f) => plane(w, h, f < 15 ? 40 : 200));
  const r = observe.telemetry({ width: w, height: h, frames: cutOnly });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.detectedCuts, [15]);
  assert.equal(r.flicker.detected, false);
  assert.deepEqual(r.flicker.spans, []);

  let seed = 3;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const noisy = Array.from({ length: 1000 }, () => Uint8Array.from({ length: w * h }, () => 16 + Math.floor(rnd() * 219)));
  const nr = observe.telemetry({ width: w, height: h, frames: noisy, audio: { loudnessLufs: -20, truePeakDbtp: -3,
    events: Array.from({ length: 300 }, (_, i) => i), onsets: Array.from({ length: 300 }, (_, i) => i + (i % 7)) } });
  assert.equal(nr.ok, true, JSON.stringify(nr));
  const json = JSON.stringify(nr);
  assert.ok(withinBudget(json, 600), `tokens=${estimateTokens(json)}`);

  // full / linear 范围：纯黑到纯白的硬切，亮度归一化到 0..1
  const full8 = observe.telemetry({ width: w, height: h, rangeMode: 'full', frames: [plane(w, h, 0), plane(w, h, 0), plane(w, h, 255), plane(w, h, 255)] });
  assert.equal(full8.luma.min, 0);
  assert.equal(full8.luma.max, 1);
  const lin = observe.telemetry({ width: w, height: h, frames: [new Float32Array(w * h), new Float32Array(w * h).fill(1)] });
  assert.equal(lin.ok, true);
  assert.equal(lin.luma.max, 1);

  for (const bad of [
    undefined, {}, { width: 0, height: 4, frames: [] }, { width: 2, height: 2, frames: [] },
    { width: 2, height: 2, frames: [new Uint8Array(3)] }, { width: 2, height: 2, frames: [plane(2, 2, 1)], rangeMode: 'bt2020' },
    { width: 2, height: 2, frames: [plane(2, 2, 1)], audio: { events: [1] } },
    { width: 2, height: 2, frames: [plane(2, 2, 1)], fps: -1 },
    { kinematics: { tracks: {} } }, { videoPath: '' },
  ]) {
    const e = observe.telemetry(bad);
    assert.equal(e.ok, false, JSON.stringify(bad));
    assert.equal(e.error.code, 'usage.bad-argument');
  }
  assert.equal(observe.telemetry({ width: 2, height: 2, frames: [plane(2, 2, 1)] }, { range: [0, 5] }).ok, false);
});

test('O5-7 telemetry: 视频文件经 ffmpeg 抽 1/8 亮度平面（本机无 ffmpeg 则跳过）', (t) => {
  if (spawnSync('ffmpeg', ['-version']).status !== 0) return t.skip('本机没有 ffmpeg');
  const dir = mkdtempSync(join(tmpdir(), 'o5-tele-'));
  try {
    const file = join(dir, 'two.mkv');
    const make = spawnSync('ffmpeg', ['-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=0x303030:s=320x180:r=24:d=0.5', '-f', 'lavfi', '-i', 'color=c=0xe0e0e0:s=320x180:r=24:d=0.5',
      '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0', '-c:v', 'ffv1', file]);
    assert.equal(make.status, 0, String(make.stderr));
    const r = observe.telemetry({ videoPath: file, fps: 24 });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.source, 'video');
    assert.deepEqual(r.detectedCuts, [12]);
    assert.ok(r.size[0] <= 40 && r.size[0] >= 32, JSON.stringify(r.size));
    assert.ok(r.luma.min < 0.25 && r.luma.max > 0.7, JSON.stringify(r.luma));
    assert.ok(withinBudget(JSON.stringify(r), 600));
    const gone = observe.telemetry({ videoPath: join(dir, 'missing.mkv') });
    assert.equal(gone.ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('O5-8 telemetry: 视频传 range 按全片统计不漏边界硬切，与 frames 路径对齐且无 range 调用结果不变', (t) => {
  if (spawnSync('ffmpeg', ['-version']).status !== 0) return t.skip('本机没有 ffmpeg');
  const w = 64, h = 36, total = 30;
  // 0..19: 等均亮垂直条纹逐帧反相，维持较高帧间差且无亮度闪烁
  // 20: 硬切至均亮场景；21..29: 静止
  const frames = Array.from({ length: total }, (_, f) => {
    const yPlane = new Uint8Array(w * h);
    if (f < 20) {
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          yPlane[y * w + x] = ((Math.floor(x / 16) + f) % 2 === 0) ? 40 : 86;
        }
      }
    } else {
      yPlane.fill(180);
    }
    return yPlane;
  });

  const uvSize = (w / 2) * (h / 2);
  const uvFlat = new Uint8Array(uvSize).fill(128);
  const raw = Buffer.concat(frames.flatMap((yPlane) => [yPlane, uvFlat, uvFlat]));

  const dir = mkdtempSync(join(tmpdir(), 'o5-tele-range-'));
  try {
    const file = join(dir, 'cut-at-20.mkv');
    const make = spawnSync('ffmpeg', [
      '-v', 'error', '-y',
      '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-s', `${w}x${h}`, '-r', '24', '-color_range', 'tv', '-i', 'pipe:0',
      '-an', '-c:v', 'ffv1', '-color_range', 'tv', file,
    ], { input: raw });
    assert.equal(make.status, 0, String(make.stderr));

    // 带 range: [0, 20] 时，第 20 帧处于摘要上界，必须用全片统计判定硬切并与 frames 路径一致
    const framesRanged = observe.telemetry({ width: w, height: h, fps: 24, rangeMode: 'tv', frames }, { range: [0, 20] });
    const videoRanged = observe.telemetry({ videoPath: file, width: w, height: h, fps: 24 }, { range: [0, 20] });
    assert.equal(framesRanged.ok, true, JSON.stringify(framesRanged));
    assert.equal(videoRanged.ok, true, JSON.stringify(videoRanged));
    assert.deepEqual(framesRanged.detectedCuts, [20], `frames 路径应检出第 20 帧硬切，实测: ${JSON.stringify(framesRanged.detectedCuts)}`);
    assert.deepEqual(videoRanged.detectedCuts, [20], `videoPath 路径带 range:[0,20] 不应漏检第 20 帧硬切，实测: ${JSON.stringify(videoRanged.detectedCuts)}`);
    assert.deepEqual({ ...videoRanged, source: 'planes' }, framesRanged, 'videoPath 与 frames 路径带相同 range 应产出一致摘要');

    // 不带 range 的调用结果应与全片 frames 路径完全一致，且范围覆盖全片 0..29
    const framesFull = observe.telemetry({ width: w, height: h, fps: 24, rangeMode: 'tv', frames });
    const videoFull = observe.telemetry({ videoPath: file, width: w, height: h, fps: 24 });
    assert.equal(framesFull.ok, true, JSON.stringify(framesFull));
    assert.equal(videoFull.ok, true, JSON.stringify(videoFull));
    assert.equal(videoFull.source, 'video');
    assert.deepEqual(videoFull.range, [0, 29]);
    assert.equal(videoFull.frames, 30);
    assert.deepEqual(videoFull.detectedCuts, [20]);
    assert.deepEqual(videoFull.holdSpans, [[21, 29]]);
    assert.equal(videoFull.holdFrames, 9);
    assert.deepEqual({ ...videoFull, source: 'planes' }, framesFull, '不带 range 时 videoPath 与 frames 路径应完全一致');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('O5-9 telemetry: 全片亮度平面放不进单段上限时分段解码，逐帧统计与一次解完的逐字段一致', (t) => {
  if (spawnSync('ffmpeg', ['-version']).status !== 0) return t.skip('本机没有 ffmpeg');
  const w = 64, h = 36, total = 30;
  const frameBytes = `P5\n${w} ${h}\n255\n`.length + w * h;
  const dir = mkdtempSync(join(tmpdir(), 'o5-tele-stream-'));
  try {
    const file = join(dir, 'moving.mkv');
    const make = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=s=${w}x${h}:r=24`, '-frames:v', String(total), '-an', '-c:v', 'ffv1', file]);
    assert.equal(make.status, 0, String(make.stderr));
    const input = { videoPath: file, width: w, height: h };

    const whole = videoStats(input);
    assert.deepEqual(whole.size, [w, h]);
    assert.equal(whole.s.luma.length, total);
    assert.ok(whole.s.motion.some((v) => v > 0), '样片要有帧间运动，统计才比得出差别');

    // 一次读全片的实际字节数先完整量一次，再拿各个上限去比。不能用 maxBuffer 撑爆来证明“放不下”：
    // 溢出时 spawnSync 按缺省 SIGTERM 收尾且不限时等子进程退出，ffmpeg 自带 SIGTERM 处理走优雅收尾，
    // 那条路一旦卡住整个测试进程就永久阻塞（CI 上 ffmpeg 停在 S 态直到分片超时）
    const oneShot = spawnSync('ffmpeg', ['-nostdin', '-v', 'error', '-i', file, '-map', '0:v:0', '-c:v', 'pgm', '-f', 'image2pipe', '-'], { maxBuffer: 64 * total * frameBytes });
    assert.equal(oneShot.status, 0, String(oneShot.stderr ?? oneShot.error));
    assert.equal(oneShot.stdout.length, total * frameBytes, '一次读全片应当正好是全部帧的 PGM');

    // 29 帧一段：第一帧之后正好一段装满，再解一段是空的；3 帧一段：最后一段不满；1 帧一段：每段只有一帧
    for (const framesPerRun of [total - 1, 3, 1]) {
      const cap = framesPerRun * frameBytes;
      // 这个上限下一次读全片是放不下的
      assert.ok(cap < oneShot.stdout.length, `上限 ${cap} 字节时一次读全片（${oneShot.stdout.length} 字节）应当放不下`);
      assert.deepEqual(videoStats(input, cap), whole, `每段 ${framesPerRun} 帧时逐帧统计应与一次解完的一致`);
    }

    // 上限连一帧都放不下：报 ffmpeg 失败，不交回残缺的统计
    assert.throws(() => videoStats(input, frameBytes - 1), { code: 'failure.ffmpeg' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function probeDecoder() {
  const bin = process.env.FFMPEG?.trim() || 'ffmpeg';
  const version = spawnSync(bin, ['-version']);
  if (version.error?.code === 'ENOENT') return null;
  assert.ifError(version.error);
  assert.equal(version.status, 0, String(version.stderr));
  return bin;
}

function observeProbeSpawn(t, adapt) {
  const spawn = spawnSync;
  const probe = t.mock.method(childProcess, 'spawnSync', (bin, args, options) => {
    const [command, argv] = adapt(bin, args);
    return spawn(command, argv, options);
  });
  syncBuiltinESMExports();
  t.after(() => {
    probe.mock.restore();
    syncBuiltinESMExports();
  });
  return probe.mock;
}

function pgmFixture(header) {
  const arg = flag => process.argv[process.argv.indexOf(flag) + 1];
  const name = arg('-i').split(/[\\/]/).at(-1);
  const status = { 'nope.mkv': 254, 'plain.txt': 183, 'short-frame.pgm': 69 }[name];
  if (status) process.exit(status);
  if (name === 'short-output.pgm') return process.stdout.write(header + 'x');
  if (name === 'raw-comment.pgm') return process.stdout.write(header.replace('P5', 'P5 # comment') + 'x'.repeat(1024));
  const levels = { 'moving.mkv': [16, 235, 16], 'truncated.mkv': [16, 235], 'normalized.pgm': [235] }[name];
  const start = Number(arg('-vf').match(/^select=gte\(n\\,(\d+)\)/)[1]);
  const count = Number(arg('-frames:v'));
  for (const level of levels.slice(start, start + count)) {
    process.stdout.write(Buffer.concat([Buffer.from(header), Buffer.alloc(32 * 32, level)]));
  }
}

test('O5-10 telemetry: PGM 探针逐帧统计、坏输入与超缓冲契约', (t) => {
  const ffmpeg = probeDecoder();
  const header = 'P5\n32 32\n255\n';
  const frameBytes = header.length + 32 * 32;
  if (ffmpeg) {
    t.diagnostic('真实 FFmpeg 解码：正常、缺文件、非媒体、截断、错帧、注释头重编码、超缓冲');
    checkDecodedPgm(ffmpeg, frameBytes);
  } else {
    assert.throws(() => videoStats({ videoPath: 'moving.mkv' }), { code: 'env.ffmpeg-missing' });
    t.diagnostic('env.ffmpeg-missing；子进程提供 PGM 与退出状态，注释头仅覆盖归一化后的字节');
    const probe = observeProbeSpawn(t, (_, args) => [process.execPath, ['-e', `(${pgmFixture})(process.argv[1])`, '--', header, ...args]]);
    const stats = (videoPath, cap) => videoStats({ videoPath }, cap);
    const whole = stats('moving.mkv');
    assert.deepEqual(whole.s.luma, [0, 1, 0]);
    assert.deepEqual(whole.size, [32, 32]);
    for (const [name, status] of [['nope.mkv', 254], ['plain.txt', 183], ['short-frame.pgm', 69]]) {
      assert.throws(() => stats(name), { code: 'failure.ffmpeg' });
      assert.equal(probe.calls.at(-1).result.status, status);
    }
    const partial = stats('truncated.mkv');
    assert.deepEqual(partial.s.luma, whole.s.luma.slice(0, 2));
    assert.deepEqual(partial.size, [32, 32]);
    const normalized = stats('normalized.pgm');
    assert.deepEqual(normalized.s.luma, [1]);
    assert.deepEqual(normalized.size, [32, 32]);
    assert.throws(() => stats('short-output.pgm'), /第 0 帧要是长 1024/);
    assert.throws(() => stats('raw-comment.pgm'), /不是 8 位 PGM/);
    assert.throws(() => stats('moving.mkv', frameBytes - 1), { code: 'failure.ffmpeg' });
    assert.equal(probe.calls.at(-1).result.error.code, 'ENOBUFS');
  }
});

function checkDecodedPgm(ffmpeg, frameBytes) {
  const w = 64, h = 36, total = 3;
  const dir = mkdtempSync(join(tmpdir(), 'o5-tele-pgm-'));
  try {
    // 正常样本分母：3 帧全读、尺寸来自缩放后的 PGM 头
    const good = join(dir, 'moving.mkv');
    const make = spawnSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=s=${w}x${h}:r=24`, '-frames:v', String(total), '-an', '-c:v', 'ffv1', good]);
    assert.equal(make.status, 0, String(make.stderr));
    const whole = videoStats({ videoPath: good });
    assert.equal(whole.s.luma.length, total, '正常样本应读出全部帧');
    assert.deepEqual(whole.size, [32, 32]);

    // 不存在的路径：ffmpeg 开不了输入（实测 status 254），交回 failure.ffmpeg 而不是崩在别处
    assert.throws(() => videoStats({ videoPath: join(dir, 'nope.mkv') }), { code: 'failure.ffmpeg' });

    // 非媒体文件：同样开不了输入（实测 status 183），结构化报错
    const notMedia = join(dir, 'plain.txt');
    writeFileSync(notMedia, 'hello');
    assert.throws(() => videoStats({ videoPath: notMedia }), { code: 'failure.ffmpeg' });

    // 截断流：mkv 砍到 60% 后 ffmpeg 边收边解码（实测 status 0 + “File ended prematurely”警告），
    // 探针拿到多少帧就算多少帧，但必须少于完整帧数——残缺不被静默当完整片
    const full = readFileSync(good);
    const trunc = join(dir, 'truncated.mkv');
    writeFileSync(trunc, full.subarray(0, Math.floor(full.length * 0.6)));
    const partial = videoStats({ videoPath: trunc });
    assert.ok(partial.s.luma.length < total, `截断样本应读不满 ${total} 帧，实读 ${partial.s.luma.length}`);
    assert.deepEqual(partial.size, [32, 32]);

    // 错帧：头声明 64x36 但只带半帧像素的 PGM 序列，ffmpeg 的 PGM 解码器按头分配读不齐即崩
    // （实测 “Terminating thread with return code …” 非零退出），探针交回 failure.ffmpeg，不把错帧静默算进统计
    const badSeq = join(dir, 'short-frame.pgm');
    writeFileSync(badSeq, Buffer.concat([Buffer.from(`P5\n${w} ${h}\n255\n`, 'latin1'), Buffer.alloc(Math.floor(w * h / 2))]));
    assert.throws(() => videoStats({ videoPath: badSeq }), { code: 'failure.ffmpeg' });

    // 不同合法头：PGM 规范允许头部注释行，ffmpeg 自己的 PGM 解码器能认；
    // 探针只吃 ffmpeg 重编后产出的标准头（P5 + 空白 + 宽 高 + 255），注释头在这条链路上已被 ffmpeg 归一化
    const raw = Buffer.alloc(w * h, 0x80);
    const commentHeader = Buffer.from(`P5 # 合法注释\n${w} ${h}\n255\n`, 'latin1');
    const variant = join(dir, 'comment-header.pgm');
    writeFileSync(variant, Buffer.concat([commentHeader, raw, commentHeader, raw]));
    const reenc = join(dir, 'comment-header.mkv');
    const re = spawnSync(ffmpeg, ['-v', 'error', '-y', '-i', variant, '-an', '-c:v', 'ffv1', reenc]);
    assert.equal(re.status, 0, String(re.stderr));
    const parsed = videoStats({ videoPath: reenc });
    assert.ok(parsed.s.luma.length >= 1, '注释头序列应至少解出 1 帧');
    assert.deepEqual(parsed.size, [32, 32]);

    // 超缓冲：cap 连一帧都放不下时（实测 count=1 段解不动报 failure.ffmpeg），不得交回残缺统计
    assert.throws(() => videoStats({ videoPath: good }, frameBytes - 1), { code: 'failure.ffmpeg' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('O5-11 telemetry: ffmpeg 挂起时按限时 SIGKILL 有界回收，报 timeout.ffmpeg 且子进程不残留', async (t) => {
  const ffmpeg = probeDecoder();
  const dir = mkdtempSync(join(tmpdir(), 'o5-hang-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const hang = join(dir, 'input.fifo');
  let server;
  if (ffmpeg && spawnSync('mkfifo', [hang]).status !== 0) {
    server = createServer(socket => socket.destroy());
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
  } else if (ffmpeg) {
    assert.ok(statSync(hang).isFIFO());
  }
  const probe = observeProbeSpawn(t, (bin, args) => {
    const input = args.indexOf('-i') + 1;
    assert.equal(args[input], hang);
    if (!ffmpeg) {
      const block = 'process.stdout.write(String(process.pid)); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)';
      return [process.execPath, ['-e', block, '--', ...args]];
    }
    assert.equal(bin, ffmpeg);
    const argv = [...args];
    if (server) argv[input] = `tcp://127.0.0.1:${server.address().port}`;
    return [bin, argv];
  });
  const start = performance.now();
  assert.throws(() => videoStats({ videoPath: hang }, 4096), { code: 'timeout.ffmpeg' });
  const spent = performance.now() - start;
  assert.ok(spent >= 110_000 && spent <= 130_000, `挂起限时 120 秒，实测 ${spent}ms`);
  assert.equal(probe.callCount(), 1);
  const { arguments: [, , options], result } = probe.calls[0];
  assert.equal(options.timeout, 120_000);
  assert.equal(options.killSignal, 'SIGKILL');
  assert.equal(result.error.code, 'ETIMEDOUT');
  assert.equal(result.signal, 'SIGKILL');
  assert.ok(result.pid > 0);
  assert.throws(() => process.kill(result.pid, 0), { code: 'ESRCH' });
  if (!ffmpeg) assert.equal(String(result.stdout), String(result.pid));
  if (server) {
    await once(server, 'connection', { signal: AbortSignal.timeout(2000) });
  }
  const mode = !ffmpeg ? '阻塞子进程夹具' : server ? '真实 FFmpeg 回环' : '真实 FFmpeg FIFO';
  t.diagnostic(`${mode} pid=${result.pid} timeout.ffmpeg SIGKILL ESRCH ${Math.round(spent)}ms`);
});
