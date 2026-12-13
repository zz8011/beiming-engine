import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { closeSync, existsSync, lstatSync, symlinkSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { issueAccountToken } from './auth.mjs';
import { matchRoute, ROUTES } from './contract.mjs';
import { fail, ok, persistSpillFile, sendFallbackError } from './envelope.mjs';
import { startServer } from './server.mjs';
import { buildCliCommands, exitCodeForEnvelope, runApiCli } from './cli-shell.mjs';
import { artifactUrl, imageMime } from './client.mjs';

test('A9-1 CLI 薄壳与 ROUTES 动词严格 1:1 对应，且动态新增合同路由无需手改即生效', () => {
  const cliCmds = buildCliCommands(ROUTES);
  assert.deepEqual(
    cliCmds.map((c) => c.id),
    ROUTES.map((r) => r.id),
  );

  const extended = [
    ...ROUTES,
    {
      id: 'custom-ping',
      method: 'POST',
      path: '/v1/custom/{slug}',
      auth: 'account',
      tokens: 100,
      summary: '动态测试路由',
      params: { slug: { type: 'string' } },
      request: { type: 'object', properties: { count: { type: 'integer' } }, additionalProperties: false },
      response: { type: 'object' },
    },
  ];
  assert.equal(buildCliCommands(extended).at(-1).id, 'custom-ping');
});

test('A9-3 CLI 薄壳按冻结错误码表映射退出码（0 / 1 / 2 / 3 / 4 / 5 / 124）', () => {
  assert.equal(exitCodeForEnvelope({ ok: true }), 0);
  assert.equal(exitCodeForEnvelope({ ok: false, error: { code: 'usage.bad-argument' } }), 2);
  assert.equal(exitCodeForEnvelope({ ok: false, error: { code: 'env.missing-binary' } }), 3);
  assert.equal(exitCodeForEnvelope({ ok: false, error: { code: 'contract.unknown-key' } }), 4);
  assert.equal(exitCodeForEnvelope({ ok: false, error: { code: 'busy.rev-conflict' } }), 5);
  assert.equal(exitCodeForEnvelope({ ok: false, error: { code: 'timeout.job' } }), 124);
  assert.equal(typeof runApiCli, 'function');
});

/* ---------------- 以下对真实启动的 startServer 端到端 ---------------- */

const CLI = fileURLToPath(new URL('./cli.mjs', import.meta.url));
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64');
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const typo = { format: 'patch/0.1', rev: 1, ops: [{ op: 'set', path: 'titele', value: 'X' }] };
let root, api, account;
const tempVariable = process.platform === 'win32' ? 'TEMP' : 'TMPDIR';
const previousTemp = process.env[tempVariable];

before(async () => {
  root = mkdtempSync(join(tmpdir(), 'beiming-shells-'));
  process.env[tempVariable] = root;
  account = issueAccountToken(root);
  api = await startServer({ dataDir: root, port: 0, reviewer: null });
});
after(async () => {
  await api?.close();
  if (previousTemp === undefined) delete process.env[tempVariable];
  else process.env[tempVariable] = previousTemp;
  if (root) rmSync(root, { recursive: true, force: true });
});

/** 往一部片的只读产物目录放一个文件（服务端按 deliver/ 下的相对路径交出去） */
function putArtifact(film, name, bytes) {
  const file = join(root, 'films', film, 'deliver', name);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, bytes);
}

