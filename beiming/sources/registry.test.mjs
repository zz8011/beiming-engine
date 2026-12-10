// 执行器注册表、内建帧源驱动、进程外外部帧源插件驱动的单元测试。进程外部分只起 process.execPath（参考实现 ipc-demo-plugin.mjs 和几个临时脚本），
// 不依赖 FFmpeg、浏览器、Blender；临时路径比较用 realpathSync.native，脚本里的 URL 用 pathToFileURL 生成。
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import timers from 'node:timers';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, after, before } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { evaluateSourceConformance } from '../kernel/conformance/suite.mjs';
import { loadContracts } from '../kernel/contracts/validate.mjs';
import { checkL1, runPureFunctionGate, verifySampledBboxes } from '../verify/index.mjs';
import { caps as coreCaps, computeCoreExecutorDigest } from './core/caps.mjs';
import { CAPS, EXECUTOR_DIGEST, NAME, planRender, renderFrame, SCENE, VERSION } from './ipc-demo-plugin.mjs';
import * as sources from './index.mjs';
import { createBuiltinRegistry, createExecutorRegistry, createIpcSourceDriver, descendantsOf, executorDigestOf, isValidExecutorDigest, isValidSourceName, parseWindowsListing, planExtRender, windowsSweepFailure, WINDOWS_INHERITED_ENV, WINDOWS_PROCESS_LISTING } from './registry.mjs';

// 超时在时限附近就报、宽限期满才升级到强杀，都是对墙钟耗时的上界断言：和别的测试并发时互相挤占处理器，判法就不准，所以这个文件单独跑
export const BEIMING_TEST_SERIAL = '进程外驱动的超时与强杀按墙钟计时，和别的测试同时跑会互相挤占处理器';

const PLUGIN = realpathSync.native(fileURLToPath(new URL('./ipc-demo-plugin.mjs', import.meta.url)));
const minimalFilm = JSON.parse(readFileSync(new URL('../kernel/contracts/film/examples/minimal.json', import.meta.url), 'utf8'));
const DIGEST_RE = /^sha256:[a-f0-9]{64}$/;
const SIZE = [640, 360];
const thrownOf = (fn) => { try { fn(); return null; } catch (e) { return e; } };
const codeOf = (fn) => { const e = thrownOf(fn); return e ? e.code ?? e : null; };
const rejectCode = (promise) => promise.then(() => null, (e) => e.code ?? String(e));

let root;
before(() => { root = mkdtempSync(join(tmpdir(), 'beiming-ipc-')); });
after(() => { rmSync(root, { recursive: true, force: true }); });
const real = (p) => realpathSync.native(p);

/** 写一个临时的进程外脚本（ESM），返回它的真实路径。脚本里能用 send、CAPS、PIDFILE */
function helper(name, body) {
  const file = join(root, `${name}.mjs`);
  writeFileSync(file, `import { createInterface } from 'node:readline';
import { CAPS } from ${JSON.stringify(pathToFileURL(PLUGIN).href)};
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
const PIDFILE = ${JSON.stringify(join(root, `${name}.pid`))};
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
${body}
`);
  return real(file);
}

// 回环境变量名表、工作目录的探针：open 的回包里带
const ENV_PROBE = helper('env-probe', `
for await (const line of lines) {
  const { id, op, ...params } = JSON.parse(line);
  if (op === 'caps') send({ id, ok: true, result: CAPS });
  else if (op === 'open') send({ id, ok: true, result: { sessionId: 1, manifest: { frames: 1, env: Object.keys(process.env).sort(), cwd: process.cwd(), args: params.input.shot.id } } });
  else if (op === 'close') send({ id, ok: true, result: null });
}`);
// 收到 open 就写一行超长回包（没有换行）并且不等了
const FLOOD = helper('flood', `
import { writeFileSync } from 'node:fs';
for await (const line of lines) {
  const { id, op } = JSON.parse(line);
  if (op === 'caps') send({ id, ok: true, result: CAPS });
  else if (op === 'open') { writeFileSync(PIDFILE, String(process.pid)); process.stdout.write('x'.repeat(65536) + '\\n'); }
}`);
// 启动后立刻起孙进程并落盘两个 pid，caps 照常应答，open 不回包（保证 driver.start() 返回时孙进程已就绪且 PIDFILE 已写出）
const STALL = helper('stall', `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const grandchild = spawn(process.execPath, ['--input-type=module', '-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore' });
writeFileSync(PIDFILE, JSON.stringify([process.pid, grandchild.pid]));
for await (const line of lines) {
  const { id, op } = JSON.parse(line);
  if (op === 'caps') send({ id, ok: true, result: CAPS });
}`);
// 坏协议的各种写法，按命令行第一个参数选
const BAD = helper('bad', `
import { writeFileSync } from 'node:fs';
const MODE = process.argv[2];
// 进程一起来就记下自己的 pid：握手被拒之后，测试据此确认进程真的结束了
writeFileSync(PIDFILE, String(process.pid));
const { executorDigest: _digest, ...noDigest } = CAPS;
const { language: _language, ...noLanguage } = CAPS;
const variants = {
  'no-language': noLanguage,
  'no-digest': noDigest,
  'no-meta': { ...CAPS, outputs: { ...CAPS.outputs, meta: false } },
  'no-random': { ...CAPS, randomAccess: false },
  'wrong-id': { ...CAPS, id: 'ext.other' },
  'other-final': { ...CAPS, final: { samples: 2, scale: 1 } },
  'range': { ...CAPS, granularity: 'range' },
  'limited-meta': { ...CAPS, conformance: 'limited' },
};
if (MODE === 'exit-before-caps') process.exit(3);
for await (const line of lines) {
  const { id, op } = JSON.parse(line);
  if (op === 'caps') {
    if (MODE === 'garbage') process.stdout.write('this is not json\\n');
    else if (MODE === 'no-ok') send({ id });
    else if (MODE === 'bad-id') send({ id: 99, ok: true, result: CAPS });
    else if (variants[MODE]) send({ id, ok: true, result: variants[MODE] });
    else send({ id, ok: true, result: CAPS });
  } else if (op === 'open') {
    if (MODE === 'exit-on-open') process.exit(7);
    if (MODE === 'bad-code') send({ id, ok: false, error: { code: 'not.a-registered-code', message: 'x' } });
    if (MODE === 'bad-error-shape') send({ id, ok: false, error: { code: 42 } });
    if (MODE === 'no-result') send({ id, ok: true });
    if (MODE === 'no-manifest') send({ id, ok: true, result: { sessionId: 1 } });
    if (MODE === 'garbage-on-open') process.stdout.write('{oops\\n');
    if (MODE === 'bad-render' || MODE === 'no-layers') send({ id, ok: true, result: { sessionId: 1, manifest: { frames: 1 } } });
  } else if (op === 'render' && MODE === 'bad-render') send({ id, ok: true, result: { meta: {} } });
  else if (op === 'render' && MODE === 'no-layers') send({ id, ok: true, result: { meta: { a: 1 } } });
}
`);
// 不理 EOF、不理 SIGTERM，只有 SIGKILL 能结束：给 stop 的升级路径用
const STUBBORN = helper('stubborn', `
process.on('SIGTERM', () => {});
setInterval(() => {}, 1000);
lines.on('line', (line) => {
  const { id, op } = JSON.parse(line);
  if (op === 'caps') send({ id, ok: true, result: CAPS });
});
`);
// 收到 open 起一个孙进程、把两个 pid 写下来，然后自己立刻退出（stdin 还没关）：父进程走了，后代还在
const ORPHAN = helper('orphan', `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const grandchild = spawn(process.execPath, ['--input-type=module', '-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore' });
for await (const line of lines) {
  const { id, op } = JSON.parse(line);
  if (op === 'caps') send({ id, ok: true, result: CAPS });
  else if (op === 'open') { writeFileSync(PIDFILE, JSON.stringify([process.pid, grandchild.pid])); process.exit(0); }
}
`);
// 收到 open 写一行带换行的超长回包：内容是合法 JSON，只是比上限长（换行符和内容在同一次 write 里）
const PADDED = helper('padded', `
import { writeFileSync } from 'node:fs';
for await (const line of lines) {
  const { id, op } = JSON.parse(line);
  if (op === 'caps') send({ id, ok: true, result: CAPS });
  else if (op === 'open') {
    writeFileSync(PIDFILE, String(process.pid));
    process.stdout.write(JSON.stringify({ id, ok: true, result: { sessionId: 1, manifest: { frames: 1, pad: 'p'.repeat(10000) } } }) + '\\n');
  }
}
`);
// 每收到一次 caps 就把自己的 pid 追加一行：起了几个进程、握手了几次，数这个文件；open 的 manifest 里带自己的 pid，render 只交元数据
const COUNT = helper('count', `
import { appendFileSync } from 'node:fs';
for await (const line of lines) {
  const { id, op, ...params } = JSON.parse(line);
  if (op === 'caps') { appendFileSync(PIDFILE, String(process.pid) + '\\n'); send({ id, ok: true, result: CAPS }); }
  else if (op === 'open') send({ id, ok: true, result: { sessionId: 1, manifest: { frames: 1, pid: process.pid } } });
  else if (op === 'render') send({ id, ok: true, result: { meta: { frame: params.frame }, layers: {} } });
  else if (op === 'close') send({ id, ok: true, result: null });
}
`);
// 第一次握手之前就退出（退出码 3），之后每次都正常：start() 失败之后能不能再起
const FLAKY = helper('flaky', `
import { existsSync, writeFileSync } from 'node:fs';
if (!existsSync(PIDFILE)) { writeFileSync(PIDFILE, String(process.pid)); process.exit(3); }
for await (const line of lines) {
  const { id, op } = JSON.parse(line);
  if (op === 'caps') send({ id, ok: true, result: CAPS });
  else if (op === 'open') send({ id, ok: true, result: { sessionId: 1, manifest: { frames: 1 } } });
  else if (op === 'close') send({ id, ok: true, result: null });
}
`);
// 握手时先起一个孙进程、把两个 pid 写下来，然后不回答就退出（退出码 3）：起失败之后孙进程不能留着
const DYING = helper('dying', `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const grandchild = spawn(process.execPath, ['--input-type=module', '-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore' });
for await (const line of lines) {
  const { id, op } = JSON.parse(line);
  if (op === 'caps') { writeFileSync(PIDFILE, JSON.stringify([process.pid, grandchild.pid])); process.exit(3); }
}
`);
// open 报的帧数比镜头要的多
const LIAR = helper('liar', `
for await (const line of lines) {
  const { id, op } = JSON.parse(line);
  if (op === 'caps') send({ id, ok: true, result: CAPS });
  else if (op === 'open') send({ id, ok: true, result: { sessionId: 1, manifest: { frames: 5 } } });
  else if (op === 'close') send({ id, ok: true, result: null });
}
`);
// 照请求老实出层的脚本（要的每个像素层写一份字节全 0 的文件，层引用照实写），再按 MODE 往回包里掺一种错：
// 命令行参数是 MODE、工作区外的目录 OUTSIDE（符号链接指向那里）、可选的能力声明文件
const CRAFT = helper('craft', `
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
const MODE = process.argv[2];
const OUTSIDE = process.argv[3];
const DECLARED = process.argv[4] ? JSON.parse(readFileSync(process.argv[4], 'utf8')) : CAPS;
const PARTS = { color: ['R', 'G', 'B', 'A'], depth: ['Z'], objectId: ['id'], normal: ['X', 'Y', 'Z'], 'lightgroup:*': ['R', 'G', 'B'] };
const keyOf = (n) => (n.startsWith('lightgroup:') ? 'lightgroup:*' : n);
let w = 0;
let h = 0;
let workspace = null;
const sha = (b) => 'sha256:' + createHash('sha256').update(b).digest('hex');
for await (const line of lines) {
  const { id, op, ...params } = JSON.parse(line);
  if (op === 'caps') send({ id, ok: true, result: DECLARED });
  else if (op === 'open') { [w, h] = params.input.output.size; workspace = params.env.workspace; send({ id, ok: true, result: { sessionId: 1, manifest: { frames: 1 } } }); }
  else if (op === 'close') send({ id, ok: true, result: null });
  else if (op === 'render') {
    mkdirSync(join(workspace, 'f0000'), { recursive: true });
    const layers = {};
    for (const name of params.want) {
      if (name === 'meta') continue;
      // light-four：3 个分量的灯组层交 4 个分量；id-two：编号层交 2 个分量（id 加覆盖率）
      const listed = PARTS[keyOf(name)];
      const parts = keyOf(name) === 'lightgroup:*' && MODE === 'light-four' ? 4 : keyOf(name) === 'objectId' && MODE === 'id-two' ? 2 : listed.length;
      // 层文件名把输出名里不能进文件名的字符（冒号）换成下划线：层引用的 file 是工作区里的相对路径
      const file = 'f0000/' + name.replace(/[^A-Za-z0-9_-]/g, '_') + '.f32';
      const bytes = Buffer.alloc(w * h * parts * 4);
      writeFileSync(join(workspace, file), bytes);
      layers[name] = { file, shape: [h, w, parts], components: parts === listed.length ? listed : Array.from({ length: parts }, (_, i) => 'c' + i), hash: sha(bytes) };
    }
    const result = { meta: { format: 'meta/0.1' }, layers };
    const color = layers.color;
    switch (MODE) {
      case 'meta-undefined': delete result.meta; break;
      case 'meta-null': result.meta = null; break;
      case 'meta-number': result.meta = 7; break;
      case 'meta-string': result.meta = 'x'; break;
      case 'meta-array': result.meta = []; break;
      case 'no-layers': delete result.layers; break;
      case 'extra-layer': layers.depth = { ...color, file: 'f0000/depth.f32' }; break;
      case 'missing-layer': delete layers.color; break;
      case 'ref-string': layers.color = color.file; break;
      case 'file-empty': color.file = ''; break;
      case 'parent': color.file = '../outside.f32'; break;
      case 'absolute': color.file = join(OUTSIDE, 'color.f32'); break;
      case 'backslash': color.file = 'f0000\\\\color.f32'; break;
      case 'control': color.file = 'f0000/\\u0001color.f32'; break;
      case 'shape-size': color.shape = [h, w + 1, 4]; break;
      case 'shape-components': color.shape = [h, w, 3]; break;
      // components：次序颠倒；components-case：分量名的大小写不对；no-hash-color、no-hash-depth：层引用不带 hash；hash-shape：hash 不是字符串
      case 'components': color.components = ['B', 'G', 'R', 'A']; break;
      case 'components-case': color.components = ['r', 'g', 'b', 'a']; break;
      case 'no-hash-color': delete color.hash; break;
      case 'no-hash-depth': delete layers.depth.hash; break;
      case 'hash-shape': color.hash = ['sha256:' + '0'.repeat(64)]; break;
      case 'bytes': writeFileSync(join(workspace, color.file), Buffer.alloc(w * h * 16 - 4)); break;
      case 'hash': color.hash = 'sha256:' + '0'.repeat(64); break;
      case 'missing-file': rmSync(join(workspace, color.file)); break;
      case 'symlink-file': rmSync(join(workspace, color.file)); symlinkSync(join(OUTSIDE, 'color.f32'), join(workspace, color.file)); break;
      case 'symlink-dir': rmSync(join(workspace, 'f0000'), { recursive: true }); symlinkSync(OUTSIDE, join(workspace, 'f0000'), process.platform === 'win32' ? 'junction' : 'dir'); break;
      // 顶层带了契约没定义的字段（页面宿主场景参考通路另交的那两个键）：拒收，不透传
      case 'stray': result.exr = { file: '../outside.f32' }; result.objectId2x = { file: 'f0000/objectId_u32.f32' }; break;
    }
    send({ id, ok: true, result });
  }
}
`);

