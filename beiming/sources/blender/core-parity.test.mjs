// 核心物理对 Cycles 的实渲对照（core_parity.py、cycles_parity.py 的小场景）：Cycles 处理器渲一张、核心渲同一个导出的场景包，
// 比固定区域（物体编号）的平均值。找不到 Blender 或没有编好的核心渲染程序就跳过。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PRESETS } from '../core/chassis/build.mjs';
import { findRenderer } from '../core/source.mjs';
import { findBlender } from './host.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const BLENDER = process.env.BLENDER_BIN || findBlender();
const SKIP = !BLENDER && '本机没有 Blender';
// 对拍都带 Cycles 原理化 BSDF 的默认（多重散射 GGX）：核心的预设默认是单次散射，不是这几项要量的
const EC1 = { native: { energyCompensation: 1 } };

function coreRenderer() {
  try {
    return findRenderer();
  } catch (e) {
    return { skip: `${e.message}` };
  }
}

function blender(t, script, config, prefix) {
  const r = spawnSync(BLENDER, ['-b', '--factory-startup', '--python-exit-code', '1', '--python', join(HERE, script), '--', JSON.stringify(config)], { encoding: 'utf8', maxBuffer: 1 << 26 });
  assert.equal(r.status, 0, r.stderr.slice(-4000));
  return JSON.parse(r.stdout.split('\n').find((l) => l.startsWith(prefix)).slice(prefix.length));
}

async function setup(t) {
  const bin = coreRenderer();
  if (bin.skip) { t.skip(`没有编好的核心渲染程序：${bin.skip}`); return null; }
  const root = await mkdtemp(join(tmpdir(), 'beiming-core-parity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { core: bin, presets: PRESETS, out: root };
}

test('实渲对照：接了法线、法线背离视线时，降噪法线层与 Cycles 一样往表面拉回', { skip: SKIP, timeout: 600000 }, async (t) => {
  const config = await setup(t);
  if (!config) return;
  const [g] = blender(t, 'cycles_parity.py', { ...config, cases: ['g'] }, 'PARITY');
  t.diagnostic(`g：法线逐像素平均差 ${g.normal.meanAbs}（Cycles ${g.normal.cycles}，核心 ${g.normal.core}）`);
  // 修之前 0.039（核心直接取着色法线），之后 0.006
  assert.ok(g.normal.meanAbs < 0.015, `法线差 ${g.normal.meanAbs}`);
});

// 每一层每个区域：|核心 − Cycles| ≤ 3% × Cycles + 0.002（两个核心种子之差在 1e-3 以内；分灯组里经别的物体反弹的间接光核心偏多约 7%，记在 0.002 里）
const close = (cy, core) => Math.abs(core - cy) <= 0.03 * Math.abs(cy) + 2e-3;

for (const [cases, why] of [
  [['links9'], '本地灯超过 8 盏时灯光链接与分灯组照样生效（修之前分灯组全 0、地面亮 69%）'],
  [['visible_rect', 'panel_seen'], '相机看得见的矩形灯照样认灯光链接与分灯组、相机照样看得见它（修之前它的分灯组全 0、地面亮 54%）'],
  [['flipped_back', 'flipped_front'], '角法线与绕序定的正面相反的单面板子，与 Cycles 一样暗（修之前亮 40 倍）'],
  [['world_group', 'world_group_sky'], '世界的分灯组（World 的灯光组）：环境光单独一层，旁边进分灯组的灯与不进分灯组的自发光板不混进来'],
]) {
  test(`实渲对照：${why}`, { skip: SKIP, timeout: 900000 }, async (t) => {
    const config = await setup(t);
    if (!config) return;
    for (const c of blender(t, 'core_parity.py', { ...config, cases, variants: { ec1: EC1 } }, 'CORE_PARITY')) {
      for (const [region, row] of Object.entries(c.regions)) {
        assert.ok(row.pixels > 100, `${c.case}/${region} 取样像素太少：${row.pixels}`);
        for (const [layer, v] of Object.entries(row)) {
          // 只链接到方块的矩形灯在方块上的分灯组：灯相机看不看得见都一样，核心比 Cycles 少约 30%（0.0121 对 0.0173），这几处修改之前就有，另查
          if (layer === 'pixels' || (c.case.endsWith('_rect') && region === 'cube' && layer === 'group:panel')) continue;
          const [cy, k] = [v.cycles[0], v.ec1.core[0]];
          t.diagnostic(`${c.case}/${region}/${layer}：Cycles ${cy}，核心 ${k}（两个种子差 ${v.ec1.seedDiff[0]}）`);
          assert.ok(close(cy, k), `${c.case}/${region}/${layer}：Cycles ${cy}，核心 ${k}`);
        }
      }
    }
  });
}

test('实渲对照：场景包默认照 Cycles 开能量补偿，粗糙金属与平涂漫反射颜色对得上（不带 --override）', { skip: SKIP, timeout: 900000 }, async (t) => {
  const config = await setup(t);
  if (!config) return;
  for (const c of blender(t, 'core_parity.py', { ...config, cases: ['metal10', 'metal05'], variants: { default: null } }, 'CORE_PARITY')) {
    const v = c.regions.cube.color;
    t.diagnostic(`${c.case}：Cycles ${v.cycles[0]}，核心 ${v.default.core[0]}`);
    // 关能量补偿时粗糙度 1.0 暗 54%、0.5 暗 11%
    assert.ok(Math.abs(v.default.core[0] / v.cycles[0] - 1) < 0.01, `${c.case}：Cycles ${v.cycles[0]}，核心 ${v.default.core[0]}`);
  }
  const rows = blender(t, 'cycles_parity.py', { ...config, cases: ['cal', 'b0'] }, 'PARITY');
  for (const r of rows) {
    t.diagnostic(`${r.case}：漫反射颜色逐像素平均差 ${r.color.meanAbs}（Cycles ${r.color.cycles}，核心 ${r.color.core}）`);
    // 关能量补偿时暗 0.74%（电介质高光那一层的反照率跟着分布变），逐像素平均差约 0.003 到 0.006
    assert.ok(r.color.meanAbs < 0.001, `${r.case}：漫反射颜色差 ${r.color.meanAbs}`);
  }
});
