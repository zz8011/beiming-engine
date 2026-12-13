import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { FFMPEG } from '../../engine/render/lib/ffmpeg.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const cli = ['engine/offscreen/cli.mjs', 'pool-ipc'];
const noFfmpeg = spawnSync(FFMPEG(), ['-version'], { stdio: 'ignore' }).error?.code === 'ENOENT';
const host = ['--input-type=module', '--eval', `
  import { pathToFileURL } from 'node:url';
  import { runPoolIpc } from './engine/offscreen/pool-ipc.mjs';
  await runPoolIpc(process.argv.slice(1), {
    loadGpuFn: async () => ({}),
    requestDeviceFn: async () => {
      console.log('device created');
      return { destroy() { console.log('device destroyed'); } };
    },
    createHostFn: async ({ width, height, query }) => ({
      async load(file, { cacheBust }) {
        process.stdout.write('work loaded ' + query + '\\n');
        const url = pathToFileURL(file);
        url.searchParams.set('v', cacheBust);
        const mod = await import(url);
        return mod.build?.() ?? {};
      },
      async renderFrameYuv(work, frame) {
        const shot = new URLSearchParams(query).get('shotId');
        if (shot === 'broken' && frame === 4) throw new Error('readback failure');
        if (shot === 'abort') throw new DOMException('stopped', 'AbortError');
        return Buffer.alloc(shot === 'short' ? 1 : width * height * 3 / 2, work.render?.() ?? 16 + frame);
      },
      async dispose() { await new Promise(resolve => setImmediate(resolve)); console.log('work disposed'); },
    }),
  });
`, '--'];

