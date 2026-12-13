// WP2.3 stateKey(f) 真实作品接入与 --no-cache 基础设施回归（单元 + 属性测试 + 实卡逐字节 MP4 对拍）：
//   1. frames.mjs / batch.mjs / cli.mjs / daemon.mjs 的 --no-cache 与 renderedFrames/reusedFrames 统计；
//   2. createCanvasFilm().work({ stateKey }) 透传与实卡 YUV 逐字节等价；
//   3. films/ink-beat/offscreen.mjs 的 Property-Based Test（微变必破键、一拍二/定格精准复键、Fail-Closed 0 误命中）；
//   4. films/ink-beat/offscreen.mjs 实卡全片（144 帧）开启缓存 vs --no-cache MP4 SHA-256 逐字节一致；
//   5. 存量 3 部离屏入口（chendu / du / lab ink）因每帧连续驱动与每帧颗粒（0/192、0/96、0/96 相邻同帧）保持不伪造 stateKey。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mulberry } from '../../engine/core/math.js';
import { renderFrames, renderFrameList } from '../../engine/offscreen/frames.mjs';
import { parseBatchJobs, runBatch } from '../../engine/offscreen/batch.mjs';
import { createCanvasFilm } from '../../engine/offscreen/c2d.mjs';
import { createDaemonServer, sendDaemonRequest } from '../../engine/offscreen/daemon.mjs';
import { FFMPEG } from '../../engine/render/lib/ffmpeg.mjs';
import { runVisual } from '../../tools/qa/checks/visual.mjs';
import { loadFilm as loadQaFilm } from '../../tools/qa/lib/film.mjs';
import { loadProfiles, resolveProfile } from '../../tools/qa/lib/profiles.mjs';
import { deriveTiming, visualStateAt, buildStateKey } from '../../films/ink-beat/offscreen.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CLI = path.join(ROOT, 'engine/offscreen/cli.mjs');
const STATE_KEY_FIXTURE = 'tests/offscreen/fixtures/state-key-work.mjs';
const INK_BEAT_WORK = 'films/ink-beat/offscreen.mjs';
const INK_BEAT_FILM_PATH = path.join(ROOT, 'films/ink-beat/film.json');
const INK_BEAT_FILM = JSON.parse(fs.readFileSync(INK_BEAT_FILM_PATH, 'utf8'));

const runCli = (args, opts = {}) => spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 180000, ...opts });
const runCliAsync = args => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [CLI, ...args], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', d => { stdout += d; });
  child.stderr.on('data', d => { stderr += d; });
  child.on('error', reject);
  child.on('close', status => resolve({ status, stdout, stderr }));
});
const shaFile = p => createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const mkTmp = prefix => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

const probeGpu = spawnSync(process.execPath, ['--input-type=module', '-e',
  "try { const { loadGpu } = await import('./engine/offscreen/load.mjs'); const { createHost } = await import('./core/backends/webgpu/host.mjs'); await (await createHost({ gpu: await loadGpu(), width: 64, height: 64 })).dispose(); } catch(e) { console.error(e.message); process.exitCode=(e.code?.startsWith('env.')||e.code?.startsWith('ENV_'))?3:1; }"],
{ cwd: ROOT, encoding: 'utf8', timeout: 60000 });
assert.ok(
  probeGpu.status === 0 || probeGpu.status === 3,
  `离屏 GPU 探针非环境失败（status=${probeGpu.status}，signal=${probeGpu.signal ?? 'none'}）：${probeGpu.error?.message || probeGpu.stderr?.trim() || probeGpu.stdout?.trim() || '未知错误'}`,
);
const noGpu = probeGpu.status === 3 && `离屏 GPU 不可用：${probeGpu.stderr.trim()}`;
const ffmpegOk = spawnSync(FFMPEG(), ['-version'], { stdio: 'ignore' }).status === 0;
const noEncode = noGpu || (!ffmpegOk && '缺少 FFmpeg');

