#!/usr/bin/env node
// 北冥 · 对拍阶梯第 7 级：运动镜头序列。诊断工具，还没登记成门槛（GATES.md 里没有这一级）；阈值照对拍阶梯第 7 级的初始门，写在 GATE。
// 每段 48 帧，核心对标准答案机（Cycles 5.2.3）每帧一张 1024 spp 的带噪图（seed00.exr），看降噪之后时间上闪不闪，再抽几帧看单帧对不对。
//   参考根目录：seq/<段>/f<帧>/{seed00.exr, seed01.exr, converged.exr, ref.json}。ref.json 记这一帧的设置（分辨率、spp、种子、像素滤镜、
//   反弹、夹取、滤光泽、是否开运动模糊与快门角）与它在源场景里是第几帧（source.frame，冻结的静止段每帧都是同一帧）。
//   场景包：<场景包目录>/<段>/pack.json。ext 的 blender.sourceFrames 列出每一行是源场景的第几帧，参考那一帧在哪一行照它找。开快门的段
//   前后各多导一帧，段首那一帧以帧为中心的快门窗口取得到镜头开始前的那段（核心直接出帧，不经出片链，出片链在镜头第一帧截窗口的那条
//   规矩碰不到这里）。场景包可以带快门里的子帧行（场景包契约 3.8 `frames.shutter`，导出时开 shutterStates），带了的窗口照它插值。
// 每一帧：
//   核心照 ref.json 的设置出 spp 个样本、带出层（color、depth、objectId、motion、降噪特征），种子照参考（ref.seeds[0]，seed00 用的那个），
//   开运动模糊的帧快门以帧为中心（Cycles 的默认位置），快门里取 --shutter-samples 个时刻。同一个常驻 core-render serve 出整段。
//   对齐用相邻两整帧之间的位移：开快门的帧另出一张不开快门、每像素一个样本的辅助层，取它的 motion（输出通道契约 5.6：快门角为 0 时
//   motion 是这个点在下一帧的屏幕位置减这一帧的）。开着快门的 motion 是快门两端的位移除以快门时长，只拿来比确定性。
//   降噪：核心与参考的带噪颜色都喂给同一个 core-render denoise（编进的 OIDN，与 Cycles 同版本；处理器、accurate 预过滤），喂之前照
//   Cycles 渲染缓冲的行序上下翻过来、出来再翻回去，两边一样。
// 闪烁（每段一个读数）：窗口逐像素时间标准差。窗口在运动段是 WINDOW 帧，在静止段是整段（阶梯：静止的镜头换种子连出 48 帧，算每像素的
//   时间标准差）。以每一帧 t 为锚（到倒数第 W 帧），锚帧的像素 p 沿位移一帧一帧推到 t + W − 1（第二步起在上一步的落点上双线性取位移）；
//   每一步四个邻点都在画面里、编号都等于锚点的编号、透明度都 ≥ MASK.alpha、深度相对上一步变化 ≤ MASK.depthJump，W 帧都对得上的才算一个
//   窗口。掩码两边共用、全照核心的层。每一边在这 W 个位置（锚帧取像素本身，之后双线性）取降噪后的亮度（Rec.709），算样本标准差（除以
//   W − 1）；一段里所有窗口的中位数与 95 分位，核心对参考取比值，比值照 GATE 判。分位数用对数直方图求（每倍频 HIST_BINS 格，相对误差
//   约 1%）。参考的收敛图（converged.exr）同样降噪、同样对齐算一遍，记作对齐的地板（只记不判）：内容几乎没有噪声，剩下的是双线性取样与
//   运动模糊形状逐帧变化带来的差，两边都有；读数贴近地板时比值主要由它定。
// 单帧：每段抽 PROBE 里那几帧，核心降噪前的颜色对参考 seed00 的 HDR-FLIP 平均 ≤ k × 地板（地板是参考 seed00 对 seed01，k 照阈值文件，
//   和第 3、5 级同一个门）。
// 负对照（判得出才算数：同一份窗口上照常算时过门，换成负对照后有有效的窗口、两个比值有限，并且越过 GATE）：
//   运动段，错位：核心一侧沿位移推出去的轨迹每帧再挪 MISALIGN（窗口第 j 帧挪 j 倍；挪过去的点不看掩码，四个邻点要都在画面里，有一帧
//   出画的窗口不算），参考一侧照常。同一份窗口里核心照常沿位移取一份（照常的那一读数，要过门）、错位取一份（要越过 GATE）。
//   挪多少：门要查得出每帧 1 像素的错位。像素滤镜是 1 像素宽的盒子，每帧错开 1 像素就是错开一整个滤镜宽，5 帧窗口累计 4 像素，纹理和
//   边明显游移。缓推段前 6 帧上，中位数比随错位一路涨：每帧 0.25、0.5、1、2 像素时是 2.02、2.80、3.83、4.97（门 1.2），1 像素离门
//   有三倍的余量；参考收敛图（几乎没有噪声）同样错开 1 像素，中位数涨到 4.52 倍，涨的是画面内容错开，不是噪声换了取法。往哪挪：沿对角线，
//   横的、竖的边都错开（同样挪 1 像素，只沿 x 挪是 3.38）。窗口就是正式读数的那些（去掉错位后出画的），不再只挑有纹理或边缘的：
//   只挑那些时 1 像素只到 1.31/1.16，贴着门。原来的位移置零（核心一侧在锚点像素上原地取）错开的量就是物体自己的位移，缓推镜头大部分像素一帧挪不到 1 像素；
//   每帧同一个种子、噪声钉在屏幕上，原地取的噪声每帧是同一个值，反倒比沿位移取更稳，只挑有纹理或边缘的窗口也判不出（1.08/0.94）。
//   静止段，亮度扰动：核心降噪后中间那一帧（48 帧时是第 24 帧）的亮度乘 PERTURB_GAIN 再算闪烁，参考一侧照常；照常的那一读数就是正式
//   闪烁读数。
// 确定性：--determinism 点名的段（段名或「段名:帧数」，帧数默认整段），另起一个 serve 进程把这些帧再渲一遍，逐帧比 color.f32 与 motion.f32
//   （开快门的那一份）的 SHA-256。
// 段首窗口：开快门的段另渲两帧——场景包第一行开快门必须被拒（那一行之前没有行）；场景包抄一份、段首那一帧快门在帧起点之前那一段插值
//   要用的关键时刻（leadKeys：没有子帧行时是前一行；带子帧行的包是这一帧偏移为负的子帧行，窗口比导出时的快门宽时还有前一帧偏移为正的
//   子帧行或前一行）冻成段首那一帧的状态
//   （frozenLead），段首那一帧的颜色必须和原包的不同，说明窗口用到了镜头开始前的状态；这些关键时刻本来就一样（参考在镜次开头把时间
//   夹住了）时只记下。带子帧行的包第一行的窗口有它自己的子帧行盖着，不查被拒。
// 渲染之前：读齐各段的参考帧，哪一帧的 seeds[0] 不是 32 位无符号整数就报错（不拿缺省种子顶）；核对各段是不是 FORMAL.segments 登记
//   的那一段（源帧范围、快门角），对不上的这一轮只当诊断。
// 正式结论（report.ok）还要齐：登记的三段都判了且都对得上登记、每段正好 FORMAL.frames 帧且帧号从 0 起连续、抽检帧都在（段内的问题见
//   segmentProblems）、FORMAL.determinism 点名的帧数都比过；不齐的一轮只当诊断（report.formal 为 false）。
//   node beiming/sources/core/chassis/level7.mjs --root <参考根目录> --packs <场景包目录> [--segments A,B,D] [--determinism D,A:8]
//       [--shutter-samples 64] [--launcher gpu-slot] [--keep] [--out 报告.json]
// 中间层写在 out/chassis/level7/ 下这一轮自己建的目录里，跑完只删这一个目录（--keep 留下）。
// 退出码：0 全部过；4 有一项不过或不齐；3 缺工具链、参考或场景包；2 用法错误。
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { CliError, defineCommand, isMain, runCli } from '../../../kernel/cli.mjs';
import { readExr } from '../../../../core/comp/exr.mjs';
import { floorGate } from '../../../verify/floorgate.mjs';
import { hdrFlip } from '../../../verify/hdrflip.mjs';
import { OUT, PRESETS, buildOidnRenderer, buildRenderer, missing } from './build.mjs';
import { MATCH } from './harness.mjs';