/** 异步跑命令行（服务端和测试同进程，不能用同步子进程堵住事件循环）。交回 { code, stdout, stderr } */
const cli = (args, { url = api.url, token, encoding = 'utf8', timeout } = {}) => new Promise((done) => {
  const env = { ...process.env, BEIMING_API_URL: url };
  delete env.BEIMING_API_TOKEN;
  if (token) env.BEIMING_API_TOKEN = token;
  execFile(process.execPath, [CLI, ...args], { env, encoding, timeout, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => done({ code: error ? error.code : 0, stdout, stderr }));
});
const cliJson = async (args, opts) => {
  const out = await cli(args, opts);
  return { code: out.code, env: JSON.parse(out.stdout) };
};

/** 只回固定响应的回环 HTTP 服务：reply(地址, 请求) 交回 [状态码, 正文]，正文是 Buffer 按文件字节回，别的按 JSON 回。hits 记下每次请求 */
async function stubApi(reply) {
  const hits = [];
  const server = createServer((req, res) => {
    req.resume();
    hits.push({ method: req.method, url: req.url, auth: req.headers.authorization });
    const [status, body] = reply(req.url, req);
    res.writeHead(status, { 'content-type': Buffer.isBuffer(body) ? 'application/octet-stream' : 'application/json' });
    res.end(Buffer.isBuffer(body) ? body : JSON.stringify(body));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return { url: `http://127.0.0.1:${server.address().port}`, hits, close: () => new Promise((done) => server.close(done)) };
}

test('A9-7 CLI 全部动词经服务端自己的路由匹配能对回原动词；每个动词有 --help', async () => {
  const { runApiCli } = await import('./cli-shell.mjs');
  const sink = () => { const chunks = []; return { write: (c) => chunks.push(c), text: () => chunks.join('') }; };
  const body = join(root, 'body.txt');
  writeFileSync(body, '{}');
  for (const route of ROUTES) {
    const seen = [];
    const fetchImpl = async (url, init) => { seen.push([init.method, new URL(url)]); return Response.json({ ok: true }); };
    const flags = [...Object.keys(route.params ?? {}).flatMap((k) => [`--${k}`, 'x/y']), ...(route.requiredQuery ?? []).flatMap((k) => [`--${k}`, 'q']), ...(route.request ? ['--body-file', body] : [])];
    const out = sink();
    assert.equal(await runApiCli([route.id, ...flags, '--url', 'http://stub.invalid', '--token', 't'], { fetchImpl, stdout: out, env: {} }), 0, `${route.id} ${out.text()}`);
    const [method, url] = seen[0];
    const match = matchRoute(method, url.pathname);
    assert.equal(match.route?.id, route.id);
    for (const k of Object.keys(route.params ?? {})) assert.equal(match.params[k], 'x/y');
    const help = sink();
    assert.equal(await runApiCli([route.id, '--help'], { stdout: help, env: {} }), 0);
    assert.ok(help.text().includes(`${route.method} ${route.path}`) && help.text().includes(route.summary));
  }
  const extended = [...ROUTES, { id: 'custom-ping', method: 'POST', path: '/v1/custom/{slug}', auth: 'account', summary: '动态测试路由', params: { slug: { type: 'string' } }, request: { type: 'object', properties: { count: { type: 'integer' } } } }];
  const seen = [];
  const out = sink();
  const code = await runApiCli(['custom-ping', '--slug', 's', '--json', '{"count":3}', '--token', 't'], { routes: extended, stdout: out, env: { BEIMING_API_URL: 'http://stub.invalid' }, fetchImpl: async (url, init) => { seen.push([init.method, String(url), init.body]); return Response.json({ ok: true }); } });
  assert.equal(code, 0);
  assert.deepEqual(seen, [['POST', 'http://stub.invalid/v1/custom/s', '{"count":3}']]);
  assert.throws(() => buildCliCommands([{ id: 'bad', method: 'GET', path: '/v1/bad/{url}', params: { url: { type: 'string' } } }]), /重名/);
});

test('A9-8 CLI 子进程对真实服务：成功、--out 落盘、上传、冻结错误码到退出码 2 / 3 / 4 / 5 / 124', { timeout: 120000 }, async () => {
  const verbs = await cli(['--list-verbs']);
  assert.equal(verbs.code, 0);
  assert.deepEqual(verbs.stdout.trim().split('\n'), ROUTES.map((r) => r.id));
  assert.match((await cli(['artifacts', '--help'])).stdout, /--out/);

  const guide = await cliJson(['guide'], { token: account });
  assert.deepEqual([guide.code, guide.env.ok, guide.env.data.verbs.length], [0, true, ROUTES.length]);
  const made = await cliJson(['films-create', '--json', '{}', '--token', account]);
  assert.equal(made.code, 0, JSON.stringify(made.env));
  const { film, token } = made.env.data;
  assert.equal((await cliJson(['film-get', '--id', film], { token })).env.data.rev, 1);
  assert.equal((await cliJson(['explain', '--id', film, '--path', 'output/frames'], { token })).env.data.value, 60);
  assert.equal((await cliJson(['cards-search', '--json', '{"q":"title","limit":1}'], { token: account })).env.data.items.length, 1);

  // 上传：--file 自动 base64 并用文件名；镜头脚本走文本请求体（默认工作区不收脚本，对到 contract. 的 4）。
  const mesh = join(root, 'mesh.stl');
  writeFileSync(mesh, 'solid mesh\nendsolid mesh\n');
  const upload = await cliJson(['film-assets', '--id', film, '--file', mesh], { token });
  assert.deepEqual([upload.code, upload.env.data.asset, upload.env.data.sha256], [0, 'assets/mesh.stl', sha(readFileSync(mesh))]);
  const script = await cliJson(['film-files', '--id', film, '--path', 'shots/test.py', '--text', 'pass'], { token });
  assert.deepEqual([script.code, script.env.error.code], [4, 'contract.unsupported-mode']);

  // 二进制产物：--out 落盘只回摘要；不带 --out 字节原样到标准输出；失败时不留文件。
  putArtifact(film, 'sheets/shot.png', PNG);
  const dest = join(root, 'out.png');
  const saved = await cliJson(['artifacts', '--id', film, '--name', 'sheets/shot.png', '--out', dest], { token });
  assert.equal(saved.code, 0);
  assert.deepEqual(saved.env.data, { out: dest, bytes: PNG.length, sha256: sha(PNG), mimeType: 'image/png' });
  assert.deepEqual(readFileSync(dest), PNG);
  assert.deepEqual((await cli(['artifacts', '--id', film, '--name', 'sheets/shot.png'], { token, encoding: 'buffer' })).stdout, PNG);
  const lost = await cliJson(['artifacts', '--id', film, '--name', 'absent.png', '--out', join(root, 'absent.png')], { token });
  assert.deepEqual([lost.code, lost.env.error.code, existsSync(join(root, 'absent.png'))], [2, 'usage.bad-argument', false]);

  // 2：薄壳自己判的用法错误和服务端的 usage.*。
  for (const args of [['film-get'], ['film-get', '--id', film, '--bogus', '1'], ['nope'], [], ['film-put', '--id', film, '--json', '{bad'], ['film-put', '--id', film, '--json', '{}', '--body-file', mesh]]) {
    const out = await cliJson(args, { token });
    assert.deepEqual([out.code, out.env.error.code, out.env.exitCode], [2, 'usage.bad-argument', 2], args.join(' '));
  }
  assert.equal((await cliJson(['guide'])).code, 2, '没有令牌');
  assert.equal((await cliJson(['card-get', '--id', 'no.such.card'], { token: account })).code, 2);
  assert.equal((await cliJson(['explain', '--id', film, '--path', 'title'], { token })).code, 2, '默认片的 title 没有生效值');
  // 4：contract.* 与 auth.*。
  const rev = upload.env.data.rev;
  const rejected = await cliJson(['film-put', '--id', film, '--json', JSON.stringify({ ...typo, rev })], { token });
  assert.deepEqual([rejected.code, rejected.env.error.code], [4, 'contract.unknown-key']);
  assert.equal((await cliJson(['film-get', '--id', film], { token: account })).code, 4);
  // applyFixes 查询参数：机器修法把上一条的错键改对。
  const fixed = await cliJson(['film-put', '--id', film, '--applyFixes', 'machine', '--json', JSON.stringify({ rev })], { token });
  assert.deepEqual([fixed.code, fixed.env.data.rev], [0, rev + 1]);
  // 5：busy.rev-conflict。
  const stale = await cliJson(['film-put', '--id', film, '--json', JSON.stringify({ ...typo, rev })], { token });
  assert.deepEqual([stale.code, stale.env.error.code, stale.env.data.latestRev], [5, 'busy.rev-conflict', rev + 1]);
  // 3：真实服务的 env.*（查找表缺失），以及连不上服务。
  const lut = await cliJson(['film-put', '--id', film, '--json', JSON.stringify({ format: 'patch/0.1', rev: rev + 1, ops: [{ op: 'set', path: 'style/view/scene', value: 'absent-lut' }] })], { token });
  assert.equal(lut.code, 3, JSON.stringify(lut.env));
  assert.match(lut.env.error.code, /^env\./);

  // 124 与对面不是北冥 API：真实服务造不出超时，用一个只回固定响应的 HTTP 服务。
  const stub = createServer((req, res) => {
    const timeout = req.url.startsWith('/v1/guide');
    res.writeHead(timeout ? 504 : 502, { 'content-type': timeout ? 'application/json' : 'text/html' });
    res.end(timeout ? JSON.stringify(fail('timeout.ffmpeg', '编码超时')) : '<h1>Bad Gateway</h1>');
  });
  await new Promise((done) => stub.listen(0, '127.0.0.1', done));
  const stubUrl = `http://127.0.0.1:${stub.address().port}`;
  try {
    assert.deepEqual([(await cliJson(['guide'], { url: stubUrl, token: account })).code, (await cliJson(['ledger', '--id', film], { url: stubUrl, token })).code], [124, 3]);
  } finally {
    await new Promise((done) => stub.close(done));
  }
  const down = await cliJson(['guide', '--url', stubUrl], { token: account });
  assert.deepEqual([down.code, down.env.error.code], [3, 'env.missing-tool']);
});

test('A9-9 原有 issue-token 与 serve 子命令照旧：两个进程、同一数据目录', { timeout: 60000 }, async () => {
  const dataDir = mkdtempSync(join(root, 'serve-'));
  // 账户名故意取一个动词名：不能被当成薄壳子命令。
  const issued = await cli(['issue-token', '--data-dir', dataDir, '--name', 'guide']);
  assert.equal(issued.code, 0);
  assert.match(issued.stdout.trim(), /^bma_[0-9a-f]{48}$/);
  const bad = await cli(['serve', 'extra', '--data-dir', dataDir]);
  assert.deepEqual([bad.code, bad.stdout], [2, '']);
  assert.match(bad.stderr, /issue-token\|serve/);
  const child = spawn(process.execPath, [CLI, '--data-dir', dataDir, 'serve', '--port', '0'], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    const url = await new Promise((done, reject) => {
      createInterface({ input: child.stdout }).once('line', done);
      child.once('exit', (code) => reject(new Error(`serve 提前退出：${code}`)));
    });
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
    const guide = await cliJson(['guide'], { url, token: issued.stdout.trim() });
    assert.deepEqual([guide.code, guide.env.ok], [0, true]);
  } finally {
    child.kill('SIGTERM');
    await new Promise((done) => (child.exitCode === null ? child.once('exit', done) : done()));
  }
});

test('A9-10 README 不超过 1500 token，细则在 DETAILS.md', () => {
  const readme = readFileSync(new URL('./README.md', import.meta.url));
  assert.ok(Math.ceil(readme.length / 3.5) <= 1500, `README 估算 ${Math.ceil(readme.length / 3.5)} token`);
  assert.ok(readme.includes('./DETAILS.md') && existsSync(new URL('./DETAILS.md', import.meta.url)));
});

/* ---------------- 二轮回归：一审 G_REV-R1-A9 的 6 项 ---------------- */

test('A9-13 CLI 退出码只落在冻结集合里：没登记的前缀不管信封自带什么 exitCode 都是 1', async () => {
  const table = [['usage.x', 2], ['env.x', 3], ['contract.x', 4], ['auth.x', 4], ['busy.x', 5], ['timeout.x', 124], ['failure.x', 1], ['weird.x', 1], ['pred.x', 1], ['qa.x', 1], ['', 1]];
  for (const [code, want] of table) for (const exitCode of [42, 0, undefined, '7']) assert.equal(exitCodeForEnvelope({ ok: false, exitCode, error: { code } }), want, `${code} ${exitCode}`);
  assert.equal(exitCodeForEnvelope({ ok: false, exitCode: 42 }), 1);

  // 真实子进程对回环服务：令牌写成「错误码|exitCode」，服务照着回失败信封。
  const stub = await stubApi((url, req) => {
    const [code, exitCode] = req.headers.authorization.slice('Bearer '.length).split('|');
    return [500, { format: 'envelope/0.1', ok: false, ...(exitCode && { exitCode: Number(exitCode) }), error: { code, message: '夹具' } }];
  });
  try {
    for (const [token, want] of [['weird.thing|42', 1], ['weird.thing', 1], ['pred.gate|4', 1], ['qa.gate|4', 1], ['failure.ffmpeg|1', 1], ['auth.base-readonly|4', 4], ['busy.rev-conflict|42', 5]]) {
      const out = await cliJson(['guide'], { url: stub.url, token });
      assert.deepEqual([out.code, out.env.error.code], [want, token.split('|')[0]], token);
    }
  } finally {
    await stub.close();
  }
});

test('A9-14 HTTP 非 2xx 配成功信封不算成功：CLI 退出 3；正常失败信封保留原码与诊断', async () => {
  const stub = await stubApi((url, req) => ({
    lie: [503, ok({ data: { verbs: [] } })],
    down: [503, fail('env.ffmpeg-missing', '找不到 ffmpeg', { diagnostics: [{ code: 'env.ffmpeg-missing', message: '装 FFmpeg' }] })],
    fine: [200, ok({ data: { verbs: [] } })],
  })[req.headers.authorization.slice('Bearer '.length)]);
  try {
    const lie = await cliJson(['guide'], { url: stub.url, token: 'lie' });
    assert.deepEqual([lie.code, lie.env.ok, lie.env.exitCode, lie.env.error.code], [3, false, 3, 'env.missing-tool']);
    assert.match(lie.env.error.message, /HTTP 503/);
    const down = await cliJson(['guide'], { url: stub.url, token: 'down' });
    assert.deepEqual([down.code, down.env.error.code, down.env.diagnostics.length], [3, 'env.ffmpeg-missing', 1]);
    assert.equal((await cliJson(['guide'], { url: stub.url, token: 'fine' })).code, 0);
  } finally {
    await stub.close();
  }
});

test('A9-16 README 写明不带 --out 时出原始字节', () => {
  assert.match(readFileSync(new URL('./README.md', import.meta.url), 'utf8'), /不带 `--out`[^。]*原始字节/);
});

/* ---------------- 二审（G_REV-R2-A9）收口：取图地址跟合同走、不跟重定向 ---------------- */

/** 进程内跑命令行薄壳，交回 { code, env }（服务端和测试同进程） */
async function shell(args, { url = api.url, token = account, ...opts } = {}) {
  let line = '';
  const code = await runApiCli([...args, '--url', url, '--token', token], { env: {}, stdout: { write(text) { line += text; } }, ...opts });
  return { code, env: JSON.parse(line) };
}
const png = () => new Response(PNG, { headers: { 'content-type': 'application/octet-stream' } });

const SUFFIXED = '/r4/archive/{id}/media/{name}/download';

/** 临时改掉内存里合同的 artifacts 路径模板（服务端和薄壳读的是同一份 ROUTES），跑完改回去 */
async function withArtifactsPath(path, run) {
  const route = ROUTES.find((r) => r.id === 'artifacts');
  const frozen = route.path;
  route.path = path;
  try { return await run(); } finally { route.path = frozen; }
}

test('A9-22 {name} 后面还有固定路径段时产物名整段转义：签发和命令行都对得上服务端路由器', async () => {
  const routes = ROUTES.map((r) => (r.id === 'artifacts' ? { ...r, path: SUFFIXED } : r));
  const name = 's/rev 1/contact.png';
  const issued = artifactUrl(routes, 'f_9', name);
  assert.equal(issued, '/r4/archive/f_9/media/s%2Frev%201%2Fcontact.png/download');
  assert.equal(artifactUrl(ROUTES, 'f_9', name), '/v1/films/f_9/artifacts/s/rev%201/contact.png', '{name} 在末段时 / 留着');
  await withArtifactsPath(SUFFIXED, () => assert.deepEqual(matchRoute('GET', issued).params, { id: 'f_9', name }, '冻结的路由器把签发的地址对回原产物名'));
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push(`${init.method} ${new URL(url).pathname}`);
    return png();
  };
  const out = join(root, 'a9-22.png');
  let line = '';
  assert.equal(await runApiCli(['artifacts', '--id', 'f_9', '--name', name, '--out', out, '--url', 'http://stub.invalid', '--token', 'ws'], { routes, fetchImpl, env: {}, stdout: { write(text) { line += text; } } }), 0);
  assert.equal(JSON.parse(line).data.mimeType, 'image/png');
  assert.deepEqual(readFileSync(out), PNG);
  assert.deepEqual(seen, [`GET ${issued}`]);
});

test('A9-23 产物名里带 # 照样认图片：默认路由和 {name}/download 后缀路由下，命令行落盘交回完整的 PNG', { timeout: 60000 }, async () => {
  const name = 'sheets/rev1-draft/contact#2.png';
  const made = (await shell(['films-create', '--json', '{}'])).env.data;
  putArtifact(made.film, name, PNG);
  for (const template of [ROUTES.find((r) => r.id === 'artifacts').path, SUFFIXED]) {
    await withArtifactsPath(template, async () => {
      assert.match(artifactUrl(ROUTES, made.film, name), /contact%232\.png(\/download)?$/, '# 在地址里是 %23');
      const out = join(root, 'a9-23.png');
      const got = await shell(['artifacts', '--id', made.film, '--name', name, '--out', out], { token: made.token });
      assert.equal(got.code, 0);
      assert.deepEqual([got.env.data.mimeType, got.env.data.sha256], ['image/png', sha(PNG)], `${template}：命令行摘要认出 PNG`);
      assert.deepEqual(readFileSync(out), PNG);
      rmSync(out);
    });
  }
  assert.deepEqual([imageMime('', 'a#2.png'), imageMime('application/octet-stream', 's/c?v=1.JPEG'), imageMime('', 'a.png#2'), imageMime('', 'a.constructor')], ['image/png', 'image/jpeg', null, null], '产物名是解码后的字面量，# 和 ? 不是地址分隔符，只看末尾的扩展名');
});

test('A9-24 产物名里带 ? 过不了工作区的跨平台路径规则：默认路由和 {name}/download 后缀路由下，命令行薄壳把真实服务的 HTTP 422 contract.bad-path 原样交回，不出图、不落盘', { timeout: 60000 }, async () => {
  const name = 'sheets/rev1-draft/contact?2.png';
  const made = (await shell(['films-create', '--json', '{}'])).env.data;
  for (const template of [ROUTES.find((r) => r.id === 'artifacts').path, SUFFIXED]) {
    await withArtifactsPath(template, async () => {
      const ref = artifactUrl(ROUTES, made.film, name);
      assert.match(ref, /contact%3F2\.png(\/download)?$/, '? 在地址里是 %3F，不当查询串发出去');
      // 拒收的是服务端的工作区路径规则（safePath），不是薄壳：直接请求同一个地址也是 422。
      assert.equal((await fetch(api.url + ref, { headers: { authorization: `Bearer ${made.token}` } })).status, 422, template);
      const out = join(root, 'a9-24.png');
      let line = '';
      assert.equal(await runApiCli(['artifacts', '--id', made.film, '--name', name, '--out', out, '--url', api.url, '--token', made.token], { env: {}, stdout: { write(text) { line += text; } } }), 4, `${template}：contract. 前缀退出 4`);
      assert.deepEqual([JSON.parse(line).ok, JSON.parse(line).error.code, existsSync(out)], [false, 'contract.bad-path', false], `${template}：命令行交回同一个错误码，不留文件`);
    });
  }
});

test('A9-21 带令牌的请求不跟重定向：命令行遇到 302 报错，令牌不到别的服务', { timeout: 60000 }, async () => {
  // 真实 fetch 对真实的回环服务：本服务把请求 302 到另一个服务，那个服务一次请求都不该收到。
  const evil = await stubApi(() => [200, PNG]);
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(302, { location: `${evil.url}${req.url}` });
    res.end();
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await shell(['film-get', '--id', 'f_9'], { url, token: 'ws-secret' })).env.error.code, 'env.missing-tool');
    const out = await cli(['artifacts', '--id', 'f_9', '--name', 'a.png'], { url, token: 'ws-secret', encoding: 'buffer' });
    assert.equal(out.code, 3, '命令行薄壳同样不跟重定向');
    assert.deepEqual(evil.hits, [], '带令牌的请求一次都没到别的服务');
  } finally {
    await new Promise((done) => server.close(done));
    await evil.close();
  }
});

