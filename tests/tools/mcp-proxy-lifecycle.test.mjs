import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createStdioMcpProxy } from '../../tools/mcp/lib/stdio-proxy.mjs';
import { createHubSession } from '../../tools/mcp/hub.mjs';

const server = `
  const { spawn } = require('node:child_process');
  const { createInterface } = require('node:readline');
  const reply = id => console.log(JSON.stringify({ id, result: {} }));
  createInterface({ input: process.stdin }).on('line', raw => {
    const { method, id } = JSON.parse(raw);
    if (method === 'initialize') return reply(id);
    if (method !== 'tools/list') return;
    const helper = spawn(process.execPath, ['-e', process.env.HELPER], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    helper.once('message', () => {
      helper.disconnect();
      helper.unref();
      if (process.env.MODE === 'exit') process.exit(3);
      reply(id);
    });
  });
`;
const helper = `
  process.on('SIGTERM', () => { require('node:fs').writeFileSync(process.env.MARKER, 'stopped'); process.exit(); });
  setTimeout(() => process.exit(), 6000);
  process.send('ready');
`;

for (const mode of ['exit', 'close']) {
  test(`stdio 代理在 ${mode} 后回收仍持有输出管道的进程组`, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-mcp-group-'));
    const marker = path.join(dir, 'stopped');
    const proxy = createStdioMcpProxy({ name: 'fixture', args: ['-e', server], timeoutMs: 4000,
      env: { ...process.env, MODE: mode, HELPER: helper, MARKER: marker } });
    t.after(async () => { await proxy.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    if (mode === 'exit') await assert.rejects(proxy.listTools(), /意外退出/);
    else await proxy.listTools();
    await proxy.close();
    // POSIX 进程组支持父进程退出后继续回收后代。Windows taskkill 没有进程组信号。
    if (process.platform !== 'win32') assert.equal(fs.readFileSync(marker, 'utf8'), 'stopped');
  });
}

const call = (hub, name) => hub.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } });
for (const [group, name, code] of [['forma', 'forma_eval', 'failure.forma-mcp'], ['api', 'beiming_api_guide', 'failure.beiming-api']]) {
  test(`${group} 工具冷启动失败与重名均在调用边界内返回`, async t => {
    let tools = null;
    const hub = createHubSession({ only: group, env: { BEIMING_API_TOKEN: 'fixture' }, proxyFactory: () => ({
      async listTools() { if (!tools) throw new Error('fixture startup'); return tools; },
      callTool() { assert.fail('重名工具不应执行'); }, close() {},
    }) });
    t.after(() => hub.close());
    const first = await call(hub, name);
    assert.equal(JSON.parse(first.result.content[0].text).error.code, code);
    tools = [{ name }, { name }];
    const list = await hub.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.equal(list.error.code, -32603);
    const second = await call(hub, name);
    assert.match(JSON.parse(second.result.content[0].text).error.message, /工具名冲突/);
  });
}

test('显式排除 api 时未设置令牌也按禁用分组处理', async t => {
  const hub = createHubSession({ only: 'film', env: {} });
  t.after(() => hub.close());
  assert.equal((await call(hub, 'beiming_api_guide')).error.code, -32602);
});
