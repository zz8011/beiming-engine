// AI 生成内容标识：无。
// CLI / stdio MCP / HTTP 的真实进程、流、安全沙箱与 socket 集成测试。
// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runCli } from './cli.mjs';
import { createMcpServer, runStdioMcp } from './mcp.mjs';
import { createCoreHttpServer } from './http-compat.mjs';
import { estimateTokens, fitEnvelope, formatToolErrorEnvelope, wrapCoreError } from './errors-helper.mjs';
import { CoreError } from '../kernel/errors.mjs';
import { createRenderBackendRegistry, validateRenderBackend } from '../kernel/spi.mjs';

export const BEIMING_TEST_SERIAL = 'P2-8 asserts graceful server.close() wall-clock upper bound after body-limit rejection';

const root = fileURLToPath(new URL('../..', import.meta.url));
const cli = path.join(root, 'core/api/cli.mjs');
const spec = {
  irVersion: '1.0', seed: 3, output: { size: [16, 16], fps: '24/1', frames: 4 },
  shots: [{ id: 's', in: 0, out: 4, backend: 'page', module: 'memory.mjs', colorRef: 'srgb' }],
};

function createTestRegistry(onFrame = () => {}) {
  const backend = validateRenderBackend({
    id: 'page', deviceClass: 'cpu',
    async open(shot) {
      return {
        async renderFrame(frame) {
          await onFrame(frame, shot);
          const w = shot.output.size[0], h = shot.output.size[1];
          const pixels = new Uint8Array(w * h * 4);
          for (let i = 0; i < pixels.length; i += 4) {
            pixels[i] = (40 + frame * 10 + (shot.seed ?? 0)) & 0xff;
            pixels[i + 1] = 100;
            pixels[i + 2] = 160;
            pixels[i + 3] = 255;
          }
          return { frame, width: w, height: h, colorSpace: 'srgb', format: 'rgba8', pixels };
        },
        async close() {},
      };
    },
  });
  return createRenderBackendRegistry({ backends: [backend] });
}

/**
 * 按 POSIX 规则切分 repro.sh 末行（只认单引号 / 双引号 / 反斜杠转义，不做变量展开）。
 * 与 core/foundation/repro.mjs 的 shellQuote 互逆：单引号内的 `'` 被写成 `'\''`。
 */
function tokenizeReproExecLine(execLine) {
  const tokens = [];
  let current = null;
  const push = () => { if (current !== null) { tokens.push(current); current = null; } };
  for (let i = 0; i < execLine.length; i += 1) {
    const char = execLine[i];
    if (char === '\\') {
      if (i + 1 >= execLine.length) throw new Error('repro.sh 末行以未闭合的反斜杠结尾');
      current = (current ?? '') + execLine[i + 1];
      i += 1;
    } else if (char === "'") {
      const end = execLine.indexOf("'", i + 1);
      if (end < 0) throw new Error('repro.sh 末行有未闭合的单引号');
      current = (current ?? '') + execLine.slice(i + 1, end);
      i = end;
    } else if (char === '"') {
      let chunk = '';
      for (i += 1; i < execLine.length && execLine[i] !== '"'; i += 1) {
        if (execLine[i] === '\\' && i + 1 < execLine.length) i += 1;
        chunk += execLine[i];
      }
      if (execLine[i] !== '"') throw new Error('repro.sh 末行有未闭合的双引号');
      current = (current ?? '') + chunk;
    } else if (/\s/.test(char)) {
      push();
    } else {
      current = (current ?? '') + char;
    }
  }
  push();
  return tokens;
}

/**
 * 把 repro.sh 末行解析成可直接交给 `node` 的参数数组（首项为仓根下的 CLI 绝对路径）。
 * 支持两种格式：
 *   新：exec 'sh' '-c' 'CLI="${BEIMING_ROOT:-.}/$0"; exec node "$CLI" "$@"' 'core/api/cli.mjs' ...rest
 *   旧：exec 'node' 'core/api/cli.mjs' ...rest
 * 认不出的格式一律抛错，绝不猜（Windows 重放依赖它，不能退化成 `node <root>/-c`）。
 */
