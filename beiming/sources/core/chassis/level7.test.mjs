// 北冥 · 第 7 级（level7.mjs）的量具：直方图分位、窗口标准差与掩码、闪烁的判定与负对照、参考与场景包的对应、段首窗口的冻结副本、
// 渲染之前的核对（种子、段对不上登记）、正式结论齐不齐。端到端（BEIMING_CHASSIS_E2E=1）：程序生成的会动的板与不动的板，参考由核心自己出，
// 整套跑一遍——比值是 1、两种负对照判得出、两遍逐位相同、段首窗口用到了前一行、不齐的一轮只当诊断。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { writeExr } from '../../../../core/comp/exr.mjs';
import {
  FORMAL, GATE, LogHist, MASK, PERTURB_GAIN, PROBE, WINDOW, alignRequest, flickerVerdict, flipRows, formalGaps, formalSegmentProblems, frozenLead, leadKeys, negativeCaught, packRow, parseDeterminism,
  renderRequest, runLevel7, segmentFlicker, segmentFrames, segmentProblems, windowStats,
} from './level7.mjs';
import { MATCH } from './harness.mjs';
import { IDENTITY, MOVING, movingPack, translate, withShutter, writePack } from './scenepack.mjs';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-level7-'));
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));

/** 确定的伪随机（mulberry32）与标准正态 */
function rng(seed) {
  let a = seed >>> 0;
  const u = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return { u, n: () => Math.sqrt(-2 * Math.log(u() + 1e-12)) * Math.cos(2 * Math.PI * u()) };
}

test('对数直方图的分位与排序求的差在 2% 以内，0 单独计', () => {
  const r = rng(1), h = new LogHist(), values = [];
  for (let i = 0; i < 20000; i++) { const v = Math.exp(3 * r.n()) * 1e-3; values.push(v); h.add(v); }
  for (let i = 0; i < 500; i++) { values.push(0); h.add(0); }
  values.sort((a, b) => a - b);
  for (const q of [0.5, 0.95]) {
    const exact = values[Math.floor(q * values.length)], got = h.quantile(q);
    assert.ok(Math.abs(got / exact - 1) < 0.02, `q=${q}：直方图 ${got}，排序 ${exact}`);
  }
  const z = new LogHist();
  for (let i = 0; i < 10; i++) z.add(0);
  assert.equal(z.quantile(0.5), 0);
  assert.equal(new LogHist().quantile(0.5), null);
});

// 一条斜着走的纹理：第 t 帧的亮度是 f(x − vx·t, y − vy·t)，motion 是 (vx, vy)，再加每帧独立的噪声
const W = 48, H = 32, V = [0.6, -0.35];
// 起伏放缓（每像素约 0.2 弧度）：双线性取样的误差比噪声小得多，读数主要是噪声
const texture = (x, y) => 1 + 0.5 * Math.sin(0.2 * x + 0.1 * y) + 0.25 * Math.cos(0.15 * y - 0.07 * x);
function frameAt(t, sigma, r, { v = V, tex = texture, id = () => 1, depth = () => 2, alpha = () => 1, pinned = null } = {}) {
  const n = W * H, out = { y: new Float32Array(n), base: new Float32Array(n), alpha: new Float32Array(n), id: new Uint32Array(n), depth: new Float32Array(n), motion: new Float32Array(2 * n) };
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      out.base[i] = tex(x - v[0] * t, y - v[1] * t);
      out.y[i] = out.base[i] + sigma * (pinned ? pinned[i] : r.n());
      out.alpha[i] = alpha(x, y, t); out.id[i] = id(x, y, t); out.depth[i] = depth(x, y, t);
      out.motion[2 * i] = v[0]; out.motion[2 * i + 1] = v[1];
    }
  }
  return out;
}
/**
 * 两边各一串帧（掩码层取核心一侧的）：coreY、refY 是加了噪声的亮度，baseY 是没有噪声的那一份（当参考收敛图）。bump 是 [帧, 倍数] 时核心
 * 那一帧的亮度乘上去。pinned 为真时噪声钉在屏幕上（每帧同一个种子）：两边各一张固定的噪声，每帧都加同一张
 */
function sequence(coreSigma, refSigma, { frames = 8, bump = null, layers = {}, pinned = false } = {}) {
  const rc = rng(11), rr = rng(22), seq = [];
  const field = (r) => Float32Array.from({ length: W * H }, () => r.n()), pinC = pinned ? field(rng(33)) : null, pinR = pinned ? field(rng(44)) : null;
  for (let t = 0; t < frames; t++) {
    const c = frameAt(t, coreSigma, rc, { ...layers, pinned: pinC }), r = frameAt(t, refSigma, rr, { ...layers, pinned: pinR });
    seq.push({ ...c, coreY: bump && bump[0] === t ? c.y.map((v) => v * bump[1]) : c.y, refY: r.y, baseY: c.base });
  }
  return seq;
}
/** 一串帧的正式读数：算窗口逐像素时间标准差，返回 flickerVerdict 加有效窗口数 */
function verdict(coreSigma, refSigma, { window = 5, ...opts } = {}) {
  const seq = sequence(coreSigma, refSigma, opts), ch = new LogHist(), rh = new LogHist();
  const s = windowStats((j) => seq[j], seq.length, { w: W, h: H, window, sides: [{ key: 'coreY', hist: ch }, { key: 'refY', hist: rh }] });
  return { ...flickerVerdict(ch, rh), validWindows: s.valid };
}
/** 核心一侧沿位移的轨迹每帧再挪 shift 像素取一份，照常的那一份是 base；参考一侧照常 */
function shifted(seq, shift) {
  const ah = new LogHist(), sh = new LogHist(), rh = new LogHist();
  const s = windowStats((j) => seq[j], seq.length, {
    w: W, h: H, sides: [{ key: 'coreY', hist: new LogHist() }, { key: 'refY', hist: new LogHist() }],
    negative: { sides: [{ key: 'coreY', hist: ah }, { key: 'coreY', hist: sh, shift }, { key: 'refY', hist: rh }] },
  });
  return { base: flickerVerdict(ah, rh), ...flickerVerdict(sh, rh), validWindows: s.negative, all: s.valid };
}
/** 运动段的读数与负对照，走 runSegment 用的那一段代码 */
const moving = (seq) => segmentFlicker((j) => seq[j], seq.length, { w: W, h: H, moving: true });