test('A9-17 film-get 连续返回同摘要全文时复用已打开的落盘文件', async (t) => {
  const { film, token } = (await shell(['films-create', '--json', '{}'])).env.data;
  const update = await shell(['film-put', '--id', film, '--json', JSON.stringify({ format: 'patch/0.1', rev: 1, ops: [{ op: 'set', path: 'title', value: 'SPILL'.repeat(3000) }] })], { token });
  assert.equal(update.code, 0, JSON.stringify(update.env));
  // 全文摘要包含请求耗时，两次请求使用同一单调时钟读数。
  const now = process.hrtime.bigint();
  t.mock.method(process.hrtime, 'bigint', () => now);
  const getRef = async () => {
    const result = await shell(['film-get', '--id', film], { token });
    assert.equal(result.code, 0, JSON.stringify(result.env));
    return result.env.outputs.find(o => o.kind === 'response').url;
  };
  const ref = await getRef();
  const name = ref.split('/').at(-1);
  assert.match(name, /^response-[0-9a-f]{64}\.json$/);
  const file = join(root, 'films', film, 'deliver', name);
  const held = openSync(file, 'r');
  try {
    fs.utimesSync(file, 1, 1);
    const before = statSync(file);
    assert.equal(await getRef(), ref);
    const after = statSync(file);
    assert.deepEqual([after.ino, after.mtimeMs], [before.ino, before.mtimeMs], '同摘要全文必须复用已打开的文件');
  } finally { closeSync(held); }
});

