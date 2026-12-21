// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as THREE from 'three/webgpu';
import { validateFramePacket } from '../../kernel/spi.mjs';
import { NO_HIT_DEPTH } from './aov.mjs';
import { createWebGpuRenderBackend } from './backend.mjs';
import { createHost, probeOffscreenGpu } from './host.mjs';
import {
  SRGB_TO_LINEAR_LUT,
  computeFgBgLumaContrast,
  measureEntityGeometry,
} from './telemetry.mjs';

test('纯数学口径：SRGB_TO_LINEAR_LUT 与 fgBgLumaContrast 在已知色块上精确吻合 Rec.709', () => {
  assert.equal(SRGB_TO_LINEAR_LUT.length, 256);
  assert.equal(SRGB_TO_LINEAR_LUT[0], 0);
  assert.equal(SRGB_TO_LINEAR_LUT[255], 1);
  assert.ok(Math.abs(SRGB_TO_LINEAR_LUT[188] - 0.502886) < 1e-4);

  // 构造 16×16 图像、4×4 四分之一分辨率掩码：中心 2×2 为前景（id=1），周围为背景（id=0）
  const makePatch = (fgRgb, bgRgb) => {
    const width = 16, height = 16, qW = 4, qH = 4;
    const pixels = new Uint8Array(width * height * 4);
    const qId = new Uint32Array(qW * qH);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const isFg = x >= 4 && x < 12 && y >= 4 && y < 12;
        const c = isFg ? fgRgb : bgRgb;
        const o = (y * width + x) * 4;
        pixels[o] = c[0]; pixels[o + 1] = c[1]; pixels[o + 2] = c[2]; pixels[o + 3] = 255;
      }
    }
    for (let qy = 0; qy < qH; qy++) {
      for (let qx = 0; qx < qW; qx++) {
        qId[qy * qW + qx] = (qx >= 1 && qx <= 2 && qy >= 1 && qy <= 2) ? 1 : 0;
      }
    }
    return computeFgBgLumaContrast({ pixels, width, height, qId, qW, qH, targetIds: new Set([1]) });
  };

  // 1) 纯白前景 vs 纯黑背景：WCAG 21:1
  const bw = makePatch([255, 255, 255], [0, 0, 0]);
  assert.equal(bw.fgLumaP50, 1);
  assert.equal(bw.bgLumaP50, 0);
  assert.equal(bw.contrastRatio, 21);
  assert.equal(bw.lowContrast, false);

  // 2) 纯绿前景（0.7152）vs 纯蓝背景（0.0722）：校验 Rec.709 权重精确度
  const gb = makePatch([0, 255, 0], [0, 0, 255]);
  const expectedRatio = (0.7152 + 0.05) / (0.0722 + 0.05);
  assert.ok(Math.abs(gb.fgLumaP50 - 0.7152) < 1e-4);
  assert.ok(Math.abs(gb.bgLumaP50 - 0.0722) < 1e-4);
  assert.ok(Math.abs(gb.contrastRatio - expectedRatio) < 1e-2);
  assert.equal(gb.lowContrast, false);

  // 3) 接近灰阶（128 vs 134）：低对比度判定必须触发
  const low = makePatch([128, 128, 128], [134, 134, 134]);
  const fgLin = SRGB_TO_LINEAR_LUT[128];
  const bgLin = SRGB_TO_LINEAR_LUT[134];
  const wantRatio = (Math.max(fgLin, bgLin) + 0.05) / (Math.min(fgLin, bgLin) + 0.05);
  const wantStops = Math.log2((fgLin + 1e-4) / (bgLin + 1e-4));
  assert.ok(Math.abs(low.contrastRatio - wantRatio) < 1e-2);
  assert.ok(Math.abs(low.lumaDeltaStops - wantStops) < 1e-2);
  assert.equal(low.lowContrast, true);

  // 4) 目标无可见像素返回 null
  const empty = computeFgBgLumaContrast({
    pixels: new Uint8Array(16 * 16 * 4), width: 16, height: 16,
    qId: new Uint32Array(16), qW: 4, qH: 4, targetIds: new Set([99]),
  });
  assert.equal(empty, null);

  // 5) 环带无背景像素时回退全图非主体背景（10×10 掩码，左侧 4×4 为主体，环带外右下角有背景像素）
  const qW = 10, qH = 10, w = 40, h = 40;
  const pxFb = new Uint8Array(w * h * 4);
  const idFb = new Uint32Array(qW * qH).fill(1);
  // 仅最右下角 (9,9) 设为背景 0（远离 (0,0) 的 2px 环带），其余全部为主体 1；前景亮白，背景纯黑
  idFb[99] = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      const isBg = x >= 36 && y >= 36;
      const v = isBg ? 0 : 255;
      pxFb[o] = v; pxFb[o + 1] = v; pxFb[o + 2] = v; pxFb[o + 3] = 255;
    }
  }
  const fb = computeFgBgLumaContrast({ pixels: pxFb, width: w, height: h, qId: idFb, qW, qH, targetIds: new Set([1]) });
  assert.equal(fb.fgLumaP50, 1);
  assert.equal(fb.bgLumaP50, 0);
  assert.equal(fb.contrastRatio, 21);

  // 6) BE-PR262-P2-5：非 4 倍数/截断像素缓冲与非正或非有限宽高必须 Fail-Closed 抛 RangeError
  const validQId = new Uint32Array([1, 0, 0, 0]);
  for (const bad of [
    { label: 'len%4!==0', pixels: new Uint8Array(15), width: 2, height: 2, qW: 2, qH: 2 },
    { label: 'truncated', pixels: new Uint8Array(12), width: 2, height: 2, qW: 2, qH: 2 },
    { label: 'width<=0', pixels: new Uint8Array(16), width: 0, height: 2, qW: 2, qH: 2 },
    { label: 'width<0', pixels: new Uint8Array(16), width: -4, height: 2, qW: 2, qH: 2 },
    { label: 'height<=0', pixels: new Uint8Array(16), width: 2, height: 0, qW: 2, qH: 2 },
    { label: 'width=NaN', pixels: new Uint8Array(16), width: Number.NaN, height: 2, qW: 2, qH: 2 },
    { label: 'width=Inf', pixels: new Uint8Array(16), width: Number.POSITIVE_INFINITY, height: 2, qW: 2, qH: 2 },
    { label: 'width=1.5', pixels: new Uint8Array(16), width: 1.5, height: 2, qW: 2, qH: 2 },
    { label: 'qW=1.5', pixels: new Uint8Array(16), width: 2, height: 2, qW: 1.5, qH: 2 },
  ]) {
    assert.throws(
      () => computeFgBgLumaContrast({ ...bad, qId: validQId, targetIds: new Set([1]) }),
      RangeError,
      `${bad.label} 必须抛 RangeError`,
    );
  }
});

