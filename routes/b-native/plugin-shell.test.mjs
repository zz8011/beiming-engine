// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createNativePluginShellBackend } from './plugin-shell.mjs';

function makePacket(frame = 0) {
  const width = 2;
  const height = 2;
  const pixels = Buffer.alloc(width * height * 4, 128);
  return { frame, width, height, colorSpace: 'srgb', format: 'rgba8', pixels: pixels.toString('base64') };
}

class MockChild extends EventEmitter {
  constructor({ stdoutData = [], exitCode = 0, stderrData = [], delay = 0 } = {}) {
    super();
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    this.killed = false;
    this.exitCode = exitCode;
    this.stdoutData = stdoutData;
    this.stderrData = stderrData;
    this.delay = delay;
  }

  kill(signal) {
    this.killed = true;
    this.signal = signal;
  }

  run() {
    setTimeout(() => {
      for (const d of this.stdoutData) this.stdout.emit('data', Buffer.from(d));
      for (const d of this.stderrData) this.stderr.emit('data', Buffer.from(d));
      this.emit('exit', this.exitCode);
    }, this.delay);
  }
}

function mockSpawn(stdoutData, { exitCode = 0, delay = 0 } = {}) {
  return (_cmd, _args, _opts) => {
    const child = new MockChild({ stdoutData, exitCode, delay });
    child.run();
    return child;
  };
}

test('插件壳导出符合 RenderBackend 契约的对象', () => {
  const backend = createNativePluginShellBackend({ binaryPath: '/bin/raea' });
  assert.equal(backend.id, 'native-raea');
  assert.equal(backend.deviceClass, 'gpu');
  assert.ok(typeof backend.open === 'function');
  assert.ok(backend.capabilities && Array.isArray(backend.capabilities.tags));
  assert.ok(backend.capabilities.tags.includes('native-raea'));
  assert.ok(backend.capabilities.tags.includes('external-plugin'));
});

test('插件壳可注册进模拟的 RenderBackendRegistry', () => {
  const registry = new Map();
  const backend = createNativePluginShellBackend({ binaryPath: '/bin/raea', id: 'bne-1' });
  assert.ok(!registry.has(backend.id));
  registry.set(backend.id, backend);
  assert.equal(registry.get('bne-1').deviceClass, 'gpu');
});

test('open().render() 返回有效帧包', async () => {
  const packet = makePacket(7);
  const spawnImpl = mockSpawn([JSON.stringify(packet)]);
  const backend = createNativePluginShellBackend({ binaryPath: '/bin/raea', spawnImpl });
  const session = backend.open();
  const result = await session.render({ frame: 7, width: 2, height: 2, colorSpace: 'srgb', format: 'rgba8' });
  assert.equal(result.frame, 7);
  assert.equal(result.width, 2);
  assert.equal(result.height, 2);
  assert.ok(Buffer.isBuffer(result.pixels));
  assert.equal(result.pixels.length, 16);
});

test('缺 binaryPath 时抛出 ENV_MISSING_TOOL', () => {
  assert.throws(() => createNativePluginShellBackend({}), err => err.code === 'ENV_MISSING_TOOL');
  assert.throws(() => createNativePluginShellBackend({ binaryPath: '' }), err => err.code === 'ENV_MISSING_TOOL');
});

test('外部取消会干净停止子进程', async () => {
  const spawnImpl = mockSpawn([], { delay: 100 });
  const backend = createNativePluginShellBackend({ binaryPath: '/bin/raea', spawnImpl, timeoutMs: 5000 });
  const session = backend.open();
  const controller = new AbortController();
  const promise = session.render({ frame: 0, width: 1, height: 1, colorSpace: 'srgb', format: 'rgba8' }, controller.signal);
  setTimeout(() => controller.abort(), 10);
  await assert.rejects(promise, err => err.name === 'AbortError');
});

test('外部渲染器非零退出返回可理解错误', async () => {
  const spawnImpl = mockSpawn(['bad'], { exitCode: 1 });
  const backend = createNativePluginShellBackend({ binaryPath: '/bin/raea', spawnImpl });
  const session = backend.open();
  await assert.rejects(
    session.render({ frame: 0, width: 1, height: 1, colorSpace: 'srgb', format: 'rgba8' }),
    /退出码 1/,
  );
});
