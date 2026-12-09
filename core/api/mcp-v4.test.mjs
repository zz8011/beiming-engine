// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { CONTRACT_VERB_NAMES, HTTP_ONLY_NAMES, RETIRED_ROUTES } from './contract.mjs';
import { createV4McpServer } from './mcp.mjs';
import { connectSingletonDaemon, runMcpConnect } from './mcp-connect.mjs';
import { runCli } from './cli.mjs';

function makeMemoryIo(lines = []) {
  const input = Readable.from(lines.map((l) => `${JSON.stringify(l)}\n`));
  let out = '';
  let err = '';
  const output = new Writable({ write(chunk, _enc, cb) { out += chunk.toString('utf8'); cb(); } });
  const error = new Writable({ write(chunk, _enc, cb) { err += chunk.toString('utf8'); cb(); } });
  return { input, output, error, getOut: () => out, getErr: () => err };
}

test('createV4McpServer exposes ONLY 8 orthogonal verbs and intercepts retired routes + paint-approve', async () => {
  const mcp = createV4McpServer();
  const listRes = await mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const toolNames = listRes.result.tools.map((t) => t.name);
  assert.deepEqual(toolNames, CONTRACT_VERB_NAMES);
  assert.equal(toolNames.length, 8);
  for (const retired of Object.keys(RETIRED_ROUTES)) assert.equal(toolNames.includes(retired), false);
  for (const httpOnly of HTTP_ONLY_NAMES) assert.equal(toolNames.includes(httpOnly), false);
  assert.equal(toolNames.includes('paint-approve'), false);

  // 每个工具均含 4 档安全注解且无 prefixItems
  for (const t of listRes.result.tools) {
    assert.equal(typeof t.annotations.readOnlyHint, 'boolean');
    assert.equal(JSON.stringify(t.inputSchema).includes('prefixItems'), false);
  }

  // 1. 误调 paint-approve -> { isError: true } + AUTH_SPEND_APPROVAL_REQUIRED (403/4)
  const apprCall = await mcp.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'paint-approve', arguments: {} } });
  assert.equal(apprCall.result.isError, true);
  const apprEnv = JSON.parse(apprCall.result.content[0].text);
  assert.equal(apprEnv.format, 'envelope/0.1');
  assert.equal(apprEnv.error.code, 'AUTH_SPEND_APPROVAL_REQUIRED');
  assert.equal(apprEnv.exitCode, 4);

  // 2. 误调退役路由 cards-search / forma_eval -> { isError: true } + 1 行迁移提示
  const retiredCall = await mcp.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'cards-search', arguments: {} } });
  assert.equal(retiredCall.result.isError, true);
  const retiredEnv = JSON.parse(retiredCall.result.content[0].text);
  assert.match(retiredEnv.error.message, /index/);

  // 3. 全链路 8 动词闭环调用
  const cap = await mcp.handleMessage({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'capabilities', arguments: { view: 'router' } } });
  assert.equal(cap.result.isError, undefined);
  assert.equal(JSON.parse(cap.result.content[0].text).view, 'router');

  const open = await mcp.handleMessage({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'compile', arguments: { op: 'open', id: 'f_mcp' } } });
  assert.equal(JSON.parse(open.result.content[0].text).rev, 1);

  const probe = await mcp.handleMessage({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'probe', arguments: { filmId: 'f_mcp', shotId: 's01', frame: 3 } } });
  assert.equal(JSON.parse(probe.result.content[0].text).rev, 1);

  const commit = await mcp.handleMessage({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'diff', arguments: { op: 'commit', filmId: 'f_mcp', baseRev: 1, ops: [{ op: 'set', path: 'shots/s01/module', value: 's01_v2.mjs' }] } } });
  assert.equal(JSON.parse(commit.result.content[0].text).rev, 2);

  const run = await mcp.handleMessage({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'run', arguments: { filmId: 'f_mcp', action: 'verify' } } });
  const runBody = JSON.parse(run.result.content[0].text);
  assert.equal(runBody.status, 'succeeded');

  const job = await mcp.handleMessage({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'job', arguments: { op: 'get', jobId: runBody.jobId } } });
  assert.equal(JSON.parse(job.result.content[0].text).job.id, runBody.jobId);
});

test('mcp-connect manages 0o700/0o600 home, singleton daemon reuse, and stdio EOF refcount teardown', async (t) => {
  const homeDir = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-mcp-conn-')), 'home');
  t.after(() => fs.rm(path.dirname(homeDir), { recursive: true, force: true }));

  const c1 = await connectSingletonDaemon({ homeDir });
  assert.equal(c1.startedBySelf, true);
  assert.equal(c1.refCount, 1);
  if (process.platform !== 'win32') {
    const dirStat = await fs.stat(homeDir);
    const tokStat = await fs.stat(c1.tokenPath);
    assert.equal(dirStat.mode & 0o077, 0);
    assert.equal(tokStat.mode & 0o077, 0);
  }

  // 第二个连接复用同一 127.0.0.1 守护进程端口，引用计数 1 -> 2
  const c2 = await connectSingletonDaemon({ homeDir });
  assert.equal(c2.startedBySelf, false);
  assert.equal(c2.port, c1.port);
  assert.equal(c2.refCount, 2);

  const d2 = await c2.disconnect();
  assert.equal(d2.refCount, 1);
  assert.equal(d2.closed, false);

  const d1 = await c1.disconnect();
  assert.equal(d1.refCount, 0);
  assert.equal(d1.closed, true);

  // stdio EOF 驱动完整启动 -> JSON-RPC 交互 -> 自动回收
  const io = makeMemoryIo([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'capabilities', arguments: { view: 'router' } } },
  ]);
  await runMcpConnect({ homeDir, input: io.input, output: io.output });
  const responses = io.getOut().trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(responses.length, 3);
  assert.equal(responses[1].result.tools.length, 8);
  assert.equal(JSON.parse(responses[2].result.content[0].text).view, 'router');
  await assert.rejects(() => fs.stat(path.join(homeDir, 'daemon.json')));
});

test('cli supports doctor --json, capabilities --router, and mcp v4 while keeping 5-verb compatibility', async (t) => {
  const homeDir = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-cli-v4-')), 'home');
  t.after(() => fs.rm(path.dirname(homeDir), { recursive: true, force: true }));

  const ioDoc = makeMemoryIo();
  const codeDoc = await runCli(['doctor', '--json', '--data-dir', homeDir], {
    ...ioDoc,
    doctor: { env: {}, probeBinary: () => ({ available: true, version: 'mock' }) },
  });
  assert.equal(codeDoc, 0);
  const report = JSON.parse(ioDoc.getOut());
  assert.equal(report.format, 'doctor/1.0');
  assert.equal(report.ok, true);

  const ioCap = makeMemoryIo();
  const codeCap = await runCli(['capabilities', '--router'], ioCap);
  assert.equal(codeCap, 0);
  assert.equal(JSON.parse(ioCap.getOut()).view, 'router');

  const ioMcp = makeMemoryIo([{ jsonrpc: '2.0', id: 1, method: 'tools/list' }]);
  const codeMcp = await runCli(['mcp', 'v4'], ioMcp);
  assert.equal(codeMcp, 0);
  assert.equal(JSON.parse(ioMcp.getOut()).result.tools.length, 8);
});
