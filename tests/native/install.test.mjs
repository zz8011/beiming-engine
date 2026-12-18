// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// B 路线预编译运行时自动拉取（engine/native/install.mjs）、发版清单校验、默认缓存零 R3D_BIN 自动发现与后端端到端测试。
// 全程使用 127.0.0.1 本地 HTTP 镜像与独立临时缓存目录，零外网依赖，测试结束自动清理所有临时文件。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, win32 } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { deflateSync, gzipSync, zstdCompressSync } from 'node:zlib';
import {
  INSTALL_MARK,
  binaryFileName,
  buildRuntime,
  bundleLibName,
  hashSdkTree,
  platformKey,
  resolveRuntime,
} from '../../engine/native/runtime.mjs';
import {
  RELEASE_MANIFEST_PATH,
  assertSafeRedirect,
  defaultReleaseDest,
  installRuntime,
  loadReleaseManifest,
  releasePlatformKey,
  supportsNodeZstd,
  tarBin,
} from '../../engine/native/install.mjs';
import { THEME_ASSET } from '../../engine/native/runtime-assets.mjs';
import { EXIT } from '../../engine/native/cli.mjs';
import { createR3dBackend, verifyR3dD21Lock } from '../../core/backends/r3d.mjs';

const INSTALL_CLI = fileURLToPath(new URL('../../engine/native/install.mjs', import.meta.url));
const LOCK = JSON.parse(readFileSync(new URL('../../engine/native/runtime.lock.json', import.meta.url), 'utf8'));
const sha = buf => createHash('sha256').update(buf).digest('hex');

function cacheEnvFor(cacheDir, extra = {}) {
  const base = { PATH: process.env.PATH };
  if (process.platform === 'win32') {
    return { ...base, LOCALAPPDATA: cacheDir, USERPROFILE: cacheDir, ...extra };
  }
  return { ...base, XDG_CACHE_HOME: cacheDir, HOME: cacheDir, ...extra };
}

/** 构造最小合法 2x2 RGBA PNG（供模拟 beiming-r3d render 写出真实像素帧）。 */
function makeTinyPng(r, g, b, a = 255) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const typeBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2, 0);
  ihdr.writeUInt32BE(2, 4);
  ihdr[8] = 8; // bitDepth
  ihdr[9] = 6; // RGBA
  const row = Buffer.from([0, r, g, b, a, r, g, b, a]);
  const idat = deflateSync(Buffer.concat([row, row]));
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 生成一个可执行的模拟 beiming-r3d（支持 --version、--help、render <entry> -o <out> --frame N，并记录 cwd）。 */
function makeStubBinaryContent(version, pngBase64) {
  if (process.platform === 'win32') {
    return `@echo ${version}\r\n`;
  }
  return [
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    'const args = process.argv.slice(2);',
    `if (args[0] === '--version') { process.stdout.write(${JSON.stringify(`${version}\n`)}); process.exit(0); }`,
    `if (args[0] === '--help') { process.stdout.write('usage: beiming-r3d\\n'); process.exit(0); }`,
    "if (args[0] === 'render') {",
    '  const entry = args[1];',
    "  const outIdx = args.indexOf('-o');",
    '  const outFile = outIdx >= 0 ? args[outIdx + 1] : null;',
    '  if (!entry || !fs.existsSync(path.resolve(process.cwd(), entry))) {',
    "    process.stderr.write('missing entry in cwd: ' + process.cwd() + ' -> ' + String(entry) + '\\n');",
    '    process.exit(2);',
    '  }',
    `  fs.writeFileSync(outFile, Buffer.from(${JSON.stringify(pngBase64)}, 'base64'));`,
    '  process.exit(0);',
    '}',
    "process.stdout.write('usage: beiming-r3d\\n');",
    '',
  ].join('\n');
}

/**
 * 打包真实 .tar.gz 与（Node 支持时）.tar.zst 合成运行时压缩包，并返回对应 release manifest 对象。
 */
