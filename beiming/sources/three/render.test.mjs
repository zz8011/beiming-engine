// 起无头、静音的浏览器实渲：帧源不许把清屏值留给下一次 render；什么都没打到的像素各层写约定的值；层引用对得上层文件。
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { chromeArgs, chromeExecutable } from '../../host/page/gpu.mjs';
import { startServer, startSource } from '../../host/page/host.mjs';
import { shotInput } from '../../kernel/eval/input.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(HERE, '../../kernel/conformance/fixtures');
const film = JSON.parse(await readFile(join(FIXTURES, 'film.json'), 'utf8'));

/** 同一帧渲三次：这个会话的第一次 render、中间夹一次带辅助层的、再渲一次。交回各次的结果和读层文件的函数 */
async function firstAndLater(t, shotId) {
  let source;
  // 这台机器起不了浏览器（比如只跑单元测试的 CI 没装）时跳过，不算失败
  try { source = await startSource(); } catch (e) { t.skip(`起不了浏览器：${String(e.message).split('\n')[0]}`); return null; }
  const workspace = await mkdtemp(join(tmpdir(), 'beiming-three-'));
  try {
    const session = await source.open(shotInput(film, shotId), { lock: null, tier: 'final', workspace, filmDir: FIXTURES });
    const first = await session.render(24, {}, ['color']);
    const withAux = await session.render(24, {}, ['color', 'depth', 'objectId', 'normal']);
    const later = await session.render(24, {}, ['color']);
    const layers = {};
    for (const [name, ref] of Object.entries({ first: first.layers.color, later: later.layers.color, ...withAux.layers })) {
      const bytes = await readFile(join(workspace, ref.file));
      assert.equal(ref.hash, `sha256:${createHash('sha256').update(bytes).digest('hex')}`, name);
      assert.equal(bytes.length, ref.shape[0] * ref.shape[1] * ref.shape[2] * 4, name);
      layers[name] = name === 'objectId' ? new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4) : new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4);
    }
    await session.close();
    return { first, withAux, later, layers };
  } finally {
    await source.stop();
    await rm(workspace, { recursive: true, force: true });
  }
}

test('不设背景的镜头：同一帧先渲和后渲颜色层逐位相同，背景清成 (0, 0, 0, 0)；什么都没打到的像素编号 0、深度 1e10、法线 (0, 0, 0)', async (t) => {
  const r = await firstAndLater(t, 's02');
  if (!r) return;
  const { first, withAux, later, layers } = r;
  assert.equal(later.layers.color.hash, first.layers.color.hash);
  assert.equal(withAux.layers.color.hash, first.layers.color.hash);
  assert.equal(first.meta.hash.color, first.layers.color.hash);
  // 这个镜头的条目顶层写的帧源留作对照，出帧的是 renderer 对象里写的
  assert.deepEqual([first.meta.source.id, first.meta.source.renderer, first.meta.source.host], ['core', 'three', 'page']);
  assert.deepEqual(first.layers.color.shape, [360, 640, 4]);
  assert.deepEqual([...layers.first.subarray(0, 4)], [0, 0, 0, 0]);
  assert.deepEqual([layers.objectId[0], layers.depth[0], ...layers.normal.subarray(0, 3)], [0, 1e10, 0, 0, 0]);
  // 画面正中是方块：这是场景参考镜头，场景画进 RGBA16F 目标（04 §4.1），读回的是规格里的 0.18 两边的半浮点数之一
  // （1474 或 1475 个 2 的 −13 次方，往哪边舍看显卡后端），不是 0.18 取单精度
  const center = 180 * 640 + 320;
  assert.ok([1474, 1475].includes(layers.first[center * 4] * 2 ** 13), `方块的颜色 ${layers.first[center * 4]}`);
  assert.ok(layers.objectId[center] > 0 && layers.depth[center] < 10 && layers.normal[center * 3 + 2] === 1);
});

test('设了背景色的镜头：背景是背景色、透明度 1，先渲后渲也相同', async (t) => {
  const r = await firstAndLater(t, 's01');
  if (!r) return;
  assert.equal(r.later.layers.color.hash, r.first.layers.color.hash);
  assert.deepEqual([...r.layers.first.subarray(0, 4)], [0, 0, 0, 1]);
});

/** 起无头静音页面跑页面一侧的回调；起不了浏览器时跳过 */
async function withMutedPage(t, fn) {
  let browser;
  try {
    browser = await chromium.launch({ headless: true, executablePath: chromeExecutable(), args: [...chromeArgs(), '--mute-audio'] });
  } catch (e) {
    t.skip(`起不了浏览器：${String(e.message).split('\n')[0]}`);
    return null;
  }
  const server = await startServer();
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    await page.goto(server.origin);
    const result = await fn(page);
    assert.deepEqual(errors, [], `页面控制台或脚本报错：${errors.join('；')}`);
    return result;
  } finally {
    await server.close();
    await browser.close();
  }
}

