// 合焦前景 Crop 高频频谱诊断与 DoF 保护闭环（In-Focus Hero Crop High-Frequency Spectral Energy Ratio / DoF-Preserving LookDev Guard）。
// 教训：关掉景深（use_dof=false）能让全帧高频能量"达标"，但那是靠抹掉虚化区造出来的假收敛；
// 频谱只在显式给出的合焦 Crop 上量，微距镜头一律不许为过检关景深。
import { auditRecords } from './license-audit.mjs';
import { fail, isNum } from './contract.mjs';

export const LIMITS = Object.freeze({ endToEndSec: 120, hfDevPct: 25, minCropSide: 8, maxCropSide: 1024, hfCutoff: 0.25 });

/** focusCrop → 像素矩形。全部分量 ≤ 1 视为归一化坐标，否则是像素；越界、零面积、NaN 一律拒收。 */
export function resolveCrop(crop, width, height) {
  if (!crop || typeof crop !== 'object') throw fail('focus-crop', '缺少 focusCrop：不允许对全帧量频谱凑指标');
  const { x, y, width: w, height: h } = crop;
  if (![x, y, w, h].every(isNum)) throw fail('focus-crop', 'focusCrop 的 x / y / width / height 必须是有限数');
  const norm = [x, y, w, h].every(v => v <= 1);
  const [sx, sy] = norm ? [width, height] : [1, 1];
  const x0 = Math.round(x * sx), y0 = Math.round(y * sy), x1 = Math.round((x + w) * sx), y1 = Math.round((y + h) * sy);
  if (x < 0 || y < 0 || w <= 0 || h <= 0 || x1 > width || y1 > height) throw fail('focus-crop', `focusCrop 越界或零面积（图 ${width}x${height}）`);
  if (x1 - x0 < LIMITS.minCropSide || y1 - y0 < LIMITS.minCropSide) throw fail('focus-crop', `focusCrop 小于 ${LIMITS.minCropSide}px，样本不足`);
  // 超大 Crop 取中心窗口，把 FFT 开销封顶；两张图取同一窗口，比值口径不变
  const cx = Math.max(0, (x1 - x0 - LIMITS.maxCropSide) >> 1), cy = Math.max(0, (y1 - y0 - LIMITS.maxCropSide) >> 1);
  return { x: x0 + cx, y: y0 + cy, w: Math.min(x1 - x0, LIMITS.maxCropSide), h: Math.min(y1 - y0, LIMITS.maxCropSide) };
}

export function cropLuma(img, r) {
  if (!img || !Number.isInteger(img.width) || !Number.isInteger(img.height) || img.width < 1 || img.height < 1 || !img.luma || img.luma.length !== img.width * img.height) throw fail('image', '图像必须是 { width, height, luma[width*height] }');
  const out = new Float64Array(r.w * r.h);
  for (let j = 0; j < r.h; j++) for (let i = 0; i < r.w; i++) {
    const v = img.luma[(r.y + j) * img.width + r.x + i];
    if (!isNum(v)) throw fail('image', '图像含非有限像素值');
    out[j * r.w + i] = v;
  }
  return out;
}

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len;
    for (let i = 0; i < n; i += len) for (let k = 0; k < len / 2; k++) {
      const c = Math.cos(ang * k), s = Math.sin(ang * k), a = i + k, b = a + len / 2;
      const tr = re[b] * c - im[b] * s, ti = re[b] * s + im[b] * c;
      re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
    }
  }
}

/** 汉宁窗 + 补零到 2 的幂 → 2D FFT → 径向频率 > hfCutoff（周期/像素）的功率占非 DC 总功率之比。 */
export function hfEnergyRatio(px, w, h, cutoff = LIMITS.hfCutoff) {
  const n = 2 ** Math.ceil(Math.log2(Math.max(w, h))), mean = px.reduce((s, v) => s + v, 0) / px.length;
  const re = new Float64Array(n * n), im = new Float64Array(n * n);
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
    const win = (0.5 - 0.5 * Math.cos(2 * Math.PI * (i + 0.5) / w)) * (0.5 - 0.5 * Math.cos(2 * Math.PI * (j + 0.5) / h));
    re[j * n + i] = (px[j * w + i] - mean) * win;
  }
  const rowR = new Float64Array(n), rowI = new Float64Array(n);
  for (let pass = 0; pass < 2; pass++) for (let a = 0; a < n; a++) {
    for (let b = 0; b < n; b++) { const idx = pass ? b * n + a : a * n + b; rowR[b] = re[idx]; rowI[b] = im[idx]; }
    fft(rowR, rowI);
    for (let b = 0; b < n; b++) { const idx = pass ? b * n + a : a * n + b; re[idx] = rowR[b]; im[idx] = rowI[b]; }
  }
  let hf = 0, total = 0;
  for (let v = 0; v < n; v++) for (let u = 0; u < n; u++) {
    if (!u && !v) continue;
    const fu = (u > n / 2 ? u - n : u) / n, fv = (v > n / 2 ? v - n : v) / n, p = re[v * n + u] ** 2 + im[v * n + u] ** 2;
    total += p;
    if (Math.hypot(fu, fv) > cutoff) hf += p;
  }
  return total > 0 ? hf / total : 0;
}

