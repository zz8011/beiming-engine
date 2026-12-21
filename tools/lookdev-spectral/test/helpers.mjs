// 测试公用：确定性合成图与合法许可记录。
export const rec = (over = {}) => ({ id: 'rock-01', kind: 'pbr-asset', code_license: 'CC0-1.0', asset_or_weights_license: 'CC0-1.0', dep_model_licenses: ['none'], geo_restrictions: 'none', ...over });
export const tool = (over = {}) => ({ id: 'denoiser', kind: 'tool', code_license: 'Apache-2.0', asset_or_weights_license: 'Apache-2.0', dep_model_licenses: ['none'], geo_restrictions: 'none', ...over });

export function noise(width, height, seed = 7) {
  let a = seed;
  const luma = new Float64Array(width * height);
  for (let i = 0; i < luma.length; i++) { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; luma[i] = ((t ^ (t >>> 14)) >>> 0) / 4294967296; }
  return { width, height, luma };
}

export function blur(img, passes = 1) {
  let cur = Float64Array.from(img.luma);
  for (let p = 0; p < passes; p++) {
    const next = Float64Array.from(cur);
    for (let y = 1; y < img.height - 1; y++) for (let x = 1; x < img.width - 1; x++) {
      let s = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) s += cur[(y + dy) * img.width + x + dx];
      next[y * img.width + x] = s / 9;
    }
    cur = next;
  }
  return { width: img.width, height: img.height, luma: cur };
}

export const jitter = (img, amp) => ({ ...img, luma: img.luma.map((v, i) => v + amp * Math.sin(i * 1.7)) });

export const baseInput = (over = {}) => {
  const reference = noise(64, 64);
  return { render: jitter(reference, 0.01), reference, focusCrop: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 }, camera: { useDof: true, macroDofRequired: true }, endToEndSec: 7, licenseRecords: [rec(), tool()], referenceOnly: { criticScore: 8.1 }, ...over };
};
