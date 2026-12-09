// 北冥 · 对拍阶梯第 2 级常量锚
// level0–6 其余对拍夹具已随 P2-S4b 清理，此处仅保留常量锚与回归集计数所需只读数据，
// 以兼容冻结 origin/main 的合并门，待 Phase 4 拆仓时统一迁移。
import fs from 'node:fs';

const readJson = (rel) => JSON.parse(fs.readFileSync(new URL(rel, import.meta.url), 'utf8'));

export const CYCLES = readJson('./cycles-furnace-metal.json');
export const PRINCIPLED = readJson('./cycles-furnace-principled.json');
export const PRINCIPLED_F0 = readJson('./cycles-furnace-principled-f0.json');
export const GATES = { furnaceRel: 5e-3, analyticRel: 2e-3, analyticSE: 3, analyticFloor: 2e-6 };
// 2026-12-08 两台都重记过：采样图案从各像素独立打乱（Sobol-Burley）换成 Cycles 的蓝噪声图案（SAMPLING_PATTERN_BLUE_NOISE_PURE），
// 读数随之换了一串噪声（苹果显卡 1.0004397 → 0.9994621，英伟达显卡 1.0004399 → 0.9994621，都仍在上游自己的 2% 门内；两台之间差 1.5e-8）
export const DIFFUSE = { tolerance: 1e-6, recorded: { 'Apple M5 Pro|Metal': 0.9994620736688375, 'NVIDIA GeForce RTX 5090|Vulkan': 0.9994620587676764 } };
