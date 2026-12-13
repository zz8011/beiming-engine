// 示例插件：不用显卡的最小渲染后端。每帧出一张横向渐变，颜色随帧号转一圈；同一帧每次渲染逐字节相同。
// 只用 JavaScript 自带的东西，不 import 北冥的任何文件：外部插件就该这样写。
// SPDX-License-Identifier: MIT

/** 帧号 → 左右两端的颜色（0..255）。48 帧转一圈。 */
function endColors(frame) {
  const t = (frame % 48) / 48;
  const wave = (phase) => Math.round(127.5 + 127.5 * Math.sin(2 * Math.PI * (t + phase)));
  return [[wave(0), wave(1 / 3), wave(2 / 3)], [wave(0.5), wave(0.5 + 1 / 3), wave(0.5 + 2 / 3)]];
}

/** 北冥启动时调用；manifest 是校验过的 plugin.json。返回的后端标识必须等于清单的 backendId。 */
export function createRenderBackend({ manifest } = {}) {
  return {
    id: manifest?.backendId ?? 'ext.solid-color',
    deviceClass: 'cpu',
    capabilities: { aov: [], sceneQuery: [] },
    /** 每个镜头开一次；shot.output.size 是这次要出的宽高（试渲时是缩小后的）。 */
    async open(shot) {
      const [width, height] = shot.output.size;
      return {
        async renderFrame(frame) {
          const [left, right] = endColors(frame);
          const pixels = new Uint8Array(width * height * 4);
          for (let x = 0; x < width; x++) {
            const k = width === 1 ? 0 : x / (width - 1);
            const rgb = left.map((c, i) => Math.round(c + (right[i] - c) * k));
            for (let y = 0; y < height; y++) pixels.set([rgb[0], rgb[1], rgb[2], 255], (y * width + x) * 4);
          }
          return { frame, width, height, colorSpace: 'srgb', format: 'rgba8', pixels };
        },
        async close() {},
      };
    },
  };
}
