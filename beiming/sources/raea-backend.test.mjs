// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { CoreError } from '../../core/kernel/errors.mjs';
import { computeDirectorySha256 } from '../../core/backends/raea.mjs';
import {
  D21_LOCK_PATH,
  D21_RAEA_ENV_KEYS,
  D21_SOURCE_DIR,
  createD21RaeaBackend,
  resolveD21RaeaBinary,
  verifyD21RaeaRuntime,
} from './raea-backend.mjs';

const VERSION = '0.1.0-checkout';
const isCoreErrorUnavailable = (err) => (
  err instanceof CoreError && err.code === 'ENV_BACKEND_UNAVAILABLE' && err.exitCode === 3 && err.httpStatus === 503
);

const bundleLibName = () => (process.platform === 'darwin'
  ? 'libbeiming_raea_bundle.dylib'
  : process.platform === 'win32' ? 'beiming_raea_bundle.dll' : 'libbeiming_raea_bundle.so');

const sha256Of = (p) => createHash('sha256').update(fs.readFileSync(p)).digest('hex');

const PNG_STUB_SOURCE = `
const fs = require('node:fs');
const zlib = require('node:zlib');
const args = process.argv.slice(2);
const CRC = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();
function crc32(b) {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const t = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}
function flag(name) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
}
if (args[0] === '--version') { process.stdout.write('__VERSION__\\n'); process.exit(0); }
if (args[0] === 'render') {
  const out = flag('-o');
  if (!out || !out.endsWith('.png')) { process.stderr.write('must output .png\\n'); process.exit(2); }
  const w = Number(flag('--w') ?? '2');
  const h = Number(flag('--h') ?? '2');
  const frame = Number(flag('--frame') ?? '0');
  const stride = w * 4;
  const scan = Buffer.alloc(h * (1 + stride));
  for (let y = 0; y < h; y++) {
    scan[y * (1 + stride)] = 0;
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      const off = y * (1 + stride) + 1 + x * 4;
      scan[off] = (10 + idx + frame) & 0xff;
      scan[off + 1] = (20 + idx) & 0xff;
      scan[off + 2] = (30 + idx) & 0xff;
      scan[off + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  fs.writeFileSync(out, Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(scan)), chunk('IEND', Buffer.alloc(0))]));
  process.exit(0);
}
process.exit(1);
`;

async function makeMockD21Repo(t) {
  const repo = await fsp.mkdtemp(path.join(os.tmpdir(), 'beiming-d21-wrapper-'));
  t.after(() => fsp.rm(repo, { recursive: true, force: true }));

  const raeaSrc = path.join(repo, 'packages', 'raea');
  await fsp.mkdir(path.join(raeaSrc, 'src'), { recursive: true });
  await fsp.writeFile(path.join(raeaSrc, 'src', 'lib.rs'), 'pub fn ok() -> u32 { 42 }\n', 'utf8');

  const binDir = path.join(repo, 'bin');
  await fsp.mkdir(binDir, { recursive: true });
  const stubJs = path.join(binDir, 'raea-stub.js');
  await fsp.writeFile(stubJs, PNG_STUB_SOURCE.replaceAll('__VERSION__', VERSION), 'utf8');
  let binPath;
  if (process.platform === 'win32') {
    binPath = path.join(binDir, 'beiming-raea.cmd');
    await fsp.writeFile(binPath, `@node "${stubJs}" %*\r\n`, 'utf8');
  } else {
    binPath = path.join(binDir, 'beiming-raea');
    await fsp.writeFile(binPath, `#!/bin/sh\nexec "${process.execPath}" "${stubJs}" "$@"\n`, 'utf8');
    await fsp.chmod(binPath, 0o755);
  }
  const libFile = path.join(binDir, bundleLibName());
  await fsp.writeFile(libFile, 'mock-bundle', 'utf8');

  const shareDir = path.join(repo, 'share', 'beiming_raea');
  await fsp.mkdir(shareDir, { recursive: true });
  await fsp.writeFile(path.join(shareDir, 'VERSION'), `${VERSION}\n`, 'utf8');

  const dirSha = computeDirectorySha256(raeaSrc);
  const lockPath = path.join(repo, D21_LOCK_PATH);
  await fsp.mkdir(path.dirname(lockPath), { recursive: true });
  await fsp.writeFile(lockPath, JSON.stringify({
    schemaVersion: 2,
    sourceDir: 'packages/raea',
    binaryName: 'beiming-raea',
    version: VERSION,
    sourceTree: dirSha,
  }), 'utf8');
  await fsp.writeFile(path.join(repo, '.beiming-runtime.json'), JSON.stringify({
    schemaVersion: 2,
    sourceDir: 'packages/raea',
    sourceTree: dirSha,
    version: VERSION,
    binaryName: 'beiming-raea',
    bundleLibName: bundleLibName(),
    binarySha256: sha256Of(binPath),
    bundleSha256: sha256Of(libFile),
  }), 'utf8');

  return { repo, binPath, dirSha };
}