test('窗口标准差：不动的序列、每帧独立噪声 σ，样本标准差（除以 W − 1）的中位数照卡方分布是 0.916σ（5 帧）、0.993σ（48 帧）', () => {
  for (const [window, want] of [[5, Math.sqrt(3.3567 / 4)], [48, Math.sqrt(46.3346 / 47)]]) {
    const v = verdict(0.02, 0.02, { frames: window === 5 ? 24 : 48, window, layers: { v: [0, 0] } });
    assert.ok(Math.abs(v.core.median / (0.02 * want) - 1) < 0.02, `${window} 帧：中位数 ${v.core.median}，卡方分布给 ${0.02 * want}`);
  }
});

test('闪烁：两边噪声一样时比值约 1、门过；核心噪声大一倍时门不过；负对照（核心一侧错位、静止段一帧亮 5%）判得出', () => {
  const same = verdict(0.02, 0.02);
  assert.ok(same.pass && Math.abs(same.medianRatio - 1) < 0.1 && Math.abs(same.p95Ratio - 1) < 0.1, JSON.stringify(same));
  const noisy = verdict(0.04, 0.02);
  assert.ok(!noisy.pass && noisy.medianRatio > 1.6 && noisy.p95Ratio > 1.6, JSON.stringify(noisy));
  // 运动段：核心一侧沿位移的轨迹每帧再挪 MISALIGN，判得出。窗口起点 4 个；照常的锚点 x 0–44、y 2–31（45 × 30 个），错位后每帧合计挪
  // (1.31, 0.36) 像素，第 4 帧的落点还要四个邻点都在画面里：x 0–41、y 2–29（42 × 28 个），右边、下边出画的窗口不算
  const mis = moving(sequence(0.02, 0.02)).negative;
  assert.ok(mis.caught && mis.base.pass && mis.medianRatio > 1.5, JSON.stringify(mis));
  assert.deepEqual([verdict(0.02, 0.02).validWindows, mis.validWindows], [4 * 45 * 30, 4 * 42 * 28]);
  // 照常对齐就不过（核心本来就闪）时不算判出
  const noisyMis = moving(sequence(0.06, 0.02)).negative;
  assert.ok(!noisyMis.base.pass && !noisyMis.caught, JSON.stringify(noisyMis.base));
  // 静止段：整段当一个窗口，中间那一帧亮 5%；照常的那一读数就是正式读数
  const still = { frames: 16, window: 16, layers: { v: [0, 0] } };
  const plain = verdict(0.002, 0.002, still);
  assert.ok(plain.pass);
  const bumped = verdict(0.002, 0.002, { ...still, bump: [8, PERTURB_GAIN] });
  assert.ok(negativeCaught({ ...bumped, base: plain }), JSON.stringify(bumped));
  // 没有噪声、motion 对的时候只剩双线性取样的误差，比噪声小得多
  const exact = verdict(0, 0);
  assert.ok(exact.core.median < 0.2 * same.core.median, `没有噪声时的中位数 ${exact.core.median}，有噪声时 ${same.core.median}`);
});

test('慢镜头（每帧挪不到 1 像素、带纹理、噪声钉在屏幕上）：位移置零判不出，固定错位判得出；负对照不动正式读数', () => {
  // 缓推段的情形：每帧同一个种子，噪声钉在屏幕上；画面一帧挪 (0.3, 0.2) 像素，纹理起伏平缓
  const v = [0.3, 0.2], tex = (x, y) => 1 + 0.05 * Math.sin(0.2 * x + 0.1 * y) + 0.025 * Math.cos(0.15 * y - 0.07 * x);
  const seq = sequence(0.02, 0.02, { pinned: true, layers: { v, tex } });
  // 位移置零（核心一侧在锚点像素上原地取，等于每帧往回挪 v）：只错开不到半像素一帧，原地取的噪声每帧是同一个值，反倒比沿位移取更稳，判不出
  const zero = shifted(seq, [-v[0], -v[1]]);
  assert.ok(zero.base.pass && zero.validWindows > 0 && !negativeCaught(zero) && zero.medianRatio < 1, JSON.stringify(zero));
  // 挪 0 像素时和照常沿位移取的那一份逐位相同
  const none = shifted(seq, [0, 0]);
  assert.deepEqual([none.medianRatio, none.p95Ratio, none.validWindows], [none.base.medianRatio, none.base.p95Ratio, none.all]);
  // 固定错位（runSegment 用的那一段代码）：判得出
  const { flicker, negative } = moving(seq);
  assert.ok(negative.kind === 'misalign' && negative.base.pass && negative.caught && negative.medianRatio > 1.5, JSON.stringify(negative));
  // 正式读数和只算正式三边的那一遍逐位相同：负对照一起算不改正式读数
  const ch = new LogHist(), rh = new LogHist(), bh = new LogHist();
  const s = windowStats((j) => seq[j], seq.length, { w: W, h: H, sides: [{ key: 'coreY', hist: ch }, { key: 'refY', hist: rh }, { key: 'baseY', hist: bh }] });
  assert.deepEqual(flicker, { ...flickerVerdict(ch, rh, bh), window: WINDOW, validWindows: s.valid });
});