const REF_FILTER = ['--pixel-filter', 'box', '--filter-width', '1'];

const WORK = path.join(OUT, 'level7');
/** 对拍阶梯第 7 级的初始门：核心对参考的闪烁中位数比、95 分位比的上限 */
export const GATE = { median: 1.2, p95: 1.5 };
/** 共用掩码：深度相对变化上限、透明度下限 */
export const MASK = { depthJump: 0.05, alpha: 0.99 };
/** 运动段逐像素时间标准差的窗口帧数（静止段取整段） */
export const WINDOW = 5;
/** 静止段负对照：核心降噪后中间那一帧的亮度乘这个数 */
export const PERTURB_GAIN = 1.05;
/** 运动段负对照：核心一侧沿位移的轨迹每帧再挪这么多像素（[x 向右, y 向下]，窗口第 j 帧挪 j 倍），参考一侧照常；长 1 像素、沿对角线，理由见文件头 */
export const MISALIGN = [Math.SQRT1_2, Math.SQRT1_2];
/** 每段抽检单帧的帧号（段内第几帧） */
export const PROBE = [0, 24, 47];
/** 正式结论要齐的：三段、每段帧数、确定性要比的帧数 */
/** 正式结论要齐的：登记的三段（源帧起点；快门角 0 是不开快门的静止段，每帧都是这一个源帧，否则源帧从起点逐帧加 1）、每段帧数、确定性要比的帧数 */
export const FORMAL = {
  segments: { A: { source: 720, shutterAngle: 180 }, B: { source: 192, shutterAngle: 180 }, D: { source: 720, shutterAngle: 0 } },
  frames: 48, determinism: { D: 48, A: 8 },
};
const isU32 = (v) => Number.isInteger(v) && v >= 0 && v <= 0xffffffff;
export const HIST_BINS = 64;
const HIST_MIN = -48, HIST_MAX = 24;
const DEFAULT_STEPS = 64;

const sha = (buf) => createHash('sha256').update(buf).digest('hex');
const readF32 = (file) => { const b = fs.readFileSync(file); return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)); };
const readU32 = (file) => { const b = fs.readFileSync(file); return new Uint32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)); };
const lum = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/** 对数直方图：非负数，0 单独计；quantile(q) 在格内按对数线性插值 */
export class LogHist {
  constructor(bins = HIST_BINS) { this.bins = bins; this.counts = new Float64Array((HIST_MAX - HIST_MIN) * bins); this.zero = 0; this.n = 0; }
  add(v) {
    this.n++;
    if (!(v > 0)) { this.zero++; return; }
    const at = Math.floor((Math.log2(v) - HIST_MIN) * this.bins);
    this.counts[Math.min(Math.max(at, 0), this.counts.length - 1)]++;
  }
  quantile(q) {
    if (!this.n) return null;
    let want = q * this.n;
    if (want <= this.zero) return 0;
    want -= this.zero;
    for (let i = 0; i < this.counts.length; i++) {
      if (want <= this.counts[i]) return 2 ** (HIST_MIN + (i + want / this.counts[i]) / this.bins);
      want -= this.counts[i];
    }
    return 2 ** HIST_MAX;
  }
}

/**
 * 一段的窗口逐像素时间标准差，记进每一边的直方图，返回 { valid: 有效的窗口数, negative: 其中记进负对照的窗口数 }。frameAt(j) 给第 j 帧核心的
 * { alpha, id, depth, motion }（w × h，行从上到下；motion 每像素两个数，是到下一整帧的位移，像素，原点左上、y 向下）与各边降噪后的亮度
 * （键名照 sides[].key）；n 是帧数，window 是窗口帧数（至少 2）。negative（运动段负对照用）给了时，有效窗口另记进 negative.sides 各自的
 * 直方图（键名要在 sides 里）：给了 shift（[x, y]，像素）的一边在沿位移推出去的轨迹上每帧再挪 shift（窗口第 j 帧挪 j 倍）双线性取，挪过去
 * 的点不看掩码、只要四个邻点都在画面里，有一帧出画的窗口这几边都不记；没给 shift 的一边取 sides 里同键名那一边沿位移的那一份。
 */
