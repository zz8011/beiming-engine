// 离屏出片 · 同进程多部片并发基准（tools/offscreen/bench.mjs）：一个进程、一个 GPUDevice 同时出 N 部片，并发不得改变像素。
// 缺可选依赖或拿不到 GPU 时（命令退出 3）跳过。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runFilms } from '../../tools/offscreen/bench.mjs';
import { loadGpu } from '../../engine/offscreen/load.mjs';
import { createHost } from '../../core/backends/webgpu/host.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const run = args => spawnSync(process.execPath, [join(ROOT, 'tools/offscreen/bench.mjs'), ...args, '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 180000 });

test('1、2、4 部片并发：每档有吞吐数字，同一部片的逐帧哈希与单部片基线相同', { timeout: 200000 }, t => {
  const r = run(['tests/offscreen/fixtures/demo-ink.mjs', '--films', '1,2,4', '--frames', '12', '--size', '320x180']);
  const e = JSON.parse(r.stdout);
  if (r.status === 3) return t.skip(`离屏基准不可用：${e.error.message}`);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(e.data.runs.map(x => x.films), [1, 2, 4]);
  for (const x of e.data.runs) {
    assert.equal(x.totalFrames, x.films * 12);
    assert.ok(x.totalFps > 0 && x.perFilmFps > 0, JSON.stringify(x));
    assert.equal(x.deterministic, true, `${x.films} 部并发时像素与单部不同`);
  }
});

test('--encode：每部片各接一个编码器，帧数核对通过', { timeout: 200000 }, t => {
  const r = run(['tests/offscreen/fixtures/demo-ink.mjs', '--films', '2', '--frames', '12', '--size', '320x180', '--encode']);
  const e = JSON.parse(r.stdout);
  if (r.status === 3) return t.skip(`离屏基准不可用：${e.error.message}`);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(e.data.encode, true);
  assert.equal(e.data.runs[0].deterministic, true);
});

// 机器上有没有能用的 NVENC：试编一帧
const hasNvenc = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=256x256', '-frames:v', '1', '-c:v', 'h264_nvenc', '-f', 'null', '-'], { stdio: 'ignore' }).status === 0;

test('--encode --encoder nvenc：每部片接 NVENC，信封记下用的编码器', { timeout: 200000, skip: !hasNvenc && '没有可用的 NVENC' }, t => {
  const r = run(['tests/offscreen/fixtures/demo-ink.mjs', '--films', '2', '--frames', '12', '--size', '320x180', '--encode', '--encoder', 'nvenc']);
  const e = JSON.parse(r.stdout);
  if (r.status === 3) return t.skip(`离屏基准不可用：${e.error.message}`);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(e.data.encode, true);
  assert.equal(e.data.encoder, 'nvenc');
  assert.equal(e.data.runs[0].deterministic, true);
});

test('计时渲染遍不做逐帧哈希；独立验证遍仍返回每一帧的哈希', async t => {
  let gpu;
  try { gpu = await loadGpu(); (await createHost({ gpu, width: 64, height: 64 })).dispose(); }
  catch (e) { if (e.code?.startsWith('env.') || e.code?.startsWith('ENV_')) return t.skip(e.message); throw e; }
  const opts = { gpu, n: 1, file: join(ROOT, 'tests/offscreen/fixtures/demo-ink.mjs'), width: 64, height: 64, fps: 24, frames: 4, inflight: 3, encode: false };
  const timed = await runFilms({ ...opts, verify: false });
  assert.deepEqual(timed.hashes, [[]], '计时遍不应产生哈希');
  const verified = await runFilms({ ...opts, verify: true });
  assert.equal(verified.hashes[0].length, 4);
});

test('用法错误：--films 含 0 或非数字、--frames 不是正整数 → 退出 2', () => {
  for (const args of [['tests/offscreen/fixtures/demo-ink.mjs', '--films', '1,0'], ['tests/offscreen/fixtures/demo-ink.mjs', '--films', 'a'], ['tests/offscreen/fixtures/demo-ink.mjs', '--frames', '0']]) {
    const r = run(args);
    assert.equal(r.status, 2, `${args.join(' ')}\n${r.stderr}`);
    assert.equal(JSON.parse(r.stdout).error.code, 'usage.bad-value');
  }
});

test('用法错误：--fps 小于 1（0 或负数）→ 退出 2（usage.bad-value）', () => {
  for (const badFps of ['0', '-24']) {
    const r = run(['tests/offscreen/fixtures/demo-ink.mjs', '--fps', badFps]);
    assert.equal(r.status, 2, `--fps ${badFps} 应退出 2，实际 ${r.status}：\n${r.stderr}`);
    assert.equal(JSON.parse(r.stdout).error.code, 'usage.bad-value');
  }
});