test('负对照没有有效窗口、比值不是有限数、照常就不过门时不算判得出', () => {
  const caught = { base: { pass: true }, validWindows: 10, medianRatio: 2, p95Ratio: 1 };
  assert.equal(negativeCaught(caught), true);
  assert.equal(negativeCaught({ ...caught, validWindows: 0 }), false);
  assert.equal(negativeCaught({ ...caught, medianRatio: Infinity }), false);
  assert.equal(negativeCaught({ ...caught, p95Ratio: null }), false);
  assert.equal(negativeCaught({ ...caught, medianRatio: GATE.median, p95Ratio: GATE.p95 }), false);
  assert.equal(negativeCaught({ ...caught, base: { pass: false } }), false);
  assert.equal(negativeCaught({ ...caught, base: undefined }), false);
  // 核心一侧一个有效窗口都没有：直方图是空的，比值是 null
  assert.equal(negativeCaught({ ...flickerVerdict(new LogHist(), new LogHist()), base: { pass: true }, validWindows: 0 }), false);
  assert.throws(() => windowStats(() => ({}), 3, { w: 1, h: 1, window: 1, sides: [] }), /至少 2 帧/);
  assert.throws(() => windowStats(() => ({}), 3, { w: 1, h: 1, sides: [], negative: { sides: [{ key: 'refY', hist: new LogHist(), shift: [1, 1] }] } }), /键名要在 sides 里/);
});

test('掩码：出画、编号对不上、深度跳变超过 5%、透明度低于 0.99 的窗口不算', () => {
  const all = verdict(0.02, 0.02).validWindows;
  // 出画：位移 (0.6, −0.35)，推 4 步到 (x + 2.4, y − 1.4)，每一步双线性的四个邻点要都在画里：x ≤ W − 4、y ≥ 2；8 帧有 4 个锚
  assert.equal(all, (W - 3) * (H - 2) * 4);
  // 只有一个锚的 5 帧：左半画面在第 1 帧起换了编号（被别的物体挡住），推进左半的窗口都剔掉
  const one = verdict(0.02, 0.02, { frames: 5 }).validWindows;
  const idSplit = verdict(0.02, 0.02, { frames: 5, layers: { id: (x, _y, t) => (t > 0 && x < W / 2 ? 2 : 1) } }).validWindows;
  assert.ok(idSplit > 0.35 * one && idSplit < 0.6 * one, `编号换了的窗口没剔掉：${idSplit}/${one}`);
  // 深度每帧变 10%：全部剔掉；每帧变 1%：照常算
  assert.equal(verdict(0.02, 0.02, { layers: { depth: (_x, _y, t) => 2 * 1.1 ** t } }).validWindows, 0);
  assert.equal(verdict(0.02, 0.02, { layers: { depth: (_x, _y, t) => 2 * 1.01 ** t } }).validWindows, all);
  // 透明度 0.98：全部剔掉
  assert.equal(verdict(0.02, 0.02, { layers: { alpha: () => MASK.alpha - 0.01 } }).validWindows, 0);
});

test('上下翻两次回到原样', () => {
  const a = Float32Array.from({ length: 4 * 3 * 3 }, (_, i) => i);
  const f = flipRows(a, 4, 3, 3);
  assert.deepEqual([...f.subarray(0, 12)], [...a.subarray(24, 36)]);
  assert.deepEqual([...flipRows(f, 4, 3, 3)], [...a]);
});

const REF = {
  source: { k: 0, frame: 720 }, resolution: [64, 36], samples: 32, seeds: [16, 17], pixelFilter: 'box', clamp: { direct: 0, indirect: 0 }, filterGlossy: 0,
  bounces: { max: 6, diffuse: 2, glossy: 4, transmission: 2, transparent: 4 }, motionBlur: true, shutterAngleDeg: 180,
};

test('参考的设置换成核心的请求：种子取 seed00 用的那个，开运动模糊时快门以帧为中心、照给的时刻数，反弹照第 3 级的对法', () => {
  const r = renderRequest({ ref: REF }, '/p', 1, 64);
  assert.deepEqual(r, {
    op: 'render-pack', pack: '/p', frame: 1, width: 64, height: 36, spp: 32, seed: 16, denoise: false, pixelFilter: 'box', filterWidth: 1,
    clampDirect: 0, clampIndirect: 0, filterGlossy: 0, override: { native: MATCH(REF) }, shutterAngle: 180, shutterSamples: 64, shutterPosition: 'center',
  });
  const still = renderRequest({ ref: { ...REF, motionBlur: false } }, '/p', 0, 64);
  assert.equal('shutterAngle' in still, false);
  // 参考关了焦散就照着关；没写的照 Cycles 的缺省开着
  assert.deepEqual(Object.entries(renderRequest({ ref: { ...REF, caustics: { reflective: false, refractive: true } } }, '/p', 0, 64)).filter(([k]) => k.startsWith('caustics')), [['causticsReflective', false], ['causticsRefractive', true]]);
  assert.equal('causticsReflective' in renderRequest({ ref: REF }, '/p', 0, 64), false);
  // 对齐用的辅助层：同一帧不开快门、每像素一个样本，别的照旧
  const { shutterAngle: _a, shutterSamples: _s, shutterPosition: _p, ...rest } = r;
  assert.deepEqual(alignRequest(r), { ...rest, spp: 1 });
  assert.throws(() => renderRequest({ ref: { ...REF, pixelFilter: 'gaussian' } }, '/p', 0, 64), /盒式/);
});

