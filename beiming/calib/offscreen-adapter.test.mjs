// 4 个公开校准场景的通用 WebGPU/TSL 离屏适配测试（含 Dawn WebGPU 空间体检实跑）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHost, probeOffscreenGpu } from '../../core/backends/webgpu/host.mjs';
import { PUBLIC_CALIB_SCENES, buildCalibWork, createCalibOffscreenModule } from './offscreen-adapter.mjs';

test('beiming/calib/offscreen-adapter 支持 4 个公开校准场景并拒绝未知场景', () => {
  assert.equal(typeof buildCalibWork, 'function');
  assert.deepEqual(PUBLIC_CALIB_SCENES, [
    'calib/hdr-post@1', 'calib/studio-balls@1', 'calib/boxes-explode@1', 'calib/mech-head-proxy@1',
  ]);
  for (const ref of PUBLIC_CALIB_SCENES) {
    const mod = createCalibOffscreenModule(ref);
    assert.equal(typeof mod.build, 'function');
    assert.equal(mod.ref, ref);
    const shortId = ref.slice('calib/'.length);
    assert.equal(createCalibOffscreenModule(shortId).id, shortId);
  }
  assert.throws(() => createCalibOffscreenModule('calib/does-not-exist@1'), RangeError);
});

test('实跑 WebGPU：4 个校准场景通用离屏适配均产出合法像素、运动推进与空间体检', async (t) => {
  const gpu = await probeOffscreenGpu();
  if (!gpu.available) return t.skip(`Dawn WebGPU 不可用：${gpu.reason}`);

  for (const ref of PUBLIC_CALIB_SCENES) {
    const host = await createHost({ width: 160, height: 90, fps: 24 });
    try {
      const work = await host.load(createCalibOffscreenModule(ref));
      const pixels0 = await host.renderFrame(work, 0);
      assert.equal(pixels0.length, 160 * 90 * 4);
      const inspected0 = work.inspect(0);
      assert.ok(inspected0.scene && inspected0.camera);
      assert.ok(Array.isArray(inspected0.entities) && inspected0.entities.length > 0);
      assert.ok(inspected0.entities.some((e) => e.role === 'hero'), `${ref} 应标记 hero 实体`);

      const probed0 = await host.renderFrame(work, 0, { inspect: true });
      assert.equal(probed0.meta.tier, 'spatial', `${ref} inspect 应产出 spatial`);

      if (ref === 'calib/mech-head-proxy@1') {
        assert.equal(probed0.meta.entities.length, 7);
        assert.equal(probed0.meta.warnings.includes('outsideFrame'), false, 'mech-head-proxy@1 不应出画');
        assert.equal(probed0.meta.warnings.includes('belowGround'), false, '悬浮机械头不应误报穿地');
      } else if (ref === 'calib/studio-balls@1') {
        assert.equal(probed0.meta.warnings.includes('belowGround'), false, 'studio-balls@1 落在 y=0 不应误报穿地');
        const heroes = probed0.meta.entities.filter((e) => e.role === 'hero');
        assert.equal(heroes.length, 4);
        assert.ok(heroes.every((h) => typeof h.fgBgLumaContrast?.contrastRatio === 'number'));
      } else if (ref === 'calib/hdr-post@1') {
        assert.equal(probed0.meta.warnings.includes('belowGround'), false, 'hdr-post@1 无地面不应误报穿地');
      } else if (ref === 'calib/boxes-explode@1') {
        assert.equal(probed0.meta.warnings.includes('belowGround'), false, 'boxes-explode@1 无地面不应误报穿地');
        assert.equal(probed0.meta.warnings.includes('lowVisible'), true, '第 0 帧后排方块被遮挡应报 lowVisible');
        const probed24 = await host.renderFrame(work, 24, { inspect: true });
        assert.equal(probed24.meta.warnings.includes('lowVisible'), false, '第 24 帧散开后不应报 lowVisible');
      }

      if (ref === 'calib/boxes-explode@1' || ref === 'calib/mech-head-proxy@1') {
        const pose = (obj) => [...obj.position.toArray(), ...obj.quaternion.toArray()];
        const p0 = pose(work.inspect(0).entities[0].object);
        const pixels12 = await host.renderFrame(work, 12);
        const p12 = pose(work.inspect(12).entities[0].object);
        assert.notDeepEqual(p12, p0, `${ref} 运动公式应随帧推进`);
        assert.notDeepEqual(pixels12, pixels0, `${ref} 第 0 帧与第 12 帧画面应不同`);
      }
    } finally {
      await host.dispose();
    }
  }
});