test('快门位置（时间键契约 5.5）：以帧起点为中心的子帧落在上一帧的，写成上一帧和 1 加相位；第 0 帧的窗口伸到镜头之前，报 usage.bad-argument、不碰场景', async (t) => {
  const r = await withMutedPage(t, (page) => page.evaluate(async () => {
    const THREE = await import('three');
    const { createThreeSource } = await import('/beiming/sources/three/source.js');
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(40, 2, 0.1, 100);
    const applied = [];
    const host = {
      now: () => 0,
      async load() { return { object: { scene, camera, entities: {}, dispose() {} }, size: [64, 32] }; },
      apply(_loaded, f, sub) { applied.push([f, sub]); },
      async measure(_loaded, _f, facts) { return { visible: facts.visible }; },
    };
    const shot = { id: 's01', in: 0, out: 2, source: 'three', host: 'page', mode: 'native-code', tiers: { final: { samples: 1, scale: 1 } } };
    const session = await createThreeSource({ THREE, host }).open(shot, 'final', { seed: 1 });
    await session.render(1, { shutter: { angleDeg: 180, samples: 2, position: 'center' } }, ['color']);
    const centered = applied.splice(0);
    await session.render(1, { shutter: { angleDeg: 90 * Number.EPSILON, samples: 1, position: 'end' } }, ['color']);
    const closing = applied.splice(0);
    const codes = [];
    for (const shutter of [{ angleDeg: 180, samples: 2, position: 'center' }, { angleDeg: 180, samples: 1, position: 'center' }]) {
      try { await session.render(0, { shutter }, ['color']); codes.push(null); } catch (e) { codes.push(e.code); }
    }
    await session.close();
    return { centered, closing, codes, after: applied };
  }));
  if (!r) return;
  assert.deepEqual(r.centered.slice(0, 2), [[0, 0.875], [1, 0.125]]);
  assert.deepEqual(r.closing[0], [1, 0]);
  // 只取一个子帧时相位正好是 0，窗口照样伸到镜头之前
  assert.deepEqual(r.codes, ['usage.bad-argument', 'usage.bad-argument']);
  assert.deepEqual(r.after, [], '报错之前没碰场景');
});

