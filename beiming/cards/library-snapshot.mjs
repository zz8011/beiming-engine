// 共享的卡库快照、版本常量与纯 JS 解析式 AgX 查找表：供 sources/three 与 api/runtime 共用，避免下层反向依赖 api。
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const BEIMING = join(HERE, '..');

// 求值核与契约集的版本：kernel/eval 和契约目录没有导出版本常量，这里照卡文件验证记录里写的版本（0.1.0）
export const KERNEL_EVAL_VERSION = '0.1.0';
export const CONTRACTS_VERSION = '0.1.0';
export const THREE_VERSION = '0.187.0';

/** 读 beiming/cards 下的全部卡：{ 卡名: { card, dir（相对 beiming/）, files: { 相对路径: 字节 } } } */
export function loadCardLibrary() {
  const root = join(BEIMING, 'cards');
  const out = {};
  for (const p of readdirSync(root, { recursive: true }).filter((x) => String(x).endsWith('card.json')).sort()) {
    const abs = join(root, dirname(String(p)));
    const card = JSON.parse(readFileSync(join(abs, 'card.json'), 'utf8'));
    const files = {};
    for (const e of readdirSync(abs, { recursive: true, withFileTypes: true })) {
      if (e.isFile()) files[relative(abs, join(e.parentPath, e.name)).split(sep).join('/')] = readFileSync(join(e.parentPath, e.name));
    }
    out[card.id] = { card, dir: relative(BEIMING, abs).split(sep).join('/'), files };
  }
  return out;
}

/** 纯 JS 确定性解析式 AgX 对数整形三维查找表（无 Blender 裸机环境兜底，输入已在 SHAPER 对数域 [0, 1]）。 */
export function analyticAgxCube(gridSize = 33) {
  const curve = (t) => {
    const x = Math.min(1, Math.max(0, t));
    const x2 = x * x;
    const x4 = x2 * x2;
    return Math.min(1, Math.max(0, 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232));
  };
  const step = 1 / (gridSize - 1);
  const table = Array.from({ length: gridSize }, (_, i) => curve(i * step).toFixed(6));
  const lines = ['TITLE "agx-mhc"', `LUT_3D_SIZE ${gridSize}`, 'DOMAIN_MIN 0.0 0.0 0.0', 'DOMAIN_MAX 1.0 1.0 1.0'];
  for (let b = 0; b < gridSize; b++) {
    for (let g = 0; g < gridSize; g++) {
      for (let r = 0; r < gridSize; r++) lines.push(`${table[r]} ${table[g]} ${table[b]}`);
    }
  }
  return `${lines.join('\n')}\n`;
}
