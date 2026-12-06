import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createOffscreenRenderBackend, openOffscreenHost, probeOffscreenGpu } from './host.mjs';
import { startSource } from '../page/host.mjs';
import { compareHostFrames } from './host.mjs';

const SHOT = `
export function build({ THREE, size }) {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(40, size[0] / size[1], 0.1, 100);
  camera.position.set(0, 0, 4);
  scene.background = new THREE.Color(0x456789);
  scene.fog = new THREE.Fog(0x456789, 1, 9);
  const box = new THREE.InstancedMesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }), 1);
  box.setColorAt(0, new THREE.Color(0x0000ff));
  box.setMatrixAt(0, new THREE.Matrix4());
  scene.add(box);
  return { scene, camera, entities: { box }, state(f) { box.rotation.y = f ? Math.PI : -Math.PI / 4; }, meta() { return { anchors: { 'box#center': [0, 0, 0] } }; }, dispose() { box.geometry.dispose(); box.material.dispose(); } };
}`;

const DUAL_HOST_SHOT = `
export function build({ THREE, size }) {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(40, size[0] / size[1], 0.1, 100);
  camera.position.set(0, 0, 4);
  const box = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial({ color: 0x3060a0 }));
  box.rotation.set(0.3, 0.5, 0.1);
  scene.add(box);
  return { scene, camera, entities: { box }, state() {}, meta() { return {}; }, dispose() { box.geometry.dispose(); box.material.dispose(); } };
}`;

function flipY(pixels, width, height) {
  const out = new Float32Array(pixels.length);
  for (let y = 0; y < height; y++) out.set(pixels.subarray((height - 1 - y) * width * 4, (height - y) * width * 4), y * width * 4);
  return out;
}

