import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  collectCapabilities,
  DOMAINS,
  formatCapabilitiesHuman,
  parseLoopbackUrl,
  probeLoopbackEndpoint,
} from '../../tools/capabilities.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'tools', 'capabilities.mjs');

function runCapabilitiesCli(args, env = process.env) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
  });
}

test('CLI 契约：--help 退出 0，未知参数退出 2 且 --json 输出 C2 信封，非法 --only 退出 2', () => {
  const help = runCapabilitiesCli(['--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /用法/);
  assert.match(help.stdout, /退出码/);
  assert.doesNotMatch(help.stdout, /——|—/);

  const badFlag = runCapabilitiesCli(['--no-such-flag', '--json']);
  assert.equal(badFlag.status, 2);
  const badEnv = JSON.parse(badFlag.stdout);
  assert.equal(badEnv.schemaVersion, 1);
  assert.equal(badEnv.ok, false);
  assert.equal(badEnv.exitCode, 2);
  assert.equal(badEnv.command, 'capabilities');
  assert.equal(badEnv.error.code, 'usage.unknown-option');

  const badDomain = runCapabilitiesCli(['--only', 'nonexistent-domain', '--json']);
  assert.equal(badDomain.status, 2);
  const domEnv = JSON.parse(badDomain.stdout);
  assert.equal(domEnv.ok, false);
  assert.equal(domEnv.error.code, 'usage.bad-domain');
});

test('离线默认 --json 输出完整能力与边界结构，且不含本机主目录路径或破折号', () => {
  const r = runCapabilitiesCli(['--json']);
  assert.equal(r.status, 0, r.stderr);
  const envObj = JSON.parse(r.stdout);
  assert.equal(envObj.schemaVersion, 1);
  assert.equal(envObj.ok, true);
  assert.equal(envObj.exitCode, 0);
  assert.equal(envObj.command, 'capabilities');
  assert.deepEqual(envObj.outputs, []);

  const { data } = envObj;
  assert.equal(data.schemaVersion, 1);
  assert.equal(data.root, '.');
  assert.equal(data.probedLoopback, false);
  assert.equal(data.canDo.length, 11);
  assert.equal(data.cannotDo.length, 5);
  assert.equal(
    data.summary.ready + data.summary.partial + data.summary.unavailable,
    data.summary.total,
  );
  assert.equal(data.summary.total, data.canDo.length);

  const presentDomains = new Set(data.canDo.map(item => item.domain));
  for (const d of DOMAINS) assert.ok(presentDomains.has(d), `缺少能力域 ${d}`);

  assert.equal(data.mcp.recommended, 'node tools/mcp/hub.mjs');
  assert.deepEqual(
    data.mcp.servers.map(s => s.name),
    ['beiming', 'beiming-film', 'forma-mcp', 'beiming-api'],
  );

  // 不含破折号、不含本机绝对路径
  assert.doesNotMatch(r.stdout, /——|—/);
  const home = os.homedir();
  if (home && home.length > 3) {
    assert.ok(!r.stdout.includes(home), 'JSON 输出不得泄露本机主目录绝对路径');
  }
});

test('人类可读表格输出与 --only 过滤无破折号且不含本机绝对路径', () => {
  const filtered = runCapabilitiesCli(['--only', 'render,geometry3d', '--json']);
  assert.equal(filtered.status, 0, filtered.stderr);
  const envObj = JSON.parse(filtered.stdout);
  assert.equal(envObj.data.canDo.length, 7);
  assert.ok(envObj.data.canDo.every(item => item.domain === 'render' || item.domain === 'geometry3d'));

  const human = runCapabilitiesCli([]);
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /北冥仓库 · 能力与边界自查/);
  assert.match(human.stdout, /node tools\/mcp\/hub\.mjs/);
  assert.doesNotMatch(human.stdout, /——|—/);
  const home = os.homedir();
  if (home && home.length > 3) {
    assert.ok(!human.stdout.includes(home), '人类输出不得泄露本机主目录绝对路径');
  }
});

test('最小沙盒目录（缺 beiming/ 与 packages/）下 collectCapabilities 安全退化不抛错', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-cap-sandbox-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const data = await collectCapabilities({
    root: tmp,
    env: {},
    probeLoopback: false,
  });

  assert.equal(data.schemaVersion, 1);
  assert.equal(data.root, '.');
  assert.equal(data.canDo.length, 11);
  const forma = data.canDo.find(c => c.id === 'geometry.forma-3d');
  const api = data.canDo.find(c => c.id === 'control.beiming-api');
  assert.equal(forma.status, 'unavailable');
  assert.equal(api.status, 'unavailable');
  const human = formatCapabilitiesHuman(data);
  assert.doesNotMatch(human, /——|—/);
});