test('纯数学口径：跨相机后方与完全在相机背后的网格投影绝不产出 NaN 或 Infinity', () => {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 100);
  camera.position.set(0, 0, 5);
  camera.updateMatrixWorld(true);
  camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
  const view = camera.matrixWorldInverse.elements;
  const proj = camera.projectionMatrix.elements;

  // 1) 跨相机平面（z 从 4.5 到 5.5，穿过相机 z=5）
  const straddle = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
  straddle.position.set(0, 0.5, 5.0);
  scene.add(straddle);
  scene.updateMatrixWorld(true);
  const m1 = measureEntityGeometry({ object: straddle, view, proj, width: 64, height: 64, cameraNear: camera.near, groundY: 0 });
  assert.ok(m1.bbox2d.every(Number.isFinite), `bbox2d 不可含 NaN/Infinity: ${m1.bbox2d}`);
  assert.ok(m1.bbox2d[0] <= m1.bbox2d[2] && m1.bbox2d[1] <= m1.bbox2d[3]);
  assert.equal(m1.nearClip, true);

  // 2) 完全在相机后方（z = 8）
  const behind = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
  behind.position.set(0, 0.5, 8);
  scene.add(behind);
  scene.updateMatrixWorld(true);
  const m2 = measureEntityGeometry({ object: behind, view, proj, width: 64, height: 64, cameraNear: camera.near, groundY: 0 });
  assert.ok(m2.bbox2d.every(Number.isFinite));
  assert.equal(m2.outsideFrame, true);
  assert.equal(m2.pxArea, 0);

  // 3) 下陷穿地（groundY = 0，盒子中心 y = 0.15，高 1 -> 最低 y = -0.35）
  const sunken = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
  sunken.position.set(0, 0.15, 0);
  scene.add(sunken);
  scene.updateMatrixWorld(true);
  const m3 = measureEntityGeometry({ object: sunken, view, proj, width: 64, height: 64, cameraNear: camera.near, groundY: 0 });
  assert.ok(Math.abs(m3.belowGround - 0.35) < 1e-3);
  assert.equal(m3.nearClip, false);

  // 4) 显式无地面悬浮场景（groundY = null）：y < 0 不应报穿地
  const m4 = measureEntityGeometry({ object: sunken, view, proj, width: 64, height: 64, cameraNear: camera.near, groundY: null });
  assert.equal(m4.belowGround, 0);
  straddle.geometry.dispose(); straddle.material.dispose();
  behind.geometry.dispose(); behind.material.dispose();
  sunken.geometry.dispose(); sunken.material.dispose();
});

