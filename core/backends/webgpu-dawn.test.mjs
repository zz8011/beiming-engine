import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createOffscreenRenderBackend, openOffscreenHost, probeOffscreenGpu } from '../../beiming/host/offscreen/host.mjs';
import { startSource } from '../../beiming/host/page/host.mjs';
import { compareHostFrames } from '../../beiming/host/offscreen/host.mjs';

const SHOT = `
export function build({ THREE, size }) {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(40, size[0] / size[1], 0.1, 100);
  camera.position.set(0, 0, 4);
  const box = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial({ color: 0x3060a0 }));
  box.rotation.set(0.3, 0.5, 0.1);
  scene.add(box);
  return { scene, camera, entities: { box }, state() {}, meta() { return { anchors: { 'box#center': [0, 0, 0] } }; }, dispose() { box.geometry.dispose(); box.material.dispose(); } };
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
  assert.ok(packet.aux.get('objectId').some((id) => id === 1));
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
  const probed = await probeOffscreenGpu();
  let pageSource;
  try { pageSource = await startSource(); } catch (error) { pageSource = null; console.log(`[dual-host] Chromium unavailable: ${String(error.message).split('\n')[0]}`); }
  console.log(`[dual-host] Dawn available=${probed.available} Chromium available=${Boolean(pageSource)}`);
  if (!probed.available || !pageSource) {
    t.skip(`双宿主对拍未运行：Dawn=${probed.available} Chromium=${Boolean(pageSource)}`);
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), 'beiming-dual-host-'));
  const workspace = await mkdtemp(join(tmpdir(), 'beiming-dual-page-'));
  t.after(async () => {
    await pageSource.stop();
    await rm(dir, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
  });
  await writeFile(join(dir, 'box.shot.mjs'), DUAL_HOST_SHOT);
  const entry = `data:text/javascript,${encodeURIComponent(DUAL_HOST_SHOT)}`;
  const page = await pageSource.open(input('page', entry, 256), { lock: null, tier: 'final', workspace, filmDir: fileURLToPath(new URL('../../beiming/host/page/', import.meta.url)) });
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
});