test('frames.mjs：noCache=true 彻底跳过 stateKey 且输出逐字节一致，stats 精确统计实渲/复用帧数', async () => {
  const mkHost = calls => ({
    async renderFrameYuv(_work, f) { calls.push(f); return Uint8Array.of(Math.floor(f / 2), 42); },
    async renderFrame(_work, f) { calls.push(f); return Uint8Array.of(f, 42); },
  });

  const cachedCalls = [], cachedOut = [], cachedStats = { rendered: 0, reused: 0 };
  await renderFrames({
    host: mkHost(cachedCalls), work: { stateKey: f => String(Math.floor(f / 2)) },
    from: 0, to: 6, inflight: 3, format: 'yuv420p', stats: cachedStats,
    onFrame: (_f, px) => cachedOut.push([...px]),
  });
  assert.deepEqual(cachedCalls, [0, 2, 4]);
  assert.deepEqual(cachedStats, { rendered: 3, reused: 3 });

  const fullCalls = [], fullOut = [], fullStats = { rendered: 0, reused: 0 };
  await renderFrameList({
    host: mkHost(fullCalls),
    work: { stateKey: () => { throw new Error('noCache=true 不得调用 stateKey'); } },
    frames: [0, 1, 2, 3, 4, 5], inflight: 3, format: 'yuv420p', noCache: true, stats: fullStats,
    onFrame: (_f, px) => fullOut.push([...px]),
  });
  assert.deepEqual(fullCalls, [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(fullStats, { rendered: 6, reused: 0 });
  assert.deepEqual(cachedOut, fullOut);
});

test('batch.mjs 与 cli.mjs：parseBatchJobs 解析 noCache，--help 列出 --no-cache', () => {
  const dir = mkTmp('bm-wp23-parse-');
  try {
    const jobs = parseBatchJobs([
      { id: 'a', work: STATE_KEY_FIXTURE, out: path.join(dir, 'a.mp4'), frames: '0:6', pixFmt: 'yuv420p' },
      { id: 'b', work: STATE_KEY_FIXTURE, out: path.join(dir, 'b.mp4'), frames: '0:6', pixFmt: 'yuv420p', 'no-cache': true },
    ], { cwd: ROOT });
    assert.equal(jobs[0].noCache, false);
    assert.equal(jobs[1].noCache, true);

    const defTrue = parseBatchJobs([
      { id: 'c', work: STATE_KEY_FIXTURE, out: path.join(dir, 'c.mp4'), frames: '0:6', pixFmt: 'yuv420p' },
    ], { cwd: ROOT, defaults: { noCache: true } });
    assert.equal(defTrue[0].noCache, true);

    assert.throws(() => parseBatchJobs([
      { id: 'bad', work: STATE_KEY_FIXTURE, out: path.join(dir, 'bad.mp4'), frames: '0:6', pixFmt: 'yuv420p', noCache: 'false' },
    ], { cwd: ROOT }), /noCache/);

    const help = runCli(['render', '--help']);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /--no-cache/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createCanvasFilm：透传 stateKey、校验非法类型，实卡 YUV 复用与 noCache 逐字节一致', { skip: noGpu, timeout: 120000 }, async t => {
  let host;
  try {
    const { loadGpu } = await import('../../engine/offscreen/load.mjs');
    const { createHost } = await import('../../core/backends/webgpu/host.mjs');
    await (await import('../../engine/offscreen/canvas.mjs')).loadCanvas();
    const gpu = await loadGpu();
    host = await createHost({ gpu, width: 64, height: 36, fps: 24 });
    const cFilm = await createCanvasFilm({
      THREE: host.THREE, TSL: host.TSL, renderer: host.renderer, pipeline: host.pipeline,
      width: 64, height: 36, designHeight: 36,
    });

    assert.throws(() => cFilm.work({ dur: 1, fps: 24, draw() {}, stateKey: 'bad' }), TypeError);
    const wDefault = cFilm.work({ dur: 1, fps: 24, draw() {} });
    assert.equal(wDefault.stateKey, undefined, '缺省时 work 不带 stateKey');
    wDefault.dispose();

    // 8 帧：0..3 一拍二（0/1 同、2/3 同），4..7 定格停顿（全同）→ 实渲 3 帧、复用 5 帧
    const qOf = f => (f < 4 ? Math.floor(f / 2) * 2 : 4);
    const seenCached = [], seenNoCache = [];
    const makeWork = seen => cFilm.work({
      dur: 1, fps: 24,
      draw(ctx, _t, f) {
        const q = qOf(f);
        seen.push(f);
        ctx.fillStyle = q === 0 ? '#243c5a' : q === 2 ? '#5a3c24' : '#8a2b24';
        ctx.fillRect(0, 0, 64, 36);
        ctx.fillStyle = '#efe8d8';
        ctx.fillRect(8 + q * 4, 8, 12, 12);
      },
      post: (_t, f) => ({ t: qOf(f) / 24, paper: { strength: 0.1 }, vignette: 0.15, grain: { amount: 0.1, holdFrames: 2 } }),
      stateKey: f => `c2d:${qOf(f)}`,
    });

    const w1 = makeWork(seenCached);
    const w2 = makeWork(seenNoCache);
    try {
      const pxCached = [], pxFull = [];
      const stCached = { rendered: 0, reused: 0 }, stFull = { rendered: 0, reused: 0 };
      await renderFrames({
        host, work: w1, from: 0, to: 8, inflight: 3, format: 'yuv420p', stats: stCached,
        onFrame: (_f, px) => pxCached.push(Buffer.from(px)),
      });
      await renderFrames({
        host, work: w2, from: 0, to: 8, inflight: 3, format: 'yuv420p', noCache: true, stats: stFull,
        onFrame: (_f, px) => pxFull.push(Buffer.from(px)),
      });
      assert.deepEqual(seenCached, [0, 2, 4]);
      assert.deepEqual(seenNoCache, [0, 1, 2, 3, 4, 5, 6, 7]);
      assert.deepEqual(stCached, { rendered: 3, reused: 5 });
      assert.deepEqual(stFull, { rendered: 8, reused: 0 });
      for (let f = 0; f < 8; f++) assert.ok(pxCached[f].equals(pxFull[f]), `createCanvasFilm 第 ${f} 帧 YUV 必须逐字节一致`);
    } finally {
      w1.dispose();
      w2.dispose();
    }
  } catch (e) {
    if (String(e.code).startsWith('env.') || String(e.code).startsWith('ENV_')) return t.skip(`离屏不可用：${e.message}`);
    throw e;
  } finally {
    await host?.dispose();
  }
});

test('Property-Based Test（ink-beat）：全片节拍复键精确、250 组随机参数微变 0 误命中、Fail-Closed 护栏与 retiming 单一时间源', () => {
  const timing = deriveTiming(INK_BEAT_FILM);
  const qaFilmMeta = loadQaFilm(INK_BEAT_FILM_PATH);
  assert.equal(qaFilmMeta.cuts.find(c => c.shot === 'S3')?.transition, 'continuous', 'S3 连续缓推镜头须声明 transition="continuous"');
  const baseOpts = { timing, fps: timing.fps, width: 1920, height: 1080, animatic: false, msaa: 4, notext: false, lookdevSig: '' };

  // 1) 全片确定性复键与边界检查（全部由 film.json 派生）
  let rendered = 0, reused = 0, prev = null;
  const keys = [];
  for (let f = 0; f < timing.frameCount; f++) {
    const st = visualStateAt(f, baseOpts);
    const k = buildStateKey(st);
    keys.push(k);
    if (typeof k === 'string' && k === prev) reused++;
    else rendered++;
    prev = k;
  }
  assert.equal(rendered, 73, 'ink-beat 应实渲 73 帧（S1 36 + S2-on2s 12 + S2-hitstop 1 + S3-on1s 24）');
  assert.equal(reused, 71, 'ink-beat 应精准复用 71 帧（S1 36 + S2-on2s 12 + S2-hitstop 23）');

  for (let f = timing.s1.in; f < timing.s1.out; f += 2) {
    assert.equal(typeof keys[f], 'string');
    assert.equal(keys[f], keys[f + 1], `S1 一拍二 ${f}/${f + 1} 应同键`);
    if (f > timing.s1.in) assert.notEqual(keys[f], keys[f - 1], `S1 节拍切换 ${f - 1}->${f} 必破键`);
  }
  assert.notEqual(keys[timing.s1.out - 1], keys[timing.s2.in], 'S1->S2 镜头切点必破键');
  for (let f = timing.s2.in; f < timing.hitstopIn; f += 2) {
    assert.equal(keys[f], keys[f + 1], `S2 一拍二 ${f}/${f + 1} 应同键`);
    if (f > timing.s2.in) assert.notEqual(keys[f], keys[f - 1], `S2 节拍切换 ${f - 1}->${f} 必破键`);
  }
  assert.notEqual(keys[timing.hitstopIn - 1], keys[timing.hitstopIn], '进入定格必破键');
  for (let f = timing.hitstopIn + 1; f < timing.hitstopOut; f++) {
    assert.equal(keys[f], keys[timing.hitstopIn], `定格段第 ${f} 帧应与冲击帧同键`);
  }
  for (let f = timing.s3.in; f < timing.s3.out; f++) {
    assert.equal(keys[f], null, `S3 一拍一动态段第 ${f} 帧必须 Fail-Closed 返回 null`);
  }

  // 2) Property-Based：250 组确定性随机基态，逐维度做最小微扰，验证 0 误命中
  const rng = mulberry(0x57503233);
  const pickInt = (lo, hi) => lo + Math.floor(rng() * (hi - lo + 1));
  let checks = 0;
  for (let i = 0; i < 250; i++) {
    const f = pickInt(0, timing.hitstopOut - 1);
    const opts = {
      timing,
      fps: [24, 30, 48][pickInt(0, 2)],
      width: [640, 1280, 1920, 3840][pickInt(0, 3)],
      height: [360, 720, 1080, 2160][pickInt(0, 3)],
      animatic: rng() > 0.5,
      msaa: [0, 4][pickInt(0, 1)],
      notext: rng() > 0.5,
      lookdevSig: rng() > 0.7 ? `{"exposure":${(0.8 + rng() * 0.4).toFixed(3)}}` : '',
    };
    const st = visualStateAt(f, opts);
    const k0 = buildStateKey(st);
    assert.equal(typeof k0, 'string', `可缓存基态应产出 string key（case ${i}）`);

    const mutations = [
      { ...st, shotId: st.shotId === 'S1' ? 'S2' : 'S1' },
      { ...st, shotOut: st.shotOut + 2 },
      { ...st, hitstopIn: st.hitstopIn + 2 },
      { ...st, frameCount: st.frameCount + 24 },
      { ...st, cadence: st.cadence === 'on2s' ? 'hitstop' : 'on2s' },
      { ...st, qFrame: st.qFrame + 1 },
      { ...st, boilSeed: st.boilSeed + 1 },
      { ...st, grainSeed: st.grainSeed + 1 },
      { ...st, overlayState: `${st.overlayState}:delta` },
      { ...st, fps: st.fps + 1 },
      { ...st, width: st.width + 2 },
      { ...st, height: st.height + 2 },
      { ...st, animatic: !st.animatic },
      { ...st, msaa: st.msaa === 4 ? 0 : 4 },
      { ...st, notext: !st.notext },
      { ...st, lookdevSig: `${st.lookdevSig}|x` },
    ];
    for (const m of mutations) {
      assert.notEqual(buildStateKey(m), k0, `微扰必须破键（case ${i}）：${JSON.stringify(m)}`);
      checks++;
    }
  }
  assert.equal(checks, 250 * 16);

  // 3) Fail-Closed 护栏：动态覆写、缺 timing、越界/非法帧、非有限数一律返回 null
  const validSt = visualStateAt(10, baseOpts);
  assert.equal(buildStateKey(validSt, { hasDynamicLookdev: true }), null);
  assert.equal(buildStateKey(validSt, { hasQaHide: true }), null);
  assert.equal(buildStateKey(visualStateAt(10, {})), null);
  for (const badF of [-1, timing.frameCount, 1.5, NaN, Infinity, -Infinity]) {
    assert.equal(buildStateKey(visualStateAt(badF, baseOpts)), null, `非法帧 ${badF} 必须 Fail-Closed`);
  }
  assert.equal(buildStateKey({ ...validSt, qFrame: NaN }), null);
  assert.equal(buildStateKey({ ...validSt, fps: 0 }), null);
  assert.equal(buildStateKey(null), null);

  // 4) Retiming 回归：拉长 S1、平移 S2/hitstop/S3 并增至 192 帧，visualStateAt 与 stateKey 严格跟随新 film.json
  const retimed = {
    output: { fps: 24, frameCount: 192 },
    shots: [
      { id: 'S1', in: 0, out: 96 },
      { id: 'S2', in: 96, out: 156 },
      { id: 'S3', in: 156, out: 192 },
    ],
    events: [{ id: 'hitstop-lock', frame: 124, shot: 'S2' }],
  };
  const rt = deriveTiming(retimed);
  assert.deepEqual([rt.frameCount, rt.s1.out, rt.s2.in, rt.hitstopIn, rt.hitstopOut, rt.s3.in, rt.s3.out], [192, 96, 96, 124, 156, 156, 192]);
  const rtOpts = { ...baseOpts, timing: rt };
  assert.equal(visualStateAt(72, rtOpts).shotId, 'S1', '原 S2 切点 72 现仍在拉长后的 S1 内');
  assert.equal(visualStateAt(96, rtOpts).cadence, 'on2s', '原 hitstop 帧 96 现为新 S2 起拍一拍二');
  assert.equal(visualStateAt(120, rtOpts).shotId, 'S2', '原 S3 切点 120 现仍在 S2 一拍二内');
  assert.equal(visualStateAt(144, rtOpts).cadence, 'hitstop', '原片尾 144 现落在平移后的定格窗内');
  assert.notEqual(buildStateKey(visualStateAt(95, rtOpts)), buildStateKey(visualStateAt(96, rtOpts)));
  assert.notEqual(buildStateKey(visualStateAt(123, rtOpts)), buildStateKey(visualStateAt(124, rtOpts)));
  assert.equal(buildStateKey(visualStateAt(124, rtOpts)), buildStateKey(visualStateAt(155, rtOpts)));
  assert.equal(buildStateKey(visualStateAt(156, rtOpts)), null, '新 S3 首帧 156 必须 Fail-Closed');
  assert.equal(buildStateKey(visualStateAt(192, rtOpts)), null, '新越界帧 192 必须 Fail-Closed');
  let rtRendered = 0, rtReused = 0, rtPrev = null;
  for (let f = 0; f < rt.frameCount; f++) {
    const k = buildStateKey(visualStateAt(f, rtOpts));
    if (typeof k === 'string' && k === rtPrev) rtReused++;
    else rtRendered++;
    rtPrev = k;
  }
  assert.deepEqual([rtRendered, rtReused], [99, 93], 'retiming 后 192 帧应实渲 99 帧、复用 93 帧');
  assert.throws(() => deriveTiming({ ...retimed, shots: [{ id: 'S1', in: 0, out: 80 }, { id: 'S2', in: 96, out: 156 }, { id: 'S3', in: 156, out: 192 }] }), /首尾相接/);
});

test('实卡端到端（ink-beat）：默认缓存 vs --no-cache、batch 与 daemon 全路径 MP4 SHA-256 逐字节一致', { skip: noEncode, timeout: 180000 }, async () => {
  const dir = mkTmp('bm-wp23-e2e-');
  const sockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-wp23-sock-'));
  if (process.platform !== 'win32') fs.chmodSync(sockDir, 0o700);
  const sock = process.platform === 'win32'
    ? `\\\\.\\pipe\\beiming-wp23-${process.pid}-${path.basename(sockDir)}`
    : path.join(sockDir, 'd.sock');
  let srv = null;
  try {
    // 1) films/ink-beat 全片 144 帧 CLI render：缓存开 vs --no-cache
    const cMp4 = path.join(dir, 'ink-beat-cached.mp4');
    const nMp4 = path.join(dir, 'ink-beat-nocache.mp4');
    const rC = runCli(['render', INK_BEAT_WORK, '--out', cMp4, '--frames', '0:144', '--size', '320x180', '--pix-fmt', 'yuv420p', '--encoder', 'x264', '--json']);
    const rN = runCli(['render', INK_BEAT_WORK, '--out', nMp4, '--frames', '0:144', '--size', '320x180', '--pix-fmt', 'yuv420p', '--encoder', 'x264', '--no-cache', '--json']);
    assert.equal(rC.status, 0, rC.stderr);
    assert.equal(rN.status, 0, rN.stderr);
    const eC = JSON.parse(rC.stdout), eN = JSON.parse(rN.stdout);

    assert.equal(eC.data.frames, 144);
    assert.equal(eC.data.renderedFrames, 73);
    assert.equal(eC.data.reusedFrames, 71);
    assert.equal(eC.data.noCache, false);
    assert.equal(eC.data.cost.renderedFrames, 73);

    assert.equal(eN.data.frames, 144);
    assert.equal(eN.data.renderedFrames, 144);
    assert.equal(eN.data.reusedFrames, 0);
    assert.equal(eN.data.noCache, true);
    assert.equal(eN.data.cost.renderedFrames, 144);

    assert.deepEqual(eC.data.frameHashes, eN.data.frameHashes, '144 帧 YUV 哈希必须 100% 一致');
    assert.equal(shaFile(cMp4), shaFile(nMp4), '全片 MP4 码流必须逐字节 SHA-256 100% 一致');

    // 1b) 真实 visual.freeze QA 正反断言：有 qa.intentional（kind="freeze"）时 PASS，移除后同一 MP4 必 FAIL
    const qaFilm = loadQaFilm(INK_BEAT_FILM_PATH);
    const profile = resolveProfile(loadProfiles(), INK_BEAT_FILM.output.profile, qaFilm);
    const visPass = await runVisual({ input: cMp4, profile, film: qaFilm });
    const freezePass = visPass.checks.find(c => c.id === 'visual.freeze');
    assert.equal(freezePass.status, 'pass', `带 qa.intentional 时 visual.freeze 应 PASS：${JSON.stringify(freezePass)}`);
    assert.ok(freezePass.evidence.segments.length >= 1, '解码器应实际检出 96–119 帧定格段（防假通过）');
    const cutsPass = visPass.checks.find(c => c.id === 'visual.cuts');
    const missingCuts = (cutsPass.findings || []).filter(f => String(f.key || '').startsWith('missing@'));
    assert.equal(cutsPass.status, 'pass', `带 S3 transition="continuous" 时 visual.cuts 应 PASS：${JSON.stringify(cutsPass)}`);
    assert.equal(missingCuts.length, 0, `visual.cuts 不得存在 missing 告警：${JSON.stringify(missingCuts)}`);
    assert.ok(cutsPass.evidence.matched.some(m => m.expected === 72), 'S1->S2 第 72 帧硬切应被真实检出并匹配');
    const visFail = await runVisual({ input: cMp4, profile, film: { ...qaFilm, qa: { ...qaFilm.qa, intentional: [] } } });
    const freezeFail = visFail.checks.find(c => c.id === 'visual.freeze');
    assert.equal(freezeFail.status, 'fail', `移除 qa.intentional 后 visual.freeze 必须判 FAIL：${JSON.stringify(freezeFail)}`);

    // 2) batch 模式：同一批内对比 cached vs noCache=true
    const bC = path.join(dir, 'batch-c.mp4'), bN = path.join(dir, 'batch-n.mp4');
    const bJobs = parseBatchJobs([
      { id: 'cached', work: STATE_KEY_FIXTURE, out: bC, frames: '0:6', size: '64x36', pixFmt: 'yuv420p', encoder: 'x264' },
      { id: 'nocache', work: STATE_KEY_FIXTURE, out: bN, frames: '0:6', size: '64x36', pixFmt: 'yuv420p', encoder: 'x264', noCache: true },
    ], { cwd: ROOT });
    const bRes = await runBatch(bJobs, { concurrency: 1, maxEncoders: 1 });
    assert.equal(bRes.ok, true);
    assert.equal(bRes.results[0].renderedFrames, 3);
    assert.equal(bRes.results[0].reusedFrames, 3);
    assert.equal(bRes.results[1].renderedFrames, 6);
    assert.equal(bRes.results[1].reusedFrames, 0);
    assert.equal(shaFile(bC), shaFile(bN), 'batch 模式下 cached 与 noCache MP4 必须逐字节一致');

    // 3) daemon RPC 与 CLI --daemon 模式：热态复用下 --no-cache 同样精确生效且 MP4 逐字节一致
    srv = await createDaemonServer({ socketPath: sock, idleTimeoutSec: 30, maxCachedWorks: 2 });
    const dC = path.join(dir, 'daemon-c.mp4'), dN = path.join(dir, 'daemon-n.mp4'), dCliN = path.join(dir, 'daemon-cli-n.mp4');
    const baseRpc = { file: path.join(ROOT, STATE_KEY_FIXTURE), from: 0, to: 6, width: 64, height: 36, fps: 24, inflight: 3, mode: 'pro', encoder: 'x264', pixFmt: 'yuv420p', hashFrames: true };
    const respC = await sendDaemonRequest(sock, 'render', { ...baseRpc, out: dC, noCache: false });
    const respN = await sendDaemonRequest(sock, 'render', { ...baseRpc, out: dN, noCache: true });
    assert.equal(respC.ok, true);
    assert.equal(respN.ok, true);
    assert.equal(respC.data.renderedFrames, 3);
    assert.equal(respC.data.reusedFrames, 3);
    assert.equal(respN.data.renderedFrames, 6);
    assert.equal(respN.data.reusedFrames, 0);
    assert.equal(shaFile(dC), shaFile(dN), 'daemon 模式下 cached 与 noCache MP4 必须逐字节一致');

    const cliDaemonN = await runCliAsync(['render', STATE_KEY_FIXTURE, '--out', dCliN, '--frames', '0:6', '--size', '64x36', '--pix-fmt', 'yuv420p', '--encoder', 'x264', '--daemon', 'on', '--socket', sock, '--no-cache', '--json']);
    assert.equal(cliDaemonN.status, 0, cliDaemonN.stderr);
    const eDaemonN = JSON.parse(cliDaemonN.stdout);
    assert.equal(eDaemonN.data.renderedFrames, 6);
    assert.equal(eDaemonN.data.reusedFrames, 0);
    assert.equal(eDaemonN.data.noCache, true);
    assert.equal(shaFile(dCliN), shaFile(dC), 'CLI --daemon --no-cache 与缓存版 MP4 必须逐字节一致');
  } finally {
    await srv?.close();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(sockDir, { recursive: true, force: true });
  }
});

test('存量离屏作品诚实归档守卫：chendu / du / lab ink 因连续驱动与每帧颗粒保持不声明 stateKey', { skip: noGpu, timeout: 120000 }, async t => {
  try {
    const { loadGpu } = await import('../../engine/offscreen/load.mjs');
    const { createHost } = await import('../../core/backends/webgpu/host.mjs');
    await (await import('../../engine/offscreen/canvas.mjs')).loadCanvas();
    const gpu = await loadGpu();
    for (const rel of ['films/chendu/offscreen.mjs', 'films/du/offscreen.mjs', 'tests/offscreen/fixtures/demo-ink.mjs']) {
      const host = await createHost({ gpu, width: 320, height: 180, fps: 24 });
      try {
        const work = await host.load(path.join(ROOT, rel));
        assert.equal(work.stateKey, undefined, `${rel} 相邻同帧为 0，按 Fail-Closed 不得伪造 stateKey`);
      } finally {
        await host.dispose();
      }
    }
  } catch (e) {
    if (String(e.code).startsWith('env.') || String(e.code).startsWith('ENV_')) return t.skip(`离屏环境不可用：${e.message}`);
    throw e;
  }
});
