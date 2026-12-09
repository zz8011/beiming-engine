// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// 做法参考 pascalorg/editor@470a4857:packages/viewer/src/lib/backdrop.ts:19-35

// 无色调映射平面底板合成：2D 海报/字幕底板走 NoToneMapping 原色保真，3D 前景走指定 AgX/ACES 色调映射后按 alpha 合成。

export function flatBackdropOutput({ THREE, TSL }, { background, foreground, alpha, toneMapping, outputColorSpace }) {
  if (!THREE || !TSL) throw new TypeError('flatBackdropOutput 需要 { THREE, TSL }');
  if (background === undefined || foreground === undefined || alpha === undefined) {
    throw new TypeError('flatBackdropOutput 需要 background、foreground 与 alpha 节点');
  }
  const { renderOutput, vec4, mix } = TSL;
  const bg = renderOutput(vec4(background, 1), THREE.NoToneMapping, outputColorSpace).rgb;
  const fg = renderOutput(vec4(foreground, 1), toneMapping, outputColorSpace).rgb;
  return vec4(mix(bg, fg, alpha), 1);
}
