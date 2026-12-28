// 离线 docs/spec 的公开 CLI 与 MCP 接线端到端测试：真实子进程跑 beiming content docs/spec 与 beiming mcp connect，
// 以及未配置 sandboxRoot 时离线 edits / preview 的 Fail-Closed。分派逻辑本身在 tests/tools/mcp-offline.test.mjs 另有单测。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CONTRACT_VERB_NAMES, buildToolDefinitions } from '../../core/api/contract.mjs';
import { createV4McpServer } from '../../core/api/mcp.mjs';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import { decodePng, encodePng } from '../../core/foundation/png.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = path.join(ROOT, 'tools', 'cli.mjs');
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

function scratch(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fsRetryRm(dir, { recursive: true, force: true }));
  return dir;
}

function runCli(args, { cwd = ROOT, timeout = 60_000 } = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', timeout, windowsHide: true });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', signal: r.signal, error: r.error };
}

const jsonOf = (r, label) => {
  assert.equal(r.error, undefined, `${label}：${r.error?.message}`);
  assert.equal(r.status, 0, `${label} 退出码 ${r.status}：${r.stderr}`);
  return JSON.parse(r.stdout);
};

// 纯色 PNG：缩图后每个像素应原样还原，用来验证预览解码回读。
function solidPng(width, height, rgba) {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) data.set(rgba, i);
  return encodePng({ width, height, data });
}