test('resolveD21RaeaBinary 优先解析 RAEA_BIN 并回退 BEIMING_RAEA_BIN', () => {
  assert.equal(D21_LOCK_PATH, 'engine/native/runtime.lock.json');
  assert.deepEqual(D21_RAEA_ENV_KEYS, ['RAEA_BIN', 'BEIMING_RAEA_BIN']);
  assert.equal(resolveD21RaeaBinary({ RAEA_BIN: '/a' }), '/a');
  assert.equal(resolveD21RaeaBinary({ RAEA_BIN: '/a', BEIMING_RAEA_BIN: '/b' }), '/a');
  assert.equal(resolveD21RaeaBinary({ BEIMING_RAEA_BIN: '/b' }), '/b');
  assert.equal(resolveD21RaeaBinary({}), null);
});

test('verifyD21RaeaRuntime 默认读取仓内真实 engine/native/runtime.lock.json，且拒绝未认证二进制', () => {
  const lockOnly = verifyD21RaeaRuntime({ requireBinary: false });
  assert.equal(lockOnly.ok, true);
  assert.equal(lockOnly.binaryPath, null);
  assert.equal(typeof lockOnly.sourceTreeSha256, 'string');

  assert.throws(
    () => verifyD21RaeaRuntime({ env: { RAEA_BIN: process.execPath } }),
    isCoreErrorUnavailable,
  );
});

test('createD21RaeaBackend 经 RAEA_BIN + 默认 D21 锁端到端完成 open/probe/renderFrame/close', async (t) => {
  const inst = await makeMockD21Repo(t);
  const backend = createD21RaeaBackend({
    repoRoot: inst.repo,
    env: { RAEA_BIN: inst.binPath },
  });

  const session = await backend.open({ entry: 'demo.tsx', width: 2, height: 2 });
  assert.equal(session.caps.backendId, 'beiming-raea');
  assert.deepEqual(session.caps.formats, ['rgba8']);

  const probe = await session.probe({ frame: 0 });
  assert.equal(probe.ok, true);
  assert.equal(probe.version, VERSION);

  const frame = await session.renderFrame(2, {});
  assert.equal(frame.width, 2);
  assert.equal(frame.height, 2);
  assert.equal(frame.format, 'rgba8');
  assert.deepEqual(
    Array.from(frame.pixels),
    [
      12, 20, 30, 255,
      13, 21, 31, 255,
      14, 22, 32, 255,
      15, 23, 33, 255,
    ],
  );

  await session.close();
});

test('verifyD21RaeaRuntime 在 lock 省略 sourceDir 时自动回退仓内 D21_SOURCE_DIR', async (t) => {
  const inst = await makeMockD21Repo(t);
  assert.equal(D21_SOURCE_DIR, 'packages/raea');
  const lockPath = path.join(inst.repo, D21_LOCK_PATH);
  const lock = JSON.parse(await fsp.readFile(lockPath, 'utf8'));
  delete lock.sourceDir;
  await fsp.writeFile(lockPath, JSON.stringify(lock), 'utf8');
  const verified = verifyD21RaeaRuntime({ repoRoot: inst.repo, requireBinary: false });
  assert.equal(verified.ok, true);
  assert.equal(verified.sourceTreeSha256, inst.dirSha);
});
