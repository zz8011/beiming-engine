// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { CoreError } from '../kernel/errors.mjs';
import {
  DEFAULT_R3D_ENV_KEYS,
  computeDirectorySha256,
  createR3dBackend,
  resolveR3dBinary,
  verifyR3dD21Lock,
} from './r3d.mjs';

const VERSION = '0.1.0-checkout';
const isCoreErrorUnavailable = (err) => (
  err instanceof CoreError && err.code === 'ENV_BACKEND_UNAVAILABLE' && err.exitCode === 3 && err.httpStatus === 503
);

const bundleLibName = () => (process.platform === 'darwin'
  ? 'libbeiming_r3d_bundle.dylib'
  : process.platform === 'win32' ? 'beiming_r3d_bundle.dll' : 'libbeiming_r3d_bundle.so');

const sha256Of = (p) => createHash('sha256').update(fs.readFileSync(p)).digest('hex');

// 模拟真实 beiming-r3d CLI 行为：空参打印 help 直接退出；--version 返回版本；
// render 仅接受 .png 输出并用 zlib.deflateSync + CRC32 写出真实合法 PNG（拒绝 .json）。
const STUB_SOURCE = `
const fs = require('node:fs');
const zlib = require('node:zlib');
let args = process.argv.slice(2);

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const t = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crcBuf]);
}
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : (pb <= pc ? b : c);
}
function encodePng(width, height, colorType, rawPixels, filterPerRow) {
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const scanlines = Buffer.alloc(height * (1 + stride));
  for (let y = 0; y < height; y++) {
    const f = filterPerRow ? filterPerRow(y) : 0;
    const outOff = y * (1 + stride);
    scanlines[outOff] = f;
    for (let x = 0; x < stride; x++) {
      const val = rawPixels[y * stride + x];
      const left = x >= bpp ? rawPixels[y * stride + x - bpp] : 0;
      const up = y > 0 ? rawPixels[(y - 1) * stride + x] : 0;
      const upLeft = (x >= bpp && y > 0) ? rawPixels[(y - 1) * stride + x - bpp] : 0;
      let enc = val;
      if (f === 1) enc = (val - left) & 0xff;
      else if (f === 2) enc = (val - up) & 0xff;
      else if (f === 3) enc = (val - ((left + up) >> 1)) & 0xff;
      else if (f === 4) enc = (val - paeth(left, up, upLeft)) & 0xff;
      scanlines[outOff + 1 + x] = enc;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = colorType;
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(scanlines)), chunk('IEND', Buffer.alloc(0))]);
}
function flag(name) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
}

if (args.length === 0) {
  process.stdout.write('beiming-r3d: renders, plays and checks beiming-r3d compositions\\nusage: beiming-r3d render EDIT.tsx -o OUT.png\\n');
  process.exit(0);
}
// 停机排空夹具：标记文件在即让探测转入 hang-tree 分支（派生免疫 SIGTERM 的孙进程后常驻）。
const drainPid = args[0] === '--version' ? require('node:path').join(__dirname, 'hang-version.pid') : null;
if (drainPid && fs.existsSync(drainPid)) args = ['render', 'hang-tree:' + drainPid];
if (args[0] === '--version') {
  process.stdout.write('__VERSION__\\n');
  process.exit(0);
}
if (args[0] === 'render') {
  const entry = args[1] || '';
  if (entry.startsWith('hang:')) {
    const pidFile = entry.slice('hang:'.length);
    fs.writeFileSync(pidFile, String(process.pid) + '\\n', 'utf8');
    setInterval(() => {}, 60_000);
    return;
  }
  if (entry.startsWith('hang-tree:')) {
    // 组级回收夹具：leader（本进程）收 SIGTERM 即退，同进程组的孙进程免疫 SIGTERM。
    const treePidFile = entry.slice('hang-tree:'.length);
    require('node:child_process').spawn(
      process.execPath,
      [require('node:path').join(__dirname, 'r3d-grandchild.js'), treePidFile],
      { stdio: 'ignore' },
    );
    setInterval(() => {}, 60_000);
    return;
  }
  const out = flag('-o');
  if (!out || !out.endsWith('.png')) {
    process.stderr.write('unsupported output extension (must be .png)\\n');
    process.exit(2);
  }
  if (entry.startsWith('record-args:')) {
    const recordFile = entry.slice('record-args:'.length);
    fs.writeFileSync(recordFile, JSON.stringify(args), 'utf8');
  }
  if (entry.includes('corrupt')) {
    fs.writeFileSync(out, Buffer.from('not-a-valid-png'));
    process.exit(0);
  }
  const frame = Number(flag('--frame') ?? '0');
  const w = Number(flag('--w') ?? '2');
  const h = Number(flag('--h') ?? '2');
  if (entry.includes('rgb.tsx')) {
    const rgb = Buffer.alloc(w * h * 3);
    for (let i = 0; i < w * h; i++) {
      rgb[i * 3] = (10 + i * 20 + frame) & 0xff; rgb[i * 3 + 1] = (30 + i * 15) & 0xff; rgb[i * 3 + 2] = (50 + i * 10) & 0xff;
    }
    fs.writeFileSync(out, encodePng(w, h, 2, rgb, (y) => y % 5));
    process.exit(0);
  }
  const rgba = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    rgba[i * 4] = (17 + i * 7 + frame) & 0xff; rgba[i * 4 + 1] = (41 + i * 11) & 0xff;
    rgba[i * 4 + 2] = (83 + i * 13) & 0xff; rgba[i * 4 + 3] = (200 + (i % 50)) & 0xff;
  }
  fs.writeFileSync(out, encodePng(w, h, 6, rgba, (y) => y % 5));
  process.exit(0);
}
process.exit(1);
`;