export function windowStats(frameAt, n, { w, h, window: W = WINDOW, sides, negative = null }) {
  if (!(Number.isInteger(W) && W >= 2)) throw new Error(`窗口至少 2 帧：${W}`);
  const al = MASK.alpha, jump = MASK.depthJump, cache = new Map(), vals = sides.map(() => new Float64Array(W));
  const extra = (negative?.sides ?? []).map((s) => ({ ...s, at: sides.findIndex((t) => t.key === s.key), vals: new Float64Array(W) }));
  if (extra.some((s) => s.at < 0)) throw new Error('negative.sides 的键名要在 sides 里');
  // 沿位移推出去的轨迹：窗口第 j 帧的落点
  const tu = new Float64Array(W), tv = new Float64Array(W);
  const std = (a) => {
    let mean = 0, ss = 0;
    for (let j = 0; j < W; j++) mean += a[j];
    mean /= W;
    for (let j = 0; j < W; j++) ss += (a[j] - mean) ** 2;
    return Math.sqrt(ss / (W - 1));
  };
  const get = (j) => {
    if (!cache.has(j)) {
      cache.set(j, frameAt(j));
      for (const k of [...cache.keys()]) if (k < j - W) cache.delete(k);
    }
    return cache.get(j);
  };
  let valid = 0, nNeg = 0;
  for (let t = 0; t + W <= n; t++) {
    const fr = Array.from({ length: W }, (_, j) => get(t + j)), a = fr[0];
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x, id = a.id[i];
        if (!(a.alpha[i] >= al) || id === 0) continue;
        for (let s = 0; s < sides.length; s++) vals[s][0] = a[sides[s].key][i];
        let u = x, v = y, d = a.depth[i], ok = true;
        tu[0] = x; tv[0] = y;
        // 上一步落点的四个邻点与权重（第一步从像素本身出发）
        let i00 = i, i10 = i, i01 = i, i11 = i, w00 = 1, w10 = 0, w01 = 0, w11 = 0;
        for (let j = 1; j < W; j++) {
          const m = fr[j - 1].motion;
          u += m[2 * i00] * w00 + m[2 * i10] * w10 + m[2 * i01] * w01 + m[2 * i11] * w11;
          v += m[2 * i00 + 1] * w00 + m[2 * i10 + 1] * w10 + m[2 * i01 + 1] * w01 + m[2 * i11 + 1] * w11;
          tu[j] = u; tv[j] = v;
          const x0 = Math.floor(u), y0 = Math.floor(v);
          if (!(x0 >= 0 && y0 >= 0 && x0 + 1 < w && y0 + 1 < h)) { ok = false; break; }
          const b = fr[j], fx = u - x0, fy = v - y0;
          i00 = y0 * w + x0; i10 = i00 + 1; i01 = i00 + w; i11 = i01 + 1;
          if (b.id[i00] !== id || b.id[i10] !== id || b.id[i01] !== id || b.id[i11] !== id) { ok = false; break; }
          if (!(b.alpha[i00] >= al && b.alpha[i10] >= al && b.alpha[i01] >= al && b.alpha[i11] >= al)) { ok = false; break; }
          w00 = (1 - fx) * (1 - fy); w10 = fx * (1 - fy); w01 = (1 - fx) * fy; w11 = fx * fy;
          const bd = b.depth, dn = bd[i00] * w00 + bd[i10] * w10 + bd[i01] * w01 + bd[i11] * w11;
          if (!(Math.abs(dn - d) <= jump * d)) { ok = false; break; }
          d = dn;
          for (let s = 0; s < sides.length; s++) {
            const yb = b[sides[s].key];
            vals[s][j] = yb[i00] * w00 + yb[i10] * w10 + yb[i01] * w01 + yb[i11] * w11;
          }
        }
        if (!ok) continue;
        valid++;
        for (let s = 0; s < sides.length; s++) sides[s].hist.add(std(vals[s]));
        if (!extra.length) continue;
        let inFrame = true;
        for (const s of extra) {
          if (!s.shift) continue;
          const [sx, sy] = s.shift, sv = s.vals;
          sv[0] = a[s.key][i];
          for (let j = 1; j < W && inFrame; j++) {
            const pu = tu[j] + j * sx, pv = tv[j] + j * sy, x0 = Math.floor(pu), y0 = Math.floor(pv);
            if (!(x0 >= 0 && y0 >= 0 && x0 + 1 < w && y0 + 1 < h)) { inFrame = false; break; }
            const fx = pu - x0, fy = pv - y0, k = y0 * w + x0, yb = fr[j][s.key];
            sv[j] = yb[k] * ((1 - fx) * (1 - fy)) + yb[k + 1] * (fx * (1 - fy)) + yb[k + w] * ((1 - fx) * fy) + yb[k + w + 1] * (fx * fy);
          }
          if (!inFrame) break;
        }
        if (!inFrame) continue;
        nNeg++;
        for (const s of extra) s.hist.add(std(s.shift ? s.vals : vals[s.at]));
      }
    }
  }
  return { valid, negative: nNeg };
}

/** 一段的闪烁读数与判定：core、ref 各是 LogHist，floor（对齐的地板）只记 */
export function flickerVerdict(core, ref, floor = null) {
  const c = { median: core.quantile(0.5), p95: core.quantile(0.95) }, r = { median: ref.quantile(0.5), p95: ref.quantile(0.95) };
  const ratio = (x, y) => (x === null || y === null ? null : y > 0 ? x / y : x > 0 ? Infinity : 1);
  const medianRatio = ratio(c.median, r.median), p95Ratio = ratio(c.p95, r.p95);
  return {
    core: c, ref: r, ...(floor ? { floor: { median: floor.quantile(0.5), p95: floor.quantile(0.95) } } : {}), samples: core.n, medianRatio, p95Ratio,
    pass: medianRatio !== null && p95Ratio !== null && medianRatio <= GATE.median && p95Ratio <= GATE.p95,
  };
}

/** 负对照判得出：同一份窗口上照常算时过门（base.pass），换成负对照后有有效的窗口、两个比值都有限，并且至少一个越过 GATE */
export const negativeCaught = (v) => v.base?.pass === true && v.validWindows > 0 && Number.isFinite(v.medianRatio) && Number.isFinite(v.p95Ratio) && (v.medianRatio > GATE.median || v.p95Ratio > GATE.p95);

/** 上下翻：n 分量一像素 */
export function flipRows(src, w, h, n) {
  const out = new Float32Array(src.length), row = w * n;
  for (let y = 0; y < h; y++) out.set(src.subarray(y * row, (y + 1) * row), (h - 1 - y) * row);
  return out;
}

/** 参考根目录里一段的帧：[{ k, frame, dir, ref }]，按 k 排 */
export function segmentFrames(root, seg) {
  const dir = path.join(root, 'seq', seg);
  if (!fs.existsSync(dir)) throw missing(`参考根目录里没有 seq/${seg}`);
  const frames = fs.readdirSync(dir).filter((d) => fs.existsSync(path.join(dir, d, 'ref.json'))).map((d) => {
    const ref = JSON.parse(fs.readFileSync(path.join(dir, d, 'ref.json'), 'utf8'));
    return { k: ref.source?.k, frame: ref.source?.frame, dir: path.join(dir, d), ref };
  });
  if (frames.some((f) => !Number.isInteger(f.k) || !Number.isInteger(f.frame))) throw new Error(`seq/${seg} 里有 ref.json 缺 source.k 或 source.frame`);
  const bad = frames.find((f) => !isU32(f.ref.seeds?.[0]));
  if (bad) throw new Error(`seq/${seg} 第 ${bad.k} 帧的 ref.json 没给有效的种子：seeds[0] 要是 32 位无符号整数，是 ${JSON.stringify(bad.ref.seeds?.[0])}`);
  return frames.sort((a, b) => a.k - b.k);
}

