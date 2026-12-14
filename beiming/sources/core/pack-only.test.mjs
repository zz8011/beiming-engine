// core-render 的纯数据安全构建（内嵌脚本运行时做成可选特性 script-runtime、`--pack-only` 守卫）的测试。
// 三类：
//   1. 纯逻辑（所有平台都跑，不要渲染程序、不要显卡、不要 FFmpeg）：错误码登记与退出码；帧源起常驻进程一律带 --pack-only；
//      Cargo.toml 的特性声明、脚本模块的门；packError 对违规错误信封的解析；刚体镜头的场景包确定地写出、文件摘要冻结。
//   2. 轻量 mock 子进程（POSIX）：帧源拿到 contract.pack-only-violation 的应答时抛带码的 SourceError，单条违规不把常驻进程误判为崩溃，
//      后面的作业仍由同一进程回答。
//   3. 实机（要一份纯数据构建的 core-render，没有就跳过）：命令行上要脚本运行时的子命令以退出码 4 拒、不出图；常驻进程不带 --pack-only 起
//      也是纯数据模式，脚本请求答违规而进程不死，同一进程接着答刚体场景包的 pack-info 与 render-pack；刚体两段式全链路——场景包冻结摘要
//      → 纯数据构建经帧源出线性颜色帧 → 独立的合成编码工作进程（comp-worker）压出成片并过交付包核对。
// 实机部分要的纯数据构建：环境变量 BEIMING_CORE_PACK_ONLY_BIN 指向一份；BEIMING_CHASSIS_E2E=1 时用 chassis/build.mjs 的
// buildRenderer({ packOnly: true }) 现编（渲不出来算失败）；否则用 out/chassis/bin 里编好的那份，再没有就跳过。
// 文件里的矩阵与向量小工具（rotY、mul、dot、cross、isRigid）是为本测试写的通用写法，不来自任何上游文件。
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { verifyDeliveryBundle } from '../../comp/deliver.mjs';
import { DEFAULT_MAX_WAN_BYTES } from '../../comp/profiles.mjs';
import { tools } from '../../comp/tool.mjs';
import { runCompWorkerJob } from '../../comp/worker.mjs';
import { processIsAlive } from '../../jobs/watchdog.mjs';
import { exitCodeFor } from '../../kernel/cli.mjs';
import { eventsTable } from '../../kernel/eval/index.mjs';
import { deliverSpec } from '../../observe/index.mjs';
import { writeExr } from '../../../core/comp/exr.mjs';
import { OUT, PRESETS, buildRenderer, sourceKey } from './chassis/build.mjs';
import { movingPack, platesPack, translate, writePack } from './chassis/scenepack.mjs';
import { SourceError, packError, startSource } from './source.mjs';

const E2E = process.env.BEIMING_CHASSIS_E2E === '1';
const EXE = process.platform === 'win32' ? '.exe' : '';
const HERE = fileURLToPath(new URL('.', import.meta.url));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-core-packonly-'));
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));
// 渲染程序的种子与硬件求交开关只由帧源与命令行参数决定，测试环境里带着的不传下去
const { THREERT_SEED: _seed, THREERT_HWRT: _hwrt, ...RENDER_ENV } = process.env;
const CODE = 'contract.pack-only-violation';
const SIZE = [64, 36], SPP = 8, SEED = 7, SHOT_SEED = 11, COUNT = 4;
const SHAPER = Object.freeze({ minEv: -10, maxEv: 6.5, mid: 0.18 });

const read = (...p) => fs.readFileSync(path.join(HERE, ...p), 'utf8');
const hex = (bytes) => createHash('sha256').update(bytes).digest('hex');
const sha = (bytes) => `sha256:${hex(bytes)}`;
const shaFile = (file) => sha(fs.readFileSync(file));
let n = 0;
const fresh = (name) => { const d = path.join(TMP, `${name}${n++}`); fs.mkdirSync(d); return d; };

// ------------------------------------------------------------------------------------------------ 第一段：刚体关键帧场景包