// 免疫 SIGTERM 的原生孙进程桩：注册信号处理器后写出自身 PID 并常驻，只有 SIGKILL 能结束它。
const GRANDCHILD_SOURCE = `
const fs = require('node:fs');
process.on('SIGTERM', () => {});
process.on('SIGINT', () => {});
fs.writeFileSync(process.argv[2], String(process.pid) + '\\n', 'utf8');
setInterval(() => {}, 1000);
`;

async function writeRaeaStub(binDir) {
  const stubJs = path.join(binDir, 'beiming-r3d-stub.js');
  await fsp.writeFile(stubJs, STUB_SOURCE.replaceAll('__VERSION__', VERSION), 'utf8');
  await fsp.writeFile(path.join(binDir, 'r3d-grandchild.js'), GRANDCHILD_SOURCE, 'utf8');
  if (process.platform === 'win32') {
    const cmd = path.join(binDir, 'beiming-r3d.cmd');
    await fsp.writeFile(cmd, `@"${process.execPath}" "${stubJs}" %*\r\n`, 'utf8');
    return cmd;
  }
  const sh = path.join(binDir, 'beiming-r3d');
  await fsp.writeFile(sh, `#!/bin/sh\nexec "${process.execPath}" "${stubJs}" "$@"\n`, 'utf8');
  await fsp.chmod(sh, 0o755);
  return sh;
}

/** 构造合法 D21 安装布局（使用参数化锁路径 locks/runtime.lock.json，与 MIT 内核边界一致）。 */
async function makeD21Install(t) {
  const repo = await fsp.mkdtemp(path.join(os.tmpdir(), 'beiming-r3d-d21-'));
  t.after(() => fsp.rm(repo, { recursive: true, force: true }));

  const r3dSrc = path.join(repo, 'packages', 'r3d');
  await fsp.mkdir(path.join(r3dSrc, 'src'), { recursive: true });
  await fsp.writeFile(path.join(r3dSrc, 'Cargo.toml'), '[package]\nname = "r3d"\n', 'utf8');
  await fsp.writeFile(path.join(r3dSrc, 'src', 'lib.rs'), 'pub fn tick() -> u32 { 1 }\n', 'utf8');

  const binDir = path.join(repo, 'bin');
  await fsp.mkdir(binDir, { recursive: true });
  const binPath = await writeRaeaStub(binDir);
  const libFile = path.join(binDir, bundleLibName());
  await fsp.writeFile(libFile, 'mock-bundle-bytes', 'utf8');

  const shareDir = path.join(repo, 'share', 'beiming_r3d');
  await fsp.mkdir(shareDir, { recursive: true });
  await fsp.writeFile(path.join(shareDir, 'VERSION'), `${VERSION}\n`, 'utf8');

  const dirSha = computeDirectorySha256(r3dSrc);
  const binarySha256 = sha256Of(binPath);
  const bundleSha256 = sha256Of(libFile);

  const lock = { schemaVersion: 2, sourceDir: 'packages/r3d', binaryName: 'beiming-r3d', version: VERSION, sourceTree: dirSha };
  const manifest = {
    schemaVersion: 2, sourceDir: 'packages/r3d', sourceTree: dirSha, version: VERSION, platform: 'linux-x64',
    binaryName: 'beiming-r3d', bundleLibName: bundleLibName(), binarySha256, bundleSha256,
  };
  const relLockPath = 'locks/runtime.lock.json';
  const lockPath = path.join(repo, relLockPath);
  await fsp.mkdir(path.dirname(lockPath), { recursive: true });
  await fsp.writeFile(lockPath, JSON.stringify(lock), 'utf8');
  const manifestFile = path.join(repo, '.beiming-runtime.json');
  await fsp.writeFile(manifestFile, JSON.stringify(manifest), 'utf8');

  return { repo, relLockPath, lockPath, binPath, libFile, manifestFile, r3dSrc, binDir, dirSha };
}