/** 一段是不是登记的那一段：源帧范围与快门角对得上（渲染之前核对）；返回对不上的（空就是对得上） */
export function formalSegmentProblems(seg, frames) {
  const want = FORMAL.segments[seg];
  if (!want) return [`${seg} 不是登记的段（${Object.keys(FORMAL.segments).join('、')}）`];
  const out = [], count = (pred, what) => { const hit = frames.filter(pred); if (hit.length) out.push(`${hit.length} 帧${what}（第一处是第 ${hit[0].k} 帧）`); };
  count((f) => f.frame !== want.source + (want.shutterAngle ? f.k : 0), `源帧对不上登记的（${want.shutterAngle ? `从 ${want.source} 起逐帧加 1` : `每帧都是 ${want.source}`}）`);
  count((f) => (f.ref.motionBlur ? f.ref.shutterAngleDeg : 0) !== want.shutterAngle, `快门角不是登记的 ${want.shutterAngle} 度`);
  return out;
}

/**
 * 一段帧齐不齐：帧号从 0 起连续、不重复，抽检帧都在，每帧分辨率一样，各帧开不开快门一致；运动段源帧号逐帧加 1，静止段每帧同一个
 * 源帧、各帧种子都不同。返回问题清单（空就是齐）
 */
export function segmentProblems(frames) {
  const out = [];
  frames.forEach((f, i) => { if (f.k !== i) out.push(`第 ${i} 个参考帧的 k 是 ${f.k}，帧号要从 0 起连续、不重复`); });
  for (const k of PROBE) if (!frames.some((f) => f.k === k)) out.push(`抽检帧第 ${k} 帧不在`);
  const res = frames.map((f) => String(f.ref.resolution));
  if (new Set(res).size > 1) out.push(`各帧分辨率不一样：${[...new Set(res)].join('、')}`);
  const blur = new Set(frames.map((f) => Boolean(f.ref.motionBlur)));
  if (blur.size > 1) out.push('有的帧开快门、有的不开');
  else if (blur.has(true)) {
    if (frames.some((f, i) => f.frame !== frames[0].frame + i)) out.push('运动段的源帧号要逐帧加 1');
  } else if (frames.length) {
    if (frames.some((f) => f.frame !== frames[0].frame)) out.push('静止段每帧要是同一个源帧');
    if (new Set(frames.map((f) => f.ref.seeds?.[0])).size !== frames.length) out.push('静止段各帧的种子要都不同');
  }
  return out;
}

/** 参考这一帧在场景包里是哪一行（ext.blender.sourceFrames） */
export function packRow(pack, frame) {
  const rows = pack.ext?.['blender.sourceFrames'];
  if (!Array.isArray(rows)) throw new Error(`场景包 ${pack.id} 没有 ext.blender.sourceFrames，对不上参考的帧号`);
  const at = rows.indexOf(frame);
  if (at < 0) throw new Error(`场景包 ${pack.id} 里没有源场景第 ${frame} 帧`);
  return at;
}

/** 核心这一帧的 serve 请求（不含 out、passes）；position 换快门位置（负对照用） */
export function renderRequest(f, packDir, packIndex, steps, position = 'center') {
  const r = f.ref, c = r.clamp ?? { direct: 0, indirect: 0 };
  if (r.pixelFilter && r.pixelFilter !== 'box') throw new Error(`参考的像素滤镜是 ${r.pixelFilter}，核心这里只照盒式出`);
  const [, filter, , width] = REF_FILTER;
  return {
    op: 'render-pack', pack: packDir, frame: packIndex, width: r.resolution[0], height: r.resolution[1], spp: r.samples, seed: r.seeds[0], denoise: false,
    pixelFilter: filter, filterWidth: Number(width), clampDirect: c.direct, clampIndirect: c.indirect, filterGlossy: r.filterGlossy ?? 0,
    override: { native: MATCH(r) },
    ...(r.motionBlur ? { shutterAngle: r.shutterAngleDeg, shutterSamples: steps, shutterPosition: position } : {}),
    // 参考关了焦散（Cycles 的 caustics_reflective、caustics_refractive）就照着关
    ...(r.caustics ? { causticsReflective: r.caustics.reflective !== false, causticsRefractive: r.caustics.refractive !== false } : {}),
  };
}

/** 同一帧不开快门、每像素一个样本的请求：只要它的辅助层（motion 是到下一整帧的位移） */
export function alignRequest(req) {
  const { shutterAngle: _a, shutterSamples: _s, shutterPosition: _p, ...rest } = req;
  return { ...rest, spp: 1 };
}

/** 常驻 core-render serve：send(请求) → 回应；close() */
export async function startServe(bin, launcher = null) {
  const cmd = launcher ? [launcher, bin] : [bin];
  const child = spawn(cmd[0], [...cmd.slice(1), 'serve', '--presets', PRESETS], { stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const hello = await lines.next();
  if (hello.done) throw new Error('core-render serve 没起来');
  let id = 1;
  return {
    async send(req) {
      child.stdin.write(`${JSON.stringify({ id: id++, ...req })}\n`);
      const line = await lines.next();
      if (line.done) throw new Error('core-render serve 中途退出');
      return JSON.parse(line.value);
    },
    async close() { child.stdin.end(); await new Promise((ok) => child.on('close', ok)); },
  };
}

/** 一张带噪的 RGB 加两层降噪特征喂给 core-render denoise（行序照 Cycles 翻过来），返回降噪后的亮度 */
export function denoiseY(bin, work, { w, h, rgb, albedo, normal }) {
  const f = (name, a) => { const p = path.join(work, `${name}.f32`); fs.writeFileSync(p, new Uint8Array(flipRows(a, w, h, 3).buffer)); return p; };
  const out = path.join(work, 'denoised.f32');
  const r = spawnSync(bin, ['denoise', '--width', String(w), '--height', String(h), '--color', f('color', rgb), '--albedo', f('albedo', albedo), '--normal', f('normal', normal),
    '-o', out, '--device', 'cpu', '--prefilter', 'accurate'], { encoding: 'utf8', maxBuffer: 1 << 24 });
  if (r.status !== 0) throw new Error(`core-render denoise 失败：${r.stderr.trim().split('\n').at(-1)}`);
  const d = flipRows(readF32(out), w, h, 3), y = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) y[i] = lum(d[3 * i], d[3 * i + 1], d[3 * i + 2]);
  return y;
}

const rgbOf = (rgba, n) => { const o = new Float32Array(3 * n); for (let i = 0; i < n; i++) { o[3 * i] = rgba[4 * i]; o[3 * i + 1] = rgba[4 * i + 1]; o[3 * i + 2] = rgba[4 * i + 2]; } return o; };
const exrRgb = (e, layer, comps = 'RGB') => { const n = e.width * e.height, o = new Float32Array(3 * n), ch = [...comps].map((c) => e.channels[`${layer}.${c}`]); if (ch.some((c) => !c)) throw new Error(`参考的 EXR 里没有 ${layer} 层`); for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) o[3 * i + k] = ch[k][i]; return o; };
const flipOf = (w, h, a, b) => hdrFlip({ width: w, height: h, data: a, channels: 3 }, { width: w, height: h, data: b, channels: 3 }).value;
/** 读参考的一张 EXR，宽高要和设置的一样（像素总数一样、宽高对调的也拦） */
function refExr(f, name, [w, h]) {
  const e = readExr(fs.readFileSync(path.join(f.dir, name)));
  if (e.width !== w || e.height !== h) throw new Error(`${path.basename(f.dir)}/${name} 是 ${e.width}×${e.height}，设置是 ${w}×${h}`);
  return e;
}
/** 单帧门：value 对 floor 照第 3、5 级的地板门判 */
function probeGate(value, floor) {
  try { return floorGate({ pack: { floor: { rerunBitExact: true, seedVsSeedPsnr: 0, seedVsSeedFlipMean: Math.min(floor, 1) } }, value: Math.min(value, 1) }); } catch (e) { return { status: 'fail', reason: e.message }; }
}

