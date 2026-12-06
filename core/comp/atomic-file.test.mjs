import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import threads from 'node:worker_threads';
import { publishBytes } from './atomic-file.mjs';
import { createExrWriter } from './exr-worker.mjs';
import { bakeSrgbLut, writeCube1DFile } from './lut.mjs';
import { createCompPool } from './pool.mjs';

function setup(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'comp-publish-'));
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test('短写循环写满所有字节后才发布', (t) => {
  const dir = setup(t);
  const original = fs.writeSync;
  const write = t.mock.method(fs, 'writeSync', (fd, bytes, offset, length) => original(fd, bytes, offset, Math.min(3, length)));
  syncBuiltinESMExports();
  const bytes = Buffer.from('按字节写完整幅。');
  const target = join(dir, 'frame');
  publishBytes(target, bytes);
  assert.ok(write.mock.callCount() > 1);
  assert.deepEqual(fs.readFileSync(target), bytes);
  assert.deepEqual(fs.readdirSync(dir), ['frame']);
});

test('写入无进展或重命名失败都清理私有临时文件', (t) => {
  const dir = setup(t);
  const lut = bakeSrgbLut({ size: 8 });
  const write = t.mock.method(fs, 'writeSync', () => 0);
  syncBuiltinESMExports();
  assert.throws(() => writeCube1DFile(dir, lut), /没有进展/);
  assert.deepEqual(fs.readdirSync(dir), []);
  write.mock.restore();
  syncBuiltinESMExports();
  fs.mkdirSync(join(dir, 'lut.cube'));
  assert.throws(() => writeCube1DFile(dir, lut));
  assert.deepEqual(fs.readdirSync(dir), ['lut.cube']);
});

test('独占创建失败保留已经存在的同名文件', (t) => {
  const dir = setup(t);
  const original = fs.openSync;
  t.mock.method(fs, 'openSync', (path, flags) => {
    fs.closeSync(original(path, 'wx'));
    return original(path, flags);
  });
  syncBuiltinESMExports();
  assert.throws(() => publishBytes(join(dir, 'frame'), Buffer.from('frame')), { code: 'EEXIST' });
  assert.deepEqual(fs.readdirSync(dir).map(name => name.endsWith('.tmp')), [true]);
});

test('创建第二个工作线程失败时回收已经创建的线程', (t) => {
  const RealWorker = threads.Worker;
  let created, terminated;
  class FaultWorker extends RealWorker {
    constructor(url, options) {
      if (created) throw new Error('injected constructor failure');
      super(url, options);
      created++;
    }
    terminate() {
      terminated++;
      return super.terminate();
    }
  }
  threads.Worker = FaultWorker;
  syncBuiltinESMExports();
  t.after(() => { threads.Worker = RealWorker; syncBuiltinESMExports(); });
  for (const start of [() => createExrWriter({ workers: 2 }), () => createCompPool({ threads: 3, arenaBytes: 262144 })]) {
    created = 0;
    terminated = 0;
    assert.throws(start, /injected constructor failure/);
    assert.equal(terminated, 1);
  }
});