function buildSyntheticRelease(workDir, {
  version = '0.1.0-test',
  sourceTree = 'a'.repeat(40),
  releaseTag = 'r3d-v0.1.0-test',
  releaseBase = 'http://127.0.0.1:1/unused',
  tamperInnerBinary = false,
} = {}) {
  const relPlat = releasePlatformKey();
  const binName = binaryFileName('beiming-r3d');
  const libName = bundleLibName();
  const srcRoot = join(workDir, 'payload');
  const binDir = join(srcRoot, 'bin');
  const shareDir = join(srcRoot, 'share', 'beiming_r3d');
  const sdkSrcDir = join(shareDir, 'sdk', 'r3d', 'src');
  const themeFile = join(shareDir, THEME_ASSET);

  mkdirSync(binDir, { recursive: true });
  mkdirSync(sdkSrcDir, { recursive: true });
  mkdirSync(dirname(themeFile), { recursive: true });

  const pngBuf = makeTinyPng(12, 34, 56, 255);
  const binFile = join(binDir, binName);
  const binBody = makeStubBinaryContent(version, pngBuf.toString('base64'));
  writeFileSync(binFile, binBody, { mode: 0o755 });
  chmodSync(binFile, 0o755);

  const libFile = join(binDir, libName);
  writeFileSync(libFile, `fake-bundle-${version}\n`, { mode: 0o755 });
  chmodSync(libFile, 0o755);

  writeFileSync(join(shareDir, 'VERSION'), `${version}\n`);
  writeFileSync(join(sdkSrcDir, 'index.ts'), 'export const raeaTestSdk = true;\n');
  writeFileSync(themeFile, ':root { --brand: #112233; }\n');

  const expectedBinarySha = sha(readFileSync(binFile));
  const expectedBundleSha = sha(readFileSync(libFile));
  const expectedSdkSha = hashSdkTree(join(shareDir, 'sdk'));
  const expectedThemeSha = sha(readFileSync(themeFile));

  if (tamperInnerBinary) {
    // 打包前改写二进制 1 字节，使压缩包哈希仍对得上，但解压后的二进制哈希与 manifest 声明不符
    writeFileSync(binFile, `${binBody}\n// tampered\n`, { mode: 0o755 });
    chmodSync(binFile, 0o755);
  }

  const distDir = join(workDir, 'archives');
  mkdirSync(distDir, { recursive: true });
  const gzName = `beiming-r3d-${version}-${relPlat}.tar.gz`;
  const gzPath = join(distDir, gzName);
  const tarGz = spawnSync('tar', ['-czf', gzPath, '-C', srcRoot, 'bin', 'share'], { encoding: 'utf8', timeout: 30000 });
  assert.equal(tarGz.status, 0, `创建 tar.gz 失败：${tarGz.stderr}`);
  const gzSha = sha(readFileSync(gzPath));

  const archives = { gz: { file: gzName, sha256: gzSha } };
  let zstName = null;
  let zstPath = null;
  if (supportsNodeZstd() && typeof zstdCompressSync === 'function') {
    const rawTar = join(distDir, `beiming-r3d-${version}-${relPlat}.tar`);
    const tarPlain = spawnSync('tar', ['-cf', rawTar, '-C', srcRoot, 'bin', 'share'], { encoding: 'utf8', timeout: 30000 });
    assert.equal(tarPlain.status, 0, `创建 tar 失败：${tarPlain.stderr}`);
    zstName = `beiming-r3d-${version}-${relPlat}.tar.zst`;
    zstPath = join(distDir, zstName);
    writeFileSync(zstPath, zstdCompressSync(readFileSync(rawTar)));
    rmSync(rawTar, { force: true });
    archives.zst = { file: zstName, sha256: sha(readFileSync(zstPath)) };
  }

  const manifest = {
    schemaVersion: 1,
    binaryName: 'beiming-r3d',
    version,
    releaseTag,
    sourceTree,
    releaseBase,
    platforms: {
      [relPlat]: {
        platformDir: platformKey(),
        binaryName: binName,
        bundleLibName: libName,
        status: 'ready',
        binarySha256: expectedBinarySha,
        bundleSha256: expectedBundleSha,
        sdkSha256: expectedSdkSha,
        themeSha256: expectedThemeSha,
        archives,
      },
    },
  };
  const manifestPath = join(workDir, 'runtime-release.json');
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  return {
    relPlat,
    manifest,
    manifestPath,
    distDir,
    gzName,
    gzPath,
    zstName,
    zstPath,
    expectedBinarySha,
    expectedBundleSha,
    expectedSdkSha,
    expectedThemeSha,
  };
}

function runInstallCliAsync(args, env, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [INSTALL_CLI, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`install CLI 超时（${timeoutMs}ms）：${stderr}`));
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on('data', d => { stdout += d.toString('utf8'); });
    child.stderr.on('data', d => { stderr += d.toString('utf8'); });
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('close', (status, signal) => { clearTimeout(timer); resolve({ status, signal, stdout, stderr }); });
  });
}

/** 启动本地 127.0.0.1 HTTP 镜像服务器，记录每个路径请求次数并支持自定义状态码/字节篡改。 */
async function startMirrorServer(filesByName, { statusOverride = null, tamperName = null } = {}) {
  const hits = [];
  const server = http.createServer((req, res) => {
    const name = decodeURIComponent((req.url || '/').replace(/^\/+/, ''));
    hits.push(name);
    if (statusOverride) {
      res.writeHead(statusOverride, { 'content-type': 'text/plain', connection: 'close' });
      res.end('mirror failure');
      return;
    }
    const filePath = filesByName[name];
    if (!filePath || !existsSync(filePath)) {
      res.writeHead(404, { 'content-type': 'text/plain', connection: 'close' });
      res.end('not found');
      return;
    }
    let body = readFileSync(filePath);
    if (tamperName && name === tamperName) {
      body = Buffer.from(body);
      body[body.length - 1] ^= 0x01; // 精确篡改 1 字节
    }
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': body.length, connection: 'close' });
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    hits,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(resolve);
    }),
  };
}