/** 核心读快门窗口端点时吸到子帧行上的容差（帧），同 pack.rs 的 KEY_SLACK */
const KEY_SLACK = 1e-6;

/**
 * 第 idx 行那一帧快门在帧起点之前那一段（[open, 0)，open 是快门打开的时刻相对帧起点的帧数）插值要用的关键时刻，照核心 pack.rs 的
 * keys 与 moment_rows：整帧行与子帧行按时刻排，相邻帧的子帧行与这一帧的落在同一刻时留这一帧的；从不晚于 open 的最后一个起，到帧起点
 * 之前为止（窗口端点在最早的子帧行之前不到 KEY_SLACK 的算落在它上面）。[{ t, row, j }]，j 是子帧偏移的下标，整帧行没有 j。
 * 从帧起点打开的是空的
 */
export function leadKeys(pack, idx, open) {
  if (!(open < 0)) return [];
  const offsets = pack.frames.shutter?.offsets ?? [], sub = (row, base, keep) => offsets.flatMap((o, j) => (keep(o) ? [{ t: base + o, row, j }] : []));
  const keys = [...(idx > 0 ? [{ t: -1, row: idx - 1 }, ...sub(idx - 1, -1, (o) => o > 0)] : []), ...sub(idx, 0, () => true), { t: 0, row: idx }]
    .sort((a, b) => a.t - b.t || (a.row !== idx) - (b.row !== idx)).filter((x, i, all) => i === 0 || x.t !== all[i - 1].t);
  const first = keys[0], t = open < first.t && first.t - open <= KEY_SLACK && first.j !== undefined ? first.t : open;
  return keys.slice(Math.max(keys.findLastIndex((x) => x.t <= t), 0)).filter((x) => x.t < 0);
}

/**
 * 场景包抄一份、段首那一帧（第 idx 行，默认第二行）快门在帧起点之前那一段插值要用的关键时刻（leadKeys；open 是快门打开的时刻相对帧起点
 * 的帧数，默认以帧为中心 180 度）冻成第 idx 行的整帧状态，返回新目录与 same（冻了也渲不出两样：这些关键时刻本来就和第 idx 行一样，
 * 或者相邻两个里有一个是被隐藏的实例行，核心在那一段取第 idx 行的）。只动实例与相机（核心在快门里只插值这两样，灯与景深取第 idx
 * 行的）：整帧行整行换；子帧行（场景包契约 3.8）的每一列照字段名从整帧表取（整帧相机表还可能带 focusDist、fstop，列的次序不定）。
 * 窗口外的行不动：动了也渲不出两样，却会让 same 记成变了。窗口没伸到帧起点之前（从帧起点打开）的什么都不动，same 是 true
 */
export function frozenLead(packDir, dest, idx = 1, open = -0.25) {
  fs.rmSync(dest, { recursive: true, force: true });
  fs.cpSync(packDir, dest, { recursive: true });
  const pack = JSON.parse(fs.readFileSync(path.join(dest, 'pack.json'), 'utf8')), root = fs.realpathSync(dest);
  const used = leadKeys(pack, idx, open);
  if (!used.length) return { dir: dest, same: true };
  const read = (spec) => {
    const file = path.join(dest, spec.file), dir = fs.realpathSync(path.dirname(file));
    if (dir !== root && !dir.startsWith(root + path.sep)) throw new Error(`逐帧表 ${spec.file} 不在副本目录里，不改`);
    return { file, data: readF32(file) };
  };
  // 抄过来的表可能是指回原包的符号链接：先删掉链接本身再写新文件，不写穿到原包
  const write = ({ file, data }) => { fs.rmSync(file); fs.writeFileSync(file, new Uint8Array(data.buffer)); };
  // 一条记录（实例表是一个实例，相机表是一帧）里各列的起点：mat16 占 16 个数，别的 1 个
  const columns = (fields) => { let n = 0; const start = {}; for (const f of fields) { start[f] = n; n += f === 'mat16' ? 16 : 1; } return { start, width: n }; };
  const sub = pack.frames.shutter, m = sub?.offsets.length ?? 0;
  let same = true;
  for (const t of ['instances', 'camera']) {
    const whole = read(pack.frames[t]), table = sub ? read(sub[t]) : null, fields = sub ? sub[t].fields : t === 'camera' ? ['mat16', 'fovY'] : ['mat16'];
    const [cw, cs] = [pack.frames[t].fields, fields].map(columns), rowW = whole.data.length / pack.frames[t].shape[0], n = rowW / cw.width;
    const subAt = (x, r) => ((x.row * m + x.j) * n + r) * cs.width;
    // 第 r 条记录在关键时刻 x 的插值的那几列，按 fields 排
    const state = (x, r) => {
      if (x.j !== undefined) return table.data.slice(subAt(x, r), subAt(x, r) + cs.width);
      const out = new Float32Array(cs.width);
      for (const f of fields) out.set(whole.data.subarray(x.row * rowW + r * cw.width + cw.start[f], x.row * rowW + r * cw.width + cw.start[f] + (f === 'mat16' ? 16 : 1)), cs.start[f]);
      return out;
    };
    // 左上 3×3 全 0 的实例行是被隐藏的（pack.rs hidden）：相邻两个关键时刻有一个是，核心那一段取第 idx 行的（instance_at）
    const hidden = (a) => t === 'instances' && [0, 1, 2, 4, 5, 6, 8, 9, 10].every((i) => a[i] === 0);
    const chain = [...used, { t: 0, row: idx }];
    for (let r = 0; r < n; r++) {
      const target = state({ row: idx }, r), at = (x) => state(x, r), eq = (a) => a.every((v, i) => v === target[i]);
      for (let i = 1; i < chain.length; i++) {
        const [a, b] = [at(chain[i - 1]), at(chain[i])];
        if (!hidden(a) && !hidden(b) && !(eq(a) && eq(b))) same = false;
      }
    }
    for (const x of used) {
      if (x.j === undefined) whole.data.copyWithin(x.row * rowW, idx * rowW, (idx + 1) * rowW);
      else for (let r = 0; r < n; r++) table.data.set(state({ row: idx }, r), subAt(x, r));
    }
    write(whole);
    if (table) write(table);
  }
  return { dir: dest, same };
}