test('参考的帧号经场景包的 sourceFrames 找到行：前面多导了一帧时段首在第 1 行；场景包里没有那一帧或没记 sourceFrames 时报错', () => {
  const pack = { id: 'pack:x@1', ext: { 'blender.sourceFrames': [719, 720, 721] } };
  assert.equal(packRow(pack, 720), 1);
  assert.throws(() => packRow(pack, 800), /没有源场景第 800 帧/);
  assert.throws(() => packRow({ id: 'pack:y@1' }, 720), /sourceFrames/);
});

test('参考根目录里一段的帧按 k 排，ref.json 缺 k 或帧号时报错', () => {
  const root = path.join(TMP, 'refs');
  for (const [d, k, frame] of [['f0721', 1, 721], ['f0720', 0, 720]]) {
    fs.mkdirSync(path.join(root, 'seq', 'A', d), { recursive: true });
    fs.writeFileSync(path.join(root, 'seq', 'A', d, 'ref.json'), JSON.stringify({ ...REF, source: { k, frame } }));
  }
  assert.deepEqual(segmentFrames(root, 'A').map((f) => [f.k, f.frame]), [[0, 720], [1, 721]]);
  fs.mkdirSync(path.join(root, 'seq', 'B', 'f0001'), { recursive: true });
  fs.writeFileSync(path.join(root, 'seq', 'B', 'f0001', 'ref.json'), JSON.stringify({ source: {} }));
  assert.throws(() => segmentFrames(root, 'B'), /source\.k/);
  assert.throws(() => segmentFrames(root, 'C'), (e) => Boolean(e.missing));
  // 种子要是 32 位无符号整数：缺了、空的、负的、超出、写成字符串都在读参考时就报错，不拿缺省种子顶
  for (const [i, seeds] of [undefined, [], [-1], [2 ** 32], ['7'], [1.5]].entries()) {
    const dir = path.join(root, 'seq', `S${i}`, 'f0000');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'ref.json'), JSON.stringify({ ...REF, seeds, source: { k: 0, frame: 720 } }));
    assert.throws(() => segmentFrames(root, `S${i}`), /有效的种子/, JSON.stringify(seeds));
  }
  const ok = path.join(root, 'seq', 'S-ok', 'f0000');
  fs.mkdirSync(ok, { recursive: true });
  fs.writeFileSync(path.join(ok, 'ref.json'), JSON.stringify({ ...REF, seeds: [2 ** 32 - 1], source: { k: 0, frame: 720 } }));
  assert.equal(segmentFrames(root, 'S-ok')[0].ref.seeds[0], 2 ** 32 - 1);
});

test('渲染之前核对段对不上登记：源帧范围与快门角照 FORMAL.segments，放错段、快门角不对、不是登记的段都只当诊断', () => {
  const run = (source, { blur = true, angle = 180, frames = 48 } = {}) => Array.from({ length: frames }, (_, k) => ({ k, frame: source + (blur ? k : 0), ref: { motionBlur: blur, shutterAngleDeg: angle } }));
  assert.deepEqual(formalSegmentProblems('A', run(FORMAL.segments.A.source)), []);
  assert.deepEqual(formalSegmentProblems('B', run(FORMAL.segments.B.source)), []);
  assert.deepEqual(formalSegmentProblems('D', run(FORMAL.segments.D.source, { blur: false })), []);
  // 缓推段的参考放进爆炸段：源帧对不上
  assert.match(formalSegmentProblems('B', run(FORMAL.segments.A.source)).join(), /48 帧源帧对不上登记的/);
  // 缓推段用了 90 度快门的参考
  assert.match(formalSegmentProblems('A', run(FORMAL.segments.A.source, { angle: 90 })).join(), /48 帧快门角不是登记的 180 度/);
  // 静止段开了快门；静止段某一帧换了源帧
  assert.match(formalSegmentProblems('D', run(FORMAL.segments.D.source, { blur: false }).map((f) => (f.k === 9 ? { ...f, ref: { motionBlur: true, shutterAngleDeg: 180 } } : f))).join(), /1 帧快门角不是登记的 0 度（第一处是第 9 帧）/);
  assert.match(formalSegmentProblems('D', run(FORMAL.segments.D.source, { blur: false }).map((f) => (f.k === 3 ? { ...f, frame: 721 } : f))).join(), /1 帧源帧对不上/);
  assert.match(formalSegmentProblems('M', run(100)).join(), /不是登记的段/);
});