// render 回包里带层引用、但一个文件都不写（工作区也不建）：用来核「带了层引用才核工作区」
const NOROOM = helper('noroom', `
for await (const line of lines) {
  const { id, op } = JSON.parse(line);
  if (op === 'caps') send({ id, ok: true, result: CAPS });
  else if (op === 'open') send({ id, ok: true, result: { sessionId: 1, manifest: { frames: 1 } } });
  else if (op === 'render') send({ id, ok: true, result: { meta: { format: 'meta/0.1' }, layers: { color: { file: 'f0000/color.f32', shape: [${SIZE[1]}, ${SIZE[0]}, 4], components: ['R', 'G', 'B', 'A'], hash: 'sha256:' + '0'.repeat(64) } } } });
  else if (op === 'close') send({ id, ok: true, result: null });
}
`);

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const coded = (code) => (e) => e?.code === code && !(e instanceof TypeError) && !(e instanceof RangeError) && !(e instanceof SyntaxError);
const readPids = (name) => { const text = readFileSync(join(root, `${name}.pid`), 'utf8').trim(); return (text.startsWith('[') ? JSON.parse(text) : [Number(text)]).flat(); };
/** 等这些 pid 都不在了；返回还活着的 */
async function waitDead(pids, ms = 8000) {
  const deadline = performance.now() + ms;
  while (pids.some(alive) && performance.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  return pids.filter(alive);
}
// 探针脚本只回握手和会话：给它们一个成形的镜头输入（帧数照给）
const probeInput = (frames = 1, id = 'x') => ({ film: 'f', output: { size: SIZE, fps: '24/1' }, shot: { id, source: NAME, in: 0, out: frames, seed: 7 } });
const demoDriver = (overrides = {}) => createIpcSourceDriver({ name: NAME, command: process.execPath, args: [PLUGIN, '--serve'], caps: CAPS, planRender, ...overrides });
const f32 = (buf) => new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
const u32 = (buf) => new Uint32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return (s[s.length >> 1] + s[(s.length - 1) >> 1]) / 2; };
const max = (xs) => Math.max(...xs);

/** 世界点经元数据里的相机矩阵（world 是 camera-to-world、proj 是投影，都按列主序）落到画面上的像素外沿坐标 */
function screenOf(camera, [w, h], [x, y, z]) {
  const m = camera.world, p = camera.proj;
  const dx = x - m[12], dy = y - m[13], dz = z - m[14];
  const c = [m[0] * dx + m[1] * dy + m[2] * dz, m[4] * dx + m[5] * dy + m[6] * dz, m[8] * dx + m[9] * dy + m[10] * dz];
  const clip = [
    p[0] * c[0] + p[4] * c[1] + p[8] * c[2] + p[12],
    p[1] * c[0] + p[5] * c[1] + p[9] * c[2] + p[13],
    p[3] * c[0] + p[7] * c[1] + p[11] * c[2] + p[15],
  ];
  return [((clip[0] / clip[2]) * 0.5 + 0.5) * w, (0.5 - (clip[1] / clip[2]) * 0.5) * h];
}

test('帧源名与执行器摘要的值域', () => {
  for (const name of ['three', 'blender', 'core', 'legacy-page', 'ext.a', 'ext.full-demo', 'ext.0-9']) assert.ok(isValidSourceName(name), name);
  for (const name of ['Ext.a', 'ext.', 'ext.-a', 'ext.A', 'ext.a.b', 'three.js', '', null, undefined, 3, 'extth']) assert.ok(!isValidSourceName(name), String(name));
  assert.ok(isValidExecutorDigest(EXECUTOR_DIGEST));
  for (const v of ['sha256:ABC', 'sha256:abc', `sha256:${'g'.repeat(64)}`, 'md5:abc', '', null, 7, {}]) assert.ok(!isValidExecutorDigest(v), String(v));
});

test('执行器注册表：增删查、重复拦截、list、resolveForShot、未登记抛 contract.unknown-source', () => {
  assert.equal(codeOf(() => createExecutorRegistry('x')), 'usage.bad-argument');
  const driver = (name, extra = {}) => ({ name, pool: 'graphics', lanes: ['batch-spot'], caps: () => ({ id: name }), planRender: () => ({}), start: async () => ({}), ...extra });
  const registry = createExecutorRegistry([driver('ext.b'), driver('ext.a', { pool: 'infer', lanes: ['interactive-warm', 'batch-spot'], executorDigest: EXECUTOR_DIGEST })]);
  assert.ok(Object.isFrozen(registry));
  assert.deepEqual(registry.list().map((d) => d.name), ['ext.a', 'ext.b'], 'list 按帧源名排序');
  assert.deepEqual(registry.list({ pool: 'infer' }).map((d) => d.name), ['ext.a']);
  assert.deepEqual(registry.list({ lane: 'interactive-warm' }).map((d) => d.name), ['ext.a']);
  assert.equal(registry.has('ext.a'), true);
  assert.equal(registry.has('ext.c'), false);
  assert.equal(registry.get('ext.a').executorDigest, EXECUTOR_DIGEST);
  assert.equal(codeOf(() => registry.get('ext.c')), 'contract.unknown-source');
  assert.equal(codeOf(() => registry.get('three')), 'contract.unknown-source', '没登记内建帧源名也一样');
  const copy = registry.list()[0];
  assert.ok(Object.isFrozen(copy), 'list 给的是不可变的浅拷贝');
  assert.ok(Object.isFrozen(copy.lanes) && Object.isFrozen(registry.get('ext.a').lanes), 'lanes 另存一份冻结的：拿到手的人改不动注册表里的驱动');
  assert.throws(() => registry.get('ext.a').lanes.push('batch-spot'), TypeError);
  assert.throws(() => registry.list({ lane: 'batch-spot' })[1].lanes.pop(), TypeError);
  assert.deepEqual(registry.get('ext.b').lanes, ['batch-spot'], '改 list 给出的拷贝不影响登记的驱动');
  assert.notEqual(copy, registry.get('ext.a'));
  assert.equal(registry.register(driver('ext.d')), registry, 'register 返回自身，可以链式写');
  assert.equal(registry.unregister('ext.d'), true);
  assert.equal(codeOf(() => registry.register(driver('ext.a'))), 'contract.bad-value', '重复登记');
  assert.equal(codeOf(() => registry.register(driver('Bad-Name'))), 'contract.bad-value');
  assert.equal(codeOf(() => registry.register(driver('ext.x', { executorDigest: 'sha256:short' }))), 'contract.bad-value');
  assert.equal(codeOf(() => registry.register(null)), 'usage.bad-argument');
  assert.equal(codeOf(() => registry.register(driver('ext.x', { pool: 'cpu' }))), 'usage.bad-argument');
  for (const lanes of [[], ['batch-spot', 'batch-spot'], ['nope'], 'batch-spot']) assert.equal(codeOf(() => registry.register(driver('ext.x', { lanes }))), 'usage.bad-argument');
  const { start: _s, ...noStart } = driver('ext.x');
  assert.equal(codeOf(() => registry.register(noStart)), 'usage.bad-argument');
  assert.equal(registry.unregister('ext.b'), true);
  assert.equal(registry.unregister('ext.b'), false);
  assert.equal(registry.has('ext.b'), false);
  const resolved = registry.resolveForShot({ source: 'ext.a' });
  assert.deepEqual({ name: resolved.name, pool: resolved.pool, lanes: resolved.lanes }, { name: 'ext.a', pool: 'infer', lanes: ['interactive-warm', 'batch-spot'] });
  assert.equal(registry.resolveForShot({ source: 'ext.a' }).driver, registry.get('ext.a'));
  assert.equal(codeOf(() => registry.resolveForShot({ source: 'ext.a' }, { lane: 'nope' })), 'usage.bad-argument');
  assert.equal(codeOf(() => registry.resolveForShot({ source: 'ext.b' })), 'contract.unknown-source');
  assert.equal(codeOf(() => registry.resolveForShot({ source: null })), 'usage.bad-argument');
  assert.equal(codeOf(() => registry.resolveForShot({ source: 3 })), 'usage.bad-argument');
  registry.register(driver('ext.c'));
  assert.equal(codeOf(() => registry.resolveForShot({ source: 'ext.c' }, { lane: 'interactive-warm' })), 'contract.unsupported-mode');
});

test('内建帧源的驱动：三个都在、带合法的执行器摘要，出口模块把注册表的接口都给了', () => {
  const registry = createBuiltinRegistry();
  assert.deepEqual(registry.list().map((d) => d.name), ['blender', 'core', 'three']);
  for (const name of ['three', 'blender', 'core']) {
    const driver = registry.get(name);
    assert.equal(driver.caps().id, name);
    assert.equal(driver.pool, 'graphics');
    assert.deepEqual(driver.lanes, ['interactive-warm', 'batch-spot']);
    assert.ok(Object.isFrozen(driver.lanes), '内建驱动的 lanes 也是冻结的');
    assert.equal(typeof driver.planRender, 'function');
    assert.equal(typeof driver.start, 'function');
    assert.ok(isValidExecutorDigest(executorDigestOf(driver)), `${name} 的执行器摘要`);
    assert.deepEqual(registry.resolveForShot({ source: name }, { lane: 'interactive-warm' }).driver, driver);
  }
  assert.deepEqual(createBuiltinRegistry().list().map(executorDigestOf), registry.list().map(executorDigestOf), '同样的帧源名和版本算出同样的摘要');
  const { three, blender, core } = Object.fromEntries(registry.list().map((d) => [d.name, d]));
  assert.equal(executorDigestOf(three), `sha256:${createHash('sha256').update(JSON.stringify({ id: 'three', version: three.caps().version })).digest('hex')}`);
  assert.ok(!('executorDigest' in three.caps()) && !('executorDigest' in blender.caps()), 'three、blender 的能力声明保持原样，摘要在驱动的元数据里');
  assert.equal(core.caps().executorDigest, computeCoreExecutorDigest(core.sourceKey()));
  assert.equal(core.caps().executorDigest, coreCaps(core.sourceKey()).executorDigest);
  for (const key of ['findRenderer', 'packDir', 'sourceKey']) assert.ok(core[key], `core 驱动带 ${key}`);
  for (const key of ['createBuiltinRegistry', 'createExecutorRegistry', 'createIpcSourceDriver', 'isValidSourceName', 'isValidExecutorDigest', 'computeCoreExecutorDigest', 'executorDigestOf', 'planExtRender']) {
    assert.equal(typeof sources[key], 'function', `index.mjs 导出 ${key}`);
  }
});

test('核心帧源的执行器摘要：按规范化 JSON 算，键的次序不影响，合法摘要原样交回', () => {
  const d = computeCoreExecutorDigest('core-v1');
  assert.ok(DIGEST_RE.test(d));
  assert.equal(computeCoreExecutorDigest(d), d);
  assert.equal(computeCoreExecutorDigest({ version: 'v', binarySha256: 'b' }), computeCoreExecutorDigest({ binarySha256: 'b', version: 'v' }));
  assert.notEqual(computeCoreExecutorDigest({ version: 'v', binarySha256: 'b' }), computeCoreExecutorDigest({ version: 'v', binarySha256: 'c' }));
  assert.equal(computeCoreExecutorDigest({ version: 'v', shadersDigest: null }), computeCoreExecutorDigest('v'), 'null 的键不算');
  assert.equal(codeOf(() => computeCoreExecutorDigest({ version: 'v', nope: 1 })), 'usage.bad-argument');
  assert.equal(codeOf(() => computeCoreExecutorDigest({ version: 7 })), 'usage.bad-argument');
  assert.equal(codeOf(() => computeCoreExecutorDigest(null)), 'usage.bad-argument');
  assert.equal(codeOf(() => computeCoreExecutorDigest([])), 'usage.bad-argument');
  assert.equal(coreCaps('core-v1').executorDigest, d, 'caps(version) 单参调用也带摘要');
  assert.equal(coreCaps('core-v1', { executorDigest: EXECUTOR_DIGEST }).executorDigest, EXECUTOR_DIGEST);
  assert.equal(coreCaps('core-v1', { binarySha256: 'b' }).executorDigest, computeCoreExecutorDigest({ version: 'core-v1', binarySha256: 'b' }));
  assert.equal(codeOf(() => coreCaps('v', { nope: 1 })), 'usage.bad-argument');
  // 显式给的执行器摘要只认一种写法；null 当没给
  for (const v of ['nope', 'sha256:abc', `SHA256:${'a'.repeat(64)}`, 7, {}, [EXECUTOR_DIGEST], [EXECUTOR_DIGEST, EXECUTOR_DIGEST]]) {
    assert.equal(codeOf(() => coreCaps('v', { executorDigest: v })), 'usage.bad-argument', `不认字符串以外的写法：${JSON.stringify(v)}`);
  }
  assert.throws(() => coreCaps('v', { executorDigest: [EXECUTOR_DIGEST] }), (e) => e.code === 'usage.bad-argument' && /executorDigest 必须是 sha256/.test(e.message), '装着合法摘要的数组也是坏参数：正则不接受被转成字符串的数组');
  assert.equal(coreCaps('v', { executorDigest: null }).executorDigest, computeCoreExecutorDigest('v'));
});

