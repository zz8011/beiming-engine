// AI 生成内容标识：无。
// CLI / stdio MCP / HTTP 的真实进程、流与 socket 集成测试。
// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createCoreHttpServer } from './http-compat.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const cli = path.join(root, 'core/api/cli.mjs');
const spec = { irVersion: '1.0', seed: 3, output: { size: [16, 16], fps: '24/1', frames: 4 },
  shots: [{ id: 's', in: 0, out: 4, backend: 'page', module: 'memory.mjs', colorRef: 'srgb' }] };
function run(args, input = '', cwd = root) { return spawnSync(process.execPath, [cli, ...args], { cwd, input, encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '0' } }); }
function requestFrame(method, id, params) { return { jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) }; }
async function mcpSession(messages) {
  const child = spawn(process.execPath, [cli, 'mcp'], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '', stderr = ''; child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
  child.stdin.end(messages.map(message => typeof message === 'string' ? message : JSON.stringify(message)).join('\n') + '\n');
  const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
  return { code, stdout, stderr, frames: stdout.trim().split('\n').filter(Boolean).map(JSON.parse) };
}
async function listen(t, opts = {}) {
  const server = createCoreHttpServer(opts);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  return `http://127.0.0.1:${server.address().port}`;
}
async function post(base, verb, body, token) {
  const response = await fetch(`${base}/v1/${verb}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}

test('CLI 子进程：compile/preview/render/inspect/diff 同构，stdout 零 ExperimentalWarning', () => {
  const compiled = run(['compile', '--json'], JSON.stringify(spec));
  assert.equal(compiled.status, 0, compiled.stderr); assert.doesNotMatch(compiled.stdout, /ExperimentalWarning/);
  assert.equal(JSON.parse(compiled.stdout).ok, true);
  for (const [verb, body, extra = []] of [
    ['preview', spec, ['--frames', '2', '--scale', '0.5']], ['render', spec],
    ['inspect', { target: { frames: [], plan: spec } }], ['diff', { runA: { frames: [] }, runB: { frames: [] } }],
  ]) {
    const result = run([verb, '--json', ...extra], JSON.stringify(body));
    assert.equal(result.status, 0, `${verb}: ${result.stderr}`); assert.doesNotMatch(result.stdout, /ExperimentalWarning/);
    assert.equal(JSON.parse(result.stdout).ok, true);
  }
});

test('CLI 精准退出码与 5 要素信封：2 / 3 / 1，帮助为 0', async t => {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'bm-cli-')); t.after(() => fs.rm(scratch, { recursive: true, force: true }));
  const invalid = run(['compile', '--json'], JSON.stringify({ ...spec, unknown: true }));
  assert.equal(invalid.status, 2); const envelope = JSON.parse(invalid.stdout);
  assert.equal(envelope.errors[0].code, 'UNKNOWN_FIELD'); assert.equal(envelope.errors[0].legacyCode, 'usage.bad-argument');
  for (const key of ['path', 'received', 'expected', 'fix', 'minimalExample']) assert.ok(Object.hasOwn(envelope.errors[0], key));
  const env = run(['preview', '--json'], JSON.stringify({ ...spec, shots: [{ ...spec.shots[0], backend: 'webgpu' }] }), scratch);
  assert.equal(env.status, 3, env.stderr); assert.equal(JSON.parse(env.stdout).errors[0].code, 'ENV_BACKEND_MISSING');
  const malformed = run(['compile', '--json'], '{'); assert.equal(malformed.status, 2); assert.equal(JSON.parse(malformed.stdout).errors[0].code, 'INVALID_JSON');
  const help = run(['--help']); assert.equal(help.status, 0); assert.match(help.stdout, /compile\|preview\|render\|inspect\|diff\|mcp/);
});

test('stdio MCP 完整会话：initialize/list 恰 5 工具、逐一调通、业务 isError 与 JSON-RPC 错误码', async () => {
  const messages = [requestFrame('initialize', 1, { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } }),
    { jsonrpc: '2.0', method: 'notifications/initialized' }, requestFrame('ping', 2), requestFrame('tools/list', 3),
    requestFrame('tools/call', 4, { name: 'compile', arguments: { spec } }),
    requestFrame('tools/call', 5, { name: 'preview', arguments: { spec, frames: 2, scale: 0.5 } }),
    requestFrame('tools/call', 6, { name: 'render', arguments: { spec } }),
    requestFrame('tools/call', 7, { name: 'inspect', arguments: { target: { frames: [], plan: spec } } }),
    requestFrame('tools/call', 8, { name: 'diff', arguments: { runA: { frames: [] }, runB: { frames: [] } } }),
    requestFrame('tools/call', 9, { name: 'compile', arguments: { spec: { ...spec, typo: true } } }),
    requestFrame('tools/call', 10, { name: 'not-a-tool', arguments: {} }), requestFrame('not/a-method', 11), '{bad json'];
  const session = await mcpSession(messages);
  assert.equal(session.code, 0, session.stderr); assert.doesNotMatch(session.stdout, /ExperimentalWarning/);
  const byId = new Map(session.frames.map(frame => [frame.id, frame]));
  assert.equal(byId.get(1).result.serverInfo.name, 'beiming'); assert.deepEqual(byId.get(2).result, {});
  assert.deepEqual(byId.get(3).result.tools.map(tool => tool.name), ['compile', 'preview', 'render', 'inspect', 'diff']);
  for (const tool of byId.get(3).result.tools) { assert.ok(tool.description); assert.equal(tool.inputSchema.type, 'object'); }
  for (const id of [4, 5, 6, 7, 8]) {
    const result = byId.get(id).result; assert.notEqual(result.isError, true, `tool id=${id}`);
    assert.equal(JSON.parse(result.content[0].text).ok, true);
  }
  const bad = byId.get(9).result; assert.equal(bad.isError, true);
  const envelope = JSON.parse(bad.content[0].text); assert.equal(envelope.errors[0].code, 'UNKNOWN_FIELD'); assert.equal(envelope.errors[0].legacyCode, 'usage.bad-argument');
  assert.equal(byId.get(10).error.code, -32602); assert.equal(byId.get(11).error.code, -32601);
  assert.equal(session.frames.find(frame => frame.id === null).error.code, -32700);
  assert.equal(session.frames.length, 12, 'initialized 通知不应有响应');
});

test('HTTP 本地零鉴权、health 与 pull-lease/0.1 透传', async t => {
  const base = await listen(t, { pullLeaseHandler: (req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ protocol: 'pull-lease/0.1', path: req.url })); } });
  const health = await fetch(`${base}/v1/health`).then(response => response.json()); assert.deepEqual(health.verbs, ['compile', 'preview', 'render', 'inspect', 'diff']);
  const compiled = await post(base, 'compile', { spec }); assert.equal(compiled.status, 200); assert.equal(compiled.body.ok, true);
  const legacy = await fetch(`${base}/pull-lease/v0.1/jobs`).then(response => response.json()); assert.equal(legacy.protocol, 'pull-lease/0.1');
});

test('HTTP Bearer：401 AUTH_MISSING、403 INVALID/SCOPE，legacyCode 均为 auth.policy-denied', async t => {
  const base = await listen(t, { authToken: 'fixture-token', requiredScopes: ['render'] });
  const missing = await post(base, 'compile', { spec }); assert.equal(missing.status, 401); assert.equal(missing.body.errors[0].code, 'AUTH_MISSING');
  const wrong = await post(base, 'compile', { spec }, 'wrong'); assert.equal(wrong.status, 403); assert.equal(wrong.body.errors[0].code, 'AUTH_INVALID_TOKEN');
  const denied = await post(base, 'compile', { spec }, 'fixture-token'); assert.equal(denied.status, 403); assert.equal(denied.body.errors[0].code, 'AUTH_SCOPE_DENIED');
  for (const result of [missing, wrong, denied]) assert.equal(result.body.errors[0].legacyCode, 'auth.policy-denied');
});

test('HTTP 未捕获异常 500 INTERNAL_BUG + NDJSON 堆栈 + repro，请求体上限', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bm-http-')); const logs = [];
  const sink = { write: line => logs.push(line) }; const base = await listen(t, { runDir: dir, logSink: sink, bodyLimit: 1024 });
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const failure = await post(base, 'compile', null);
  assert.equal(failure.status, 500); assert.equal(failure.body.errors[0].code, 'INTERNAL_BUG'); assert.notEqual(failure.body.errors[0].legacyCode, 'usage.bad-argument');
  const runId = failure.body.runId, records = logs.map(JSON.parse);
  assert.ok(records.some(record => record.runId === runId && record.code === 'INTERNAL_BUG' && /TypeError/.test(record.stack)));
  const repro = path.join(dir, 'runs', runId, 'repro');
  assert.equal((await fs.stat(path.join(repro, 'repro.sh'))).isFile(), true);
  assert.match(await fs.readFile(path.join(repro, 'trace.ndjson'), 'utf8'), /TypeError/);
  const tooBig = await post(base, 'compile', { spec, padding: 'x'.repeat(2048) });
  assert.equal(tooBig.status, 400); assert.equal(tooBig.body.errors[0].code, 'INVALID_ARGUMENT');
});
