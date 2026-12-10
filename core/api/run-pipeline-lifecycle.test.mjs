// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { compile, render } from './verbs.mjs';
import { captureRun } from './run-pipeline.mjs';
import { packetToMuxBytes } from './mux-codec.mjs';

const spec = {
  irVersion: '1.0', id: 'pipeline', seed: 0, output: { size: [2, 2], fps: '24/1', frames: 1 },
  shots: [{ id: 'shot', in: 0, out: 1, backend: 'page', module: 'shot.mjs', colorRef: 'srgb' }],
};
const packet = { frame: 0, width: 2, height: 2, format: 'rgba8', colorSpace: 'srgb', pixels: new Uint8Array(16) };
const backend = { id: 'page', deviceClass: 'cpu', async open() { return { renderFrame: () => packet, close() {} }; } };
const registry = new Map([['page', backend]]);

test('执行器等待下游写入时取消会立即通知下游，并等待其清理结束', async () => {
  const ac = new AbortController();
  const blocked = Promise.withResolvers(), entered = Promise.withResolvers();
  const cleanup = Promise.withResolvers();
  let notified = false, settled = false;
  const run = captureRun(compile(spec).plan, { signal: ac.signal, backendRegistry: registry }, {
    onOrderedPacket() { entered.resolve(); return blocked.promise; },
    async onAbort() { notified = true; blocked.reject(new Error('写端已关闭')); await cleanup.promise; },
  }).finally(() => { settled = true; });
  const rejected = assert.rejects(run, (err) => err === ac.signal.reason || err.code === 'ABORTED');
  await entered.promise;
  ac.abort();
  await nextTurn();
  const observed = { notified, settled };
  blocked.resolve();
  cleanup.resolve();
  await rejected;
  assert.deepEqual(observed, { notified: true, settled: false });
});

test('显式短 PCM 按调用方采样率补齐至视频末帧', async () => {
  for (const [sampleRate, samples] of [[48000, 2000], [44100, 1838]]) {
    const channel = new Float32Array([0.1, -0.1]);
    const { audio } = await render(compile(spec).plan, { backendRegistry: registry, audio: { left: channel, right: channel, sampleRate } });
    for (const side of [audio.left, audio.right]) {
      assert.equal(side.length, samples);
      assert.ok(side[0] > 0);
      assert.ok(side.subarray(2).every((x) => x === 0));
    }
  }
});

test('线性 rgba8 转为 sRGB 时只编码 RGB 并保留原始帧包', () => {
  const pixels = new Uint8Array([0, 128, 255, 123]);
  const bytes = packetToMuxBytes({ ...packet, width: 1, height: 1, pixels, colorSpace: 'linear-rec709' }, 'rgba');
  assert.deepEqual([...bytes], [0, 188, 255, 123]);
  assert.deepEqual([...pixels], [0, 128, 255, 123]);
});

test('流式临时文件同步失败会先关闭句柄再删除', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bm-part-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const open = fs.open.bind(fs), rm = fs.rm.bind(fs), calls = [];
  t.mock.method(fs, 'open', async (file, ...args) => {
    const fh = await open(file, ...args);
    if (String(file).includes('.part.')) {
      const close = fh.close.bind(fh);
      t.mock.method(fh, 'sync', async () => { throw new Error('同步失败'); });
      t.mock.method(fh, 'close', async () => { await close(); calls.push('close'); });
    }
    return fh;
  });
  t.mock.method(fs, 'rm', async (file, ...args) => {
    if (String(file).includes('.part.')) calls.push('rm');
    return rm(file, ...args);
  });
  await assert.rejects(captureRun(compile(spec).plan, {
    backendRegistry: registry, out: path.join(dir, 'video.raw'), streaming: true,
  }), /同步失败/);
  assert.deepEqual(calls, ['close', 'rm']);
  assert.deepEqual(await fs.readdir(dir), []);
});