test('纯 MIT 内核默认仅认 BEIMING_R3D_BIN，支持 binaryEnvKeys 注入，未传 lockPath 必 Fail-Closed', async () => {
  assert.deepEqual(DEFAULT_R3D_ENV_KEYS, ['BEIMING_R3D_BIN']);
  assert.equal(resolveR3dBinary({ BEIMING_R3D_BIN: '/b' }), '/b');
  assert.equal(resolveR3dBinary({ CUSTOM_BIN: '/c' }, ['CUSTOM_BIN']), '/c');
  assert.equal(resolveR3dBinary({}), null);

  assert.throws(
    () => verifyR3dD21Lock({}),
    (err) => isCoreErrorUnavailable(err) && err.path === '/r3d/runtimeLock',
  );
  assert.throws(() => verifyR3dD21Lock({ lockPath: '   ' }), (err) => isCoreErrorUnavailable(err) && err.path === '/r3d/runtimeLock');
  const noLockBackend = createR3dBackend({});
  await assert.rejects(
    () => noLockBackend.open({ entry: 'demo.tsx' }),
    (err) => isCoreErrorUnavailable(err) && err.path === '/r3d/runtimeLock',
  );
});

test('未在 lock 与调用参数中提供 sourceDir 时 Fail-Closed 拒绝', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'bm-r3d-nosrc-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  // 真实建立与 sourceTree 匹配的 packages/r3d 结构，确保缺失 sourceDir 时不会静默落回默认目录。
  const raeaDir = path.join(dir, 'packages', 'r3d');
  await fsp.mkdir(path.join(raeaDir, 'src'), { recursive: true });
  await fsp.writeFile(path.join(raeaDir, 'src', 'lib.rs'), 'pub fn tick() -> u32 { 1 }\n', 'utf8');
  const lockFile = path.join(dir, 'runtime.lock.json');
  await fsp.writeFile(lockFile, JSON.stringify({ schemaVersion: 2, sourceTree: computeDirectorySha256(raeaDir) }), 'utf8');
  assert.throws(
    () => verifyR3dD21Lock({ repoRoot: dir, lockPath: lockFile, requireBinary: false }),
    (err) => isCoreErrorUnavailable(err) && err.path === '/r3d/sourceDir',
  );
});

test('D21 完整安装校验、requireBinary=false 回归与篡改 Fail-Closed (exitCode=3, HTTP 503)', async (t) => {
  const inst = await makeD21Install(t);
  const { repo, relLockPath, lockPath, binPath, binDir, manifestFile, r3dSrc, dirSha } = inst;

  // requireBinary: false 不传二进制/env 也能通过并返回 binaryPath: null
  const lockOnly = verifyR3dD21Lock({ repoRoot: repo, lockPath: relLockPath, requireBinary: false });
  assert.equal(lockOnly.ok, true);
  assert.equal(lockOnly.binaryPath, null);
  assert.equal(lockOnly.sourceTreeSha256, dirSha);

  // 显式 lockPath + binaryPath → 全绿
  const ok = verifyR3dD21Lock({ repoRoot: repo, lockPath: relLockPath, binaryPath: binPath });
  assert.equal(ok.ok, true);
  assert.equal(ok.binaryPath, binPath);
  assert.equal(ok.sourceTreeSha256, dirSha);

  // 缺失二进制（默认 requireBinary=true）→ Fail-Closed
  assert.throws(() => verifyR3dD21Lock({ repoRoot: repo, lockPath: relLockPath }), isCoreErrorUnavailable);

  // 非法二进制 process.execPath → Fail-Closed
  assert.throws(() => verifyR3dD21Lock({ repoRoot: repo, lockPath: relLockPath, binaryPath: process.execPath }), isCoreErrorUnavailable);

  // 源码漂移 → Fail-Closed（随后还原）
  const libRs = path.join(r3dSrc, 'src', 'lib.rs');
  await fsp.writeFile(libRs, 'pub fn tick() -> u32 { 2 }\n', 'utf8');
  assert.throws(() => verifyR3dD21Lock({ repoRoot: repo, lockPath: relLockPath, binaryPath: binPath }), isCoreErrorUnavailable);
  await fsp.writeFile(libRs, 'pub fn tick() -> u32 { 1 }\n', 'utf8');

  // 篡改二进制字节 → Fail-Closed（随后重写还原）
  await fsp.appendFile(binPath, '\n# tampered\n', 'utf8');
  assert.throws(() => verifyR3dD21Lock({ repoRoot: repo, lockPath: relLockPath, binaryPath: binPath }), isCoreErrorUnavailable);
  await writeRaeaStub(binDir);
  assert.equal(verifyR3dD21Lock({ repoRoot: repo, lockPath: relLockPath, binaryPath: binPath }).ok, true);

  // 篡改 manifest.sourceTree → Fail-Closed（随后还原）
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  await fsp.writeFile(manifestFile, JSON.stringify({ ...manifest, sourceTree: `sha256:${'0'.repeat(64)}` }), 'utf8');
  assert.throws(() => verifyR3dD21Lock({ repoRoot: repo, lockPath: relLockPath, binaryPath: binPath }), isCoreErrorUnavailable);
  await fsp.writeFile(manifestFile, JSON.stringify(manifest), 'utf8');

  // 篡改 VERSION → Fail-Closed（随后还原）
  const versionFile = path.join(repo, 'share', 'beiming_r3d', 'VERSION');
  await fsp.writeFile(versionFile, '9.9.9\n', 'utf8');
  assert.throws(() => verifyR3dD21Lock({ repoRoot: repo, lockPath: relLockPath, binaryPath: binPath }), isCoreErrorUnavailable);
  await fsp.writeFile(versionFile, `${VERSION}\n`, 'utf8');

  // sourceDir 路径穿越 → Fail-Closed
  await fsp.writeFile(lockPath, JSON.stringify({ schemaVersion: 2, sourceDir: '../../etc', sourceTree: dirSha }), 'utf8');
  assert.throws(() => verifyR3dD21Lock({ repoRoot: repo, lockPath: relLockPath, binaryPath: binPath }), isCoreErrorUnavailable);
});

