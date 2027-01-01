// tools/plates/fetch.mjs 与 tools/smoke-packed-packages.mjs 共享图本地镜像源单测与必红负测（item:3088）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  assertSafeRelPath,
  fetchImages,
  resolveImageUrls,
  resolveSafeDest,
  sharedImages,
  validateMirrorUrl,
} from '../../tools/plates/fetch.mjs';
import { downloadNote } from '../../engine/native/cli.mjs';
import { startSharedImagesMirror } from '../../tools/smoke-packed-packages.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SAMPLE_PLATE = 'assets/plates/river.png';
const EXPECTED_RIVER_SHA = sharedImages().get(SAMPLE_PLATE);

function mkTemp(t, prefix = 'bm-plates-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function mkCtx() {
  const cleanups = [];
  const logs = [];
  return {
    logs,
    log: { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) },
    onCleanup(fn) {
      cleanups.push(fn);
      return () => {
        const i = cleanups.indexOf(fn);
        if (i >= 0) cleanups.splice(i, 1);
      };
    },
    runCleanups() {
      for (const fn of cleanups.splice(0)) fn();
    },
  };
}

async function withServer(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}`;
  t.after(() => new Promise((resolve, reject) => {
    server.closeAllConnections?.();
    server.close((err) => (err ? reject(err) : resolve()));
  }));
  return { server, url };
}

function runNodeAsync(args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (status) => { if (!settled) { settled = true; clearTimeout(timer); resolve({ status, stdout, stderr }); } };
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish(null); }, opts.timeout ?? 30_000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', () => finish(null));
    child.on('close', (code) => finish(code));
  });
}

function copyPlatesSandbox(dir) {
  fs.mkdirSync(path.join(dir, 'tools/plates'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tools/fonts'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(dir, 'package.json'));
  fs.copyFileSync(path.join(ROOT, 'tools/plates/fetch.mjs'), path.join(dir, 'tools/plates/fetch.mjs'));
  fs.copyFileSync(path.join(ROOT, 'tools/fonts/fetch.mjs'), path.join(dir, 'tools/fonts/fetch.mjs'));
  fs.copyFileSync(path.join(ROOT, 'tools/fonts/lock.mjs'), path.join(dir, 'tools/fonts/lock.mjs'));
  fs.cpSync(path.join(ROOT, 'core/foundation'), path.join(dir, 'core/foundation'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'engine/assets'), path.join(dir, 'engine/assets'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'engine/native'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'engine/native/cli.mjs'), path.join(dir, 'engine/native/cli.mjs'));
  fs.mkdirSync(path.join(dir, 'engine/style'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'engine/style/beiming-original.v1.json'), path.join(dir, 'engine/style/beiming-original.v1.json'));
  fs.mkdirSync(path.join(dir, 'assets/plates'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'assets/plates/plates.json'), path.join(dir, 'assets/plates/plates.json'));
}

test('下得慢时每 10 秒说一次下到哪了，下得快不说；底图、字体、渲染程序共用', (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const said = [], note = downloadNote((m) => said.push(m), 6_285_881);
  note(1_000_000);
  assert.deepEqual(said, []);
  t.mock.timers.tick(11_000);
  note(3_200_000);
  note(3_300_000);
  assert.deepEqual(said, ['  已下 3.2 / 6.3 MB']);
  const blind = downloadNote((m) => said.push(m), NaN);
  t.mock.timers.tick(11_000);
  blind(2_000_000);
  assert.equal(said.at(-1), '  已下 2.0 MB');
  for (const rel of ['tools/fonts/fetch.mjs', 'engine/native/install.mjs']) assert.match(fs.readFileSync(path.join(ROOT, rel), 'utf8'), /note\((n|bytes)\)/, `${rel} 下载时没报进度`);
});

test('neg-1: 缺失资产/404 必红返回 env.shared-images（不静默跳过、不落盘）', async (t) => {
  const root = mkTemp(t);
  const hits = [];
  const { url } = await withServer(t, (req, res) => {
    hits.push(req.url);
    res.writeHead(404);
    res.end('not found');
  });
  const ctx = mkCtx();
  await assert.rejects(
    () => fetchImages([SAMPLE_PLATE], ctx, 10, { root, env: { BEIMING_PLATES_MIRROR: url } }),
    (e) => e.code === 'env.shared-images' && /404/.test(e.message) && /BEIMING_PLATES_MIRROR/.test(e.hint ?? ''),
  );
  assert.equal(hits.length, 1, '显式镜像只打 1 次且不回落公网');
  assert.equal(fs.existsSync(path.join(root, ...SAMPLE_PLATE.split('/'))), false);
  const leftover = fs.readdirSync(path.join(root, 'assets/plates'));
  assert.deepEqual(leftover, []);
  t.diagnostic(`neg-1 denominator: ${hits.length} HTTP 404 sample(s)`);
});

test('neg-2: 损坏/篡改内容必红 fail-closed 并清理 .part 临时文件', async (t) => {
  const root = mkTemp(t);
  const tamperedCases = [
    Buffer.from('corrupted-bytes'),
    Buffer.alloc(0),
    Buffer.from('PNG-tampered-payload-123456'),
  ];
  let idx = 0;
  const { url } = await withServer(t, (_req, res) => {
    const body = tamperedCases[idx++] ?? Buffer.alloc(0);
    res.writeHead(200, { 'content-length': body.length });
    res.end(body);
  });
  for (let i = 0; i < tamperedCases.length; i++) {
    const ctx = mkCtx();
    await assert.rejects(
      () => fetchImages([SAMPLE_PLATE], ctx, 10, { root, env: { BEIMING_PLATES_MIRROR: url } }),
      (e) => e.code === 'env.shared-images' && /指纹不符/.test(e.message),
    );
    assert.equal(fs.existsSync(path.join(root, ...SAMPLE_PLATE.split('/'))), false);
    assert.deepEqual(fs.readdirSync(path.join(root, 'assets/plates')), []);
  }
  t.diagnostic(`neg-2 denominator: ${tamperedCases.length} tampered sample(s)`);
});

test('neg-3: 不可达源与断连必红 fail-closed', async (t) => {
  const root = mkTemp(t);
  // 取一个已关闭的本机端口，确保连接立即被拒且零公网依赖
  const dead = http.createServer();
  await new Promise((resolve) => dead.listen(0, '127.0.0.1', resolve));
  const deadUrl = `http://127.0.0.1:${dead.address().port}`;
  await new Promise((resolve) => dead.close(resolve));
  const { url: dropUrl } = await withServer(t, (req) => { req.socket.destroy(); });

  const cases = [
    ['closed-port', deadUrl],
    ['socket-destroy', dropUrl],
  ];
  for (const [label, mirror] of cases) {
    const ctx = mkCtx();
    await assert.rejects(
      () => fetchImages([SAMPLE_PLATE], ctx, 10, { root, env: { BEIMING_PLATES_MIRROR: mirror } }),
      (e) => e.code === 'env.shared-images',
      label,
    );
    assert.equal(fs.existsSync(path.join(root, ...SAMPLE_PLATE.split('/'))), false, label);
  }
  t.diagnostic(`neg-3 denominator: ${cases.length} unreachable/drop sample(s)`);
});

