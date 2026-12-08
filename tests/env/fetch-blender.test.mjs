// 托管 CI 取锁定 Blender 的脚本（tools/env/fetch-blender.mjs）：下载、核对包哈希、解包、核对主程序哈希、命中已有安装时复用。
// 下载源是本机临时 HTTP 服务，包是临时目录里现做的小 tar.xz，不联网、不下载真的 Blender。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fetchBlender } from '../../tools/env/fetch-blender.mjs';

const VERSION = '5.2.3';
const PKG = `blender-${VERSION}-linux-x64.tar.xz`;
const BIN_BODY = '#!/bin/sh\necho "Blender 5.2.3 LTS"\n';
const sha = buf => createHash('sha256').update(buf).digest('hex');
// 解包靠系统 tar 的 xz 支持；只支持 linux-x64 的脚本在 Windows 上没有用处
const NO_TAR_XZ = process.platform === 'win32' && '取包脚本只支持 linux-x64，解包要 tar -xJ';

function tmp(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-fetch-blender-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

// 照官方包的布局做一个小包：顶层目录 blender-<版本>-linux-x64/，里面是主程序 blender
function makePackage(t) {
  const src = tmp(t);
  const top = path.join(src, `blender-${VERSION}-linux-x64`);
  fs.mkdirSync(top);
  fs.writeFileSync(path.join(top, 'blender'), BIN_BODY, { mode: 0o755 });
  fs.writeFileSync(path.join(top, 'readme.html'), 'x');
  const r = spawnSync('tar', ['-cJf', PKG, path.basename(top)], { cwd: src, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return fs.readFileSync(path.join(src, PKG));
}

function spec({ pkgSha, binSha }) {
  return {
    version: VERSION,
    knownBinaries: { 'linux-x64': { version: VERSION, sha256: binSha, status: 'verified', package: { file: PKG, sha256: pkgSha } } },
  };
}

// 本机临时下载源：只认 /<包名>，记下请求次数；onRequest 在收到请求那一刻调用（模拟下载期间别人动了目标目录）
async function serve(t, body, onRequest) {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    onRequest?.();
    if (req.url !== `/${PKG}`) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-length': body.length }).end(body);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => server.close(r)));
  return { baseUrl: `http://127.0.0.1:${server.address().port}/`, hits };
}

const run = (dir, s, baseUrl) => fetchBlender({ dir, spec: s, baseUrl, platform: 'linux', arch: 'x64', log: () => {} });

test('包的 SHA-256 不符：失败，目标目录与下载的临时文件都不留下', async (t) => {
  const body = Buffer.from('不是真的包');
  const { baseUrl, hits } = await serve(t, body);
  const parent = tmp(t), dir = path.join(parent, 'blender');
  await assert.rejects(run(dir, spec({ pkgSha: '0'.repeat(64), binSha: sha(BIN_BODY) }), baseUrl), (e) => {
    assert.equal(e.code, 'contract.blender-package-sha256');
    assert.match(e.message, /SHA-256 不符/);
    return true;
  });
  assert.deepEqual(hits, [`/${PKG}`]);
  assert.deepEqual(fs.readdirSync(parent), [], '失败后父目录里什么都不能留下');
});

test('主程序的 SHA-256 不符：失败，目标目录与下载的临时文件都不留下', { skip: NO_TAR_XZ }, async (t) => {
  const body = makePackage(t);
  const { baseUrl } = await serve(t, body);
  const parent = tmp(t), dir = path.join(parent, 'blender');
  await assert.rejects(run(dir, spec({ pkgSha: sha(body), binSha: 'f'.repeat(64) }), baseUrl), (e) => {
    assert.equal(e.code, 'contract.blender-binary-sha256');
    assert.match(e.message, /SHA-256 不符/);
    return true;
  });
  assert.deepEqual(fs.readdirSync(parent), [], '失败后父目录里什么都不能留下');
});

test('哈希都相符：解包到目标目录，主程序在 <目录>/blender，可执行，下载的包已删掉', { skip: NO_TAR_XZ }, async (t) => {
  const body = makePackage(t);
  const { baseUrl, hits } = await serve(t, body);
  const parent = tmp(t), dir = path.join(parent, 'blender');
  const r = await run(dir, spec({ pkgSha: sha(body), binSha: sha(BIN_BODY) }), baseUrl);
  assert.equal(r.bin, path.join(dir, 'blender'));
  assert.equal(r.reused, false);
  assert.equal(fs.readFileSync(r.bin, 'utf8'), BIN_BODY);
  fs.accessSync(r.bin, fs.constants.X_OK);
  assert.deepEqual(hits, [`/${PKG}`]);
  assert.deepEqual(fs.readdirSync(parent), ['blender'], '只留下解包后的目录');
});

test('目标目录里已有且主程序哈希相符：直接复用，不发任何下载请求', async (t) => {
  const { baseUrl, hits } = await serve(t, Buffer.from('不该被下载'));
  const parent = tmp(t), dir = path.join(parent, 'blender');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'blender'), BIN_BODY, { mode: 0o755 });
  const r = await run(dir, spec({ pkgSha: '0'.repeat(64), binSha: sha(BIN_BODY) }), baseUrl);
  assert.equal(r.bin, path.join(dir, 'blender'));
  assert.equal(r.reused, true);
  assert.deepEqual(hits, [], '命中时不能重新下载');
});

test('不是 linux-x64：明确报不支持，不下载', async (t) => {
  const { baseUrl, hits } = await serve(t, Buffer.from(''));
  const dir = path.join(tmp(t), 'blender');
  for (const [platform, arch] of [['darwin', 'arm64'], ['win32', 'x64'], ['linux', 'arm64']]) {
    await assert.rejects(fetchBlender({ dir, spec: spec({ pkgSha: '0'.repeat(64), binSha: '0'.repeat(64) }), baseUrl, platform, arch, log: () => {} }), (e) => {
      assert.equal(e.code, 'env.blender-unsupported-platform');
      assert.match(e.message, /不支持/);
      return true;
    });
  }
  assert.deepEqual(hits, []);
});

test('目标目录已存在且非空：拒绝（用法错误），原有文件一个不动，不下载', async (t) => {
  const { baseUrl, hits } = await serve(t, Buffer.from('不该被下载'));
  const parent = tmp(t), dir = path.join(parent, 'home');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'notes.txt'), '别人的文件');
  fs.writeFileSync(path.join(dir, 'blender'), '不是锁定的那一版');
  await assert.rejects(run(dir, spec({ pkgSha: '0'.repeat(64), binSha: sha(BIN_BODY) }), baseUrl), (e) => {
    assert.equal(e.code, 'usage.bad-value');
    assert.equal(e.exitCode, 2);
    assert.match(e.message, /已存在且非空/);
    return true;
  });
  assert.deepEqual(hits, []);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['blender', 'notes.txt']);
  assert.equal(fs.readFileSync(path.join(dir, 'notes.txt'), 'utf8'), '别人的文件');
  assert.deepEqual(fs.readdirSync(parent), ['home'], '上级目录里也不留下暂存目录');
});