test('一段齐不齐：帧号从 0 起连续不重复、抽检帧都在、各帧分辨率一样；运动段源帧逐帧加 1，静止段同一个源帧、种子各不相同', () => {
  const seg = (ks, res = () => [64, 36]) => ks.map((k) => ({ k, frame: 720 + k, ref: { resolution: res(k), motionBlur: true, seeds: [0] } }));
  assert.deepEqual(segmentProblems(seg(Array.from({ length: 48 }, (_, k) => k))), []);
  assert.match(segmentProblems(seg([0, 1, 3, ...Array.from({ length: 45 }, (_, k) => k + 4)])).join(), /连续/);
  assert.match(segmentProblems(seg([0, 0, ...Array.from({ length: 46 }, (_, k) => k + 2)])).join(), /连续/);
  assert.match(segmentProblems(seg(Array.from({ length: 30 }, (_, k) => k))).join(), new RegExp(`第 ${PROBE.at(-1)} 帧不在`));
  assert.match(segmentProblems(seg(Array.from({ length: 48 }, (_, k) => k), (k) => (k === 5 ? [36, 64] : [64, 36]))).join(), /分辨率不一样/);
  const ks = Array.from({ length: 48 }, (_, k) => k);
  assert.match(segmentProblems(seg(ks).map((f) => (f.k === 30 ? { ...f, frame: f.frame + 1 } : f))).join(), /源帧号要逐帧加 1/);
  assert.match(segmentProblems(seg(ks).map((f) => (f.k === 30 ? { ...f, ref: { ...f.ref, motionBlur: false } } : f))).join(), /有的帧开快门/);
  const still = ks.map((k) => ({ k, frame: 720, ref: { resolution: [64, 36], motionBlur: false, seeds: [16 * k, 16 * k + 1] } }));
  assert.deepEqual(segmentProblems(still), []);
  assert.match(segmentProblems(still.map((f) => (f.k === 9 ? { ...f, frame: 721 } : f))).join(), /同一个源帧/);
  assert.match(segmentProblems(still.map((f) => (f.k === 9 ? { ...f, ref: { ...f.ref, seeds: [0, 1] } } : f))).join(), /种子要都不同/);
});

test('正式结论要齐：三段各 48 帧、确定性比够；少一段、帧数不够、确定性没比够都只当诊断', () => {
  const segs = Object.keys(FORMAL.segments).map((seg) => ({ seg, frames: FORMAL.frames, problems: [], formalIssues: [] }));
  const det = Object.entries(FORMAL.determinism).map(([seg, frames]) => ({ seg, frames }));
  assert.deepEqual(formalGaps(segs, det), []);
  assert.match(formalGaps(segs.slice(1), det).join(), new RegExp(`没判 ${segs[0].seg} 段`));
  assert.match(formalGaps(segs.map((s, i) => (i ? s : { ...s, frames: 47 })), det).join(), /47 帧/);
  assert.match(formalGaps(segs, det.map((d) => ({ ...d, frames: d.frames - 1 }))).join(), /确定性/);
  assert.match(formalGaps(segs, []).join(), /确定性/);
  // 段里帧不齐（比如重复了一帧、缺一帧）也只当诊断；渲染之前核对出段对不上登记（放错段、快门角不对）也是
  assert.match(formalGaps(segs.map((s, i) => (i ? s : { ...s, problems: ['第 47 个参考帧的 k 是 46'] })), det).join(), /不齐/);
  assert.match(formalGaps(segs.map((s, i) => (i ? s : { ...s, formalIssues: ['48 帧快门角不是登记的 180 度'] })), det).join(), /对不上登记/);
  assert.deepEqual(FORMAL, {
    segments: { A: { source: 720, shutterAngle: 180 }, B: { source: 192, shutterAngle: 180 }, D: { source: 720, shutterAngle: 0 } }, frames: 48, determinism: { D: 48, A: 8 },
  });
});

test('--determinism 的写法：段名或「段名:帧数」', () => {
  assert.deepEqual(parseDeterminism('D, A:8'), [{ seg: 'D', count: null }, { seg: 'A', count: 8 }]);
  assert.deepEqual(parseDeterminism(undefined), []);
  assert.throws(() => parseDeterminism('A:0'), /正整数/);
});

test('段首窗口的冻结副本：实例与相机表的第一行换成第二行，两行本来一样时记下', () => {
  const dir = path.join(TMP, 'lead-src');
  writePack(dir, movingPack({ count: 3, board: (k) => translate(0.1 * k, 0, 0), camera: () => translate(0, 0, 3) }));
  const frozen = frozenLead(dir, path.join(TMP, 'lead-dst'));
  assert.equal(frozen.same, false);
  const rows = (d) => { const b = fs.readFileSync(path.join(d, 'frames/instances.f32')); return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)); };
  const a = rows(dir), b = rows(frozen.dir), row = a.length / 3;
  assert.deepEqual([...b.subarray(0, row)], [...a.subarray(row, 2 * row)]);
  assert.deepEqual([...b.subarray(row)], [...a.subarray(row)]);
  const still = path.join(TMP, 'lead-still');
  writePack(still, movingPack({ count: 3, board: () => IDENTITY, camera: () => translate(0, 0, 3) }));
  assert.equal(frozenLead(still, path.join(TMP, 'lead-still-dst')).same, true);
  // 逐帧表是指向别处的符号链接：副本里改的是抄过来的普通文件，原文件不动
  const linked = path.join(TMP, 'lead-linked'), outside = path.join(TMP, 'lead-linked-instances.f32');
  writePack(linked, movingPack({ count: 3, board: (k) => translate(0.1 * k, 0, 0), camera: () => translate(0, 0, 3) }));
  fs.renameSync(path.join(linked, 'frames/instances.f32'), outside);
  fs.symlinkSync(outside, path.join(linked, 'frames/instances.f32'));
  const before = fs.readFileSync(outside);
  const copy = frozenLead(linked, path.join(TMP, 'lead-linked-dst'));
  assert.deepEqual(fs.readFileSync(outside), before);
  assert.equal(fs.lstatSync(path.join(copy.dir, 'frames/instances.f32')).isSymbolicLink(), false);
  assert.deepEqual([...rows(copy.dir).subarray(0, row)], [...a.subarray(row, 2 * row)]);
  // 逐帧表所在的目录整个链到别处：不改，报错
  const dirLinked = path.join(TMP, 'lead-dirlinked'), outsideDir = path.join(TMP, 'lead-dirlinked-frames');
  writePack(dirLinked, movingPack({ count: 3, board: (k) => translate(0.1 * k, 0, 0), camera: () => translate(0, 0, 3) }));
  fs.renameSync(path.join(dirLinked, 'frames'), outsideDir);
  fs.symlinkSync(outsideDir, path.join(dirLinked, 'frames'));
  const kept = fs.readFileSync(path.join(outsideDir, 'instances.f32'));
  assert.throws(() => frozenLead(dirLinked, path.join(TMP, 'lead-dirlinked-dst')), /不在副本目录里/);
  assert.deepEqual(fs.readFileSync(path.join(outsideDir, 'instances.f32')), kept);
});

