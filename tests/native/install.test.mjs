// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// B 路线预编译运行时自动拉取（engine/native/install.mjs）、发版清单校验、默认缓存零 R3D_BIN 自动发现与后端端到端测试。
// 全程使用 127.0.0.1 本地 HTTP 镜像与独立临时缓存目录，零外网依赖，测试结束自动清理所有临时文件。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { createHash } from 'node:crypto';
import fs, { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
  forbiddenCacheRoots,
  hashSdkTree,
  isOutsideRootsSync,
  platformKey,
  resolveRuntime,
} from '../../engine/native/runtime.mjs';
import {
  RELEASE_MANIFEST_PATH,
  assertSafeRedirect,
  assertSafeTarGzFile,
  assertSafeTarZstFile,
  assertSafeZipFile,
  assertStagingNoEscape,
  buildPowerShellExpandInvocation,
  defaultReleaseDest,
  extractArchive,
  extractTarGzFile,
  extractTarZstFile,
  installRuntime,
  loadReleaseManifest,
  releasePlatformKey,
  resolveDownloadUrl,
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

const ZIP_CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function zipCrc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = ZIP_CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** 构造标准 ustar tar 条目（支持普通文件 '0'、目录 '5'、硬链接 '1'、符号链接 '2'）。 */
function makeTarEntry(name, { typeflag = '0', content = Buffer.alloc(0), linkname = '' } = {}) {
  const body = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  const hdr = Buffer.alloc(512, 0);
  hdr.write(name, 0, 100, 'utf8');
  hdr.write(typeflag === '5' ? '0000755\0' : '0000644\0', 100, 'ascii');
  hdr.write('0000000\0', 108, 'ascii');
  hdr.write('0000000\0', 116, 'ascii');
  const dataLen = (typeflag === '0' || typeflag === '\0') ? body.length : 0;
  hdr.write(`${dataLen.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
  hdr.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 'ascii');
  hdr.fill(0x20, 148, 156);
  hdr[156] = typeflag.charCodeAt(0);
  if (linkname) hdr.write(linkname, 157, 100, 'utf8');
  hdr.write('ustar\0', 257, 'ascii');
  hdr.write('00', 263, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += hdr[i];
  hdr.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  if (dataLen === 0) return hdr;
  const paddedLen = Math.ceil(dataLen / 512) * 512;
  const dataBlock = Buffer.alloc(paddedLen, 0);
  body.copy(dataBlock);
  return Buffer.concat([hdr, dataBlock]);
}

function makeTarArchive(entries) {
  return Buffer.concat([...entries.map(e => makeTarEntry(e.name, e)), Buffer.alloc(1024, 0)]);
}

/** 构造单条 PAX 扩展记录（"<len> <key>=<value>\n"）。 */
function makePaxRecord(key, value) {
  const body = Buffer.from(` ${key}=${value}\n`, 'utf8');
  let len = body.length + 1;
  while (String(len).length + body.length !== len) {
    len = String(len).length + body.length;
  }
  return Buffer.concat([Buffer.from(String(len), 'ascii'), body]);
}

/** 构造可精细控制 magic / typeByte / size / rawSize / mode / prefix 的原始 512 字节 tar 头（供安全负向回归测试使用）。 */
function makeRawTarHeader({
  name = '',
  typeByte = '0',
  size = 0,
  rawSize = null,
  mode = null,
  linkname = '',
  magic = 'ustar\0',
  version = '00',
  prefix = '',
} = {}) {
  const hdr = Buffer.alloc(512, 0);
  if (name) hdr.write(name, 0, 100, 'utf8');
  const tb = typeof typeByte === 'number' ? typeByte : typeByte.charCodeAt(0);
  const modeVal = mode ?? (tb === '5'.charCodeAt(0) ? 0o755 : 0o644);
  hdr.write(`${modeVal.toString(8).padStart(7, '0')}\0`, 100, 'ascii');
  hdr.write('0000000\0', 108, 'ascii');
  hdr.write('0000000\0', 116, 'ascii');
  if (rawSize) {
    rawSize.copy(hdr, 124, 0, Math.min(rawSize.length, 12));
  } else {
    hdr.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
  }
  hdr.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 'ascii');
  hdr.fill(0x20, 148, 156);
  hdr[156] = tb;
  if (linkname) hdr.write(linkname, 157, 100, 'utf8');
  if (magic) Buffer.from(magic, 'ascii').copy(hdr, 257);
  if (version) Buffer.from(version, 'ascii').copy(hdr, 263);
  if (prefix) hdr.write(prefix, 345, 155, 'utf8');
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += hdr[i];
  hdr.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  return hdr;
}

/** 将数据按 512 字节块零填充。 */
function padTarData(buf) {
  const raw = Buffer.isBuffer(buf) ? buf : Buffer.from(buf, 'utf8');
  if (raw.length === 0) return Buffer.alloc(0);
  const padded = Buffer.alloc(Math.ceil(raw.length / 512) * 512, 0);
  raw.copy(padded);
  return padded;
}

/** 构造 PAX 'x'/'g' 扩展头条目。 */
function makePaxHeaderEntry(typeFlag, records, name = 'PaxHeader/entry') {
  const payload = Buffer.concat(records.map(([k, v]) => makePaxRecord(k, v)));
  const hdr = makeRawTarHeader({ name, typeByte: typeFlag, size: payload.length });
  return Buffer.concat([hdr, padTarData(payload)]);
}

/** 构造最小合法 ZIP32 归档（STORE 无压缩，含完整 LFH / CD / EOCD，支持自定义属性模拟 symlink/reparse point）。 */
function makeZipArchive(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const dataBuf = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content || '', 'utf8');
    const crc = zipCrc32(dataBuf);
    const versionMadeBy = entry.versionMadeBy ?? 20;
    const externalAttr = entry.externalAttr ?? 0;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6);
    lfh.writeUInt16LE(0, 8);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(dataBuf.length, 18);
    lfh.writeUInt32LE(dataBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(versionMadeBy, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(dataBuf.length, 20);
    cd.writeUInt32LE(dataBuf.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(externalAttr >>> 0, 38);
    cd.writeUInt32LE(offset, 42);

    localParts.push(lfh, nameBuf, dataBuf);
    cdParts.push(cd, nameBuf);
    offset += lfh.length + nameBuf.length + dataBuf.length;
  }
  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, cdBuf, eocd]);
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
  const tarEnv = { ...process.env, COPYFILE_DISABLE: '1' };
  const gzName = `beiming-r3d-${version}-${relPlat}.tar.gz`;
  const gzPath = join(distDir, gzName);
  const tarGz = spawnSync('tar', ['-czf', gzPath, '-C', srcRoot, 'bin', 'share'], { encoding: 'utf8', env: tarEnv, timeout: 30000 });
  assert.equal(tarGz.status, 0, `创建 tar.gz 失败：${tarGz.stderr}`);
  const gzSha = sha(readFileSync(gzPath));

  const archives = { gz: { file: gzName, sha256: gzSha } };
  let zstName = null;
  let zstPath = null;
  if (supportsNodeZstd() && typeof zstdCompressSync === 'function') {
    const rawTar = join(distDir, `beiming-r3d-${version}-${relPlat}.tar`);
    const tarPlain = spawnSync('tar', ['-cf', rawTar, '-C', srcRoot, 'bin', 'share'], { encoding: 'utf8', env: tarEnv, timeout: 30000 });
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

test('仓内 runtime-release.json schema 合法并与 runtime.lock.json 同步（权利暂停态 suspended-rights-hold）', async () => {
  const m = await loadReleaseManifest(RELEASE_MANIFEST_PATH);
  assert.equal(m.schemaVersion, 1);
  assert.equal(m.binaryName, LOCK.binaryName);
  assert.equal(m.version, LOCK.version);
  assert.equal(m.sourceTree, LOCK.sourceTree);
  assert.equal(m.releaseBase, null, '权利暂停态下 releaseBase 必须置空');
  assert.equal(m.releaseTag, null, '权利暂停态下 releaseTag 必须置空');
  for (const key of ['darwin-arm64', 'linux-x64', 'win32-x64']) {
    const entry = m.platforms[key];
    assert.ok(entry, `缺少平台条目 ${key}`);
    assert.equal(entry.status, 'suspended-rights-hold', `平台 ${key} 必须处于 suspended-rights-hold`);
    assert.ok(entry.archives?.zst?.file?.endsWith('.tar.zst'));
    assert.ok(entry.archives?.gz?.file?.endsWith('.tar.gz'));
    assert.equal(entry.binarySha256, null);
    assert.equal(entry.bundleSha256, null);
    assert.equal(entry.sdkSha256, null);
    assert.equal(entry.themeSha256, null);
    assert.equal(entry.archives.zst.sha256, null);
    assert.equal(entry.archives.gz.sha256, null);
    if (entry.archives.zip) assert.equal(entry.archives.zip.sha256, null);
  }
});

async function stageSyntheticRelease(syn, env) {
  const dest = defaultReleaseDest(syn.manifest.version, { env });
  await extractTarGzFile(syn.gzPath, dest);
  const entry = syn.manifest.platforms[syn.relPlat];
  const exe = join(dest, 'bin', entry.binaryName);
  if (process.platform !== 'win32') chmodSync(exe, 0o755);
  writeFileSync(join(dest, INSTALL_MARK), JSON.stringify({
    schemaVersion: 2,
    installMode: 'release',
    releaseVersion: syn.manifest.version,
    releaseTag: syn.manifest.releaseTag,
    sourceDir: 'packages/r3d',
    sourceTree: syn.manifest.sourceTree,
    version: syn.manifest.version,
    platform: entry.platformDir,
    releasePlatform: syn.relPlat,
    binaryName: syn.manifest.binaryName,
    bundleLibName: entry.bundleLibName,
    archiveFile: entry.archives.gz.file,
    archiveSha256: entry.archives.gz.sha256,
    binarySha256: syn.expectedBinarySha,
    bundleSha256: syn.expectedBundleSha,
    sdkSha256: syn.expectedSdkSha,
    themeSha256: syn.expectedThemeSha,
    installedAt: new Date().toISOString(),
  }, null, 2) + '\n');
  return { status: 'installed', dest, exe };
}

test('权利暂停负测（rights-hold）：即使三平台清单全 ready 且镜像在线，postinstall 零网络零落盘跳过、显式安装严格 Fail-Closed', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'bne-install-rights-hold-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const syn = buildSyntheticRelease(work);
  const fullReadyManifest = structuredClone(syn.manifest);
  const platEntry = fullReadyManifest.platforms[syn.relPlat];
  for (const key of ['darwin-arm64', 'linux-x64', 'win32-x64']) {
    if (!fullReadyManifest.platforms[key]) {
      fullReadyManifest.platforms[key] = structuredClone(platEntry);
    }
    fullReadyManifest.platforms[key].status = 'ready';
  }
  const fullReadyPath = join(work, 'full-ready-manifest.json');
  writeFileSync(fullReadyPath, JSON.stringify(fullReadyManifest, null, 2) + '\n');

  const files = { [syn.gzName]: syn.gzPath };
  if (syn.zstName) files[syn.zstName] = syn.zstPath;
  const mirror = await startMirrorServer(files);
  t.after(() => mirror.close());

  const cacheDir = join(work, 'cache');
  const env = cacheEnvFor(cacheDir, { BEIMING_R3D_MIRROR: mirror.url, CI: '', BEIMING_SKIP_R3D_INSTALL: '' });

  // 负测 1：installRuntime({ postinstall: true, manifest: fullReadyManifest }) 零下载、零落盘、返回 rights-hold
  const postRes = await installRuntime({ postinstall: true, manifest: fullReadyManifest, mirror: mirror.url, env });
  assert.deepEqual(postRes, {
    status: 'skipped',
    reason: 'rights-hold',
    installed: false,
    cached: false,
    postinstall: true,
  });
  assert.equal(mirror.hits.length, 0, 'postinstall 权利暂停下严禁发起任何网络请求');
  assert.equal(existsSync(cacheDir), false, 'postinstall 权利暂停下严禁写入磁盘');

  // 负测 1b：CLI --postinstall 即使面对全 ready 清单与在线镜像也返回 exit 0 + rights-hold + 零下载
  const postCli = await runInstallCliAsync(['--postinstall', '--release-manifest', fullReadyPath, '--json'], env);
  assert.equal(postCli.status, 0, `postinstall CLI 必须 exit 0：${postCli.stdout} ${postCli.stderr}`);
  const postCliJson = JSON.parse(postCli.stdout);
  assert.equal(postCliJson.ok, true);
  assert.equal(postCliJson.data.status, 'skipped');
  assert.equal(postCliJson.data.reason, 'rights-hold');
  assert.equal(mirror.hits.length, 0);
  assert.equal(existsSync(cacheDir), false);

  // 负测 2：installRuntime({ postinstall: false, manifest: fullReadyManifest }) 严格 Fail-Closed 抛 rights.r3d-distribution-suspended
  await assert.rejects(
    () => installRuntime({ postinstall: false, manifest: fullReadyManifest, mirror: mirror.url, env }),
    e => e?.code === 'rights.r3d-distribution-suspended' && e?.exitCode === EXIT.CONTRACT,
    '显式安装面对全 ready 清单也必须 Fail-Closed 抛出 rights.r3d-distribution-suspended',
  );
  assert.equal(mirror.hits.length, 0, '显式安装拒绝前严禁发起任何网络请求');
  assert.equal(existsSync(cacheDir), false, '显式安装拒绝前严禁写入磁盘');

  // 负测 2b：CLI 默认显式安装 / --from / --dry-run 均严格 Fail-Closed（exit 4，rights.r3d-distribution-suspended）
  for (const args of [
    ['--release-manifest', fullReadyPath, '--json'],
    ['--release-manifest', fullReadyPath, '--dry-run', '--json'],
    ['--release-manifest', fullReadyPath, '--from', syn.gzPath, '--json'],
  ]) {
    const cliRes = await runInstallCliAsync(args, env);
    assert.equal(cliRes.status, EXIT.CONTRACT, `CLI ${args.join(' ')} 必须 exit 4，实际 ${cliRes.status}：${cliRes.stdout} ${cliRes.stderr}`);
    const parsed = JSON.parse(cliRes.stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.error?.code, 'rights.r3d-distribution-suspended');
  }
  assert.equal(mirror.hits.length, 0);
  assert.equal(existsSync(cacheDir), false);

  // --help 零副作用仍退出 0
  const helpRes = spawnSync(process.execPath, [INSTALL_CLI, '--help'], { encoding: 'utf8', env, timeout: 30000 });
  assert.equal(helpRes.status, 0, helpRes.stderr);
  assert.match(helpRes.stdout, /--postinstall/);
  assert.equal(existsSync(cacheDir), false, '--help 不得写入缓存目录');
});

test('1 字节篡改与路径穿越：底层 tar 安全门仍严格 Fail-Closed（exit 4）', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'bne-install-tamper-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));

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
  await assert.rejects(
    extractArchive(evilTarPath, 'gz', join(work, 'stage-evil'), work),
    e => e.exitCode === EXIT.CONTRACT && e.code === 'contract.archive-path',
  );
  assert.equal(existsSync(join(work, 'escape.txt')), false, '路径穿越文件不得落盘');
});

test('--postinstall 永不阻断主包安装（即使传跳过变量 / CI / 离线镜像 / 只读缓存 / 非法镜像均零网络返回 rights-hold 且 exit 0）', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'bne-install-post-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const syn = buildSyntheticRelease(work);
  const failMirror = await startMirrorServer({}, { statusOverride: 500 });
  t.after(() => failMirror.close());

  const runPost = async (args, extraEnv, customCacheDir = null) => {
    const cacheDir = customCacheDir ?? mkdtempSync(join(work, 'c-'));
    const env = cacheEnvFor(cacheDir, extraEnv);
    const r = await runInstallCliAsync(['--postinstall', ...args], env);
    return { r, cacheDir };
  };

  for (const [label, extraEnv] of [
    ['BEIMING_SKIP_R3D_INSTALL=1', { BEIMING_SKIP_R3D_INSTALL: '1', BEIMING_R3D_MIRROR: failMirror.url }],
    ['CI=1', { CI: '1', BEIMING_R3D_MIRROR: failMirror.url }],
    ['HTTP 500 mirror', { BEIMING_R3D_MIRROR: failMirror.url }],
    ['invalid ftp mirror', { BEIMING_R3D_MIRROR: 'ftp://bad.mirror/r3d' }],
  ]) {
    const res = await runPost(['--release-manifest', syn.manifestPath, '--json'], extraEnv);
    assert.equal(res.r.status, 0, `${label}：--postinstall 必须 exit 0：${res.r.stdout} ${res.r.stderr}`);
    const data = JSON.parse(res.r.stdout).data;
    assert.equal(data.status, 'skipped');
    assert.equal(data.reason, 'rights-hold');
    assert.equal(data.installed, false);
    assert.equal(data.postinstall, true);
  }
  assert.equal(failMirror.hits.length, 0, '任何 postinstall 场景均不得发起网络请求');

  if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
    const roCache = join(work, 'ro-cache');
    mkdirSync(roCache, { recursive: true });
    chmodSync(roCache, 0o555);
    t.after(() => { try { chmodSync(roCache, 0o755); } catch { /* ignore */ } });
    const ro = await runPost(['--release-manifest', syn.manifestPath, '--json'], { BEIMING_R3D_MIRROR: failMirror.url }, roCache);
    assert.equal(ro.r.status, 0, `只读缓存 --postinstall 必须 exit 0，实际 ${ro.r.status}：${ro.r.stdout} ${ro.r.stderr}`);
    assert.equal(JSON.parse(ro.r.stdout).data.reason, 'rights-hold');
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
  assert.equal(tarBin('win32', { SystemRoot: 'D:\\Windows' }, () => false), 'tar');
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

  // 模拟 win32 上 zip 解包时 tar 抛 ENOENT → 必须正确回退调用 powershell Expand-Archive（经 -EncodedCommand + 环境变量传参）
  const version = '0.1.0-win-test';
  const fakeBinBody = 'win-binary-content';
  const fakeLibBody = 'win-dll-content';
  const fakeThemeBody = ':root { --win: 1; }\n';
  const fakeZip = join(work, 'beiming-r3d-0.1.0-win-test-win32-x64.zip');
  writeFileSync(fakeZip, makeZipArchive([
    { name: 'bin/beiming-r3d.exe', content: fakeBinBody },
    { name: 'bin/beiming_r3d_bundle.dll', content: fakeLibBody },
    { name: 'share/beiming_r3d/VERSION', content: `${version}\n` },
    { name: 'share/beiming_r3d/sdk/r3d/src/index.ts', content: 'export const win = true;\n' },
    { name: `share/beiming_r3d/${THEME_ASSET}`, content: fakeThemeBody },
  ]));

  const invoked = [];
  const mockRun = (cmd, args, opts) => {
    invoked.push({ cmd, args, opts });
    if (cmd.toLowerCase().endsWith('tar.exe') || cmd === 'tar') {
      throw Object.assign(new Error(`找不到 tar（${cmd}）`), { code: 'env.missing-program', exitCode: EXIT.ENV });
    }
    if (cmd === 'powershell') {
      assert.equal(args.includes('-Command'), false, 'PowerShell 回退禁止使用 -Command 拼接路径');
      const encIdx = args.indexOf('-EncodedCommand');
      assert.ok(encIdx >= 0 && args[encIdx + 1], `应通过 -EncodedCommand 调用 PowerShell：${JSON.stringify(args)}`);
      const decoded = Buffer.from(args[encIdx + 1], 'base64').toString('utf16le');
      assert.match(decoded, /Expand-Archive\s+-LiteralPath\s+\$env:PS_ZIP_ARCHIVE_PATH\s+-DestinationPath\s+\$env:PS_ZIP_DEST_PATH\s+-Force/);
      assert.equal(opts?.env?.PS_ZIP_ARCHIVE_PATH, fakeZip);
      const stageDir = opts?.env?.PS_ZIP_DEST_PATH;
      assert.ok(stageDir, '应通过 PS_ZIP_DEST_PATH 环境变量传递解压目标目录');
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
  const extracted = await extractArchive(fakeZip, 'zip', outDest, work, {
    platform: 'win32',
    env: { SystemRoot: 'C:\\Windows' },
    run: mockRun,
  });
  assert.equal(extracted, outDest);
  assert.equal(invoked[0].cmd, 'C:\\Windows\\System32\\tar.exe', 'win32 应优先尝试 System32\\tar.exe');
  assert.equal(invoked[1].cmd, 'powershell', 'tar 抛 ENOENT 后应回退到 powershell Expand-Archive');
});

test('归档解包前安全门：tar 符号链接/硬链接逃逸、zip 路径穿越/链接与 PowerShell 智能单引号防注入回归', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'bne-install-sec-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const outsideDir = join(work, 'outside');
  mkdirSync(outsideDir, { recursive: true });

  // 1. tar.gz 含符号链接逃逸（先建 symlink 指向 staging 外目录，再经该 symlink 写文件）→ 在 tar -xzf 执行前即拦截，零外部落盘
  const symlinkTarBuf = makeTarArchive([
    { name: 'escape', typeflag: '2', linkname: outsideDir },
    { name: 'escape/pwned.txt', typeflag: '0', content: 'pwned-via-symlink\n' },
  ]);
  const symlinkTarGz = join(work, 'symlink-escape.tar.gz');
  writeFileSync(symlinkTarGz, gzipSync(symlinkTarBuf));
  await assert.rejects(
    assertSafeTarGzFile(symlinkTarGz),
    e => e.exitCode === EXIT.CONTRACT && e.code === 'contract.archive-path',
  );
  let tarInvocations = 0;
  const spyRun = () => {
    tarInvocations++;
    throw new Error('不应在预检拒绝后调用外部解压进程');
  };
  await assert.rejects(
    extractArchive(symlinkTarGz, 'gz', join(work, 'dest-symlink-spy'), work, { run: spyRun }),
    e => e.exitCode === EXIT.CONTRACT && e.code === 'contract.archive-path',
  );
  assert.equal(tarInvocations, 0, 'tar.gz 含 symlink 时绝不能调用 tar 解包');
  // 真实 runQuick 路径也必须在解压前拒绝且不向 outsideDir 落盘
  await assert.rejects(
    extractArchive(symlinkTarGz, 'gz', join(work, 'dest-symlink-real'), work),
    e => e.exitCode === EXIT.CONTRACT && e.code === 'contract.archive-path',
  );
  assert.equal(existsSync(join(outsideDir, 'pwned.txt')), false, 'symlink 逃逸文件绝不得落盘到 staging 外');

  // 2. tar.gz 含硬链接 → 在 tar -xzf 执行前即拦截
  const hardlinkTarBuf = makeTarArchive([
    { name: 'bin/hl', typeflag: '1', linkname: 'bin/target' },
  ]);
  const hardlinkTarGz = join(work, 'hardlink-escape.tar.gz');
  writeFileSync(hardlinkTarGz, gzipSync(hardlinkTarBuf));
  await assert.rejects(
    extractArchive(hardlinkTarGz, 'gz', join(work, 'dest-hardlink'), work, { run: spyRun }),
    e => e.exitCode === EXIT.CONTRACT && e.code === 'contract.archive-path',
  );
  assert.equal(tarInvocations, 0, 'tar.gz 含 hardlink 时绝不能调用 tar 解包');

  // 3. tar.zst 含符号链接 → 解压出 tar 后、调用 tar -xf 前即拦截
  if (supportsNodeZstd() && typeof zstdCompressSync === 'function') {
    const symlinkTarZst = join(work, 'symlink-escape.tar.zst');
    writeFileSync(symlinkTarZst, zstdCompressSync(symlinkTarBuf));
    await assert.rejects(
      extractArchive(symlinkTarZst, 'zst', join(work, 'dest-zst-symlink'), work, { run: spyRun }),
      e => e.exitCode === EXIT.CONTRACT && e.code === 'contract.archive-path',
    );
    assert.equal(tarInvocations, 0, 'tar.zst 含 symlink 时绝不能调用 tar 解包');
  }

  // 4. zip 含 ../ 越界条目 → 在 tar / PowerShell Expand-Archive 执行前即拦截
  const traversalZip = join(work, 'traversal.zip');
  writeFileSync(traversalZip, makeZipArchive([
    { name: '../escape.txt', content: 'pwned-via-zip\n' },
  ]));
  await assert.rejects(
    assertSafeZipFile(traversalZip),
    e => e.exitCode === EXIT.CONTRACT && e.code === 'contract.archive-path',
  );
  await assert.rejects(
    extractArchive(traversalZip, 'zip', join(work, 'dest-zip-traversal'), work, { platform: 'win32', run: spyRun }),
    e => e.exitCode === EXIT.CONTRACT && e.code === 'contract.archive-path',
  );
  assert.equal(tarInvocations, 0, 'zip 含 ../ 越界条目时绝不能调用 tar 或 PowerShell');
  assert.equal(existsSync(join(work, 'escape.txt')), false, 'zip 越界文件绝不得落盘');

  // 5. zip 含 Unix 符号链接或 Windows 重解析点 → 解包前即拦截
  const symlinkZip = join(work, 'symlink.zip');
  writeFileSync(symlinkZip, makeZipArchive([
    { name: 'escape', content: outsideDir, versionMadeBy: (3 << 8) | 20, externalAttr: (0o120777 << 16) >>> 0 },
  ]));
  await assert.rejects(
    extractArchive(symlinkZip, 'zip', join(work, 'dest-zip-symlink'), work, { platform: 'win32', run: spyRun }),
    e => e.exitCode === EXIT.CONTRACT && e.code === 'contract.archive-path',
  );
  const reparseZip = join(work, 'reparse.zip');
  writeFileSync(reparseZip, makeZipArchive([
    { name: 'escape', content: '', versionMadeBy: 20, externalAttr: 0x0400 },
  ]));
  await assert.rejects(
    assertSafeZipFile(reparseZip),
    e => e.exitCode === EXIT.CONTRACT && e.code === 'contract.archive-path',
  );
  assert.equal(tarInvocations, 0, 'zip 含链接/重解析点时绝不能调用 tar 或 PowerShell');

  // 6. Windows PowerShell 路径含 ASCII 单引号 ' 及 Unicode 智能单引号 U+2018/U+2019 → 经 -EncodedCommand + 环境变量安全传参，零注入
  const trickyDir = join(work, "o'ne \u2018;calc\u2019 dir");
  mkdirSync(trickyDir, { recursive: true });
  const version = '0.1.0-ps-quote';
  const fakeBinBody = 'ps-quote-bin';
  const fakeLibBody = 'ps-quote-dll';
  const fakeThemeBody = ':root { --q: 1; }\n';
  const trickyZip = join(trickyDir, "r3d's \u2018quoted\u2019.zip");
  writeFileSync(trickyZip, makeZipArchive([
    { name: 'bin/beiming-r3d.exe', content: fakeBinBody },
    { name: 'bin/beiming_r3d_bundle.dll', content: fakeLibBody },
    { name: 'share/beiming_r3d/VERSION', content: `${version}\n` },
    { name: 'share/beiming_r3d/sdk/r3d/src/index.ts', content: 'export const q = true;\n' },
    { name: `share/beiming_r3d/${THEME_ASSET}`, content: fakeThemeBody },
  ]));
  const trickyDest = join(trickyDir, "dest's \u2018;Write-Output PWNED\u2019");

  const directInv = buildPowerShellExpandInvocation(trickyZip, trickyDest, { SystemRoot: 'C:\\Windows' });
  assert.equal(directInv.args.includes('-Command'), false);
  const directDecoded = Buffer.from(directInv.args[directInv.args.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le');
  for (const forbidden of ["'", '\u2018', '\u2019', 'calc', 'PWNED', trickyZip, trickyDest]) {
    assert.equal(directDecoded.includes(forbidden), false, `PowerShell 脚本不得拼入危险字符或路径片段：${forbidden}`);
    assert.equal(directInv.args.some(a => a.includes(forbidden)), false, `PowerShell 参数数组不得含未隔离路径：${forbidden}`);
  }
  assert.equal(directInv.env.PS_ZIP_ARCHIVE_PATH, trickyZip);
  assert.equal(directInv.env.PS_ZIP_DEST_PATH, trickyDest);

  let capturedPs = null;
  const mockQuoteRun = (cmd, args, opts) => {
    if (cmd.toLowerCase().endsWith('tar.exe') || cmd === 'tar') {
      throw Object.assign(new Error('missing tar'), { code: 'env.missing-program', exitCode: EXIT.ENV });
    }
    if (cmd === 'powershell') {
      capturedPs = { args, env: opts?.env };
      const stageDir = opts?.env?.PS_ZIP_DEST_PATH;
      mkdirSync(join(stageDir, 'bin'), { recursive: true });
      mkdirSync(join(stageDir, 'share', 'beiming_r3d', 'sdk', 'r3d', 'src'), { recursive: true });
      mkdirSync(dirname(join(stageDir, 'share', 'beiming_r3d', THEME_ASSET)), { recursive: true });
      writeFileSync(join(stageDir, 'bin', 'beiming-r3d.exe'), fakeBinBody);
      writeFileSync(join(stageDir, 'bin', 'beiming_r3d_bundle.dll'), fakeLibBody);
      writeFileSync(join(stageDir, 'share', 'beiming_r3d', 'VERSION'), `${version}\n`);
      writeFileSync(join(stageDir, 'share', 'beiming_r3d', 'sdk', 'r3d', 'src', 'index.ts'), 'export const q = true;\n');
      writeFileSync(join(stageDir, 'share', 'beiming_r3d', THEME_ASSET), fakeThemeBody);
      return { status: 0, stdout: '', stderr: '' };
    }
    throw new Error(`unexpected cmd ${cmd}`);
  };
  const psExtracted = await extractArchive(trickyZip, 'zip', trickyDest, work, {
    platform: 'win32',
    env: { SystemRoot: 'C:\\Windows' },
    run: mockQuoteRun,
  });
  assert.equal(psExtracted, trickyDest);
  assert.ok(capturedPs, '应走 PowerShell 回退解压');
  assert.equal(capturedPs.args.includes('-Command'), false);
  const decodedPs = Buffer.from(capturedPs.args[capturedPs.args.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le');
  assert.equal(decodedPs.includes("'"), false);
  assert.equal(decodedPs.includes('\u2018'), false);
  assert.equal(decodedPs.includes('\u2019'), false);
  assert.equal(capturedPs.env.PS_ZIP_ARCHIVE_PATH, trickyZip);
  assert.ok(capturedPs.env.PS_ZIP_DEST_PATH.includes("o'ne \u2018;calc\u2019 dir"), '含单引号与智能单引号的解压路径应原样经环境变量传递');
});

test('Tar 解析安全门负向回归（R2 P1-1/P1-2）：目录头夹带、PAX GNU.sparse、oldgnu/ustar prefix 绕过与 staging 非常规文件拒收', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'bne-tar-r2-sec-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const outsideDir = join(work, 'outside');
  mkdirSync(outsideDir, { recursive: true });

  let tarInvocations = 0;
  const spyRun = () => {
    tarInvocations++;
    throw new Error('预检拒收后绝不得调用外部 tar 解包');
  };

  const assertTarGzRejectedEndToEnd = async (label, rawTarBuf) => {
    const gzPath = join(work, `${label}.tar.gz`);
    writeFileSync(gzPath, gzipSync(rawTarBuf));
    await assert.rejects(
      assertSafeTarGzFile(gzPath),
      e => e.exitCode === EXIT.CONTRACT && e.code === 'contract.archive-path',
      `${label}：assertSafeTarGzFile 必须以 contract.archive-path 拒收`,
    );
    const beforeCalls = tarInvocations;
    await assert.rejects(
      extractArchive(gzPath, 'gz', join(work, `dest-spy-${label}`), work, { run: spyRun }),
      e => e.exitCode === EXIT.CONTRACT && e.code === 'contract.archive-path',
      `${label}：extractArchive(spy) 必须在解包前拒收`,
    );
    assert.equal(tarInvocations, beforeCalls, `${label}：被拒收后不得调用外部 tar`);
    // 真实路径同样必须在解包前拒收，零绕过
    await assert.rejects(
      extractArchive(gzPath, 'gz', join(work, `dest-real-${label}`), work),
      e => e.exitCode === EXIT.CONTRACT && e.code === 'contract.archive-path',
      `${label}：真实解压路径必须以 contract.archive-path 拒收`,
    );
    if (supportsNodeZstd() && typeof zstdCompressSync === 'function') {
      const zstPath = join(work, `${label}.tar.zst`);
      writeFileSync(zstPath, zstdCompressSync(rawTarBuf));
      await assert.rejects(
        extractArchive(zstPath, 'zst', join(work, `dest-zst-${label}`), work, { run: spyRun }),
        e => e.exitCode === EXIT.CONTRACT && e.code === 'contract.archive-path',
        `${label}：tar.zst 路径必须在解包前拒收`,
      );
      assert.equal(tarInvocations, beforeCalls, `${label}：tar.zst 拒收后不得调用外部 tar`);
    }
  };

  // ① typeflag='5' + ustar 非零 size=1024 夹带逃逸 symlink / FIFO / ../pwned.txt → 解包前拒收且 staging 外零落盘
  const smuggledTraversal = Buffer.concat([
    makeRawTarHeader({ name: '../pwned.txt', typeByte: '0', size: 6 }),
    padTarData('pwned\n'),
  ]);
  assert.equal(smuggledTraversal.length, 1024);
  const dirSmuggleTraversal = Buffer.concat([
    makeRawTarHeader({ name: 'dir/', typeByte: '5', size: 1024 }),
    smuggledTraversal,
    Buffer.alloc(1024, 0),
  ]);
  await assertTarGzRejectedEndToEnd('p1-1-dir-ustar-traversal', dirSmuggleTraversal);
  assert.equal(existsSync(join(work, 'pwned.txt')), false, '夹带的 ../pwned.txt 不得在 staging 外落盘');

  const smuggledSymlinkAndFifo = Buffer.concat([
    makeRawTarHeader({ name: 'escape', typeByte: '2', size: 0, linkname: outsideDir }),
    makeRawTarHeader({ name: 'evil-fifo', typeByte: '6', size: 0 }),
  ]);
  assert.equal(smuggledSymlinkAndFifo.length, 1024);
  const dirSmuggleSymlinkFifo = Buffer.concat([
    makeRawTarHeader({ name: 'dir/', typeByte: '5', size: 1024 }),
    smuggledSymlinkAndFifo,
    makeRawTarHeader({ name: 'escape/pwned.txt', typeByte: '0', size: 6 }),
    padTarData('pwned\n'),
    Buffer.alloc(1024, 0),
  ]);
  await assertTarGzRejectedEndToEnd('p1-1-dir-ustar-symlink-fifo', dirSmuggleSymlinkFifo);
  assert.equal(existsSync(join(outsideDir, 'pwned.txt')), false, '夹带的 symlink 逃逸文件不得落盘到 staging 外');

  // ② typeflag='5' + PAX 'x'/'g' size=1024 及旧 V7 typeByte=0 尾斜杠目录非零 size → 全部拒收
  const dirPaxXSize = Buffer.concat([
    makePaxHeaderEntry('x', [['size', '1024']]),
    makeRawTarHeader({ name: 'dir/', typeByte: '5', size: 0 }),
    smuggledTraversal,
    Buffer.alloc(1024, 0),
  ]);
  await assertTarGzRejectedEndToEnd('p1-1-dir-pax-x-size', dirPaxXSize);

  const dirPaxGSize = Buffer.concat([
    makePaxHeaderEntry('g', [['size', '1024']]),
    makeRawTarHeader({ name: 'dir/', typeByte: '5', size: 0 }),
    smuggledTraversal,
    Buffer.alloc(1024, 0),
  ]);
  await assertTarGzRejectedEndToEnd('p1-1-dir-pax-g-size', dirPaxGSize);

  const v7DirNonZero = Buffer.concat([
    makeRawTarHeader({ name: 'v7dir/', typeByte: 0, size: 1024, magic: '', version: '' }),
    smuggledTraversal,
    Buffer.alloc(1024, 0),
  ]);
  await assertTarGzRejectedEndToEnd('p1-1-v7-dir-nonzero-size', v7DirNonZero);

  const v7DirPaxSize = Buffer.concat([
    makePaxHeaderEntry('x', [['path', 'v7paxdir/'], ['size', '1024']]),
    makeRawTarHeader({ name: 'v7paxdir', typeByte: 0, size: 0, magic: '', version: '' }),
    smuggledTraversal,
    Buffer.alloc(1024, 0),
  ]);
  await assertTarGzRejectedEndToEnd('p1-1-v7-dir-pax-size', v7DirPaxSize);
  assert.equal(existsSync(join(work, 'pwned.txt')), false, 'PAX/V7 目录夹带不得产生外部文件');

  // ③ PAX 'x'/'g' 含 GNU.sparse.name=../evil.txt 与 Windows 盘符路径（及任意 GNU.sparse.*）→ 全部拒收
  const winDriveEvil = ['C:', 'evil.txt'].join('/');
  const safeFileEntry = Buffer.concat([
    makeRawTarHeader({ name: 'safe.txt', typeByte: '0', size: 5 }),
    padTarData('hello'),
  ]);
  for (const [tag, paxType, key, val] of [
    ['pax-x-sparse-traversal', 'x', 'GNU.sparse.name', '../evil.txt'],
    ['pax-g-sparse-traversal', 'g', 'GNU.sparse.name', '../evil.txt'],
    ['pax-x-sparse-win-drive', 'x', 'GNU.sparse.name', winDriveEvil],
    ['pax-g-sparse-win-drive', 'g', 'GNU.sparse.name', winDriveEvil],
    ['pax-x-sparse-major', 'x', 'GNU.sparse.major', '1'],
  ]) {
    const sparseTar = Buffer.concat([
      makePaxHeaderEntry(paxType, [[key, val]]),
      safeFileEntry,
      Buffer.alloc(1024, 0),
    ]);
    await assertTarGzRejectedEndToEnd(`p1-2-${tag}`, sparseTar);
  }
  assert.equal(existsSync(join(work, 'evil.txt')), false, 'PAX GNU.sparse 注入不得在 staging 外落盘');

  // ④ oldgnu 'ustar  \0' + rawName=Windows 盘符路径 / '/tmp/evil.txt' + bytes 345..500 'safe\0' → 拒收
  for (const [tag, badName] of [
    ['oldgnu-win-drive', winDriveEvil],
    ['oldgnu-abs-path', '/tmp/evil.txt'],
  ]) {
    const hdr = makeRawTarHeader({
      name: badName,
      typeByte: '0',
      size: 5,
      magic: 'ustar  \0',
      version: '',
      prefix: 'safe',
    });
    assert.equal(hdr[262], 0x20, 'oldgnu magic 第 6 字节应为 0x20 空格');
    assert.equal(hdr.subarray(345, 350).toString('ascii'), 'safe\0', 'bytes 345..500 应填入伪装 safe\\0');
    const oldgnuTar = Buffer.concat([hdr, padTarData('evil\n'), Buffer.alloc(1024, 0)]);
    await assertTarGzRejectedEndToEnd(`p1-2-${tag}`, oldgnuTar);
  }

  // ⑤ 合法 POSIX 'ustar\0' 配 prefix='safe' + rawName=Windows 盘符路径（与 '/tmp/evil.txt'）→ 亦必须拒收
  for (const [tag, badRawName] of [
    ['ustar-prefix-win-drive', winDriveEvil],
    ['ustar-prefix-abs-path', '/tmp/evil.txt'],
  ]) {
    const hdr = makeRawTarHeader({
      name: badRawName,
      typeByte: '0',
      size: 5,
      magic: 'ustar\0',
      version: '00',
      prefix: 'safe',
    });
    assert.equal(hdr[262], 0x00, 'POSIX ustar magic 第 6 字节应为 0x00');
    const ustarSmuggle = Buffer.concat([hdr, padTarData('evil\n'), Buffer.alloc(1024, 0)]);
    await assertTarGzRejectedEndToEnd(`p1-2-${tag}`, ustarSmuggle);
  }

  // 正向对照：合法 POSIX 'ustar\0' 配安全 prefix + 安全 rawName + 零大小目录条目必须通过预检
  const validUstarTar = Buffer.concat([
    makeRawTarHeader({ name: 'share/', typeByte: '5', size: 0, magic: 'ustar\0', version: '00' }),
    makeRawTarHeader({ name: 'VERSION', typeByte: '0', size: 6, magic: 'ustar\0', version: '00', prefix: 'share/beiming_r3d' }),
    padTarData('0.1.0\n'),
    Buffer.alloc(1024, 0),
  ]);
  const validUstarGz = join(work, 'valid-ustar-prefix.tar.gz');
  writeFileSync(validUstarGz, gzipSync(validUstarTar));
  await assert.doesNotReject(assertSafeTarGzFile(validUstarGz));

  // ⑥ assertStagingNoEscape 收紧验证：仅允许普通文件与目录，显式拒绝任意 symlink（含指向目录内）及 FIFO / socket
  const cleanStage = join(work, 'stage-clean');
  mkdirSync(join(cleanStage, 'bin'), { recursive: true });
  writeFileSync(join(cleanStage, 'bin', 'ok.txt'), 'ok\n');
  await assert.doesNotReject(assertStagingNoEscape(cleanStage));

  if (process.platform !== 'win32') {
    const inRootSymStage = join(work, 'stage-inroot-symlink');
    mkdirSync(join(inRootSymStage, 'bin'), { recursive: true });
    writeFileSync(join(inRootSymStage, 'bin', 'target.txt'), 'ok\n');
    symlinkSync(join(inRootSymStage, 'bin', 'target.txt'), join(inRootSymStage, 'bin', 'link.txt'));
    await assert.rejects(
      assertStagingNoEscape(inRootSymStage),
      e => e.exitCode === EXIT.CONTRACT && e.code === 'contract.archive-path',
      'assertStagingNoEscape 必须拒绝 staging 内的符号链接',
    );

    const fifoStage = join(work, 'stage-fifo');
    mkdirSync(fifoStage, { recursive: true });
    const mkfifoRes = spawnSync('mkfifo', [join(fifoStage, 'pipe')], { encoding: 'utf8', timeout: 10000 });
    assert.equal(mkfifoRes.status, 0, `mkfifo 失败：${mkfifoRes.stderr}`);
    await assert.rejects(
      assertStagingNoEscape(fifoStage),
      e => e.exitCode === EXIT.CONTRACT && e.code === 'contract.archive-path',
      'assertStagingNoEscape 必须拒绝 FIFO 命名管道',
    );

    const sockStage = join(work, 'stage-sock');
    mkdirSync(sockStage, { recursive: true });
    const sockPath = join(sockStage, 'ipc.sock');
    const sockServer = net.createServer();
    await new Promise((resolve, reject) => {
      sockServer.once('error', reject);
      sockServer.listen(sockPath, resolve);
    });
    try {
      await assert.rejects(
        assertStagingNoEscape(sockStage),
        e => e.exitCode === EXIT.CONTRACT && e.code === 'contract.archive-path',
        'assertStagingNoEscape 必须拒绝 Unix domain socket',
      );
    } finally {
      await new Promise(resolve => sockServer.close(resolve));
    }

    const hardlinkStage = join(work, 'stage-hardlink');
    mkdirSync(join(hardlinkStage, 'bin'), { recursive: true });
    writeFileSync(join(hardlinkStage, 'bin', 'orig.txt'), 'ok\n');
    linkSync(join(hardlinkStage, 'bin', 'orig.txt'), join(hardlinkStage, 'bin', 'hard.txt'));
    await assert.rejects(
      assertStagingNoEscape(hardlinkStage),
      e => e.exitCode === EXIT.CONTRACT && e.code === 'contract.archive-path',
      'assertStagingNoEscape 必须拒绝硬链接（nlink > 1）',
    );
  }
});

test('单解析器纯 Node Tar 解包（R4 根治）：零外部 tar 调用、POSIX 可执行位保留与 R3 P1 全部负向向量回归', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'bne-pure-node-tar-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const syn = buildSyntheticRelease(join(work, 'base'));
  const outsideDir = join(work, 'outside');
  mkdirSync(outsideDir, { recursive: true });

  let externalCmdCalls = 0;
  const forbidExternalRun = (cmd, args) => {
    externalCmdCalls++;
    throw new Error(`纯 Node tar 解包路径禁止调用外部命令：${cmd} ${JSON.stringify(args)}`);
  };

  // A. 端到端解包 .tar.gz（以及 Node 支持时的 .tar.zst）全程零外部 tar 调用，且保留 POSIX 可执行位
  const gzDest = join(work, 'dest-pure-gz');
  const gzRoot = await extractArchive(syn.gzPath, 'gz', gzDest, work, { run: forbidExternalRun });
  assert.equal(gzRoot, gzDest);
  assert.equal(externalCmdCalls, 0, '.tar.gz 解包全程必须零外部 tar 调用');
  const gzExe = join(gzDest, 'bin', binaryFileName('beiming-r3d'));
  if (process.platform !== 'win32') {
    assert.equal(lstatSync(gzExe).mode & 0o777, 0o755, 'beiming-r3d 二进制必须具备 0755 可执行权限');
  }
  if (syn.zstPath) {
    const zstDest = join(work, 'dest-pure-zst');
    const zstRoot = await extractArchive(syn.zstPath, 'zst', zstDest, work, { run: forbidExternalRun });
    assert.equal(zstRoot, zstDest);
    assert.equal(externalCmdCalls, 0, '.tar.zst 解包全程必须零外部 tar 调用');
    const zstExe = join(zstDest, 'bin', binaryFileName('beiming-r3d'));
    if (process.platform !== 'win32') {
      assert.equal(lstatSync(zstExe).mode & 0o777, 0o755, '.tar.zst 解出的 beiming-r3d 必须具备 0755 可执行权限');
    }
  }

  // 直接调用 extractTarGzFile 验证按 tar header mode 精确保留可执行位并剥离 setuid/world-writable
  const permTar = Buffer.concat([
    makeRawTarHeader({ name: 'bin/', typeByte: '5', size: 0, mode: 0o755 }),
    makeRawTarHeader({ name: 'bin/beiming-r3d', typeByte: '0', size: 12, mode: 0o4755 }),
    padTarData('#!/bin/sh\n:\n'),
    makeRawTarHeader({ name: 'share/', typeByte: '5', size: 0, mode: 0o755 }),
    makeRawTarHeader({ name: 'share/VERSION', typeByte: '0', size: 6, mode: 0o666 }),
    padTarData('0.1.0\n'),
    Buffer.alloc(1024, 0),
  ]);
  const permGz = join(work, 'perm-check.tar.gz');
  writeFileSync(permGz, gzipSync(permTar));
  const permStage = join(work, 'stage-perm');
  await extractTarGzFile(permGz, permStage);
  assert.equal(readFileSync(join(permStage, 'bin', 'beiming-r3d'), 'utf8'), '#!/bin/sh\n:\n');
  assert.equal(readFileSync(join(permStage, 'share', 'VERSION'), 'utf8'), '0.1.0\n');
  if (process.platform !== 'win32') {
    assert.equal(lstatSync(join(permStage, 'bin', 'beiming-r3d')).mode & 0o7777, 0o755, '可执行文件应保留 0755 且剥离 setuid 位');
    assert.equal(lstatSync(join(permStage, 'share', 'VERSION')).mode & 0o7777, 0o644, '非可执行文件应为 0644 且剥离 world-writable 位');
  }

  const assertRejectedTarGz = async (label, rawTarBuf, expectedCode) => {
    const gzPath = join(work, `${label}.tar.gz`);
    writeFileSync(gzPath, gzipSync(rawTarBuf));
    const checkErr = e => e.exitCode === EXIT.CONTRACT && (expectedCode ? e.code === expectedCode : true);
    await assert.rejects(assertSafeTarGzFile(gzPath), checkErr, `${label}：assertSafeTarGzFile 必须拒收`);
    await assert.rejects(
      extractTarGzFile(gzPath, join(work, `stage-${label}`)),
      checkErr,
      `${label}：extractTarGzFile 必须拒收`,
    );
    await assert.rejects(
      extractArchive(gzPath, 'gz', join(work, `dest-${label}`), work, { run: forbidExternalRun }),
      checkErr,
      `${label}：extractArchive 必须拒收`,
    );
    assert.equal(externalCmdCalls, 0, `${label}：绝不得调用外部 tar`);
  };

  // ① 连续两条 PAX 'x'（首条 size=1536 次条 path=safe.txt）夹带恶意头 → 拒收
  const smuggledSymlink = Buffer.concat([
    makeRawTarHeader({ name: 'escape', typeByte: '2', size: 0, linkname: outsideDir }),
    makeRawTarHeader({ name: 'escape/pwned.txt', typeByte: '0', size: 6 }),
    padTarData('pwned\n'),
  ]);
  assert.equal(smuggledSymlink.length, 1536);
  const doublePaxX = Buffer.concat([
    makePaxHeaderEntry('x', [['size', '1536']], 'PaxHeader/first'),
    makePaxHeaderEntry('x', [['path', 'safe.txt']], 'PaxHeader/second'),
    makeRawTarHeader({ name: 'placeholder.txt', typeByte: '0', size: 0 }),
    smuggledSymlink,
    Buffer.alloc(1024, 0),
  ]);
  await assertRejectedTarGz('r3-double-pax-x', doublePaxX, 'contract.archive-path');
  assert.equal(existsSync(join(outsideDir, 'pwned.txt')), false, '双 PAX x 夹带 symlink 不得落盘');

  // 混用 PAX 'x' 与 GNU 'L' → 拒收
  const longNamePayload = Buffer.from('share/long.txt\0', 'utf8');
  const mixPaxAndGnuL = Buffer.concat([
    makePaxHeaderEntry('x', [['path', 'share/from-pax.txt']]),
    makeRawTarHeader({ name: '././@LongLink', typeByte: 'L', size: longNamePayload.length }),
    padTarData(longNamePayload),
    makeRawTarHeader({ name: 'fallback.txt', typeByte: '0', size: 3 }),
    padTarData('ok\n'),
    Buffer.alloc(1024, 0),
  ]);
  await assertRejectedTarGz('r3-mix-pax-x-gnu-l', mixPaxAndGnuL, 'contract.archive-path');

  // ② PAX 'g' 带 size=1024 / path → 拒收；仅带无关 comment 的 PAX 'g' 正向放行
  const paxGSize = Buffer.concat([
    makePaxHeaderEntry('g', [['size', '1024']], 'PaxHeader/global'),
    makeRawTarHeader({ name: 'safe.txt', typeByte: '0', size: 0 }),
    Buffer.alloc(1024, 0),
    Buffer.alloc(1024, 0),
  ]);
  await assertRejectedTarGz('r3-pax-g-size', paxGSize, 'contract.archive-path');

  const paxGPath = Buffer.concat([
    makePaxHeaderEntry('g', [['path', '../evil.txt']], 'PaxHeader/global-path'),
    makeRawTarHeader({ name: 'safe.txt', typeByte: '0', size: 3 }),
    padTarData('ok\n'),
    Buffer.alloc(1024, 0),
  ]);
  await assertRejectedTarGz('r3-pax-g-path', paxGPath, 'contract.archive-path');

  const benignPaxG = Buffer.concat([
    makePaxHeaderEntry('g', [['comment', '0123456789abcdef']], 'pax_global_header'),
    makeRawTarHeader({ name: 'ok.txt', typeByte: '0', size: 3 }),
    padTarData('ok\n'),
    Buffer.alloc(1024, 0),
  ]);
  const benignPaxGGz = join(work, 'benign-pax-g.tar.gz');
  writeFileSync(benignPaxGGz, gzipSync(benignPaxG));
  const benignPaxGStage = join(work, 'stage-benign-pax-g');
  await assert.doesNotReject(extractTarGzFile(benignPaxGGz, benignPaxGStage));
  assert.equal(readFileSync(join(benignPaxGStage, 'ok.txt'), 'utf8'), 'ok\n');

  // ③ size 字段含 UTF-8 NBSP 0xC2 0xA0（0002000\xc2\xa0\0）及全空格 size → 拒收
  const nbspSizeBytes = Buffer.concat([Buffer.from('0002000', 'ascii'), Buffer.from([0xc2, 0xa0, 0x00])]);
  const nbspTar = Buffer.concat([
    makeRawTarHeader({ name: 'nbsp.txt', typeByte: '0', rawSize: nbspSizeBytes }),
    Buffer.alloc(1024, 0x41),
    Buffer.alloc(1024, 0),
  ]);
  await assertRejectedTarGz('r3-octal-nbsp', nbspTar, 'contract.archive-extract');

  const spaceOnlySize = Buffer.alloc(12, 0x20);
  const spaceSizeTar = Buffer.concat([
    makeRawTarHeader({ name: 'spaces.txt', typeByte: '0', rawSize: spaceOnlySize }),
    Buffer.alloc(1024, 0),
  ]);
  await assertRejectedTarGz('r3-octal-all-spaces', spaceSizeTar, 'contract.archive-extract');

  // ④ typeFlag='5' + headerSize=1024 + PAX size=0 → 拒收
  const dirHeaderNonZeroPaxZero = Buffer.concat([
    makePaxHeaderEntry('x', [['size', '0']]),
    makeRawTarHeader({ name: 'dir/', typeByte: '5', size: 1024 }),
    makeRawTarHeader({ name: '../pwned.txt', typeByte: '0', size: 6 }),
    padTarData('pwned\n'),
    Buffer.alloc(1024, 0),
  ]);
  await assertRejectedTarGz('r3-dir-header-1024-pax-0', dirHeaderNonZeroPaxZero, 'contract.archive-path');
  assert.equal(existsSync(join(work, 'pwned.txt')), false);

  // ⑤ 合法 oldgnu 'ustar  \0' 正向对照通过，恶意 oldgnu + PAX GNU.sparse.name 被拒
  const validOldGnuTar = Buffer.concat([
    makeRawTarHeader({ name: 'bin/', typeByte: '5', size: 0, magic: 'ustar  \0', version: '' }),
    makeRawTarHeader({ name: 'bin/hello.txt', typeByte: '0', size: 6, magic: 'ustar  \0', version: '', mode: 0o644 }),
    padTarData('hello\n'),
    Buffer.alloc(1024, 0),
  ]);
  const validOldGnuGz = join(work, 'valid-oldgnu.tar.gz');
  writeFileSync(validOldGnuGz, gzipSync(validOldGnuTar));
  await assert.doesNotReject(assertSafeTarGzFile(validOldGnuGz));
  const oldGnuStage = join(work, 'stage-valid-oldgnu');
  await assert.doesNotReject(extractTarGzFile(validOldGnuGz, oldGnuStage));
  assert.equal(readFileSync(join(oldGnuStage, 'bin', 'hello.txt'), 'utf8'), 'hello\n');

  const evilOldGnuSparse = Buffer.concat([
    makePaxHeaderEntry('x', [['GNU.sparse.name', '../evil-oldgnu.txt']]),
    makeRawTarHeader({ name: 'safe.txt', typeByte: '0', size: 5, magic: 'ustar  \0', version: '' }),
    padTarData('evil\n'),
    Buffer.alloc(1024, 0),
  ]);
  await assertRejectedTarGz('r3-oldgnu-pax-sparse', evilOldGnuSparse, 'contract.archive-path');

  // ⑥ 重复文件条目覆写（含 ./ 别名）被拒
  const duplicateFileTar = Buffer.concat([
    makeRawTarHeader({ name: 'bin/dup.txt', typeByte: '0', size: 4 }),
    padTarData('one\n'),
    makeRawTarHeader({ name: 'bin/dup.txt', typeByte: '0', size: 4 }),
    padTarData('two\n'),
    Buffer.alloc(1024, 0),
  ]);
  await assertRejectedTarGz('r4-duplicate-file', duplicateFileTar, 'contract.archive-path');

  const duplicateAliasTar = Buffer.concat([
    makeRawTarHeader({ name: 'bin/dup.txt', typeByte: '0', size: 4 }),
    padTarData('one\n'),
    makeRawTarHeader({ name: './bin/dup.txt', typeByte: '0', size: 4 }),
    padTarData('two\n'),
    Buffer.alloc(1024, 0),
  ]);
  await assertRejectedTarGz('r4-duplicate-alias-file', duplicateAliasTar, 'contract.archive-path');

  // ⑦ 多段拼接 gzip 流被严格拒绝（绝不解析第二段）
  const concatGzPath = join(work, 'concat-multi-member.tar.gz');
  const part1 = gzipSync(Buffer.concat([
    makeRawTarHeader({ name: 'ok.txt', typeByte: '0', size: 3 }),
    padTarData('ok\n'),
    Buffer.alloc(1024, 0),
  ]));
  const part2 = gzipSync(Buffer.concat([
    makeRawTarHeader({ name: 'second.txt', typeByte: '0', size: 4 }),
    padTarData('bad\n'),
    Buffer.alloc(1024, 0),
  ]));
  writeFileSync(concatGzPath, Buffer.concat([part1, part2]));
  await assert.rejects(
    assertSafeTarGzFile(concatGzPath),
    e => e.exitCode === EXIT.CONTRACT && e.code === 'contract.archive-extract',
    '多段拼接 gzip 流必须被 assertSafeTarGzFile 拒绝',
  );
  await assert.rejects(
    extractTarGzFile(concatGzPath, join(work, 'stage-concat-gz')),
    e => e.exitCode === EXIT.CONTRACT && e.code === 'contract.archive-extract',
    '多段拼接 gzip 流必须被 extractTarGzFile 拒绝',
  );

  // ⑧ 反斜杠、控制字符与防炸弹上限（条目数 / 总字节数）与已有 symlink 祖先拦截
  const backslashTar = Buffer.concat([
    makeRawTarHeader({ name: 'bin\\evil.txt', typeByte: '0', size: 3 }),
    padTarData('no\n'),
    Buffer.alloc(1024, 0),
  ]);
  await assertRejectedTarGz('r4-backslash-path', backslashTar, 'contract.archive-path');

  const ctrlCharTar = Buffer.concat([
    makeRawTarHeader({ name: 'bin/bad\x1bname.txt', typeByte: '0', size: 3 }),
    padTarData('no\n'),
    Buffer.alloc(1024, 0),
  ]);
  await assertRejectedTarGz('r4-ctrl-char-path', ctrlCharTar, 'contract.archive-path');

  await assert.rejects(
    extractTarGzFile(permGz, join(work, 'stage-limit-entries'), 'perm-check.tar.gz', { maxEntries: 2 }),
    e => e.exitCode === EXIT.CONTRACT && e.code === 'contract.archive-extract',
    '超出 maxEntries 上限必须拒收',
  );
  await assert.rejects(
    extractTarGzFile(permGz, join(work, 'stage-limit-bytes'), 'perm-check.tar.gz', { maxTotalBytes: 8 }),
    e => e.exitCode === EXIT.CONTRACT && e.code === 'contract.archive-extract',
    '超出 maxTotalBytes 上限必须拒收',
  );

  if (process.platform !== 'win32') {
    const preSymStage = join(work, 'stage-pre-symlink');
    mkdirSync(preSymStage, { recursive: true });
    symlinkSync(outsideDir, join(preSymStage, 'bin'));
    await assert.rejects(
      extractTarGzFile(permGz, preSymStage),
      e => e.exitCode === EXIT.CONTRACT && e.code === 'contract.archive-path',
      '目标目录已有 symlink 祖先时必须拒收且不得穿透写入',
    );
    assert.equal(existsSync(join(outsideDir, 'beiming-r3d')), false, '绝不得透过预置 symlink 祖先向外部写文件');
  }
});

test('损坏 gzip/zstd 流错误监听竞态回归：嵌套 stagingDir 解压稳定抛 EXIT.CONTRACT 且 postinstall 安全跳过零残留', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'bne-corrupt-stream-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  const uncaught = [];
  const onUncaught = (err) => uncaught.push(err);
  process.on('uncaughtException', onUncaught);
  t.after(() => process.off('uncaughtException', onUncaught));

  // 合法 RFC 1952 gzip 头（10 字节）+ 非法 deflate 块（0xff 触发 Z_DATA_ERROR: invalid block type）+ 8 字节尾
  const badGzPath = join(work, 'corrupt.tar.gz');
  const badGzBuf = Buffer.concat([
    Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03]),
    Buffer.alloc(8, 0xff),
    Buffer.alloc(8, 0x00),
  ]);
  writeFileSync(badGzPath, badGzBuf);

  const relPlat = releasePlatformKey();
  const makeCorruptManifest = (format, filePath) => ({
    schemaVersion: 1,
    binaryName: 'beiming-r3d',
    version: '0.1.0-corrupt-test',
    releaseTag: 'r3d-v0.1.0-corrupt-test',
    sourceTree: 'c'.repeat(40),
    releaseBase: 'http://127.0.0.1:1/unused',
    platforms: {
      [relPlat]: {
        platformDir: platformKey(),
        binaryName: binaryFileName('beiming-r3d'),
        bundleLibName: bundleLibName(),
        status: 'ready',
        binarySha256: '0'.repeat(64),
        bundleSha256: '0'.repeat(64),
        sdkSha256: '0'.repeat(64),
        themeSha256: '0'.repeat(64),
        archives: {
          [format]: { file: `corrupt.${format === 'zst' ? 'tar.zst' : 'tar.gz'}`, sha256: sha(readFileSync(filePath)) },
        },
      },
    },
  });

  const forbidExternalRun = () => {
    throw new Error('损坏 gzip/zstd 流回归路径不得调用外部 tar 命令');
  };

  // ① 直接解压损坏 gzip 到全新嵌套 stagingDir，连续 5 轮均稳定抛 EXIT.CONTRACT
  for (let i = 0; i < 5; i++) {
    const nestedStage = join(work, `gz-stage-${i}`, 'a', 'b', 'c');
    await assert.rejects(
      extractTarGzFile(badGzPath, nestedStage),
      e => e.exitCode === EXIT.CONTRACT && e.code === 'contract.archive-extract',
      `损坏 gzip 第 ${i + 1} 轮应稳定抛出 EXIT.CONTRACT`,
    );
  }

  // 隔离 CI / BEIMING_SKIP_R3D_INSTALL 等宿主环境变量，确保在 GitHub Actions 下也能走入真实解包失败路径
  const cleanEnv = cacheEnvFor(join(work, 'cache'));

  // ② 经公开入口 installRuntime({ postinstall: true }) 对损坏 gzip 连跑 5 轮，均安全跳过且无临时目录残留
  const gzManifest = makeCorruptManifest('gz', badGzPath);
  for (let i = 0; i < 5; i++) {
    const dest = join(work, `gz-post-${i}`, 'r3d');
    const res = await installRuntime({
      manifest: gzManifest,
      from: badGzPath,
      dest,
      format: 'gz',
      postinstall: true,
      env: cleanEnv,
      run: forbidExternalRun,
    });
    assert.equal(res.status, 'skipped', `gzip postinstall 第 ${i + 1} 轮应安全跳过`);
    assert.equal(res.reason, 'rights-hold');
    assert.equal(res.installed, false);
    assert.equal(res.postinstall, true);
    assert.equal(existsSync(dest), false);
    assert.equal(existsSync(dirname(dest)), false, `gzip postinstall 第 ${i + 1} 轮不得创建目标父目录`);
  }

  // Node 支持内置 zstd 时同步必测损坏 zstd（非法帧头触发 ZSTD_error_prefix_unknown）
  if (supportsNodeZstd()) {
    const badZstPath = join(work, 'corrupt.tar.zst');
    writeFileSync(badZstPath, Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00, 0x00, 0x00, 0x00]));

    for (let i = 0; i < 5; i++) {
      const nestedStage = join(work, `zst-stage-${i}`, 'a', 'b', 'c');
      await assert.rejects(
        extractTarZstFile(badZstPath, nestedStage),
        e => e.exitCode === EXIT.CONTRACT && e.code === 'contract.archive-extract',
        `损坏 zstd 第 ${i + 1} 轮应稳定抛出 EXIT.CONTRACT`,
      );
    }

    const zstManifest = makeCorruptManifest('zst', badZstPath);
    for (let i = 0; i < 5; i++) {
      const dest = join(work, `zst-post-${i}`, 'r3d');
      const res = await installRuntime({
        manifest: zstManifest,
        from: badZstPath,
        dest,
        format: 'zst',
        postinstall: true,
        env: cleanEnv,
        run: forbidExternalRun,
      });
      assert.equal(res.status, 'skipped', `zstd postinstall 第 ${i + 1} 轮应安全跳过`);
      assert.equal(res.reason, 'rights-hold');
      assert.equal(res.installed, false);
      assert.equal(res.postinstall, true);
      assert.equal(existsSync(dest), false);
      assert.equal(existsSync(dirname(dest)), false, `zstd postinstall 第 ${i + 1} 轮不得创建目标父目录`);
    }
  }

  assert.deepEqual(uncaught, [], `不应触发任何 Unhandled 'error' event：${uncaught.map(e => e?.message || e).join('; ')}`);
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
  const installed = await stageSyntheticRelease(syn, env);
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

test('检出里的发版清单是 pending-ci：必须锚定缓存目录之外的外部发版清单，绝不信任可写 .beiming-runtime.json（resolveRuntime 与 core/backends/r3d）', async (t) => {
  // 发版只把校验值写进 npm 包和发布附件，不回写仓库，所以检出里的清单永远是 pending-ci
  const work = mkdtempSync(join(tmpdir(), 'bne-pending-checkout-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const syn = buildSyntheticRelease(work);

  const pendingManifest = JSON.parse(readFileSync(syn.manifestPath, 'utf8'));
  for (const entry of Object.values(pendingManifest.platforms)) {
    entry.status = 'pending-ci';
    for (const k of ['binarySha256', 'bundleSha256', 'sdkSha256', 'themeSha256']) entry[k] = null;
    for (const a of Object.values(entry.archives ?? {})) a.sha256 = null;
  }
  const writeCheckout = (dir, { version = syn.manifest.version, sourceTree = syn.manifest.sourceTree, manifest = pendingManifest } = {}) => {
    mkdirSync(join(dir, 'engine', 'native'), { recursive: true });
    writeFileSync(join(dir, 'engine', 'native', 'runtime.lock.json'), JSON.stringify({
      schemaVersion: 2,
      sourceDir: 'packages/r3d',
      binaryName: 'beiming-r3d',
      version,
      sourceTree,
    }, null, 2) + '\n');
    writeFileSync(join(dir, 'engine', 'native', 'runtime-release.json'), JSON.stringify(manifest, null, 2) + '\n');
  };
  const fakeCheckout = join(work, 'checkout');
  writeCheckout(fakeCheckout);

  const writeExternalPkg = (pkgRoot, manifestObj, pkgName = 'beiming-engine-server') => {
    mkdirSync(join(pkgRoot, 'engine', 'native'), { recursive: true });
    mkdirSync(join(pkgRoot, 'tools'), { recursive: true });
    writeFileSync(join(pkgRoot, 'package.json'), JSON.stringify({ name: pkgName, version: '2.1.1' }, null, 2) + '\n');
    writeFileSync(join(pkgRoot, 'tools', 'cli.mjs'), '// stub\n');
    writeFileSync(join(pkgRoot, 'engine', 'native', 'runtime-release.json'), JSON.stringify(manifestObj, null, 2) + '\n');
  };

  const cacheDir = join(work, 'cache');
  const bareEnv = cacheEnvFor(cacheDir, { PATH: '' });
  const installed = await stageSyntheticRelease(syn, bareEnv);
  assert.equal(installed.status, 'installed');
  const installRoot = dirname(dirname(installed.exe));
  const markPath = join(installRoot, '.beiming-runtime.json');
  const origMarkText = readFileSync(markPath, 'utf8');
  const origBin = readFileSync(installed.exe);

  // 负向 1（Fail-Closed）：无任何外部已安装 beiming-engine-server 发版清单 → 两处双双拒绝
  await assert.rejects(resolveRuntime({ env: bareEnv, root: fakeCheckout }), e => e.exitCode === EXIT.ENV && e.code === 'env.bad-runtime' && !/install r3d/.test(e.hint));
  assert.throws(
    () => verifyR3dD21Lock({ env: bareEnv, repoRoot: fakeCheckout, lockPath: 'engine/native/runtime.lock.json', requireBinary: true }),
    e => e.code === 'ENV_BACKEND_UNAVAILABLE',
  );

  // 正向 1：通过 npm_config_prefix 定位缓存目录之外的全局 beiming-engine-server 包 → 两处放行
  const globalPrefix = join(work, 'npm-global');
  const globalPkg = join(globalPrefix, 'lib', 'node_modules', 'beiming-engine-server');
  writeExternalPkg(globalPkg, syn.manifest);
  const envWithPrefix = { ...bareEnv, npm_config_prefix: globalPrefix };
  const rt = await resolveRuntime({ env: envWithPrefix, root: fakeCheckout });
  assert.equal(rt.verified, true);
  assert.equal(rt.installMode, 'release');
  assert.equal(rt.binarySha256, syn.expectedBinarySha);
  assert.equal(rt.bundleSha256, syn.expectedBundleSha);
  const verified = verifyR3dD21Lock({ env: envWithPrefix, repoRoot: fakeCheckout, lockPath: 'engine/native/runtime.lock.json', requireBinary: true });
  assert.equal(verified.ok, true);
  assert.equal(verified.binarySha256, syn.expectedBinarySha);

  // 正向 2：通过 PATH 中的 beiming 符号链接定位外部 npm 包（Unix）
  if (process.platform !== 'win32') {
    const pathBinDir = join(work, 'global-bin');
    mkdirSync(pathBinDir, { recursive: true });
    symlinkSync(join(globalPkg, 'tools', 'cli.mjs'), join(pathBinDir, 'beiming'));
    const envWithPath = { ...bareEnv, PATH: pathBinDir };
    assert.equal((await resolveRuntime({ env: envWithPath, root: fakeCheckout })).verified, true);
    assert.equal(verifyR3dD21Lock({ env: envWithPath, repoRoot: fakeCheckout, lockPath: 'engine/native/runtime.lock.json', requireBinary: true }).ok, true);
  }

  // 正向 3：通过检出本地 node_modules/beiming-engine-server 定位外部清单
  const localPkgCheckout = join(work, 'checkout-local-pkg');
  writeCheckout(localPkgCheckout);
  writeExternalPkg(join(localPkgCheckout, 'node_modules', 'beiming-engine-server'), syn.manifest);
  assert.equal((await resolveRuntime({ env: bareEnv, root: localPkgCheckout })).verified, true);
  assert.equal(verifyR3dD21Lock({ env: bareEnv, repoRoot: localPkgCheckout, lockPath: 'engine/native/runtime.lock.json', requireBinary: true }).ok, true);

  // 负向 2（P1 核心必红）：同时篡改缓存二进制 + 重写 .beiming-runtime.json（并伪造清单路径字段）→ 两处必须双双拒绝
  const evilBin = Buffer.concat([origBin, Buffer.from('\n// tampered\n')]);
  const evilBinSha = sha(evilBin);
  const evilMark = { ...JSON.parse(origMarkText), binarySha256: evilBinSha, manifestPath: join(work, 'fake-release.json') };
  writeFileSync(installed.exe, evilBin, { mode: 0o755 });
  writeFileSync(markPath, JSON.stringify(evilMark, null, 2) + '\n');
  await assert.rejects(resolveRuntime({ env: envWithPrefix, root: fakeCheckout }), e => e.exitCode === EXIT.ENV && e.code === 'env.runtime-hash');
  await assert.rejects(resolveRuntime({ env: envWithPrefix, root: fakeCheckout }), e => !/install r3d/.test(e.hint));
  // 只换可执行文件、没改安装清单 → 明说被替换或改动过
  writeFileSync(markPath, origMarkText);
  await assert.rejects(resolveRuntime({ env: envWithPrefix, root: fakeCheckout }), e => e.code === 'env.runtime-hash' && /被替换或改动过/.test(e.message));
  writeFileSync(markPath, JSON.stringify(evilMark, null, 2) + '\n');
  assert.throws(
    () => verifyR3dD21Lock({ env: envWithPrefix, repoRoot: fakeCheckout, lockPath: 'engine/native/runtime.lock.json', requireBinary: true }),
    e => e.code === 'ENV_BACKEND_UNAVAILABLE',
  );
  writeFileSync(installed.exe, origBin, { mode: 0o755 });
  chmodSync(installed.exe, 0o755);
  writeFileSync(markPath, origMarkText);

  // 负向 2b：渲染程序没人动过，只是和登记的不是同一版装的 → 照样拒绝，但不说成被改动过；这份引擎没有现成的，提示就不叫人去跑必定失败的 install r3d
  const otherPrefix = join(work, 'npm-other-release');
  const otherManifest = JSON.parse(JSON.stringify({ ...syn.manifest, releaseTag: 'v9.9.9' }));
  for (const entry of Object.values(otherManifest.platforms)) entry.binarySha256 = 'e'.repeat(64);
  writeExternalPkg(join(otherPrefix, 'lib', 'node_modules', 'beiming-engine-server'), otherManifest);
  await assert.rejects(resolveRuntime({ env: { ...bareEnv, npm_config_prefix: otherPrefix }, root: fakeCheckout }), e => {
    assert.equal(e.code, 'env.runtime-hash');
    assert.match(e.message, /发版登记（v9\.9\.9）里的不是同一份/);
    assert.doesNotMatch(e.message, /替换|改动/);
    assert.match(e.hint, /没有适合本机的现成渲染程序/);
    assert.doesNotMatch(e.hint, /install r3d/);
    return true;
  });
  // 机器上只有这一版没登记的包 → 说清装的是哪一版、这一版引擎还没登记，不只丢一句清单没就绪
  const selfPrefix = join(work, 'npm-self-pending');
  const selfManifest = JSON.parse(JSON.stringify(syn.manifest));
  for (const entry of Object.values(selfManifest.platforms)) Object.assign(entry, { status: 'pending-ci', binarySha256: '' });
  writeExternalPkg(join(selfPrefix, 'lib', 'node_modules', 'beiming-engine-server'), selfManifest);
  await assert.rejects(resolveRuntime({ env: { ...bareEnv, npm_config_prefix: selfPrefix }, root: fakeCheckout }), e => e.code === 'env.bad-runtime'
    && /装好的渲染程序（[^）]*v[^）]+）没法核对，不能用：这一版引擎（[^）]+）还没登记/.test(e.message));
  // 装好的包里没有源码：R3D_BIN 指着一个不是装出来的程序时叫人重装或改 R3D_BIN，不叫人去查仓库检出
  const packagedReady = join(work, 'packaged-ready');
  writeCheckout(packagedReady, { manifest: syn.manifest });
  const strayBin = join(work, 'stray', 'bin', 'beiming-r3d');
  mkdirSync(dirname(strayBin), { recursive: true });
  writeFileSync(strayBin, 'stray', { mode: 0o755 });
  await assert.rejects(resolveRuntime({ env: { ...bareEnv, R3D_BIN: strayBin }, root: packagedReady }), e => {
    assert.match(e.hint, /beiming install r3d 重新装一份；设过 R3D_BIN 的/);
    return true;
  });
  // 登记齐全的引擎里装着别的版本 → 同样不说成被改动过，叫人重装
  const readyCheckout = join(work, 'checkout-ready');
  writeCheckout(readyCheckout, { manifest: otherManifest });
  await assert.rejects(resolveRuntime({ env: bareEnv, root: readyCheckout }), e => e.code === 'env.runtime-hash' && /不是同一份/.test(e.message) && /beiming install r3d/.test(e.hint));

  // 负向 3：同时篡改动态库 + 重写 .beiming-runtime.json → 两处必须双双拒绝
  const libFile = join(dirname(installed.exe), bundleLibName());
  const origLib = readFileSync(libFile);
  const evilLib = Buffer.concat([origLib, Buffer.from('X')]);
  writeFileSync(libFile, evilLib);
  writeFileSync(markPath, JSON.stringify({ ...JSON.parse(origMarkText), bundleSha256: sha(evilLib) }, null, 2) + '\n');
  await assert.rejects(resolveRuntime({ env: envWithPrefix, root: fakeCheckout }), e => e.exitCode === EXIT.ENV && e.code === 'env.runtime-hash');
  assert.throws(
    () => verifyR3dD21Lock({ env: envWithPrefix, repoRoot: fakeCheckout, lockPath: 'engine/native/runtime.lock.json', requireBinary: true }),
    e => e.code === 'ENV_BACKEND_UNAVAILABLE',
  );
  writeFileSync(libFile, origLib);
  writeFileSync(markPath, origMarkText);

  // 负向 4：外部清单版本不匹配 → runtime-version / ENV_BACKEND_UNAVAILABLE
  const wrongVerPrefix = join(work, 'npm-wrong-ver');
  writeExternalPkg(join(wrongVerPrefix, 'lib', 'node_modules', 'beiming-engine-server'), { ...syn.manifest, version: '9.9.9-wrong' });
  const envWrongVer = { ...bareEnv, npm_config_prefix: wrongVerPrefix };
  await assert.rejects(resolveRuntime({ env: envWrongVer, root: fakeCheckout }), e => e.exitCode === EXIT.ENV && e.code === 'env.runtime-version');
  assert.throws(
    () => verifyR3dD21Lock({ env: envWrongVer, repoRoot: fakeCheckout, lockPath: 'engine/native/runtime.lock.json', requireBinary: true }),
    e => e.code === 'ENV_BACKEND_UNAVAILABLE',
  );

  // 负向 5：外部清单 sourceTree 不匹配 → runtime-stale / ENV_BACKEND_UNAVAILABLE
  const staleLock = join(work, 'stale');
  writeCheckout(staleLock, { sourceTree: 'b'.repeat(40), manifest: { ...pendingManifest, sourceTree: 'b'.repeat(40) } });
  await assert.rejects(resolveRuntime({ env: envWithPrefix, root: staleLock }), e => e.exitCode === EXIT.ENV && e.code === 'env.runtime-stale');
  assert.throws(
    () => verifyR3dD21Lock({ env: envWithPrefix, repoRoot: staleLock, lockPath: 'engine/native/runtime.lock.json', requireBinary: true }),
    e => e.code === 'ENV_BACKEND_UNAVAILABLE',
  );

  // 负向 6：外部清单残缺（缺 sdkSha256 / themeSha256 或非法 64 位 SHA）→ 两处双双拒绝
  const incompleteManifest = JSON.parse(JSON.stringify(syn.manifest));
  incompleteManifest.platforms[syn.relPlat].sdkSha256 = null;
  const incompletePrefix = join(work, 'npm-incomplete');
  writeExternalPkg(join(incompletePrefix, 'lib', 'node_modules', 'beiming-engine-server'), incompleteManifest);
  const envIncomplete = { ...bareEnv, npm_config_prefix: incompletePrefix };
  await assert.rejects(resolveRuntime({ env: envIncomplete, root: fakeCheckout }), e => e.exitCode === EXIT.ENV && e.code === 'env.bad-runtime');
  assert.throws(
    () => verifyR3dD21Lock({ env: envIncomplete, repoRoot: fakeCheckout, lockPath: 'engine/native/runtime.lock.json', requireBinary: true }),
    e => e.code === 'ENV_BACKEND_UNAVAILABLE',
  );
  const noThemeManifest = JSON.parse(JSON.stringify(syn.manifest));
  noThemeManifest.platforms[syn.relPlat].themeSha256 = 'not-hex';
  writeExternalPkg(join(incompletePrefix, 'lib', 'node_modules', 'beiming-engine-server'), noThemeManifest);
  await assert.rejects(resolveRuntime({ env: envIncomplete, root: fakeCheckout }), e => e.exitCode === EXIT.ENV && e.code === 'env.bad-runtime');
  assert.throws(
    () => verifyR3dD21Lock({ env: envIncomplete, repoRoot: fakeCheckout, lockPath: 'engine/native/runtime.lock.json', requireBinary: true }),
    e => e.code === 'ENV_BACKEND_UNAVAILABLE',
  );

  // 负向 7：外部清单位于缓存目录内（以及显式传入缓存内清单 / symlink 指向缓存内清单）→ 两处双双拒绝
  const inCachePrefix = join(cacheDir, 'evil-npm-prefix');
  const inCachePkg = join(inCachePrefix, 'lib', 'node_modules', 'beiming-engine-server');
  writeExternalPkg(inCachePkg, syn.manifest);
  const envInCache = { ...bareEnv, npm_config_prefix: inCachePrefix };
  await assert.rejects(resolveRuntime({ env: envInCache, root: fakeCheckout }), e => e.exitCode === EXIT.ENV && e.code === 'env.bad-runtime');
  assert.throws(
    () => verifyR3dD21Lock({ env: envInCache, repoRoot: fakeCheckout, lockPath: 'engine/native/runtime.lock.json', requireBinary: true }),
    e => e.code === 'ENV_BACKEND_UNAVAILABLE',
  );
  const inCacheManifest = join(inCachePkg, 'engine', 'native', 'runtime-release.json');
  await assert.rejects(resolveRuntime({ env: bareEnv, root: fakeCheckout, releaseManifestPath: inCacheManifest }), e => e.exitCode === EXIT.ENV && e.code === 'env.bad-runtime');
  assert.throws(
    () => verifyR3dD21Lock({ env: bareEnv, repoRoot: fakeCheckout, lockPath: 'engine/native/runtime.lock.json', releaseLockPath: inCacheManifest, requireBinary: true }),
    e => e.code === 'ENV_BACKEND_UNAVAILABLE',
  );
  if (process.platform !== 'win32') {
    const symPrefix = join(work, 'npm-sym-to-cache');
    const symPkg = join(symPrefix, 'lib', 'node_modules', 'beiming-engine-server');
    mkdirSync(join(symPkg, 'engine', 'native'), { recursive: true });
    writeFileSync(join(symPkg, 'package.json'), JSON.stringify({ name: 'beiming-engine-server', version: '2.1.1' }, null, 2) + '\n');
    const symManifest = join(symPkg, 'engine', 'native', 'runtime-release.json');
    symlinkSync(inCacheManifest, symManifest);
    const envSym = { ...bareEnv, npm_config_prefix: symPrefix };
    await assert.rejects(resolveRuntime({ env: envSym, root: fakeCheckout }), e => e.exitCode === EXIT.ENV && e.code === 'env.bad-runtime');
    assert.throws(
      () => verifyR3dD21Lock({ env: envSym, repoRoot: fakeCheckout, lockPath: 'engine/native/runtime.lock.json', requireBinary: true }),
      e => e.code === 'ENV_BACKEND_UNAVAILABLE',
    );
    await assert.rejects(resolveRuntime({ env: bareEnv, root: fakeCheckout, releaseManifestPath: symManifest }), e => e.exitCode === EXIT.ENV && e.code === 'env.bad-runtime');
    assert.throws(
      () => verifyR3dD21Lock({ env: bareEnv, repoRoot: fakeCheckout, lockPath: 'engine/native/runtime.lock.json', releaseLockPath: symManifest, requireBinary: true }),
      e => e.code === 'ENV_BACKEND_UNAVAILABLE',
    );
  }

  // 负向 8：显式传入 pending-ci 清单时禁止静默回退到外部清单
  const pendingFile = join(fakeCheckout, 'engine', 'native', 'runtime-release.json');
  await assert.rejects(resolveRuntime({ env: envWithPrefix, root: fakeCheckout, releaseManifestPath: pendingFile }), e => e.exitCode === EXIT.ENV && e.code === 'env.bad-runtime');
  assert.throws(
    () => verifyR3dD21Lock({ env: envWithPrefix, repoRoot: fakeCheckout, lockPath: 'engine/native/runtime.lock.json', releaseLockPath: pendingFile, requireBinary: true }),
    e => e.code === 'ENV_BACKEND_UNAVAILABLE',
  );

  // 负向 9：检出清单没有校验值、状态也不是 pending-ci（清单本身坏了）：即使存在合法外部清单也不放行
  const brokenManifest = JSON.parse(JSON.stringify(pendingManifest));
  for (const entry of Object.values(brokenManifest.platforms)) entry.status = 'broken';
  writeFileSync(pendingFile, JSON.stringify(brokenManifest, null, 2) + '\n');
  await assert.rejects(resolveRuntime({ env: envWithPrefix, root: fakeCheckout }), e => e.exitCode === EXIT.ENV && e.code === 'env.bad-runtime');
  assert.throws(
    () => verifyR3dD21Lock({ env: envWithPrefix, repoRoot: fakeCheckout, lockPath: 'engine/native/runtime.lock.json', requireBinary: true }),
    e => e.code === 'ENV_BACKEND_UNAVAILABLE',
  );

  // 负向 10（Codex P1 PRRT_kwDOVq_rlM7HkIJG）：pending-ci 检出清单含合法 binarySha256 + bundleSha256，但缺/坏 sdkSha256 或 themeSha256
  // 篡改 SDK / theme 并同步伪造 .beiming-runtime.json：无外部清单必 Fail-Closed；有完整外部清单必按外部清单拦截被篡改的 SDK / theme
  const targetSdkFile = join(installRoot, 'share', 'beiming_r3d', 'sdk', 'r3d', 'src', 'index.ts');
  assert.equal(existsSync(targetSdkFile), true, '合成运行时应包含 SDK 文件');
  const origSdkBytes = readFileSync(targetSdkFile);
  const themeFile = join(installRoot, 'share', 'beiming_r3d', THEME_ASSET);
  const origThemeBytes = readFileSync(themeFile);
  for (const field of ['sdkSha256', 'themeSha256']) {
    for (const badVal of [null, 'not-64-hex']) {
      const partial = JSON.parse(JSON.stringify(syn.manifest));
      partial.platforms[syn.relPlat].status = 'pending-ci';
      partial.platforms[syn.relPlat][field] = badVal;
      writeFileSync(pendingFile, JSON.stringify(partial, null, 2) + '\n');

      // 篡改对应产物并同步伪造 .beiming-runtime.json
      const forgedMeta = JSON.parse(origMarkText);
      if (field === 'sdkSha256') {
        writeFileSync(targetSdkFile, Buffer.concat([origSdkBytes, Buffer.from('\n// tampered-sdk\n')]));
        forgedMeta.sdkSha256 = hashSdkTree(join(installRoot, 'share', 'beiming_r3d', 'sdk'));
      } else {
        const evilTheme = Buffer.concat([origThemeBytes, Buffer.from('\n/* tampered-theme */\n')]);
        writeFileSync(themeFile, evilTheme);
        forgedMeta.themeSha256 = sha(evilTheme);
      }
      writeFileSync(markPath, JSON.stringify(forgedMeta, null, 2) + '\n');

      // 无外部清单：必须 Fail-Closed（绝不跳过外部解析回退信任 .beiming-runtime.json）
      await assert.rejects(resolveRuntime({ env: bareEnv, root: fakeCheckout }), e => e.exitCode === EXIT.ENV && e.code === 'env.bad-runtime');
      assert.throws(
        () => verifyR3dD21Lock({ env: bareEnv, repoRoot: fakeCheckout, lockPath: 'engine/native/runtime.lock.json', requireBinary: true }),
        e => e.code === 'ENV_BACKEND_UNAVAILABLE',
      );
      // 有完整外部清单：必须按外部清单拦截被篡改的 SDK / theme
      await assert.rejects(resolveRuntime({ env: envWithPrefix, root: fakeCheckout }), e => e.exitCode === EXIT.ENV && e.code === 'env.runtime-hash');
      assert.throws(
        () => verifyR3dD21Lock({ env: envWithPrefix, repoRoot: fakeCheckout, lockPath: 'engine/native/runtime.lock.json', requireBinary: true }),
        e => e.code === 'ENV_BACKEND_UNAVAILABLE',
      );

      // 还原
      if (field === 'sdkSha256') writeFileSync(targetSdkFile, origSdkBytes);
      else writeFileSync(themeFile, origThemeBytes);
      writeFileSync(markPath, origMarkText);
    }
  }
});

test('pending-ci 外部信任锚跨平台路径隔离：Windows LOCALAPPDATA / 大小写 / 斜杠 / 前缀碰撞与盘符边界', () => {
  const drive = (letter) => `${letter}:\\`;
  const winBase = win32.join(drive('C'), 'FixtureHome', 'Alice');
  const winLocal = win32.join(winBase, 'AppData', 'Local');
  const winRoots = forbiddenCacheRoots({
    env: {
      LOCALAPPDATA: winLocal,
      USERPROFILE: winBase,
    },
    platform: 'win32',
  });
  assert.equal(isOutsideRootsSync(win32.join(winLocal, 'evil-npm-prefix', 'lib', 'node_modules', 'beiming-engine-server', 'engine', 'native', 'runtime-release.json'), winRoots, 'win32'), false);
  assert.equal(isOutsideRootsSync(win32.join(winLocal.toLowerCase(), 'beiming', 'r3d', '0.1.0', 'win32-x64', 'engine', 'native', 'runtime-release.json'), winRoots, 'win32'), false);
  assert.equal(isOutsideRootsSync(`${winLocal.replaceAll('\\', '/')}/evil-npm-prefix/engine/native/runtime-release.json`, winRoots, 'win32'), false);
  assert.equal(isOutsideRootsSync(`${winLocal}\\`, winRoots, 'win32'), false);
  assert.equal(isOutsideRootsSync(win32.join(winBase, 'AppData', 'LocalEvil', 'lib', 'node_modules', 'beiming-engine-server', 'engine', 'native', 'runtime-release.json'), winRoots, 'win32'), true);
  assert.equal(isOutsideRootsSync(win32.join(winBase, 'AppData', 'Roaming', 'npm', 'node_modules', 'beiming-engine-server', 'engine', 'native', 'runtime-release.json'), winRoots, 'win32'), true);
  assert.equal(isOutsideRootsSync(win32.join(drive('D'), 'FixtureHome', 'Alice', 'AppData', 'Local', 'npm', 'node_modules', 'beiming-engine-server', 'engine', 'native', 'runtime-release.json'), winRoots, 'win32'), true);
  const winProfile = win32.join(drive('C'), 'FixtureHome', 'RunnerAdmin');
  const winUserProfileOnly = forbiddenCacheRoots({ env: { USERPROFILE: winProfile }, platform: 'win32' });
  assert.equal(isOutsideRootsSync(win32.join(winProfile.toLowerCase(), 'AppData', 'Local', 'evil', 'runtime-release.json'), winUserProfileOnly, 'win32'), false);
  assert.equal(isOutsideRootsSync(win32.join(winProfile.toLowerCase(), 'AppData', 'Roaming', 'npm', 'runtime-release.json'), winUserProfileOnly, 'win32'), true);
  const customLocal = win32.join(drive('D'), 'CustomCache');
  const winCustomLocal = forbiddenCacheRoots({ env: { LOCALAPPDATA: customLocal, USERPROFILE: winBase }, platform: 'win32' });
  assert.equal(isOutsideRootsSync(win32.join(customLocal.toLowerCase(), 'evil-npm-prefix', 'lib', 'node_modules', 'beiming-engine-server', 'engine', 'native', 'runtime-release.json'), winCustomLocal, 'win32'), false);
  assert.equal(isOutsideRootsSync(win32.join(drive('D'), 'CustomCacheOther', 'npm', 'runtime-release.json'), winCustomLocal, 'win32'), true);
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

test('core/backends/r3d（BE296-P2-2 / BE-PR301-P2-3）：清单/VERSION 超 maxBytes 上限全平台实测，POSIX TOCTOU FIFO 真实触达 O_NONBLOCK 与 fstatSync', async (t) => {
  const { computeDirectorySha256, verifyR3dD21Lock } = await import('../../core/backends/r3d.mjs');
  const work = mkdtempSync(join(tmpdir(), 'bne-r3d-maxbytes-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const repoRoot = join(work, 'repo');
  const installRoot = join(work, 'install');
  mkdirSync(join(repoRoot, 'packages', 'r3d'), { recursive: true });
  writeFileSync(join(repoRoot, 'packages', 'r3d', 'Cargo.toml'), '[package]\n');
  mkdirSync(join(installRoot, 'bin'), { recursive: true });
  mkdirSync(join(installRoot, 'share', 'beiming_r3d'), { recursive: true });
  const exeFile = join(installRoot, 'bin', binaryFileName('beiming-r3d'));
  writeFileSync(exeFile, 'fake-exe\n', { mode: 0o755 });
  const tree = computeDirectorySha256(join(repoRoot, 'packages', 'r3d'));
  const manifestFile = join(installRoot, '.beiming-runtime.json');
  const versionFile = join(installRoot, 'share', 'beiming_r3d', 'VERSION');
  const manifest = { schemaVersion: 2, sourceDir: 'packages/r3d', binaryName: 'beiming-r3d', sourceTree: tree, version: '1.2.3',
    binarySha256: createHash('sha256').update('fake-exe\n').digest('hex') };
  const manifestText = (padBytes) => JSON.stringify({ ...manifest, pad: 'x'.repeat(padBytes) });
  mkdirSync(join(repoRoot, 'engine', 'native'), { recursive: true });
  writeFileSync(join(repoRoot, 'engine', 'native', 'runtime.lock.json'), JSON.stringify({ schemaVersion: 2, sourceDir: 'packages/r3d', binaryName: 'beiming-r3d', version: '1.2.3', sourceTree: tree }));
  writeFileSync(versionFile, '1.2.3\n');
  const verify = () => verifyR3dD21Lock({ repoRoot, lockPath: 'engine/native/runtime.lock.json', binaryPath: exeFile, requireBinary: true });
  const MAX_TEXT_BYTES = 1024 * 1024;
  const base = Buffer.byteLength(manifestText(0));
  const unavailable = (err) => err.code === 'ENV_BACKEND_UNAVAILABLE' && /上限/.test(err.message);
  // macOS/Linux：靠 /dev/fd 或 /proc/self/fd 数当前进程打开的描述符；拿不到返回 -1。
  const countOpenFds = () => {
    try { return readdirSync(process.platform === 'linux' ? '/proc/self/fd' : '/dev/fd').length; }
    catch { return -1; }
  };

  writeFileSync(manifestFile, manifestText(0));
  // macOS (/var -> /private/var) 与 Windows (8.3 短路径) 下 verifyR3dD21Lock 内部经 realpathSync 展开路径，spy 必须比对 realpath
  const realManifestFile = fs.realpathSync(manifestFile);
  const isManifestPath = (p) => p === realManifestFile || p === manifestFile;
  // 跨平台检查：openSync 必须携带当前平台支持的 O_NOFOLLOW / O_NONBLOCK 标志位
  const baselineFlags = [];
  const origOpenSync = fs.openSync.bind(fs);
  const openSpy = t.mock.method(fs, 'openSync', (p, flags, ...rest) => {
    if (isManifestPath(p)) baselineFlags.push(flags);
    return origOpenSync(p, flags, ...rest);
  });
  try {
    assert.equal(verify().ok, true, '小清单基线必须通过');
  } finally {
    openSpy.mock.restore();
  }
  assert.ok(baselineFlags.length >= 1, 'verify 必须通过 fs.openSync 读取清单');
  for (const flags of baselineFlags) {
    if (fs.constants.O_NOFOLLOW) assert.equal(flags & fs.constants.O_NOFOLLOW, fs.constants.O_NOFOLLOW, '打开清单必须携带 O_NOFOLLOW');
    if (fs.constants.O_NONBLOCK) assert.equal(flags & fs.constants.O_NONBLOCK, fs.constants.O_NONBLOCK, '打开清单必须携带 O_NONBLOCK（击杀 M3）');
  }

  // 恰好等于上限：合法 JSON、不超限，必须照常通过（上限判定不得差一）
  writeFileSync(manifestFile, manifestText(MAX_TEXT_BYTES - base));
  assert.equal(Buffer.byteLength(readFileSync(manifestFile)), MAX_TEXT_BYTES);
  assert.equal(verify().ok, true, '恰好等于上限的清单必须通过');

  // 超限 1 字节：拒读，而不是截断后解析出半份清单
  writeFileSync(manifestFile, manifestText(MAX_TEXT_BYTES - base + 1));
  assert.throws(verify, unavailable, '超限 1 字节的清单必须 Fail-Closed');

  // VERSION 超限同理
  writeFileSync(manifestFile, manifestText(0));
  writeFileSync(versionFile, `${'9'.repeat(MAX_TEXT_BYTES)}\n`);
  assert.throws(verify, unavailable, '超限的 VERSION 必须 Fail-Closed');

  // 超限拒读后 fd 必须已关闭（try/finally），否则 Windows 上安装目录删不掉；拿不到 fd 表的宿主跳过该项。
  writeFileSync(versionFile, `${'9'.repeat(MAX_TEXT_BYTES)}\n`);
  const fdBefore = countOpenFds();
  assert.throws(verify, unavailable);
  const fdAfter = countOpenFds();
  if (fdBefore >= 0 && fdAfter >= 0) assert.equal(fdAfter, fdBefore, '超限拒读后不得泄漏 fd');
  writeFileSync(versionFile, '1.2.3\n');

  // 仅跳过确实依赖 POSIX FIFO 的子用例，保留 Windows 下全部 maxBytes 实测断言（BE-PR301-P2-3）
  if (process.platform === 'win32') return;

  // 子用例 A：静态 FIFO 在 lstatSync 阶段前置拦截
  rmSync(manifestFile);
  const mkfifoStatic = spawnSync('mkfifo', [manifestFile], { encoding: 'utf8', timeout: 10000 });
  assert.equal(mkfifoStatic.status, 0, `mkfifo 失败：${mkfifoStatic.stderr}`);
  assert.equal(lstatSync(manifestFile).isFIFO(), true, '前置：清单路径已是 FIFO');
  assert.throws(verify, (err) => err.code === 'ENV_BACKEND_UNAVAILABLE' && /不是普通文件/.test(err.message), 'FIFO 清单必须 Fail-Closed');

  // 子用例 B：TOCTOU 窗口（lstatSync 见普通文件后、openSync 前替换为真实 FIFO）真实触达 O_NONBLOCK + fstatSync(fd).isFile()（击杀 M3/M7）
  rmSync(manifestFile);
  writeFileSync(manifestFile, manifestText(0));
  const toctouFifo = join(work, 'toctou-manifest.fifo');
  const mkfifoToctou = spawnSync('mkfifo', [toctouFifo], { encoding: 'utf8', timeout: 10000 });
  assert.equal(mkfifoToctou.status, 0, `mkfifo 失败：${mkfifoToctou.stderr}`);
  const origLstatSync = fs.lstatSync.bind(fs);
  let manifestLstats = 0;
  let swappedToFifo = false;
  let openedFifoFlags = null;
  const lstatMock = t.mock.method(fs, 'lstatSync', (p, ...rest) => {
    const st = origLstatSync(p, ...rest);
    // 第 1 次为 peekInstallManifest（内部容错捕获），第 2 次为 verifyBinaryInstall（强校验出口）
    if (isManifestPath(p)) {
      manifestLstats += 1;
      if (manifestLstats === 2 && !swappedToFifo) {
        swappedToFifo = true;
        renameSync(toctouFifo, manifestFile);
      }
    }
    return st;
  });
  const openMock = t.mock.method(fs, 'openSync', (p, flags, ...rest) => {
    if (isManifestPath(p) && swappedToFifo) {
      openedFifoFlags = flags;
      // 若 O_NONBLOCK 被删（M3 变异），无写端同步 open(FIFO) 会永久挂死内核；先断言再放行真实内核 openSync
      assert.equal(flags & fs.constants.O_NONBLOCK, fs.constants.O_NONBLOCK, 'TOCTOU 替换为 FIFO 时 openSync 必须携带 O_NONBLOCK');
    }
    return origOpenSync(p, flags, ...rest);
  });
  const fdBeforeFifo = countOpenFds();
  try {
    assert.throws(
      verify,
      (err) => err.code === 'ENV_BACKEND_UNAVAILABLE' && err.message === 'D21 .beiming-runtime.json 不是普通文件',
      'TOCTOU 替换为 FIFO 后必须经 O_NONBLOCK 打开并在 fstatSync(fd).isFile() 精确 Fail-Closed（击杀 M7）',
    );
  } finally {
    lstatMock.mock.restore();
    openMock.mock.restore();
  }
  assert.equal(swappedToFifo, true, '必须真实触发 lstatSync -> openSync TOCTOU 替换');
  assert.notEqual(openedFifoFlags, null, '必须真实触达 openSync(FIFO) 路径');
  assert.equal(lstatSync(manifestFile).isFIFO(), true, '替换后磁盘对象确为真实 FIFO');
  const fdAfterFifo = countOpenFds();
  if (fdBeforeFifo >= 0 && fdAfterFifo >= 0) assert.equal(fdAfterFifo, fdBeforeFifo, 'TOCTOU FIFO 拒读后不得泄漏 fd');
});

test('package-native-release 权利暂停负测（rights-hold）：check-needed / pack / assemble 全入口 Fail-Closed 且 --skip-r3d 仅汇总清权资产', async (t) => {
  const pkgMod = await import('../../tools/ci/package-native-release.mjs');
  const pkgCli = fileURLToPath(new URL('../../tools/ci/package-native-release.mjs', import.meta.url));
  const work = mkdtempSync(join(tmpdir(), 'bne-pkg-rights-hold-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  const manifestCopy = join(work, 'runtime-release.json');
  writeFileSync(manifestCopy, readFileSync(RELEASE_MANIFEST_PATH, 'utf8'));
  const ghOut = join(work, 'github-output.txt');
  writeFileSync(ghOut, '');

  // 1. check-needed 默认硬输出 need_r3d_build=false（API + CLI）
  const checkRes = await pkgMod.checkBuildNeeded({ manifestPath: manifestCopy, rebuild: false });
  assert.equal(checkRes.needBuild, false);
  assert.equal(checkRes.reason, 'rights-hold');
  const checkCli = spawnSync(
    process.execPath,
    [pkgCli, 'check-needed', '--manifest', manifestCopy, '--github-output', ghOut],
    { encoding: 'utf8', timeout: 30_000 },
  );
  assert.equal(checkCli.status, 0, checkCli.stderr);
  assert.match(checkCli.stdout, /^need_r3d_build=false$/m);
  assert.match(readFileSync(ghOut, 'utf8'), /^need_r3d_build=false$/m);

  // 2. check-needed --rebuild-r3d true 必须 Fail-Closed 拒绝（rights.r3d-distribution-suspended，exit 4）
  await assert.rejects(
    () => pkgMod.checkBuildNeeded({ manifestPath: manifestCopy, rebuild: true }),
    e => e?.code === 'rights.r3d-distribution-suspended' && e?.exitCode === EXIT.CONTRACT,
  );
  const rebuildCli = spawnSync(
    process.execPath,
    [pkgCli, 'check-needed', '--manifest', manifestCopy, '--rebuild-r3d', 'true', '--json'],
    { encoding: 'utf8', timeout: 30_000 },
  );
  assert.equal(rebuildCli.status, EXIT.CONTRACT, `--rebuild-r3d true 必须 exit 4：${rebuildCli.stdout} ${rebuildCli.stderr}`);
  assert.equal(JSON.parse(rebuildCli.stdout).error?.code, 'rights.r3d-distribution-suspended');

  // 3. pack 默认 Fail-Closed 拒绝（API + CLI，且 outDir 零落盘）
  const packOut = join(work, 'pack-out');
  await assert.rejects(
    () => pkgMod.packNativeRelease({ outDir: packOut, platform: releasePlatformKey(), fromDir: work, skipStrip: true }),
    e => e?.code === 'rights.r3d-distribution-suspended' && e?.exitCode === EXIT.CONTRACT,
  );
  const packCli = spawnSync(
    process.execPath,
    [pkgCli, 'pack', '--out-dir', packOut, '--platform', releasePlatformKey(), '--from-dir', work, '--skip-strip', '--json'],
    { encoding: 'utf8', timeout: 30_000 },
  );
  assert.equal(packCli.status, EXIT.CONTRACT, `pack CLI 必须 exit 4：${packCli.stdout} ${packCli.stderr}`);
  assert.equal(JSON.parse(packCli.stdout).error?.code, 'rights.r3d-distribution-suspended');
  assert.equal(existsSync(packOut), false, 'pack 拒绝时不得创建或写入 outDir');

  // 4. assemble 缺 --skip-r3d / 清单非 suspended-rights-hold / 夹带 beiming-r3d-* 全部 Fail-Closed 拒绝
  const fakeWasm = join(work, 'beiming-for3d.wasm');
  writeFileSync(fakeWasm, Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
  const fakeR3d = join(work, 'beiming-r3d-0.1.0-linux-x64.tar.gz');
  writeFileSync(fakeR3d, 'forbidden-archive');

  await assert.rejects(
    () => pkgMod.assembleReleaseManifest({
      skipR3d: false,
      metaDir: work,
      releaseTag: 'v2.6.1',
      repo: 'zz8011/beiming-engine',
      manifestPath: manifestCopy,
      assetsDir: join(work, 'assets-noskip'),
      sha256sumsPath: join(work, 'assets-noskip', 'SHA256SUMS'),
    }),
    e => e?.code === 'rights.r3d-distribution-suspended' && e?.exitCode === EXIT.CONTRACT,
  );

  const readyManifest = JSON.parse(readFileSync(manifestCopy, 'utf8'));
  readyManifest.platforms['linux-x64'].status = 'ready';
  const readyManifestPath = join(work, 'ready-manifest.json');
  writeFileSync(readyManifestPath, JSON.stringify(readyManifest, null, 2) + '\n');
  await assert.rejects(
    () => pkgMod.assembleReleaseManifest({
      skipR3d: true,
      manifestPath: readyManifestPath,
      assetsDir: join(work, 'assets-ready'),
      sha256sumsPath: join(work, 'assets-ready', 'SHA256SUMS'),
      extraFiles: [`${fakeWasm}:beiming-for3d-v2.6.1.wasm`],
    }),
    e => e?.code === 'rights.r3d-distribution-suspended' && e?.exitCode === EXIT.CONTRACT,
    '清单未处于三平台 suspended-rights-hold 时 assemble --skip-r3d 必须 Fail-Closed',
  );

  await assert.rejects(
    () => pkgMod.assembleReleaseManifest({
      skipR3d: true,
      manifestPath: manifestCopy,
      assetsDir: join(work, 'assets-smuggle'),
      sha256sumsPath: join(work, 'assets-smuggle', 'SHA256SUMS'),
      extraFiles: [`${fakeR3d}:beiming-r3d-v2.6.1-linux-x64.tar.gz`],
    }),
    e => e?.code === 'rights.r3d-distribution-suspended' && e?.exitCode === EXIT.CONTRACT,
    'extraFiles 夹带 beiming-r3d-* 归档必须 Fail-Closed 拒绝',
  );

  // 5. assemble --skip-r3d 正常汇总已清权 beiming-for3d WASM 与 SHA256SUMS，零 beiming-r3d 资产
  const assetsOk = join(work, 'assets-ok');
  const sumsOk = join(assetsOk, 'SHA256SUMS');
  const assembleCli = spawnSync(
    process.execPath,
    [
      pkgCli, 'assemble', '--skip-r3d',
      '--manifest', manifestCopy,
      '--assets-dir', assetsOk,
      '--extra-file', `${fakeWasm}:beiming-for3d-v2.6.1.wasm`,
      '--sha256sums', sumsOk,
      '--json',
    ],
    { encoding: 'utf8', timeout: 30_000 },
  );
  assert.equal(assembleCli.status, 0, `assemble --skip-r3d 应成功：${assembleCli.stdout} ${assembleCli.stderr}`);
  const assembleJson = JSON.parse(assembleCli.stdout);
  assert.equal(assembleJson.ok, true);
  assert.equal(assembleJson.data.assets.length, 1);
  assert.equal(assembleJson.data.assets[0].file, 'beiming-for3d-v2.6.1.wasm');
  assert.equal(readdirSync(assetsOk).some(f => f.startsWith('beiming-r3d')), false);
  const expectedWasmSha = sha(readFileSync(fakeWasm));
  assert.equal(readFileSync(sumsOk, 'utf8').trim(), `${expectedWasmSha}  beiming-for3d-v2.6.1.wasm`);
  assert.equal(pkgMod.isReleaseManifestRightsHold(JSON.parse(readFileSync(manifestCopy, 'utf8'))), true);
});

test('package-native-release 底层符号链接守卫：pruneNodeModulesBins / assertNoSymlinks / assertNoSymlinkPaths 保持严检', async (t) => {
  const { assertNoSymlinkPaths, assertNoSymlinks, pruneNodeModulesBins } = await import('../../tools/ci/package-native-release.mjs');
  const work = mkdtempSync(join(tmpdir(), 'bne-pkg-sym-helpers-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  const sdkDir = join(work, 'sdk');
  const dotBin = join(sdkDir, 'react', 'js', 'node_modules', '.bin');
  const srcFile = join(sdkDir, 'react', 'js', 'src', 'entry.tsx');
  mkdirSync(dotBin, { recursive: true });
  mkdirSync(dirname(srcFile), { recursive: true });
  writeFileSync(srcFile, 'export const ok = true;\n');
  if (process.platform !== 'win32') {
    symlinkSync('../../src/entry.tsx', join(dotBin, 'tool'));
  } else {
    writeFileSync(join(dotBin, 'tool.cmd'), '@echo off\r\n');
  }
  await pruneNodeModulesBins(sdkDir, 'sdk');
  assert.equal(existsSync(dotBin), false, 'node_modules/.bin 应被裁剪');
  await assertNoSymlinks(sdkDir);

  if (process.platform === 'win32') {
    symlinkSync(dirname(srcFile), join(sdkDir, 'stray-link'), 'junction');
  } else {
    symlinkSync('react/js/src/entry.tsx', join(sdkDir, 'stray-link'));
  }
  await assert.rejects(
    () => assertNoSymlinks(sdkDir),
    e => e?.exitCode === EXIT.CONTRACT && e?.code === 'contract.stage-symlink',
  );
  await assert.rejects(
    () => assertNoSymlinkPaths(sdkDir, ['stray-link']),
    e => e?.exitCode === EXIT.CONTRACT && e?.code === 'contract.stage-symlink',
  );
});

test('BE-PR262-P2-4：resolveDownloadUrl 仅放行 https 与 loopback 明文 http，拒绝非 loopback http', () => {
  const manifest = { releaseBase: 'https://releases.example.com/v1' };
  const badUrls = [
    'http://evil.example.com/r3d.tar.gz',
    'http://203.0.113.10:8080/r3d.tar.gz',
    'http://127.0.0.2/r3d.tar.gz',
    'http://localhost.evil.example.com/r3d.tar.gz',
  ];
  for (const url of badUrls) {
    assert.throws(
      () => resolveDownloadUrl(manifest, url, { env: {} }),
      e => e.exitCode === EXIT.USAGE && e.code === 'usage.bad-url',
      `直传非 loopback http 必须拒收：${url}`,
    );
  }
  assert.throws(
    () => resolveDownloadUrl({ releaseBase: 'http://mirror.example.com/v1' }, 'r3d.tar.gz', { env: {} }),
    e => e.exitCode === EXIT.USAGE && e.code === 'usage.bad-url',
  );
  assert.throws(
    () => resolveDownloadUrl(manifest, 'r3d.tar.gz', { mirror: 'http://cdn.example.com/v1', env: {} }),
    e => e.exitCode === EXIT.USAGE && e.code === 'usage.bad-url',
  );
  assert.throws(
    () => resolveDownloadUrl(manifest, 'r3d.tar.gz', { env: { BEIMING_R3D_MIRROR: 'http://proxy.example.com/v1' } }),
    e => e.exitCode === EXIT.USAGE && e.code === 'usage.bad-url',
  );
  // 正向放行：https + loopback（127.0.0.1 / localhost / [::1]）
  assert.equal(resolveDownloadUrl(manifest, 'r3d.tar.gz', { env: {} }), 'https://releases.example.com/v1/r3d.tar.gz');
  for (const okBase of ['http://127.0.0.1:9000', 'http://localhost:9000', 'http://[::1]:9000']) {
    assert.equal(resolveDownloadUrl(manifest, 'r3d.tar.gz', { mirror: okBase, env: {} }), `${okBase}/r3d.tar.gz`);
  }
  // 重定向目标也必须遵守 loopback-only 明文 HTTP 守卫（禁止从 loopback http 跳往外部明文 http）
  assert.throws(
    () => assertSafeRedirect(new URL('http://127.0.0.1:9000/r3d.tar.gz'), new URL('http://evil.example.com/r3d.tar.gz')),
    /非本机/,
  );
  assert.doesNotThrow(
    () => assertSafeRedirect(new URL('http://127.0.0.1:9000/r3d.tar.gz'), new URL('http://localhost:9001/r3d.tar.gz')),
  );
});

test('BE-PR262-P2-7：.tar.zst 校验 zstd.bytesWritten === fileSize，拒绝截断/尾随垃圾/多帧拼接', async (t) => {
  if (!supportsNodeZstd()) return t.skip('当前 Node 不支持内置 zstd');
  const work = mkdtempSync(join(tmpdir(), 'bne-zst-exact-bytes-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  const validTar = Buffer.concat([
    makeRawTarHeader({ name: 'ok.txt', typeByte: '0', size: 3 }),
    padTarData('ok\n'),
    Buffer.alloc(1024, 0),
  ]);
  const validZst = zstdCompressSync(validTar);
  const validPath = join(work, 'valid.tar.zst');
  writeFileSync(validPath, validZst);
  await assert.doesNotReject(assertSafeTarZstFile(validPath));

  // 负向 1：截断的 .tar.zst
  const truncatedPath = join(work, 'truncated.tar.zst');
  writeFileSync(truncatedPath, validZst.subarray(0, validZst.length - 3));
  await assert.rejects(
    assertSafeTarZstFile(truncatedPath),
    e => e.exitCode === EXIT.CONTRACT && e.code === 'contract.archive-extract',
  );

  // 负向 2：合法帧后追加尾随垃圾字节（单帧 bytesWritten < fileSize）
  const trailingPath = join(work, 'trailing.tar.zst');
  writeFileSync(trailingPath, Buffer.concat([validZst, Buffer.from('junk')]));
  await assert.rejects(
    assertSafeTarZstFile(trailingPath),
    e => e.exitCode === EXIT.CONTRACT && e.code === 'contract.archive-extract' && e.message.includes('字节长度不匹配'),
  );
  await assert.rejects(
    extractTarZstFile(trailingPath, join(work, 'stage-trailing')),
    e => e.exitCode === EXIT.CONTRACT && e.code === 'contract.archive-extract' && e.message.includes('字节长度不匹配'),
  );

  // 负向 3：多帧拼接 .tar.zst（第二帧夹带额外数据）
  const concatPath = join(work, 'concat.tar.zst');
  writeFileSync(concatPath, Buffer.concat([validZst, zstdCompressSync(Buffer.from('extra'))]));
  await assert.rejects(
    assertSafeTarZstFile(concatPath),
    e => e.exitCode === EXIT.CONTRACT && e.code === 'contract.archive-extract',
  );

  // 负向 4：文件不存在时 open() 失败也必须归一化为 EXIT.CONTRACT / contract.archive-extract
  await assert.rejects(
    assertSafeTarZstFile(join(work, 'missing.tar.zst')),
    e => e.exitCode === EXIT.CONTRACT && e.code === 'contract.archive-extract',
  );
});

test('BE-PR262-P2-8：verifyTarChecksum 坏校验和与预置同名目标文件 O_EXCL 拒覆盖独立负向单测', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'bne-tar-neg-p2-8-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  // 负向 1：坏校验和 tar 头部必须被 assertSafeTarGzFile 与 extractTarGzFile 拒收且零落盘
  const badHdr = makeRawTarHeader({ name: 'bin/bad.txt', typeByte: '0', size: 4 });
  const storedOct = badHdr.subarray(148, 154).toString('ascii');
  const bumped = ((Number.parseInt(storedOct.trim(), 8) + 1) & 0o777777).toString(8).padStart(6, '0');
  badHdr.write(bumped, 148, 'ascii');
  const badGz = join(work, 'bad-checksum.tar.gz');
  writeFileSync(badGz, gzipSync(Buffer.concat([badHdr, padTarData('bad\n'), Buffer.alloc(1024, 0)])));
  const badStage = join(work, 'stage-bad-checksum');
  await assert.rejects(
    assertSafeTarGzFile(badGz),
    e => e.exitCode === EXIT.CONTRACT && e.code === 'contract.archive-extract' && e.message.includes('校验和无效'),
  );
  await assert.rejects(
    extractTarGzFile(badGz, badStage),
    e => e.exitCode === EXIT.CONTRACT && e.code === 'contract.archive-extract' && e.message.includes('校验和无效'),
  );
  assert.equal(existsSync(join(badStage, 'bin', 'bad.txt')), false);

  // 负向 2：预置同名目标文件 → O_EXCL 拒绝覆写且原文件内容完整保留
  const validGz = join(work, 'valid-file.tar.gz');
  writeFileSync(validGz, gzipSync(Buffer.concat([
    makeRawTarHeader({ name: 'bin/', typeByte: '5', size: 0, mode: 0o755 }),
    makeRawTarHeader({ name: 'bin/target.txt', typeByte: '0', size: 10, mode: 0o644 }),
    padTarData('overwrite\n'),
    Buffer.alloc(1024, 0),
  ])));
  const preStage = join(work, 'stage-o-excl');
  mkdirSync(join(preStage, 'bin'), { recursive: true });
  const existingPath = join(preStage, 'bin', 'target.txt');
  writeFileSync(existingPath, 'keep-existing\n', 'utf8');
  await assert.rejects(
    extractTarGzFile(validGz, preStage),
    e => e.exitCode === EXIT.CONTRACT && e.code === 'contract.archive-path' && e.message.includes('拒绝覆写'),
  );
  assert.equal(readFileSync(existingPath, 'utf8'), 'keep-existing\n');
});

test('BE-PR262-P2-6：createZipArchive Windows PowerShell 回退使用 -EncodedCommand + -LiteralPath 环境变量隔离防引号注入', async (t) => {
  const { createZipArchive } = await import('../../tools/ci/package-native-release.mjs');
  const work = mkdtempSync(join(tmpdir(), 'bne-zip-ps-esc-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const stageDir = join(work, "stage's [dir] $(id)");
  const outZip = join(work, "out's [v1].zip");
  mkdirSync(stageDir, { recursive: true });

  let captured = null;
  const fakeRun = (cmd, args, opts) => {
    if (cmd === 'powershell') {
      captured = { args, env: opts.env };
      writeFileSync(outZip, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]));
      return { status: 0, stdout: '', stderr: '' };
    }
    return { status: 1, stdout: '', stderr: 'tar failed' };
  };

  createZipArchive(stageDir, outZip, fakeRun, 'win32', { PATH: '' });
  assert.ok(captured, 'tar 失败后应回退 powershell');
  assert.equal(captured.args[0], '-NoProfile');
  assert.equal(captured.args[1], '-NonInteractive');
  assert.equal(captured.args[2], '-EncodedCommand');
  assert.equal(captured.args.includes('-Command'), false, '禁止直接拼接 -Command 字符串');
  const decoded = Buffer.from(captured.args[3], 'base64').toString('utf16le');
  assert.match(decoded, /Compress-Archive -LiteralPath \$env:PS_ZIP_BIN_PATH,\$env:PS_ZIP_SHARE_PATH,\$env:PS_ZIP_MARK_PATH -DestinationPath \$env:PS_ZIP_OUT_PATH -Force/);
  assert.equal(decoded.includes(stageDir), false, '路径不得直接嵌入 PowerShell 脚本');
  assert.equal(decoded.includes(outZip), false, '输出路径不得直接嵌入 PowerShell 脚本');
  assert.equal(captured.env.PS_ZIP_BIN_PATH, join(stageDir, 'bin'));
  assert.equal(captured.env.PS_ZIP_SHARE_PATH, join(stageDir, 'share'));
  assert.equal(captured.env.PS_ZIP_MARK_PATH, join(stageDir, INSTALL_MARK));
  assert.equal(captured.env.PS_ZIP_OUT_PATH, outZip);
});