test('实例网格（InstancedMesh）的辅助层随实例矩阵变换并与颜色、可见比例和包围盒一致', async (t) => {
  // 一、经完整页面宿主跑 s7-probe.shot.js：核对 objectId、depth、normal、visible 与 meta.bbox2d
  let source;
  try { source = await startSource(); } catch (e) { t.skip(`起不了浏览器：${String(e.message).split('\n')[0]}`); return; }
  const workspace = await mkdtemp(join(tmpdir(), 'beiming-three-inst-'));
  try {
    const instFilm = {
      format: 'film/0.1',
      film: 'f_inst_aux',
      output: { size: [320, 180], fps: '24/1', frames: 2 },
      shots: [{
        id: 's01', in: 0, out: 2, source: 'three', host: 'page', mode: 'native-code',
        entry: 's7-probe.shot.js', colorRef: 'display', seed: 1,
        roles: { hero: 'swarm' },
        params: { scene: 'probe-plane-steps', instanced: { swarm: [[1.6, 0.9, -5], [-1.6, -0.9, -6]] } },
      }],
    };
    const session = await source.open(shotInput(instFilm, 's01'), { lock: null, tier: 'final', workspace, filmDir: HERE });
    const frame = await session.render(0, {}, ['color', 'depth', 'objectId', 'normal', 'meta']);
    const load = async (ref, T) => {
      const b = await readFile(join(workspace, ref.file));
      return new T(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
    };
    const id = await load(frame.layers.objectId, Uint32Array);
    const depth = await load(frame.layers.depth, Float32Array);
    const normal = await load(frame.layers.normal, Float32Array);
    const [w, h] = [320, 180];
    const swarm = frame.meta.entities.find((e) => e.name === 'swarm');
    assert.ok(swarm, '元数据应包含 swarm 实体');
    assert.ok(swarm.visible > 0.9, `两个未遮挡实例的 visible 应接近 1，实际 ${swarm.visible}`);
    let minX = w, minY = h, maxX = -1, maxY = -1, hits = 0;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      if (id[y * w + x] === swarm.id) {
        hits++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
    assert.ok(hits > 200, `编号层应命中两个实例，实际 ${hits} 像素`);
    // 编号层命中范围应与元数据的 bbox2d 对齐（差在 2 像素以内）
    assert.ok(Math.abs(minX - swarm.bbox2d[0]) <= 2, `minX ${minX} vs bbox2d[0] ${swarm.bbox2d[0]}`);
    assert.ok(Math.abs(minY - swarm.bbox2d[1]) <= 2, `minY ${minY} vs bbox2d[1] ${swarm.bbox2d[1]}`);
    assert.ok(Math.abs((maxX + 1) - swarm.bbox2d[2]) <= 2, `maxX ${maxX + 1} vs bbox2d[2] ${swarm.bbox2d[2]}`);
    assert.ok(Math.abs((maxY + 1) - swarm.bbox2d[3]) <= 2, `maxY ${maxY + 1} vs bbox2d[3] ${swarm.bbox2d[3]}`);
    // 画面中心（原点投影位置）不能出现塌缩的 swarm 实例
    const center = Math.floor(h / 2) * w + Math.floor(w / 2);
    assert.notEqual(id[center], swarm.id, '实例不应塌缩到画面原点');
    // 核对两个实例前表面中心像素的深度与法线（边长 1 米的方块，前表面分别在 z = -4.5 与 z = -5.5）
    const fy = (h / 2) / Math.tan((40 * Math.PI / 180) / 2);
    const pxAt = (x, y, z) => [Math.round(w / 2 + (x / -z) * fy), Math.round(h / 2 - (y / -z) * fy)];
    for (const [cx, cy, cz, expectDepth] of [[1.6, 0.9, -4.5, 4.5], [-1.6, -0.9, -5.5, 5.5]]) {
      const [px, py] = pxAt(cx, cy, cz);
      const idx = py * w + px;
      assert.equal(id[idx], swarm.id, `实例 (${cx},${cy},${cz}) 处 objectId 应命中`);
      assert.ok(Math.abs(depth[idx] - expectDepth) < 0.05, `深度应约 ${expectDepth}，实际 ${depth[idx]}`);
      assert.ok(Math.abs(normal[idx * 3 + 2] - 1) < 0.02, `前表面法线 Z 应约 1，实际 ${normal[idx * 3 + 2]}`);
    }
    await session.close();
  } finally {
    await source.stop();
    await rm(workspace, { recursive: true, force: true });
  }

  // 二、直接跑 createThreeSource：校验非均匀缩放下的实例法线逆转置变换
  const nonUniform = await withMutedPage(t, (page) => page.evaluate(async () => {
    const THREE = await import('three');
    const { createThreeSource } = await import('/beiming/sources/three/source.js');
    const [w, h] = [320, 180];
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(40, w / h, 0.1, 100);
    camera.position.set(0, 0, 0);
    camera.lookAt(0, 0, -1);
    camera.updateMatrixWorld(true);
    // 局部几何绕 Y 转 45°，局部法线为 (√2/2, 0, √2/2)
    const geo = new THREE.PlaneGeometry(1.4, 1.4);
    geo.rotateY(Math.PI / 4);
    const mesh = new THREE.InstancedMesh(geo, new THREE.MeshBasicMaterial({ color: 0xffffff }), 2);
    const m0 = new THREE.Matrix4().compose(
      new THREE.Vector3(1.5, 0, -5),
      new THREE.Quaternion(),
      new THREE.Vector3(2, 1, 0.5),
    );
    const m1 = new THREE.Matrix4().makeTranslation(-1.5, 0, -6);
    mesh.setMatrixAt(0, m0);
    mesh.setMatrixAt(1, m1);
    mesh.instanceMatrix.needsUpdate = true;
    scene.add(mesh);
    let lastVisible = null;
    const host = {
      now: () => 0,
      async load() { return { object: { scene, camera, entities: { swarm: mesh }, dispose() { geo.dispose(); mesh.material.dispose(); mesh.dispose(); } }, size: [w, h] }; },
      apply() {},
      async measure(_loaded, _f, facts) { lastVisible = facts.visible; return { visible: facts.visible }; },
    };
    const shot = { id: 's01', in: 0, out: 1, source: 'three', host: 'page', mode: 'native-code', roles: { hero: 'swarm' }, tiers: { final: { samples: 1, scale: 1 } } };
    const session = await createThreeSource({ THREE, host }).open(shot, 'final', { seed: 1 });
    const res = await session.render(0, {}, ['color', 'depth', 'objectId', 'normal']);
    const fy = (h / 2) / Math.tan((40 * Math.PI / 180) / 2);
    const sample = (x, y, z) => {
      const px = Math.round(w / 2 + (x / -z) * fy);
      const py = Math.round(h / 2 - (y / -z) * fy);
      const i = py * w + px;
      return {
        id: res.layers.objectId.data[i],
        depth: res.layers.depth.data[i],
        normal: [...res.layers.normal.data.subarray(i * 3, i * 3 + 3)],
      };
    };
    const centerI = Math.floor(h / 2) * w + Math.floor(w / 2);
    const out = {
      visible: lastVisible,
      inst0: sample(1.5, 0, -5),
      inst1: sample(-1.5, 0, -6),
      center: { id: res.layers.objectId.data[centerI], depth: res.layers.depth.data[centerI] },
    };
    await session.close();
    return out;
  }));
  if (!nonUniform) return;
  assert.equal(nonUniform.visible.swarm, 1);
  assert.equal(nonUniform.center.id, 0);
  assert.equal(nonUniform.center.depth, 1e10);
  assert.equal(nonUniform.inst0.id, 1);
  assert.ok(Math.abs(nonUniform.inst0.depth - 5) < 0.05, `inst0 depth ${nonUniform.inst0.depth}`);
  // 非均匀缩放 (2, 1, 0.5) 作用在法线 (√2/2, 0, √2/2) 上，逆转置后归一化为 (1/√17, 0, 4/√17)
  const invLen = 1 / Math.hypot(1, 4);
  assert.ok(Math.abs(nonUniform.inst0.normal[0] - invLen) < 0.02, `nx ${nonUniform.inst0.normal[0]} vs ${invLen}`);
  assert.ok(Math.abs(nonUniform.inst0.normal[1]) < 0.02, `ny ${nonUniform.inst0.normal[1]}`);
  assert.ok(Math.abs(nonUniform.inst0.normal[2] - 4 * invLen) < 0.02, `nz ${nonUniform.inst0.normal[2]} vs ${4 * invLen}`);
  assert.equal(nonUniform.inst1.id, 1);
  assert.ok(Math.abs(nonUniform.inst1.depth - 6) < 0.05, `inst1 depth ${nonUniform.inst1.depth}`);
  assert.ok(Math.abs(nonUniform.inst1.normal[0] - Math.SQRT1_2) < 0.02);
  assert.ok(Math.abs(nonUniform.inst1.normal[2] - Math.SQRT1_2) < 0.02);
});

test('多材质数组（Array.isArray(material)）的辅助层逐槽保留 side 与 visible，且与实例网格组合正常并还原原材质数组', async (t) => {
  const res = await withMutedPage(t, (page) => page.evaluate(async () => {
    const THREE = await import('three');
    const { createThreeSource } = await import('/beiming/sources/three/source.js');
    const [w, h] = [320, 180];
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(40, w / h, 0.1, 100);
    camera.position.set(0, 0, 0);
    camera.lookAt(0, 0, -1);
    camera.updateMatrixWorld(true);

    // 造一个带 4 个组的几何：4 块背面朝向相机（正面朝 -Z）的方形面片，放在 x = -1.5, -0.5, 0.5, 1.5，z = -4
    const makeBackFacingGroups = (xs, y, z, half = 0.35) => {
      const pos = [], norm = [], idx = [];
      const geo = new THREE.BufferGeometry();
      xs.forEach((cx, g) => {
        const base = g * 4;
        // 顺时针（从 +Z 相机看为背面），法线朝 -Z
        pos.push(
          cx - half, y - half, z,
          cx - half, y + half, z,
          cx + half, y + half, z,
          cx + half, y - half, z,
        );
        for (let k = 0; k < 4; k++) norm.push(0, 0, -1);
        idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
        geo.addGroup(g * 6, 6, g);
      });
      geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      geo.setAttribute('normal', new THREE.Float32BufferAttribute(norm, 3));
      geo.setIndex(idx);
      return geo;
    };

    const geoA = makeBackFacingGroups([-1.5, -0.5, 0.5, 1.5], -0.2, -4);
    const matsA = [
      new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.FrontSide }),
      new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide }),
      new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.BackSide }),
      new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide, visible: false }),
    ];
    const meshA = new THREE.Mesh(geoA, matsA);
    scene.add(meshA);

    // 再加一个带材质数组的 InstancedMesh，平移到 y = +0.9, z = -4
    const geoB = makeBackFacingGroups([-0.6, 0.6], 0, 0);
    const matsB = [
      new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.FrontSide }),
      new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide }),
    ];
    const meshB = new THREE.InstancedMesh(geoB, matsB, 1);
    meshB.setMatrixAt(0, new THREE.Matrix4().makeTranslation(0, 0.9, -4));
    meshB.instanceMatrix.needsUpdate = true;
    scene.add(meshB);

    const host = {
      now: () => 0,
      async load() {
        return {
          object: {
            scene, camera, entities: { multi: meshA, instMulti: meshB },
            dispose() {
              geoA.dispose(); geoB.dispose();
              for (const m of [...matsA, ...matsB]) m.dispose();
              meshB.dispose();
            },
          },
          size: [w, h],
        };
      },
      apply() {},
      async measure() { return {}; },
    };
    const shot = { id: 's01', in: 0, out: 1, source: 'three', host: 'page', mode: 'native-code', tiers: { final: { samples: 1, scale: 1 } } };
    const session = await createThreeSource({ THREE, host }).open(shot, 'final', { seed: 1 });
    const frame = await session.render(0, {}, ['color', 'depth', 'objectId', 'normal']);
    const restoredSameRef = meshA.material === matsA && meshB.material === matsB;
    const fy = (h / 2) / Math.tan((40 * Math.PI / 180) / 2);
    const sample = (x, y, z) => {
      const px = Math.round(w / 2 + (x / -z) * fy);
      const py = Math.round(h / 2 - (y / -z) * fy);
      const i = py * w + px;
      return {
        alpha: frame.layers.color.data[i * 4 + 3],
        id: frame.layers.objectId.data[i],
        depth: frame.layers.depth.data[i],
        normal: [...frame.layers.normal.data.subarray(i * 3, i * 3 + 3)],
      };
    };
    const manifest = session.manifest();
    const out = {
      restoredSameRef,
      ids: Object.fromEntries(manifest.entities.map((e) => [e.name, e.id])),
      slotsA: [-1.5, -0.5, 0.5, 1.5].map((x) => sample(x, -0.2, -4)),
      slotsB: [-0.6, 0.6].map((x) => sample(x, 0.9, -4)),
    };
    await session.close();
    return out;
  }));
  if (!res) return;
  assert.equal(res.restoredSameRef, true, '渲染辅助层后必须还原原始材质数组引用');
  // 槽 0（FrontSide 背面）：颜色层与辅助层都不命中
  assert.equal(res.slotsA[0].alpha, 0);
  assert.equal(res.slotsA[0].id, 0);
  assert.equal(res.slotsA[0].depth, 1e10);
  // 槽 1（DoubleSide 背面）：颜色层与辅助层均命中，背面法线翻向相机 (0, 0, 1)
  assert.equal(res.slotsA[1].alpha, 1);
  assert.equal(res.slotsA[1].id, res.ids.multi);
  assert.ok(Math.abs(res.slotsA[1].depth - 4) < 0.05, `double depth ${res.slotsA[1].depth}`);
  assert.ok(Math.abs(res.slotsA[1].normal[2] - 1) < 0.02, `double nz ${res.slotsA[1].normal[2]}`);
  // 槽 2（BackSide 背面）：颜色层与辅助层均命中（Three.js 对 BackSide 翻转正面朝向，AUX_FS 原样输出几何法线 (0, 0, -1)）
  assert.equal(res.slotsA[2].alpha, 1);
  assert.equal(res.slotsA[2].id, res.ids.multi);
  assert.ok(Math.abs(res.slotsA[2].depth - 4) < 0.05, `back depth ${res.slotsA[2].depth}`);
  assert.ok(Math.abs(res.slotsA[2].normal[2] + 1) < 0.02, `back nz ${res.slotsA[2].normal[2]}`);
  // 槽 3（DoubleSide 但 visible: false）：颜色层与辅助层均不命中
  assert.equal(res.slotsA[3].alpha, 0);
  assert.equal(res.slotsA[3].id, 0);
  assert.equal(res.slotsA[3].depth, 1e10);
  // 实例网格 + 材质数组：槽 0 背面剔除，槽 1 DoubleSide 在平移位置命中
  assert.equal(res.slotsB[0].alpha, 0);
  assert.equal(res.slotsB[0].id, 0);
  assert.equal(res.slotsB[1].alpha, 1);
  assert.equal(res.slotsB[1].id, res.ids.instMulti);
  assert.ok(Math.abs(res.slotsB[1].depth - 4) < 0.05, `instMulti depth ${res.slotsB[1].depth}`);
  assert.ok(Math.abs(res.slotsB[1].normal[2] - 1) < 0.02, `instMulti nz ${res.slotsB[1].normal[2]}`);
});