test('段首窗口要冻的关键时刻：照核心的 keys 与 moment_rows，从不晚于快门打开的最后一个起到帧起点之前', () => {
  const plain = { frames: {} }, sub = (offsets) => ({ frames: { shutter: { offsets } } });
  assert.deepEqual(leadKeys(plain, 1, -0.25), [{ t: -1, row: 0 }]);
  assert.deepEqual(leadKeys(plain, 0, -0.25), [], '第一行之前没有行');
  assert.deepEqual(leadKeys(plain, 1, 0), [], '从帧起点打开');
  assert.deepEqual(leadKeys(sub([-0.25, 0.25]), 1, -0.25), [{ t: -0.25, row: 1, j: 0 }], '窗口外的前一行与前一行的子帧行不算');
  assert.deepEqual(leadKeys(sub([-0.25, 0.25]), 1, -0.5), [{ t: -0.75, row: 0, j: 1 }, { t: -0.25, row: 1, j: 0 }], '窗口端点夹在两个关键时刻之间');
  assert.deepEqual(leadKeys(sub([-0.5]), 1, -1), [{ t: -1, row: 0 }, { t: -0.5, row: 1, j: 0 }], '在帧起点关上的 360 度');
  assert.deepEqual(leadKeys(sub([-0.5, 0.5]), 1, -0.5), [{ t: -0.5, row: 1, j: 0 }], '同一刻留这一帧的');
  // Blender 的快门是 32 位浮点：252 度的子帧偏移是 ±0.349999994，窗口端点 −0.35 差 6e-9 帧，算落在子帧行上
  const half = Math.fround(0.7) / 2;
  assert.deepEqual(leadKeys(sub([-half, half]), 0, -Math.fround(252) / 360 / 2), [{ t: -half, row: 0, j: 0 }]);
});