/**
 * 一段的闪烁读数与负对照（渲染之后的那一半，runSegment 与测试共用）。load(j) 给第 j 帧的层（见 windowStats；各边的键名是 coreY、refY、
 * baseY），n 是帧数。运动段（moving）窗口 WINDOW 帧，负对照是核心一侧错位 MISALIGN；静止段窗口是整段，负对照是中间那一帧亮度乘 PERTURB_GAIN
 */
export function segmentFlicker(load, n, { w, h, moving }) {
  const window = moving ? WINDOW : n;
  const coreHist = new LogHist(), refHist = new LogHist(), baseHist = new LogHist(), negCore = new LogHist(), negRef = new LogHist(), negAligned = new LogHist();
  // 错位的负对照与正式读数同一遍算：同一份窗口里核心照常沿位移取一份、错位取一份，参考沿位移取
  const neg = moving ? { sides: [{ key: 'coreY', hist: negAligned }, { key: 'coreY', hist: negCore, shift: MISALIGN }, { key: 'refY', hist: negRef }] } : null;
  const stats = windowStats(load, n, { w, h, window, sides: [{ key: 'coreY', hist: coreHist }, { key: 'refY', hist: refHist }, { key: 'baseY', hist: baseHist }], negative: neg });
  const flicker = { ...flickerVerdict(coreHist, refHist, baseHist), window, validWindows: stats.valid };
  const pick = ({ medianRatio, p95Ratio, pass }) => ({ medianRatio, p95Ratio, pass });
  let negative;
  if (moving) {
    negative = { kind: 'misalign', shift: MISALIGN, base: pick(flickerVerdict(negAligned, negRef)), ...flickerVerdict(negCore, negRef), validWindows: stats.negative };
  } else {
    // 亮度扰动只换核心一侧，参考一侧用上面那一份；照常的那一读数就是正式闪烁读数（同一份窗口）
    const at = Math.floor(n / 2), bumped = (j) => { const x = load(j); return j === at ? { ...x, coreY: x.coreY.map((v) => v * PERTURB_GAIN) } : x; };
    const s = windowStats(bumped, n, { w, h, window, sides: [{ key: 'coreY', hist: negCore }] });
    negative = { kind: 'brightness', frame: at, gain: PERTURB_GAIN, base: pick(flicker), ...flickerVerdict(negCore, refHist), validWindows: s.valid };
  }
  negative.caught = negativeCaught(negative);
  return { flicker, negative };
}

/** 一段：渲、降噪、存闪烁要的层，单帧抽检、负对照、段首窗口；返回读数 */
async function runSegment({ seg, frames, formalIssues, packs, run, serve, oidnBin, steps, log }) {
  const packDir = path.join(packs, seg);
  if (!fs.existsSync(path.join(packDir, 'pack.json'))) throw missing(`场景包目录里没有 ${seg}/pack.json`);
  const pack = JSON.parse(fs.readFileSync(path.join(packDir, 'pack.json'), 'utf8'));
  const problems = segmentProblems(frames), work = path.join(run, seg);
  fs.mkdirSync(work, { recursive: true });
  const moving = frames.some((f) => f.ref.motionBlur);
  const hashes = [], probes = [], kept = [];
  for (const f of frames) {
    const req = renderRequest(f, packDir, packRow(pack, f.frame), steps), [w, h] = f.ref.resolution, n = w * h;
    const dir = path.join(work, `f${f.k}`), passes = path.join(dir, 'passes');
    fs.mkdirSync(dir, { recursive: true });
    const t0 = Date.now();
    const res = await serve.send({ ...req, out: path.join(dir, 'o.png'), passes });
    if (!res.ok) throw new Error(`${seg} 第 ${f.k} 帧 render-pack 失败：${JSON.stringify(res.error ?? res)}`);
    const color = fs.readFileSync(path.join(passes, 'color.f32'));
    hashes.push({ k: f.k, color: sha(color), motion: sha(fs.readFileSync(path.join(passes, 'motion.f32'))) });
    let motion = readF32(path.join(passes, 'motion.f32'));
    if (f.ref.motionBlur) {
      const align = path.join(dir, 'align');
      const a = await serve.send({ ...alignRequest(req), out: path.join(align, 'o.png'), passes: align });
      if (!a.ok) throw new Error(`${seg} 第 ${f.k} 帧取整帧位移的 render-pack 失败：${JSON.stringify(a.error ?? a)}`);
      motion = readF32(path.join(align, 'motion.f32'));
      fs.rmSync(align, { recursive: true, force: true });
    }
    const rgba = new Float32Array(color.buffer.slice(color.byteOffset, color.byteOffset + color.byteLength)), rgb = rgbOf(rgba, n);
    const coreY = denoiseY(oidnBin, dir, { w, h, rgb, albedo: readF32(path.join(passes, 'denoiseAlbedo.f32')), normal: readF32(path.join(passes, 'denoiseNormal.f32')) });
    const e0 = refExr(f, 'seed00.exr', [w, h]), refRgb = exrRgb(e0, 'color');
    const refY = denoiseY(oidnBin, dir, { w, h, rgb: refRgb, albedo: exrRgb(e0, 'denoiseAlbedo'), normal: exrRgb(e0, 'denoiseNormal', 'XYZ') });
    const ec = refExr(f, 'converged.exr', [w, h]);
    const baseY = denoiseY(oidnBin, dir, { w, h, rgb: exrRgb(ec, 'color'), albedo: exrRgb(ec, 'denoiseAlbedo'), normal: exrRgb(ec, 'denoiseNormal', 'XYZ') });
    const alpha = new Float32Array(n);
    for (let i = 0; i < n; i++) alpha[i] = rgba[4 * i + 3];
    // 闪烁要的层存成小文件，出层目录当场删掉（一帧 1080p 的出层上百兆）
    const keep = { coreY, refY, baseY, alpha, id: readU32(path.join(passes, 'objectId.u32')), depth: readF32(path.join(passes, 'depth.f32')), motion };
    for (const [k, a] of Object.entries(keep)) fs.writeFileSync(path.join(dir, `${k}.bin`), new Uint8Array(a.buffer));
    if (PROBE.includes(f.k)) {
      const floor = flipOf(w, h, refRgb, exrRgb(refExr(f, 'seed01.exr', [w, h]), 'color')), value = flipOf(w, h, refRgb, rgb), gate = probeGate(value, floor);
      probes.push({ k: f.k, value, floor, threshold: gate.threshold ?? null, pass: gate.status === 'pass' });
    }
    fs.rmSync(passes, { recursive: true, force: true });
    kept.push({ k: f.k, dir, w, h, shutter: res.stats?.shutter ?? null });
    log(`${seg} 第 ${f.k} 帧（源第 ${f.frame} 帧）${((Date.now() - t0) / 1000).toFixed(1)} 秒`);
  }
  const load = (j) => {
    const x = kept[j], g = (k, T) => { const b = fs.readFileSync(path.join(x.dir, `${k}.bin`)); return new T(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)); };
    return { coreY: g('coreY', Float32Array), refY: g('refY', Float32Array), baseY: g('baseY', Float32Array), alpha: g('alpha', Float32Array), id: g('id', Uint32Array), depth: g('depth', Float32Array), motion: g('motion', Float32Array) };
  };
  const { flicker, negative } = segmentFlicker(load, kept.length, { w: kept[0].w, h: kept[0].h, moving });
  let lead = null;
  if (moving) {
    // 段首窗口：场景包第一行开快门必须被拒；段首那一帧快门打开之前的状态冻成它自己的之后（frozenLead）段首那一帧必须变（本来一样时
    // 只记下）。带子帧行的包第一行自己的子帧行就盖得住窗口，不查被拒（firstRowRejected 记 null）
    const f = frames[0], idx = packRow(pack, f.frame), subRows = Boolean(pack.frames.shutter);
    const before = subRows ? null : await serve.send({ ...renderRequest(f, packDir, 0, steps), out: path.join(work, 'lead-0.png'), passes: path.join(work, 'lead-0') });
    // 快门打开的时刻相对帧起点（帧），同核心 ShutterPosition::open（快门角按 32 位浮点读）
    const req = renderRequest(f, packDir, idx, steps), w = Math.fround(req.shutterAngle) / 360;
    const frozen = frozenLead(packDir, path.join(work, 'lead-pack'), idx, { start: 0, center: -w / 2, end: -w }[req.shutterPosition]);
    const changed = await serve.send({ ...renderRequest(f, frozen.dir, idx, steps), out: path.join(work, 'lead.png'), passes: path.join(work, 'lead') });
    if (!changed.ok) throw new Error(`${seg} 段首冻结前一行的那一帧 render-pack 失败：${JSON.stringify(changed.error ?? changed)}`);
    const differs = sha(fs.readFileSync(path.join(work, 'lead', 'color.f32'))) !== hashes[0].color;
    const firstRowRejected = subRows ? null : !before.ok && before.error?.code === 'usage.bad-argument' && before.error?.at === 'frame';
    lead = { packRow: idx, firstRowRejected, previousRowSame: frozen.same, differs, shutter: kept[0].shutter, pass: firstRowRejected !== false && (frozen.same || differs) };
    for (const d of ['lead', 'lead-0', 'lead-pack']) fs.rmSync(path.join(work, d), { recursive: true, force: true });
  }
  const ok = problems.length === 0 && flicker.pass && probes.every((p) => p.pass) && negative.caught && (!lead || lead.pass);
  return {
    seg, frames: frames.length, problems, formalIssues, moving, flicker, probes, negative, lead, ok,
    hashes, requests: frames.map((f) => ({ f, idx: packRow(pack, f.frame) })), packDir,
  };
}