test('以前装过、但主程序是旧版本（哈希不符）：也拒绝，旧安装里的文件一个不删，不再下载', { skip: NO_TAR_XZ }, async (t) => {
  const body = makePackage(t);
  const { baseUrl, hits } = await serve(t, body);
  const parent = tmp(t), dir = path.join(parent, 'blender');
  const s = spec({ pkgSha: sha(body), binSha: sha(BIN_BODY) });
  // 先正常装一次，再把主程序换成旧版本、放一个用户自己存的文件
  await run(dir, s, baseUrl);
  fs.writeFileSync(path.join(dir, 'blender'), '#!/bin/sh\necho "Blender 5.2.0 LTS"\n');
  fs.writeFileSync(path.join(dir, 'mine.blend'), '用户存在安装目录里的文件');
  await assert.rejects(run(dir, s, baseUrl), (e) => e.exitCode === 2 && /已存在且非空/.test(e.message));
  assert.equal(fs.readFileSync(path.join(dir, 'mine.blend'), 'utf8'), '用户存在安装目录里的文件');
  assert.deepEqual(hits, [`/${PKG}`], '第二次没有发下载请求');
  assert.deepEqual(fs.readdirSync(parent), ['blender']);
});

test('下载期间有人往空的目标目录里写了文件：停下并保留那个文件，不覆盖', { skip: NO_TAR_XZ }, async (t) => {
  const body = makePackage(t);
  const parent = tmp(t), dir = path.join(parent, 'blender');
  fs.mkdirSync(dir);
  // 下载源被请求的那一刻（检查已过、收尾未到）往目标目录里放一个文件
  const { baseUrl } = await serve(t, body, () => fs.writeFileSync(path.join(dir, 'late.txt'), '下载期间写入'));
  await assert.rejects(run(dir, spec({ pkgSha: sha(body), binSha: sha(BIN_BODY) }), baseUrl), (e) => e.exitCode === 2 && /已存在且非空/.test(e.message));
  assert.deepEqual(fs.readdirSync(dir), ['late.txt']);
  assert.deepEqual(fs.readdirSync(parent), ['blender'], '暂存目录已清掉');
});

test('spec.json 的 package.file 只接受纯文件名：带斜杠、反斜杠、冒号或 . / .. 的都按没登记完整报错，不下载', async (t) => {
  const { baseUrl, hits } = await serve(t, Buffer.from(''));
  const dir = path.join(tmp(t), 'blender');
  for (const file of ['https://example.invalid/x.tar.xz', '//example.invalid/x.tar.xz', '../x.tar.xz', 'sub/x.tar.xz', 'sub\\x.tar.xz', 'c:x.tar.xz', '.', '..']) {
    const s = spec({ pkgSha: '0'.repeat(64), binSha: '0'.repeat(64) });
    s.knownBinaries['linux-x64'].package.file = file;
    await assert.rejects(run(dir, s, baseUrl), (e) => { assert.equal(e.code, 'env.blender-spec', file); return true; });
  }
  assert.deepEqual(hits, []);
});