test('段首窗口的冻结副本（带快门里的子帧行）：只冻窗口在帧起点之前用到的关键时刻，子帧表的列照字段名取；窗口外的行不动、不算进 same', () => {
  const offsets = [-0.25, 0.25], board = (t) => translate(0.1 * t, 0, 0), camera = (t) => translate(0, 0.05 * t, 3), still = () => translate(0, 0, 3);
  const f32 = (d, f) => { const b = fs.readFileSync(path.join(d, f)); return [...new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength))]; };
  // 整帧相机表的列可以是任意次序（场景包契约）：这里排成 mat16、focusDist、fovY、fstop，子帧相机表是 mat16、fovY
  const reordered = (spec) => {
    const cam = spec.manifest.frames.camera, count = cam.shape[0];
    spec.manifest.frames.camera = { ...cam, shape: [count, 19], fields: ['mat16', 'focusDist', 'fovY', 'fstop'] };
    spec.tables.camera = Array.from({ length: count }, (_, k) => [...spec.tables.camera.slice(17 * k, 17 * k + 16), 11, spec.tables.camera[17 * k + 16], 2.8]).flat();
    return spec;
  };
  // 第 t 帧（可带小数）板与相机的状态给出整帧行（t 是整数）与子帧行（t = k + 偏移）
  const make = (name, { b = board, c = camera, offs = offsets, shape = (x) => x } = {}) => {
    const dir = path.join(TMP, name);
    writePack(dir, withShutter(shape(movingPack({ count: 3, board: b, camera: c })), offs, (k, o) => [...b(k + o), ...IDENTITY], (k, o) => [...c(k + o), MOVING.fovY]));
    return dir;
  };
  const manifest = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'pack.json'), 'utf8'));
  // 第二行的整帧状态按子帧表的列排：实例两个 mat16；相机 mat16 加 fovY（不管整帧表里 fovY 在第几列）
  const secondRow = (dir) => {
    const { fields, shape: [, w] } = manifest(dir).frames.camera, second = f32(dir, 'frames/camera.f32').slice(w, 2 * w);
    const col = (f) => fields.slice(0, fields.indexOf(f)).reduce((n, x) => n + (x === 'mat16' ? 16 : 1), 0);
    return { 'frames/shutter-instances.f32': f32(dir, 'frames/instances.f32').slice(32, 64), 'frames/shutter-camera.f32': [...second.slice(col('mat16'), col('mat16') + 16), second[col('fovY')]] };
  };
  // 子帧行是 [帧][偏移][…]：照下标查冻了的几行换成第二行的整帧状态、别的不动；整帧表照 wholeFrozen 查第一行换没换
  const check = (name, dir, frozen, subRows, wholeFrozen) => {
    for (const [f, state] of Object.entries(secondRow(dir))) {
      const [a, b] = [f32(dir, f), f32(frozen.dir, f)], width = state.length;
      for (let j = 0; j < a.length / width; j++) {
        if (subRows.includes(j)) assert.deepEqual(b.slice(j * width, (j + 1) * width), state, `${name} ${f} 第 ${j} 行`);
        else assert.deepEqual(b.slice(j * width, (j + 1) * width), a.slice(j * width, (j + 1) * width), `${name} ${f} 第 ${j} 行不动`);
      }
    }
    const pack = manifest(dir);
    for (const t of ['instances', 'camera', 'lights']) {
      const f = pack.frames[t].file, [a, b] = [f32(dir, f), f32(frozen.dir, f)], row = a.length / 3;
      assert.deepEqual(b, wholeFrozen && t !== 'lights' ? [...a.slice(row, 2 * row), ...a.slice(row)] : a, `${name} ${t}`);
    }
  };
  // 以帧为中心 180 度：帧起点之前只用到第 1 帧偏移 −0.25 那一行（下标 2）；第 0 行与第 0 帧偏移 +0.25 那一行在窗口外，不动
  for (const [name, shape] of [['lead-sub', (x) => x], ['lead-sub-reordered', reordered]]) {
    const dir = make(name, { shape }), frozen = frozenLead(dir, path.join(TMP, `${name}-dst`));
    assert.equal(frozen.same, false, name);
    assert.notDeepEqual(f32(dir, 'frames/shutter-instances.f32').slice(64, 96), secondRow(dir)['frames/shutter-instances.f32']);
    check(name, dir, frozen, [2], false);
  }
  // 快门打开之前在动、窗口里帧起点之前那一段停着（第 0.75 到 1 帧不动）：窗口外的行和第 1 帧不一样，same 照样是 true
  const pause = (t) => translate(0.1 * Math.min(t, 0.75) + 0.1 * Math.max(t - 1, 0), 0, 0);
  assert.equal(frozenLead(make('lead-sub-pause', { b: pause, c: still }), path.join(TMP, 'lead-sub-pause-dst')).same, true);
  // 窗口里那个子帧时刻板被隐藏（左上 3×3 全 0）：核心那一段取第 1 帧的，冻了也渲不出两样
  const gone = (t) => (t === 0.75 ? [...Array(12).fill(0), 0.075, 0, 0, 1] : board(t));
  assert.equal(frozenLead(make('lead-sub-gone', { b: gone, c: still }), path.join(TMP, 'lead-sub-gone-dst')).same, true);
  // 在帧起点关上的 360 度（子帧偏移只有 −0.5）：窗口从前一行起，前一行（灯不动）与第 1 帧偏移 −0.5 那一行（下标 1）都冻
  const end = make('lead-sub-end', { offs: [-0.5] }), endFrozen = frozenLead(end, path.join(TMP, 'lead-sub-end-dst'), 1, -1);
  assert.equal(endFrozen.same, false);
  check('lead-sub-end', end, endFrozen, [1], true);
  // 从帧起点打开：窗口不伸到帧起点之前，什么都不动
  const start = make('lead-sub-start'), startFrozen = frozenLead(start, path.join(TMP, 'lead-sub-start-dst'), 1, 0);
  assert.equal(startFrozen.same, true);
  check('lead-sub-start', start, startFrozen, [], false);
  const stillPack = path.join(TMP, 'lead-sub-still');
  writePack(stillPack, withShutter(movingPack({ count: 3, board: () => IDENTITY, camera: still }), offsets, () => [...IDENTITY, ...IDENTITY], () => [...still(), MOVING.fovY]));
  assert.equal(frozenLead(stillPack, path.join(TMP, 'lead-sub-still-dst')).same, true);
});