/** 绕 y 轴转 a 弧度（列主序 4×4） */
const rotY = (a) => { const c = Math.cos(a), s = Math.sin(a); return [c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, 0, 0, 0, 1]; };
/** 两个列主序 4×4 矩阵相乘：先做 b 再做 a */
const mul = (a, b) => Array.from({ length: 16 }, (_, i) => {
  const col = Math.floor(i / 4), row = i % 4;
  return [0, 1, 2, 3].reduce((sum, k) => sum + a[k * 4 + row] * b[col * 4 + k], 0);
});
/** 刚体镜头：第 k 帧板绕自己的竖轴转 k·15°、同时沿 x 平移到 −0.3 + 0.2·k m；墙与相机不动。位移和旋转都是刚体运动 */
const boardAt = (k) => mul(translate(-0.3 + 0.2 * k, 0, 0), rotY((Math.PI / 12) * k));
const rigidPack = (count = COUNT) => movingPack({ count, board: boardAt, camera: () => translate(0, 0, 3) });
const col3 = (m, c) => [m[c * 4], m[c * 4 + 1], m[c * 4 + 2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
/** 刚体变换：线性部分是行列式 +1 的正交阵（三个列向量两两正交、都是单位长度、右手系），末列是 (0,0,0,1) */
const isRigid = (m) => {
  const [x, y, z] = [0, 1, 2].map((c) => col3(m, c));
  const near = (v, to) => Math.abs(v - to) < 1e-6;
  return [x, y, z].every((v) => near(dot(v, v), 1)) && near(dot(x, y), 0) && near(dot(x, z), 0) && near(dot(y, z), 0)
    && near(dot(cross(x, y), z), 1) && [m[3], m[7], m[11], m[15]].join() === '0,0,0,1';
};
/** 包里的文件（相对路径，符号链接不跟随、直接拒），按路径的 UTF-8 字节序排 */
function packFiles(dir) {
  const walk = (d, pre = '') => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => {
    if (e.isSymbolicLink()) throw new Error(`场景包里有符号链接 ${pre}${e.name}`);
    return e.isDirectory() ? walk(path.join(d, e.name), `${pre}${e.name}/`) : [`${pre}${e.name}`];
  });
  return walk(dir).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
}
/** 场景包契约 5.7 的包哈希，测试里照条文另算一遍：每个文件 sha256、两个空格、路径、换行，按路径字节序排，再对整段文本算 sha256 */
const packHash = (dir) => `sha256:${hex(packFiles(dir).map((f) => `${hex(fs.readFileSync(path.join(dir, f)))}  ${f}\n`).join(''))}`;
/** 刚体镜头场景包（rigidPack()）冻结的文件摘要与包哈希：改了刚体镜头的定义（板、墙、相机、灯、帧数）或场景包写出器就要重新冻结 */
const FROZEN_FILES = Object.freeze({
  'frames/camera.f32': 'sha256:99d16e74e7f3f926dd45e4228e88f5b7efcd69196fd303d8ad3195cb43d0452a',
  'frames/instances.f32': 'sha256:0a063de84e137e42de1d241f573ee5f093349dedbc69aca5b05cb41279e3458e',
  'frames/lights.f32': 'sha256:6c1008c7a0b54f0157519c84ecf5a33398b2521d11d8f3f332051a68a4d96ab9',
  'geometry.glb': 'sha256:bd4b68d991b1dcf178e6b2f98bf6c4cb9b2177cbde835aad41e89ee8512aa7cd',
  'instances.u32': 'sha256:7acccfef7a7e85ef7264470497c1a438a1f281c784c4df9658b37135ba552cc1',
  'pack.json': 'sha256:fefe6b15e0393ddb71f9da49cb33cfe4df477c1e3064d2ed52a081d699f2ca75',
});
const FROZEN_PACK = 'sha256:316da400edcb55716176dbe0dc38d06fa113e740aa3ab3d535d5545f62e21475';

test('第一段（确定性）：刚体关键帧场景包两次写出逐字节相同，六个文件的摘要与包哈希都冻结；每帧的板与墙是正交旋转加平移', () => {
  const a = fresh('rigid-a'), b = fresh('rigid-b');
  writePack(a, rigidPack());
  writePack(b, rigidPack());
  assert.deepEqual(packFiles(a), Object.keys(FROZEN_FILES));
  assert.deepEqual(Object.fromEntries(packFiles(a).map((f) => [f, shaFile(path.join(a, f))])), FROZEN_FILES);
  assert.equal(packHash(a), FROZEN_PACK);
  assert.equal(packHash(b), FROZEN_PACK, '同样的输入在另一处写出，包哈希相同');
  const { manifest, tables } = rigidPack();
  assert.equal(manifest.format, 'scene-pack/0.1');
  assert.equal(manifest.frames.count, COUNT);
  for (let k = 0; k < COUNT; k++) {
    const [board, wall] = [tables.instances.slice(k * 32, k * 32 + 16), tables.instances.slice(k * 32 + 16, k * 32 + 32)];
    assert.ok(isRigid(board), `第 ${k} 帧的板不是刚体变换`);
    assert.ok(isRigid(wall), `第 ${k} 帧的墙不是刚体变换`);
    assert.deepEqual([board[12], board[13], board[14]], [-0.3 + 0.2 * k, 0, 0], `第 ${k} 帧的板位移`);
    assert.ok(Math.abs(Math.atan2(board[8], board[0]) - (Math.PI / 12) * k) < 1e-6, `第 ${k} 帧的板绕竖轴转角`);
  }
});

// ------------------------------------------------------------------------------------------------ 纯逻辑

test('错误码登记：contract.pack-only-violation 恰一条，contract. 前缀的退出码是 4；Rust 侧的常量与退出码表同码', () => {
  const errors = JSON.parse(read('..', '..', 'kernel', 'contracts', 'errors', 'errors.json'));
  const rows = errors.codes.filter((c) => c.code === CODE);
  assert.equal(rows.length, 1);
  assert.match(rows[0].meaning, /--pack-only/);
  assert.match(rows[0].meaning, /script-runtime/);
  assert.equal(errors.prefixes.find((p) => CODE.startsWith(p.prefix)).exitCode, 4);
  assert.equal(exitCodeFor(CODE), 4);
  const packRs = read('path', 'src', 'pack.rs');
  assert.match(packRs, new RegExp(`pub const PACK_ONLY_VIOLATION: &str = "${CODE}";`));
  assert.match(packRs, /"contract" \| "auth" => 4/);
});

test('帧源起常驻进程一律带 --pack-only；packError 把违规的错误信封解析成带码的 SourceError', () => {
  assert.match(read('source.mjs'), /spawnManaged\(bin, \['serve', '--pack-only', '--presets', PRESETS\]/);
  const e = packError({ code: CODE, at: 'serve', message: 'core-render serve 运行在 --pack-only 纯数据模式，禁止执行脚本/game 请求' });
  assert.ok(e instanceof SourceError);
  assert.equal(e.code, CODE);
  assert.match(e.message, /场景包 serve：.*纯数据模式/);
});

test('特性声明：默认构建是纯数据（default = []），脚本引擎与 base64 都只挂在可选特性 script-runtime 下；oidn 的两行原样；脚本模块挂在特性门后', () => {
  const cargo = read('path', 'Cargo.toml');
  for (const line of [
    'default = []',
    'script-runtime = ["dep:rquickjs", "dep:base64"]',
    'rquickjs = { version = "0.12", optional = true }',
    'base64 = { version = "0.23", optional = true }',
    'oidn = { version = "2.5", optional = true }',
    'oidn = ["dep:oidn"]',
  ]) assert.ok(cargo.split('\n').includes(line), `Cargo.toml 里没有这一行：${line}`);
  assert.match(read('path', 'src', 'lib.rs'), /#\[cfg\(all\(not\(target_arch = "wasm32"\), feature = "script-runtime"\)\)\]\npub mod script;/);
});

test('构建档位：default = [] 之下默认档必须显式 --features script-runtime，packOnly 传 --no-default-features；regress 的 cargo test 带同一特性，不漏脚本运行时单测', () => {
  assert.match(read('chassis', 'build.mjs'), /\.\.\.\(packOnly \? \['--no-default-features'\] : \['--features', 'script-runtime'\]\)/,
    'buildRenderer 的 cargo build 要按 packOnly 选特性：true 传 --no-default-features，false 显式 --features script-runtime（default = [] 时不传就静默丢脚本引擎）');
  assert.match(read('chassis', 'regress.mjs'), /'test', '--locked', '--features', 'script-runtime'/,
    'regress 的 cargo test 必须带 --features script-runtime，否则脚本运行时的单测被静默跳过');
});

// ------------------------------------------------------------------------------------------------ mock 子进程

/** 可控的常驻进程：握手行照纯数据模式答（pack_only 取命令行里有没有 --pack-only），命令行记在程序旁的 argv 文件里；
 *  包目录里有 violate 标记时每个请求都答 contract.pack-only-violation；渲染写一个全 0 的颜色层，adapter 报自己的进程号 */
function fakeServe() {
  const bin = path.join(fresh('worker'), 'core-render');
  fs.writeFileSync(bin, `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const argv = process.argv.slice(2);
fs.writeFileSync(path.join(__dirname, 'argv'), argv.join(' ') + '\\n');
console.log(JSON.stringify({ ready: true, pack_only: argv.includes('--pack-only'), script_runtime: false }));
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, op, pack, passes, width, height } = JSON.parse(line);
  const answer = (v) => console.log(JSON.stringify({ id, ...v }));
  if (fs.existsSync(path.join(pack, 'violate'))) {
    return answer({ ok: false, error: { code: 'contract.pack-only-violation', at: 'serve', message: 'core-render serve 运行在 --pack-only 纯数据模式，禁止执行脚本/game 请求' } });
  }
  if (op === 'pack-info') return answer({ ok: true, info: [{ frames: 1 }] });
  fs.writeFileSync(path.join(passes, 'color.f32'), Buffer.alloc(width * height * 16));
  answer({ ok: true, stats: { adapter: String(process.pid), triangles: 4, timings_ms: {} } });
});
`, { mode: 0o755 });
  return bin;
}

test('帧源对违规应答：抛带 contract.pack-only-violation 的 SourceError，常驻进程不被误判为崩溃，标记撤掉后同一进程接着出帧', { skip: process.platform === 'win32' && '假的 core-render 是 #! 脚本，Windows 上起不了', timeout: 30_000 }, async (t) => {
  const bin = fakeServe(), dir = fresh('violate');
  writePack(dir, platesPack());
  const src = await startSource({ bin });
  t.after(src.stop);
  const input = { film: 'pack-only-mock', output: { size: SIZE, fps: '24/1' }, shot: { id: 's01', in: 0, out: 1, source: 'core', host: 'offscreen', mode: 'build-script', entry: dir, colorRef: 'scene', seed: SEED, tiers: { draft: { samples: SPP, scale: 1 } } } };
  const env = () => ({ lock: null, tier: 'draft', workspace: fresh('ws'), filmDir: TMP });
  const pid = async () => Number((await (await src.open(input, env())).render(0, {}, ['color'])).meta.source.gpu);
  const first = await pid();
  assert.match(fs.readFileSync(path.join(path.dirname(bin), 'argv'), 'utf8'), /^serve --pack-only --presets /, '帧源起的常驻进程带 --pack-only');
  fs.writeFileSync(path.join(dir, 'violate'), '');
  const e = await src.open(input, env()).then(() => null, (x) => x);
  assert.ok(e instanceof SourceError, `不是 SourceError：${e}`);
  assert.equal(e.code, CODE);
  assert.match(e.message, /场景包 serve：.*禁止执行脚本/);
  assert.equal(processIsAlive(first), true, '违规之后常驻进程还在');
  fs.unlinkSync(path.join(dir, 'violate'));
  assert.equal(await pid(), first, '后面的作业仍由同一个常驻进程回答');
  await src.stop();
  assert.equal(processIsAlive(first), false);
});

// ------------------------------------------------------------------------------------------------ 实机

/** 纯数据构建的渲染程序：环境变量指的那份 → E2E 下现编 → out/chassis/bin 里编好的那份；再没有就跳过 */
function packOnlyRenderer(t) {
  const given = process.env.BEIMING_CORE_PACK_ONLY_BIN;
  if (given) {
    assert.ok(fs.existsSync(given), `BEIMING_CORE_PACK_ONLY_BIN 指向的程序不存在：${given}`);
    return given;
  }
  if (E2E) return buildRenderer({ packOnly: true }).bin;
  const bin = path.join(OUT, 'bin', `core-render-packonly-${sourceKey([])}${EXE}`);
  if (fs.existsSync(bin)) return bin;
  t.skip('没有编好的纯数据构建（设 BEIMING_CORE_PACK_ONLY_BIN，或 BEIMING_CHASSIS_E2E=1 现编）');
  return null;
}

/** 显卡在不在：core-render info 取到适配器就是有。E2E 下没有算失败，否则跳过 */
function withGpu(t, bin) {
  const r = spawnSync(bin, ['info'], { encoding: 'utf8', env: RENDER_ENV, timeout: 120_000 });
  if (r.status === 0) return JSON.parse(r.stdout.trim().split('\n').at(-1));
  if (E2E) assert.fail(`E2E 要有显卡，core-render info 没取到适配器：${r.stderr || r.error}`);
  t.skip(`没有显卡，渲染的部分不跑：${String(r.stderr || r.error?.message || '').trim().split('\n').at(-1)}`);
  return null;
}

let ffmpeg = null;
function hasFfmpeg() {
  if (ffmpeg === null) {
    try {
      const b = tools();
      ffmpeg = [b.ffmpeg, b.ffprobe].every((exe) => spawnSync(exe, ['-version'], { stdio: 'ignore', windowsHide: true, timeout: 15_000 }).status === 0);
    } catch (e) { if (e?.code !== 'env.ffmpeg-missing') throw e; ffmpeg = false; }
  }
  return ffmpeg;
}

/** 直接和 core-render serve 说 JSON lines：起进程、读握手行；ask 写一行、等一行应答；stop 关 stdin 让它自己退，不退再杀 */
async function talk(bin, args = []) {
  const child = spawn(bin, ['serve', ...args, '--presets', PRESETS], { stdio: ['pipe', 'pipe', 'pipe'], env: RENDER_ENV, windowsHide: true });
  child.stdin.on('error', () => {});
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (s) => { stderr = (stderr + s).slice(-4096); });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  const closed = new Promise((resolve) => child.once('close', (code, signal) => resolve({ code, signal, stderr })));
  const next = async () => {
    const { value, done } = await lines.next();
    if (done) throw new Error(`core-render serve 在应答之前就退出了：${JSON.stringify(await closed)}`);
    return JSON.parse(value);
  };
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return closed;
    child.stdin.end();
    const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
    try { return await closed; } finally { clearTimeout(timer); }
  };
  return { pid: child.pid, hello: await next(), ask: async (body) => { child.stdin.write(`${JSON.stringify(body)}\n`); return next(); }, stop };
}

/** 跑一个吃 --presets 的子命令；env 另加的环境变量（命令行 render-pack 的种子只认 THREERT_SEED） */
const run = (bin, args, { env } = {}) => spawnSync(bin, [...args, '--presets', PRESETS], { encoding: 'utf8', env: { ...RENDER_ENV, ...env }, timeout: 300_000, windowsHide: true });
const lastJson = (text) => JSON.parse(text.trim().split('\n').at(-1));

test('命令行：纯数据构建上要脚本运行时的 render、setup 以退出码 4 拒且不出图；pack-info、fncheck-host 照常；显卡在场时 as-size、montage 照常', { timeout: 600_000 }, (t) => {
  const bin = packOnlyRenderer(t);
  if (!bin) return;
  const dir = fresh('cli'), script = path.join(TMP, 'dummy.js'), out = path.join(TMP, 'cli-out.png');
  writePack(dir, rigidPack());
  fs.writeFileSync(script, '// 纯数据构建不会读它\n');
  for (const args of [['render', script, '-o', out], ['render', '--pack-only', script, '-o', out], ['setup', script]]) {
    const r = run(bin, args);
    assert.equal(r.status, exitCodeFor(CODE), `${args.join(' ')} 的退出码`);
    assert.equal(lastJson(r.stderr).error.code, CODE, `${args.join(' ')} 的错误码`);
    assert.match(lastJson(r.stderr).error.message, /纯数据/);
    assert.equal(fs.existsSync(out), false, '被拒的 render 不出图');
  }
  const info = run(bin, ['pack-info', dir, '--frames', '0,1']);
  assert.equal(info.status, 0, info.stderr);
  const rows = info.stdout.trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(rows.map((r) => r.frame), [0, 1]);
  assert.ok(rows.every((r) => r.triangles > 0));
  // 宿主一侧的函数级对拍不吃脚本运行时：filter_func_box(0, 1) = 1
  const box = spawnSync(bin, ['fncheck-host', 'filter_func_box'], { input: Buffer.from(new Float32Array([0, 1]).buffer), timeout: 60_000 });
  assert.equal(box.status, 0, String(box.stderr));
  assert.equal(new Float32Array(box.stdout.buffer, box.stdout.byteOffset, box.stdout.byteLength / 4)[0], 1);
  const gpu = withGpu(t, bin);
  if (!gpu) return;
  if (gpu.hwrt) {
    const sized = run(bin, ['as-size', '--blas', '2,4', '--instances', '1']);
    assert.equal(sized.status, 0, sized.stderr);
    assert.deepEqual(JSON.parse(sized.stdout.trim().split('\n').at(-1)).blasTriangles, [2, 4]);
  }
  const pngs = [0, 1].map((frame) => {
    const passes = fresh(`cli-passes-${frame}`);
    const r = run(bin, ['render-pack', dir, '--frame', String(frame), '--width', String(SIZE[0]), '--height', String(SIZE[1]), '--spp', String(SPP), '--no-denoise', '--passes', passes, '-o', path.join(passes, 'preview.png')], { env: { THREERT_SEED: String(SEED) } });
    assert.equal(r.status, 0, r.stderr);
    return path.join(passes, 'preview.png');
  });
  const strip = path.join(TMP, 'strip.jpg');
  // montage 不吃 --presets：它把后面不带 -- 的参数都当输入图
  const montage = spawnSync(bin, ['montage', strip, '--width', '32', ...pngs], { encoding: 'utf8', env: RENDER_ENV, timeout: 120_000, windowsHide: true });
  assert.equal(montage.status, 0, montage.stderr);
  assert.ok(fs.statSync(strip).size > 0);
  assert.equal(packHash(dir), FROZEN_PACK, '命令行渲染只读场景包');
});

test('常驻进程：纯数据构建不带 --pack-only 起也是纯数据模式（握手 pack_only、script_runtime）；脚本请求答 contract.pack-only-violation、进程不死，同一进程接着答刚体场景包的 pack-info 与 render-pack', { timeout: 600_000 }, async (t) => {
  const bin = packOnlyRenderer(t);
  if (!bin) return;
  const dir = fresh('serve');
  writePack(dir, rigidPack());
  const serve = await talk(bin);
  t.after(serve.stop);
  assert.equal(serve.hello.ready, true);
  assert.equal(serve.hello.pack_only, true, '纯数据构建的 serve 恒为纯数据模式');
  assert.equal(serve.hello.script_runtime, false, '纯数据构建没有脚本运行时');
  const bad = await serve.ask({ id: 1, game: 'inline.js', out: 'x.png' });
  assert.deepEqual([bad.id, bad.ok, bad.error.code, bad.error.at], [1, false, CODE, 'serve']);
  assert.match(bad.error.message, /纯数据模式/);
  const unknown = await serve.ask({ id: 2, op: 'denoise-everything' });
  assert.deepEqual([unknown.id, unknown.ok, unknown.error.code], [2, false, CODE]);
  assert.equal(processIsAlive(serve.pid), true, '违规之后进程还在');
  const info = await serve.ask({ id: 3, op: 'pack-info', pack: dir, frames: [0, COUNT - 1] });
  assert.deepEqual([info.id, info.ok], [3, true], JSON.stringify(info));
  assert.deepEqual(info.info.map((r) => r.frame), [0, COUNT - 1]);
  assert.ok(info.info.every((r) => r.triangles > 0));
  if (!withGpu(t, bin)) return;
  const passes = fresh('serve-passes');
  const frame = await serve.ask({ id: 4, op: 'render-pack', pack: dir, frame: 1, seed: SEED, width: SIZE[0], height: SIZE[1], spp: SPP, denoise: false, out: path.join(passes, 'preview.png'), passes });
  assert.deepEqual([frame.id, frame.ok], [4, true], JSON.stringify(frame));
  assert.ok(frame.stats.triangles > 0);
  assert.equal(fs.statSync(path.join(passes, 'color.f32')).size, SIZE[0] * SIZE[1] * 16, '颜色层是 RGBA 四个 f32');
  assert.equal(packHash(dir), FROZEN_PACK, '常驻渲染只读场景包');
  const gone = await serve.stop();
  assert.equal(gone.code, 0, `serve 关 stdin 后自己退出：${JSON.stringify(gone)}`);
});

/** 恒等 3D LUT：成片按它过显示变换，测的是颜色管线接得上，不是调色 */
function identityCube(size = 5) {
  const lines = ['TITLE "identity-test"', `LUT_3D_SIZE ${size}`, 'DOMAIN_MIN 0 0 0', 'DOMAIN_MAX 1 1 1'];
  for (let b = 0; b < size; b++) for (let g = 0; g < size; g++) for (let r = 0; r < size; r++) {
    lines.push(`${(r / (size - 1)).toFixed(6)} ${(g / (size - 1)).toFixed(6)} ${(b / (size - 1)).toFixed(6)}`);
  }
  return `${lines.join('\n')}\n`;
}

test('刚体两段式全链路：冻结摘要的刚体场景包 → 纯数据构建经帧源出线性颜色帧 → 独立 comp-worker 压出成片并过交付包核对', { timeout: 900_000 }, async (t) => {
  const bin = packOnlyRenderer(t);
  if (!bin) return;
  if (!withGpu(t, bin)) return;
  if (!hasFfmpeg()) return t.skip('环境缺少 ffmpeg / ffprobe，出片的部分不跑');
  const dir = fresh('e2e');
  writePack(dir, rigidPack());
  assert.equal(packHash(dir), FROZEN_PACK);

  // 第二段上半：纯数据构建经帧源出帧，每帧的 RGBA 颜色层拆成四个平面写成线性 EXR（通道名照出片链的写法）
  const src = await startSource({ bin });
  t.after(src.stop);
  const env = { lock: null, tier: 'draft', workspace: fresh('ws'), filmDir: TMP };
  const entry = path.relative(TMP, dir).split(path.sep).join('/');
  const input = { film: 'pack-only-rigid', output: { size: SIZE, fps: '24/1' }, shot: { id: 's01', in: 0, out: COUNT, source: 'core', host: 'offscreen', mode: 'build-script', entry, colorRef: 'scene', seed: SEED, tiers: { draft: { samples: SPP, scale: 1 } } } };
  const session = await src.open(input, env);
  const exrDir = fresh('exr'), hashes = [], exrs = [];
  for (let f = 0; f < COUNT; f++) {
    const r = await session.render(f, {}, ['color']);
    assert.equal(r.meta.source.renderer, 'core');
    assert.equal(r.meta.frame, f);
    assert.deepEqual(r.layers.color.shape, [SIZE[1], SIZE[0], 4]);
    hashes.push(r.layers.color.hash);
    const bytes = fs.readFileSync(path.join(env.workspace, r.layers.color.file));
    const rgba = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4), count = SIZE[0] * SIZE[1];
    assert.ok(rgba.every(Number.isFinite), `第 ${f} 帧颜色层有非有限数`);
    assert.ok(rgba.some((v) => v !== rgba[0]), `第 ${f} 帧颜色层全是同一个值`);
    const plane = (at) => Float32Array.from({ length: count }, (_, i) => rgba[i * 4 + at]);
    const file = path.join(exrDir, `l${String(f).padStart(4, '0')}.exr`);
    fs.writeFileSync(file, writeExr({ width: SIZE[0], height: SIZE[1], compression: 2, channels: { R: plane(0), G: plane(1), B: plane(2), A: plane(3) } }));
    exrs.push(file);
  }
  assert.equal(new Set(hashes).size, COUNT, '板每帧都在动，各帧颜色层互不相同');
  assert.equal((await session.render(0, {}, ['color'])).layers.color.hash, hashes[0], '冻结的场景包渲两遍逐字节相同');
  await session.close();
  assert.equal(packHash(dir), FROZEN_PACK, '渲染只读场景包，包里的文件没变');
  // 命令行冷启的一帧与常驻进程出的逐字节相同
  const cold = fresh('cold');
  const cliFrame = run(bin, ['render-pack', dir, '--frame', '1', '--width', String(SIZE[0]), '--height', String(SIZE[1]), '--spp', String(SPP), '--no-denoise', '--passes', cold, '-o', path.join(cold, 'preview.png')], { env: { THREERT_SEED: String(SEED) } });
  assert.equal(cliFrame.status, 0, cliFrame.stderr);
  assert.equal(shaFile(path.join(cold, 'color.f32')), hashes[1], '冷启与常驻出的是同一帧');

  // 第二段下半：独立的合成编码工作进程压出成片
  const lutPath = path.join(TMP, 'identity.cube');
  fs.writeFileSync(lutPath, identityCube());
  const film = {
    format: 'film/3.0',
    id: 'pack-only-rigid',
    seed: SEED,
    output: { size: SIZE, fps: '24/1', frames: COUNT },
    shots: [{ id: 's01', in: 0, out: COUNT, seed: SHOT_SEED, source: 'core', host: 'offscreen', mode: 'build-script', entry, colorRef: 'scene' }],
    style: { view: { scene: 'agx-mhc', display: 'srgb' } },
    predicates: { base: ['floor@1'] },
    delivery: { master: 'h264-crf14-bt709', web: true, contact: true },
  };
  const lock = {
    format: 'lock/1.0',
    issuer: 'local',
    film: film.id,
    contracts: '0.1.0',
    seeds: { film: SEED, s01: SHOT_SEED },
    shots: { s01: { shutterSamples: 1 } },
    sources: { core: { version: sourceKey(), host: 'offscreen', scenePacks: { s01: FROZEN_PACK } } },
    cards: JSON.parse(read('..', '..', 'kernel', 'contracts', 'lock', 'examples', 'minimal-local.json')).cards,
    assets: {},
    templates: { floor: '1.0.0' },
    view: { 'agx-mhc': shaFile(lutPath) },
  };
  const lockPath = path.join(TMP, 'pack-only-rigid.lock');
  fs.writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
  const ref = (p, mime) => ({ uri: pathToFileURL(p).href, bytes: fs.statSync(p).size, mime, localityGroup: 'studio-a', localPath: p });
  const outDir = path.join(TMP, 'deliver');
  const job = {
    format: 'comp-job/0.1',
    jobId: 'pack-only-rigid',
    deliveryTier: 'master',
    encoder: { family: 'ffmpeg-cpu' },
    locality: { group: 'studio-a', hardAffinity: true, maxWanBytes: DEFAULT_MAX_WAN_BYTES },
    inputs: {
      film,
      events: eventsTable(film),
      lock: ref(lockPath, 'application/json'),
      frames: { s01: { kind: 'exr', transfer: 'linear', start: 0, pattern: path.join(exrDir, 'l%04d.exr'), artifacts: exrs.map((f) => ref(f, 'image/x-exr')) } },
      view: { lut: ref(lutPath, 'text/plain'), shaper: SHAPER },
    },
    output: { outDir },
    timeoutMs: 300_000,
  };
  const result = await runCompWorkerJob(job, { localityGroup: 'studio-a' });
  assert.notEqual(result.workerPid, process.pid, '出片的是独立的工作进程');
  assert.equal(Object.keys(verifyDeliveryBundle(outDir).files).length, 6, '交付包六件套');
  const spec = await deliverSpec(path.join(outDir, 'master.mp4'));
  assert.deepEqual([spec.value.width, spec.value.height, spec.value.frames, spec.value.fps], [SIZE[0], SIZE[1], COUNT, 24]);
  // 成片里看得到刚体在动：前两帧解码出来互不相同
  const decoded = spawnSync(tools().ffmpeg, ['-hide_banner', '-nostdin', '-v', 'error', '-i', path.join(outDir, 'master.mp4'), '-frames:v', '2', '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { maxBuffer: 1 << 26, windowsHide: true });
  assert.equal(decoded.status, 0, String(decoded.stderr));
  const half = decoded.stdout.length / 2;
  assert.equal(half, SIZE[0] * SIZE[1]);
  assert.ok(new Set(decoded.stdout.subarray(0, half)).size > 8, '成片第一帧是空白的');
  assert.notDeepEqual(decoded.stdout.subarray(0, half), decoded.stdout.subarray(half), '成片前两帧相同：板没动');
  assert.equal(packHash(dir), FROZEN_PACK, '出片之后场景包还是那份');
});