/** 确定性：另起一个 serve 把点名的帧再渲一遍，逐帧比 color 与 motion 的 SHA-256 */
async function rerun({ segment, count, run, serve, steps }) {
  const rows = [];
  for (const { f, idx } of segment.requests.slice(0, count)) {
    const dir = path.join(run, `${segment.seg}-again`, `f${f.k}`);
    const res = await serve.send({ ...renderRequest(f, segment.packDir, idx, steps), out: path.join(dir, 'o.png'), passes: dir });
    if (!res.ok) throw new Error(`${segment.seg} 第 ${f.k} 帧复跑失败：${JSON.stringify(res.error ?? res)}`);
    const first = segment.hashes.find((h) => h.k === f.k), color = sha(fs.readFileSync(path.join(dir, 'color.f32'))), motion = sha(fs.readFileSync(path.join(dir, 'motion.f32')));
    rows.push({ k: f.k, color: color === first.color, motion: motion === first.motion });
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return { seg: segment.seg, frames: rows.length, same: rows.filter((r) => r.color && r.motion).length, rows };
}

export function parseDeterminism(spec) {
  return (spec ?? '').split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
    const [seg, n] = s.split(':');
    if (n !== undefined && !(Number.isInteger(Number(n)) && Number(n) > 0)) throw new CliError('usage.bad-argument', `--determinism 的帧数要是正整数：${s}`);
    return { seg, count: n === undefined ? null : Number(n) };
  });
}

/** 正式结论齐不齐：返回缺的（空就是齐） */
export function formalGaps(segments, determinism) {
  const gaps = [];
  for (const s of Object.keys(FORMAL.segments)) {
    const r = segments.find((x) => x.seg === s);
    if (!r) { gaps.push(`没判 ${s} 段`); continue; }
    if (r.frames !== FORMAL.frames) gaps.push(`${s} 段是 ${r.frames} 帧，要 ${FORMAL.frames} 帧`);
    if (r.problems.length) gaps.push(`${s} 段不齐：${r.problems.join('；')}`);
    if (r.formalIssues.length) gaps.push(`${s} 段对不上登记：${r.formalIssues.join('；')}`);
  }
  for (const [s, n] of Object.entries(FORMAL.determinism)) {
    const d = determinism.find((x) => x.seg === s);
    if (!d || d.frames < n) gaps.push(`${s} 段确定性要比至少 ${n} 帧，比了 ${d?.frames ?? 0} 帧`);
  }
  return gaps;
}

export async function runLevel7({ root, packs, segments = Object.keys(FORMAL.segments), determinism = parseDeterminism('D,A:8'), steps = DEFAULT_STEPS, launcher = null, keep = false, log = () => {} }) {
  if (!root || !fs.existsSync(root)) throw missing(`参考根目录 ${root ?? '（没给）'} 不在`);
  if (!packs || !fs.existsSync(packs)) throw missing(`场景包目录 ${packs ?? '（没给）'} 不在`);
  // 渲染之前：读齐各段的参考帧（种子不合格在这里就报错），核对各段是不是登记的那一段（对不上只当诊断）
  const plan = segments.map((seg) => { const frames = segmentFrames(root, seg); return { seg, frames, formalIssues: formalSegmentProblems(seg, frames) }; });
  for (const p of plan) if (p.formalIssues.length) log(`${p.seg} 段对不上登记，这一轮只当诊断：${p.formalIssues.join('；')}`);
  const renderBin = buildRenderer().bin, oidnBin = buildOidnRenderer().bin;
  fs.mkdirSync(WORK, { recursive: true });
  // 这一轮自己的目录：跑完只删它，参考与场景包放在哪里都不会被删
  const run = fs.mkdtempSync(path.join(WORK, 'run-'));
  const rows = [], twice = [];
  try {
    const serve = await startServe(renderBin, launcher);
    try {
      for (const p of plan) rows.push(await runSegment({ ...p, packs, run, serve, oidnBin, steps, log }));
    } finally {
      await serve.close();
    }
    if (determinism.length) {
      const again = await startServe(renderBin, launcher);
      try {
        for (const d of determinism) {
          const segment = rows.find((r) => r.seg === d.seg);
          if (!segment) throw new CliError('usage.bad-argument', `--determinism 点名的段 ${d.seg} 不在 --segments 里`);
          twice.push(await rerun({ segment, count: d.count ?? segment.frames, run, serve: again, steps }));
        }
      } finally {
        await again.close();
      }
    }
  } finally {
    if (!keep) fs.rmSync(run, { recursive: true, force: true });
  }
  const report = {
    format: 'core-level7/0.2', gate: GATE, mask: MASK, window: WINDOW, probe: PROBE, shutterSamples: steps,
    segments: rows.map(({ requests: _r, packDir: _p, hashes: _h, ...r }) => r),
    determinism: twice.map((d) => ({ ...d, ok: d.same === d.frames })),
    ...(keep ? { work: run } : {}),
  };
  report.gaps = formalGaps(report.segments, report.determinism);
  report.formal = report.gaps.length === 0;
  report.ok = report.formal && report.segments.every((s) => s.ok) && report.determinism.every((d) => d.ok);
  return report;
}

