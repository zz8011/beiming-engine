import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { CliError } from '../../core/foundation/cli.mjs';
import { encodePng, readPngInfo } from '../../core/foundation/png.mjs';
import {
  BACKENDS, DEFAULT_LOCAL_URL, PLACEHOLDERS, buildConditioning, createProvider,
  fillWorkflow, proceduralPaint, resolveLocalUrl,
} from '../../tools/paint/lib/provider.mjs';

const S = {
  width: 2, height: 2, pos: new Float32Array(12),
  nrm: Float32Array.of(0, 1, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1), label: Uint32Array.of(1, 1, 0, 2),
};
const SP = { ...S, pos: Float32Array.of(0.01, 0.02, 0.03, 0.5, 0.5, 0.5, 0, 0, 0, -0.3, 0.2, 0.9) };
const WF = {
  '3': { class_type: 'LoadImage', inputs: { image: '{{image}}' } },
  '4': { class_type: 'CLIPTextEncode', inputs: { text: 'style: {{prompt}}' } },
  '5': { class_type: 'KSampler', inputs: { seed: '{{seed}}', w: '{{width}}' } },
};
const input = { tag: 'bp-x-v0', screen: S, ref: null, prompt: '灰色', negative: '', seed: 7 };
const hex = bytes => Buffer.from(bytes).toString('hex');
const named = (prefix, width, height, data, channels) =>
  `${prefix}-${createHash('sha256').update(encodePng({ width, height, data, channels })).digest('hex').slice(0, 16)}.png`;
const { clay: clayImage, mask: maskImage } = buildConditioning(S);
const CLAY = named('bp-x-v0-clay', 2, 2, clayImage, 4);
const MASK = named('bp-x-v0-mask', 2, 2, maskImage, 1);
const local = (localUrl, workflow = WF) => createProvider({ backend: 'comfyui', localUrl, workflow, timeoutMs: 1000 });

function cliError(code, exitCode, part = '') {
  return error => {
    assert.ok(error instanceof CliError);
    assert.equal(error.code, code);
    assert.equal(error.exitCode, exitCode);
    assert.ok(error.message.includes(part), error.message);
    return true;
  };
}

async function serverFor(t, mode = 'ok') {
  const seen = { requests: [], uploads: [], queued: null, views: [] };
  let polls = 0;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url, 'http://127.0.0.1');
    seen.requests.push(`${req.method} ${url.pathname}`);
    const json = value => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value));

    if (mode === 'redirect') return res.writeHead(302, { location: 'http://127.0.0.1:1/' }).end();
    if (mode === 'hang') return;
    if (mode === 'partial') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{');
      return;
    }
    if (url.pathname === '/system_stats') return json({ system: {} });
    if (url.pathname === '/upload/image') {
      if (mode === 'http') return res.writeHead(500).end('错'.repeat(201) + '末');
      const form = await new Response(body, { headers: { 'content-type': req.headers['content-type'] } }).formData();
      const file = form.get('image');
      const info = readPngInfo(new Uint8Array(await file.arrayBuffer()));
      seen.uploads.push({
        name: file.name, mime: file.type, overwrite: form.get('overwrite'), type: form.get('type'),
        colorType: info.colorType, width: info.width, height: info.height,
      });
      if (mode === 'noname') return json({ name: '' });
      return json({ name: file.name, subfolder: mode === 'sub' ? 'sub' : '', type: 'input' });
    }
    if (url.pathname === '/prompt') {
      seen.queued = JSON.parse(body);
      if (mode === 'nodes') return json({ node_errors: { '5': {} } });
      if (mode === 'invalid') return res.end('{');
      if (mode === 'noid') return json({});
      return json({ prompt_id: 'p-1', number: 0, node_errors: {} });
    }
    if (url.pathname === '/history/p-1') {
      if (mode === 'generate') return json({ 'p-1': { status: { status_str: 'error' } } });
      if (mode === 'empty') return json({ 'p-1': { status: { completed: true }, outputs: {} } });
      if (mode === 'pending' || polls++ === 0) return json({});
      const file = filename => ({ images: [{ filename, subfolder: '', type: 'output' }] });
      const outputs = { '10': file('a.png'), '9': file('b.png') };
      return json({ 'p-1': { status: { status_str: 'success', completed: true }, outputs } });
    }
    if (url.pathname === '/view') {
      seen.views.push(Object.fromEntries(url.searchParams));
      if (mode === 'badpng') return res.end('png?');
      const width = mode === 'badsize' ? 3 : 2;
      const data = new Uint8Array(width * 2 * 4).fill(url.searchParams.get('filename') === 'b.png' ? 200 : 9);
      return res.end(encodePng({ width, height: 2, data }));
    }
    res.writeHead(404).end();
  });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  const url = 'http://127.0.0.1:' + server.address().port;
  async function close() {
    if (!server.listening) return;
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
  t.after(close);
  return { url, seen, close };
}