test('普通单材质网格的辅助层着色器与渲染像素逐字节不变', async (t) => {
  const ORIGINAL_AUX_VS = `
varying vec3 vView;
varying vec3 vNormal;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vView = mv.xyz;
  vNormal = normalMatrix * normal;
  gl_Position = projectionMatrix * mv;
}`;
  const ORIGINAL_AUX_FS = `
uniform float uId;
uniform int uPass;
varying vec3 vView;
varying vec3 vNormal;
void main() {
  if (uPass == 0) { gl_FragColor = vec4(-vView.z, uId, 0.0, 1.0); return; }
  vec3 n = normalize(vNormal);
  gl_FragColor = vec4(gl_FrontFacing ? n : -n, 1.0);
}`;

  const res = await withMutedPage(t, (page) => page.evaluate(async ({ origVs, origFs }) => {
    const THREE = await import('three');
    const { createThreeSource } = await import('/beiming/sources/three/source.js');
    const [w, h] = [160, 90];
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(40, w / h, 0.1, 100);
    camera.position.set(0, 0, 0);
    camera.lookAt(0, 0, -1);
    camera.updateMatrixWorld(true);

    const geoA = new THREE.BoxGeometry(1.1, 0.9, 1.3);
    const matA = new THREE.MeshBasicMaterial({ color: 0x336699, side: THREE.FrontSide });
    const meshA = new THREE.Mesh(geoA, matA);
    meshA.position.set(-0.7, 0.1, -4.2);
    meshA.rotation.set(0.4, 0.6, 0.2);

    const geoB = new THREE.PlaneGeometry(1.0, 1.0);
    const matB = new THREE.MeshBasicMaterial({ color: 0x996633, side: THREE.DoubleSide });
    const meshB = new THREE.Mesh(geoB, matB);
    meshB.position.set(0.8, -0.1, -3.8);
    meshB.rotation.set(0.2, Math.PI - 0.3, 0);

    scene.add(meshA, meshB);
    let capturedRenderer = null;
    const seenShaders = [];
    const host = {
      now: () => 0,
      async load(_shot, { renderer }) {
        capturedRenderer = renderer;
        const origRender = renderer.render.bind(renderer);
        renderer.render = (sc, cam) => {
          if (sc === scene) {
            for (const m of [meshA, meshB]) {
              if (m.material.isShaderMaterial && m.material.uniforms?.uPass) {
                seenShaders.push({
                  vs: m.material.vertexShader,
                  fs: m.material.fragmentShader,
                  side: m.material.side,
                });
              }
            }
          }
          return origRender(sc, cam);
        };
        return {
          object: {
            scene, camera, entities: { box: meshA, card: meshB },
            dispose() { geoA.dispose(); geoB.dispose(); matA.dispose(); matB.dispose(); },
          },
          size: [w, h],
        };
      },
      apply() {},
      async measure() { return {}; },
    };
    const shot = { id: 's01', in: 0, out: 1, source: 'three', host: 'page', mode: 'native-code', tiers: { final: { samples: 1, scale: 1 } } };
    const session = await createThreeSource({ THREE, host }).open(shot, 'final', { seed: 1 });
    const actual = await session.render(0, {}, ['color', 'depth', 'objectId', 'normal']);

    // 在同一个 WebGLRenderer 上用原版 AUX_VS / AUX_FS 逐字节重渲参考辅助层
    const rt = new THREE.WebGLRenderTarget(w, h, { type: THREE.FloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
    const gl = capturedRenderer.getContext();
    const refMatA = new THREE.ShaderMaterial({ uniforms: { uId: { value: 1 }, uPass: { value: 0 } }, vertexShader: origVs, fragmentShader: origFs, side: THREE.FrontSide });
    const refMatB = new THREE.ShaderMaterial({ uniforms: { uId: { value: 2 }, uPass: { value: 0 } }, vertexShader: origVs, fragmentShader: origFs, side: THREE.DoubleSide });
    const renderRef = (pass) => {
      refMatA.uniforms.uPass.value = pass;
      refMatB.uniforms.uPass.value = pass;
      meshA.material = refMatA;
      meshB.material = refMatB;
      capturedRenderer.setRenderTarget(rt);
      capturedRenderer.setClearColor(0x000000, 0);
      capturedRenderer.render(scene, camera);
      const raw = new Float32Array(w * h * 4);
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.FLOAT, raw);
      const flipped = new Float32Array(raw.length);
      for (let y = 0; y < h; y++) flipped.set(raw.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
      meshA.material = matA;
      meshB.material = matB;
      return flipped;
    };
    const px0 = renderRef(0);
    const px1 = renderRef(1);
    const refDepth = new Float32Array(w * h);
    const refId = new Uint32Array(w * h);
    const refNormal = new Float32Array(w * h * 3);
    for (let i = 0; i < w * h; i++) {
      refDepth[i] = px0[i * 4 + 3] === 0 ? 1e10 : px0[i * 4];
      refId[i] = px0[i * 4 + 1];
      refNormal[i * 3] = px1[i * 4];
      refNormal[i * 3 + 1] = px1[i * 4 + 1];
      refNormal[i * 3 + 2] = px1[i * 4 + 2];
    }
    const b64 = (a) => {
      const u = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
      let s = '';
      for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
      return btoa(s);
    };
    const out = {
      seenShaders,
      actual: { depth: b64(actual.layers.depth.data), id: b64(actual.layers.objectId.data), normal: b64(actual.layers.normal.data) },
      ref: { depth: b64(refDepth), id: b64(refId), normal: b64(refNormal) },
    };
    rt.dispose();
    refMatA.dispose();
    refMatB.dispose();
    await session.close();
    return out;
  }, { origVs: ORIGINAL_AUX_VS, origFs: ORIGINAL_AUX_FS }));
  if (!res) return;
  assert.ok(res.seenShaders.length >= 4, `应捕获到普通网格在深度与法线两遍的辅助着色器，实际 ${res.seenShaders.length}`);
  for (const s of res.seenShaders) {
    assert.equal(s.vs, ORIGINAL_AUX_VS, '普通单材质网格的顶点着色器源码必须与原版 AUX_VS 逐字节一致');
    assert.equal(s.fs, ORIGINAL_AUX_FS, '普通单材质网格的片元着色器源码必须与原版 AUX_FS 逐字节一致');
  }
  for (const k of ['depth', 'id', 'normal']) {
    const a = Buffer.from(res.actual[k], 'base64');
    const b = Buffer.from(res.ref[k], 'base64');
    assert.equal(Buffer.compare(a, b), 0, `普通单材质网格的 ${k} 层像素必须与原版逐字节一致`);
  }
});

test('单材质 visible: false 的普通网格在辅助深度与读深度后期链上与主干逐字节一致', async (t) => {
  const ORIGINAL_AUX_VS = `
varying vec3 vView;
varying vec3 vNormal;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vView = mv.xyz;
  vNormal = normalMatrix * normal;
  gl_Position = projectionMatrix * mv;
}`;
  const ORIGINAL_AUX_FS = `
uniform float uId;
uniform int uPass;
varying vec3 vView;
varying vec3 vNormal;
void main() {
  if (uPass == 0) { gl_FragColor = vec4(-vView.z, uId, 0.0, 1.0); return; }
  vec3 n = normalize(vNormal);
  gl_FragColor = vec4(gl_FrontFacing ? n : -n, 1.0);
}`;

  const res = await withMutedPage(t, (page) => page.evaluate(async ({ origVs, origFs }) => {
    const THREE = await import('three');
    const { createThreeSource } = await import('/beiming/sources/three/source.js');
    const [w, h] = [160, 90];
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(40, w / h, 0.1, 100);
    camera.position.set(0, 0, 0);
    camera.lookAt(0, 0, -1);
    camera.updateMatrixWorld(true);

    // 单材质且 visible: false 的普通网格放在画面正中 z = -4（前表面在 z = -3.5）
    const geoHidden = new THREE.BoxGeometry(1.0, 1.0, 1.0);
    const matHidden = new THREE.MeshBasicMaterial({ color: 0xff8800, side: THREE.FrontSide, visible: false });
    const meshHidden = new THREE.Mesh(geoHidden, matHidden);
    meshHidden.position.set(0, 0, -4);

    // 另一块可见单材质普通网格放在右侧对照
    const geoShown = new THREE.BoxGeometry(0.8, 0.8, 0.8);
    const matShown = new THREE.MeshBasicMaterial({ color: 0x2266aa, side: THREE.FrontSide });
    const meshShown = new THREE.Mesh(geoShown, matShown);
    meshShown.position.set(1.3, 0, -4.5);

    scene.add(meshHidden, meshShown);

    // 读深度的后期通道：把 tDepth 的平面深度（R）与命中标记（A）写进输出像素，并带上场景颜色 R
    const postMat = new THREE.ShaderMaterial({
      uniforms: { tInput: { value: null }, tDepth: { value: null } },
      vertexShader: 'void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: `
        uniform sampler2D tInput;
        uniform sampler2D tDepth;
        void main() {
          vec4 c = texelFetch(tInput, ivec2(gl_FragCoord.xy), 0);
          vec4 d = texelFetch(tDepth, ivec2(gl_FragCoord.xy), 0);
          gl_FragColor = vec4(d.r, d.a, c.r, 1.0);
        }`,
      blending: THREE.NoBlending,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    const postPass = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), postMat);
    postPass.frustumCulled = false;

    let capturedRenderer = null;
    const host = {
      now: () => 0,
      async load(_shot, { renderer }) {
        capturedRenderer = renderer;
        return {
          object: {
            scene,
            camera,
            entities: { hidden: meshHidden, shown: meshShown },
            dispose() {
              geoHidden.dispose();
              geoShown.dispose();
              matHidden.dispose();
              matShown.dispose();
              postPass.geometry.dispose();
              postMat.dispose();
            },
          },
          size: [w, h],
          post: [postPass],
        };
      },
      apply() {},
      async measure() { return {}; },
    };
    const shot = { id: 's01', in: 0, out: 1, source: 'three', host: 'page', mode: 'native-code', tiers: { final: { samples: 1, scale: 1 } } };
    const session = await createThreeSource({ THREE, host }).open(shot, 'final', { seed: 1 });
    const actual = await session.render(0, {}, ['color', 'depth', 'objectId', 'normal']);

    // 在同一个 WebGLRenderer 上按主干旧版逻辑（不透传 material.visible，默认 visible: true）重渲参考辅助层与读深度后期
    const gl = capturedRenderer.getContext();
    const makeRt = () => new THREE.WebGLRenderTarget(w, h, { type: THREE.FloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
    const rtColor = makeRt(), rtDepth = makeRt(), rtPost = makeRt();
    const postCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    const readFlip = (target) => {
      capturedRenderer.setRenderTarget(target);
      const raw = new Float32Array(w * h * 4);
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.FLOAT, raw);
      const out = new Float32Array(raw.length);
      for (let y = 0; y < h; y++) out.set(raw.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
      return out;
    };
    // 1. 场景颜色（隐藏材质在颜色遍不画）
    capturedRenderer.setRenderTarget(rtColor);
    capturedRenderer.setClearColor(0x000000, 0);
    capturedRenderer.render(scene, camera);

    // 2. 主干旧版辅助材质（不带 visible，默认可见；'hidden' < 'shown' 所以编号分别为 1 和 2）
    const refHidden = new THREE.ShaderMaterial({ uniforms: { uId: { value: 1 }, uPass: { value: 0 } }, vertexShader: origVs, fragmentShader: origFs, side: THREE.FrontSide });
    const refShown = new THREE.ShaderMaterial({ uniforms: { uId: { value: 2 }, uPass: { value: 0 } }, vertexShader: origVs, fragmentShader: origFs, side: THREE.FrontSide });
    const renderAuxRef = (pass, into) => {
      refHidden.uniforms.uPass.value = pass;
      refShown.uniforms.uPass.value = pass;
      meshHidden.material = refHidden;
      meshShown.material = refShown;
      capturedRenderer.setRenderTarget(into);
      capturedRenderer.setClearColor(0x000000, 0);
      capturedRenderer.render(scene, camera);
      meshHidden.material = matHidden;
      meshShown.material = matShown;
    };
    renderAuxRef(0, rtDepth);
    const px0 = readFlip(rtDepth);
    // 3. 读深度后期链
    postMat.uniforms.tInput.value = rtColor.texture;
    postMat.uniforms.tDepth.value = rtDepth.texture;
    capturedRenderer.setRenderTarget(rtPost);
    capturedRenderer.setClearColor(0x000000, 0);
    capturedRenderer.render(postPass, postCam);
    const refColor = readFlip(rtPost);

    renderAuxRef(1, rtDepth);
    const px1 = readFlip(rtDepth);

    const refDepth = new Float32Array(w * h);
    const refId = new Uint32Array(w * h);
    const refNormal = new Float32Array(w * h * 3);
    for (let i = 0; i < w * h; i++) {
      refDepth[i] = px0[i * 4 + 3] === 0 ? 1e10 : px0[i * 4];
      refId[i] = px0[i * 4 + 1];
      refNormal[i * 3] = px1[i * 4];
      refNormal[i * 3 + 1] = px1[i * 4 + 1];
      refNormal[i * 3 + 2] = px1[i * 4 + 2];
    }
    const b64 = (a) => {
      const u = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
      let s = '';
      for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
      return btoa(s);
    };
    const center = Math.floor(h / 2) * w + Math.floor(w / 2);
    const out = {
      centerActual: {
        depth: actual.layers.depth.data[center],
        id: actual.layers.objectId.data[center],
        postDepth: actual.layers.color.data[center * 4],
        postHit: actual.layers.color.data[center * 4 + 1],
      },
      centerRef: {
        depth: refDepth[center],
        id: refId[center],
        postDepth: refColor[center * 4],
        postHit: refColor[center * 4 + 1],
      },
      actual: {
        color: b64(actual.layers.color.data),
        depth: b64(actual.layers.depth.data),
        id: b64(actual.layers.objectId.data),
        normal: b64(actual.layers.normal.data),
      },
      ref: {
        color: b64(refColor),
        depth: b64(refDepth),
        id: b64(refId),
        normal: b64(refNormal),
      },
    };
    rtColor.dispose();
    rtDepth.dispose();
    rtPost.dispose();
    refHidden.dispose();
    refShown.dispose();
    await session.close();
    return out;
  }, { origVs: ORIGINAL_AUX_VS, origFs: ORIGINAL_AUX_FS }));
  if (!res) return;
  // 画面正中是 visible: false 的单材质普通方块（前表面 z = -3.5），辅助深度与读深度后期均须命中并与主干一致
  assert.equal(res.centerActual.id, 1, `单材质隐藏网格中心像素 objectId 应为 1，实际 ${res.centerActual.id}`);
  assert.ok(Math.abs(res.centerActual.depth - 3.5) < 0.05, `单材质隐藏网格中心深度应约 3.5，实际 ${res.centerActual.depth}`);
  assert.equal(res.centerActual.postHit, 1, `读深度后期通道在隐藏网格中心应收到命中 1，实际 ${res.centerActual.postHit}`);
  assert.ok(Math.abs(res.centerActual.postDepth - 3.5) < 0.05, `读深度后期通道在隐藏网格中心应收到深度约 3.5，实际 ${res.centerActual.postDepth}`);
  for (const k of ['color', 'depth', 'id', 'normal']) {
    const a = Buffer.from(res.actual[k], 'base64');
    const b = Buffer.from(res.ref[k], 'base64');
    assert.equal(Buffer.compare(a, b), 0, `单材质 visible: false 网格的 ${k} 层（含读深度后期输出）必须与主干逐字节一致`);
  }
});