test('R3D 端到端：open(shot) 保留场景与尺寸、真实 PNG（5 种滤波 + RGB/RGBA）逐字节解码、损坏 PNG 拒放与 CAPS 校准', async (t) => {
  const inst = await makeD21Install(t);
  const backend = createR3dBackend({
    repoRoot: inst.repo,
    lockPath: inst.relLockPath,
    binaryPath: inst.binPath,
  });

  // open(shot) 传入场景与尺寸（4x5 覆盖全部 5 种 PNG filter 0..4），后续 renderFrame 不再重复传 entry
  const session = await backend.open({ entry: 'demo.tsx', width: 4, height: 5 });
  assert.equal(session.caps.backendId, 'beiming-r3d');
  assert.equal(session.caps.renderMode, 'realtime-native');
  assert.equal(session.caps.transport, 'ipc-jsonl');
  assert.deepEqual(session.caps.formats, ['rgba8']);
  assert.deepEqual(session.caps.aov, []);
  assert.deepEqual(session.caps.sceneQuery, []);

  const probe = await session.probe({ frame: 1 });
  assert.equal(probe.ok, true);
  assert.equal(probe.version, VERSION);

  const query = await session.query({});
  assert.equal(query.version, VERSION);

  // 不重复传 entry/width/height，自动回退 open(shot) 保存的值
  const rgbaFrame = await session.renderFrame(3, {});
  assert.equal(rgbaFrame.frame, 3);
  assert.equal(rgbaFrame.width, 4);
  assert.equal(rgbaFrame.height, 5);
  assert.equal(rgbaFrame.format, 'rgba8');
  assert.equal(rgbaFrame.colorSpace, 'srgb');
  assert.ok(rgbaFrame.pixels instanceof Uint8Array);
  assert.equal(rgbaFrame.pixels.length, 4 * 5 * 4);
  for (let i = 0; i < 4 * 5; i++) {
    assert.equal(rgbaFrame.pixels[i * 4], (17 + i * 7 + 3) & 0xff);
    assert.equal(rgbaFrame.pixels[i * 4 + 1], (41 + i * 11) & 0xff);
    assert.equal(rgbaFrame.pixels[i * 4 + 2], (83 + i * 13) & 0xff);
    assert.equal(rgbaFrame.pixels[i * 4 + 3], (200 + (i % 50)) & 0xff);
  }

  // RGB (colorType=2) 自动补 alpha=255 转 rgba8
  const rgbFrame = await session.renderFrame(1, { entry: 'rgb.tsx', width: 2, height: 5 });
  assert.equal(rgbFrame.width, 2);
  assert.equal(rgbFrame.height, 5);
  assert.equal(rgbFrame.pixels.length, 2 * 5 * 4);
  for (let i = 0; i < 2 * 5; i++) {
    assert.equal(rgbFrame.pixels[i * 4], (10 + i * 20 + 1) & 0xff);
    assert.equal(rgbFrame.pixels[i * 4 + 1], (30 + i * 15) & 0xff);
    assert.equal(rgbFrame.pixels[i * 4 + 2], (50 + i * 10) & 0xff);
    assert.equal(rgbFrame.pixels[i * 4 + 3], 255);
  }

  // 非法 PNG 必须返回 INVALID_VALUE，绝不伪造像素
  await assert.rejects(
    () => session.renderFrame(0, { entry: 'corrupt.tsx' }),
    (err) => err instanceof CoreError && err.code === 'INVALID_VALUE',
  );

  await session.close();
});