test('runFilms 异常路径清理：创建后续宿主、加载作品或启动编码器抛错时释放已创建的宿主与 GPU 设备', async t => {
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'beiming-bench-cleanup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const badWork = join(dir, 'bad-work.mjs');
  fs.writeFileSync(badWork, 'export function build() { throw new Error("作品加载失败"); }\n');
  const okWork = join(dir, 'ok-work.mjs');
  fs.writeFileSync(okWork, 'export function build() { return { render() {} }; }\n');

  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const prevNavGpuDesc = globalThis.navigator ? Object.getOwnPropertyDescriptor(globalThis.navigator, 'gpu') : undefined;
  t.after(() => {
    if (prevNavDesc) {
      if (prevNavGpuDesc) Object.defineProperty(globalThis.navigator, 'gpu', prevNavGpuDesc);
      else if (globalThis.navigator && 'gpu' in globalThis.navigator) delete globalThis.navigator.gpu;
    } else {
      delete globalThis.navigator;
    }
  });

  function setupMockGpu({ failInitAt = 0 } = {}) {
    let initCount = 0;
    let deviceDestroyed = 0;
    const disposedRenderers = [];
    const mockDevice = {
      limits: { maxTextureDimension2D: 8192 },
      adapterInfo: { vendor: 'mock', architecture: 'mock', description: 'mock' },
      addEventListener() {},
      removeEventListener() {},
      destroy() { deviceDestroyed++; },
    };
    const mockNavGpu = {
      async requestAdapter() {
        return { features: [], async requestDevice() { return mockDevice; } };
      },
    };
    if (!globalThis.navigator) Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true, writable: true });
    Object.defineProperty(globalThis.navigator, 'gpu', { value: mockNavGpu, configurable: true, writable: true });

    class MockRenderer {
      constructor({ device }) {
        this.id = ++initCount;
        this.backend = { isWebGPUBackend: true, device };
      }
      async init() {
        if (failInitAt && this.id === failInitAt) throw new Error(`模拟第 ${this.id} 个宿主初始化失败`);
      }
      setSize() {}
      setRenderTarget() {}
      dispose() { disposedRenderers.push(this.id); }
    }
    class MockRenderTarget {
      dispose() {}
    }
    const gpu = { THREE: { WebGPURenderer: MockRenderer, RenderTarget: MockRenderTarget, SRGBColorSpace: 'srgb' }, TSL: {} };
    return { gpu, getState: () => ({ deviceDestroyed, disposedRenderers }) };
  }

  // 1) 第 2 个 createHost 失败：第 1 个宿主及其设备必须被释放
  {
    const m = setupMockGpu({ failInitAt: 2 });
    await assert.rejects(() => runFilms({ gpu: m.gpu, n: 2, file: okWork, width: 64, height: 64, fps: 24, frames: 2, inflight: 1, encode: false }), /初始化失败/);
    assert.equal(m.getState().deviceDestroyed, 1, '第 2 个宿主初始化失败时必须销毁第 1 个宿主的 GPU 设备');
    assert.deepEqual(m.getState().disposedRenderers, [2, 1], '失败的第 2 个宿主与已创建的第 1 个宿主均应被 dispose');
  }

  // 2) h.load(file) 失败：已创建的 2 个宿主与 GPU 设备必须逆序释放
  {
    const m = setupMockGpu();
    await assert.rejects(() => runFilms({ gpu: m.gpu, n: 2, file: badWork, width: 64, height: 64, fps: 24, frames: 2, inflight: 1, encode: false }), /作品加载失败/);
    assert.equal(m.getState().deviceDestroyed, 1, '作品加载失败时必须销毁 GPU 设备');
    assert.deepEqual(m.getState().disposedRenderers, [2, 1], '应先释放共用设备的宿主，最后释放主宿主');
  }

  // 3) startEncoder 抛错：已创建的宿主与 GPU 设备必须被释放
  {
    const m = setupMockGpu();
    await assert.rejects(() => runFilms({ gpu: m.gpu, n: 2, file: okWork, width: 64, height: 64, fps: 24, frames: 2, inflight: 1, encode: true, tmp: dir, encoder: 'invalid-enc' }));
    assert.equal(m.getState().deviceDestroyed, 1, '启动编码器抛错时必须销毁 GPU 设备');
    assert.deepEqual(m.getState().disposedRenderers, [2, 1], '启动编码器抛错时必须释放所有宿主');
  }
});