/** 4 邻域 Laplacian 在 Crop 内部像素上的方差（微肌理锐度）。 */
export function laplacianVariance(px, w, h) {
  let sum = 0, sq = 0, n = 0;
  for (let j = 1; j < h - 1; j++) for (let i = 1; i < w - 1; i++) {
    const l = px[j * w + i - 1] + px[j * w + i + 1] + px[(j - 1) * w + i] + px[(j + 1) * w + i] - 4 * px[j * w + i];
    sum += l; sq += l * l; n++;
  }
  return n ? sq / n - (sum / n) ** 2 : 0;
}

/** 按 hfEnergyDevPct 的符号给有界微调：偏软（负）加强 Bump / Displacement / UV 密度并降 Roughness，偏锐（正）反向；|dev| 越大步长越大，单步封顶 ±0.35。 */
export function suggestAdjustments(hfEnergyDevPct, tolerancePct = 5) {
  if (!isNum(hfEnergyDevPct)) throw fail('suggest', 'hfEnergyDevPct 必须是有限数');
  if (Math.abs(hfEnergyDevPct) <= tolerancePct) return { converged: true, bump: 0, displacement: 0, roughness: 0, uvScale: 0 };
  const g = -Math.sign(hfEnergyDevPct) * Math.min(Math.abs(hfEnergyDevPct) / 100, 1) * 0.35;
  const r = v => Number(v.toFixed(4));
  return { converged: false, bump: r(g), displacement: r(g * 0.6), roughness: r(-g * 0.5), uvScale: r(g * 0.4) };
}

/** 评估一次 LookDev。缺任何必过栏输入、缺合焦 Crop、微距关景深过检都抛契约错误（fail-closed）；参考栏只原样带出，不参与 allPassed。 */
export function evaluateLookdev(input) {
  const inp = input && typeof input === 'object' ? input : {};
  const { render, reference, referenceOnly } = inp;
  const camera = inp.camera ?? {};
  if (!render || !reference || !isNum(inp.endToEndSec) || !Array.isArray(inp.licenseRecords)) throw fail('missing-must-pass', '缺少必过栏输入（render / reference / endToEndSec / licenseRecords）；只有参考栏不能出报告');
  if (typeof camera !== 'object' || Array.isArray(camera) || typeof camera.useDof !== 'boolean') throw fail('missing-must-pass', 'camera 必须是对象且 camera.useDof 显式给出布尔值');
  const defeatsDof = inp.disableDofForSpectral === true || camera.useDof === false;
  if (defeatsDof && camera.macroDofRequired === true) throw fail('dof-disabled', '微距镜头要求保留景深：禁止为凑频谱关闭 DoF，请改在合焦 Crop 上评估');
  const refOnly = referenceOnly ?? {};
  if (typeof refOnly !== 'object' || Array.isArray(refOnly) || ['endToEndSec', 'hfEnergyDevPct', 'licenseAuditPassed', 'dofPreserved', 'allPassed'].some(k => k in refOnly)) throw fail('column-mix', 'referenceOnly 不得出现必过栏字段');
  if (render.width !== reference.width || render.height !== reference.height) throw fail('image', '渲染图与参考图尺寸必须一致');
  const rect = resolveCrop(inp.focusCrop, render.width, render.height);
  const r = cropLuma(render, rect), t = cropLuma(reference, rect);
  const hfR = hfEnergyRatio(r, rect.w, rect.h), hfT = hfEnergyRatio(t, rect.w, rect.h), lapT = laplacianVariance(t, rect.w, rect.h);
  if (!(hfT > 0) || !(lapT > 0)) throw fail('zero-samples', '参考图合焦 Crop 没有高频能量（0 有效样本），无法判定');
  const hfEnergyDevPct = Number((((hfR - hfT) / hfT) * 100).toFixed(4));
  const audit = auditRecords(inp.licenseRecords);
  const mustPass = {
    endToEndSec: inp.endToEndSec, hfEnergyDevPct, licenseAuditPassed: audit.passed, dofPreserved: !defeatsDof,
    allPassed: inp.endToEndSec >= 0 && inp.endToEndSec <= LIMITS.endToEndSec && Math.abs(hfEnergyDevPct) < LIMITS.hfDevPct && audit.passed === true && !defeatsDof,
  };
  return {
    schemaVersion: 1, mustPass, referenceOnly: isNum(refOnly.criticScore) ? { criticScore: refOnly.criticScore } : {},
    diagnostics: { cropPx: rect, samples: rect.w * rect.h, hfRatioRender: hfR, hfRatioReference: hfT, laplacianVarRatio: Number((laplacianVariance(r, rect.w, rect.h) / lapT).toFixed(4)), licensesAudited: audit.audited, licenseFailures: audit.failures },
    suggestion: suggestAdjustments(hfEnergyDevPct),
  };
}