test('R3D 支持标准 FilmIR shot.module 场景打开并完成 renderFrame(0, { aov: [] })', async (t) => {
  const inst = await makeD21Install(t);
  const argsFile = path.join(inst.repo, 'film-ir-args.json');
  const backend = createR3dBackend({ repoRoot: inst.repo, lockPath: inst.relLockPath, binaryPath: inst.binPath });
  const mod = `record-args:${argsFile}`;
  const session = await backend.open({
    id: 's1', in: 0, out: 24, backend: 'beiming-r3d', module: mod,
    colorRef: 'srgb', output: { size: [2, 2], fps: '24/1' },
  });
  const frame0 = await session.renderFrame(0, { aov: [] });
  assert.equal(frame0.width, 2);
  assert.equal(frame0.height, 2);
  assert.equal(frame0.format, 'rgba8');
  const recorded = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
  assert.equal(recorded[0], 'render');
  assert.equal(recorded[1], mod);
  await session.close();
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** worker 里只有超时定时器会绕开停机自身启动回收链（探测超时写死 5 s）：经 --import 预载把 ≥ 1 s 的超时提前到 1 s 触发，回收宽限等短定时器原样保留。 */
const FAST_WORKER_TIMERS = `data:text/javascript,${encodeURIComponent('const real = globalThis.setTimeout; globalThis.setTimeout = (fn, ms, ...rest) => real(fn, ms >= 1000 ? 1000 : ms, ...rest);')}`;

/** /proc/<pid>/stat 的状态位；comm 可含空格与括号，故取最后一个 ')' 之后隔一位的字符。 */
const statState = (stat) => stat[stat.lastIndexOf(')') + 2] ?? null;
const procStateOf = (pid) => {
  try { return statState(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return null; }
};

/** 存活判定：kill(pid, 0) 报 ESRCH 即已退出；僵尸（状态 Z）只剩待收尸的表项，同样视为已终止。 */
function isPidAlive(pid, stateOf = procStateOf) {
  try {
    process.kill(pid, 0);
  } catch (err) {
    return err?.code === 'EPERM';
  }
  return stateOf(pid) !== 'Z';
}

async function waitForPidFile(pidFile, maxAttempts = 200) {
  for (let i = 0; i < maxAttempts; i++) {
    try {
      const raw = fs.readFileSync(pidFile, 'utf8').trim();
      const pid = Number(raw);
      if (Number.isSafeInteger(pid) && pid > 0) return pid;
    } catch { /* 尚未写出 */ }
    await sleep(25);
  }
  throw new Error(`等待孙进程 PID 文件超时：${pidFile}`);
}

async function waitForPidExit(pid, maxAttempts = 200) {
  for (let i = 0; i < maxAttempts; i++) {
    if (!isPidAlive(pid)) return true;
    await sleep(25);
  }
  return !isPidAlive(pid);
}

test('waitForPidExit 把僵尸态视为已终止：注入 /proc 状态位全平台断言，Linux 上另用同步阻塞期间的真实僵尸验证', async () => {
  // 注入断言：只有状态位 Z 判死；其余状态与读不到（非 Linux）仍按 kill(pid, 0) 的结果。
  for (const [state, expected] of [['Z', false], ['R', true], ['S', true], ['D', true], [null, true]]) {
    assert.equal(isPidAlive(process.pid, () => state), expected, `state=${String(state)}`);
  }
  assert.equal(isPidAlive(2147483647), false, '不存在的 pid 仍判已终止');
  assert.equal(statState('7 (Web Content) Z 1 7'), 'Z', 'comm 含空格');
  assert.equal(statState('7 (a) b) R 1 7'), 'R', 'comm 含括号时取最后一个 ) 之后');
  if (process.platform !== 'linux') return; // 非 Linux 无 /proc，真实僵尸无从构造：上面的注入断言就是本用例的全部分母
  // 真实僵尸：主线程同步阻塞期间事件循环不处理 SIGCHLD，已退出的子进程停在 Z 态——PID 1 不收尸的容器里孙进程即此状态。
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  let state = null;
  for (let i = 0; i < 5000 && state !== 'Z'; i++) { state = procStateOf(child.pid); if (state !== 'Z') Atomics.wait(sleeper, 0, 0, 2); }
  assert.equal(state, 'Z', '已退出的子进程在同步阻塞期间应停在僵尸态');
  assert.equal(isPidAlive(child.pid), false, '僵尸应判为已终止');
  assert.equal(await waitForPidExit(child.pid, 1), true);
});

test('R3D 透传 shot.output.fps（含 24/1 与 30000/1001 有理数）并过滤非法 fps', async (t) => {
  const inst = await makeD21Install(t);
  const backend = createR3dBackend({
    repoRoot: inst.repo,
    lockPath: inst.relLockPath,
    binaryPath: inst.binPath,
  });
  const argsFile = path.join(inst.repo, 'recorded-args.json');

  const session = await backend.open({
    entry: `record-args:${argsFile}`,
    output: { size: [2, 2], fps: '24/1' },
  });
  await session.renderFrame(0, {});
  const cliArgs1 = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
  const fpsIdx1 = cliArgs1.indexOf('--fps');
  assert.ok(fpsIdx1 >= 0, 'render 必须透传 --fps');
  assert.equal(cliArgs1[fpsIdx1 + 1], '24');

  // 单次 opts 覆盖有理数帧率 30000/1001
  await session.renderFrame(1, { fps: '30000/1001' });
  const cliArgs2 = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
  const fpsIdx2 = cliArgs2.indexOf('--fps');
  assert.ok(fpsIdx2 >= 0);
  assert.equal(Number(cliArgs2[fpsIdx2 + 1]), 30000 / 1001);

  // 单次非法 fps 回退 session 合法 fps
  await session.renderFrame(2, { fps: '0/1' });
  const cliArgs3 = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
  assert.equal(cliArgs3[cliArgs3.indexOf('--fps') + 1], '24');
  await session.close();

  // session 本身 fps 非法时，不向 CLI 透传坏 --fps
  const badFpsSession = await backend.open({
    entry: `record-args:${argsFile}`,
    output: { size: [2, 2], fps: '0/1' },
  });
  await badFpsSession.renderFrame(0, {});
  const cliArgsBad = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
  assert.equal(cliArgsBad.includes('--fps'), false);
  await badFpsSession.close();
});

test('R3D 取消（AbortSignal）与 close() 均彻底回收挂起中的原生孙进程，不留孤儿', async (t) => {
  const inst = await makeD21Install(t);
  const backend = createR3dBackend({ repoRoot: inst.repo, lockPath: inst.relLockPath, binaryPath: inst.binPath, timeoutMs: 30_000 });

  // 1. AbortSignal 取消：确认原生孙进程已启动后触发 abort，校验孙进程退出（ESRCH）
  const pidFileAbort = path.join(inst.repo, 'r3d-grandchild-abort.pid');
  const controller = new AbortController();
  const sessionAbort = await backend.open(
    { entry: `hang:${pidFileAbort}`, output: { size: [2, 2], fps: '24/1' } },
    controller.signal,
  );
  const pendingAbort = sessionAbort.renderFrame(0);
  const grandchildPidAbort = await waitForPidFile(pidFileAbort);
  assert.equal(isPidAlive(grandchildPidAbort), true, '取消前原生孙进程应存活');

  controller.abort(new Error('cancel-r3d-grandchild'));
  await assert.rejects(pendingAbort, (err) => err instanceof Error && err.message === 'cancel-r3d-grandchild');
  await sessionAbort.close();
  assert.equal(await waitForPidExit(grandchildPidAbort), true, 'AbortSignal 取消后原生孙进程必须已死亡');

  // 2. session.close() 抢占停机：确认原生孙进程在 close 后被彻底回收
  const pidFileClose = path.join(inst.repo, 'r3d-grandchild-close.pid');
  const sessionClose = await backend.open({ entry: `hang:${pidFileClose}` });
  const pendingClose = sessionClose.renderFrame(0);
  pendingClose.catch(() => {});
  const grandchildPidClose = await waitForPidFile(pidFileClose);
  assert.equal(isPidAlive(grandchildPidClose), true, 'close 前原生孙进程应存活');

  await sessionClose.close();
  await assert.rejects(pendingClose);
  assert.equal(await waitForPidExit(grandchildPidClose), true, 'session.close() 后原生孙进程必须已死亡');
});

test(
  'PR62-R3D-LEADER-EXIT-GROUPSIG：leader 先退出不清掉组级升级定时器，免疫 SIGTERM 的同组孙进程仍被补收',
  { skip: process.platform === 'win32' ? 'POSIX 进程组信号语义' : false },
  async (t) => {
    const inst = await makeD21Install(t);
    const backend = createR3dBackend({ repoRoot: inst.repo, lockPath: inst.relLockPath, binaryPath: inst.binPath, timeoutMs: 30_000 });

    // 1. AbortSignal 取消：leader 收 SIGTERM 即退而孙进程免疫 SIGTERM——
    //    leader 的 exit 事件不得清掉组级 SIGKILL 定时器，否则孙进程成为孤儿继续占用 GPU。
    const pidFileAbort = path.join(inst.repo, 'r3d-tree-grandchild-abort.pid');
    const controller = new AbortController();
    const sessionAbort = await backend.open(
      { entry: `hang-tree:${pidFileAbort}`, output: { size: [2, 2], fps: '24/1' } },
      controller.signal,
    );
    try {
      const abortOutcome = sessionAbort.renderFrame(0).then(() => null, (err) => err);
      const grandchildPidAbort = await waitForPidFile(pidFileAbort);
      assert.equal(isPidAlive(grandchildPidAbort), true, '取消前免疫 SIGTERM 的孙进程应存活');

      controller.abort(new Error('cancel-r3d-tree'));
      const abortErr = await abortOutcome;
      assert.ok(abortErr instanceof Error && abortErr.message === 'cancel-r3d-tree', `挂起渲染应以取消原因拒绝：${String(abortErr?.message)}`);
      assert.equal(await waitForPidExit(grandchildPidAbort), true, 'AbortSignal 取消后免疫 SIGTERM 的孙进程必须已被组级 SIGKILL 补收');
    } finally {
      // 断言失败也必须回收 worker，否则泄漏的子进程句柄会让测试进程永不退出。
      await sessionAbort.close().catch(() => {});
    }

    // 2. session.close() 抢占停机走同一条组级收尾。
    const pidFileClose = path.join(inst.repo, 'r3d-tree-grandchild-close.pid');
    const sessionClose = await backend.open({ entry: `hang-tree:${pidFileClose}` });
    try {
      const closeOutcome = sessionClose.renderFrame(0).then(() => null, (err) => err);
      const grandchildPidClose = await waitForPidFile(pidFileClose);
      assert.equal(isPidAlive(grandchildPidClose), true, 'close 前免疫 SIGTERM 的孙进程应存活');

      await sessionClose.close();
      assert.ok((await closeOutcome) instanceof Error, '关闭后挂起渲染应以错误收场，不得返回帧');
      assert.equal(await waitForPidExit(grandchildPidClose), true, 'session.close() 后免疫 SIGTERM 的孙进程必须已被补收');
    } finally {
      await sessionClose.close().catch(() => {});
    }
  },
);

test('R3D worker 停机排空：leader 已退、回收链仍在等组级升级时，close 必须等链发出 SIGKILL 后再退出', async (t) => {
  if (process.platform === 'win32') return; // Windows 无 POSIX 进程组信号，本用例的前提（免疫 SIGTERM 的同组孙进程）不成立
  const inst = await makeD21Install(t);
  const drainPidFile = path.join(inst.binDir, 'hang-version.pid');
  await fsp.writeFile(drainPidFile, '', 'utf8');
  let grandchild = 0;
  t.after(() => { if (grandchild > 0) { try { process.kill(grandchild, 'SIGKILL'); } catch { /* 已退出 */ } } }); // 断言失败也必须兜底清掉可能成为孤儿的孙进程
  const backend = createR3dBackend({
    repoRoot: inst.repo, lockPath: inst.relLockPath, binaryPath: inst.binPath, timeoutMs: 30_000,
    spawnFn: (cmd, args, opts) => spawn(cmd, ['--import', FAST_WORKER_TIMERS, ...args], opts),
  });
  const session = await backend.open({ entry: 'demo.tsx' });
  t.after(() => session.close());
  // 探测超时启动一条不等待的回收链：leader 收 SIGTERM 即退（随之移出活跃集合），免疫 SIGTERM 的同组孙进程还在等组级升级。
  const probeOutcome = session.probe({ frame: 0 }).then(() => null, (err) => err);
  grandchild = await waitForPidFile(drainPidFile);
  assert.equal(isPidAlive(grandchild), true, '停机前免疫 SIGTERM 的孙进程应存活');
  assert.match(String((await probeOutcome)?.message), /probe 失败/);
  await session.close();
  assert.equal(await waitForPidExit(grandchild), true, 'session.close() 后免疫 SIGTERM 的孙进程必须已被组级 SIGKILL 补收');
});

test('BE-PR262-P2-3：verifyR3dD21Lock 对等校验 sdkSha256 并以 O_NOFOLLOW 拒绝安装目录符号链接劫持', async (t) => {
  const inst = await makeD21Install(t);
  const { repo, relLockPath, binPath, libFile, manifestFile, dirSha } = inst;

  const sdkDir = path.join(repo, 'share', 'beiming_r3d', 'sdk');
  await fsp.mkdir(path.join(sdkDir, 'r3d'), { recursive: true });
  const sdkFile = path.join(sdkDir, 'r3d', 'index.js');
  const sdkPayload = Buffer.from('export const ok = 1;\n', 'utf8');
  await fsp.writeFile(sdkFile, sdkPayload);
  const expectedSdkSha = createHash('sha256')
    .update('D\0r3d\0')
    .update(`F\0r3d/index.js\0${sdkPayload.length}\0`)
    .update(sdkPayload)
    .digest('hex');

  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  const manifestWithSdk = { ...manifest, sdkSha256: expectedSdkSha };
  await fsp.writeFile(manifestFile, JSON.stringify(manifestWithSdk), 'utf8');

  // 正向：source 模式带 sdkSha256 校验通过
  assert.equal(verifyR3dD21Lock({ repoRoot: repo, lockPath: relLockPath, binaryPath: binPath }).ok, true);

  // 负向 1：SDK 文件被篡改 1 字节 → Fail-Closed
  await fsp.writeFile(sdkFile, 'export const ok = 2;\n', 'utf8');
  assert.throws(
    () => verifyR3dD21Lock({ repoRoot: repo, lockPath: relLockPath, binaryPath: binPath }),
    (err) => isCoreErrorUnavailable(err) && err.message.includes('SDK'),
  );
  await fsp.writeFile(sdkFile, sdkPayload);

  // 负向 2：release 模式缺少 sdkSha256 → Fail-Closed
  const relLockFile = path.join(repo, 'locks', 'runtime-release.json');
  const relPlat = `${process.platform === 'darwin' ? 'darwin' : process.platform === 'win32' ? 'win32' : 'linux'}-${process.arch === 'arm64' ? 'arm64' : 'x64'}`;
  await fsp.writeFile(relLockFile, JSON.stringify({
    schemaVersion: 1,
    version: VERSION,
    sourceTree: dirSha,
    platforms: {
      [relPlat]: {
        binarySha256: manifest.binarySha256,
        bundleSha256: manifest.bundleSha256,
        sdkSha256: expectedSdkSha,
      },
    },
  }), 'utf8');
  await fsp.writeFile(manifestFile, JSON.stringify({ ...manifest, installMode: 'release' }), 'utf8');
  assert.throws(
    () => verifyR3dD21Lock({ repoRoot: repo, releaseLockPath: 'locks/runtime-release.json', binaryPath: binPath }),
    (err) => isCoreErrorUnavailable(err) && err.message.includes('sdkSha256'),
  );
  await fsp.writeFile(manifestFile, JSON.stringify({ ...manifestWithSdk, installMode: 'release' }), 'utf8');
  assert.equal(
    verifyR3dD21Lock({ repoRoot: repo, releaseLockPath: 'locks/runtime-release.json', binaryPath: binPath }).ok,
    true,
  );
  // 负向 2b：release 条目缺少或非法 sdkSha256 → Fail-Closed
  for (const badSdk of [undefined, null, 'bad-hex']) {
    const platObj = { binarySha256: manifest.binarySha256, bundleSha256: manifest.bundleSha256, ...(badSdk !== undefined ? { sdkSha256: badSdk } : {}) };
    await fsp.writeFile(relLockFile, JSON.stringify({ schemaVersion: 1, version: VERSION, sourceTree: dirSha, platforms: { [relPlat]: platObj } }), 'utf8');
    assert.throws(
      () => verifyR3dD21Lock({ repoRoot: repo, releaseLockPath: 'locks/runtime-release.json', binaryPath: binPath }),
      (err) => isCoreErrorUnavailable(err) && err.message.includes('发版清单缺少有效的 SDK 完整性哈希'),
    );
  }
  await fsp.writeFile(manifestFile, JSON.stringify(manifestWithSdk), 'utf8');

  // 负向 3：symlink 劫持（libFile / manifest / VERSION / sdkDir）一律拒收
  if (process.platform !== 'win32') {
    const extDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'beiming-r3d-ext-'));
    t.after(() => fsp.rm(extDir, { recursive: true, force: true }));

    const extLib = path.join(extDir, path.basename(libFile));
    await fsp.writeFile(extLib, fs.readFileSync(libFile));
    await fsp.unlink(libFile);
    await fsp.symlink(extLib, libFile);
    assert.throws(
      () => verifyR3dD21Lock({ repoRoot: repo, lockPath: relLockPath, binaryPath: binPath }),
      (err) => isCoreErrorUnavailable(err) && err.message.includes('符号链接'),
    );
    await fsp.unlink(libFile);
    await fsp.writeFile(libFile, fs.readFileSync(extLib));

    const extManifest = path.join(extDir, '.beiming-runtime.json');
    await fsp.writeFile(extManifest, JSON.stringify(manifestWithSdk), 'utf8');
    await fsp.unlink(manifestFile);
    await fsp.symlink(extManifest, manifestFile);
    assert.throws(
      () => verifyR3dD21Lock({ repoRoot: repo, lockPath: relLockPath, binaryPath: binPath }),
      (err) => isCoreErrorUnavailable(err) && err.message.includes('符号链接'),
    );
    await fsp.unlink(manifestFile);
    await fsp.writeFile(manifestFile, JSON.stringify(manifestWithSdk), 'utf8');

    const extSdkDir = path.join(extDir, 'sdk-copy');
    await fsp.cp(sdkDir, extSdkDir, { recursive: true });
    await fsp.rm(sdkDir, { recursive: true, force: true });
    await fsp.symlink(extSdkDir, sdkDir);
    assert.throws(
      () => verifyR3dD21Lock({ repoRoot: repo, lockPath: relLockPath, binaryPath: binPath }),
      (err) => isCoreErrorUnavailable(err) && err.message.includes('符号链接'),
    );
  }
});
