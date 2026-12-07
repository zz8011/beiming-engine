// 北冥 · 对拍阶梯第 2 级常量锚
// level0–6 其余对拍夹具已随 P2-S4b 清理，此处仅保留常量锚与回归集计数所需只读数据，
// 以兼容冻结 origin/main 的合并门，待 Phase 4 拆仓时统一迁移。
import fs from 'node:fs';

const readJson = (rel) => JSON.parse(fs.readFileSync(new URL(rel, import.meta.url), 'utf8'));

export const CYCLES = readJson('./cycles-furnace-metal.json');
export const PRINCIPLED = readJson('./cycles-furnace-principled.json');
export const PRINCIPLED_F0 = readJson('./cycles-furnace-principled-f0.json');
export const GATES = { furnaceRel: 5e-3, analyticRel: 2e-3, analyticSE: 3, analyticFloor: 2e-6 };