/**
 * 确定性请求收尾观察器：拦截 http.Server 的 request 处理 Promise 与 unhandledRejection，
 * 不依赖脆弱的墙钟超时赛跑磁盘 fsync；一旦处理函数未捕获拒绝或返回后未结束响应（拖挂连接），
 * 立即通过 AbortController 中止客户端 fetch 并留下精确证据。
 */
function observeServerRequests(server) {
  const [original] = server.listeners('request');
  assert.equal(typeof original, 'function', 'server 必须挂有 request 处理函数');
  server.removeListener('request', original);
  const ac = new AbortController();
  const rejections = [];
  const records = [];
  const pending = [];
  const onReject = (reason) => {
    rejections.push(reason);
    if (!ac.signal.aborted) ac.abort(reason);
  };
  process.on('unhandledRejection', onReject);
  const wrapped = (req, res) => {
    const p = Promise.resolve().then(() => original(req, res)).then(
      () => {
        const rec = { rejected: false, ended: res.writableEnded, destroyed: res.destroyed };
        records.push(rec);
        if (!res.writableEnded && !res.destroyed && !ac.signal.aborted) {
          ac.abort(new Error('服务端请求处理函数已返回但未结束响应（拖挂连接）'));
        }
        return rec;
      },
      (err) => {
        const rec = { rejected: true, err, ended: res.writableEnded, destroyed: res.destroyed };
        records.push(rec);
        rejections.push(err);
        if (!ac.signal.aborted) ac.abort(err);
        return rec;
      },
    );
    pending.push(p);
  };
  server.on('request', wrapped);
  return {
    signal: ac.signal,
    rejections,
    records,
    settleAll: () => Promise.all(pending),
    restore() {
      process.off('unhandledRejection', onReject);
      server.removeListener('request', wrapped);
      server.on('request', original);
    },
  };
}