test('仓内 runtime-release.json schema 合法并与 runtime.lock.json 同步（兼容 pending-ci 与 ready 双态）', async () => {
  const HEX64 = /^[0-9a-f]{64}$/;
  const m = await loadReleaseManifest(RELEASE_MANIFEST_PATH);
  assert.equal(m.schemaVersion, 1);
  assert.equal(m.binaryName, LOCK.binaryName);
  assert.equal(m.version, LOCK.version);
  assert.equal(m.sourceTree, LOCK.sourceTree);
  for (const key of ['darwin-arm64', 'linux-x64', 'win32-x64']) {
    const entry = m.platforms[key];
    assert.ok(entry, `缺少平台条目 ${key}`);
    assert.ok(entry.status === 'pending-ci' || entry.status === 'ready', `平台 ${key} 状态非法：${entry.status}`);
    assert.ok(entry.archives?.zst?.file?.endsWith('.tar.zst'));
    assert.ok(entry.archives?.gz?.file?.endsWith('.tar.gz'));
    if (entry.status === 'pending-ci') {
      assert.equal(entry.binarySha256, null);
      assert.equal(entry.bundleSha256, null);
      assert.equal(entry.archives.zst.sha256, null);
      assert.equal(entry.archives.gz.sha256, null);
      if (entry.archives.zip) assert.equal(entry.archives.zip.sha256, null);
    } else {
      assert.match(String(entry.binarySha256 || ''), HEX64, `${key} binarySha256 应为 64 位 hex`);
      assert.match(String(entry.bundleSha256 || ''), HEX64, `${key} bundleSha256 应为 64 位 hex`);
      assert.match(String(entry.archives.zst.sha256 || ''), HEX64, `${key} zst sha256 应为 64 位 hex`);
      assert.match(String(entry.archives.gz.sha256 || ''), HEX64, `${key} gz sha256 应为 64 位 hex`);
      if (entry.archives.zip) {
        assert.match(String(entry.archives.zip.sha256 || ''), HEX64, `${key} zip sha256 应为 64 位 hex`);
      }
    }
  }
});

test('本地 HTTP 镜像拉取（优先 .tar.zst + 回退 .tar.gz）+ SHA-256 校验 + 幂等缓存命中 + BEIMING_R3D_MIRROR', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'bne-install-http-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const syn = buildSyntheticRelease(work);
  const files = { [syn.gzName]: syn.gzPath };
  if (syn.zstName) files[syn.zstName] = syn.zstPath;
  const mirror = await startMirrorServer(files);
  t.after(() => mirror.close());

  const cacheDir = join(work, 'cache');
  const env = cacheEnvFor(cacheDir, { BEIMING_R3D_MIRROR: mirror.url });

  // 1. 首次拉取（走 BEIMING_R3D_MIRROR，Node >= 22.15 应优先拉取 .tar.zst）
  const first = await installRuntime({ manifestPath: syn.manifestPath, env });
  assert.equal(first.status, 'installed');
  assert.equal(first.installed, true);
  assert.equal(first.cached, false);
  assert.equal(first.installMode, 'release');
  assert.equal(first.format, syn.zstName ? 'zst' : 'gz');
  assert.equal(mirror.hits.length, 1);
  assert.equal(mirror.hits[0], syn.zstName || syn.gzName);

  const expectedDest = defaultReleaseDest(syn.manifest.version, { env });
  assert.equal(first.dest, expectedDest);
  assert.equal(existsSync(first.exe), true);
  const meta = JSON.parse(readFileSync(join(expectedDest, INSTALL_MARK), 'utf8'));
  assert.equal(meta.installMode, 'release');
  assert.equal(meta.binarySha256, syn.expectedBinarySha);
  assert.equal(meta.bundleSha256, syn.expectedBundleSha);
  assert.equal(meta.sdkSha256, syn.expectedSdkSha);
  assert.equal(meta.themeSha256, syn.expectedThemeSha);
  assert.equal(readdirSync(dirname(expectedDest)).some(f => f.includes('.install-') || f.includes('.old-')), false);

  // 2. 二次执行：缓存已存在且校验通过，零重复下载
  const second = await installRuntime({ manifestPath: syn.manifestPath, env });
  assert.equal(second.status, 'cached');
  assert.equal(second.cached, true);
  assert.equal(second.installed, true);
  assert.equal(mirror.hits.length, 1, '命中有效缓存时不得重复请求 HTTP 镜像');

  // 3. 指定 --format gz 与 --force：走 .tar.gz 回退路径并强制覆盖
  const forcedGz = await installRuntime({ manifestPath: syn.manifestPath, env, format: 'gz', force: true });
  assert.equal(forcedGz.status, 'installed');
  assert.equal(forcedGz.format, 'gz');
  assert.equal(mirror.hits.length, 2);
  assert.equal(mirror.hits[1], syn.gzName);
});

test('离线 --from、--dry-run、--json 单信封与 --help 零副作用', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'bne-install-cli-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const syn = buildSyntheticRelease(work);
  const cacheDir = join(work, 'cache');
  const env = cacheEnvFor(cacheDir);

  // --help 零副作用
  const helpRes = spawnSync(process.execPath, [INSTALL_CLI, '--help'], { encoding: 'utf8', env, timeout: 30000 });
  assert.equal(helpRes.status, 0, helpRes.stderr);
  assert.match(helpRes.stdout, /--postinstall/);
  assert.equal(existsSync(cacheDir), false, '--help 不得写入缓存目录');

  // --dry-run --json 返回单个 JSON 信封且不落盘
  const dryRes = spawnSync(
    process.execPath,
    [INSTALL_CLI, '--release-manifest', syn.manifestPath, '--from', syn.gzPath, '--dry-run', '--json'],
    { encoding: 'utf8', env, timeout: 30000 },
  );
  assert.equal(dryRes.status, 0, dryRes.stderr);
  const dryEnv = JSON.parse(dryRes.stdout);
  assert.equal(dryEnv.ok, true);
  assert.equal(dryEnv.data.status, 'dry-run');
  assert.equal(dryEnv.data.dryRun, true);
  assert.equal(existsSync(cacheDir), false, '--dry-run 不得写入缓存目录');

  // --from 离线安装 --json
  const fromRes = spawnSync(
    process.execPath,
    [INSTALL_CLI, '--release-manifest', syn.manifestPath, '--from', syn.gzPath, '--json'],
    { encoding: 'utf8', env, timeout: 30000 },
  );
  assert.equal(fromRes.status, 0, fromRes.stderr);
  const fromEnv = JSON.parse(fromRes.stdout);
  assert.equal(fromEnv.ok, true);
  assert.equal(fromEnv.data.status, 'installed');
  assert.equal(existsSync(fromEnv.data.exe), true);
});