test('进程外出帧计划 planExtRender：要的输出必须声明过，快门、档位、缩放、采样出值域报已登记的码', () => {
  const shot = { in: 0, out: 4, shutter: { angleDeg: 180, samples: 2 } };
  assert.deepEqual(planExtRender(CAPS, shot, [100, 50], 'final', {}, ['color', 'meta', 'objectId']), { angleDeg: 180, position: 'start', shutterSamples: 2, samples: 1, size: [100, 50], layers: ['color', 'objectId'] });
  assert.deepEqual(planExtRender(CAPS, {}, [100, 50], 'draft', { scale: 0.25 }, ['meta']), { angleDeg: 0, position: 'start', shutterSamples: 1, samples: 1, size: [25, 13], layers: [] }, '只要元数据就不出像素');
  assert.deepEqual(planExtRender(CAPS, { tiers: { final: { scale: 0.5, samples: 1 } } }, [100, 50], 'final', {}, ['color']).size, [50, 25], '镜头条目的档位预设在能力声明之前');
  assert.equal(codeOf(() => planExtRender(CAPS, {}, [10, 10], 'final', {}, ['color', 'motion'])), 'contract.unsupported-output');
  assert.equal(codeOf(() => planExtRender(CAPS, {}, [10, 10], 'final', {}, ['color', 'color'])), 'usage.bad-argument');
  assert.equal(codeOf(() => planExtRender(CAPS, { shutter: { angleDeg: 0, samples: 4 } }, [10, 10], 'final', {}, ['color'])), 'contract.shutter-conflict');
  assert.equal(codeOf(() => planExtRender(CAPS, shot, [10, 10], 'final', { shutter: { angleDeg: 0, samples: 2 } }, ['color'])), 'contract.shutter-conflict', '快门角取这次的，子帧采样数也是这次的');
  assert.deepEqual(planExtRender(CAPS, shot, [10, 10], 'final', { shutter: { samples: 4 } }, ['color']), { angleDeg: 180, position: 'start', shutterSamples: 4, samples: 1, size: [10, 10], layers: ['color'] }, '快门角取镜头的，子帧采样数取这次的');
  // 快门位置（时间键契约 5.5）：这次调用 → 镜头条目，都没写是 start
  assert.equal(planExtRender(CAPS, shot, [10, 10], 'final', { shutter: { position: 'end' } }, ['color']).position, 'end', '快门位置取这次的');
  assert.equal(planExtRender(CAPS, { shutter: { angleDeg: 90, position: 'center' } }, [10, 10], 'final', {}, ['color']).position, 'center', '快门位置取镜头的');
  assert.equal(planExtRender(CAPS, { shutter: { angleDeg: 90, position: 'center' } }, [10, 10], 'final', { shutter: { position: 'start' } }, ['color']).position, 'start');
  for (const position of ['middle', 'Center', '', 0]) {
    assert.equal(codeOf(() => planExtRender(CAPS, {}, [10, 10], 'final', { shutter: { position } }, ['color'])), 'usage.bad-argument', `这次的快门位置 ${String(position)}`);
    assert.equal(codeOf(() => planExtRender(CAPS, { shutter: { position } }, [10, 10], 'final', {}, ['color'])), 'usage.bad-argument', `镜头的快门位置 ${String(position)}`);
  }
  assert.equal(codeOf(() => planExtRender(CAPS, {}, [10, 10], 'final', { scale: 2 }, ['color'])), 'usage.bad-argument');
  assert.equal(codeOf(() => planExtRender(CAPS, {}, [10, 10], 'final', { samples: 0 }, ['color'])), 'usage.bad-argument');
  assert.equal(codeOf(() => planExtRender(CAPS, {}, [10, 10], 'final', { nope: 1 }, ['color'])), 'usage.bad-argument');
  assert.equal(codeOf(() => planExtRender(CAPS, {}, [10, 10], 'poster', {}, ['color'])), 'usage.bad-argument');
  assert.equal(codeOf(() => planExtRender(CAPS, {}, [10, 10], 'final', { shutter: 5 }, ['color'])), 'usage.bad-argument');
  // 画幅入口就核：[宽, 高] 两个正整数
  for (const size of [[0, 10], [10], [10, 10, 1], [10.5, 10], [10, '10'], '10x10', undefined, null]) {
    assert.equal(codeOf(() => planExtRender(CAPS, {}, size, 'final', {}, ['color'])), 'usage.bad-argument', `size ${JSON.stringify(size)}`);
  }
  // 宿主和作者模式按生效的渲染器校验：镜头条目写了 renderer 就是它（片子描述契约 3.3），顶层写错不算数
  assert.deepEqual(planExtRender(CAPS, { host: 'page', mode: 'cards-data', renderer: { source: NAME, host: 'process', mode: 'native-code' } }, [10, 10], 'final', {}, ['color']).layers, ['color']);
  for (const [renderer, what] of [[{ host: 'page' }, '宿主'], [{ mode: 'cards-data' }, '作者模式'], [{ host: 'page', mode: 'native-code', renderer: { host: 'page' } }, '宿主']]) {
    const error = thrownOf(() => planExtRender(CAPS, renderer, [10, 10], 'final', {}, ['color']));
    assert.equal(error?.code, 'contract.unsupported-mode', JSON.stringify(renderer));
    assert.ok(error.message.includes(what), error.message);
  }
  // 具体的灯组名 lightgroup:<名>（名字合输出通道契约 3.1 的写法）看能力声明里的 lightgroup:*：交付的层仍按具体的名字
  const lit = { ...CAPS, outputs: { ...CAPS.outputs, 'lightgroup:*': { type: 'f32' } } };
  assert.deepEqual(planExtRender(lit, {}, [10, 10], 'final', {}, ['color', 'lightgroup:key', 'lightgroup:rim']).layers, ['color', 'lightgroup:key', 'lightgroup:rim']);
  assert.deepEqual(planExtRender(lit, {}, [10, 10], 'final', {}, ['meta', 'lightgroup:key']).layers, [], '只要元数据就不出像素，灯组也一样');
  // lightgroup:* 只是能力声明 outputs 里的键：声明了也不能要，只能要具体的 lightgroup:<名>
  for (const name of ['lightgroup:*', 'lightgroup:', 'lightgroup:Rim', 'lightgroup:-a', 'lightgroup:a_b', 'lightgroup:a/b', 'lightgroup:a.b', 'lightgroup:*key']) {
    assert.equal(codeOf(() => planExtRender(lit, {}, [10, 10], 'final', {}, ['color', name])), 'contract.unsupported-output', `名字 ${name}`);
  }
  for (const [caps, why] of [[CAPS, '没声明 lightgroup:*'], [{ ...CAPS, outputs: { ...CAPS.outputs, 'lightgroup:*': false } }, '声明成 false']]) {
    assert.equal(codeOf(() => planExtRender(caps, {}, [10, 10], 'final', {}, ['color', 'lightgroup:key'])), 'contract.unsupported-output', why);
  }
});

test('显式写的 null 不当成没写：opts.shutter、快门的 angleDeg、samples、position 和 opts 的 samples、scale 写了 null，planExtRender 和参考插件的 plan 都报 usage.bad-argument', () => {
  const noShutter = { in: 0, out: 4 };
  for (const [what, plan] of [['planExtRender', planExtRender], ['参考插件的 plan', planRender]]) {
    // 0 度快门下 {"shutter":{"position":null}}：原先被 ?? 吞掉，按 start 照常出计划
    for (const opts of [{ shutter: null }, { shutter: { position: null } }, { shutter: { angleDeg: null } }, { shutter: { samples: null } }, { shutter: { angleDeg: 0, samples: null, position: 'end' } }, { samples: null }, { scale: null }]) {
      const error = thrownOf(() => plan(CAPS, noShutter, [10, 10], 'final', opts, ['meta']));
      assert.equal(error?.code, 'usage.bad-argument', `${what}：${JSON.stringify(opts)}`);
      assert.ok(error instanceof Error && !/TypeError|RangeError|SyntaxError/.test(error.constructor.name), `${what}：不往外漏原生异常`);
    }
    // 镜头条目里快门的三项写了 null 同样拒，不被当成没写
    for (const shutter of [{ angleDeg: null }, { angleDeg: 0, samples: null }, { angleDeg: 0, position: null }]) {
      assert.equal(codeOf(() => plan(CAPS, { ...noShutter, shutter }, [10, 10], 'final', {}, ['color'])), 'usage.bad-argument', `${what}：镜头条目的快门 ${JSON.stringify(shutter)}`);
    }
  }
  // undefined 仍当没写：这次的没写就用镜头条目的，都没写是 start（参考插件的计划不带位置：它只接 0 度快门）
  assert.equal(planExtRender(CAPS, { ...noShutter, shutter: { angleDeg: 0, position: 'center' } }, [10, 10], 'final', { shutter: { position: undefined } }, ['color']).position, 'center');
  assert.equal(planExtRender(CAPS, noShutter, [10, 10], 'final', { shutter: { position: undefined } }, ['meta']).position, 'start');
  assert.deepEqual(planRender(CAPS, noShutter, [10, 10], 'final', { shutter: { position: undefined } }, ['meta']), { angleDeg: 0, shutterSamples: 1, samples: 1, size: [10, 10], layers: [] });
  // 报错点名是哪个参数
  for (const [opts, name] of [[{ shutter: null }, 'opts.shutter'], [{ shutter: { angleDeg: null } }, 'opts.shutter.angleDeg'], [{ shutter: { samples: null } }, 'opts.shutter.samples'], [{ shutter: { position: null } }, 'opts.shutter.position'], [{ samples: null }, 'opts.samples'], [{ scale: null }, 'opts.scale']]) {
    assert.ok(thrownOf(() => planExtRender(CAPS, noShutter, [10, 10], 'final', opts, ['meta'])).message.includes(`${name} 不能是 null`), JSON.stringify(opts));
    assert.ok(thrownOf(() => planRender(CAPS, noShutter, [10, 10], 'final', opts, ['meta'])).message.includes(`${name} 不能是 null`), JSON.stringify(opts));
  }
  assert.match(thrownOf(() => planExtRender(CAPS, { ...noShutter, shutter: { angleDeg: 0, position: null } }, [10, 10], 'final', {}, ['color'])).message, /镜头条目的 shutter\.position 不能是 null/);
});

test('进程外驱动的选项校验：不起进程就报 usage.bad-argument', () => {
  const base = { name: NAME, command: process.execPath, args: [PLUGIN, '--serve'] };
  for (const bad of [
    null, 'x', {}, { ...base, name: 'three' }, { ...base, name: 'ext.Bad' }, { ...base, name: 'ext.' }, { ...base, command: '' }, { ...base, command: 7 },
    { ...base, args: 'x' }, { ...base, args: [7] }, { ...base, envAllowlist: 'PATH' }, { ...base, envAllowlist: ['BAD-NAME'] }, { ...base, cwd: '' }, { ...base, cwd: 5 },
    { ...base, maxWallMs: 0 }, { ...base, maxWallMs: 1.5 }, { ...base, maxLineBytes: -1 }, { ...base, stopTimeoutMs: Infinity }, { ...base, pool: 'cpu' },
    { ...base, lanes: [] }, { ...base, lanes: ['nope'] }, { ...base, planRender: 'x' }, { ...base, caps: { id: 'ext.other' } }, { ...base, caps: 'x' }, { ...base, shell: true },
  ]) {
    assert.equal(codeOf(() => createIpcSourceDriver(bad)), 'usage.bad-argument', JSON.stringify(bad));
  }
  const driver = createIpcSourceDriver({ ...base, caps: CAPS });
  assert.ok(Object.isFrozen(driver));
  assert.equal(driver.name, NAME);
  assert.equal(driver.pool, 'graphics');
  assert.deepEqual(driver.lanes, ['batch-spot']);
  assert.equal(driver.executorDigest, EXECUTOR_DIGEST);
  assert.deepEqual(driver.caps(), CAPS);
  assert.equal(driver.caps().outputs.meta, true);
  driver.caps().outputs.meta = false;
  assert.equal(driver.caps().outputs.meta, true, 'caps() 每次给拷贝');
  assert.equal(thrownOf(() => createIpcSourceDriver({ ...base, caps: { ...CAPS, executorDigest: 'nope' } }))?.code, 'contract.bad-value', '登记的能力声明不合契约（执行器摘要不成形）：不起进程就报');
  assert.equal(codeOf(() => createIpcSourceDriver(base).caps()), 'usage.bad-argument', '没登记能力声明：起进程之前拿不到 caps');
  // 结构照 caps.schema.json 原样判（登记、握手同一套）：少一个必填键，条文里没有哪一条管得到，登记时就拒
  const { language: _dropped, ...noLanguage } = CAPS;
  // 登记时和握手时是同一套核验：limited 档声明交每帧元数据（F28）、声明输出通道契约 3.1 登记表里没有的通道（F15）、缺必填的输出，登记时就拒
  for (const [caps, pattern] of [
    [{ ...CAPS, conformance: 'limited' }, /limited 档的 ext\.<名字> 必须是 false/],
    [{ ...CAPS, outputs: { ...CAPS.outputs, unregisteredChannel: { type: 'f32' } } }, /声明了输出 unregisteredChannel，输出通道契约 3\.1 的登记表里没有它/],
    [{ ...CAPS, outputs: { ...CAPS.outputs, color: { type: 'u8' } } }, /能力声明\.outputs\.color\.type 必须是 f32、u32 之一/],
    [{ id: NAME, outputs: {} }, /outputs 缺必填的 color/],
    [{ ...CAPS, granularity: 'range' }, /只接按帧交的帧源/],
    [{ ...CAPS, hosts: [] }, /能力声明\.hosts 至少要有 1 项/],
    [noLanguage, /能力声明 缺必填的 language/],
  ]) {
    const error = thrownOf(() => createIpcSourceDriver({ ...base, caps }));
    assert.equal(error?.code, 'contract.bad-value', error?.message);
    assert.match(error.message, /登记的能力声明不合契约/);
    assert.match(error.message, pattern);
  }
});