test('01 地址按解析后的回环地址、协议和凭据判定', () => {
  for (const [raw, normalized] of [
    [DEFAULT_LOCAL_URL, 'http://127.0.0.1:8188'],
    [DEFAULT_LOCAL_URL + '/comfy/', DEFAULT_LOCAL_URL + '/comfy'],
    [' http://[::1]:8188 ', 'http://[::1]:8188'], ['http://127.1:8188', DEFAULT_LOCAL_URL],
    ['http://2130706433/', 'http://127.0.0.1'],
  ]) assert.equal(resolveLocalUrl(raw), normalized);
  for (const raw of [
    'http://localhost:8188', 'https://127.0.0.1', 'http://127.0.0.2:1', 'http://[::ffff:127.0.0.1]/',
    'http://u:p@127.0.0.1/', 'http://127.0.0.1/?a=1', 'http://203.0.113.5/', '', 'ftp://127.0.0.1/',
    'http://127.0.0.1/#part', DEFAULT_LOCAL_URL + '?', DEFAULT_LOCAL_URL + '#', null, '非法',
  ]) assert.throws(() => resolveLocalUrl(raw), cliError('usage.paint-local-url', 2));
});

test('02 素模明暗、白底与单通道遮罩逐像素一致', () => {
  const { clay, mask } = buildConditioning(S);
  assert.equal(hex(clay), 'c4c4c4ffc4c4c4ffffffffff8e8e8eff');
  assert.equal(hex(mask), 'ffff00ff');
});

test('03 程序化颜色、透明像素与种子可复现', async () => {
  const options = { seed: 1, cell: 0.05 };
  const rgba = proceduralPaint(SP, options);
  assert.equal(hex(rgba), '59606fff575e6dff00000000454b56ff');
  assert.equal(createHash('sha256').update(rgba).digest('hex'), '3db6b90de29050a980c0c09dc6cbcc5fe37b3445e97035b068620a7ab966e796');
  assert.deepEqual(proceduralPaint(SP, options), rgba);
  assert.notDeepEqual(proceduralPaint(SP, { ...options, seed: 2 }), rgba);
  assert.deepEqual(rgba.slice(8, 12), new Uint8Array(4));
  const provider = createProvider({ backend: 'procedural' });
  assert.deepEqual(await provider.paint({ screen: SP, ...options }), { rgba, requestId: 'procedural:1' });
  const reason = new Error('stop');
  await assert.rejects(async () => provider.paint({}, AbortSignal.abort(reason)), error => error === reason);
});

test('04 同一表面点在不同画幅和像素位置的颜色相同', () => {
  const cut = { width: 1, height: 1, pos: SP.pos.slice(9), nrm: SP.nrm.slice(9), label: SP.label.slice(3) };
  const options = { seed: 7, cell: 0.05 };
  assert.deepEqual(proceduralPaint(cut, options), proceduralPaint(SP, options).slice(12));
});

test('05 工作流单遍替换，保留数值类型并检查必需占位符', () => {
  const before = structuredClone(WF);
  const vars = { image: 'i.png', prompt: 'a {{b}}', seed: 7, width: 64 };
  const graph = fillWorkflow(WF, vars);
  assert.equal(JSON.stringify(graph), '{"3":{"class_type":"LoadImage","inputs":{"image":"i.png"}},"4":{"class_type":"CLIPTextEncode","inputs":{"text":"style: a {{b}}"}},"5":{"class_type":"KSampler","inputs":{"seed":7,"w":64}}}');
  assert.deepEqual(WF, before);
  const nested = { a: { class_type: 'X', inputs: { list: ['{{seed}}', '{{prompt}}+{{image}}'] } } };
  assert.deepEqual(fillWorkflow(nested, vars).a.inputs.list, [7, 'a {{b}}+i.png']);
  for (const [bad, message] of [
    [[], 'API'], [{}, 'API'], [{ a: 1 }, 'API'], [{ a: { class_type: 'X', inputs: [] } }, 'API'],
    [{ '1': { class_type: 'X', inputs: { a: '{{foo}}' } } }, '{{foo}}'],
    [{ '1': WF['3'] }, '{{prompt}}'], [{ '1': WF['4'] }, '{{image}}'],
  ]) assert.throws(() => fillWorkflow(bad, vars), cliError('contract.paint-workflow', 4, message));
});