test('1 字节篡改 Fail-Closed（exit 4 且清理临时目录无残留）：archive 篡改与内嵌 binary 篡改', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'bne-install-tamper-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  // 场景 A：HTTP 镜像下发的 archive 被篡改 1 字节 → exit 4 + 零残留
  const synA = buildSyntheticRelease(join(work, 'case-a'));
  const mirrorA = await startMirrorServer({ [synA.gzName]: synA.gzPath }, { tamperName: synA.gzName });
  t.after(() => mirrorA.close());
  const cacheA = join(work, 'cache-a');
  const envA = cacheEnvFor(cacheA, { BEIMING_R3D_MIRROR: mirrorA.url });
  const resA = await runInstallCliAsync(
    ['--release-manifest', synA.manifestPath, '--format', 'gz', '--json'],
    envA,
  );
  assert.equal(resA.status, EXIT.CONTRACT, `篡改压缩包必须 exit 4，实际 ${resA.status}：${resA.stdout} ${resA.stderr}`);
  const envJsonA = JSON.parse(resA.stdout);
  assert.equal(envJsonA.error.code, 'contract.archive-hash');
  const destA = defaultReleaseDest(synA.manifest.version, { env: envA });
  assert.equal(existsSync(destA), false, '压缩包哈希不符不得落盘目标目录');
  if (existsSync(dirname(destA))) {
    assert.deepEqual(readdirSync(dirname(destA)), [], '失败后不得残留任何临时目录');
  }

  // 场景 B：压缩包 SHA-256 匹配，但内部 binary 被篡改 1 字节 → exit 4 + 零残留
  const synB = buildSyntheticRelease(join(work, 'case-b'), { tamperInnerBinary: true });
  const cacheB = join(work, 'cache-b');
  const envB = cacheEnvFor(cacheB);
  const resB = await runInstallCliAsync(
    ['--release-manifest', synB.manifestPath, '--from', synB.gzPath, '--json'],
    envB,
  );
  assert.equal(resB.status, EXIT.CONTRACT, `篡改内部二进制必须 exit 4，实际 ${resB.status}：${resB.stdout} ${resB.stderr}`);
  const envJsonB = JSON.parse(resB.stdout);
  assert.equal(envJsonB.error.code, 'contract.runtime-hash');
  const destB = defaultReleaseDest(synB.manifest.version, { env: envB });
  assert.equal(existsSync(destB), false, '内部二进制哈希不符不得落盘目标目录');
  if (existsSync(dirname(destB))) {
    assert.deepEqual(readdirSync(dirname(destB)), [], '失败后不得残留任何临时目录');
  }

  // 场景 C：归档包含路径穿越条目 ../escape.txt → 解包前即拦截（exit 4 contract.archive-path），绝不写出目录外
  const evilTarPath = join(work, 'evil.tar.gz');
  const payloadBytes = Buffer.from('pwned\n', 'utf8');
  const hdr = Buffer.alloc(512, 0);
  hdr.write('../escape.txt', 0, 'utf8');
  hdr.write('0000644\0', 100, 'ascii');
  hdr.write('0000000\0', 108, 'ascii');
  hdr.write('0000000\0', 116, 'ascii');
  hdr.write(`${payloadBytes.length.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
  hdr.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 'ascii');
  hdr.fill(0x20, 148, 156);
  hdr[156] = '0'.charCodeAt(0);
  hdr.write('ustar\0', 257, 'ascii');
  hdr.write('00', 263, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += hdr[i];
  hdr.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  const dataBlock = Buffer.alloc(512, 0);
  payloadBytes.copy(dataBlock);
  const evilTarBuf = Buffer.concat([hdr, dataBlock, Buffer.alloc(1024, 0)]);
  writeFileSync(evilTarPath, gzipSync(evilTarBuf));
  const evilSha = sha(readFileSync(evilTarPath));
  const evilManifest = structuredClone(synA.manifest);
  evilManifest.platforms[synA.relPlat].archives.gz.sha256 = evilSha;
  const evilManifestPath = join(work, 'evil-manifest.json');
  writeFileSync(evilManifestPath, JSON.stringify(evilManifest, null, 2));
  const cacheC = join(work, 'cache-c');
  const envC = cacheEnvFor(cacheC);
  const resC = await runInstallCliAsync(
    ['--release-manifest', evilManifestPath, '--from', evilTarPath, '--json'],
    envC,
  );
  assert.equal(resC.status, EXIT.CONTRACT, `路径穿越归档必须 exit 4，实际 ${resC.status}：${resC.stdout} ${resC.stderr}`);
  assert.equal(JSON.parse(resC.stdout).error.code, 'contract.archive-path');
  assert.equal(existsSync(join(work, 'escape.txt')), false, '路径穿越文件不得落盘');
  const destC = defaultReleaseDest(evilManifest.version, { env: envC });
  if (existsSync(dirname(destC))) {
    assert.deepEqual(readdirSync(dirname(destC)), [], '路径穿越失败后不得残留任何临时目录');
  }
});

test('--postinstall 永不阻断主包安装（跳过变量 / CI / pending-ci / 镜像 500 / 只读缓存 / 非法镜像 / 落盘异常均 exit 0）', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'bne-install-post-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const syn = buildSyntheticRelease(work);
  const okMirror = await startMirrorServer({ [syn.gzName]: syn.gzPath });
  t.after(() => okMirror.close());
  const failMirror = await startMirrorServer({}, { statusOverride: 500 });
  t.after(() => failMirror.close());

  const runPost = async (args, extraEnv, customCacheDir = null) => {
    const cacheDir = customCacheDir ?? mkdtempSync(join(work, 'c-'));
    const env = cacheEnvFor(cacheDir, extraEnv);
    const r = await runInstallCliAsync(['--postinstall', ...args], env);
    return { r, cacheDir };
  };

  // 1. BEIMING_SKIP_R3D_INSTALL=1
  const skip = await runPost(['--release-manifest', syn.manifestPath, '--json'], { BEIMING_SKIP_R3D_INSTALL: '1', BEIMING_R3D_MIRROR: failMirror.url });
  assert.equal(skip.r.status, 0, skip.r.stderr);
  assert.equal(JSON.parse(skip.r.stdout).data.status, 'skipped');
  assert.equal(JSON.parse(skip.r.stdout).data.reason, 'skip-env');
  assert.equal(failMirror.hits.length, 0);

  // 2. CI=1
  const ci = await runPost(['--release-manifest', syn.manifestPath, '--json'], { CI: '1', BEIMING_R3D_MIRROR: failMirror.url });
  assert.equal(ci.r.status, 0, ci.r.stderr);
  assert.equal(JSON.parse(ci.r.stdout).data.reason, 'ci-env');
  assert.equal(failMirror.hits.length, 0);

  // 3. 临时 pending-ci 清单（与仓内实时清单解耦，零外网访问）
  const pendingManifest = structuredClone(syn.manifest);
  const pendingEntry = pendingManifest.platforms[syn.relPlat];
  pendingEntry.status = 'pending-ci';
  pendingEntry.binarySha256 = null;
  pendingEntry.bundleSha256 = null;
  for (const fmt of Object.keys(pendingEntry.archives)) pendingEntry.archives[fmt].sha256 = null;
  const pendingManifestPath = join(work, 'pending-release.json');
  writeFileSync(pendingManifestPath, JSON.stringify(pendingManifest, null, 2) + '\n');
  const pending = await runPost(['--release-manifest', pendingManifestPath, '--json'], {});
  assert.equal(pending.r.status, 0, pending.r.stderr);
  assert.equal(JSON.parse(pending.r.stdout).data.reason, 'pending-release');

  // 4. HTTP 500 镜像不可用：仍 exit 0 且无临时目录残留
  const bad = await runPost(['--release-manifest', syn.manifestPath, '--format', 'gz', '--json'], { BEIMING_R3D_MIRROR: failMirror.url });
  assert.equal(bad.r.status, 0, bad.r.stderr);
  const badData = JSON.parse(bad.r.stdout).data;
  assert.equal(badData.status, 'skipped');
  assert.equal(badData.reason, 'download-failed');
  assert.equal(existsSync(join(bad.cacheDir, 'beiming', 'r3d', syn.manifest.version, syn.relPlat)), false);

  // 5. 只读缓存目录（chmod 0555）：不得以 EACCES 退出 1 阻断 npm install
  if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
    const roCache = join(work, 'ro-cache');
    mkdirSync(roCache, { recursive: true });
    chmodSync(roCache, 0o555);
    t.after(() => { try { chmodSync(roCache, 0o755); } catch { /* ignore */ } });
    const ro = await runPost(['--release-manifest', syn.manifestPath, '--format', 'gz', '--json'], { BEIMING_R3D_MIRROR: okMirror.url }, roCache);
    assert.equal(ro.r.status, 0, `只读缓存 --postinstall 必须 exit 0，实际 ${ro.r.status}：${ro.r.stdout} ${ro.r.stderr}`);
    const roData = JSON.parse(ro.r.stdout).data;
    assert.equal(roData.status, 'skipped');
    assert.equal(roData.reason, 'cache-unwritable');
  }

  // 6. 非法 BEIMING_R3D_MIRROR=ftp://...：不得以 usage.bad-url 退出 2 阻断 npm install
  const badUrl = await runPost(['--release-manifest', syn.manifestPath, '--format', 'gz', '--json'], { BEIMING_R3D_MIRROR: 'ftp://bad.mirror/r3d' });
  assert.equal(badUrl.r.status, 0, `非法镜像 --postinstall 必须 exit 0，实际 ${badUrl.r.status}：${badUrl.r.stdout} ${badUrl.r.stderr}`);
  const badUrlData = JSON.parse(badUrl.r.stdout).data;
  assert.equal(badUrlData.status, 'skipped');
  assert.equal(badUrlData.reason, 'invalid-mirror');

  // 7. 落盘 rename 抛 EBUSY：--postinstall 返回 skipped 且无临时目录残留
  const busyCache = join(work, 'busy-cache');
  const busyEnv = cacheEnvFor(busyCache);
  const busyRes = await installRuntime({
    manifestPath: syn.manifestPath,
    from: syn.gzPath,
    env: busyEnv,
    postinstall: true,
    renameFn: async () => { throw Object.assign(new Error('EBUSY simulated'), { code: 'EBUSY' }); },
  });
  assert.equal(busyRes.status, 'skipped');
  assert.equal(busyRes.installed, false);
  const busyDest = defaultReleaseDest(syn.manifest.version, { env: busyEnv });
  assert.equal(existsSync(busyDest), false);
  if (existsSync(dirname(busyDest))) {
    assert.deepEqual(readdirSync(dirname(busyDest)), [], '落盘异常后不得残留临时目录');
  }
});

test('Windows tarBin 选择 System32\\tar.exe、zip 遇 tar ENOENT 回退 PowerShell 与 HTTPS→HTTP 降级重定向守卫', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'bne-win-zip-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const mockWinRoot = join(work, 'mock-win');
  mkdirSync(join(mockWinRoot, 'System32'), { recursive: true });
  writeFileSync(join(mockWinRoot, 'System32', 'tar.exe'), '');
  assert.equal(tarBin('win32', { SystemRoot: mockWinRoot }), win32.join(mockWinRoot, 'System32', 'tar.exe'));
  assert.equal(tarBin('win32', { SystemRoot: 'D:\\Windows' }, () => true), 'D:\\Windows\\System32\\tar.exe');
  assert.equal(tarBin('win32', { SystemRoot: 'D:\\MissingWin' }, () => false), 'tar');
  assert.equal(tarBin('win32', {}, () => true), 'C:\\Windows\\System32\\tar.exe');
  assert.equal(tarBin('darwin', {}), 'tar');
  assert.equal(tarBin('linux', {}), 'tar');

  // 非 loopback HTTPS → HTTP 降级重定向必须拒绝；HTTPS → HTTPS 与本机 loopback 允许
  assert.throws(
    () => assertSafeRedirect(new URL('https://github.com/a.tar.zst'), new URL('http://evil.example.com/a.tar.zst')),
    /HTTPS→HTTP/,
  );
  assert.doesNotThrow(() => assertSafeRedirect(new URL('https://github.com/a.tar.zst'), new URL('https://objects.githubusercontent.com/a.tar.zst')));
  assert.doesNotThrow(() => assertSafeRedirect(new URL('https://localhost/a.tar.zst'), new URL('http://127.0.0.1:8080/a.tar.zst')));

  // 模拟 win32 上 zip 解包时 tar 抛 ENOENT → 必须正确回退调用 powershell Expand-Archive
  const version = '0.1.0-win-test';
  const sourceTree = 'b'.repeat(40);
  const fakeZip = join(work, 'beiming-r3d-0.1.0-win-test-win32-x64.zip');
  writeFileSync(fakeZip, 'PK\x03\x04fake-zip-payload');
  const fakeBinBody = 'win-binary-content';
  const fakeLibBody = 'win-dll-content';
  const fakeThemeBody = ':root { --win: 1; }\n';
  const fakeSdkStage = join(work, 'sdk-ref');
  mkdirSync(join(fakeSdkStage, 'r3d', 'src'), { recursive: true });
  writeFileSync(join(fakeSdkStage, 'r3d', 'src', 'index.ts'), 'export const win = true;\n');
  const expectedSdkSha = hashSdkTree(fakeSdkStage);

  const manifest = {
    schemaVersion: 1,
    binaryName: 'beiming-r3d',
    version,
    releaseTag: 'r3d-v0.1.0-win-test',
    sourceTree,
    releaseBase: 'http://127.0.0.1:1/unused',
    platforms: {
      'win32-x64': {
        platformDir: 'windows-x64',
        binaryName: 'beiming-r3d.exe',
        bundleLibName: 'beiming_r3d_bundle.dll',
        status: 'ready',
        binarySha256: sha(Buffer.from(fakeBinBody)),
        bundleSha256: sha(Buffer.from(fakeLibBody)),
        sdkSha256: expectedSdkSha,
        themeSha256: sha(Buffer.from(fakeThemeBody)),
        archives: {
          zip: { file: 'beiming-r3d-0.1.0-win-test-win32-x64.zip', sha256: sha(readFileSync(fakeZip)) },
        },
      },
    },
  };

  const invoked = [];
  const mockRun = (cmd, args) => {
    invoked.push({ cmd, args });
    if (cmd.toLowerCase().endsWith('tar.exe') || cmd === 'tar') {
      throw Object.assign(new Error(`找不到 tar（${cmd}）`), { code: 'env.missing-program', exitCode: EXIT.ENV });
    }
    if (cmd === 'powershell') {
      const m = /-DestinationPath '([^']+)'/.exec(args[args.length - 1] || '');
      assert.ok(m, `Expand-Archive 应传 DestinationPath：${JSON.stringify(args)}`);
      const stageDir = m[1].replace(/''/g, "'");
      mkdirSync(join(stageDir, 'bin'), { recursive: true });
      mkdirSync(join(stageDir, 'share', 'beiming_r3d', 'sdk', 'r3d', 'src'), { recursive: true });
      mkdirSync(dirname(join(stageDir, 'share', 'beiming_r3d', THEME_ASSET)), { recursive: true });
      writeFileSync(join(stageDir, 'bin', 'beiming-r3d.exe'), fakeBinBody);
      writeFileSync(join(stageDir, 'bin', 'beiming_r3d_bundle.dll'), fakeLibBody);
      writeFileSync(join(stageDir, 'share', 'beiming_r3d', 'VERSION'), `${version}\n`);
      writeFileSync(join(stageDir, 'share', 'beiming_r3d', 'sdk', 'r3d', 'src', 'index.ts'), 'export const win = true;\n');
      writeFileSync(join(stageDir, 'share', 'beiming_r3d', THEME_ASSET), fakeThemeBody);
      return { status: 0, stdout: '', stderr: '' };
    }
    throw new Error(`unexpected cmd ${cmd}`);
  };

  const outDest = join(work, 'win-dest');
  const res = await installRuntime({
    manifest,
    from: fakeZip,
    dest: outDest,
    platform: 'win32',
    arch: 'x64',
    format: 'zip',
    env: { SystemRoot: 'C:\\Windows' },
    run: mockRun,
  });
  assert.equal(res.status, 'installed');
  assert.equal(invoked[0].cmd, 'C:\\Windows\\System32\\tar.exe', 'win32 应优先尝试 System32\\tar.exe');
  assert.equal(invoked[1].cmd, 'powershell', 'tar 抛 ENOENT 后应回退到 powershell Expand-Archive');
});

test('装包态无 packages/r3d、无 .git、无 R3D_BIN：resolveRuntime + core/backends/r3d + r3d-worker 端到端全自动发现与防篡改', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'bne-installed-pkg-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const syn = buildSyntheticRelease(work);

  // 构造模拟 npm 装包根目录：只有 engine/native/runtime.lock.json 与 runtime-release.json，没有 packages/r3d、没有 .git
  const fakePkgRoot = join(work, 'node_modules', 'beiming-engine-server');
  mkdirSync(join(fakePkgRoot, 'engine', 'native'), { recursive: true });
  writeFileSync(join(fakePkgRoot, 'engine', 'native', 'runtime.lock.json'), JSON.stringify({
    schemaVersion: 2,
    sourceDir: 'packages/r3d',
    binaryName: 'beiming-r3d',
    version: syn.manifest.version,
    sourceTree: syn.manifest.sourceTree,
  }, null, 2) + '\n');
  writeFileSync(join(fakePkgRoot, 'engine', 'native', 'runtime-release.json'), readFileSync(syn.manifestPath, 'utf8'));

  const cacheDir = join(work, 'cache');
  const env = cacheEnvFor(cacheDir);
  const installed = await installRuntime({ manifestPath: syn.manifestPath, from: syn.gzPath, env });
  assert.equal(installed.status, 'installed');

  // 1. resolveRuntime 不传 R3D_BIN、无 packages/r3d 源码树 → 自动发现并校验通过
  const rt = await resolveRuntime({ env, root: fakePkgRoot });
  assert.equal(rt.verified, true);
  assert.equal(rt.installMode, 'release');
  assert.equal(rt.exe, installed.exe);
  assert.equal(rt.binarySha256, syn.expectedBinarySha);
  assert.equal(rt.bundleSha256, syn.expectedBundleSha);

  // 2. verifyR3dD21Lock 不传 binaryPath / R3D_BIN / BEIMING_R3D_BIN、无 packages/r3d → 自动发现并校验通过
  const verified = verifyR3dD21Lock({
    env,
    repoRoot: fakePkgRoot,
    lockPath: 'engine/native/runtime.lock.json',
    requireBinary: true,
  });
  assert.equal(verified.ok, true);
  assert.equal(verified.installMode, 'release');
  assert.equal(verified.binaryPath, installed.exe);
  assert.equal(verified.binarySha256, syn.expectedBinarySha);

  // 3. createR3dBackend + r3d-worker.mjs 端到端（含 workDir 相对 entry 解析）
  if (process.platform !== 'win32') {
    const filmDir = join(work, 'my-film');
    mkdirSync(filmDir, { recursive: true });
    writeFileSync(join(filmDir, 'scene.tsx'), 'export default () => null;\n');
    const backend = createR3dBackend({
      env,
      repoRoot: fakePkgRoot,
      lockPath: 'engine/native/runtime.lock.json',
      workDir: filmDir,
    });
    const session = await backend.open({ entry: 'scene.tsx', width: 2, height: 2 });
    try {
      const probe = await session.probe({ frame: 0 });
      assert.equal(probe.ok, true);
      assert.equal(probe.version, syn.manifest.version);
      const frame = await session.renderFrame(0, {});
      assert.equal(frame.width, 2);
      assert.equal(frame.height, 2);
      assert.equal(frame.pixels[0], 12);
      assert.equal(frame.pixels[1], 34);
      assert.equal(frame.pixels[2], 56);
      assert.equal(frame.pixels[3], 255);
    } finally {
      await session.close();
    }
  }

  // 4. 篡改缓存内二进制 1 字节 → resolveRuntime 与 verifyR3dD21Lock 双双 Fail-Closed
  const origBin = readFileSync(installed.exe);
  writeFileSync(installed.exe, Buffer.concat([origBin, Buffer.from('\n// bitflip\n')]), { mode: 0o755 });
  await assert.rejects(
    resolveRuntime({ env, root: fakePkgRoot }),
    e => e.exitCode === EXIT.ENV && e.code === 'env.runtime-hash',
  );
  assert.throws(
    () => verifyR3dD21Lock({ env, repoRoot: fakePkgRoot, lockPath: 'engine/native/runtime.lock.json', requireBinary: true }),
    e => e.code === 'ENV_BACKEND_UNAVAILABLE',
  );
  // 还原后恢复通过
  writeFileSync(installed.exe, origBin, { mode: 0o755 });
  chmodSync(installed.exe, 0o755);
  assert.equal((await resolveRuntime({ env, root: fakePkgRoot })).verified, true);
});

test('buildRuntime --profile dist：向 cargo 传递 --profile dist --locked 并从 target/dist 收集产物', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'bne-dist-profile-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const repo = join(work, 'repo');
  mkdirSync(join(repo, 'engine/native'), { recursive: true });
  mkdirSync(join(repo, 'packages/r3d/sdk/r3d/src'), { recursive: true });
  mkdirSync(join(repo, 'packages/r3d/engine/cli/template'), { recursive: true });
  writeFileSync(join(repo, 'packages/r3d/Cargo.toml'), '[workspace]\n');
  writeFileSync(join(repo, 'packages/r3d/sdk/r3d/package.json'), '{"name":"beiming-r3d"}\n');
  writeFileSync(join(repo, 'packages/r3d/sdk/r3d/src/index.ts'), 'export const v = 1;\n');
  writeFileSync(join(repo, 'packages/r3d/engine/cli/template/theme.css'), ':root {}\n');
  spawnSync('git', ['init', '-q'], { cwd: repo, timeout: 30000 });
  spawnSync('git', ['config', 'user.name', 'Test'], { cwd: repo, timeout: 10000 });
  spawnSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: repo, timeout: 10000 });
  spawnSync('git', ['add', '--', 'packages/r3d'], { cwd: repo, timeout: 30000 });
  spawnSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo, timeout: 30000 });
  const tree = spawnSync('git', ['rev-parse', 'HEAD:packages/r3d'], { cwd: repo, encoding: 'utf8', timeout: 10000 }).stdout.trim();
  writeFileSync(join(repo, 'engine/native/runtime.lock.json'), JSON.stringify({
    schemaVersion: 2,
    sourceDir: 'packages/r3d',
    binaryName: 'beiming-r3d',
    version: '0.1.0-checkout',
    sourceTree: tree,
  }, null, 2) + '\n');

  const targetDir = join(work, 'cargo-target');
  const destDir = join(work, 'dist-out');
  let capturedCargoArgs = null;
  const mockRun = (cmd, args, opts) => {
    if (cmd === 'cargo') return { status: 0, stdout: 'cargo 1.0.0\n', stderr: '' };
    if (cmd === 'bun') return { status: 0, stdout: '1.4.5\n', stderr: '' };
    if (cmd.endsWith(binaryFileName())) return { status: 0, stdout: '0.1.0-checkout\n', stderr: '' };
    return spawnSync(cmd, args, { ...opts, encoding: 'utf8' });
  };
  const mockSpawn = async (cmd, args, opts) => {
    if (cmd === 'cargo') {
      capturedCargoArgs = args;
      const distOut = join(targetDir, 'dist');
      mkdirSync(distOut, { recursive: true });
      writeFileSync(join(distOut, binaryFileName()), '#!/bin/sh\necho 0.1.0-checkout\n');
      writeFileSync(join(distOut, bundleLibName()), 'dist-bundle');
      return { code: 0, signal: null, stdout: '', stderr: '' };
    }
    if (cmd === 'bun') {
      mkdirSync(join(opts.cwd, 'node_modules'), { recursive: true });
      return { code: 0, signal: null, stdout: '', stderr: '' };
    }
    throw new Error(`unexpected ${cmd}`);
  };

  const res = await buildRuntime({ root: repo, dest: destDir, targetDir, profile: 'dist', run: mockRun, spawnFn: mockSpawn });
  assert.ok(capturedCargoArgs?.includes('--profile'), `应传 --profile：${JSON.stringify(capturedCargoArgs)}`);
  assert.equal(capturedCargoArgs[capturedCargoArgs.indexOf('--profile') + 1], 'dist');
  assert.ok(capturedCargoArgs?.includes('--locked'));
  assert.equal(res.profile, 'dist');
  assert.equal(existsSync(res.exe), true);
});

test('core/backends/r3d：兼容 process.env 等非标准原型环境对象（不因 plainRecord 假阴性漏掉默认缓存或 R3D_BIN）', async () => {
  const { defaultR3dCacheDirs, resolveR3dBinary } = await import('../../core/backends/r3d.mjs');
  class ExoticEnv {}
  const exotic = Object.assign(new ExoticEnv(), { XDG_CACHE_HOME: '/tmp/bm-exotic-cache', R3D_BIN: '/tmp/bm-exotic-bin' });
  assert.equal(resolveR3dBinary(exotic, ['BEIMING_R3D_BIN', 'R3D_BIN']), '/tmp/bm-exotic-bin');
  const dirs = defaultR3dCacheDirs({ env: exotic, version: '0.1.0-checkout', platform: 'darwin', arch: 'arm64' });
  assert.ok(dirs.length >= 1 && dirs[0].includes('bm-exotic-cache'), `应返回缓存候选目录：${JSON.stringify(dirs)}`);
  assert.ok(defaultR3dCacheDirs({ env: process.env, version: '0.1.0-checkout' }).length >= 1, '直接传 process.env 也能解析默认缓存目录');
});