test('neg-4: 路径穿越、符号链接逃逸、非法协议与重定向逃逸全量必拒', async (t) => {
  const badRelPaths = [
    '',
    '../secret.png',
    'assets/plates/../../secret.png',
    '/etc/passwd',
    'assets\\plates\\river.png',
    'assets/plates/river.png\0.txt',
    'assets/plates//river.png',
    'assets/plates/./river.png',
    'C:/windows/system32/x.png',
  ];
  for (const bad of badRelPaths) {
    assert.throws(() => assertSafeRelPath(bad), (e) => e.code === 'contract.shared-images', `rel=${JSON.stringify(bad)}`);
  }

  const badUrls = [
    'file:///etc/passwd',
    'ftp://127.0.0.1:21/plates',
    'data:text/plain,hello',
    'http://example.com/plates',
    'http://raw.githubusercontent.com/zz8011/beiming-engine/main',
    'https://user:pass@mirror.example.com/plates',
    'https://mirror.example.com/plates?token=1',
    'https://mirror.example.com/plates#frag',
    'not-a-url',
  ];
  for (const bad of badUrls) {
    assert.throws(() => validateMirrorUrl(bad), (e) => e.code === 'usage.bad-url', `url=${bad}`);
  }

  // 符号链接逃逸：目标符号链接、父目录符号链接逃逸、悬空符号链接
  const sandbox = mkTemp(t, 'bm-plates-sym-');
  const outside = mkTemp(t, 'bm-plates-out-');
  const targetSymRoot = path.join(sandbox, 'target-sym');
  fs.mkdirSync(path.join(targetSymRoot, 'assets/plates'), { recursive: true });
  fs.symlinkSync(path.join(outside, 'escape.png'), path.join(targetSymRoot, 'assets/plates/river.png'));
  assert.throws(() => resolveSafeDest(targetSymRoot, SAMPLE_PLATE), (e) => e.code === 'contract.shared-images');

  const dirSymRoot = path.join(sandbox, 'dir-sym');
  fs.mkdirSync(path.join(dirSymRoot, 'assets'), { recursive: true });
  fs.symlinkSync(outside, path.join(dirSymRoot, 'assets/plates'), 'junction');
  assert.throws(() => resolveSafeDest(dirSymRoot, SAMPLE_PLATE), (e) => e.code === 'contract.shared-images');

  const dangleRoot = path.join(sandbox, 'dangle-sym');
  fs.mkdirSync(path.join(dangleRoot, 'assets'), { recursive: true });
  fs.symlinkSync(path.join(outside, 'missing-dir'), path.join(dangleRoot, 'assets/plates'), 'junction');
  assert.throws(() => resolveSafeDest(dangleRoot, SAMPLE_PLATE), (e) => e.code === 'contract.shared-images');

  // 未登记共享图路径拒收
  await assert.rejects(
    () => fetchImages(['assets/plates/not-registered.png'], mkCtx(), 10, { root: sandbox, env: {} }),
    (e) => e.code === 'contract.shared-images',
  );

  // 非法 BEIMING_PLATES_MIRROR 在 fetchImages 入口即 fail-closed（即使 files 为空）
  await assert.rejects(
    () => fetchImages([], mkCtx(), 10, { root: sandbox, env: { BEIMING_PLATES_MIRROR: 'file:///tmp/plates' } }),
    (e) => e.code === 'usage.bad-url',
  );

  // 环回镜像返回 302 重定向到公网时必须 fail-closed（redirect: 'error'）
  let redirectTargetHits = 0;
  const { url: targetUrl } = await withServer(t, (_req, res) => {
    redirectTargetHits++;
    res.writeHead(200);
    res.end(fs.readFileSync(path.join(ROOT, ...SAMPLE_PLATE.split('/'))));
  });
  const { url: redirUrl } = await withServer(t, (_req, res) => {
    res.writeHead(302, { location: `${targetUrl}/${SAMPLE_PLATE}` });
    res.end();
  });
  const redirRoot = mkTemp(t, 'bm-plates-redir-');
  await assert.rejects(
    () => fetchImages([SAMPLE_PLATE], mkCtx(), 10, { root: redirRoot, env: { BEIMING_PLATES_MIRROR: redirUrl } }),
    (e) => e.code === 'env.shared-images',
  );
  assert.equal(redirectTargetHits, 0, '不得跟随镜像 302 重定向');

  const totalSamples = badRelPaths.length + badUrls.length + 3 + 2 + 1;
  t.diagnostic(`neg-4 denominator: ${totalSamples} traversal/symlink/protocol/redirect sample(s)`);
});