test('06 建后端时依次检查后端名、时限、地址、工作流', () => {
  assert.throws(() => createProvider({ backend: 'cloud', timeoutMs: 0 }), cliError('usage.paint-backend', 2));
  for (const timeoutMs of [999, 3600001, 1.5]) {
    assert.throws(() => createProvider({ backend: 'comfyui', timeoutMs }), cliError('usage.paint-timeout', 2));
  }
  assert.throws(() => createProvider({ backend: 'comfyui' }), cliError('env.paint-workflow', 3));
  assert.throws(() => createProvider({ backend: 'comfyui', localUrl: 'http://localhost:8188' }), cliError('usage.paint-local-url', 2));
  assert.throws(() => local(DEFAULT_LOCAL_URL, { '3': WF['3'] }), cliError('contract.paint-workflow', 4, '{{prompt}}'));
  const proc = createProvider({ backend: 'procedural', workflow: [], localUrl: '忽略' });
  assert.equal(proc.aigc, false);
  assert.equal(proc.url, null);
  assert.equal(local().aigc, true);
  // 每出一张视角图的花费（美元）：本仓库只有本机零花费的后端
  assert.equal(proc.unitUsd, 0);
  assert.equal(local().unitUsd, 0);
  for (const value of [proc, local(), BACKENDS, PLACEHOLDERS]) assert.ok(Object.isFrozen(value));
});

test('07 上传两张条件图、排队、轮询两次并取节点 9 的图', async t => {
  const { url, seen } = await serverFor(t);
  const workflow = { ...WF, '6': { class_type: 'X', inputs: { ref: '{{ref}}', mask: '{{mask}}' } } };
  const result = await local(url, workflow).paint(input);
  assert.equal(result.requestId, 'comfyui:p-1');
  assert.deepEqual(result.rgba, new Uint8Array(16).fill(200));
  assert.deepEqual(seen.requests, ['POST /upload/image', 'POST /upload/image', 'POST /prompt', 'GET /history/p-1', 'GET /history/p-1', 'GET /view']);
  const upload = { mime: 'image/png', overwrite: 'true', type: 'input', width: 2, height: 2 };
  assert.deepEqual(seen.uploads, [
    { ...upload, name: CLAY, colorType: 6 }, { ...upload, name: MASK, colorType: 0 },
  ]);
  assert.equal(seen.queued.client_id, 'beiming-paint');
  assert.equal(seen.queued.prompt['3'].inputs.image, CLAY);
  assert.equal(seen.queued.prompt['5'].inputs.seed, 7);
  assert.deepEqual(seen.queued.prompt['6'].inputs, { ref: CLAY, mask: MASK });
  assert.deepEqual(seen.views, [{ filename: 'b.png', subfolder: '', type: 'output' }]);
});

test('08 参考图单独上传，工作流使用服务回传的子目录', async t => {
  const { url, seen } = await serverFor(t, 'sub');
  const wf = { ...WF, '6': { class_type: 'LoadImage', inputs: { refs: ['{{ref}}', '{{mask}}'] } } };
  await local(url, wf).paint({ ...input, ref: { width: 2, height: 2, rgba: new Uint8Array(16) } });
  const REF = named('bp-x-v0-ref', 2, 2, new Uint8Array(16), 4);
  assert.deepEqual(seen.uploads.map(file => file.name), [CLAY, MASK, REF]);
  assert.equal(seen.uploads[2].colorType, 6);
  assert.equal(seen.queued.prompt['3'].inputs.image, 'sub/' + CLAY);
  assert.deepEqual(seen.queued.prompt['6'].inputs.refs, ['sub/' + REF, 'sub/' + MASK]);
});

test('09 出图尺寸必须与画面一致', async t => {
  const { url } = await serverFor(t, 'badsize');
  await assert.rejects(local(url).paint(input), cliError('contract.paint-image-size', 4, '出的图是 3×2，要的是 2×2'));
});

test('10 拒绝重定向', async t => {
  const { url, seen } = await serverFor(t, 'redirect');
  await assert.rejects(local(url).paint(input), cliError('contract.paint-redirect', 4, 'POST /upload/image'));
  assert.deepEqual(seen.requests, ['POST /upload/image']);
});

test('11 上传没有回应时视角总时限生效', async t => {
  const { url } = await serverFor(t, 'hang');
  await assert.rejects(local(url).paint(input), cliError('timeout.paint-view', 124));
});

test('12 轮询一直待定时在同一时限内报任务号', async t => {
  const { url } = await serverFor(t, 'pending');
  await assert.rejects(local(url).paint(input), cliError('timeout.paint-view', 124, '任务 p-1'));
});