test('A9-17 回归（spill 幂等复用与落盘异常兜底）：重复截断复用同摘要全文不覆盖 rename，落盘失败立即 500 不挂死、零 unhandledRejection', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'beiming-spill-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'response.json'), bytes = Buffer.from('固定全文');
  const digest = createHash('sha256').update(bytes).digest('hex');
  await persistSpillFile({ file, bytes, digest });
  const held = openSync(file, 'r');
  try {
    const before = statSync(file);
    await persistSpillFile({ file, bytes, digest });
    const after = statSync(file);
    assert.deepEqual([after.ino, after.mtimeMs], [before.ino, before.mtimeMs]);
  } finally { closeSync(held); }
  if (process.platform !== 'win32') {
    const link = join(dir, 'alias');
    symlinkSync(file, link);
    await persistSpillFile({ file: link, bytes, digest });
    assert.ok(lstatSync(link).isFile());
  }
  const busyFile = join(dir, 'busy.json');
  const original = fs.lstatSync;
  const stat = t.mock.method(fs, 'lstatSync', (path, ...args) => {
    if (path === busyFile) throw Object.assign(new Error('占用'), { code: 'EBUSY' });
    return original(path, ...args);
  });
  syncBuiltinESMExports();
  try {
    await persistSpillFile({ file: busyFile, bytes, digest });
    assert.deepEqual(readFileSync(busyFile), bytes);
    assert.ok(stat.mock.callCount() > 0);
  } finally { stat.mock.restore(); syncBuiltinESMExports(); }
  const title = 'SPILL'.repeat(3000);
  // ② 模拟 deliver 路径不可写导致 spill 落盘真实失败：服务端必须自己收口返回 500 INTERNAL_BUG，不得 unhandledRejection 或拖挂连接。
  const badDir = mkdtempSync(join(tmpdir(), 'beiming-spill-fail-'));
  t.after(() => rmSync(badDir, { recursive: true, force: true }));
  const badAccount = issueAccountToken(badDir);
  const logs = [];
  const badApi = await startServer({ dataDir: badDir, port: 0, reviewer: null, onLog: (entry) => logs.push(entry) });
  t.after(() => badApi.close());
  const badFilm = (await shell(['films-create', '--json', '{}'], { url: badApi.url, token: badAccount })).env.data;
  assert.equal((await shell(['film-put', '--id', badFilm.film, '--json', JSON.stringify({ format: 'patch/0.1', rev: 1, ops: [{ op: 'set', path: 'title', value: title }] })], { url: badApi.url, token: badFilm.token })).code, 0);
  const deliverDir = join(badDir, 'films', badFilm.film, 'deliver');
  rmSync(deliverDir, { recursive: true, force: true });
  writeFileSync(deliverDir, 'block-deliver-dir');
  const guard = observeServerRequests(badApi.server);
  try {
    const res = await fetch(`${badApi.url}/v1/films/${badFilm.film}/film`, {
      headers: { authorization: `Bearer ${badFilm.token}` },
      signal: guard.signal,
    });
    const [handled] = await guard.settleAll();
    assert.deepEqual(handled, { rejected: false, ended: true, destroyed: false }, '请求处理函数必须自行收口并结束响应，不得拖挂连接');
    assert.equal(res.status, 500, 'spill 落盘失败必须收口返回 HTTP 500');
    const env = await res.json();
    assert.equal(env.ok, false);
    assert.equal(env.error.code, 'INTERNAL_BUG');
    assert.equal(guard.rejections.length, 0, '服务端后置阶段抛错不得产生 unhandledRejection');
    const entry = logs.find((e) => e.code === 'INTERNAL_BUG');
    assert.ok(entry, '应记录脱敏 INTERNAL_BUG 日志');
    assert.equal(env.data.runId, entry.runId, '500 信封必须是外层 catch 兜底写回的：runId 与同一次失败的 INTERNAL_BUG 日志对得上');
    const reproDir = join(badDir, 'errors', entry.runId, 'repro');
    assert.equal(fs.readdirSync(reproDir).length, 6, '兜底 500 应同步落盘完整 6 文件复现包');

    // ③ 并发突发 + 双重故障（deliver 与 errors 同时不可写）：8 路并发仍全部 500 收口、零拖挂、零 unhandledRejection
    const burst = await Promise.all(Array.from({ length: 8 }, async () => {
      const r = await fetch(`${badApi.url}/v1/films/${badFilm.film}/film`, {
        headers: { authorization: `Bearer ${badFilm.token}` },
        signal: guard.signal,
      });
      return { status: r.status, env: await r.json() };
    }));
    await guard.settleAll();
    assert.equal(burst.length, 8);
    const runIds = new Set(burst.map((b) => b.env.data.runId));
    assert.equal(runIds.size, 8, '8 路并发 500 应各自对应唯一 runId');
    for (const item of burst) {
      assert.equal(item.status, 500);
      assert.equal(item.env.ok, false);
      assert.equal(item.env.error.code, 'INTERNAL_BUG');
    }
    const errorsDir = join(badDir, 'errors');
    rmSync(errorsDir, { recursive: true, force: true });
    writeFileSync(errorsDir, 'block-errors-dir');
    const dualRes = await fetch(`${badApi.url}/v1/films/${badFilm.film}/film`, {
      headers: { authorization: `Bearer ${badFilm.token}` },
      signal: guard.signal,
    });
    await guard.settleAll();
    assert.equal(dualRes.status, 500, 'spill 与 repro 双重落盘失败仍必须立即收口返回 HTTP 500');
    const dualEnv = await dualRes.json();
    assert.equal(dualEnv.ok, false);
    assert.equal(dualEnv.error.code, 'INTERNAL_BUG');
    assert.ok(logs.some((e) => e.code === 'REPRO_WRITE_FAILED' && e.runId === dualEnv.data.runId), '复现包落盘失败应记录关联 REPRO_WRITE_FAILED 日志');
    assert.equal(guard.rejections.length, 0);
    assert.equal(guard.records.length, 10);
    assert.ok(guard.records.every((r) => !r.rejected && r.ended && !r.destroyed), '全部 10 次异常请求都必须干净结束响应');
  } finally {
    guard.restore();
  }
  const closed = await badApi.close();
  assert.equal(closed.complete, true, '所有异常请求收口后服务端关闭不得残留挂起连接');
  assert.equal(closed.timedOut, false);
});