test('default-5: 未配置 BEIMING_PLATES_MIRROR 时默认公网地址保持不变', (t) => {
  const urls = resolveImageUrls(SAMPLE_PLATE, { version: '2.2.2', env: {} });
  assert.deepEqual(urls, [
    { label: 'v2.2.2', url: `https://raw.githubusercontent.com/zz8011/beiming-engine/v2.2.2/${SAMPLE_PLATE}`, isMirror: false },
    { label: 'main', url: `https://raw.githubusercontent.com/zz8011/beiming-engine/main/${SAMPLE_PLATE}`, isMirror: false },
  ]);
  const mirrorUrls = resolveImageUrls(SAMPLE_PLATE, { version: '2.2.2', env: { BEIMING_PLATES_MIRROR: 'http://127.0.0.1:4321/' } });
  assert.deepEqual(mirrorUrls, [
    { label: 'mirror', url: `http://127.0.0.1:4321/${SAMPLE_PLATE}`, isMirror: true },
  ]);
  t.diagnostic('default-5 denominator: 2 URL-resolution sample(s)');
});

test('mirror + CLI 端到端：本机 127.0.0.1 镜像服务登记资产、拒绝越界与非白名单、CLI 零公网拉取校验', async (t) => {
  const mirror = await startSharedImagesMirror(ROOT);
  t.after(() => mirror.close());
  assert.match(mirror.url, /^http:\/\/127\.0\.0\.1:\d+$/);

  // 负向探测镜像本身
  const rejectedStatuses = [];
  const parsedMirror = new URL(mirror.url);
  for (const [method, reqPath, want] of [
    ['POST', `/${SAMPLE_PLATE}`, 405],
    ['GET', '/package.json', 404],
    ['GET', '/assets/plates/%2e%2e/%2e%2e/package.json', 403],
    ['GET', '/assets/plates/..%5criver.png', 403],
    ['GET', '/assets/plates/river.png%00.txt', 403],
    ['GET', '//assets/plates/river.png', 403],
  ]) {
    const status = await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: parsedMirror.hostname,
        port: parsedMirror.port,
        path: reqPath,
        method,
      }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(status, want, `${method} ${reqPath}`);
    rejectedStatuses.push(status);
  }

  // 在隔离沙盒里真跑 CLI：node tools/plates/fetch.mjs river --timeout 10
  const sb = mkTemp(t, 'bm-plates-cli-');
  copyPlatesSandbox(sb);
  const ok = await runNodeAsync([path.join(sb, 'tools/plates/fetch.mjs'), 'river', '--timeout', '10'], {
    cwd: sb,
    timeout: 30_000,
    env: { ...process.env, BEIMING_PLATES_MIRROR: mirror.url },
  });
  assert.equal(ok.status, 0, ok.stderr);
  const fetched = fs.readFileSync(path.join(sb, ...SAMPLE_PLATE.split('/')));
  const gotSha = createHash('sha256').update(fetched).digest('hex');
  assert.equal(gotSha, EXPECTED_RIVER_SHA);
  assert.ok(mirror.requests.some((r) => r.path === `/${SAMPLE_PLATE}` && r.status === 200));

  // CLI 必红负测：指向 404 镜像时退出码 3（env.shared-images）
  const sbFail = mkTemp(t, 'bm-plates-cli-fail-');
  copyPlatesSandbox(sbFail);
  const { url: emptyUrl } = await withServer(t, (_req, res) => { res.writeHead(404); res.end(); });
  const bad = await runNodeAsync([path.join(sbFail, 'tools/plates/fetch.mjs'), 'river', '--timeout', '10', '--json'], {
    cwd: sbFail,
    timeout: 30_000,
    env: { ...process.env, BEIMING_PLATES_MIRROR: emptyUrl },
  });
  assert.equal(bad.status, 3, bad.stderr);
  assert.match(`${bad.stdout}\n${bad.stderr}`, /env\.shared-images/);

  // 确认 BEIMING_PLATES_MIRROR 已登记在 core/foundation/config.mjs ENV_SCHEMA（避免 doctor env.config 拒收）
  const { loadConfig } = await import('../../core/foundation/config.mjs');
  const cfg = loadConfig({ BEIMING_PLATES_MIRROR: mirror.url });
  assert.equal(cfg.get('BEIMING_PLATES_MIRROR'), mirror.url);

  t.diagnostic(`mirror+CLI denominator: ${rejectedStatuses.length} rejected + 1 ok CLI + 1 fail CLI + 1 ENV_SCHEMA`);
});
