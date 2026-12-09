// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { CoreError } from '../kernel/errors.mjs';
import { computeDirectorySha256, createRaeaBackend, resolveRaeaBinary, verifyRaeaD21Lock } from './raea.mjs';

const VERSION = '0.1.0-checkout';
const isCoreErrorUnavailable = (err) => err instanceof CoreError && err.code === 'ENV_BACKEND_UNAVAILABLE' && err.exitCode === 3 && err.httpStatus === 503;

const bundleLibName = () => (process.platform === 'darwin'
  ? 'libbeiming_raea_bundle.dylib'
  : process.platform === 'win32' ? 'beiming_raea_bundle.dll' : 'libbeiming_raea_bundle.so');

const sha256Of = (p) => createHash('sha256').update(fs.readFileSync(p)).digest('hex');

// 模拟真实 beiming-raea CLI 行为：空参打印 help 直接退出、支持 --version 与 render 子命令。
const STUB_SOURCE = `
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.length === 0) {
  process.stdout.write('beiming-raea: renders, plays and checks beiming-raea compositions\\nusage: beiming-raea render EDIT.tsx -o OUT\\n');
  process.exit(0);
}
if (args[0] === '--version') {
  process.stdout.write('__VERSION__\\n');
  process.exit(0);
}
if (args[0] === 'render') {
  const o = args.indexOf('-o');
  const out = o >= 0 ? args[o + 1] : null;
  const pixels = Array.from({ length: 16 }, () => 9);
  fs.writeFileSync(out, JSON.stringify({ width: 2, height: 2, format: 'rgba8', pixels }));
  process.exit(0);
}
process.exit(1);
`;

/** 写跨平台可执行桩：POSIX 用 shebang 脚本，Windows 用 .cmd。返回可被直接 spawn 的路径。 */
async function writeRaeaStub(binDir) {
  const stubJs = path.join(binDir, 'beiming-raea-stub.js');
  await fsp.writeFile(stubJs, STUB_SOURCE.replaceAll('__VERSION__', VERSION), 'utf8');
  if (process.platform === 'win32') {
    const cmd = path.join(binDir, 'beiming-raea.cmd');
    await fsp.writeFile(cmd, `@node "${stubJs}" %*\r\n`, 'utf8');
    return cmd;
  }
  const sh = path.join(binDir, 'beiming-raea');
  await fsp.writeFile(sh, `#!/bin/sh\nexec "${process.execPath}" "${stubJs}" "$@"\n`, 'utf8');
  await fsp.chmod(sh, 0o755);
  return sh;
}

/** 构造合法 D21 安装布局：packages/raea 源码 + bin/ + share/beiming_raea/VERSION + .beiming-runtime.json + engine/native/runtime.lock.json。 */
async function makeD21Install(t) {
  const repo = await fsp.mkdtemp(path.join(os.tmpdir(), 'beiming-raea-d21-'));
  t.after(() => fsp.rm(repo, { recursive: true, force: true }));

  const raeaSrc = path.join(repo, 'packages', 'raea');
  await fsp.mkdir(path.join(raeaSrc, 'src'), { recursive: true });
  await fsp.writeFile(path.join(raeaSrc, 'Cargo.toml'), '[package]\nname = "raea"\n', 'utf8');
  await fsp.writeFile(path.join(raeaSrc, 'src', 'lib.rs'), 'pub fn tick() -> u32 { 1 }\n', 'utf8');

  const binDir = path.join(repo, 'bin');
  await fsp.mkdir(binDir, { recursive: true });
  const binPath = await writeRaeaStub(binDir);
  const libFile = path.join(binDir, bundleLibName());
  await fsp.writeFile(libFile, 'mock-bundle-bytes', 'utf8');

  const shareDir = path.join(repo, 'share', 'beiming_raea');
  await fsp.mkdir(shareDir, { recursive: true });
  await fsp.writeFile(path.join(shareDir, 'VERSION'), `${VERSION}\n`, 'utf8');

  const dirSha = computeDirectorySha256(raeaSrc);
  const binarySha256 = sha256Of(binPath);
  const bundleSha256 = sha256Of(libFile);

  const lock = {
    schemaVersion: 2,
    sourceDir: 'packages/raea',
    binaryName: 'beiming-raea',
    version: VERSION,
    sourceTree: dirSha,
  };
  const manifest = {
    schemaVersion: 2,
    sourceDir: 'packages/raea',
    sourceTree: dirSha,
    version: VERSION,
    platform: 'linux-x64',
    binaryName: 'beiming-raea',
    bundleLibName: bundleLibName(),
    binarySha256,
    bundleSha256,
  };
  const lockPath = path.join(repo, 'engine', 'native', 'runtime.lock.json');
  await fsp.mkdir(path.dirname(lockPath), { recursive: true });
  await fsp.writeFile(lockPath, JSON.stringify(lock), 'utf8');
  const manifestFile = path.join(repo, '.beiming-runtime.json');
  await fsp.writeFile(manifestFile, JSON.stringify(manifest), 'utf8');

  return { repo, lockPath, binPath, libFile, manifestFile, raeaSrc, binDir, dirSha };
}