test('实跑 Dawn WebGPU：合法主体、遮挡物体、出画切边、低/高主背对比度、穿地与近裁、老作品降级、Line/Points 降级与 AOV FramePacket', { timeout: 60000 }, async (t) => {
  const probed = await probeOffscreenGpu();
  if (!probed.available) {
    t.skip(`Dawn WebGPU 不可用：${probed.reason}`);
    return;
  }

  const W = 128, H = 96;
  const host = await createHost({ gpu: probed, width: W, height: H, fps: 24 });
  try {
    // 1) 合法居中高对比主体 + 遮挡 + 出画切边 + 低对比 + 穿地 + 近裁（通过单作品按帧切换状态复用同一 WebGPU 宿主）
    const work = await host.load({
      build({ THREE: T, renderer, width, height }) {
        const scene = new T.Scene();
        scene.background = new T.Color(0x050505);
        const camera = new T.PerspectiveCamera(45, width / height, 0.2, 100);
        camera.position.set(0, 1.0, 5.0);
        camera.lookAt(0, 1.0, 0);

        const heroMat = new T.MeshBasicMaterial({ color: 0xffffff });
        const hero = new T.Mesh(new T.BoxGeometry(1.2, 1.2, 1.2), heroMat);
        hero.position.set(0, 1.0, 0);

        const blockerMat = new T.MeshBasicMaterial({ color: 0x2244aa });
        const blocker = new T.Mesh(new T.BoxGeometry(2.0, 2.0, 0.2), blockerMat);
        blocker.position.set(0, 1.0, 2.5);
        blocker.visible = false;

        scene.add(hero, blocker);
        let texts = [];

        return {
          render(f) {
            // 重置为干净高对比状态
            scene.background.setHex(0x050505);
            heroMat.color.setHex(0xffffff);
            hero.position.set(0, 1.0, 0);
            blocker.visible = false;
            texts = [];

            if (f === 1) {
              // 遮挡场景：blocker 挡住 hero 大部分视野
              blocker.visible = true;
              blocker.position.set(0.3, 1.0, 2.5);
            } else if (f === 2) {
              // 出画切边场景：hero 推到右边缘外
              hero.position.set(2.8, 1.0, 0);
            } else if (f === 3) {
              // 低主背对比场景：中灰前景配几乎同亮度中灰背景
              scene.background.setHex(0x787878);
              heroMat.color.setHex(0x7c7c7c);
            } else if (f === 4) {
              // 穿地 + 近裁 + 越界文字
              hero.position.set(0, 0.2, 4.3); // minY = -0.4 < 0; front z = 4.9 -> depth = 0.1 <= near(0.2)
              texts = [{ id: 'title', text: '越界标题', bbox2d: [90, 10, 145, 36] }];
            }
            renderer.render(scene, camera);
          },
          inspect() {
            const entities = [{ name: 'hero', role: 'hero', class: 'part', object: hero }];
            if (blocker.visible) entities.push({ name: 'blocker', class: 'part', object: blocker });
            return { scene, camera, entities, texts, groundY: 0 };
          },
          dispose() {
            hero.geometry.dispose(); heroMat.dispose();
            blocker.geometry.dispose(); blockerMat.dispose();
          },
        };
      },
    });

    // 不带 inspect / aov 时保持返回 Uint8Array（零额外开销路径）
    const plain = await host.renderFrame(work, 0);
    assert.ok(plain instanceof Uint8Array);
    assert.equal(plain.length, W * H * 4);

    // 帧 0：合法居中高对比主体
    const f0 = await host.renderFrame(work, 0, { inspect: true });
    assert.ok(f0.pixels instanceof Uint8Array);
    assert.equal(f0.colorSpace, 'srgb');
    assert.equal(f0.format, 'rgba8');
    assert.equal(f0.meta.tier, 'spatial');
    assert.equal(f0.meta.frame, 0);
    assert.deepEqual(f0.meta.size, [W, H]);
    const h0 = f0.meta.entities[0];
    assert.equal(h0.name, 'hero');
    assert.equal(h0.role, 'hero');
    assert.equal(h0.outsideFrame, false);
    assert.ok(h0.margins.every((m) => m > 0.1));
    assert.ok(h0.pxArea > 0.02 && h0.pxArea < 0.8);
    assert.ok(h0.maskArea > 0.02);
    assert.deepEqual(h0.edgeTouch, { left: false, top: false, right: false, bottom: false });
    assert.ok(h0.visible >= 0.95, `无遮挡主体 visible 应接近 1，实际 ${h0.visible}`);
    assert.equal(h0.fgBgLumaContrast.lowContrast, false);
    assert.ok(h0.fgBgLumaContrast.contrastRatio > 15, `高对比度应 > 15，实际 ${h0.fgBgLumaContrast.contrastRatio}`);
    assert.equal(h0.belowGround, 0);
    assert.equal(h0.nearClip, false);
    assert.deepEqual(f0.meta.probes.belowGround, []);
    assert.deepEqual(f0.meta.probes.nearClip, []);
    assert.deepEqual(f0.meta.warnings, []);

    // 帧 1：遮挡物体挡住 hero
    const f1 = await host.renderFrame(work, 1, { inspect: true });
    const h1 = f1.meta.entities.find((e) => e.name === 'hero');
    assert.ok(h1.visible < 0.5, `遮挡主体 visible 应 < 0.5，实际 ${h1.visible}`);
    assert.ok(f1.meta.warnings.includes('lowVisible'));

    // 帧 2：出画切边
    const f2 = await host.renderFrame(work, 2, { inspect: true });
    const h2 = f2.meta.entities[0];
    assert.equal(h2.outsideFrame, true);
    assert.ok(h2.margins[2] < 0, `右出画 margin[2] 应 < 0，实际 ${h2.margins[2]}`);
    assert.equal(h2.edgeTouch.right, true);
    assert.ok(f2.meta.warnings.includes('outsideFrame'));

    // 帧 3：主体/背景低对比度
    const f3 = await host.renderFrame(work, 3, { inspect: true });
    const h3 = f3.meta.entities[0];
    assert.equal(h3.fgBgLumaContrast.lowContrast, true);
    assert.ok(h3.fgBgLumaContrast.contrastRatio < 1.5);
    assert.ok(f3.meta.warnings.includes('lowFgBgContrast'));

    // 帧 4：穿地 + 近裁 + 越界文字
    const f4 = await host.renderFrame(work, 4, { inspect: true });
    const h4 = f4.meta.entities[0];
    assert.ok(h4.belowGround > 0.35);
    assert.equal(h4.nearClip, true);
    assert.equal(f4.meta.probes.belowGround.length, 1);
    assert.equal(f4.meta.probes.nearClip.length, 1);
    assert.equal(f4.meta.texts[0].outside, true);
    for (const code of ['belowGround', 'nearClip', 'textOutside']) {
      assert.ok(f4.meta.warnings.includes(code), `应含告警 ${code}，实际 ${f4.meta.warnings}`);
    }

    // 2) 请求全分辨率 AOV（depth / objectId / normal）并过 validateFramePacket
    const aovFrame = await host.renderFrame(work, 0, { inspect: true, aov: ['depth', 'objectId', 'normal'] });
    assert.equal(aovFrame.layers.depth.data.length, W * H);
    assert.equal(aovFrame.layers.objectId.data.length, W * H);
    assert.equal(aovFrame.layers.normal.data.length, W * H * 3);
    assert.equal(aovFrame.layers.depth.data[0], NO_HIT_DEPTH);
    assert.equal(aovFrame.layers.objectId.data[0], 0);
    const centerIdx = Math.floor(H / 2) * W + Math.floor(W / 2);
    assert.equal(aovFrame.layers.objectId.data[centerIdx], 1);
    assert.ok(Math.abs(aovFrame.layers.depth.data[centerIdx] - 4.4) < 0.05);
    assert.ok(Math.abs(aovFrame.layers.normal.data[centerIdx * 3 + 2] - 1) < 0.05);

    // 经 backend.mjs 打包的 FramePacket 必须通过 spi.validateFramePacket
    const backend = createWebGpuRenderBackend({
      openOffscreenHost: async () => ({
        async load() { return work; },
        renderFrame: (w, f, o) => host.renderFrame(w, f, o),
        async dispose() {},
      }),
    });
    const session = await backend.open({ output: { size: [W, H], fps: 24 }, module: 'inline.mjs' });
    try {
      const pkt = await session.renderFrame(0, { inspect: true, aov: ['depth', 'objectId', 'normal'] });
      validateFramePacket(pkt);
      assert.equal(pkt.telemetry.spatial.tier, 'spatial');
      assert.equal(pkt.telemetry.entities[0].name, 'hero');
      assert.ok(pkt.aux.get('depth') instanceof Float32Array);
      assert.ok(pkt.aux.get('objectId') instanceof Uint32Array);
      assert.ok(pkt.aux.get('normal') instanceof Float32Array);
    } finally {
      await session.close();
    }

    // 3) 老作品仅返回 { render(f) }：向下兼容、绝不崩溃、降级 tier: 'pixel'
    const legacyWork = await host.load({
      build({ THREE: T, renderer, width, height }) {
        const sc = new T.Scene();
        sc.background = new T.Color(0x334455);
        const cam = new T.PerspectiveCamera(45, width / height, 0.1, 100);
        return {
          render() { renderer.render(sc, cam); },
        };
      },
    });
    const legacyRes = await host.renderFrame(legacyWork, 0, { inspect: true });
    assert.equal(legacyRes.meta.tier, 'pixel');
    assert.deepEqual(legacyRes.meta.entities, []);
    assert.deepEqual(legacyRes.meta.warnings, []);

    // 4) 含 Line + Points 的场景：createAuxPass 拒收时优雅降级，不崩溃且产出投影 bbox2d/bbox3d 与 auxUnsupportedObject
    const mixedWork = await host.load({
      build({ THREE: T, renderer, width, height }) {
        const sc = new T.Scene();
        sc.background = new T.Color(0x111111);
        const cam = new T.PerspectiveCamera(45, width / height, 0.1, 100);
        cam.position.set(0, 0, 5);
        const cube = new T.Mesh(new T.BoxGeometry(1, 1, 1), new T.MeshBasicMaterial({ color: 0xffcc00 }));
        const lineGeo = new T.BufferGeometry().setFromPoints([new T.Vector3(-1, 0, 0), new T.Vector3(1, 0, 0)]);
        const line = new T.Line(lineGeo, new T.LineBasicMaterial({ color: 0x00ff00 }));
        const ptsGeo = new T.BufferGeometry().setFromPoints([new T.Vector3(0, 1, 0)]);
        const pts = new T.Points(ptsGeo, new T.PointsMaterial({ color: 0xff00ff, size: 2 }));
        sc.add(cube, line, pts);
        return {
          render() { renderer.render(sc, cam); },
          inspect() { return { scene: sc, camera: cam, entities: { cube }, groundY: -1 }; },
          dispose() {
            cube.geometry.dispose(); cube.material.dispose();
            lineGeo.dispose(); line.material.dispose();
            ptsGeo.dispose(); pts.material.dispose();
          },
        };
      },
    });
    const mixedRes = await host.renderFrame(mixedWork, 0, { inspect: true });
    assert.equal(mixedRes.meta.tier, 'spatial');
    assert.ok(mixedRes.meta.warnings.includes('auxUnsupportedObject'));
    assert.equal(mixedRes.meta.entities.length, 1);
    assert.equal(mixedRes.meta.entities[0].name, 'cube');
    assert.ok(mixedRes.meta.entities[0].bbox2d.every(Number.isFinite));
    assert.ok(mixedRes.meta.entities[0].pxArea > 0.01);
    assert.equal(mixedRes.meta.entities[0].maskArea, null);
    assert.equal(mixedRes.meta.entities[0].visible, null);

    // 5) 静态 { scene, camera, entities, texts, groundY } + 8 个无 role 实体（仅前 6 个算 visible）+ normalizeTexts 风格文字框
    const staticWork = await host.load({
      build({ THREE: T, renderer, width, height }) {
        const sc = new T.Scene();
        sc.background = new T.Color(0x101010);
        const cam = new T.PerspectiveCamera(45, width / height, 0.1, 100);
        cam.position.set(0, 0, 8);
        const entities = [];
        for (let i = 0; i < 8; i++) {
          const m = new T.Mesh(new T.BoxGeometry(0.4, 0.4, 0.4), new T.MeshBasicMaterial({ color: 0xdddddd }));
          m.position.set((i - 3.5) * 0.7, 0.5, 0);
          sc.add(m);
          entities.push({ name: `item_${i}`, object: m });
        }
        return {
          scene: sc,
          camera: cam,
          entities,
          texts: [{ id: 'sub', text: '静态字幕', x0: 4, y0: 4, x1: 60, y1: 20, box: [4, 4, 56, 16], alpha: 1 }],
          groundY: 0,
          render() { renderer.render(sc, cam); },
          dispose() { for (const e of entities) { e.object.geometry.dispose(); e.object.material.dispose(); } },
        };
      },
    });
    const staticRes = await host.renderFrame(staticWork, 0, { inspect: true });
    assert.equal(staticRes.meta.tier, 'spatial');
    assert.equal(staticRes.meta.entities.length, 8);
    for (let i = 0; i < 6; i++) assert.equal(typeof staticRes.meta.entities[i].visible, 'number');
    for (let i = 6; i < 8; i++) assert.equal(staticRes.meta.entities[i].visible, null);
    assert.deepEqual(staticRes.meta.texts, [{ id: 'sub', text: '静态字幕', bbox2d: [4, 4, 60, 20], outside: false }]);

    // 6) 含 Sprite 场景优雅降级
    const spriteWork = await host.load({
      build({ THREE: T, renderer, width, height }) {
        const sc = new T.Scene();
        const cam = new T.PerspectiveCamera(45, width / height, 0.1, 100);
        cam.position.set(0, 0, 5);
        const box = new T.Mesh(new T.BoxGeometry(1, 1, 1), new T.MeshBasicMaterial({ color: 0xffffff }));
        const sprite = new T.Sprite(new T.SpriteMaterial({ color: 0xff0000 }));
        sc.add(box, sprite);
        return {
          render() { renderer.render(sc, cam); },
          inspect() { return { scene: sc, camera: cam, entities: [{ name: 'box', object: box }] }; },
          dispose() { box.geometry.dispose(); box.material.dispose(); sprite.material.dispose(); },
        };
      },
    });
    const spriteRes = await host.renderFrame(spriteWork, 0, { inspect: true });
    assert.equal(spriteRes.meta.tier, 'spatial');
    assert.ok(spriteRes.meta.warnings.includes('auxUnsupportedObject'));

    // 7) 显式 groundY: null 悬浮场景：物体跨 y < 0 时保留 probes.groundY = null 且不误报 belowGround
    const floatWork = await host.load({
      build({ THREE: T, renderer, width, height }) {
        const sc = new T.Scene();
        sc.background = new T.Color(0x050505);
        const cam = new T.PerspectiveCamera(45, width / height, 0.1, 100);
        cam.position.set(0, 0, 5);
        const box = new T.Mesh(new T.BoxGeometry(1, 1, 1), new T.MeshBasicMaterial({ color: 0xffffff }));
        box.position.set(0, -0.2, 0); // minY = -0.7 < 0
        sc.add(box);
        return {
          render() { renderer.render(sc, cam); },
          inspect() { return { scene: sc, camera: cam, entities: [{ name: 'hero', role: 'hero', object: box }], groundY: null }; },
          dispose() { box.geometry.dispose(); box.material.dispose(); },
        };
      },
    });
    const floatRes = await host.renderFrame(floatWork, 0, { inspect: true });
    assert.equal(floatRes.meta.probes.groundY, null);
    assert.deepEqual(floatRes.meta.probes.belowGround, []);
    assert.equal(floatRes.meta.entities[0].belowGround, 0);
    assert.equal(floatRes.meta.warnings.includes('belowGround'), false);
    assert.equal(host.isFaulted(), false);
  } finally {
    await host.dispose();
  }
});
