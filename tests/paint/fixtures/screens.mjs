// 绘制测试夹具：画面几何的处理器替身，复用投射测试的光线求交读回（已按 GL 行序写附件）。
//   cpuScreens(mesh) → async (view, W, H) => readScreenGeometry 形状的画面几何。
import { readScreenGeometry } from '../../../engine/paint/atlas-project.js';
import { cpuReadback } from '../../engine/lib/atlas-scenes.mjs';

export function cpuScreens(mesh) {
  return async (view, W, H) => {
    const { att0, att1 } = cpuReadback(mesh, view, W, H);
    return readScreenGeometry(att0, att1, W, H);
  };
}