test('ext.full-demo 参考插件经进程外驱动：握手 → open → manifest → render → query → close，产出过元数据契约、L1、L2 与七项一致性套件', { timeout: 120000 }, async (t) => {
  const workspace = mkdtempSync(join(root, 'ws-'));
  const driver = demoDriver();
  assert.deepEqual(driver.planRender(CAPS, { in: 0, out: 6 }, SIZE, 'final', {}, ['color', 'meta', 'objectId', 'depth', 'normal']).size, SIZE);
  const source = await driver.start();
  t.after(() => source.stop());
  // 每次 start() 起自己的进程、交回独立的句柄；停掉一个句柄不影响另一个（同一个池里的并发去重由上层 sourcePool 按槽做）
  const twin = await driver.start();
  assert.notEqual(twin, source, '重复 start 给的是另一个独立的句柄');
  assert.deepEqual(await twin.stop(), { ok: true, complete: true, timedOut: false, errors: [] });
  assert.equal(source.caps().id, NAME, '停掉另一个句柄之后这个照常可用');
  assert.deepEqual(source.caps(), CAPS, '握手拿到的是插件报的能力声明');
  assert.equal(source.caps().executorDigest, EXECUTOR_DIGEST);
  assert.equal(EXECUTOR_DIGEST, `sha256:${createHash('sha256').update(`${NAME} executor ${VERSION}`).digest('hex')}`);

  const input = { film: 'f_ipc_demo', output: { size: SIZE, fps: '24/1' }, shot: { id: 's01', source: NAME, host: 'process', mode: 'native-code', in: 0, out: 6, seed: 7, colorRef: 'scene', params: { piece: 'demo_piece' } }, assets: { demo_piece: 'asset:demo@1' }, events: { events: [{ id: 'e1', frame: 1 }, { id: 'e2', frame: 9 }] } };
  const env = { tier: 'final', workspace };
  const want = ['color', 'meta', 'objectId', 'depth', 'normal'];
  const session = await source.open(input, env);
  const manifest = session.manifest();
  assert.equal(manifest.frames, 6);
  assert.deepEqual(manifest.entities.map((e) => `${e.id}:${e.name}`), [SCENE.cube, ...SCENE.steps].map((e) => `${e.id}:${e.name}`));
  manifest.entities.length = 0;
  assert.equal(session.manifest().entities.length, 5, 'manifest() 每次给拷贝');

  const read = (layers) => Object.fromEntries(Object.entries(layers).map(([key, layer]) => [key, readFileSync(join(workspace, layer.file))]));
  const { validate } = await loadContracts();
  const frames = [0, 1, 2, 3, 4, 5];
  const rendered = new Map();
  for (const f of [3, 0, 5, 1, 4, 2]) {
    const { meta, layers } = await session.render(f, {}, want);
    assert.deepEqual(Object.keys(layers).sort(), ['color', 'depth', 'normal', 'objectId'], 'meta 不是层文件');
    for (const layer of Object.values(layers)) {
      assert.ok(layer.hash.startsWith('sha256:') && layer.file.startsWith(`f${String(f).padStart(4, '0')}/`), layer.file);
      const bytes = readFileSync(join(workspace, layer.file));
      assert.equal(layer.hash, `sha256:${createHash('sha256').update(bytes).digest('hex')}`, '层引用的 hash 是文件字节的 sha256');
      assert.equal(bytes.byteLength, layer.shape.reduce((a, b) => a * b, 1) * 4, layer.file);
    }
    assert.deepEqual([meta.frame, meta.shotFrame, meta.shot, meta.film, meta.seed, meta.fps, meta.size, meta.colorRef], [f, f, 's01', 'f_ipc_demo', 7, '24/1', SIZE, 'scene']);
    assert.deepEqual(meta.events, f === 1 ? [{ id: 'e1', frame: 1 }] : [], '只有落在这一帧的事件进来（第 9 帧出了镜头）');
    assert.equal(meta.source.id, NAME);
    assert.equal(meta.source.tier, 'final');
    assert.equal(meta.hash.color, layers.color.hash);
    const report = validate(meta);
    assert.deepEqual(report.schemaErrors, []);
    assert.deepEqual(Object.entries(report.violations).filter(([, v]) => v.length), [], `第 ${f} 帧的元数据不变量`);
    rendered.set(f, { meta, files: read(layers) });
  }

  // L2 包围盒核对门：编号层反算的包围盒对元数据 bbox2d 的交并比
  const bboxReport = verifySampledBboxes([...rendered.values()].map(({ meta, files }) => ({ frame: meta.frame, meta, objectId: { width: SIZE[0], height: SIZE[1], data: u32(files.objectId) } })));
  assert.equal(bboxReport.ok, true, JSON.stringify(bboxReport.problems ?? bboxReport));
  const minIou = Math.min(...bboxReport.frames.flatMap((f) => f.entities.map((e) => e.iou)));
  assert.ok(minIou >= 0.95, `最小的交并比 ${minIou}`);

  // 七项读数都从产出里量：期望值来自场景定义（反射率、距离、朝向、世界坐标），不来自插件自己的算法
  const cubeOf = (f) => ({ x: SCENE.cube.x0 + 0.4 * (f % 7), y: SCENE.cube.y, z: SCENE.cube.z });
  const relative = [], zero = [], depthErrs = [], angles = [];
  let anchorErr = 0;
  for (const [f, { meta, files }] of rendered) {
    const color = f32(files.color), ids = u32(files.objectId), depth = f32(files.depth), normal = f32(files.normal);
    for (const step of SCENE.steps) {
      const entity = meta.entities.find((e) => e.id === step.id);
      const cx = Math.floor((entity.bbox2d[0] + entity.bbox2d[2]) / 2), cy = Math.floor((entity.bbox2d[1] + entity.bbox2d[3]) / 2);
      const i = cy * SIZE[0] + cx;
      assert.equal(ids[i], step.id, `${step.name} 中心像素的编号`);
      for (let c = 0; c < 3; c++) {
        const got = color[i * 4 + c];
        if (step.reflectance === 0) zero.push(Math.abs(got)); else relative.push(Math.abs((got - step.reflectance) / step.reflectance));
      }
    }
    for (let i = 0; i < ids.length; i++) {
      if (ids[i] === 0) {
        assert.equal(depth[i], 1e10, '没打到的像素深度写 1e10');
        assert.deepEqual([normal[i * 3], normal[i * 3 + 1], normal[i * 3 + 2]], [0, 0, 0], '没打到的像素法线写 (0, 0, 0)');
        assert.deepEqual([color[i * 4], color[i * 4 + 1], color[i * 4 + 2], color[i * 4 + 3]], [0, 0, 0, 0], '背景预乘后是 0');
        continue;
      }
      const known = ids[i] === SCENE.cube.id ? cubeOf(f) : SCENE.steps[ids[i] - 2];
      depthErrs.push(Math.abs(depth[i] - (SCENE.camera.cameraZ - known.z)) / (SCENE.camera.cameraZ - known.z));
      angles.push(Math.acos(Math.max(-1, Math.min(1, normal[i * 3 + 2]))) * 180 / Math.PI);
    }
    for (const entity of meta.entities) {
      const known = entity.id === SCENE.cube.id ? cubeOf(f) : SCENE.steps[entity.id - 2];
      const [sx, sy] = screenOf(meta.camera, SIZE, [known.x, known.y, known.z]);
      anchorErr = Math.max(anchorErr, Math.hypot(sx - (entity.bbox2d[0] + entity.bbox2d[2]) / 2, sy - (entity.bbox2d[1] + entity.bbox2d[3]) / 2));
    }
  }
  const readings = { colorLinearityMaxRelErr: max(relative), colorZeroMaxAbsErr: max(zero), depthMedianRelErr: median(depthErrs), objectIdMetaMinIou: minIou, normalMedianDeg: median(angles), cameraAnchorMaxPx: anchorErr };
  assert.ok(readings.colorLinearityMaxRelErr < 1e-6 && readings.colorZeroMaxAbsErr === 0, JSON.stringify(readings));
  assert.equal(readings.depthMedianRelErr, 0);
  assert.equal(readings.normalMedianDeg, 0);
  assert.ok(readings.cameraAnchorMaxPx < 1e-9, `相机约定 ${readings.cameraAnchorMaxPx}`);

  // L2 纯函数门：时间键契约 5.4 的 sequential、shuffled、single 三种次序逐字节相同
  const gate = await runPureFunctionGate({ open: async () => {
    const s = await source.open(input, env);
    return { render: async (f) => f32(read((await s.render(f, {}, want)).layers).color), close: () => s.close() };
  } }, frames, { compare: 'hash', seed: 3 });
  assert.equal(gate.ok, true, JSON.stringify(gate.mismatches));
  assert.equal(gate.bitExact, true);

  // 乱序、重复两遍：同一会话里按升序、打乱、再升序各渲一遍，按帧号配对比像素摘要
  const run = async (order) => { const out = []; for (const f of order) out.push({ frame: f, digest: createHash('sha256').update(read((await session.render(f, {}, want)).layers).color).digest('hex') }); return out; };
  const sequential = await run(frames), shuffledOrder = [4, 1, 5, 0, 2, 3], shuffled = await run(shuffledOrder), repeat = await run(frames);
  const report = evaluateSourceConformance({ source: NAME, machine: 'test-host', conformance: 'full', determinism: 'hash-same-machine', readings, observations: { sequential, shuffled, repeat } });
  assert.equal(report.ok, true, JSON.stringify(report.rows));
  assert.deepEqual(report.rows.map((r) => [r.id, r.status]), [
    ['color-linearity', 'pass'], ['depth', 'pass'], ['object-id-meta', 'pass'], ['normal-space', 'pass'], ['camera-convention', 'pass'], ['shuffled-order', 'pass'], ['repeat-twice', 'pass'],
  ], 'full 档一项不免');
  assert.deepEqual(report.rows.at(-1).measured, { repeatMaxDiff: 0 });
  // 读数坏了照样红，没有「ext 免测」这一说
  assert.deepEqual(evaluateSourceConformance({ source: NAME, conformance: 'full', determinism: 'hash-same-machine', readings: { ...readings, depthMedianRelErr: 0.5 }, observations: { sequential, shuffled, repeat } }).rows.filter((r) => r.status === 'fail').map((r) => r.id), ['depth']);

  // query：能力声明里 sceneQuery 是空的，问了就报 contract.unsupported-query，不给结果
  await assert.rejects(session.query(1, { kind: 'bbox3d', of: ['demo.cube'] }), (e) => e.code === 'contract.unsupported-query' && !(e instanceof TypeError));
  // 帧号值域在驱动这一侧就判，不发请求，render 和 query 同一个值域 [0, frames)；要没声明的输出、要不了的采样数由插件报已登记的码
  for (const frame of [6, -1, 1.5, '3', NaN, undefined]) {
    assert.equal(await rejectCode(session.render(frame, {}, want)), 'usage.bad-argument', `render(${String(frame)})`);
    assert.equal(await rejectCode(session.query(frame, { kind: 'bbox3d' })), 'usage.bad-argument', `query(${String(frame)})`);
  }
  await assert.rejects(session.render(0, {}, ['color', 'motion']), (e) => e.code === 'contract.unsupported-output');
  await assert.rejects(session.render(0, { samples: 4 }, want), (e) => e.code === 'contract.unsupported-option');
  await assert.rejects(session.render(0, { shutter: { angleDeg: 0, samples: 4 } }, want), (e) => e.code === 'contract.shutter-conflict');
  await assert.rejects(session.render(0, { nope: 1 }, want), (e) => e.code === 'usage.bad-argument');
  // 草稿档按能力声明的 0.5 缩放出帧
  const draft = await source.open(input, { tier: 'draft', workspace });
  const draftFrame = await draft.render(0, {}, want);
  assert.deepEqual(draftFrame.meta.size, [320, 180]);
  assert.equal(draftFrame.meta.source.tier, 'draft');
  assert.deepEqual(Object.keys(draftFrame.layers).sort(), ['color', 'depth', 'normal', 'objectId']);
  await draft.close();
  await draft.close();
  // 契约 5.11：一致性套件里至少有一次 open 带着锁文件（锁里的种子和镜头条目的一样，画面逐字节相同）
  const lockOf = (seed, shutterSamples = 1) => ({ format: 'lock/1.0', machine: { class: 'workstation', driver: 'test-driver' }, assets: {}, cards: {}, seeds: { s01: seed }, shots: { s01: { shutterSamples } }, sources: {} });
  const locked = await source.open(input, { ...env, lock: lockOf(7) });
  const lockedFrame = await locked.render(3, {}, want);
  assert.equal(lockedFrame.meta.seed, 7);
  assert.equal(lockedFrame.meta.hash.color, rendered.get(3).meta.hash.color, '锁里的种子与镜头条目的种子相同：同一帧逐字节相同');
  await locked.close();
  // 装不了的输入：宿主、作者模式、颜色参考、卡
  for (const [patch, code] of [
    [{ host: 'page' }, 'contract.unsupported-mode'], [{ mode: 'cards-data' }, 'contract.unsupported-mode'], [{ colorRef: 'display' }, 'contract.unsupported-output'],
  ]) {
    await assert.rejects(source.open({ ...input, shot: { ...input.shot, ...patch } }, env), (e) => e.code === code && !/TypeError|RangeError/.test(e.constructor.name));
  }
  await assert.rejects(source.open({ ...input, overlays: [{ id: 'ov1', kind: 'card' }] }, env), (e) => e.code === 'contract.unsupported-input');
  await assert.rejects(source.open({ ...input, shot: { ...input.shot, in: 6, out: 6 } }, env), (e) => e.code === 'usage.bad-argument');
  await assert.rejects(source.open(input, { tier: 'poster', workspace }), (e) => e.code === 'usage.bad-argument');

  await session.close();
  await session.close();
  await assert.rejects(session.render(0, {}, want), (e) => e.code === 'usage.bad-argument');
  const stopped = await source.stop();
  assert.deepEqual(stopped, { ok: true, complete: true, timedOut: false, errors: [] });
  assert.deepEqual(await source.stop(), { ok: true, complete: true, timedOut: false, errors: [] }, 'stop 幂等');
  await assert.rejects(session.render(0, {}, want), (e) => e.code === 'failure.source-worker', '停了之后旧会话的请求报故障，不发请求');
  await assert.rejects(source.open(input, env), (e) => e.code === 'failure.source-worker');
  // 停了之后能重新 start，产出一样
  const again = await driver.start();
  assert.notEqual(again, source);
  const reopened = await again.open(input, env);
  assert.equal(reopened.manifest().frames, 6);
  assert.deepEqual(reopened.manifest().entities.map((e) => e.id), [SCENE.cube, ...SCENE.steps].map((e) => e.id));
  assert.equal(createHash('sha256').update(read((await reopened.render(3, {}, want)).layers).color).digest('hex'), createHash('sha256').update(rendered.get(3).files.color).digest('hex'));
  await reopened.close();
  assert.deepEqual(await again.stop(), { ok: true, complete: true, timedOut: false, errors: [] });
});

test('L1 对 ext.full-demo 镜头：片子描述过检，第三方作品源码不静态扫', () => {
  const film = { ...structuredClone(minimalFilm), output: { size: SIZE, fps: '24/1', frames: 6 }, assets: { demo_piece: 'asset:demo@1' }, shots: [{ id: 's01', in: 0, out: 6, source: NAME, host: 'process', mode: 'native-code', colorRef: 'scene', seed: 7, params: { piece: 'demo_piece' } }] };
  const report = checkL1(film, { shotSources: { s01: { 'shots/s01.js': 'const t = Date.now();\n' } } });
  assert.deepEqual(report.diagnostics.filter((d) => d.severity === 'error'), []);
  assert.ok(report.diagnostics.some((d) => d.code === 'contract.bad-value' && d.evidence === 'l1.scan-skipped' && d.severity === 'warning'), `读墙钟的源码没扫，只给一条警告：${JSON.stringify(report.diagnostics)}`);
  const entry = checkL1({ ...film, shots: [{ ...film.shots[0], mode: 'cards-data' }] });
  assert.equal(entry.ok, false, 'D17：ext 镜头的 mode 必须是 native-code');
});

test('环境白名单：子进程只拿到 envAllowlist 里的变量（Windows 另加 SystemRoot、ComSpec 与 libuv 必补的那几个），cwd 照给的', { timeout: 60000 }, async (t) => {
  const cwd = mkdtempSync(join(root, 'cwd with spaces-'));
  const prev = process.env.BEIMING_IPC_TEST_PASSTHROUGH;
  process.env.BEIMING_IPC_TEST_PASSTHROUGH = 'yes';
  process.env.BEIMING_IPC_TEST_BLOCKED = 'no';
  t.after(() => {
    for (const key of ['BEIMING_IPC_TEST_PASSTHROUGH', 'BEIMING_IPC_TEST_BLOCKED']) delete process.env[key];
    if (prev !== undefined) process.env.BEIMING_IPC_TEST_PASSTHROUGH = prev;
  });
  const driver = createIpcSourceDriver({ name: NAME, command: process.execPath, args: [ENV_PROBE], envAllowlist: ['BEIMING_IPC_TEST_PASSTHROUGH', 'BEIMING_IPC_TEST_ABSENT'], cwd, caps: CAPS });
  const source = await driver.start();
  t.after(() => source.stop());
  const session = await source.open(probeInput(1, 'probe'), { tier: 'final', workspace: cwd });
  const seen = session.manifest();
  // Windows 上另加 SystemRoot、ComSpec 和 libuv 必补的那几个（父进程有就带，驱动显式传下去）；变量名不分大小写
  const win = process.platform === 'win32';
  const allowed = new Set(['BEIMING_IPC_TEST_PASSTHROUGH', ...(win ? ['SystemRoot', 'ComSpec', ...WINDOWS_INHERITED_ENV] : [])].map((key) => key.toUpperCase()));
  assert.deepEqual(seen.env.filter((key) => !allowed.has(key.toUpperCase())), [], `子进程多拿到了：${seen.env.join('、')}`);
  assert.ok(seen.env.includes('BEIMING_IPC_TEST_PASSTHROUGH'));
  assert.ok(!seen.env.includes('BEIMING_IPC_TEST_BLOCKED'), '没进白名单的一律不透传');
  assert.equal(seen.env.some((key) => key.toUpperCase() === 'PATH'), win, win ? 'Windows 上 PATH 是驱动显式传下去的' : 'POSIX 上 PATH 不透传');
  if (win) {
    const got = new Set(seen.env.map((key) => key.toUpperCase()));
    for (const key of ['SystemRoot', 'ComSpec', ...WINDOWS_INHERITED_ENV]) {
      if (process.env[key] !== undefined) assert.ok(got.has(key.toUpperCase()), `Windows 上 ${key} 传下去了`);
    }
  }
  assert.equal(seen.cwd && real(seen.cwd), real(cwd), 'cwd 照给的（临时目录按真实路径比）');
  assert.equal(seen.args, 'probe');
  await session.close();
  assert.deepEqual(await source.stop(), { ok: true, complete: true, timedOut: false, errors: [] });
});

