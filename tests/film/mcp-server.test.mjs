import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { EXPOSED, handleMessage, listTools } from '../../tools/mcp/server.mjs';
import { startJob, waitJob } from '../../tools/film/lib/jobs.mjs';
import { killTree } from '../../tools/film/lib/proc.mjs';
import { alive } from '../../engine/render/lib/lock.mjs';

export const BEIMING_TEST_SERIAL = '起后台工作进程并等它的状态变化';
const request = (method, params = {}) => ({ jsonrpc: '2.0', id: 1, method, params });
const rpc = (method, params, root) => handleMessage(request(method, params), { root });
const call = (root, args) => rpc('tools/call', { name: 'film_job_status', arguments: args }, root);

test('协商版本、通知、心跳和方法错误', async () => {
  const init = await rpc('initialize', { capabilities: {} });
  const { version } = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url)));
  assert.deepEqual(init, { jsonrpc: '2.0', id: 1, result: {
    protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'beiming-film', version },
  } });
  assert.equal(await handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.deepEqual((await rpc('ping')).result, {});
  assert.equal((await rpc('unknown')).error.code, -32601);
  assert.equal((await rpc('tools/list', 'x')).error.code, -32602);
  assert.equal((await handleMessage(null)).error.code, -32600);
  assert.equal((await rpc('tools/call', { name: 'unknown' })).error.code, -32602);
});

test('清单只包含五项工具（不含 paint-approve），描述小于 3000 字节', async () => {
  const { result } = await rpc('tools/list');
  assert.deepEqual(EXPOSED, ['job-status', 'job-cancel', 'paint-plan', 'paint-act', 'paint-status']);
  assert.deepEqual(result.tools, listTools());
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 3000);
  assert.deepEqual(result.tools.map(tool => tool.name), ['film_job_status', 'film_job_cancel', 'film_paint_plan', 'film_paint_act', 'film_paint_status']);
  for (const { inputSchema } of result.tools) {
    assert.equal(inputSchema.additionalProperties, false);
    assert.equal(inputSchema.properties.filmDir.format, 'path');
    assert.equal(inputSchema.$schema, 'http://json-schema.org/draft-07/schema#');
    assert.ok(!('wait' in inputSchema.properties));
    assert.ok(!('timeout' in inputSchema.properties));
  }
  assert.deepEqual(result.tools[0].inputSchema.required, ['filmDir']);
  assert.deepEqual(result.tools[1].inputSchema.required, ['filmDir', 'jobId']);
  assert.deepEqual(result.tools[2].inputSchema.required, ['filmDir', 'model']);
  assert.equal(result.tools[2].inputSchema.properties.model.format, 'path');
  assert.deepEqual(result.tools[3].inputSchema.required, ['filmDir', 'planId']);
  assert.deepEqual(result.tools[4].inputSchema.required, ['filmDir']);
});

test('参数错误返回协议错误，命令失败保留原始信封', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'film-mcp-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const key of ['unknown', 'wait', 'timeout']) {
    const { error } = await call(root, { filmDir: '.', [key]: true });
    assert.equal(error.code, -32602);
    assert.ok(error.message.includes(key));
  }
  assert.equal((await call(root, { filmDir: '..' })).error.code, -32602);
  assert.equal((await call(root, null)).error.code, -32602);
  for (const jobId of [randomUUID(), '--help', '--wait']) {
    const { result } = await call(root, { filmDir: '.', jobId });
    assert.equal(result.isError, true);
    assert.equal(JSON.parse(result.content[0].text).error.code, 'usage.no-such-job');
  }
});

test('通过真实制片 CLI 查询已完成任务，保留完整事件页', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'film-mcp-job-'));
  let pid;
  t.after(async () => {
    try { if (alive(pid)) assert.ok((await killTree(pid)).exited); }
    finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  const filmDir = 'film';
  const film = path.join(root, filmDir);
  // 超过通用进程日志保留的 400000 个字符，且跨块的多字节字符必须原样保留。
  const data = '画'.repeat(210000);
  const j = await startJob(film, { kind: 'events', module: 'tests/film/fixtures/job-tasks.mjs', export: 'flood', args: { n: 2, data } });
  pid = j.pid;
  assert.equal((await waitJob(film, j.jobId, { pollMs: 25, timeoutMs: 30000 })).status, 'done');
  const { result } = await call(root, { filmDir, jobId: j.jobId, events: true });
  assert.equal(result.isError, false);
  assert.equal(result.content[0].type, 'text');
  const env = JSON.parse(result.content[0].text);
  assert.equal(env.ok, true);
  assert.equal(env.data.status, 'done');
  assert.deepEqual(env.data.events.map(e => e.seq), [1, 2]);
  for (const event of env.data.events) assert.equal(event.data, data);
  const cancel = await rpc('tools/call', { name: 'film_job_cancel', arguments: { filmDir, jobId: j.jobId } }, root);
  assert.deepEqual(JSON.parse(cancel.result.content[0].text).data, { requested: false, status: 'done' });
});

test('stdio 逐行响应，在关闭输入之前即可读到结果', async t => {
  const server = fileURLToPath(new URL('../../tools/mcp/server.mjs', import.meta.url));
  const child = spawn(process.execPath, [server], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, timeout: 30000, killSignal: 'SIGKILL' });
  const close = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await close;
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  child.stdin.write([request('initialize'), { ...request('tools/list'), id: 2 }].map(m => JSON.stringify(m)).join('\n') + '\n');
  const first = JSON.parse((await lines.next()).value);
  const second = JSON.parse((await lines.next()).value);
  assert.equal(first.result.protocolVersion, '2024-11-05');
  assert.equal(first.id, 1);
  assert.equal(second.id, 2);
  assert.equal(second.result.tools.length, 5);
  child.stdin.write('{\n');
  assert.equal(JSON.parse((await lines.next()).value).error.code, -32700);
  child.stdin.end();
  assert.deepEqual(await close, [0, null]);
});