for (const override of [false, true]) {
  test(`Dawn 并发白盒 AOV 与材质恢复（override=${override}）`, async (t) => {
    const probed = await probeOffscreenGpu();
    if (!probed.available) return t.skip(probed.reason);
    const dir = await mkdtemp(join(tmpdir(), 'beiming-white-box-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, 'box.mjs'), `
      export function build({ THREE }) {
        const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(50, 1, 0.1, 100);
        camera.position.z = 4;
        const box = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshBasicMaterial({ color: 0xffffff }));
        scene.add(box);
        ${override ? `scene.overrideMaterial = new THREE.MeshBasicMaterial({ color: 0xff0000 });
        scene.backgroundNode = THREE.TSL.color(0x00ff00);` : ''}
        return { scene, camera, entities: { box }, state(f) {
          box.position.set(f === 0 ? -0.5 : f === 1 ? 0.5 : 0, 0, f === 1 ? -1 : 0);
          box.material.color.set(f === 0 ? 0xff0000 : f === 1 ? 0x0000ff : 0xffffff);
        }, meta() { return {}; },
          dispose() { box.geometry.dispose(); box.material.dispose(); scene.overrideMaterial?.dispose(); } };
      }`);
    const session = await createOffscreenRenderBackend().open({ input: input('offscreen', 'box.mjs'), env: { filmDir: dir } });
    t.after(() => session.close());
    const opts = { aov: ['depth', 'normal', 'objectId'] }, center = 32 * 64 + 32;
    const frames = await Promise.all([session.renderFrame(0, opts), session.renderFrame(1, opts)]);
    for (const [index, frame] of frames.entries()) {
      assert.equal(frame.aux.get('objectId')[center], 1);
      assert.ok(Math.abs(frame.aux.get('depth')[center] - (index === 0 ? 3 : 4)) < 0.001,
        `frame ${index} 必须保留自己的 state(f) 位移与深度`);
      assert.deepEqual([...frame.aux.get('normal').subarray(center * 3, center * 3 + 3)], [0, 0, 1]);
      assert.equal(frame.aux.get('objectId')[0], 0);
      assert.equal(frame.aux.get('depth')[0], 1e10);
      const rgb = [...frame.pixels.subarray(center * 4, center * 4 + 3)];
      assert.deepEqual(rgb, override || index === 0 ? [0x3c00, 0, 0] : [0, 0, 0x3c00],
        `frame ${index} 的材质颜色不得被另一帧覆盖`);
    }
    const { pixels } = await session.renderFrame(0);
    const rgb = (index) => [...pixels.subarray(index * 4, index * 4 + 3)];
    assert.deepEqual(rgb(center), [0x3c00, 0, 0]);
    if (override) assert.deepEqual(rgb(0), [0, 0x3c00, 0]);
  });
}

const input = (host, entry, size = 64) => ({
  film: 'webgpu-backend-probe',
  output: { size: [size, size], fps: '24/1' },
  shot: { id: 's01', in: 0, out: 2, source: 'three', host, mode: 'native-code', entry, colorRef: 'display', seed: 7 },
});

test('Node + Dawn 的 WebGPU RenderBackend 实跑 FramePacket、AOV 与 sceneQuery', async (t) => {
  const probed = await probeOffscreenGpu();
  console.log(`[webgpu] Dawn available=${probed.available}${probed.reason ? ` reason=${probed.reason}` : ''}`);
  if (!probed.available) {
    t.skip(`Node + Dawn 不可用：${probed.reason}`);
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), 'beiming-webgpu-backend-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'box.shot.mjs'), SHOT);
  const backend = createOffscreenRenderBackend();
  const session = await backend.open({ input: input('offscreen', 'box.shot.mjs'), env: { filmDir: dir } });
  t.after(() => session.close());

  const packet = await session.renderFrame(0, { aov: ['depth', 'normal', 'objectId'] });
  assert.equal(packet.width, 64);
  assert.equal(packet.height, 64);
  assert.equal(packet.format, 'rgba16f');
  assert.equal(packet.pixels.length, 64 * 64 * 4);
  assert.equal(packet.aux.get('depth').length, 64 * 64);
  assert.equal(packet.aux.get('normal').length, 64 * 64 * 3);
  assert.equal(packet.aux.get('objectId').length, 64 * 64);
  const center = 32 * 64 + 32;
  const normalAt = (frame) => frame.aux.get('normal').slice(3 * center, 3 * center + 3);
  const normal = normalAt(packet);
  assert.ok(normal[0] < -0.6 && normal[2] > 0.6 && Math.abs(Math.hypot(...normal) - 1) < 1e-5, String(normal));
  assert.equal(packet.aux.get('objectId')[center], 1);
  assert.ok(Math.abs(packet.aux.get('depth')[center] - 4) < 0.1);
  assert.equal(packet.aux.get('depth')[0], 1e10);
  assert.equal(packet.aux.get('objectId')[0], 0);
  assert.deepEqual([...packet.aux.get('normal').slice(0, 3)], [0, 0, 0]);
  const back = normalAt(await session.renderFrame(1, { aov: ['normal'] }));
  assert.ok(back[2] > 0.9 && Math.abs(Math.hypot(...back) - 1) < 1e-5, String(back));
  console.log(`[webgpu] front=${normal} back=${back} depth=${packet.aux.get('depth')[center]} id=${packet.aux.get('objectId')[center]}`);
  assert.deepEqual(await session.queryScene(0, { kind: 'anchor', of: ['box'] }), {
    kind: 'anchor',
    items: [{ a: 'box#center', value: 0, unit: 'm', at: [0, 0, 0] }],
  });
});

test('Chromium WebGL2 与 Node + Dawn 双宿主像素对拍', async (t) => {
  if (process.env.BEIMING_DUAL_HOST !== '1') {
    console.log('[dual-host] 默认测试闸门不并行启动 Chromium；设置 BEIMING_DUAL_HOST=1 可执行实机对拍');
    t.skip('设置 BEIMING_DUAL_HOST=1 执行双宿主对拍');
    return;
  }
  let pageSource;
  try { pageSource = await startSource(); } catch (error) {
    if (error.code !== 'env.webgl-unavailable') throw error;
    t.skip(error.message);
    return;
  }
  t.after(() => pageSource.stop());
  const probed = await probeOffscreenGpu();
  console.log(`[dual-host] Dawn available=${probed.available} Chromium available=${Boolean(pageSource)}`);
  if (!probed.available) {
    t.skip(`双宿主对拍未运行：Dawn=${probed.available} Chromium=${Boolean(pageSource)}`);
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), 'beiming-dual-host-'));
  const workspace = await mkdtemp(join(tmpdir(), 'beiming-dual-page-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
  });
  await writeFile(join(dir, 'box.shot.mjs'), DUAL_HOST_SHOT);
  const entry = `data:text/javascript,${encodeURIComponent(DUAL_HOST_SHOT)}`;
  const page = await pageSource.open(input('page', entry, 256), { lock: null, tier: 'final', workspace, filmDir: fileURLToPath(new URL('../page/', import.meta.url)) });
  const offscreen = await openOffscreenHost();
  const gpu = await offscreen.open(input('offscreen', 'box.shot.mjs', 256), { filmDir: dir });
  try {
    const pageFrame = await page.render(0, {}, ['color']);
    const raw = await readFile(join(workspace, pageFrame.layers.color.file));
    const pagePixels = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
    const gpuFrame = await gpu.render(0, {}, ['color', 'meta']);
    const result = compareHostFrames(pagePixels, gpuFrame.colorF32, { width: 256, height: 256 });
    console.log(`[dual-host] PSNR=${result.psnrDb} dB diff>5=${result.diffOver5Ratio} maxChannelDiff=${result.maxChannelDiff}`);
    assert.equal(result.ok, true, `双宿主像素对拍失败：${JSON.stringify(result)}`);
    const flipped = compareHostFrames(pagePixels, flipY(gpuFrame.colorF32, 256, 256), { width: 256, height: 256 });
    assert.ok(flipped.psnrDb < 40, `Y 翻转负向对照必须失败，实际 PSNR=${flipped.psnrDb} dB`);
  } finally {
    await page.close();
    await gpu.close();
    await offscreen.close();
  }
  await writeFile(join(dir, 'normals.mjs'), SHOT);
  const normalPage = await pageSource.open(input('page', `data:text/javascript,${encodeURIComponent(SHOT)}`), { lock: null, tier: 'final', workspace, filmDir: fileURLToPath(new URL('../page/', import.meta.url)) });
  t.after(() => normalPage.close());
  const normalGpu = await createOffscreenRenderBackend().open({ input: input('offscreen', 'normals.mjs'), env: { filmDir: dir } });
  t.after(() => normalGpu.close());
  for (const frame of [0, 1]) {
    const result = await normalPage.render(frame, {}, ['color', 'normal']);
    const bytes = await readFile(join(workspace, result.layers.normal.file));
    const normals = (await normalGpu.renderFrame(frame, { aov: ['normal'] })).aux.get('normal');
    const offset = (32 * 64 + 32) * 3;
    for (let axis = 0; axis < 3; axis++) assert.ok(Math.abs(bytes.readFloatLE((offset + axis) * 4) - normals[offset + axis]) < 1e-5);
  }
});