test('一行回包超过 maxLineBytes：立即判坏、进程被杀', { timeout: 60000 }, async (t) => {
  const driver = createIpcSourceDriver({ name: NAME, command: process.execPath, args: [FLOOD], maxLineBytes: 4096, caps: CAPS });
  const source = await driver.start();
  t.after(() => source.stop());
  const opened = await source.open(probeInput(1, 'f'), { tier: 'final', workspace: root }).then(() => null, (e) => e);
  assert.equal(opened?.code, 'failure.source-worker', opened?.message);
  assert.match(opened.message, /4096/);
  const [pid] = readPids('flood');
  assert.deepEqual(await waitDead([pid]), [], '写超长行的进程被结束');
  assert.deepEqual(await source.stop(), { ok: true, complete: true, timedOut: false, errors: [] });
  await assert.rejects(source.open(probeInput(1, 'f'), { tier: 'final', workspace: root }), (e) => e.code === 'failure.source-worker');
});

/** 看门狗：被测超时逻辑若坏掉，挂起请求永无结果；到点判红，不让 node --test 永久挂起。 */
function withWatchdog(start, ms, message) {
  let timer = null;
  const watchdog = new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); });
  return Promise.race([Promise.resolve().then(start), watchdog]).finally(() => clearTimeout(timer));
}

/** 进程内假子进程：caps 在同一事件循环回合内回包，完全隔离冷启动与被测请求的 maxWallMs；hangOps 里的请求不回包。 */
function createFakeIpcPlugin({ hangOps = [] } = {}) {
  const child = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const seenOps = [];
  let exited = false;
  const exitWith = (code, signal) => {
    if (exited) return;
    exited = true;
    setImmediate(() => {
      child.exitCode = code;
      child.signalCode = signal;
      child.emit('exit', code, signal);
    });
  };
  child.stdin = stdin;
  child.stdout = stdout;
  child.stderr = stderr;
  child.pid = 0; // 恒为假值：不触发 OS 进程组/taskkill 误杀
  child.exitCode = null;
  child.signalCode = null;
  child.seenOps = seenOps;
  child.kill = (signal = 'SIGTERM') => { exitWith(null, signal); return true; };
  stdin.on('error', () => {});
  stdout.on('error', () => {});
  stderr.on('error', () => {});
  stdin.on('data', (chunk) => {
    for (const line of String(chunk).split('\n')) {
      if (!line.trim()) continue;
      const req = JSON.parse(line);
      seenOps.push(req.op);
      if (hangOps.includes(req.op)) continue;
      if (req.op === 'caps') stdout.write(`${JSON.stringify({ id: req.id, ok: true, result: CAPS })}\n`);
    }
  });
  stdin.on('close', () => exitWith(0, null));
  return child;
}

test('单个请求超过 maxWallMs：报 timeout.budget，整棵进程树被杀、不留孤儿', { timeout: 60000 }, async (t) => {
  const WATCHDOG_MS = 15_000;

  // 1) 进程内假子进程（隔离冷启动）：caps 在同回合回包，不与 maxWallMs 赛跑，严格归因到挂起的 open
  const FAKE_WALL_MS = 120;
  const fakeChild = createFakeIpcPlugin({ hangOps: ['open'] });
  const origSpawn = childProcess.spawn;
  const restoreSpawn = () => {
    if (childProcess.spawn !== origSpawn) {
      childProcess.spawn = origSpawn;
      syncBuiltinESMExports();
    }
  };
  t.after(restoreSpawn);
  childProcess.spawn = (file, args, options) => (file === 'mock-ipc-stall-fake' ? fakeChild : origSpawn(file, args, options));
  syncBuiltinESMExports();
  let fakeSource;
  try {
    const fakeDriver = createIpcSourceDriver({ name: NAME, command: 'mock-ipc-stall-fake', maxWallMs: FAKE_WALL_MS, caps: CAPS });
    fakeSource = await withWatchdog(() => fakeDriver.start(), WATCHDOG_MS, `假子进程 caps 握手 ${WATCHDOG_MS}ms 内未完成`);
  } finally {
    restoreSpawn();
  }
  t.after(() => fakeSource.stop());
  const fakeOpened = await withWatchdog(
    () => fakeSource.open(probeInput(1, 's'), { tier: 'final', workspace: root }).then(() => null, (e) => e),
    WATCHDOG_MS,
    `假子进程挂起 open ${WATCHDOG_MS}ms 内未触发 timeout.budget`,
  );
  assert.ok(fakeChild.seenOps.includes('open'), '必须真正发出 open 请求后才触发超时');
  assert.equal(fakeOpened?.code, 'timeout.budget', fakeOpened?.message);
  assert.match(fakeOpened.message, /open/);
  assert.match(fakeOpened.message, new RegExp(`\\b${FAKE_WALL_MS}\\b`));
  await assert.rejects(fakeSource.open(probeInput(1, 's'), { tier: 'final', workspace: root }), (e) => e.code === 'failure.source-worker');
  const fakeStopped = await fakeSource.stop();
  assert.equal(fakeStopped.ok, true);
  assert.ok(fakeChild.exitCode !== null || fakeChild.signalCode !== null, '超时收尾后假子进程必须已退出');

  // 2) 真实子进程 + 孙进程：仅在 driver.start() 握手期间放宽 caps 计时器以隔离慢机冷启动，
  //    open 前恢复原生 timers.setTimeout，验证真实进程树（插件 + 孙进程）在 open 超时后被整棵清干净
  const REAL_WALL_MS = 200;
  const origSetTimeout = timers.setTimeout;
  const restoreTimers = () => {
    if (timers.setTimeout !== origSetTimeout) {
      timers.setTimeout = origSetTimeout;
      syncBuiltinESMExports();
    }
  };
  t.after(restoreTimers);
  timers.setTimeout = (fn, ms, ...rest) => origSetTimeout(fn, ms === REAL_WALL_MS ? 30_000 : ms, ...rest);
  syncBuiltinESMExports();
  let source;
  try {
    const driver = createIpcSourceDriver({ name: NAME, command: process.execPath, args: [STALL], maxWallMs: REAL_WALL_MS, caps: CAPS });
    source = await withWatchdog(() => driver.start(), WATCHDOG_MS, `真实子进程 caps 握手 ${WATCHDOG_MS}ms 内未完成`);
  } finally {
    restoreTimers();
  }
  t.after(() => source.stop());
  const pids = readPids('stall');
  assert.equal(pids.length, 2);
  t.after(() => { for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch { /* 已退出 */ } } });
  assert.equal(alive(pids[0]), true, 'open 超时前插件进程应存活');
  assert.equal(alive(pids[1]), true, 'open 超时前孙进程应存活');
  const opened = await withWatchdog(
    () => source.open(probeInput(1, 's'), { tier: 'final', workspace: root }).then(() => null, (e) => e),
    WATCHDOG_MS,
    `真实子进程挂起 open ${WATCHDOG_MS}ms 内未触发 timeout.budget`,
  );
  assert.equal(opened?.code, 'timeout.budget', opened?.message);
  assert.match(opened.message, /open/);
  assert.deepEqual(await waitDead(pids), [], '插件和它起的孙进程都结束了');
  await assert.rejects(source.open(probeInput(1, 's'), { tier: 'final', workspace: root }), (e) => e.code === 'failure.source-worker');
  const stopped = await source.stop();
  assert.equal(stopped.ok, true);
});

test('握手义务：full 档缺 executorDigest、outputs.meta 不是 true、randomAccess 不是 true、id 对不上、limited 档声明交元数据、和登记的声明不一致都拒收，并结束进程', { timeout: 120000 }, async (t) => {
  const cases = [
    ['no-digest', /executorDigest.*必须是 sha256/], ['no-meta', /outputs\.meta.*必须是 true/], ['no-random', /randomAccess 是 false/], ['wrong-id', /id 是 "ext\.other"/],
    ['range', /granularity/], ['limited-meta', /limited 档的 ext\.<名字> 必须是 false/],
    ['no-language', /能力声明 缺必填的 language/],
  ];
  for (const [mode, pattern] of cases) {
    const driver = createIpcSourceDriver({ name: NAME, command: process.execPath, args: [BAD, mode], caps: CAPS });
    const error = await driver.start().then(() => null, (e) => e);
    assert.equal(error?.code, 'contract.bad-value', `${mode}: ${error?.message}`);
    assert.match(error.message, pattern);
    assert.match(error.message, /握手不过/);
    assert.ok(error instanceof Error && !/TypeError|RangeError|SyntaxError/.test(error.constructor.name), `${mode}：不往外漏原生异常`);
    assert.equal(error.cleanupIncomplete, undefined, `${mode}：拒收之后进程树清干净了`);
    assert.deepEqual(await waitDead([readPids('bad')[0]]), [], `${mode}：拒收之后进程结束`);
    // 拒收之后可以再 start，结果一样（每次起自己的进程）
    await assert.rejects(driver.start(), (e) => e.code === 'contract.bad-value', `${mode}：再 start`);
    assert.deepEqual(await waitDead([readPids('bad')[0]]), [], `${mode}：第二次拒收之后进程也结束`);
  }
  // 没登记能力声明时只查义务本身；id 对不上照样拒
  const undeclared = createIpcSourceDriver({ name: NAME, command: process.execPath, args: [BAD, 'other-final'] });
  const source = await undeclared.start();
  assert.deepEqual(await source.stop(), { ok: true, complete: true, timedOut: false, errors: [] });
  const declared = createIpcSourceDriver({ name: NAME, command: process.execPath, args: [BAD, 'other-final'], caps: CAPS });
  const mismatch = await declared.start().then(() => null, (e) => e);
  assert.equal(mismatch?.code, 'contract.bad-value');
  assert.match(mismatch.message, /final 和登记的能力声明不一样/);
  assert.deepEqual(await waitDead([readPids('bad')[0]]), []);
  // limited 档的帧源不交每帧元数据：声明和握手都一致就收
  const limitedCaps = { ...CAPS, conformance: 'limited', outputs: { ...CAPS.outputs, meta: false } };
  const limitedCapsFile = join(root, 'limited-caps.json');
  writeFileSync(limitedCapsFile, JSON.stringify(limitedCaps));
  const limited = createIpcSourceDriver({ name: NAME, command: process.execPath, args: [CRAFT, 'meta-undefined', root, limitedCapsFile], caps: limitedCaps });
  const limitedSource = await limited.start();
  t.after(() => limitedSource.stop());
  const session = await limitedSource.open(probeInput(), { tier: 'final', workspace: mkdtempSync(join(root, 'ws-limited-')) });
  const limitedFrame = await session.render(0, {}, ['color']);
  assert.equal(limitedFrame.meta, undefined, 'limited 档不交每帧元数据：回包里没有 meta 也收');
  assert.deepEqual(Object.keys(limitedFrame.layers), ['color'], '像素层照样逐项核过');
  await session.close();
  assert.deepEqual(await limitedSource.stop(), { ok: true, complete: true, timedOut: false, errors: [] });
});

test('协议出错一律封装成带已登记错误码的 Error：回的不是 JSON、不成形、对不上编号、没登记的错误码、意外退出、起不来', { timeout: 120000 }, async (t) => {
  const startError = async (args, options = {}) => createIpcSourceDriver({ name: NAME, command: process.execPath, args: [BAD, ...args], caps: CAPS, ...options }).start().then(() => null, (e) => e);
  const notJson = await startError(['garbage']);
  assert.equal(notJson?.code, 'failure.source-worker');
  assert.match(notJson.message, /不是 JSON/);
  assert.equal((await startError(['no-ok']))?.code, 'failure.source-worker', '响应缺 ok');
  assert.equal((await startError(['bad-id']))?.code, 'failure.source-worker', '对不上的请求编号');
  const exited = await startError(['exit-before-caps']);
  assert.equal(exited?.code, 'failure.source-worker');
  assert.match(exited.message, /退出码 3/);
  const missing = await createIpcSourceDriver({ name: NAME, command: join(root, 'no-such-binary'), args: [], caps: CAPS }).start().then(() => null, (e) => e);
  assert.equal(missing?.code, 'env.missing-tool');
  for (const error of [notJson, exited, missing]) assert.ok(error instanceof Error && !/TypeError|RangeError|SyntaxError/.test(error.constructor.name), error.constructor.name);

  for (const [mode, pattern] of [['exit-on-open', /退出码 7/], ['bad-code', /没登记的错误码 not\.a-registered-code/], ['bad-error-shape', /error 不成形/], ['no-result', /缺 result/], ['no-manifest', /不成形|manifest/], ['garbage-on-open', /不是 JSON/]]) {
    const source = await createIpcSourceDriver({ name: NAME, command: process.execPath, args: [BAD, mode], caps: CAPS }).start();
    t.after(() => source.stop());
    const error = await source.open(probeInput(1, 'x'), { tier: 'final', workspace: root }).then(() => null, (e) => e);
    assert.equal(error?.code, 'failure.source-worker', `${mode}: ${error?.message}`);
    assert.match(error.message, pattern);
    assert.ok(error instanceof Error && !/TypeError|RangeError|SyntaxError/.test(error.constructor.name));
    await assert.rejects(source.open(probeInput(1, 'x'), { tier: 'final', workspace: root }), (e) => e.code === 'failure.source-worker');
    assert.equal((await source.stop()).ok, true);
  }
  // render 回包不成形
  const source = await createIpcSourceDriver({ name: NAME, command: process.execPath, args: [BAD, 'no-layers'], caps: CAPS }).start();
  t.after(() => source.stop());
  const session = await source.open(probeInput(1, 'x'), { tier: 'final', workspace: root });
  const error = await session.render(0, {}, ['color']).then(() => null, (e) => e);
  assert.equal(error?.code, 'failure.source-worker');
  assert.match(error.message, /render 回包不成形/);
  assert.equal((await source.stop()).ok, true);
});