test('A9-17 负向守卫：确定性观察器可立即捕获未捕获拒绝与静默拖挂，sendFallbackError 三分支契约完备', async (t) => {
  // 1) 负向验证：若服务端存在旧缺陷（async 处理函数抛未捕获拒绝，或吞错后忘记 res.end），观察器必须零墙钟立即中止 fetch
  for (const mode of ['reject', 'silent-hang']) {
    const broken = createServer(async (_req, _res) => {
      if (mode === 'reject') throw new Error('simulated spill rejection');
      // silent-hang: 返回但不调用 res.end()
    });
    await new Promise((done) => broken.listen(0, '127.0.0.1', done));
    t.after(() => new Promise((done) => { broken.closeAllConnections?.(); broken.close(done); }));
    const guard = observeServerRequests(broken);
    try {
      await assert.rejects(
        fetch(`http://127.0.0.1:${broken.address().port}/probe`, { signal: guard.signal }),
        mode === 'reject' ? /simulated spill rejection/ : /拖挂连接/,
        `${mode} 必须被确定性观察器立即拦截`,
      );
      const [rec] = await guard.settleAll();
      assert.equal(rec.ended, false);
      if (mode === 'reject') assert.equal(rec.rejected, true);
      else assert.equal(rec.rejected, false);
    } finally {
      guard.restore();
    }
  }

  // 2) sendFallbackError 三分支单元契约：未发头写 500 JSON、已发头未结束 destroy、已销毁静默安全退出
  const makeFakeRes = (init = {}) => {
    const state = { headersSent: false, writableEnded: false, destroyed: false, headers: {}, status: null, body: '', destroyedWith: null, ...init };
    return {
      state,
      get headersSent() { return state.headersSent; },
      get writableEnded() { return state.writableEnded; },
      get destroyed() { return state.destroyed; },
      setHeader(k, v) { state.headers[k.toLowerCase()] = v; },
      writeHead(code, hdrs = {}) { state.status = code; state.headersSent = true; Object.assign(state.headers, hdrs); },
      end(chunk = '') { state.body += String(chunk); state.writableEnded = true; },
      destroy(err) { state.destroyed = true; state.destroyedWith = err; },
    };
  };
  const r1 = makeFakeRes();
  sendFallbackError(r1, { runId: 'run-1', wallMs: 7, limit: 600, shuttingDown: true, err: new Error('boom') });
  assert.equal(r1.state.status, 500);
  assert.equal(r1.state.writableEnded, true);
  assert.equal(r1.state.headers.connection, 'close');
  const parsed = JSON.parse(r1.state.body);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error.code, 'INTERNAL_BUG');
  assert.equal(parsed.data.runId, 'run-1');

  const r2 = makeFakeRes({ headersSent: true, writableEnded: false });
  const streamErr = new Error('mid-stream');
  sendFallbackError(r2, { runId: 'run-2', wallMs: 3, limit: 600, shuttingDown: false, err: streamErr });
  assert.equal(r2.state.destroyed, true);
  assert.equal(r2.state.destroyedWith, streamErr);

  const r3 = makeFakeRes({ destroyed: true });
  sendFallbackError(r3, { runId: 'run-3', wallMs: 1, limit: 600, shuttingDown: false, err: new Error('ignored') });
  assert.equal(r3.state.status, null);
  assert.equal(r3.state.writableEnded, false);
});
