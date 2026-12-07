import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { atomicWrite } from '../../engine/production/io.js';

// 打桩是进程级的，本文件的用例都不并发。
test('磁盘每次只写一半时，原子写仍写完全部字节', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'io-short-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'a.json');
  fs.writeFileSync(file, '旧内容');
  const real = fs.writeSync;
  const stub = mock.method(fs, 'writeSync', (fd, data, offset = 0) => {
    const bytes = typeof data === 'string' ? Buffer.from(data) : data;
    return real(fd, bytes, offset, Math.ceil((bytes.length - offset) / 2));
  });
  syncBuiltinESMExports();
  const text = '新内容，'.repeat(50) + '完';
  try {
    atomicWrite(file, text);
  } finally {
    stub.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(fs.readFileSync(file, 'utf8'), text);
  assert.deepEqual(fs.readdirSync(dir), ['a.json']);
  assert.ok(stub.mock.callCount() > 1);
});

test('数组视图按原始字节写出，不按元素取整', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'io-view-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'a.bin');
  const floats = Float32Array.of(1.5, -2.25, 3e10);
  atomicWrite(file, floats);
  assert.deepEqual(fs.readFileSync(file), Buffer.from(floats.buffer));
  const words = new Uint16Array(new ArrayBuffer(8), 2, 2);
  words.set([0x1234, 0xabcd]);
  atomicWrite(file, words);
  assert.deepEqual(fs.readFileSync(file), Buffer.from(words.buffer, 2, 4));
});

test('既不是字符串也不是数组视图的内容直接拒绝，原文件不动', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'io-type-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'a.json');
  fs.writeFileSync(file, '旧内容');
  for (const bad of [new ArrayBuffer(4), 7, { a: 1 }, [1, 2], null, undefined]) {
    assert.throws(() => atomicWrite(file, bad), TypeError);
    assert.equal(fs.readFileSync(file, 'utf8'), '旧内容');
    assert.deepEqual(fs.readdirSync(dir), ['a.json']);
  }
});