export const command = defineCommand({
  name: 'chassis-level7',
  summary: '对拍阶梯第 7 级：运动镜头序列。三段各 48 帧，降噪后按核心的整帧位移对齐算窗口逐像素时间标准差、抽帧单帧判，配负对照，同种子两遍逐位比',
  usage: ['node beiming/sources/core/chassis/level7.mjs --root <参考根目录> --packs <场景包目录> [--segments A,B,D] [--determinism D,A:8] [--shutter-samples 64] [--launcher gpu-slot] [--keep] [--out 报告.json]'],
  options: {
    root: { type: 'string', arg: '<目录>', describe: '参考根目录（seq/<段>/f<帧>/）' },
    packs: { type: 'string', arg: '<目录>', describe: '场景包目录（<段>/pack.json）' },
    segments: { type: 'string', arg: '<段,…>', describe: '判哪几段（默认 A,B,D）' },
    determinism: { type: 'string', arg: '<段[:帧数],…>', describe: '另起进程再渲一遍、逐帧比 SHA-256 的段（默认 D,A:8）' },
    'shutter-samples': { type: 'string', arg: '<n>', describe: `开快门的帧快门里取几个时刻（默认 ${DEFAULT_STEPS}）` },
    launcher: { type: 'string', arg: '<命令>', describe: '起 core-render serve 时套在前面的命令（例如显卡名额 gpu-slot）' },
    keep: { type: 'boolean', describe: '留下这一轮的中间层（目录写在报告的 work 里）' },
    out: { type: 'string', arg: '<文件>', describe: '报告写到哪里（默认 out/chassis/level7-report.json）' },
  },
  exitCodes: { 0: '全部过', 2: '用法错误', 3: '缺工具链、参考或场景包', 4: '有一项不过或不齐' },
  async run(ctx) {
    const steps = Number(ctx.opts['shutter-samples'] ?? DEFAULT_STEPS);
    if (!(Number.isInteger(steps) && steps > 0)) throw new CliError('usage.bad-argument', `--shutter-samples 要是正整数：${ctx.opts['shutter-samples']}`);
    let report;
    try {
      report = await runLevel7({
        root: ctx.opts.root, packs: ctx.opts.packs, segments: (ctx.opts.segments ?? Object.keys(FORMAL.segments).join(',')).split(',').map((s) => s.trim()).filter(Boolean),
        determinism: parseDeterminism(ctx.opts.determinism ?? 'D,A:8'), steps, launcher: ctx.opts.launcher ?? null, keep: Boolean(ctx.opts.keep), log: (s) => ctx.log.info(s),
      });
    } catch (e) {
      if (e.missing) throw new CliError('env.chassis-toolchain', `缺：${e.missing}`, '参考序列与场景包由标准答案机一侧出，不在仓库里；要 cargo、编进 OIDN 的构建与能跑 wgpu 的显卡');
      throw e;
    }
    const file = path.resolve(ctx.opts.out ?? path.join(OUT, 'level7-report.json'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
    const x = (v) => (v === null || v === undefined ? '—' : v.toExponential(3));
    for (const s of report.segments) {
      const f = s.flicker;
      ctx.out(`${s.ok ? '✓' : '✗'} ${s.seg}（${s.frames} 帧，窗口 ${f.window} 帧，有效窗口 ${f.validWindows}）闪烁中位数 ${x(f.core.median)}/${x(f.ref.median)} = ${f.medianRatio?.toFixed(3)}（≤ ${GATE.median}）  95 分位 ${x(f.core.p95)}/${x(f.ref.p95)} = ${f.p95Ratio?.toFixed(3)}（≤ ${GATE.p95}）  对齐地板 ${x(f.floor?.median)}/${x(f.floor?.p95)}（只记）`);
      for (const p of s.problems) ctx.out(`    ✗ 不齐：${p}`);
      for (const p of s.probes) ctx.out(`    ${p.pass ? '✓' : '✗'} 单帧第 ${p.k} 帧 HDR-FLIP ${x(p.value)}，门 ${x(p.threshold)}（地板 ${x(p.floor)}）`);
      const neg = s.negative, what = neg.kind === 'misalign' ? `核心一侧沿位移的轨迹每帧再挪 (${neg.shift.map((v) => +v.toFixed(3)).join(', ')}) 像素` : `第 ${neg.frame} 帧亮度乘 ${neg.gain}`;
      ctx.out(`    ${neg.caught ? '✓' : '✗'} 负对照（${what}，有效窗口 ${neg.validWindows}）：照常 ${neg.base.medianRatio?.toFixed(3)}/${neg.base.p95Ratio?.toFixed(3)}${neg.base.pass ? '过' : '不过'}，换上之后 ${neg.medianRatio?.toFixed(3)}/${neg.p95Ratio?.toFixed(3)}${neg.caught ? '，由过变不过' : '，没判出来'}`);
      if (s.lead) ctx.out(`    ${s.lead.pass ? '✓' : '✗'} 段首窗口：场景包第一行开快门${s.lead.firstRowRejected === null ? '不查（快门里有子帧行）' : s.lead.firstRowRejected ? '被拒' : '没被拒'}；快门打开之前的状态${s.lead.previousRowSame ? '与段首同一状态（镜次从这一帧开始，只记）' : `换掉后段首那一帧${s.lead.differs ? '变了' : '没变'}`}`);
    }
    for (const d of report.determinism) ctx.out(`${d.ok ? '✓' : '✗'} 确定性 ${d.seg}：${d.same}/${d.frames} 帧 color 与 motion 两遍逐位相同`);
    for (const g of report.gaps) ctx.out(`✗ 不齐（只当诊断）：${g}`);
    ctx.out(`报告：${file}`);
    return { data: report, outputs: [{ path: file, kind: 'report' }], ...(!report.ok && { error: { code: 'contract.chassis-level7', message: report.formal ? '第 7 级有不过的项' : '第 7 级这一轮不齐，只当诊断', hint: `明细见 ${file}` } }) };
  },
});

if (isMain(import.meta.url)) await runCli(command);