export function extractReproNodeArgs(execLine, repoRoot) {
  const tokens = tokenizeReproExecLine(String(execLine).trim());
  if (tokens[0] !== 'exec') throw new Error(`repro.sh 末行必须以 exec 开头：${execLine}`);
  const argv = tokens.slice(1);
  let cliRel;
  let rest;
  if (argv[0] === 'sh' && argv[1] === '-c') {
    const resolver = argv[2];
    if (typeof resolver !== 'string' || !resolver.includes('$0') || !/\bnode\b/.test(resolver)) {
      throw new Error(`repro.sh 的 sh -c 解析式无法识别：${execLine}`);
    }
    [cliRel, ...rest] = argv.slice(3);
  } else if (argv[0] === 'node') {
    [cliRel, ...rest] = argv.slice(1);
  } else {
    throw new Error(`repro.sh 末行不是 sh -c 或 node 重放格式：${execLine}`);
  }
  if (!cliRel) throw new Error(`repro.sh 末行缺少 CLI 相对路径：${execLine}`);
  return [path.join(repoRoot, cliRel), ...rest];
}

function runSubprocess(args, input = '', cwd = root) {
  return spawnSync(process.execPath, [cli, ...args], { cwd, input, encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '0' } });
}

async function runCliMem(args, stdinText = '', extraIo = {}) {
  let stdout = '', stderr = '';
  const input = Readable.from([stdinText]);
  const output = new Writable({ write(chunk, _enc, cb) { stdout += chunk.toString('utf8'); cb(); } });
  const error = new Writable({ write(chunk, _enc, cb) { stderr += chunk.toString('utf8'); cb(); } });
  const code = await runCli(args, { input, output, error, ...extraIo });
  return { code, stdout, stderr };
}

function requestFrame(method, id, params) {
  return { jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) };
}