test('stop：timeoutMs 出值域报 usage.bad-argument 且进程不动；不理 EOF 的进程先等到宽限期满、再升级到强杀结束', { timeout: 60000 }, async (t) => {
  const plain = demoDriver();
  const source = await plain.start();
  t.after(() => source.stop());
  assert.equal(await rejectCode(source.stop({ timeoutMs: 0 })), 'usage.bad-argument', 'timeoutMs 出值域，进程不动');
  assert.equal(await rejectCode(source.stop({ timeoutMs: NaN })), 'usage.bad-argument');
  assert.equal(source.caps().id, NAME, 'stop 报错之后进程还在');
  assert.deepEqual(await source.stop(), { ok: true, complete: true, timedOut: false, errors: [] });

  // 宽限期是时限的一半：过了才升级（POSIX 上先 SIGTERM、它不理，到七成再 SIGKILL；Windows 上直接 taskkill 整棵树）。
  // Windows 上进程退出之后还要起 PowerShell 枚举进程核实后代（要一两秒），时限给宽一点，核实的预算才够
  const limit = process.platform === 'win32' ? 8000 : 1500;
  const stubborn = createIpcSourceDriver({ name: NAME, command: process.execPath, args: [STUBBORN], stopTimeoutMs: limit, caps: CAPS });
  const stubbornSource = await stubborn.start();
  t.after(() => stubbornSource.stop());
  const started = performance.now();
  const stopped = await stubbornSource.stop();
  const elapsed = performance.now() - started;
  assert.deepEqual(stopped, { ok: true, complete: true, timedOut: false, errors: [] });
  assert.ok(elapsed >= limit * 0.5 - 50, `宽限期内不杀（时限的一半是 ${limit * 0.5} 毫秒）：${elapsed} 毫秒`);
  if (process.platform !== 'win32') assert.ok(elapsed >= limit * 0.7 - 50, `它不理 SIGTERM，到时限的七成才 SIGKILL：${elapsed} 毫秒`);
  assert.ok(elapsed < limit + 1000, `升级之后在时限附近结束（${elapsed} 毫秒）`);
  const again = await stubborn.start();
  t.after(() => again.stop());
  assert.equal(again.caps().id, NAME, '停了之后能再起');
  assert.deepEqual(await again.stop(), { ok: true, complete: true, timedOut: false, errors: [] });
});

test('stop：插件先起后台子进程再自己退出——父进程退出后照样把整组后代清干净，核实过才报 complete', { timeout: 60000 }, async (t) => {
  const driver = createIpcSourceDriver({ name: NAME, command: process.execPath, args: [ORPHAN], caps: CAPS });
  const source = await driver.start();
  t.after(() => source.stop());
  const opened = await source.open(probeInput(1, 'o'), { tier: 'final', workspace: root }).then(() => null, (e) => e);
  assert.equal(opened?.code, 'failure.source-worker', opened?.message);
  assert.match(opened.message, /退出码 0/);
  const pids = readPids('orphan');
  assert.equal(pids.length, 2);
  t.after(() => { for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch { /* 已经不在了 */ } } });
  // 父进程已经退出、ctl.done 早就落定：stop 仍然要扫一遍进程组/进程树，不能因为父进程走了就报 complete
  assert.deepEqual(await source.stop(), { ok: true, complete: true, timedOut: false, errors: [] });
  assert.deepEqual(await waitDead(pids), [], '插件和它起的孙进程都结束了，没有残留');
  assert.deepEqual(await source.stop(), { ok: true, complete: true, timedOut: false, errors: [] }, 'stop 幂等');
});

test('一行回包带换行符超过 maxLineBytes：解析之前就判坏、进程被杀', { timeout: 60000 }, async (t) => {
  const driver = createIpcSourceDriver({ name: NAME, command: process.execPath, args: [PADDED], maxLineBytes: 4096, caps: CAPS });
  const source = await driver.start();
  t.after(() => source.stop());
  const opened = await source.open(probeInput(1, 'p'), { tier: 'final', workspace: root }).then(() => null, (e) => e);
  assert.equal(opened?.code, 'failure.source-worker', opened?.message);
  assert.match(opened.message, /4096/);
  assert.doesNotMatch(opened.message, /不是 JSON/, '内容是合法 JSON：按上限拒收，不是因为解析失败');
  const [pid] = readPids('padded');
  assert.deepEqual(await waitDead([pid]), [], '写超长行的进程被结束');
  assert.deepEqual(await source.stop(), { ok: true, complete: true, timedOut: false, errors: [] });
});

const OK_STOP = { ok: true, complete: true, timedOut: false, errors: [] };

test('每次 start() 起自己的进程、交回独立的句柄：一个句柄的 stop 只结束它自己那个进程，另一个照常出帧；重复 stop 幂等', { timeout: 60000 }, async (t) => {
  const driver = createIpcSourceDriver({ name: NAME, command: process.execPath, args: [COUNT], caps: CAPS });
  const [a, b] = await Promise.all([driver.start(), driver.start()]);
  // 断言不过时也要把两个进程收掉，不能给测试进程留活着的子进程
  t.after(() => a.stop());
  t.after(() => b.stop());
  assert.notEqual(a, b, '两个并发调用各拿到一个独立的帧源句柄');
  const handshakes = readFileSync(join(root, 'count.pid'), 'utf8').trim().split('\n').map(Number);
  assert.equal(handshakes.length, 2, `起了两个进程、各握手一次：${handshakes.join('、')}`);
  const env = { tier: 'final', workspace: root };
  const sa = await a.open(probeInput(), env);
  const sb = await b.open(probeInput(), env);
  const pidA = sa.manifest().pid, pidB = sb.manifest().pid;
  assert.notEqual(pidA, pidB, '两个句柄各管一个进程');
  // 旧代句柄的 stop 只结束它自己那一个进程：别的池正在用的那个不受影响
  assert.deepEqual(await a.stop(), OK_STOP);
  assert.deepEqual(await waitDead([pidA]), []);
  assert.equal(alive(pidB), true, '另一个句柄的进程还活着');
  assert.deepEqual(await a.stop(), OK_STOP, '重复 stop 幂等，交回同一次的结果');
  await assert.rejects(sa.render(0, {}, ['meta']), coded('failure.source-worker'), '停了的句柄不再发请求');
  assert.deepEqual(await sb.render(0, {}, ['meta']), { meta: { frame: 0 }, layers: {} }, '另一个句柄照常出帧');
  await sb.close();
  assert.deepEqual(await b.stop(), OK_STOP);
  assert.deepEqual(await waitDead([pidB]), []);
});

test('start() 失败之后可以再 start：起失败的那一次不留进程，第二次起得来、照常出会话', { timeout: 60000 }, async (t) => {
  const driver = createIpcSourceDriver({ name: NAME, command: process.execPath, args: [FLAKY], caps: CAPS });
  const error = await driver.start().then(() => null, (e) => e);
  assert.equal(error?.code, 'failure.source-worker', error?.message);
  assert.match(error.message, /退出码 3/);
  assert.equal(error.cleanupIncomplete, undefined, '起失败之后的清理核实过');
  assert.deepEqual(await waitDead(readPids('flaky')), []);
  const source = await driver.start();
  t.after(() => source.stop());
  const session = await source.open(probeInput(), { tier: 'final', workspace: root });
  assert.equal(session.manifest().frames, 1);
  await session.close();
  assert.deepEqual(await source.stop(), OK_STOP);
});

test('握手时插件带着后台孙进程一起退出：start() 报故障，孙进程也不留', { timeout: 60000 }, async (t) => {
  const driver = createIpcSourceDriver({ name: NAME, command: process.execPath, args: [DYING], caps: CAPS });
  const error = await driver.start().then(() => null, (e) => e);
  assert.equal(error?.code, 'failure.source-worker', error?.message);
  assert.match(error.message, /退出码 3/);
  const [pid, grandchild] = readPids('dying');
  assert.ok(Number.isSafeInteger(grandchild) && grandchild > 0, `孙进程的 pid ${grandchild}`);
  t.after(() => { for (const p of [pid, grandchild]) { try { process.kill(p, 'SIGKILL'); } catch { /* 已经不在了 */ } } });
  assert.deepEqual(await waitDead([pid, grandchild]), [], '插件和它起的孙进程都结束了');
  assert.equal(error.cleanupIncomplete, undefined, '起失败之后整棵树清干净了，核实过');
  assert.deepEqual(await waitDead([pid, grandchild]), []);
});

test('插件报的帧数必须就是镜头要的帧数：对不上报故障，不放行越界帧号', { timeout: 60000 }, async (t) => {
  const driver = createIpcSourceDriver({ name: NAME, command: process.execPath, args: [LIAR], caps: CAPS });
  const source = await driver.start();
  t.after(() => source.stop());
  const error = await source.open(probeInput(1, 'liar'), { tier: 'final', workspace: root }).then(() => null, (e) => e);
  assert.equal(error?.code, 'failure.source-worker', error?.message);
  assert.match(error.message, /manifest\.frames 是 5，镜头 "liar" 是 1 帧（out 减 in），对不上/);
  assert.ok(error instanceof Error && !/TypeError|RangeError|SyntaxError/.test(error.constructor.name));
  assert.deepEqual(await source.stop(), OK_STOP, '拒收之后进程照常能停');
});

test('render 回包逐项核过才交出去：meta 必须是对象，层引用不许越出工作区（相对路径、不是符号链接、真实位置在工作区里），形状、分量数和分量的名字次序（照输出通道契约 3.1；编号层只收 id 一个分量）、字节数、必带的哈希都要对得上，顶层不得带契约没定义的字段', { timeout: 180000 }, async (t) => {
  const outside = mkdtempSync(join(real(root), 'outside-'));
  const colorBytes = SIZE[0] * SIZE[1] * 16;
  // 工作区外的那份层文件和工作区里的字节完全一样：符号链接两种情形只因为「真实位置在工作区外」被拒
  const outsideBytes = Buffer.alloc(colorBytes);
  const cases = [
    ['good', null],
    ['meta-undefined', /声明了每帧元数据，meta 要是普通对象，是 undefined/], ['meta-null', /meta 要是普通对象，是 null/], ['meta-number', /meta 要是普通对象，是 7/],
    ['meta-string', /meta 要是普通对象，是 "x"/], ['meta-array', /meta 要是普通对象，是 \[\]/],
    ['no-layers', /layers 要是对象，是 undefined/], ['extra-layer', /layers 是 \[color, depth\]，这次要的是 \[color\]/], ['missing-layer', /layers 是 \[\]，这次要的是 \[color\]/],
    ['ref-string', /color 层的 file 必须是工作区里的相对路径（正斜杠分隔，不带 \.\.、盘符和冒号），是 undefined/], ['file-empty', /相对路径（正斜杠分隔，不带 \.\.、盘符和冒号），是 ""/],
    ['parent', /相对路径（正斜杠分隔，不带 \.\.、盘符和冒号），是 "\.\.\/outside\.f32"/], ['absolute', /相对路径（正斜杠分隔，不带 \.\.、盘符和冒号）/], ['backslash', /相对路径（正斜杠分隔，不带 \.\.、盘符和冒号）/],
    ['control', /相对路径（正斜杠分隔，不带 \.\.、盘符和冒号）/],
    ['shape-size', /color 层的 shape 是 \[360, 641, 4\]，这次出帧是宽 640、高 360/], ['shape-components', /color 层有 3 个分量，输出通道契约 3\.1 登记的是 4 个/],
    ['components', /color 层的 components 是 \["B","G","R","A"\]，输出通道契约 3\.1 登记的是 \[R, G, B, A\]/], ['components-case', /color 层的 components 是 \["r","g","b","a"\]/],
    ['no-hash-color', /color 层引用要带 hash（sha256: 加层文件内容的 64 位小写十六进制哈希），是 undefined/], ['no-hash-depth', /depth 层引用要带 hash/],
    ['hash-shape', /color 层引用要带 hash（[^）]+），是 \["sha256:0{64}"\]/], ['bytes', new RegExp(`color 层的文件是 \\d+ 字节，shape \\[${SIZE[1]}, ${SIZE[0]}, 4\\] 算出来应该是 ${colorBytes} 字节`)],
    ['hash', /hash 不是层文件内容的哈希/], ['missing-file', /color 层的文件 f0000\/color\.f32 不存在/],
    ['symlink-file', /不是普通文件（不能是符号链接）/], ['symlink-dir', /真实位置不在工作区里/],
    ['id-two', /objectId 层有 2 个分量：带覆盖率的装法待定，只收 id 一个分量/],
    ['stray', /不得带契约没定义的字段：exr、objectId2x/],
  ];
  for (const [mode, pattern] of cases) {
    const workspace = mkdtempSync(join(real(root), `craft-${mode}-`));
    writeFileSync(join(outside, 'color.f32'), outsideBytes);
    const driver = createIpcSourceDriver({ name: NAME, command: process.execPath, args: [CRAFT, mode, outside], caps: CAPS });
    const source = await driver.start();
    t.after(() => source.stop()); // 断言不过时也要把进程收掉，不能给测试进程留活着的子进程
    const session = await source.open(probeInput(1, mode), { tier: 'final', workspace });
    if (!pattern) {
      const frame = await session.render(0, {}, ['color', 'objectId', 'depth', 'normal', 'meta']);
      assert.deepEqual(Object.keys(frame.layers).sort(), ['color', 'depth', 'normal', 'objectId'], '照实写的回包原样交回');
      assert.deepEqual(frame.layers.normal.shape, [SIZE[1], SIZE[0], 3]);
      assert.deepEqual(Object.keys(frame).sort(), ['layers', 'meta'], '回包顶层只有核过的两个字段');
    } else {
      const error = await session.render(0, {}, ['id-two', 'no-hash-depth'].includes(mode) ? ['color', mode === 'id-two' ? 'objectId' : 'depth'] : ['color']).then(() => null, (e) => e);
      assert.equal(error?.code, 'failure.source-worker', `${mode}: ${error?.message}`);
      assert.match(error.message, /render 回包不成形/);
      assert.match(error.message, pattern);
      assert.ok(error instanceof Error && !/TypeError|RangeError|SyntaxError/.test(error.constructor.name), `${mode}：不往外漏原生异常`);
    }
    await session.close();
    assert.deepEqual(await source.stop(), OK_STOP, mode);
  }
});

test('只要元数据的 render 不碰工作区：工作区目录还没建出来也照收；回包里带了层引用才核工作区', { timeout: 60000 }, async (t) => {
  const workspace = join(real(root), 'never-created');
  // 一层不交：没有层引用要核，工作区不存在也照收
  const metaOnly = await createIpcSourceDriver({ name: NAME, command: process.execPath, args: [COUNT], caps: CAPS }).start();
  t.after(() => metaOnly.stop());
  const session = await metaOnly.open(probeInput(1, 'meta-only'), { tier: 'final', workspace });
  assert.deepEqual(await session.render(0, {}, ['meta']), { meta: { frame: 0 }, layers: {} }, '只要元数据的回包照收');
  await session.close();
  assert.deepEqual(await metaOnly.stop(), OK_STOP);
  // 带了层引用：工作区不存在照旧拒
  const withLayers = await createIpcSourceDriver({ name: NAME, command: process.execPath, args: [NOROOM], caps: CAPS }).start();
  t.after(() => withLayers.stop());
  const layered = await withLayers.open(probeInput(1, 'with-layers'), { tier: 'final', workspace });
  const error = await layered.render(0, {}, ['color']).then(() => null, (e) => e);
  assert.equal(error?.code, 'failure.source-worker', error?.message);
  assert.match(error.message, /工作区 .*不存在/);
  assert.ok(error instanceof Error && !/TypeError|RangeError|SyntaxError/.test(error.constructor.name));
  await layered.close();
  assert.deepEqual(await withLayers.stop(), OK_STOP);
});