// 真实 beiming mcp connect 子进程：逐行 JSON-RPC，按 id 配对回包；stdin 关闭后等进程自己退出。
function startMcpConnect(t, { home, project }) {
  const child = spawn(process.execPath, [CLI, 'mcp', 'connect', '--data-dir', home], { cwd: project, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const pending = new Map();
  let buffer = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      const entry = pending.get(msg.id);
      if (entry) { pending.delete(msg.id); clearTimeout(entry.timer); entry.resolve(msg); }
    }
  });
  const failAll = (reason) => { for (const [id, entry] of pending) { pending.delete(id); clearTimeout(entry.timer); entry.reject(new Error(`${reason}；stderr=${stderr}`)); } };
  child.once('error', (err) => failAll(`起不来 mcp connect：${err.message}`));
  child.once('exit', (code, signal) => failAll(`mcp connect 提前退出（code=${code} signal=${signal}）`));
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });

  const rpc = (id, method, params) => new Promise((resolve, reject) => {
    // watchdog: 等 MCP 子进程回包上界，防实现挂死拖住整轮测试，非功能断言尺子
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`MCP 超时：${method}；stderr=${stderr}`)); }, 60_000);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })}\n`);
  });
  const call = async (id, name, args) => {
    const msg = await rpc(id, 'tools/call', { name, arguments: args });
    assert.ok(msg.result?.content?.[0]?.text, `tools/call ${name} 缺回包：${JSON.stringify(msg)}`);
    return { isError: msg.result.isError === true, payload: JSON.parse(msg.result.content[0].text) };
  };
  const close = () => new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) { resolve(); return; }
    // watchdog: 等 stdin 关闭后 mcp connect 自行退出上界，防残留子进程挂住测试
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 30_000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    child.stdin.end();
  });
  return { rpc, call, close, stderr: () => stderr };
}

test('beiming content docs / spec：默认索引、关键词检索、cat 与单符号 spec 经真实子进程可用，--json 只回一个 JSON 对象', () => {
  const index = jsonOf(runCli(['content', 'docs', '--json']), 'content docs');
  assert.equal(index.meta.version, PKG_VERSION);
  assert.equal(index.meta.contract, 'contract/4.0');
  assert.ok(index.total >= 20, `索引条数 ${index.total}`);
  assert.ok(index.items.length >= 20);
  for (const item of index.items) {
    assert.equal(typeof item.id, 'string');
    assert.equal(typeof item.title, 'string');
    assert.equal(Object.hasOwn(item, 'body'), false, '默认索引只给 id 与标题，不 dump 正文');
  }
  const found = jsonOf(runCli(['content', 'docs', 'find', 'frustumCulled', '--json']), 'docs find');
  assert.equal(found.items[0].id, 'I01');
  assert.match(found.items[0].summary, /frustumCulled/);
  const verb = jsonOf(runCli(['content', 'docs', 'cat', 'verb:compile', '--json']), 'docs cat');
  assert.equal(verb.doc.id, 'verb:compile');
  assert.equal(typeof verb.doc.body, 'string');
  assert.equal(Object.hasOwn(verb.doc, 'verb'), false, 'cat 不把内部 verb 对象吐给调用方');
  const human = runCli(['content', 'docs', 'cat', 'R01']);
  assert.equal(human.status, 0);
  assert.match(human.stdout, /R01/);
  assert.match(human.stdout, /先复用再动手/);
  const spec = jsonOf(runCli(['content', 'spec', 'frustumCulled', '--json']), 'spec 符号');
  assert.equal(spec.spec.symbol, 'frustumCulled');
  assert.equal(spec.spec.rule, 'I01');
  const dash = jsonOf(runCli(['content', 'spec', '--python-exit-code', '--json']), 'spec 破折号符号');
  assert.equal(dash.spec.symbol, '--python-exit-code');
  const verbSpec = jsonOf(runCli(['content', 'spec', 'compile', '--json']), 'spec 动词');
  const declared = buildToolDefinitions().find((tool) => tool.name === 'compile');
  assert.equal(verbSpec.spec.kind, 'verb');
  assert.deepEqual(verbSpec.spec.inputSchema, declared.inputSchema, '同一份声明真源：与 MCP tools/list 的 schema 一致');
  const help = runCli(['content', 'docs', '--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /content docs \[find/);
  assert.match(help.stdout, /content spec <符号名>/);
});

test('beiming content docs / spec 负样本 Fail-Closed：越界 ID、不存在的 ID 与符号、非法动作都非零退出并带结构化错误', () => {
  const cases = [
    [['content', 'docs', 'cat', '../etc/passwd', '--json'], 'INVALID_ARGUMENT'],
    [['content', 'docs', 'cat', 'R999', '--json'], 'NOT_FOUND'],
    [['content', 'docs', 'cat', 'R01..x', '--json'], 'INVALID_ARGUMENT'],
    [['content', 'docs', 'bogus', '--json'], 'INVALID_ARGUMENT'],
    [['content', 'docs', 'cat', '--json'], 'INVALID_ARGUMENT'],
    [['content', 'spec', 'no-such-symbol', '--json'], 'NOT_FOUND'],
    [['content', 'spec', 'a..b', '--json'], 'INVALID_ARGUMENT'],
    [['content', 'spec', '--json'], 'INVALID_ARGUMENT'],
  ];
  for (const [args, code] of cases) {
    const r = runCli(args);
    assert.notEqual(r.status, 0, `${args.join(' ')} 应非零退出`);
    const envelope = JSON.parse(r.stdout);
    assert.equal(envelope.ok, false, args.join(' '));
    assert.equal(envelope.errors[0].code, code, `${args.join(' ')}：${r.stdout}`);
  }
  // 不存在的 ID 与符号都要附近似候选，方便调用方改对。
  const near = JSON.parse(runCli(['content', 'docs', 'cat', 'R999', '--json']).stdout);
  assert.ok(Array.isArray(near.errors[0].didYouMean) && near.errors[0].didYouMean.length > 0);
});

test('beiming mcp connect 真实子进程：tools/list 仍是 8 动词，离线 docs / spec / edits / fold_copies / preview 按名分派', async (t) => {
  const project = scratch(t, 'beiming-offline-wire-proj-');
  const home = scratch(t, 'beiming-offline-wire-home-');
  const mcp = startMcpConnect(t, { home, project });

  const init = await mcp.rpc(1, 'initialize', {});
  assert.equal(init.result.protocolVersion, '2024-11-05');
  const listed = await mcp.rpc(2, 'tools/list');
  assert.deepEqual(listed.result.tools.map((tool) => tool.name), [...CONTRACT_VERB_NAMES], 'tools/list 恒为 8 个契约动词，离线工具不进列表');

  const docs = await mcp.call(3, 'docs', { op: 'find', q: 'frustumCulled' });
  assert.equal(docs.isError, false);
  assert.equal(docs.payload.items[0].id, 'I01');
  const spec = await mcp.call(4, 'spec', { symbol: 'compile' });
  assert.equal(spec.isError, false);
  assert.equal(spec.payload.spec.kind, 'verb');

  // edits：count==1 的两条互不重叠补丁成功落盘。
  fs.writeFileSync(path.join(project, 'note.txt'), 'alpha beta\ngamma delta\n');
  const applied = await mcp.call(5, 'edits', { file: 'note.txt', edits: [['beta', 'BETA'], ['delta', 'DELTA']] });
  assert.equal(applied.isError, false);
  assert.equal(applied.payload.applied, 2);
  assert.equal(fs.readFileSync(path.join(project, 'note.txt'), 'utf8'), 'alpha BETA\ngamma DELTA\n');

  // edits 负样本：0 命中、多命中、区间重叠整批拒绝，文件 0 字节改动。
  fs.writeFileSync(path.join(project, 'guard.txt'), 'foo foo\nx beta=2\n');
  const before = fs.readFileSync(path.join(project, 'guard.txt'));
  const zero = await mcp.call(6, 'edits', { file: 'guard.txt', edits: [['missing', 'x']] });
  assert.equal(zero.isError, true);
  assert.equal(zero.payload.errors[0].code, 'NOT_FOUND');
  assert.ok(Array.isArray(zero.payload.errors[0].didYouMean));
  const multi = await mcp.call(7, 'edits', { file: 'guard.txt', edits: [['foo', 'bar']] });
  assert.equal(multi.isError, true);
  assert.equal(multi.payload.errors[0].code, 'INVALID_ARGUMENT');
  assert.ok(multi.payload.errors[0].didYouMean.some((line) => /L1:/.test(line)));
  const overlap = await mcp.call(8, 'edits', { file: 'guard.txt', edits: [['beta=2', 'my_beta=2'], ['beta', '']] });
  assert.equal(overlap.isError, true);
  assert.equal(overlap.payload.errors[0].code, 'INVALID_ARGUMENT');
  assert.deepEqual(fs.readFileSync(path.join(project, 'guard.txt')), before, '被拒的补丁不得改文件');
  const escape = await mcp.call(9, 'edits', { file: '../outside.txt', edits: [['a', 'b']] });
  assert.equal(escape.isError, true);
  assert.equal(escape.payload.errors[0].code, 'PERMISSION_DENIED');

  const items = [
    { id: 'hun_0', status: 'ok', bbox: [0, 0, 1, 1] },
    { id: 'hun_1', status: 'ok', bbox: [0, 0, 1, 1] },
    { id: 'hun_2', status: 'ok', bbox: [0, 0, 1, 1] },
    { id: 'hun_3', status: 'ok', bbox: [0, 0, 1, 1] },
    { id: 'tail', status: 'bad' },
  ];
  const fold = await mcp.call(10, 'fold_copies', { items });
  assert.equal(fold.isError, false);
  assert.equal(fold.payload.total, 5);
  assert.equal(fold.payload.groups, 2);
  assert.ok(fold.payload.bytes[1] < fold.payload.bytes[0]);
  assert.equal(fold.payload.items[0].id, 'hun_0..3');
  assert.equal(fold.payload.items[0].count, 4);

  // preview：1024×512 纯色 PNG 缩到 512×256，像素原样还原；原图不动。
  const original = solidPng(1024, 512, [10, 20, 30, 255]);
  fs.writeFileSync(path.join(project, 'wide.png'), original);
  const preview = await mcp.call(11, 'preview', { file: 'wide.png' });
  assert.equal(preview.isError, false);
  assert.deepEqual([preview.payload.shown, preview.payload.width, preview.payload.height, preview.payload.mimeType], [true, 512, 256, 'image/png']);
  const decoded = decodePng(Buffer.from(preview.payload.data, 'base64'));
  assert.deepEqual(Array.from(decoded.data.subarray(0, 4)), [10, 20, 30, 255]);
  assert.deepEqual(fs.readFileSync(path.join(project, 'wide.png')), original);
  const silent = await mcp.call(12, 'preview', { file: 'absent.png', show: false });
  assert.deepEqual(silent.payload, { shown: false, reason: 'silent' });
  // 坏 PNG 结构化拒收（不是 isError / INTERNAL_BUG）。
  const broken = original.subarray(0, 48);
  fs.writeFileSync(path.join(project, 'broken.png'), broken);
  const bad = await mcp.call(13, 'preview', { file: 'broken.png' });
  assert.equal(bad.isError, false);
  assert.equal(bad.payload.shown, false);
  assert.equal(bad.payload.reason, 'png-undecodable');
  assert.equal(typeof bad.payload.detail, 'string');
  assert.deepEqual(fs.readFileSync(path.join(project, 'broken.png')), broken);
  const wideEscape = await mcp.call(14, 'preview', { file: '../wide.png' });
  assert.equal(wideEscape.isError, true);
  assert.equal(wideEscape.payload.errors[0].code, 'PERMISSION_DENIED');

  await mcp.close();
  assert.equal(mcp.stderr(), '', '正常连接不该往 stderr 写东西');
});

test('MCP 离线工具未配置 sandboxRoot 时 edits / preview Fail-Closed，docs / spec 仍可用', async () => {
  const mcp = createV4McpServer();
  const call = async (id, name, args) => {
    const msg = await mcp.handleMessage({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
    return { isError: msg.result.isError === true, payload: JSON.parse(msg.result.content[0].text) };
  };
  const docs = await call(1, 'docs', { op: 'cat', id: 'R04' });
  assert.equal(docs.isError, false);
  assert.equal(docs.payload.doc.id, 'R04');
  const edits = await call(2, 'edits', { file: 'x.txt', edits: [['a', 'b']] });
  assert.equal(edits.isError, true);
  assert.equal(edits.payload.errors[0].code, 'PERMISSION_DENIED');
  const preview = await call(3, 'preview', { file: 'x.png' });
  assert.equal(preview.isError, true);
  assert.equal(preview.payload.errors[0].code, 'PERMISSION_DENIED');
  // 未知工具名照旧 INVALID_ARGUMENT，不因离线面放宽。
  const unknown = await call(4, 'offline-magic', {});
  assert.equal(unknown.isError, true);
  assert.equal(unknown.payload.errors[0].code, 'INVALID_ARGUMENT');
});