// 端到端：会动的板（开快门，场景包前后各多一帧）与不动的板（不开快门，冻结一帧、每帧换种子）；参考由核心自己出（seed00 用参考的
// 第一个种子），所以闪烁比值应正好是 1
const E2E = process.env.BEIMING_CHASSIS_E2E === '1';
test('端到端：程序生成的会动的板与不动的板，参考由核心自己出：比值是 1、两种负对照判得出、两遍逐位相同、段首窗口用到了前一行、不齐只当诊断', { skip: !E2E && '设 BEIMING_CHASSIS_E2E=1 才跑（要显卡与编进 OIDN 的构建）', timeout: 1_800_000 }, async () => {
  const { buildRenderer, PRESETS } = await import('./build.mjs');
  const { spawnSync } = await import('node:child_process');
  const bin = buildRenderer().bin, root = path.join(TMP, 'e2e-refs'), packs = path.join(TMP, 'e2e-packs');
  const [w, h] = [128, 72];
  // 板做成 6 条朝向左右交替的竖条（每条约 8 像素宽）：亮度跟着板走，核心一侧错开时条与条之间的边对不上
  const striped = (spec) => {
    const half = 0.6, positions = [], normals = [], indices = [];
    for (let i = 0; i < 6; i++) {
      const x0 = -half + (2 * half * i) / 6, x1 = x0 + (2 * half) / 6, b = positions.length / 3;
      positions.push(x0, -half, 0, x1, -half, 0, x1, half, 0, x0, half, 0);
      for (let j = 0; j < 4; j++) normals.push(i % 2 ? 0.6 : -0.6, 0, 0.8);
      indices.push(b, b + 1, b + 2, b, b + 2, b + 3);
    }
    spec.meshes[0] = { ...spec.meshes[0], positions, normals, indices };
    spec.manifest.geometry.meshes[0].tris = indices.length / 3;
    return spec;
  };
  /** 一段：场景包的行（源帧号）、段内每帧的源帧号与种子；参考的 seed00、seed01 由核心照这一帧的设置出 */
  const segment = (name, { board, sourceFrames, frames, motionBlur }) => {
    const spec = striped(movingPack({ count: sourceFrames.length, board, camera: () => translate(0, 0, 3) }));
    spec.manifest.ext = { 'blender.sourceFrames': sourceFrames };
    writePack(path.join(packs, name), spec);
    frames.forEach(({ frame, seeds }, k) => {
      const ref = { ...REF, source: { k, frame }, resolution: [w, h], samples: 16, seeds, motionBlur };
      const dir = path.join(root, 'seq', name, `f${k}`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'ref.json'), JSON.stringify(ref));
      for (const [i, seed] of seeds.entries()) {
        const out = path.join(TMP, `e2e-${name}-${k}-${i}`);
        const req = renderRequest({ ref: { ...ref, seeds: [seed] } }, path.join(packs, name), sourceFrames.indexOf(frame), 8);
        const r = spawnSync(bin, ['render-pack', req.pack, '--frame', String(req.frame), '-o', path.join(out, 'o.png'), '--passes', out, '--spp', String(req.spp), '--width', String(w), '--height', String(h),
          '--no-denoise', '--presets', PRESETS, '--pixel-filter', 'box', '--filter-width', '1', '--clamp-direct', '0', '--clamp-indirect', '0', '--filter-glossy', '0',
          '--override', JSON.stringify(req.override), ...(motionBlur ? ['--shutter-angle', '180', '--shutter-samples', '8', '--shutter-position', 'center'] : [])],
        { encoding: 'utf8', env: { ...process.env, THREERT_SEED: String(seed) } });
        assert.equal(r.status, 0, r.stderr);
        const f32 = (n) => { const b = fs.readFileSync(path.join(out, n)); return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)); };
        const color = f32('color.f32'), albedo = f32('denoiseAlbedo.f32'), normal = f32('denoiseNormal.f32'), channels = {};
        for (const [c, j] of [['R', 0], ['G', 1], ['B', 2], ['A', 3]]) channels[`color.${c}`] = Float32Array.from({ length: w * h }, (_, p) => color[4 * p + j]);
        for (const [c, j] of [['R', 0], ['G', 1], ['B', 2]]) channels[`denoiseAlbedo.${c}`] = Float32Array.from({ length: w * h }, (_, p) => albedo[3 * p + j]);
        for (const [c, j] of [['X', 0], ['Y', 1], ['Z', 2]]) channels[`denoiseNormal.${c}`] = Float32Array.from({ length: w * h }, (_, p) => normal[3 * p + j]);
        fs.writeFileSync(path.join(dir, `seed0${i}.exr`), writeExr({ width: w, height: h, channels }));
      }
      // 收敛图只给对齐的地板用（只记不判）：这里拿 seed01 那张顶上
      fs.copyFileSync(path.join(dir, 'seed01.exr'), path.join(dir, 'converged.exr'));
    });
  };
  // 会动的：源帧 99..106，段内 100..105 六帧（比窗口多一帧），前后各多一帧；板匀速平移，每帧约 2 像素；每帧同一个种子
  segment('M', {
    board: (k) => translate(-0.3 + 0.06 * k, 0, 0), sourceFrames: Array.from({ length: 8 }, (_, k) => 99 + k), motionBlur: true,
    frames: Array.from({ length: 6 }, (_, k) => ({ frame: 100 + k, seeds: [0, 1] })),
  });
  // 不动的：场景包只有一行（源帧 500），段内 4 帧都是它，第 k 帧的种子是 16k、16k + 1
  segment('S', { board: () => IDENTITY, sourceFrames: [500], motionBlur: false, frames: Array.from({ length: 4 }, (_, k) => ({ frame: 500, seeds: [16 * k, 16 * k + 1] })) });
  const report = await runLevel7({ root, packs, segments: ['M', 'S'], determinism: [{ seg: 'M', count: 2 }, { seg: 'S', count: null }], steps: 8 });
  const [m, still] = report.segments;
  for (const s of [m, still]) {
    assert.equal(s.flicker.medianRatio, 1, JSON.stringify(s.flicker));
    assert.equal(s.flicker.p95Ratio, 1);
    assert.ok(s.flicker.validWindows > 0);
    assert.ok(s.negative.caught, JSON.stringify(s.negative));
    assert.ok(s.probes.length === 1 && s.probes[0].pass, JSON.stringify(s.probes));
  }
  assert.deepEqual([m.flicker.window, still.flicker.window], [WINDOW, 4]);
  assert.deepEqual([m.negative.kind, still.negative.kind, still.negative.frame], ['misalign', 'brightness', 2]);
  assert.ok(m.lead.pass && m.lead.firstRowRejected && !m.lead.previousRowSame && m.lead.differs, JSON.stringify(m.lead));
  assert.equal(still.lead, null);
  assert.deepEqual(report.determinism.map((d) => [d.seg, d.same, d.frames]), [['M', 2, 2], ['S', 4, 4]]);
  // 段名、帧数都不是正式的那一套：只当诊断
  assert.ok(m.problems.some((p) => /抽检帧/.test(p)));
  assert.equal(report.formal, false);
  assert.equal(report.ok, false);
});