test('灯组经真握手出帧：交付的层按具体的灯组名，分量数按输出通道契约 3.1 核', { timeout: 60000 }, async (t) => {
  const lit = { ...CAPS, outputs: { ...CAPS.outputs, 'lightgroup:*': { type: 'f32' } } };
  const capsFile = join(root, 'lit-caps.json');
  writeFileSync(capsFile, JSON.stringify(lit));
  const workspace = mkdtempSync(join(root, 'ws-lit-'));
  const source = await createIpcSourceDriver({ name: NAME, command: process.execPath, args: [CRAFT, 'good', root, capsFile], caps: lit }).start();
  t.after(() => source.stop());
  const session = await source.open(probeInput(1, 'lit'), { tier: 'final', workspace });
  const frame = await session.render(0, {}, ['color', 'meta', 'lightgroup:key', 'lightgroup:rim']);
  assert.deepEqual(Object.keys(frame.layers).sort(), ['color', 'lightgroup:key', 'lightgroup:rim'], '交付的层名是具体的灯组名');
  assert.deepEqual(frame.layers['lightgroup:key'].shape, [SIZE[1], SIZE[0], 3]);
  assert.equal(readFileSync(join(workspace, frame.layers['lightgroup:key'].file)).byteLength, SIZE[0] * SIZE[1] * 12);
  await session.close();
  assert.deepEqual(await source.stop(), OK_STOP);
  // 3 个分量的通道交了 4 个分量的层：拒
  const four = await createIpcSourceDriver({ name: NAME, command: process.execPath, args: [CRAFT, 'light-four', root, capsFile], caps: lit }).start();
  t.after(() => four.stop());
  const fourSession = await four.open(probeInput(1, 'four'), { tier: 'final', workspace: mkdtempSync(join(root, 'ws-four-')) });
  const error = await fourSession.render(0, {}, ['color', 'lightgroup:key']).then(() => null, (e) => e);
  assert.equal(error?.code, 'failure.source-worker', error?.message);
  assert.match(error.message, /lightgroup:key 层有 4 个分量，输出通道契约 3\.1 登记的是 3 个/);
  await fourSession.close();
  assert.deepEqual(await four.stop(), OK_STOP);
});

test('快门位置是 center 或 end 时第 0 帧的快门窗口伸到镜头之前：驱动在出帧入口拒、不发请求；计划里没写位置的照 start 处理', { timeout: 120000 }, async (t) => {
  // 参考插件不做子帧累积，收不了带快门的请求；这里换一个收 180 度快门的计划来探驱动自己的那道检查
  const blurry = (position) => (caps, shot, size, tier, opts, want, locked) => ({ ...planRender(caps, shot, size, tier, { ...opts, shutter: undefined }, want, locked), angleDeg: 180, ...(position ? { position } : {}) });
  const wsPos = mkdtempSync(join(root, 'ws-pos-'));
  const input = { film: 'f_ipc_demo', output: { size: SIZE, fps: '24/1' }, shot: { id: 's01', source: NAME, host: 'process', mode: 'native-code', in: 0, out: 3, seed: 7, colorRef: 'scene', params: { piece: 'demo_piece' } }, assets: { demo_piece: 'asset:demo@1' }, events: { events: [] } };
  const want = ['color', 'meta'];
  const opts = { shutter: { angleDeg: 180 } };
  for (const position of ['center', 'end']) {
    const source = await demoDriver({ planRender: blurry(position) }).start();
    t.after(() => source.stop());
    const session = await source.open(input, { tier: 'final', workspace: wsPos, lock: null });
    // 不发请求就报已登记的码：工作目录里一帧都没有
    await assert.rejects(session.render(0, opts, want), (e) => coded('usage.bad-argument')(e) && e.message.includes(`快门位置是 ${position}`));
    assert.deepEqual(readdirSync(wsPos), []);
    // 第 0 帧以后窗口落在镜头之内：请求发到插件，由插件照自己的能力回答
    await assert.rejects(session.render(1, opts, want), coded('contract.unsupported-option'));
    await session.close();
  }
  // 计划里没写快门位置的自带 planRender：照 start 处理，第 0 帧不拦
  for (const position of [undefined, 'start']) {
    const source = await demoDriver({ planRender: blurry(position) }).start();
    t.after(() => source.stop());
    const session = await source.open(input, { tier: 'final', workspace: wsPos, lock: null });
    await assert.rejects(session.render(0, opts, want), coded('contract.unsupported-option'), '请求发到插件，报的是插件的码，不是驱动的');
    await session.close();
  }
});

test('显式 null 经真实进程外协议也拒收：0 度快门下 {"shutter":{"position":null}} 的 render 报 usage.bad-argument，驱动这边先拒、不发请求；真发到插件的，插件自己的 plan 也拒', { timeout: 60000 }, async (t) => {
  const workspace = mkdtempSync(join(root, 'ws-null-'));
  const opts = { shutter: { position: null } };
  const why = 'opts.shutter.position 不能是 null';
  const open = (source, id) => source.open(probeInput(1, id), { tier: 'final', workspace, lock: null });
  // 驱动这边先拒：不发请求，一帧不出。驱动自己报的错不带「帧源 …：」前缀，插件报的带
  // 驱动默认的出帧计划 planExtRender（没给 planRender 的驱动）：
  const builtin = await createIpcSourceDriver({ name: NAME, command: process.execPath, args: [PLUGIN, '--serve'], caps: CAPS }).start();
  t.after(() => builtin.stop());
  const session = await open(builtin, 'null-position');
  await assert.rejects(session.render(0, opts, ['meta']), (e) => coded('usage.bad-argument')(e) && e.message === why, '驱动的 planExtRender 拒');
  // 登记成驱动计划的参考插件 plan（在驱动这边跑的同一个函数）：
  const source = await demoDriver().start();
  t.after(() => source.stop());
  const registered = await open(source, 'null-registered');
  await assert.rejects(registered.render(0, opts, ['meta']), (e) => coded('usage.bad-argument')(e) && e.message === why, '登记成驱动计划的 plan 拒');
  assert.deepEqual(readdirSync(workspace), []);
  // 驱动这边的计划不看快门（放行）：请求真发到插件，插件自己的 plan 拒收，回的还是已登记的码
  const lax = await demoDriver({ planRender: (caps, shot, size, tier, o, want, locked) => planRender(caps, shot, size, tier, { samples: o.samples, scale: o.scale }, want, locked) }).start();
  t.after(() => lax.stop());
  const through = await open(lax, 'null-through');
  await assert.rejects(through.render(0, opts, ['meta']), (e) => coded('usage.bad-argument')(e) && e.message === `帧源 ${NAME}：${why}`, '插件那边的 plan 拒收');
  assert.deepEqual(readdirSync(workspace), []);
  await session.close();
  await registered.close();
  await through.close();
});

test('参考插件只要元数据（want: [\'meta\']）：元数据合 M6，不光栅化、不在工作区里建帧目录', { timeout: 60000 }, async (t) => {
  const input = probeInput(2, 'meta-only');
  const noPixels = (meta) => {
    assert.deepEqual([meta.stats, meta.hash.color, meta.timing.renderMs], [null, null, 0]);
    assert.ok(meta.entities.length > 0 && meta.entities.every((e) => e.visible === null && Array.isArray(e.bbox2d) && typeof e.pxArea === 'number' && Array.isArray(e.depth)), 'visible 是 null，屏幕包围盒、屏占、深度范围照常有');
  };
  // 不起进程：工作区目录根本不存在也不去建（原先会建出一个空的 f0000/）
  const absent = join(root, 'never-created-meta');
  const { meta, layers } = renderFrame({ input, env: { tier: 'final', workspace: absent }, seed: 7, manifest: { frames: 2 }, locked: null }, 0, {}, ['meta']);
  assert.deepEqual(layers, {});
  noPixels(meta);
  assert.equal(existsSync(absent), false, '只要元数据就不建目录');
  // 起进程走协议也一样，回包过元数据契约（含 M6）；对照：要了颜色层的帧照常写层文件
  const workspace = mkdtempSync(join(root, 'ws-meta-'));
  const source = await demoDriver().start();
  t.after(() => source.stop());
  const session = await source.open(input, { tier: 'final', workspace, lock: null });
  const { validate } = await loadContracts();
  for (const frame of [0, 1]) {
    const only = await session.render(frame, {}, ['meta']);
    assert.deepEqual(only.layers, {});
    noPixels(only.meta);
    const report = validate(only.meta);
    assert.deepEqual([report.schemaErrors, Object.entries(report.violations).filter(([, v]) => v.length)], [[], []], `第 ${frame} 帧只要元数据的回包合元数据契约（M6）`);
    assert.deepEqual(readdirSync(workspace), [], `第 ${frame} 帧没建帧目录`);
  }
  const full = await session.render(1, {}, ['color', 'meta']);
  assert.deepEqual(readdirSync(join(workspace, 'f0001')), ['color.f32'], '要了颜色层的帧照常写层文件');
  assert.equal(full.meta.hash.color, full.layers.color.hash);
  await session.close();
  assert.deepEqual(await source.stop(), OK_STOP);
});