test('注入桩验证 ready / partial / unavailable 状态分类', async () => {
  const stubChecks = {
    specLoaded: true,
    node: { status: 'pass', found: '25.6.0' },
    npm: { status: 'pass', found: 'ok' },
    playwright: { status: 'pass', found: '1.63.0' },
    headlessShell: { status: 'pass', found: 'ok' },
    offscreenDeps: { status: 'info', found: 'missing' },
    ffmpeg: { status: 'pass', found: '8.0.1' },
    ffprobe: { status: 'pass', found: '8.0.1' },
    python: { status: 'fail', found: 'missing' },
    raea: { status: 'info', found: 'missing' },
    pathtrace: { status: 'info', found: 'missing' },
    blender: { status: 'pass', found: 'Blender 5.2.3' },
  };
  const data = await collectCapabilities({
    root: ROOT,
    env: {},
    checks: stubChecks,
    probeLoopback: false,
  });
  const byId = new Map(data.canDo.map(item => [item.id, item]));
  assert.equal(byId.get('route.a-webgl').status, 'ready');
  assert.equal(byId.get('route.b-native').status, 'partial');
  assert.equal(byId.get('route.d-pathtrace').status, 'unavailable');
  assert.equal(byId.get('render.offscreen-webgpu').status, 'partial');
  assert.equal(byId.get('audio.deterministic-stack').status, 'partial');
  assert.equal(byId.get('dcc.sync').details.blenderVersion, '5.2.3');
});

test('非回环地址与非 http 协议严格拒探（绝不发起网络请求）', async () => {
  assert.equal(parseLoopbackUrl('http://127.0.0.1:8188', 'http://127.0.0.1:8188').ok, true);
  assert.equal(parseLoopbackUrl('http://localhost:8080', 'http://127.0.0.1:8080').ok, true);
  const v6 = parseLoopbackUrl('http://[::1]:8188', 'http://127.0.0.1:8188');
  assert.equal(v6.ok, true);
  assert.equal(v6.hostname, '::1');
  assert.equal(v6.origin, 'http://[::1]:8188');

  let called = 0;
  const spyProbe = async () => {
    called += 1;
    throw new Error('non-loopback URL must never trigger probeHttp');
  };

  const ext = await probeLoopbackEndpoint('https://example.com', {
    defaultUrl: 'http://127.0.0.1:8188',
    probeHttp: spyProbe,
  });
  assert.equal(ext.probed, false);
  assert.equal(ext.skipped, 'unsupported-protocol');

  const lan = await probeLoopbackEndpoint('http://198.51.100.50:8080', {
    defaultUrl: 'http://127.0.0.1:8080',
    probeHttp: spyProbe,
  });
  assert.equal(lan.probed, false);
  assert.equal(lan.skipped, 'non-loopback');
  assert.equal(called, 0);
});

function runCapabilitiesCliAsync(args, env = process.env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd: ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const out = [];
    const err = [];
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', chunk => err.push(chunk));
    child.once('error', reject);
    child.once('close', status => {
      resolve({
        status,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      });
    });
  });
}

test('密钥零泄漏 + 真实本机回环服务 --probe-loopback 探测不发送令牌', async t => {
  const receivedAuthHeaders = [];
  const server = http.createServer((req, res) => {
    receivedAuthHeaders.push(req.headers.authorization ?? null);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const { port } = server.address();

  const secretToken = 'bma_secret_do_not_leak_98765';
  const secretPass = 'userinfo_pass_must_not_leak';
  const customEnv = {
    ...process.env,
    BEIMING_API_URL: `http://127.0.0.1:${port}`,
    BEIMING_API_TOKEN: secretToken,
    BEIMING_PAINT_LOCAL_URL: `http://user:${secretPass}@127.0.0.1:${port}`,
  };

  const r = await runCapabilitiesCliAsync(['--probe-loopback', '--json'], customEnv);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.stdout.includes(secretToken), 'stdout 不得泄露 BEIMING_API_TOKEN');
  assert.ok(!r.stderr.includes(secretToken), 'stderr 不得泄露 BEIMING_API_TOKEN');
  assert.ok(!r.stdout.includes(secretPass), 'stdout 不得泄露 URL 中的口令');
  assert.ok(!r.stderr.includes(secretPass), 'stderr 不得泄露 URL 中的口令');
  assert.ok(receivedAuthHeaders.length >= 2);
  assert.ok(receivedAuthHeaders.every(h => h === null), '回环探测不得附带 Authorization 头');

  const { data } = JSON.parse(r.stdout);
  assert.equal(data.probedLoopback, true);
  const apiCap = data.canDo.find(c => c.id === 'control.beiming-api');
  const paintCap = data.canDo.find(c => c.id === 'paint.multiview');
  assert.equal(apiCap.details.apiTokenConfigured, true);
  assert.equal(apiCap.details.loopbackProbe.reachable, true);
  assert.equal(apiCap.details.loopbackProbe.statusCode, 200);
  assert.equal(paintCap.details.loopbackProbe.reachable, true);
  assert.equal(paintCap.details.loopbackProbe.endpoint, `http://127.0.0.1:${port}`);
});