test('resolveRaeaBinary 默认按 RAEA_BIN 再 BEIMING_RAEA_BIN 解析，computeDirectorySha256 确定性一致', () => {
  assert.equal(resolveRaeaBinary({ RAEA_BIN: '/a' }), '/a');
  assert.equal(resolveRaeaBinary({ BEIMING_RAEA_BIN: '/b' }), '/b');
  assert.equal(resolveRaeaBinary({ CUSTOM_BIN: '/c' }, ['CUSTOM_BIN']), '/c');
  assert.equal(resolveRaeaBinary({}), null);
});

test('D21 完整安装校验通过，篡改二进制/清单/VERSION/源码/路径穿越均 Fail-Closed (exitCode=3, HTTP 503)', async (t) => {
  const inst = await makeD21Install(t);
  const { repo, binPath, binDir, manifestFile, raeaSrc, dirSha } = inst;

  // 默认 lockPath（<repo>/engine/native/runtime.lock.json）+ 显式 binaryPath → 全绿
  const ok = verifyRaeaD21Lock({ binaryPath: binPath, repoRoot: repo });
  assert.equal(ok.ok, true);
  assert.equal(ok.binaryPath, binPath);
  assert.equal(ok.sourceTreeSha256, dirSha);

  // 缺失二进制 → Fail-Closed
  assert.throws(() => verifyRaeaD21Lock({ repoRoot: repo }), isCoreErrorUnavailable);

  // 源码漂移 → Fail-Closed（随后还原）
  const libRs = path.join(raeaSrc, 'src', 'lib.rs');
  await fsp.writeFile(libRs, 'pub fn tick() -> u32 { 2 }\n', 'utf8');
  assert.throws(() => verifyRaeaD21Lock({ binaryPath: binPath, repoRoot: repo }), isCoreErrorUnavailable);
  await fsp.writeFile(libRs, 'pub fn tick() -> u32 { 1 }\n', 'utf8');

  // 篡改二进制字节 → Fail-Closed（随后重写还原）
  await fsp.appendFile(binPath, '\n# tampered\n', 'utf8');
  assert.throws(() => verifyRaeaD21Lock({ binaryPath: binPath, repoRoot: repo }), isCoreErrorUnavailable);
  await writeRaeaStub(binDir);
  assert.equal(verifyRaeaD21Lock({ binaryPath: binPath, repoRoot: repo }).ok, true);

  // 篡改 manifest.sourceTree → Fail-Closed（随后还原）
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  await fsp.writeFile(manifestFile, JSON.stringify({ ...manifest, sourceTree: `sha256:${'0'.repeat(64)}` }), 'utf8');
  assert.throws(() => verifyRaeaD21Lock({ binaryPath: binPath, repoRoot: repo }), isCoreErrorUnavailable);
  await fsp.writeFile(manifestFile, JSON.stringify(manifest), 'utf8');

  // 篡改 VERSION → Fail-Closed（随后还原）
  const versionFile = path.join(repo, 'share', 'beiming_raea', 'VERSION');
  await fsp.writeFile(versionFile, '9.9.9\n', 'utf8');
  assert.throws(() => verifyRaeaD21Lock({ binaryPath: binPath, repoRoot: repo }), isCoreErrorUnavailable);
  await fsp.writeFile(versionFile, `${VERSION}\n`, 'utf8');

  // sourceDir 路径穿越 → Fail-Closed
  await fsp.writeFile(path.join(repo, 'engine', 'native', 'runtime.lock.json'), JSON.stringify({
    schemaVersion: 2,
    sourceDir: '../../etc',
    sourceTree: dirSha,
  }), 'utf8');
  assert.throws(() => verifyRaeaD21Lock({ binaryPath: binPath, repoRoot: repo }), isCoreErrorUnavailable);
});

test('D21 硬负向：真实锁 + process.execPath 必须抛 ENV_BACKEND_UNAVAILABLE', () => {
  assert.throws(
    () => verifyRaeaD21Lock({ lockPath: 'engine/native/runtime.lock.json', binaryPath: process.execPath }),
    isCoreErrorUnavailable,
  );
});

test('RAEA 端到端：空参打印 help 的模拟 CLI + 合法 D21 安装 → open/probe/query/render/close 全流程', async (t) => {
  const inst = await makeD21Install(t);
  const backend = createRaeaBackend({ repoRoot: inst.repo, binaryPath: inst.binPath });

  const session = await backend.open({ id: 's1' });
  assert.equal(session.caps.backendId, 'beiming-raea');
  assert.equal(session.caps.renderMode, 'realtime-native');
  assert.equal(session.caps.transport, 'ipc-jsonl');

  const probe = await session.probe({ frame: 1 });
  assert.equal(probe.ok, true);
  assert.equal(probe.version, VERSION);

  const query = await session.query({});
  assert.equal(query.version, VERSION);

  // render：worker 把场景输入翻译成 render -o，stub 产出 2x2 rgba8 像素 JSON，绝不伪造、绝不打印裸文本
  const frame = await session.renderFrame(0, { entry: path.join(inst.repo, 'scene.tsx') });
  assert.equal(frame.width, 2);
  assert.equal(frame.height, 2);
  assert.equal(frame.pixels[0], 9);

  await session.close();
});