function fixture(context) {
  const dir = mkdtempSync(join(tmpdir(), 'beiming-pool-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const filmDir = join(dir, 'films', 'sample');
  const outRoot = join(dir, 'output');
  mkdirSync(filmDir, { recursive: true });
  mkdirSync(outRoot);
  writeFileSync(join(filmDir, 'offscreen.mjs'), 'export const sample = true;\n');
  const flags = ['--film-root', join(dir, 'films'), '--out-root', outRoot, '--encoder', 'x264'];
  const plan = {
    id: 'shot', op: 'render_shard', filmDir, shotId: 'S1', startFrame: 1, endFrame: 5,
    width: 160, height: 96, fps: 30, outputMode: 'mp4_chunk', outPath: join(outRoot, 'chunk.mp4'),
    encode: { codec: 'h264', pixFmt: 'yuv420p', bf: 0, gop: 120, timescale: 90000 },
  };
  return { dir, flags, plan, outRoot };
}

function run(args, requests, env = {}, eol = '\n') {
  const input = requests.map(req => typeof req === 'string' ? req : JSON.stringify(req)).join('\n') + eol;
  const result = spawnSync(process.execPath, args, {
    cwd: root, input, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 30000,
  });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.ok(result.stdout.endsWith('\n'));
  const lines = result.stdout.slice(0, -1).split('\n');
  assert.equal(lines.length, requests.length, result.stdout.slice(0, 1000));
  return { replies: lines.map(line => JSON.parse(line)), stderr: result.stderr };
}

function checkSuccess(response, plan) {
  const file = readFileSync(plan.outPath);
  assert.ok(file.length > 0);
  assert.deepEqual(response, {
    id: plan.id, ok: true, mode: plan.outputMode, outPath: plan.outPath,
    sha256: createHash('sha256').update(file).digest('hex'), bytes: file.length,
    frames: plan.endFrame - plan.startFrame, fps: plan.fps, width: plan.width, height: plan.height, pixFmt: 'yuv420p',
    ...(plan.outputMode === 'mp4_chunk'
      ? { codec: 'h264', encoder: 'libx264', container: 'mp4', timescale: plan.encode.timescale } : {}),
    elapsedMs: response.elapsedMs,
  });
  assert.ok(Number.isInteger(response.elapsedMs) && response.elapsedMs >= 0);
}

test('JSON-lines 连续请求复用设备、作品和探测，MP4 与 I420 的 sha256 均按实际落盘字节返回', context => {
  const { flags, plan, outRoot } = fixture(context);
  const raw = { ...plan, id: 'raw', outputMode: 'yuv420p_file', outPath: join(outRoot, 'raw.i420'), encode: undefined };
  const frame = { ...plan, id: 'frame', op: 'render_frame', startFrame: 4, outPath: join(outRoot, 'one.mp4') };
  const requests = [{ id: 'start', op: 'ping' }, raw, plan, frame, { id: 'end', op: 'ping' }, { id: 'stop', op: 'shutdown' }];
  const { replies: [start, yuv, mp4, single, end, stop], stderr } = run([...host, ...flags], requests);
  assert.equal(start.id, 'start');
  assert.equal(start.op, 'ping');
  assert.equal(start.ok, true);
  assert.equal(start.runtime.deviceReady, false);
  assert.deepEqual(Object.keys(start.encoders).sort(), ['h264_amf', 'h264_nvenc', 'h264_vaapi', 'h264_videotoolbox', 'libx264']);
  assert.equal(start.encoders.libx264, !noFfmpeg);
  assert.deepEqual(end.encoders, start.encoders);
  checkSuccess(yuv, raw);
  const frames = [1, 2, 3, 4].map(frame => Buffer.alloc(160 * 96 * 3 / 2, 16 + frame));
  assert.deepEqual(readFileSync(raw.outPath), Buffer.concat(frames));
  if (noFfmpeg) {
    for (const reply of [mp4, single]) assert.equal(reply.code, 'worker.chunk-encode-failed');
    assert.deepEqual(readdirSync(outRoot), ['raw.i420']);
  } else {
    checkSuccess(mp4, plan);
    checkSuccess(single, frame);
    assert.deepEqual(readdirSync(outRoot).sort(), ['chunk.mp4', 'one.mp4', 'raw.i420']);
  }
  assert.equal(end.runtime.cacheMisses, 1);
  assert.equal(end.runtime.cacheHits, 2);
  assert.equal(end.runtime.deviceResets, 0);
  assert.equal(end.runtime.cachedWorks, 1);
  assert.deepEqual(stop, { id: 'stop', ok: true, stopping: true });
  assert.deepEqual(stderr.trim().split(/\r?\n/).filter(line => /^(device|work) /.test(line)),
    ['device created', 'work loaded shotId=S1', 'work disposed', 'device destroyed']);
  context.diagnostic(`IPC ${requests.length}/6，I420 ${frames.length}/4 帧，MP4 ${noFfmpeg ? '缺依赖拒单' : '实编'} 2/2`);
});

test('pool-ipc CLI 逐行拒绝非法 JSON、超限行、未知 op、bf=2、非法区间、穿越及链接，下一行继续服务', context => {
  const { flags, plan, dir, outRoot } = fixture(context);
  const link = join(outRoot, 'link');
  symlinkSync(dir, link, 'junction');
  const filmLink = join(dir, 'films', 'link');
  symlinkSync(plan.filmDir, filmLink, 'junction');
  const invalid = [
    { op: 'unknown' }, { op: 'render_frame' }, { shotId: '' }, { outputMode: 'png' }, { startFrame: -1 },
    { startFrame: 5 }, { startFrame: 6 }, { startFrame: 0.4 }, { endFrame: '5' }, { endFrame: Number.MAX_SAFE_INTEGER },
    { width: 159 }, { height: 95 }, { width: 0 }, { height: -2 }, { fps: 0 }, { fps: '30' },
    { encode: null }, ...[{ bf: 2 }, { bf: '0' }, { codec: 'vp9' }, { pixFmt: 'nv12' }, { timescale: 0 },
      { timescale: 1001 }, { gop: 0 }].map(fields => ({ encode: { ...plan.encode, ...fields } })),
    { filmDir: '' }, { filmDir: 'relative' }, { filmDir: `${plan.filmDir}\0` }, { filmDir: dir },
    { filmDir: `${plan.filmDir}/../sample` }, { filmDir: filmLink }, { outPath: '' }, { outPath: 'relative' },
    { outPath: `${outRoot}/../output/ok.mp4` }, { outPath: `${outRoot}/..\\escape.mp4` },
    { outPath: join(dir, 'output-sibling', 'escape.mp4') }, { outPath: `${outRoot}/x\0.mp4` },
    { outPath: join(link, 'escape.mp4') }, { outPath: outRoot }, { outPath: `${plan.outPath}/` },
  ].map((fields, index) => ({ ...plan, ...fields, id: `bad-${index}` }));
  const valid = { id: 'alive', op: 'ping' };
  const limit = 4 * 1024 * 1024;
  const requests = ['{', `"${'界'.repeat(Math.ceil(limit / 3))}"`, ...invalid, JSON.stringify(valid).padEnd(limit)];
  const { replies } = run([...cli, ...flags], requests);
  assert.equal(replies.pop().op, 'ping');
  assert.equal(replies.length, invalid.length + 2);
  for (const [index, reply] of replies.entries()) {
    assert.equal(reply.id, requests[index].id ?? null);
    assert.equal(reply.ok, false);
    assert.equal(reply.code, 'contract.invalid-plan', JSON.stringify(reply));
    assert.ok(reply.message);
  }
  assert.match(replies[1].message, /4 MiB/);
  assert.deepEqual(readdirSync(outRoot), ['link']);
  context.diagnostic(`非法请求拒单 ${replies.length}/${requests.length - 1}，4 MiB 边界 1/1`);
});

test('CLI 仅允许启动时指定的作品根目录，缺少离屏入口时返回 unsupported-backend', context => {
  const { flags, plan, dir, outRoot } = fixture(context);
  const filmDir = join(dir, 'films', 'page-only');
  mkdirSync(filmDir);
  const outside = run(cli, [{ ...plan, filmRoot: dir }]).replies[0];
  assert.equal(outside.code, 'contract.invalid-plan');
  const missing = run([...cli, ...flags], [{ ...plan, filmDir }]).replies[0];
  assert.equal(missing.code, 'contract.unsupported-backend');
  assert.deepEqual(readdirSync(outRoot), []);
});

test('省略 --out-root 只写入私有临时根，根外已有媒体文件保持原样', context => {
  const { dir, flags, plan } = fixture(context);
  const previous = Buffer.from('previous');
  writeFileSync(plan.outPath, previous);
  const outside = { ...plan, outputMode: 'yuv420p_file' };
  const safeRoot = join(dir, 'beiming-offscreen-out');
  const inside = { ...outside, outPath: join(safeRoot, 'ok.i420') };
  const { replies } = run([...host, ...flags.slice(0, 2)], [outside, inside], { TMPDIR: dir, TMP: dir, TEMP: dir });
  assert.equal(replies[0].code, 'contract.invalid-plan');
  assert.deepEqual(readFileSync(outside.outPath), previous);
  checkSuccess(replies[1], inside);
  if (process.getuid) assert.equal(statSync(safeRoot).mode & 0o777, 0o700);
});

test('重叠根拒绝作品目录、大小写别名及入口和其他源码的硬链接', context => {
  const { dir, plan, outRoot } = fixture(context);
  const file = join(plan.filmDir, 'offscreen.mjs');
  const source = join(plan.filmDir, 'story.js');
  const other = join(dir, 'films', 'other');
  mkdirSync(other);
  writeFileSync(join(other, 'offscreen.mjs'), 'export const other = true;');
  writeFileSync(source, 'export const story = true;');
  const alias = join(outRoot, 'alias.yuv');
  const linkedSource = join(outRoot, 'story.raw');
  linkSync(file, alias);
  linkSync(source, linkedSource);
  const paths = [file, join(plan.filmDir, 'OFFSCREEN.MJS'), join(dir, 'films', 'SAMPLE', 'offscreen.mjs'),
    source, join(plan.filmDir, 'new.yuv'), join(other, 'offscreen.mjs'), alias, linkedSource];
  const originals = [file, source, join(other, 'offscreen.mjs'), alias, linkedSource].map(name => [name, readFileSync(name)]);
  const requests = paths.map(outPath => ({ ...plan, outPath, outputMode: 'yuv420p_file' }));
  const { replies } = run([...host, '--film-root', dir, '--out-root', dir], requests);
  for (const [index, reply] of replies.entries()) assert.equal(reply.code, 'contract.invalid-plan', paths[index]);
  for (const [name, bytes] of originals) assert.deepEqual(readFileSync(name), bytes);
  assert.deepEqual(readdirSync(plan.filmDir).sort(), ['offscreen.mjs', 'story.js']);
});

test('可信根的祖先允许软链，原始根和真实根均可用，根下软链仍拒单', context => {
  const { dir, plan, outRoot } = fixture(context);
  const alias = join(dir, 'alias');
  symlinkSync(dir, alias, 'junction');
  const films = join(alias, 'films');
  const output = join(alias, 'output');
  symlinkSync(plan.filmDir, join(films, 'link'), 'junction');
  symlinkSync(dir, join(output, 'link'), 'junction');
  const raw = { ...plan, outputMode: 'yuv420p_file', filmDir: join(films, 'sample'), outPath: join(output, 'raw.yuv') };
  const real = { ...raw, filmDir: realpathSync(plan.filmDir), outPath: join(realpathSync(outRoot), 'real.yuv') };
  const requests = [raw, real, { ...raw, filmDir: join(films, 'link') }, { ...real, outPath: join(output, 'link', 'bad.yuv') }];
  const { replies } = run([...host, '--film-root', films, '--out-root', output], requests);
  checkSuccess(replies[0], raw);
  checkSuccess(replies[1], real);
  for (const reply of replies.slice(2)) assert.equal(reply.code, 'contract.invalid-plan');
  assert.deepEqual(readdirSync(outRoot).sort(), ['link', 'raw.yuv', 'real.yuv']);
});

test('帧率在模块加载、build 和缓存命中时一致，30→24→30 同作品及跨作品逐字节匹配冷启动', context => {
  const { dir, flags, plan, outRoot } = fixture(context);
  const other = join(dir, 'films', 'other');
  mkdirSync(other);
  for (const filmDir of [plan.filmDir, other]) {
    writeFileSync(join(filmDir, 'offscreen.mjs'), `
      import { filmFps } from ${JSON.stringify(new URL('../../engine/core/clock.js', import.meta.url).href)};
      const loaded = filmFps();
      export function build() {
        const built = filmFps();
        return { render: () => Buffer.from([loaded, built, filmFps()]) };
      }
    `);
  }
  const frame = (id, fps, filmDir = plan.filmDir) => ({
    ...plan, id, fps, filmDir, width: 4, height: 2, op: 'render_frame', endFrame: 2, outputMode: 'yuv420p_file', outPath: join(outRoot, `${id}.yuv`),
  });
  const cold = new Map();
  for (const fps of [24, 30]) {
    const request = frame(`cold-${fps}`, fps);
    const [reply] = run([...host, ...flags], [request]).replies;
    checkSuccess(reply, request);
    const bytes = readFileSync(request.outPath);
    assert.deepEqual(bytes, Buffer.alloc(bytes.length, fps));
    cold.set(fps, { bytes, sha256: reply.sha256 });
  }
  const sequence = [frame('first', 30), frame('same', 24), frame('cached', 30), frame('new', 24, other), frame('again', 30)];
  const { replies, stderr } = run([...host, ...flags], sequence);
  for (const [index, request] of sequence.entries()) {
    checkSuccess(replies[index], request);
    const expected = cold.get(request.fps);
    assert.equal(replies[index].sha256, expected.sha256);
    assert.deepEqual(readFileSync(request.outPath), expected.bytes);
  }
  assert.equal(stderr.match(/work loaded/g)?.length, 3);
});

test('读回、编码和 ffprobe 失败保留旧文件，拒绝残缺 I420，EOF 等待最后一条请求并释放设备', context => {
  const { flags, plan, dir, outRoot } = fixture(context);
  writeFileSync(plan.outPath, 'previous');
  const failed = [
    [{ ...plan, shotId: 'broken', outputMode: 'yuv420p_file' }, 'worker.render-failed'],
    [{ ...plan, shotId: 'short', outputMode: 'yuv420p_file' }, 'worker.render-failed'],
    [{ ...plan, shotId: 'abort', outputMode: 'yuv420p_file' }, 'worker.aborted'],
    [plan, 'worker.chunk-encode-failed'],
  ];
  const missing = join(dir, 'no-such-tool');
  const { replies, stderr } = run([...host, ...flags], failed.map(([request]) => request), { FFMPEG: missing }, '');
  for (const [index, reply] of replies.entries()) {
    assert.equal(reply.code, failed[index][1], JSON.stringify(reply));
    assert.equal(reply.ok, false);
  }
  assert.match(stderr, /device destroyed/);
  const rejected = run([...host, ...flags], [plan], { FFPROBE: missing }).replies[0];
  assert.equal(rejected.code, 'worker.chunk-encode-failed');
  assert.equal(readFileSync(plan.outPath, 'utf8'), 'previous');
  assert.deepEqual(readdirSync(outRoot), ['chunk.mp4']);
  context.diagnostic(`中途失败与清理 ${replies.length + 1}/5`);
});

test('关闭文件抛错仍删除半成品并保留原始渲染错误', context => {
  const { flags, plan, outRoot } = fixture(context);
  const inject = `
    import fs from 'node:fs';
    const open = fs.promises.open;
    fs.promises.open = async (...args) => {
      const handle = await open(...args);
      if (String(args[0]).endsWith('.partial')) {
        const close = handle.close.bind(handle);
        handle.close = async () => { await close(); throw new Error('injected close failure'); };
      }
      return handle;
    };
  `;
  const args = [`--import=data:text/javascript,${encodeURIComponent(inject)}`, ...host, ...flags];
  const { replies, stderr } = run(args, [{ ...plan, shotId: 'broken', outputMode: 'yuv420p_file' }]);
  assert.match(stderr, /injected close failure/);
  assert.equal(replies[0].message, 'readback failure');
  assert.deepEqual(readdirSync(outRoot), []);
});

test('仓库外可信作品根的本地相对子模块同样透传热重载 ?v，换帧率不滞留旧模块缓存', context => {
  // 外部作品根在仓库之外（ROOT 前缀与 films/ 都不覆盖），钩子必须把入口上的 ?v 透传给其本地相对导入；
  // 嵌在受控根下的共享段（node_modules 等）不透传，保持与守护进程同一份模块级状态。
  const dir = mkdtempSync(join(tmpdir(), 'beiming-pool-external-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const films = join(dir, 'films');
  const outRoot = join(dir, 'output');
  mkdirSync(films);
  mkdirSync(outRoot);
  const filmDir = join(films, 'sample');
  mkdirSync(filmDir);
  const clockUrl = JSON.stringify(new URL('../../engine/core/clock.js', import.meta.url).href);
  writeFileSync(join(filmDir, 'timing.mjs'), `
    import { filmFps } from ${clockUrl};
    export const capturedFps = filmFps();
  `);
  writeFileSync(join(filmDir, 'offscreen.mjs'), `
    import { capturedFps } from './timing.mjs';
    export function build() {
      return { render: () => Buffer.from([capturedFps]) };
    }
  `);
  const plan = (id, fps) => ({
    id, op: 'render_frame', filmDir, shotId: 'ext', startFrame: 1, endFrame: 2, fps,
    width: 4, height: 2, outputMode: 'yuv420p_file', outPath: join(outRoot, `${id}.yuv`),
  });
  const { replies, stderr } = run([...host, '--film-root', films, '--out-root', outRoot, '--encoder', 'x264'],
    [plan('ext-30', 30), plan('ext-24', 24)]);
  assert.equal(replies[0].ok, true, replies[0].message);
  assert.equal(replies[1].ok, true, replies[1].message);
  assert.deepEqual(readFileSync(replies[0].outPath), Buffer.alloc(12, 30),
    `外部 fps=30 的捕获值不是 30：${stderr}`);
  assert.deepEqual(readFileSync(replies[1].outPath), Buffer.alloc(12, 24),
    `外部 fps=24 的捕获值不是 24：相对子模块滞留了旧模块缓存：${stderr}`);
});

test('外部根路径含 src 祖先目录、仓库根 films 下作品自带 ./src/ 均不被当共享段误排除', context => {
  // 共享排除只看两类：相对仓库 ROOT 首段命中共享目录（如 ROOT/engine/、ROOT/src/）与任意层级的 node_modules。
  // 外部受控根的绝对路径里恰好有 src/tools/engine 祖先目录，或作品自带 ./src/ 子目录，都不在排除之列，?v 必须照常透传。
  const dir = mkdtempSync(join(tmpdir(), 'beiming-pool-shared-seg-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const films = join(dir, 'src', 'tools', 'films');   // 外部根绝对路径里嵌 src/tools 祖先目录
  const outRoot = join(dir, 'output');
  mkdirSync(films, { recursive: true });
  mkdirSync(outRoot);
  const clockUrl = JSON.stringify(new URL('../../engine/core/clock.js', import.meta.url).href);
  // filmDir 自带 src/ 子目录：仓库内 films/beiming-10s/src/ 与外部受控根同形，相对导入 ./src/timing.mjs 都要透传
  const filmDir = join(films, 'sample', 'src');
  mkdirSync(filmDir, { recursive: true });
  writeFileSync(join(filmDir, 'timing.mjs'), `
    import { filmFps } from ${clockUrl};
    export const capturedFps = filmFps();
  `);
  writeFileSync(join(filmDir, 'offscreen.mjs'), `
    import { capturedFps } from './timing.mjs';
    export function build() {
      return { render: () => Buffer.from([capturedFps]) };
    }
  `);
  const plan = (id, fps, root) => ({
    id, op: 'render_frame', filmDir, shotId: 'shared-seg', startFrame: 1, endFrame: 2, fps,
    width: 4, height: 2, outputMode: 'yuv420p_file', outPath: join(outRoot, `${id}.yuv`),
    ...(root ? { filmRoot: root } : {}),
  });
  // 仓库内 films/<name>/ 形态：--film-root 用仓库 films/ 目录，走 ROOT 前缀分支（非 trustedWorkRoots）
  const repoFilmRoot = join(root, 'films');
  const { replies, stderr } = run([...host, '--film-root', films, '--out-root', outRoot, '--encoder', 'x264'],
    [plan('ext-src-30', 30), plan('ext-src-24', 24)]);
  assert.equal(replies[0].ok, true, replies[0].message);
  assert.equal(replies[1].ok, true, replies[1].message);
  assert.deepEqual(readFileSync(replies[0].outPath), Buffer.alloc(12, 30),
    `src 祖先目录下的外部根 fps=30 被误排除：${stderr}`);
  assert.deepEqual(readFileSync(replies[1].outPath), Buffer.alloc(12, 24),
    `src 祖先目录下的外部根 fps=24 被误排除：${stderr}`);
  // 仓库根 films/ 下建临时作品，30→24 连发；跑完即删，不入库
  const repoFilm = join(repoFilmRoot, `w3-s3-shared-seg-${process.pid}`);
  mkdirSync(repoFilm, { recursive: true });
  try {
    writeFileSync(join(repoFilm, 'offscreen.mjs'), `
      import { filmFps } from ${clockUrl};
      const loaded = filmFps();
      export function build() {
        const built = filmFps();
        return { render: () => Buffer.from([loaded, built, filmFps()]) };
      }
    `);
    const repoPlan = (id, fps) => ({ ...plan(id, fps), filmDir: repoFilm });
    const { replies: repoReplies, stderr: repoErr } = run([...host, '--film-root', repoFilmRoot, '--out-root', outRoot, '--encoder', 'x264'],
      [repoPlan('repo-30', 30), repoPlan('repo-24', 24)]);
    assert.equal(repoReplies[0].ok, true, repoReplies[0].message);
    assert.equal(repoReplies[1].ok, true, repoReplies[1].message);
    assert.deepEqual(readFileSync(repoReplies[0].outPath), Buffer.alloc(12, 30),
      `仓库 films 作品 fps=30 捕获错误：${repoErr}`);
    assert.deepEqual(readFileSync(repoReplies[1].outPath), Buffer.alloc(12, 24),
      `仓库 films 作品 fps=24 捕获错误（滞留旧模块缓存）：${repoErr}`);
  } finally {
    rmSync(repoFilm, { recursive: true, force: true });
  }
  context.diagnostic('src 祖先外部根 2/2、仓库 films 形态 2/2');
});

test('仓库根 engine 共享段与任意层级 node_modules 仍排除 ?v，收紧不误伤', context => {
  // 排除收紧后只剩两类：相对仓库 ROOT 首段命中共享目录（ROOT/src/、ROOT/engine/）与任意层级 node_modules。
  // 子进程先 import daemon.mjs 装好钩子，再带 ?v 加载夹具入口；子模块把自身 import.meta.url 报出来，
  // 据此断言排除段的子模块 URL 不带 v=、作品区子模块照常透传。
  const dir = mkdtempSync(join(tmpdir(), 'beiming-pool-excl-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  // 受控外部根下的嵌套 node_modules
  const trusted = join(dir, 'films');
  mkdirSync(trusted, { recursive: true });
  const dep = join(trusted, 'sample', 'node_modules', 'dep');
  mkdirSync(dep, { recursive: true });
  writeFileSync(join(dep, 'child.mjs'), 'console.log("child", new URL(import.meta.url).searchParams.get("v"));\n');
  writeFileSync(join(dep, 'index.mjs'), 'import "./child.mjs";\n');
  // 仓库根共享段夹具：ROOT/engine/ 下放一对相对导入，首段命中即排除（跑完即删，不入库）。
  // ROOT/src/ 不建盘上夹具：src/ 是金标准样片目录（护栏只读），其排除语义由 films-local 对照用例
  // 与 daemon.mjs 的 SHARED_ROOT_DIRS 首段比对共同覆盖。
  const engineProbe = join(root, 'engine', 'w3s3-probe');
  mkdirSync(engineProbe, { recursive: true });
  writeFileSync(join(engineProbe, 'child.mjs'), 'console.log("child", new URL(import.meta.url).searchParams.get("v"));\n');
  writeFileSync(join(engineProbe, 'index.mjs'), 'import "./child.mjs";\n');
  // 仓库内作品区对照夹具：films/ 下首段不在共享表，?v 必须透传
  const filmProbe = join(root, 'films', 'w3s3-probe');
  mkdirSync(filmProbe, { recursive: true });
  writeFileSync(join(filmProbe, 'child.mjs'), 'console.log("child", new URL(import.meta.url).searchParams.get("v"));\n');
  writeFileSync(join(filmProbe, 'index.mjs'), 'import "./child.mjs";\n');
  try {
    const daemonUrl = new URL('../../engine/offscreen/daemon.mjs', import.meta.url).href;
    const child = spawnSync(process.execPath, ['--input-type=module', '--eval', `
      import { pathToFileURL } from 'node:url';
      import { registerTrustedWorkRoot, installHotReloadHook } from ${JSON.stringify(daemonUrl)};
      installHotReloadHook();
      registerTrustedWorkRoot(${JSON.stringify(trusted)});
      const entries = [
        ['trusted-nm', ${JSON.stringify(join(dep, 'index.mjs'))}],
        ['root-engine', ${JSON.stringify(join(engineProbe, 'index.mjs'))}],
        ['films-local', ${JSON.stringify(join(filmProbe, 'index.mjs'))}],
      ];
      for (const [label, file] of entries) {
        const url = pathToFileURL(file);
        url.searchParams.set('v', 'sig-30');
        console.log('@' + label);
        await import(url.href);
      }
    `], { cwd: root, encoding: 'utf8', timeout: 30000 });
    assert.equal(child.status, 0, child.stderr);
    // 每个入口先打 @场景名，随后其子模块打 "child <v|null>"，按行序配对
    const observed = {};
    let label = null;
    for (const line of child.stdout.trim().split('\n')) {
      if (line.startsWith('@')) label = line.slice(1);
      else if (label !== null) { observed[label] = line.split(' ')[1] === 'null' ? null : line.split(' ')[1]; label = null; }
    }
    assert.equal(observed['trusted-nm'], null, `受控根 node_modules 子模块被透传 ?v：${child.stderr}`);
    assert.equal(observed['root-engine'], null, `ROOT/engine 子模块被透传 ?v：${child.stderr}`);
    assert.equal(observed['films-local'], 'sig-30', `仓库内作品区子模块未透传 ?v：${child.stderr}`);
  } finally {
    rmSync(engineProbe, { recursive: true, force: true });
    rmSync(filmProbe, { recursive: true, force: true });
  }
  context.diagnostic('排除两处保持、作品区透传 3/3');
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  test(`${signal} 打断未读 stdout 背压，先释放作品和设备再退出，不被兜底强杀`, {
    skip: process.platform === 'win32' && '需要 POSIX 信号', timeout: 10000,
  }, async context => {
    const { flags, plan } = fixture(context);
    const child = spawn(process.execPath, [...host, ...flags], { cwd: root, stdio: 'pipe' });
    context.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    const closed = once(child, 'close');
    const exited = once(child, 'exit');
    const request = { ...plan, id: 'x'.repeat(3 * 1024 * 1024), op: 'render_frame', endFrame: 2, outputMode: 'yuv420p_file' };
    child.stdin.write(`${JSON.stringify(request)}\n`);
    await once(child.stdout, 'readable');
    assert.equal(statSync(plan.outPath).size, plan.width * plan.height * 3 / 2);
    // 与机器快慢无关的握手判法：SIGKILL 兜底定时器只是防卡死的 harness 保险，强杀旗标一旦立起即断言失败；
    // 断言对象是「未被兜底强杀 + 退出码 0 + 先释放作品与设备再退出」，不对墙钟耗时做上界断言。
    let forceKilled = false;
    const started = performance.now();
    const deadline = setTimeout(() => { forceKilled = true; child.kill('SIGKILL'); }, 2000);
    child.kill(signal);
    const [code, killed] = await exited;
    clearTimeout(deadline);
    const elapsed = performance.now() - started;
    child.stdout.resume();
    await closed;
    assert.equal(forceKilled, false, `兜底强杀后退出 ${elapsed} ms`);
    assert.equal(code, 0, `${killed} ${stderr}`);
    assert.equal(killed, null, stderr);
    assert.match(stderr, /work disposed\s+device destroyed/);
    context.diagnostic(`${signal} 后 ${Math.round(elapsed)} ms 退出`);
  });
}

test('CLI 在 stdin 保持打开时响应 shutdown 并以 0 退出', { timeout: 10000 }, async context => {
  const child = spawn(process.execPath, cli, { cwd: root, stdio: 'pipe' });
  context.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const closed = once(child, 'close');
  child.stdin.write('{"id":"done","op":"shutdown"}\n');
  assert.equal((await closed)[0], 0, stderr);
  assert.deepEqual(JSON.parse(stdout), { id: 'done', ok: true, stopping: true });
});
