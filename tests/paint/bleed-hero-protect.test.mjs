// 溢色清除 hero 视角（idx=0）保护回归测试：主视角绝不被副视角溢色清除误删，副视角溢色照常清除。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import test from 'node:test';
import assert from 'node:assert/strict';
import { carveSilhouetteBleed, consolidateAtlasViews } from '../../engine/paint/consolidate.js';

function makePlaneGuide(width, height) {
  const n = width * height;
  const pos = new Float32Array(3 * n);
  const nrm = new Float32Array(3 * n);
  const label = new Uint32Array(n).fill(1);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      pos[3 * p] = x * 0.05;
      pos[3 * p + 1] = y * 0.05;
      pos[3 * p + 2] = 0;
      nrm[3 * p + 2] = 1;
    }
  }
  return { width, height, pos, nrm, label };
}

function makeView(guide, rgb, interiorVal) {
  const n = guide.width * guide.height;
  const rgba = new Float32Array(4 * n);
  const trust = new Float32Array(n).fill(1);
  const interior = new Float32Array(n).fill(interiorVal);
  for (let p = 0; p < n; p++) {
    rgba[4 * p] = rgb[0];
    rgba[4 * p + 1] = rgb[1];
    rgba[4 * p + 2] = rgb[2];
    rgba[4 * p + 3] = 1;
  }
  return { rgba, trust, interior };
}

test('carveSilhouetteBleed 启用 protectHero 时保护主视角 idx=0 不被清除，同时照常清除副视角轮廓溢色', () => {
  const guide = makePlaneGuide(8, 8);
  // idx=0 为主视角（处于轮廓边缘 interior=0.4，带鲜明主色）
  const hero = makeView(guide, [0.9, 0.2, 0.1], 0.4);
  // idx=1、idx=2 为清晰内部参考视角
  const clean1 = makeView(guide, [0.2, 0.2, 0.2], 1.0);
  const clean2 = makeView(guide, [0.22, 0.22, 0.22], 1.0);
  // idx=3 为带溢色的副视角（interior=0.3，应被清除）
  const badSecondary = makeView(guide, [0.1, 0.9, 0.1], 0.3);

  const out = carveSilhouetteBleed([hero, clean1, clean2, badSecondary], guide, { protectHero: true });
  assert.equal(out.views[0], hero, 'hero 视角 idx=0 必须原样保留不被复制清空');
  for (let p = 0; p < 64; p++) {
    assert.equal(out.views[0].trust[p], 1, 'hero 视角可信度不得归零');
    assert.equal(out.views[3].trust[p], 0, '非 hero 副视角溢色必须被清除');
  }
  assert.equal(out.observations, 64);

  // 默认兼容旧单测：不传 protectHero 时保持无特判清除
  const compat = carveSilhouetteBleed([hero, clean1, clean2], guide);
  assert.equal(compat.views[0].trust[0], 0);
});

test('consolidateAtlasViews 透传 protectHero=true，不会把主视角整片清空', () => {
  const guide = makePlaneGuide(8, 8);
  const hero = makeView(guide, [0.85, 0.25, 0.15], 0.4);
  const clean1 = makeView(guide, [0.2, 0.2, 0.2], 1.0);
  const clean2 = makeView(guide, [0.2, 0.2, 0.2], 1.0);
  const res = consolidateAtlasViews([hero, clean1, clean2], guide, { protectHero: true });
  assert.equal(res.bleed.observations, 0, '启用 protectHero 时不得清除主视角 idx=0');
});