test('13 用户已中止时原样抛出原因，服务收不到请求', async t => {
  const { url, seen } = await serverFor(t, 'pending');
  const reason = new Error('stop');
  await assert.rejects(local(url).paint(input, AbortSignal.abort(reason)), error => error === reason);
  assert.deepEqual(seen.requests, []);
});

test('14 探活遇到端口关闭时报环境错误', async t => {
  const { url, close } = await serverFor(t);
  await close();
  await assert.rejects(local(url).probe(), cliError('env.paint-local-down', 3));
});

test('15 服务错误按发生阶段报告', async t => {
  for (const [mode, code, exit, part] of [
    ['generate', 'failure.paint-generate', 1, '任务 p-1'], ['empty', 'contract.paint-workflow', 4, '没有出图'],
    ['nodes', 'contract.paint-workflow', 4, '节点 5'], ['invalid', 'failure.paint-protocol', 1, '不是 JSON'],
    ['http', 'failure.paint-http', 1, 'HTTP 500'], ['noname', 'failure.paint-protocol', 1, '没有回文件名'],
    ['noid', 'failure.paint-protocol', 1, '没有回任务号'], ['badpng', 'failure.paint-protocol', 1, '不是能读的 PNG'],
  ]) {
    await t.test(mode, async t => {
      const { url } = await serverFor(t, mode);
      await assert.rejects(local(url).paint(input), error => {
        cliError(code, exit, part)(error);
        if (mode === 'http') assert.equal(error.message.split('：').at(-1), '错'.repeat(200));
        return true;
      });
    });
  }
});

test('16 非法标签在上传前报错', async t => {
  const { url, seen } = await serverFor(t);
  for (const tag of ['a/b', '', 'a'.repeat(65), undefined]) {
    await assert.rejects(local(url).paint({ ...input, tag }), RangeError);
  }
  assert.deepEqual(seen.requests, []);
});

test('17 程序化探活直接返回，本机服务探活读取 JSON 且正文受时限约束', async t => {
  assert.deepEqual(await createProvider({ backend: 'procedural' }).probe(), { ok: true });
  const { url, seen } = await serverFor(t);
  assert.deepEqual(await local(url).probe(), { system: {} });
  assert.deepEqual(seen.requests, ['GET /system_stats']);
  const stalled = await serverFor(t, 'partial');
  await assert.rejects(local(stalled.url).probe(), cliError('timeout.paint-probe', 124));
});

test('18 进程开了环境代理时，回环请求仍直连，代理收不到请求', async t => {
  const { url, seen } = await serverFor(t);
  let proxied = 0;
  const proxy = createServer((req, res) => { proxied++; res.writeHead(502).end(); });
  proxy.on('connect', (req, socket) => { proxied++; socket.destroy(); });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => { proxy.closeAllConnections(); proxy.close(); });
  const env = { ...process.env, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://127.0.0.1:' + proxy.address().port };
  for (const name of ['NO_PROXY', 'no_proxy', 'http_proxy']) delete env[name];
  const module = new URL('../../tools/paint/lib/provider.mjs', import.meta.url).href;
  const code = `
    const { createProvider } = await import(${JSON.stringify(module)});
    const wf = ${JSON.stringify(WF)};
    const screen = { width: 2, height: 2, pos: new Float32Array(12), nrm: new Float32Array(12).fill(1), label: Uint32Array.of(1, 1, 0, 2) };
    const p = createProvider({ backend: 'comfyui', localUrl: process.argv[1], workflow: wf, timeoutMs: 5000 });
    await p.paint({ tag: 't', screen, ref: null, prompt: 'x', negative: '', seed: 1 });`;
  const child = execFile(process.execPath, ['--input-type=module', '-e', code, url], { env });
  const [exit] = await once(child, 'exit');
  assert.equal(proxied, 0);
  assert.equal(exit, 0);
  assert.ok(seen.requests.includes('GET /view'));
});

test('19 上传文件名带内容摘要：同标签不同图不重名，同图同名', async t => {
  const { url, seen } = await serverFor(t);
  const other = { ...S, label: Uint32Array.of(1, 0, 0, 2) };
  await local(url).paint(input);
  await local(url).paint({ ...input, screen: other });
  await local(url).paint(input);
  const clay = seen.uploads.filter(file => file.name.startsWith('bp-x-v0-clay')).map(file => file.name);
  assert.equal(clay.length, 3);
  assert.notEqual(clay[0], clay[1]);
  assert.equal(clay[0], clay[2]);
  for (const name of clay) assert.match(name, /^bp-x-v0-clay-[0-9a-f]{16}\.png$/);
});