test('参考插件照契约出帧：按生效渲染器校验 host/mode、有锁读锁里的种子与子帧采样数、带快门的请求拒收', { timeout: 120000 }, async (t) => {
  const driver = demoDriver();
  const source = await driver.start();
  t.after(() => source.stop());
  const base = { id: 's01', source: NAME, host: 'process', mode: 'native-code', in: 0, out: 3, seed: 7, colorRef: 'scene', params: { piece: 'demo_piece' } };
  const noSeed = { ...base };
  delete noSeed.seed;
  const inputOf = (shot) => ({ film: 'f_ipc_demo', output: { size: SIZE, fps: '24/1' }, shot, assets: { demo_piece: 'asset:demo@1' }, events: { events: [] } });
  const lockOf = (seed, shutterSamples = 1) => ({ format: 'lock/1.0', machine: { class: 'workstation', driver: 'test-driver' }, assets: {}, cards: {}, seeds: { s01: seed }, shots: { s01: { shutterSamples } }, sources: {} });
  const want = ['color', 'meta'];

  // 运动模糊：这个参考实现不做子帧累积，生效快门角大于 0 的 render 一律拒收，一帧都不出
  const wsBlur = mkdtempSync(join(root, 'ws-blur-'));
  const blurEnv = { tier: 'final', workspace: wsBlur, lock: null };
  const blur = await source.open(inputOf(base), blurEnv);
  for (const opts of [{ shutter: { angleDeg: 180, samples: 8 } }, { shutter: { angleDeg: 180 } }, { shutter: { angleDeg: 0.5 } }]) {
    await assert.rejects(blur.render(0, opts, want), coded('contract.unsupported-option'));
  }
  const shotBlur = await source.open(inputOf({ ...base, shutter: { angleDeg: 90, samples: 2 } }), blurEnv);
  await assert.rejects(shotBlur.render(0, {}, want), coded('contract.unsupported-option'), '镜头条目自己写了快门也一样');
  assert.deepEqual(readdirSync(wsBlur), [], '拒收的请求一帧都不出');
  // 快门角是 0 时子帧采样数大于 1 仍然是自相矛盾（F13），不因为不做累积就放过
  await assert.rejects(blur.render(0, { shutter: { angleDeg: 0, samples: 4 } }, want), coded('contract.shutter-conflict'));
  const sharp = await blur.render(0, {}, want);
  assert.equal(sharp.meta.camera.shutterAngleDeg, 0, '只接 0 度的请求，元数据的快门角就是生效的 0（F12）');
  // 快门位置（时间键契约 5.5）：出值域在计划这一步拒；快门角是 0 时窗口没有宽度，写了位置照样出帧
  for (const opts of [{ shutter: { position: 'middle' } }, { shutter: { angleDeg: 0, position: 'middle' } }]) {
    await assert.rejects(blur.render(0, opts, want), coded('usage.bad-argument'), JSON.stringify(opts));
  }
  assert.equal((await blur.render(0, { shutter: { angleDeg: 0, position: 'center' } }, want)).meta.camera.shutterAngleDeg, 0);
  await assert.rejects(blur.render(0, { shutter: { angleDeg: 180, position: 'middle' } }, want), coded('usage.bad-argument'), '值域先于「不做子帧累积」判');
  await blur.close();
  const offRange = await source.open(inputOf({ ...base, shutter: { angleDeg: 0, position: 'mid' } }), blurEnv);
  await assert.rejects(offRange.render(0, {}, want), coded('usage.bad-argument'), '镜头条目里的快门位置出值域同样拒');
  await offRange.close();
  const centered = await source.open(inputOf({ ...base, shutter: { angleDeg: 0, position: 'center' } }), blurEnv);
  assert.equal((await centered.render(0, {}, want)).meta.camera.shutterAngleDeg, 0);
  await centered.close();

  // 生效的渲染器：写了 renderer 就按它校验 host/mode，顶层写错不算数
  const overridden = await source.open(inputOf({ ...base, host: 'page', mode: 'cards-data', renderer: { source: NAME, host: 'process', mode: 'native-code' } }), { tier: 'final', workspace: root, lock: null });
  assert.equal(overridden.manifest().frames, 3);
  await overridden.close();
  // 顶层 source 与 renderer.source 不同：元数据的 source.id 是镜头条目顶层的 source（元数据契约 3.5、5.6，M17），renderer 才是真正出帧的执行器
  const delegated = await source.open(inputOf({ ...base, source: 'three', renderer: { source: NAME, host: 'process', mode: 'native-code' } }), { tier: 'final', workspace: root, lock: null });
  const delegatedFrame = await delegated.render(0, {}, want);
  assert.equal(delegatedFrame.meta.source.id, 'three', 'source.id 照镜头条目顶层的 source 填');
  assert.equal(delegatedFrame.meta.source.renderer, NAME, 'renderer 是真正出帧的执行器');
  await delegated.close();
  // 过一遍契约：这一帧的元数据结构合法、不变量都满足；核对记录里 source 写镜头条目顶层的 source 时，M17 不报
  const check = await loadContracts();
  const frameReport = check.validate(delegatedFrame.meta);
  assert.deepEqual(frameReport.schemaErrors, []);
  assert.deepEqual(Object.entries(frameReport.violations).filter(([, v]) => v.length), [], '这一帧的元数据不变量');
  // 只要元数据：没出像素，stats 和每个实体的 visible 照 M6 是 null（外接矩形、屏占、深度范围不依赖像素，照常有），renderMs 是 0；结构合法、不变量都满足
  assert.ok(typeof delegatedFrame.meta.stats?.luma.p50 === 'number' && delegatedFrame.meta.entities.some((e) => typeof e.visible === 'number'), '出了像素：stats 和至少一个实体的 visible 照常有');
  const metaOnly = await source.open(inputOf(base), { tier: 'final', workspace: root, lock: null });
  const only = await metaOnly.render(0, {}, ['meta']);
  assert.deepEqual(only.layers, {});
  assert.equal(only.meta.hash.color, null);
  assert.equal(only.meta.stats, null);
  assert.ok(only.meta.entities.length > 0 && only.meta.entities.every((e) => e.visible === null && Array.isArray(e.bbox2d) && typeof e.pxArea === 'number' && Array.isArray(e.depth)), 'visible 是 null，屏幕包围盒、屏占、深度范围照常有');
  assert.equal(only.meta.timing.renderMs, 0);
  const metaOnlyReport = check.validate(only.meta);
  assert.deepEqual([metaOnlyReport.schemaErrors, Object.entries(metaOnlyReport.violations).filter(([, v]) => v.length)], [[], []], '只要元数据的回包也合元数据契约（M6）');
  await metaOnly.close();
  const m17 = JSON.parse(readFileSync(new URL('../kernel/contracts/meta/counterexamples/M17-source-id-is-renderer.json', import.meta.url), 'utf8'));
  assert.ok(check.validate(m17).violations.M17?.length, '反例本身：source.id 写成出帧者的名字，M17 报');
  // 核对记录的 source 是测试工具自己从片子描述读的镜头条目顶层的 source，metaSourceId 是抄出来的交回值：两者相同，M17 才不报
  const conforming = { ...m17, source: 'three', renders: m17.renders.map((r) => ({ ...r, metaSourceId: delegatedFrame.meta.source.id })) };
  assert.deepEqual(check.validate(conforming).violations.M17 ?? [], [], 'source.id 是镜头条目顶层的 source：M17 不报');
  for (const [renderer, code] of [
    [{ source: NAME, host: 'page', mode: 'native-code' }, 'contract.unsupported-mode'],
    [{ source: NAME, host: 'process', mode: 'cards-data' }, 'contract.unsupported-mode'],
    [{ source: 'ext.other', host: 'process', mode: 'native-code' }, 'usage.bad-argument'],
  ]) {
    await assert.rejects(source.open(inputOf({ ...base, renderer }), { tier: 'final', workspace: root, lock: null }), coded(code));
  }

  // 种子：有锁读锁里记的值，镜头条目自带的 seed 不作数；两把锁的种子不同，颜色层就不同
  const locked = [];
  for (const seed of [1, 2]) {
    const session = await source.open(inputOf(noSeed), { tier: 'final', workspace: root, lock: lockOf(seed) });
    const frame = await session.render(0, {}, want);
    locked.push({ metaSeed: frame.meta.seed, hash: frame.meta.hash.color });
    await session.close();
  }
  assert.deepEqual(locked.map((r) => r.metaSeed), [1, 2], '元数据里的种子是锁里记的那个');
  assert.notEqual(locked[0].hash, locked[1].hash, '两把锁的种子不同，颜色层不同');
  const overriddenSeed = await source.open(inputOf(base), { tier: 'final', workspace: root, lock: lockOf(2) });
  assert.equal((await overriddenSeed.render(0, {}, want)).meta.hash.color, locked[1].hash, '有锁时镜头条目自带的 seed 不作数');
  await overriddenSeed.close();
  // 锁里缺这个镜头的种子或子帧采样数：装不了
  for (const lock of [{ ...lockOf(1), seeds: {} }, { ...lockOf(1), shots: {} }]) {
    await assert.rejects(source.open(inputOf(noSeed), { tier: 'final', workspace: root, lock }), coded('usage.bad-argument'));
  }
  // 没有锁：种子必须写在镜头条目里（F14）
  await assert.rejects(source.open(inputOf(noSeed), { tier: 'final', workspace: root, lock: null }), coded('env.lock-required'));
  await assert.rejects(source.open(inputOf(noSeed), { tier: 'final', workspace: root }), coded('env.lock-required'), 'env 里没有 lock 键等同没有锁');
  await assert.rejects(source.open(inputOf(base), { tier: 'final', workspace: root, lock: 'lock.json' }), coded('usage.bad-argument'), 'lock 不是对象也不是 null');
  // 种子是 32 位无符号整数、锁里的子帧采样数是不小于 1 的安全整数：出了值域装不了，两端点收
  for (const seed of [-1, 1.5, 0x100000000, '7', null]) {
    await assert.rejects(source.open(inputOf({ ...base, seed }), { tier: 'final', workspace: root, lock: null }), coded('usage.bad-argument'), `seed ${String(seed)}`);
  }
  for (const seed of [0, 0xffffffff]) {
    const edge = await source.open(inputOf({ ...base, seed }), { tier: 'final', workspace: root, lock: null });
    await edge.close();
  }
  for (const shutterSamples of [0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(source.open(inputOf(base), { tier: 'final', workspace: root, lock: lockOf(1, shutterSamples) }), coded('usage.bad-argument'), `锁里的子帧采样数 ${shutterSamples}`);
  }
  // 锁里的子帧采样数顶替镜头条目和能力声明：快门角是 0 而锁里写 4 就是自相矛盾；这次调用给了 shutter.samples 就用它的
  const four = await source.open(inputOf(base), { tier: 'final', workspace: root, lock: lockOf(7, 4) });
  await assert.rejects(four.render(0, {}, want), coded('contract.shutter-conflict'));
  assert.equal((await four.render(0, { shutter: { angleDeg: 0, samples: 1 } }, want)).meta.seed, 7);
  await four.close();
});

test('Windows 上按 pid 找后代：插件退出之后它的 pid 上再有的进程一律不是它，也不照着 pid 误杀；没退出时创建时刻落在起它的窗口里才认', () => {
  const root = 4242;
  // 起插件前后的时刻、它退出的时刻（boot() 记在 ctl 上的那三项）
  const window = { bornMs: 1_000_000, spawnedMs: 1_000_040, diedMs: 1_000_900 };
  const row = (id, parent, born) => ({ id, parent, born });
  const ids = (table, win = window) => {
    const mine = descendantsOf(table, root, win);
    return mine === null ? null : mine.map((p) => p.id);
  };
  // 插件已经退出：pid 在它死后 300 毫秒被别的进程拿去用（落在从前那截放宽到 diedMs + 500 的窗口里），还带着自己的子进程——都不是插件的
  assert.deepEqual(ids([row(root, 1, 1_001_200), row(500, root, 1_001_300), row(7, 4, 500)]), [], 'pid 被别的进程拿去用之后，它和它的子进程都不认');
  assert.deepEqual(ids([row(root, 1, 1_000_050)]), [], '就算创建时刻和插件的一模一样，退出之后 pid 上的进程也不认');
  // 真正的后代：父 pid 是插件、生在它退出之前；更深的晚于自己的父进程；和它无关的进程不动
  assert.deepEqual(ids([row(root, 1, 1_001_200), row(510, root, 1_000_500), row(511, 510, 1_000_700), row(512, 511, 1_000_850), row(520, 4, 600)]), [510, 511, 512]);
  // 父 pid 是插件、但生在它退出之后的：是 pid 被拿去用之后才有的，不认
  assert.deepEqual(ids([row(530, root, 1_001_000)]), []);
  // 插件还没退出（diedMs 是 null）：pid 上进程的创建时刻落在 [起之前 100 毫秒, 起之后 100 毫秒] 的才是它，认出的根连同后代一起交回
  const live = { ...window, diedMs: null };
  assert.deepEqual(ids([row(root, 1, 1_000_020), row(510, root, 1_000_500)], live), [root, 510]);
  assert.deepEqual(ids([row(root, 1, 1_000_120), row(510, root, 1_000_500)], live), [root, 510], '窗口上界是起之后 100 毫秒');
  // 下界收紧：插件还在时直接子进程不早于插件自己的创建时刻（原先放宽到起之前 100 毫秒，落在那一段里的别的进程会被误认）；更深的后代不早于自己的父进程（原先放宽 100 毫秒）
  assert.deepEqual(ids([row(root, 1, 1_000_020), row(509, root, 1_000_019), row(510, root, 1_000_020), row(511, root, 1_000_500), row(512, 511, 1_000_499), row(513, 511, 1_000_500)], live), [root, 510, 511, 513], '和插件同一时刻生的子进程照认，早 1 毫秒的不认');
  // 插件已经退出：创建时刻认不得，直接子进程的下界照旧是起之前 100 毫秒；更深的后代同样不早于自己的父进程
  assert.deepEqual(ids([row(510, root, 999_950), row(511, 510, 999_949), row(512, 510, 999_950)]), [510, 512]);
  // 认不出根（pid 上没进程、创建时刻不在窗口里、pid 上有两个进程）：父子关系无从核实，null
  assert.equal(ids([], live), null, 'pid 上没有进程');
  assert.equal(ids([row(root, 1, 1_000_500)], live), null, '创建时刻晚于起它的窗口：pid 上是别的进程');
  assert.equal(ids([row(root, 1, 1_000_010), row(root, 1, 1_000_030)], live), null, 'pid 上不止一个进程');
  // 脚本里不再有放宽的上界和下界容差，也没有按 pid 认根的写法
  const src = readFileSync(new URL('./registry.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /diedMs \?\? Date\.now\(\)\) \+ 500/);
  assert.doesNotMatch(src, /bornMs - 100 && p\.born <= hi/);
  assert.doesNotMatch(src, /born\.get\(p\.parent\) - 100/);
  assert.doesNotMatch(src, /mineRoot/);
});

test('Windows 上枚举进程表：帧源启动等到 WMI 就绪，stop 重新枚举；首字节过期要杀进程并报核实失败', async (t) => {
  // Get-CimInstance 在并发 CI 负载下光冷启模块、拉全部属性就要几秒，打穿 stop 的 5 秒预算；[wmisearcher] 是 PowerShell 内置的类型加速器
  assert.match(WINDOWS_PROCESS_LISTING, /\$searcher = \[wmisearcher\]"SELECT ProcessId, ParentProcessId, CreationDate FROM Win32_Process"/);
  // 建 searcher、取集合都在 try 里；查完（出错也一样）把集合和 searcher 都释放
  assert.ok(WINDOWS_PROCESS_LISTING.indexOf('$searcher = [wmisearcher]') > WINDOWS_PROCESS_LISTING.indexOf('try {'), 'searcher 建在 try 里面');
  assert.ok(WINDOWS_PROCESS_LISTING.endsWith('} catch { Write-Output "ERROR=$($_.Exception.Message)"; exit 1 } finally { if ($rows) { $rows.Dispose() }; if ($searcher) { $searcher.Dispose() } }'), '查不到就报错退出，不交回残缺的进程表');
  assert.match(WINDOWS_PROCESS_LISTING, /\$rows = \$searcher\.Get\(\)\r?\n {2}foreach \(\$p in \$rows\)/);
  for (const heavy of ['Get-CimInstance', 'CimCmdlets', 'Add-Type', 'Import-Module', 'Get-WmiObject', 'Where-Object', 'Select-Object']) {
    assert.ok(!WINDOWS_PROCESS_LISTING.includes(heavy), `枚举脚本里有 ${heavy}`);
  }
  // 回包：一行一个进程；换行带不带 \r、末尾有没有空行都照样解析
  assert.deepEqual(parseWindowsListing('4|0|12\r\n4242|4|50\r\n'), [{ id: 4, parent: 0, born: 12 }, { id: 4242, parent: 4, born: 50 }]);
  assert.deepEqual(parseWindowsListing('4242|4|-5'), [{ id: 4242, parent: 4, born: -5 }]);
  // 报错行、有一行解析不了、一个进程都没列出（正常至少有枚举进程自己）、交不出字符串：核实不了（null），不把解析不了的回包当成进程表
  for (const bad of ['4|0|12\nERROR=Access is denied.\n', '4242|4|50\n7|x|1\n', '4242|4|50|extra\n', '4242|4\n', '4242|4|1.5\n', '4242|4|NaN\n', '', ' \r\n', null, undefined]) {
    assert.equal(parseWindowsListing(bad), null, `回包 ${String(bad)}`);
  }
  // 解析出来的进程表原样交给 descendantsOf：认出的还是插件那棵树（创建时刻照脚本换算后的 epoch 毫秒）
  const mine = descendantsOf(parseWindowsListing('1|0|0\n4242|1|1000045\n510|4242|1000050\n511|510|1000060\n999|1|1000300\n'), 4242, { bornMs: 1_000_000, spawnedMs: 1_000_040, diedMs: 1_000_900 });
  assert.deepEqual(mine.map((p) => p.id), [510, 511]);
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const spawn = childProcess.spawn;
  const helpers = [];
  let plugin;
  let answerScan = true;
  let releaseStartup;
  const waiting = new Promise((resolve) => { releaseStartup = resolve; });
  let signalRequest;
  const firstRequest = new Promise((resolve) => { signalRequest = resolve; });
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  t.after(() => {
    Object.defineProperty(process, 'platform', platform);
    childProcess.spawn = spawn;
    syncBuiltinESMExports();
  });
  childProcess.spawn = (file, args, options) => {
    if (file !== 'powershell.exe') {
      const child = spawn(file, args, options);
      if (file === process.execPath) plugin = child;
      return child;
    }
    const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), requests: [], unref() {} });
    helpers.push(proc);
    proc.kill = () => { proc.killed = true; proc.emit('close', null, 'SIGKILL'); return true; };
    if (helpers.length === 1) signalRequest();
    proc.stdin.on('data', async (chunk) => {
      proc.requests.push(String(chunk).trim());
      if (proc.requests.length === 1) await waiting;
      const respond = () => proc.stdout.write('42|0|100\r\nEND\r\n');
      if (proc.requests.length === 1 || answerScan) respond();
      else {
        const timer = setTimeout(respond, 6500);
        proc.once('close', () => clearTimeout(timer));
      }
    });
    return proc;
  };
  syncBuiltinESMExports();
  const driver = demoDriver();
  const starting = driver.start();
  await firstRequest;
  const gated = await Promise.race([starting.then(() => false), new Promise((resolve) => setTimeout(resolve, 150, true))]);
  releaseStartup();
  const source = await starting;
  try {
    assert.ok(gated, '首次枚举还没返回就交出了帧源');
    assert.equal((await source.stop()).ok, true);
    assert.equal(helpers.length, 1);
    assert.deepEqual(helpers[0].requests, ['list', 'list']);
    assert.ok(helpers[0].killed);
    answerScan = false;
    const stalled = await driver.start();
    const closed = once(helpers[1], 'close');
    assert.deepEqual(await stalled.stop(), { ok: false, complete: false, timedOut: false, errors: ['source-stop-descendants'] });
    await closed;
    assert.deepEqual(windowsSweepFailure(), { why: 'timeout', stderr: '' });
    assert.ok(helpers[1].killed);
    answerScan = true;
    assert.equal((await stalled.stop()).ok, true);
    assert.ok(helpers[2].killed);
    const crashed = await driver.start();
    const released = once(helpers[3], 'close');
    plugin.kill();
    await released;
    assert.equal((await crashed.stop()).ok, true);
    assert.ok(helpers[4].killed);
    await assert.rejects(demoDriver({ command: join(root, 'absent-plugin') }).start(), { code: 'env.missing-tool' });
    assert.ok(helpers[5].killed);
  } finally {
    await source.stop({ timeoutMs: 100 });
  }
});