async function mcpSubprocess(messages) {
  const child = spawn(process.execPath, [cli, 'mcp'], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.stdin.end(`${messages.map((m) => (typeof m === 'string' ? m : JSON.stringify(m))).join('\n')}\n`);
  const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
  return { code, stdout, stderr, frames: stdout.trim().split('\n').filter(Boolean).map(JSON.parse) };
}

async function mcpStream(chunks, opts = {}) {
  let stdout = '';
  const input = Readable.from(chunks);
  const output = new Writable({ write(chunk, _enc, cb) { stdout += chunk.toString('utf8'); cb(); } });
  await runStdioMcp({ input, output, ...opts });
  return { stdout, frames: stdout.trim().split('\n').filter(Boolean).map(JSON.parse) };
}

async function listen(t, opts = {}) {
  const server = createCoreHttpServer(opts);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise((resolve, reject) => {
    if (!server.listening) return resolve();
    server.close((error) => (error ? reject(error) : resolve()));
  }));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

async function post(base, verb, body, token) {
  const response = await fetch(`${base}/v1/${verb}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

test('P1-4a + P1-4e CLI 管道 compile->preview->render->inspect(.json)->diff 保留 plan/job 且检出 paramDiff', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bm-cli-pipe-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const backendRegistry = createTestRegistry();

  // 子进程 compile 保留 plan 且零 ExperimentalWarning
  const compiledSub = runSubprocess(['compile', '--json'], JSON.stringify(spec));
  assert.equal(compiledSub.status, 0, compiledSub.stderr);
  assert.doesNotMatch(compiledSub.stdout, /ExperimentalWarning/);
  const c1 = JSON.parse(compiledSub.stdout);
  assert.equal(c1.ok, true);
  assert.equal(c1.plan.seed, 3);

  // 注入测试后端验证完整 CLI 5 动词管道
  const p1Res = await runCliMem(['preview', '--json', '--frames', '2', '--scale', '0.5'], compiledSub.stdout, { backendRegistry });
  assert.equal(p1Res.code, 0, p1Res.stderr);
  const p1 = JSON.parse(p1Res.stdout);
  assert.ok(p1.plan && p1.job, 'wire 必须保留 plan 与 job');

  const p2Res = await runCliMem(['preview', '--json', '--frames', '2', '--scale', '0.5'], JSON.stringify({ ...spec, seed: 9 }), { backendRegistry });
  assert.equal(p2Res.code, 0);
  const p2 = JSON.parse(p2Res.stdout);

  const diffRes = await runCliMem(['diff', '--json'], JSON.stringify({ runA: p1, runB: p2 }));
  assert.equal(diffRes.code, 0);
  const diffOut = JSON.parse(diffRes.stdout);
  assert.ok(diffOut.paramDiff.some((entry) => entry.path === '/seed'), 'CLI diff 必须检出真实 paramDiff');

  // inspect --input <file.json> 读取 JSON 运行结果
  const runJsonPath = path.join(dir, 'run-result.json');
  await fs.writeFile(runJsonPath, JSON.stringify(p1));
  const inspRes = runSubprocess(['inspect', '--json', '--input', runJsonPath]);
  assert.equal(inspRes.status, 0, inspRes.stderr);
  assert.equal(JSON.parse(inspRes.stdout).specs.frames, 4);
});

test('P1-4b + P3-1 + P1-2 CLI 退出码：未知 --flag、无参 --json、顶层非对象、缺后端 exit 3', () => {
  const unknownFlag = runSubprocess(['compile', '--bogus', '--json'], JSON.stringify(spec));
  assert.equal(unknownFlag.status, 2);
  assert.equal(JSON.parse(unknownFlag.stdout).errors[0].code, 'INVALID_ARGUMENT');

  const noVerbJson = runSubprocess(['--json']);
  assert.equal(noVerbJson.status, 2);
  assert.equal(JSON.parse(noVerbJson.stdout).errors[0].code, 'INVALID_ARGUMENT');

  const helpJson = runSubprocess(['--help', '--json']);
  assert.equal(helpJson.status, 0);
  assert.equal(JSON.parse(helpJson.stdout).ok, true);

  for (const raw of ['null', '[]', '123', '"hi"']) {
    const bad = runSubprocess(['compile', '--json'], raw);
    assert.equal(bad.status, 2);
    assert.equal(JSON.parse(bad.stdout).errors[0].code, 'INVALID_ARGUMENT');
  }

  // 默认 CLI 无假 page 桩，preview 返 exit 3 ENV_BACKEND_MISSING
  const missingBackend = runSubprocess(['preview', '--json'], JSON.stringify(spec));
  assert.equal(missingBackend.status, 3, missingBackend.stderr);
  assert.equal(JSON.parse(missingBackend.stdout).errors[0].code, 'ENV_BACKEND_MISSING');

  const malformed = runSubprocess(['compile', '--json'], '{');
  assert.equal(malformed.status, 2);
  assert.equal(JSON.parse(malformed.stdout).errors[0].code, 'INVALID_JSON');
});

test('P1-7 + P0-1 stdio MCP：StringDecoder 跨 chunk 中文零乱码、所有无 id 通知静默消费、白名单/沙箱隔离', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bm-mcp-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  // 1) 子进程完整会话 + 任意无 id notification（notifications/cancelled 等）静默消费不报 -32601
  const sub = await mcpSubprocess([
    requestFrame('initialize', 1, { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } }),
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 99 } },
    { jsonrpc: '2.0', method: 'notifications/custom_event' },
    requestFrame('ping', 2),
    requestFrame('tools/list', 3),
    requestFrame('tools/call', 4, { name: 'compile', arguments: { spec } }),
    requestFrame('tools/call', 5, { name: 'preview', arguments: { spec } }), // 默认缺后端 -> ENV_BACKEND_MISSING
    requestFrame('tools/call', 6, { name: 'compile', arguments: { spec, runDir: dir } }), // 禁传 runDir -> PERMISSION_DENIED
    requestFrame('tools/call', 7, { name: 'inspect', arguments: { target: '/etc/hosts' } }), // 无 sandboxRoot 禁读路径
    requestFrame('tools/call', 8, { name: 'compile', arguments: null }), // 非对象 -> INVALID_ARGUMENT
    requestFrame('tools/call', 9, { name: 'not-a-tool', arguments: {} }),
    requestFrame('not/a-method', 10),
    '{bad json',
  ]);
  assert.equal(sub.code, 0, sub.stderr);
  assert.doesNotMatch(sub.stdout, /ExperimentalWarning/);
  const byId = new Map(sub.frames.map((f) => [f.id, f]));
  assert.equal(sub.frames.length, 11, '3 条无 id 通知均不应产生任何响应');
  assert.deepEqual(byId.get(3).result.tools.map((tool) => tool.name), ['compile', 'preview', 'render', 'inspect', 'diff']);
  assert.equal(JSON.parse(byId.get(4).result.content[0].text).ok, true);
  assert.equal(JSON.parse(byId.get(5).result.content[0].text).errors[0].code, 'ENV_BACKEND_MISSING');
  assert.equal(JSON.parse(byId.get(6).result.content[0].text).errors[0].code, 'PERMISSION_DENIED');
  assert.equal(JSON.parse(byId.get(7).result.content[0].text).errors[0].code, 'PERMISSION_DENIED');
  assert.equal(JSON.parse(byId.get(8).result.content[0].text).errors[0].code, 'INVALID_ARGUMENT');
  assert.equal(byId.get(9).error.code, -32602);
  assert.equal(byId.get(10).error.code, -32601);
  assert.equal(sub.frames.find((f) => f.id === null).error.code, -32700);

  // 2) 跨 chunk 单字节切片 UTF-8 多字节中文（中国.mjs / 中文测试）零截断乱码
  const zhSpec = { ...spec, id: '中文测试', shots: [{ ...spec.shots[0], module: '中国.mjs' }] };
  const rawLine = Buffer.from(`${JSON.stringify(requestFrame('tools/call', 1, { name: 'compile', arguments: { spec: zhSpec } }))}\n`, 'utf8');
  const byteChunks = Array.from(rawLine, (b) => Buffer.from([b]));
  const streamed = await mcpStream(byteChunks);
  const compiled = JSON.parse(streamed.frames[0].result.content[0].text);
  assert.equal(compiled.ok, true);
  assert.equal(compiled.plan.id, '中文测试');
  assert.equal(compiled.plan.shots[0].module, '中国.mjs');
});

test('P1-4c + P3-3 HTTP Bearer：401 AUTH_MISSING / 401 AUTH_INVALID_TOKEN / 403 AUTH_SCOPE_DENIED（无前导空格）', async (t) => {
  const { base } = await listen(t, { authToken: 'fixture-token', requiredScopes: ['render'] });
  const missing = await post(base, 'compile', { spec });
  assert.equal(missing.status, 401);
  assert.equal(missing.body.errors[0].code, 'AUTH_MISSING');

  const wrong = await post(base, 'compile', { spec }, 'wrong');
  assert.equal(wrong.status, 401, 'AUTH_INVALID_TOKEN 必须遵循 CANONICAL_ERROR_TABLE 返 401');
  assert.equal(wrong.body.errors[0].code, 'AUTH_INVALID_TOKEN');

  const denied = await post(base, 'compile', { spec }, 'fixture-token');
  assert.equal(denied.status, 403);
  assert.equal(denied.body.errors[0].code, 'AUTH_SCOPE_DENIED');
  assert.equal(denied.body.errors[0].expected, 'scopes: render');
  for (const res of [missing, wrong, denied]) {
    assert.equal(res.body.errors[0].legacyCode, 'auth.policy-denied');
  }
});

test('P0-1 + P1-4d HTTP 沙箱隔离（防 .. / 绝对路径 / symlink 逃逸 / 404 NOT_FOUND）与 1080p preview->diff 闭环', async (t) => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'bm-sandbox-'));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'bm-outside-'));
  t.after(async () => {
    await fs.rm(sandbox, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  });
  const box = (type, size = 16) => { const b = Buffer.alloc(size); b.writeUInt32BE(size, 0); b.write(type, 4); return b; };
  const insideMp4 = path.join(sandbox, 'ok.mp4');
  const outsideMp4 = path.join(outside, 'secret.mp4');
  await fs.writeFile(insideMp4, Buffer.concat([box('ftyp'), box('moov'), box('mdat')]));
  await fs.writeFile(outsideMp4, Buffer.concat([box('ftyp'), box('moov'), box('mdat')]));

  // 无 sandboxRoot：拒绝裸文件路径、spec.audio.tracks 宿主机路径与所有内部受控键
  const { base: noSandbox } = await listen(t, { backendRegistry: createTestRegistry() });
  assert.equal((await post(noSandbox, 'inspect', { target: insideMp4 })).status, 403);
  assert.equal((await post(noSandbox, 'render', { spec, out: path.join(sandbox, 'a.rgba') })).status, 403);
  const trackEscapeSpec = { ...spec, audio: { mode: 'track', tracks: [{ path: outsideMp4 }] } };
  assert.equal((await post(noSandbox, 'render', { spec: trackEscapeSpec })).status, 403);
  for (const key of ['runDir', 'runId', 'argv', 'backendRegistry', 'jobStore', 'onPacket', 'muxFn']) {
    const blocked = await post(noSandbox, 'compile', { spec, [key]: 'evil' });
    assert.equal(blocked.status, 403, `应拦截内部键 ${key}`);
    assert.equal(blocked.body.errors[0].code, 'PERMISSION_DENIED');
  }

  // 有 sandboxRoot：允许沙箱内读取/写入，拦截 .. / 绝对逃逸 / symlink 逃逸，不存在文件返 404 NOT_FOUND
  const { base } = await listen(t, { sandboxRoot: sandbox, backendRegistry: createTestRegistry() });
  const okRead = await post(base, 'inspect', { target: 'ok.mp4' });
  assert.equal(okRead.status, 200);
  assert.equal(okRead.body.specs.faststart, true);

  const notFoundRes = await post(base, 'inspect', { target: 'nope.mp4' });
  assert.equal(notFoundRes.status, 404);
  assert.equal(notFoundRes.body.errors[0].code, 'NOT_FOUND');

  assert.equal((await post(base, 'inspect', { target: '../outside.mp4' })).status, 403);
  assert.equal((await post(base, 'inspect', { target: outsideMp4 })).status, 403);
  assert.equal((await post(base, 'render', { spec, out: '../escape.rgba' })).status, 403);

  if (process.platform !== 'win32') {
    const linkFile = path.join(sandbox, 'link.mp4');
    await fs.symlink(outsideMp4, linkFile);
    assert.equal((await post(base, 'inspect', { target: 'link.mp4' })).status, 403);
    const linkDir = path.join(sandbox, 'linkdir');
    await fs.symlink(outside, linkDir);
    assert.equal((await post(base, 'render', { spec, out: 'linkdir/pwn.rgba' })).status, 403);
  }

  const okWrite = await post(base, 'render', { spec, out: 'out.rgba' });
  assert.equal(okWrite.status, 200);
  assert.equal((await fs.stat(path.join(sandbox, 'out.rgba'))).size, 4 * 16 * 16 * 4);

  // P1-4d: 1080p 4 帧 HTTP preview 输出直接送 POST /v1/diff 返 200 ok:true
  const hdSpec = { ...spec, output: { size: [1920, 1080], fps: '24/1', frames: 8 }, shots: [{ ...spec.shots[0], out: 8, seed: 3 }] };
  const hdSpecB = { ...hdSpec, seed: 4, shots: [{ ...spec.shots[0], out: 8, seed: 4 }] };
  const prevA = await post(base, 'preview', { spec: hdSpec, frames: 4, scale: 0.25 });
  const prevB = await post(base, 'preview', { spec: hdSpecB, frames: 4, scale: 0.25 });
  assert.equal(prevA.status, 200);
  assert.equal(prevB.status, 200);
  const diffRes = await post(base, 'diff', { runA: prevA.body, runB: prevB.body });
  assert.equal(diffRes.status, 200);
  assert.equal(diffRes.body.ok, true);
  assert.ok(diffRes.body.paramDiff.some((c) => c.path === '/seed'));
  assert.ok(diffRes.body.changedRanges.length > 0);

  // includePixels: true 携带紧凑 base64 像素，/v1/diff 计算精确有限 PSNR/SSIM
  const pxA = await post(base, 'preview', { spec, frames: 2, scale: 0.5, includePixels: true });
  const pxB = await post(base, 'preview', { spec: { ...spec, shots: [{ ...spec.shots[0], seed: 9 }] }, frames: 2, scale: 0.5, includePixels: true });
  assert.equal(pxA.status, 200);
  assert.equal(typeof pxA.body.frames[0].pixelsBase64, 'string');
  const pxDiff = await post(base, 'diff', { a: pxA.body, b: pxB.body });
  assert.equal(pxDiff.status, 200);
  assert.equal(pxDiff.body.frames[0].identical, false);
  assert.ok(pxDiff.body.frames[0].psnr > 0 && Number.isFinite(pxDiff.body.frames[0].psnr));
});

test('P1-4b + P1-5 + P2-8 HTTP 非对象返 400 无 repro、真实内部崩 500 单点 repro、超限请求体优雅关闭不挂起', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bm-http-'));
  const logs = [];
  const sink = { write: (line) => logs.push(line) };
  const crashingRegistry = createTestRegistry((frame) => {
    if (frame === 1) throw new TypeError('injected internal boom');
  });
  const { server, base } = await listen(t, {
    runDir: dir, logSink: sink, bodyLimit: 512, backendRegistry: crashingRegistry,
    pullLeaseHandler: (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ protocol: 'pull-lease/0.1', path: req.url }));
    },
  });
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  // pull-lease/0.1 与 health 兼容保持
  const health = await fetch(`${base}/v1/health`).then((r) => r.json());
  assert.deepEqual(health.verbs, ['compile', 'preview', 'render', 'inspect', 'diff']);
  const legacy = await fetch(`${base}/pull-lease/v0.1/jobs`).then((r) => r.json());
  assert.equal(legacy.protocol, 'pull-lease/0.1');

  // 顶层 null / [] / 123 均返 400 INVALID_ARGUMENT，且绝不写 repro/
  for (const bad of [null, [], 123, 'str']) {
    const res = await post(base, 'compile', bad);
    assert.equal(res.status, 400);
    assert.equal(res.body.errors[0].code, 'INVALID_ARGUMENT');
  }
  await assert.rejects(() => fs.stat(path.join(dir, 'runs')), { code: 'ENOENT' });

  // 真实注入内部崩溃 -> 500 INTERNAL_BUG + NDJSON 堆栈 + 单点 1 份 repro/
  const failure = await post(base, 'render', { spec });
  assert.equal(failure.status, 500);
  assert.equal(failure.body.errors[0].code, 'INTERNAL_BUG');
  assert.notEqual(failure.body.errors[0].legacyCode, 'usage.bad-argument');
  const runId = failure.body.runId;
  const records = logs.map(JSON.parse);
  assert.ok(records.some((r) => r.runId === runId && r.code === 'INTERNAL_BUG' && /injected internal boom/.test(r.stack)));
  assert.deepEqual(await fs.readdir(path.join(dir, 'runs')), [runId]);
  const repro = path.join(dir, 'runs', runId, 'repro');
  const reproScript = path.join(repro, 'repro.sh');
  assert.equal((await fs.stat(reproScript)).isFile(), true);
  const reproText = await fs.readFile(reproScript, 'utf8');
  assert.ok(!reproText.includes(root) && !reproText.includes(dir), 'HTTP repro.sh 不得含宿主机绝对路径');
  assert.match(reproText, /core\/api\/cli\.mjs' 'render' '--input' 'runs\/.*\/repro\/ir\.json' '--json'/);
  assert.match(await fs.readFile(path.join(repro, 'trace.ndjson'), 'utf8'), /injected internal boom/);
  // 真实执行 HTTP 生成的 repro.sh，验证从 ir.json 重放
  const execLine = reproText.trimEnd().split('\n').at(-1);
  // 所有平台都断言真实生成的末行能被解析器还原（否则只在 Windows 才会炸，本机测不到）。
  assert.deepEqual(extractReproNodeArgs(execLine, root), [
    path.join(root, 'core/api/cli.mjs'), 'render', '--input', `runs/${runId}/repro/ir.json`, '--json',
  ]);
  let httpReplay;
  if (process.platform === 'win32') {
    httpReplay = spawnSync(process.execPath, extractReproNodeArgs(execLine, root), { cwd: dir, encoding: 'utf8' });
  } else {
    await fs.symlink(path.join(root, 'core'), path.join(dir, 'core'));
    httpReplay = spawnSync('sh', [reproScript], { encoding: 'utf8' });
  }
  assert.equal(JSON.parse(httpReplay.stdout).errors[0].code, 'ENV_BACKEND_MISSING');

  // P2-8: 超限 chunked 流式请求体返 400 且 Connection: close，server.close() 迅速完成不挂起
  const overLimit = await new Promise((resolve, reject) => {
    const req = http.request(`${base}/v1/compile`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' },
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, connection: res.headers.connection, body: JSON.parse(data) }));
    });
    req.on('error', (err) => {
      if (err.code !== 'ECONNRESET' && err.code !== 'EPIPE') reject(err);
    });
    req.write(`{"padding":"${'x'.repeat(2048)}"}`);
    req.end();
  });
  assert.equal(overLimit.status, 400);
  assert.equal(overLimit.connection, 'close');
  assert.equal(overLimit.body.errors[0].code, 'INVALID_ARGUMENT');

  const closeStart = performance.now();
  await new Promise((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  assert.ok(performance.now() - closeStart < 500, '超限后 server.close() 必须立即完成');
});

test('R1 repro.sh 末行解析：新 sh -c 包装与旧 exec node 两种格式在所有平台都还原成同一组 node 参数', () => {
  const expected = [
    path.join(root, 'core/api/cli.mjs'), 'render', '--input', 'runs/r1/repro/ir.json', '--json',
  ];
  const resolver = 'CLI="${BEIMING_ROOT:-.}/$0"; exec node "$CLI" "$@"';
  const newFormat = `exec 'sh' '-c' '${resolver}' 'core/api/cli.mjs' 'render' '--input' 'runs/r1/repro/ir.json' '--json'`;
  assert.deepEqual(extractReproNodeArgs(newFormat, root), expected);
  // 旧格式（repro-helper 改用 sh -c 之前）继续可用
  const legacy = `exec 'node' 'core/api/cli.mjs' 'render' '--input' 'runs/r1/repro/ir.json' '--json'`;
  assert.deepEqual(extractReproNodeArgs(legacy, root), expected);
  // shellQuote 的 '\'' 转义不破坏分词
  const escaped = `exec 'node' 'core/api/cli.mjs' 'inspect' '--input' 'runs/it'\\''s/repro/ir.json' '--json'`;
  assert.deepEqual(extractReproNodeArgs(escaped, root), [
    path.join(root, 'core/api/cli.mjs'), 'inspect', '--input', "runs/it's/repro/ir.json", '--json',
  ]);
  // 认不出的格式必须抛错，绝不猜（否则 Windows 上会退化成 node <root>/-c）
  assert.throws(() => extractReproNodeArgs(`exec 'sh' '-c' 'echo hi' 'core/api/cli.mjs'`, root), /无法识别/);
  assert.throws(() => extractReproNodeArgs(`exec 'python' 'core/api/cli.mjs'`, root), /sh -c 或 node/);
  assert.throws(() => extractReproNodeArgs(`exec 'node'`, root), /缺少 CLI/);
  assert.throws(() => extractReproNodeArgs(`'node' 'core/api/cli.mjs'`, root), /exec 开头/);
});

test('T1.2 MCP tools/call 错误返结构化 envelope/0.1 + isError:true，fitEnvelope 压至 400 tok 仍完整保留 data.refusalKeep', async () => {
  const mcp = createMcpServer({ runId: 'run_t12_mcp', envelopeTokenLimit: 400 });

  // 1) 参数非法与缺后端均输出 envelope/0.1 + isError:true
  const badArgs = await mcp.handleMessage(requestFrame('tools/call', 11, { name: 'compile', arguments: null }));
  assert.equal(badArgs.result.isError, true);
  const badEnv = JSON.parse(badArgs.result.content[0].text);
  assert.equal(badEnv.format, 'envelope/0.1');
  assert.equal(badEnv.ok, false);
  assert.equal(badEnv.exitCode, 2);
  assert.equal(badEnv.error.code, 'INVALID_ARGUMENT');
  assert.equal(badEnv.errors[0].code, 'INVALID_ARGUMENT');

  // 2) 非前缀族规范码经 wrapCoreError / MCP 绝不回落 INTERNAL_BUG，并保留 refusalKeep
  for (const [code, expectedExit] of [
    ['INVALID_SHADOWED_PARAM', 4],
    ['INVALID_UNKNOWN_ASSET_REF', 4],
    ['AUTH_SPEND_APPROVAL_REQUIRED', 4],
    ['CAPABILITY_UNSUPPORTED', 4],
    ['ENV_BACKEND_UNAVAILABLE', 3],
  ]) {
    const err = Object.assign(new Error(`refused: ${code}`), {
      code,
      refusalKeep: { reason: code, action: 'use-human-cli' },
    });
    const wrapped = wrapCoreError(err, '/tools/compile', 'ok');
    assert.equal(wrapped.code, code);
    assert.equal(wrapped.exitCode, expectedExit);
    const env = formatToolErrorEnvelope('run_t12_refusal', wrapped);
    assert.equal(env.format, 'envelope/0.1');
    assert.equal(env.exitCode, expectedExit);
    assert.deepEqual(env.data.refusalKeep, { reason: code, action: 'use-human-cli' });
  }

  // 3) fitEnvelope 压包至 400 tok 时完整保留 data.refusalKeep（≤ 160 tok）
  const refusalKeep = {
    code: 'AUTH_SPEND_APPROVAL_REQUIRED',
    command: 'npm run film -- paint-approve films/demo plan-1 --quote "..."',
    alternatives: ['procedural', 'local-cache'],
  };
  assert.ok(estimateTokens(refusalKeep) <= 160);
  const bloated = {
    ...formatToolErrorEnvelope('run_t12_fit', new CoreError({ code: 'AUTH_SPEND_APPROVAL_REQUIRED', message: '需要人工审批' })),
    data: {
      refusalKeep,
      items: Array.from({ length: 120 }, (_, i) => ({ id: i, detail: 'x'.repeat(60) })),
      verboseNote: 'y'.repeat(1200),
    },
    diagnostics: Array.from({ length: 20 }, (_, i) => ({ code: 'auth.spend-approval-required', layer: 'L1', severity: 'warning', message: `warn-${i}-${'z'.repeat(80)}` })),
  };
  assert.ok(estimateTokens(bloated) > 1000);
  const fitted = fitEnvelope(bloated, 400);
  assert.ok(estimateTokens(fitted) <= 400, `期望 <= 400 tok，实际 ${estimateTokens(fitted)}`);
  assert.equal(fitted.data.truncated, true);
  assert.deepEqual(fitted.data.refusalKeep, refusalKeep);

  // 4) 超长 refusalKeep（> 160 tok）硬上限收敛到 ≤ 160 tok
  const oversized = {
    format: 'envelope/0.1',
    ok: false,
    exitCode: 4,
    error: { code: 'CAPABILITY_UNSUPPORTED', message: 'unsupported' },
    outputs: [],
    data: { refusalKeep: { note: '超长拒答说明'.repeat(120) } },
    diagnostics: [],
    next: [],
  };
  const clamped = fitEnvelope(oversized, 400);
  assert.ok(estimateTokens(clamped.data.refusalKeep) <= 160);
  assert.ok(estimateTokens(clamped) <= 400);
});
