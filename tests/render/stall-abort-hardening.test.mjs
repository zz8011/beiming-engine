// P0 CI 止血回归负测：覆盖 Windows env-smoke「C 路线出正式版」timeout.stalled (exit 124) 的三条真实根因：
//   1) Lifecycle.teardown() / openFilm().close() / chunks.cleanup() 使用 .unref() 定时器导致 IPC stop 时 Node 以
//      Warning: Detected unsettled top-level await (exit 13) 提前崩溃、跳过收尾（run 51428527321 / job 158915341293）；
//   2) film.capture() / finalFaultCheck() / page-qa 浏览器调用缺少 timeoutMs / signal / film.failed 守卫，挂死时
//      既不早退也不响应 IPC stop；
//   3) 软件渲染（SwiftShader / probe.software）下 (mix -> cuecheck) || video 并行且 Python 未限单线程 BLAS/OpenMP，
//      导致 4 vCPU Windows 上 engine.audio.qa 被 150+ SwiftShader/x264 线程饿死超 180s（run 51424101450 / job 158900084143）。
//   node --test tests/render/stall-abort-hardening.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { getEventListeners } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import { RenderError } from '../../engine/render/lib/errors.mjs';
import * as pageMod from '../../engine/render/page.mjs';
import * as pageQaMod from '../../engine/render/lib/page-qa.mjs';
import * as chunksMod from '../../engine/render/lib/chunks.mjs';
import * as buildMod from '../../engine/render/build.mjs';
import { runSteps } from '../../tools/film/lib/pipeline.mjs';
import { Legacy } from '../../tools/film/lib/legacy.mjs';
import { fileHash, hashJson, hashTree } from '../../tools/film/lib/repo.mjs';

const mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bm-stall-guard-'));
const rmDir = dir => fsRetryRm(dir, { recursive: true, force: true, maxRetries: 10, baseDelayMs: 50, maxDelayMs: 200 });
const yieldTick = () => new Promise(r => setImmediate(r));
const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore', windowsHide: true }).status === 0
  && spawnSync('ffprobe', ['-version'], { stdio: 'ignore', windowsHide: true }).status === 0;

function makeMockFilm({ evaluate = async () => 0, capture = async () => Buffer.from('png') } = {}) {
  let fatal = null;
  let rejectFailed;
  const failed = new Promise((_, reject) => { rejectFailed = reject; });
  failed.catch(() => {});
  return {
    page: { evaluate, viewportSize: () => ({ width: 16, height: 16 }) },
    contract: { dur: 1, pageFps: 24, texts: false },
    info: { renderer: 'SwiftShader', angle: 'swiftshader', software: true },
    requests: new Map(),
    external: [],
    warnings: [],
    check() { if (fatal) throw fatal; },
    failed,
    capture,
    close: async () => {},
    fail(err) {
      if (!fatal) {
        fatal = err;
        rejectFailed(err);
      }
    },
  };
}

test('1. 负测：IPC stop 时 closer 挂起不得触发 unsettled top-level await (exit 13)，必须跑完 defer 收尾并以 143 退出', async () => {
  const dir = mkTmp();
  const sentinel = path.join(dir, 'defer-cleaned.txt');
  const script = path.join(dir, 'ipc-hung-closer.mjs');
  const cliUrl = pathToFileURL(path.resolve('core/foundation/cli.mjs')).href;
  const cmdUrl = pathToFileURL(path.resolve('engine/render/lib/command.mjs')).href;
  fs.writeFileSync(script, `
import fs from 'node:fs';
import { runCli } from ${JSON.stringify(cliUrl)};
import { renderCommand } from ${JSON.stringify(cmdUrl)};

const sentinel = process.env.BM_TEST_SENTINEL;
const cmd = renderCommand({ name: 'test-ipc-stop', summary: 'repro unsettled top-level await', closerTimeoutMs: 120 }, async ({ life, signal }) => {
  life.defer(() => fs.writeFileSync(sentinel, 'cleaned\\n'));
  // 模拟浏览器挂死：browser.close() 返回永不决议的 Promise；同时用 ref 定时句柄模拟运行期活跃的 HTTP 服务，在 stop 触发时释放
  const active = setInterval(() => {}, 1000);
  life.closer(() => new Promise(() => {}));
  process.send?.({ type: 'ready' });
  await new Promise((_res, rej) => {
    const onAb = () => { clearInterval(active); rej(signal.reason); };
    if (signal.aborted) return onAb();
    signal.addEventListener('abort', onAb, { once: true });
  });
  return {};
});
await runCli(cmd);
`);
  try {
    const res = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [script], {
        env: { ...process.env, BM_TEST_SENTINEL: sentinel },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        windowsHide: true,
      });
      let stdout = '', stderr = '';
      child.stdout.on('data', d => { stdout += d; });
      child.stderr.on('data', d => { stderr += d; });
      child.on('message', m => {
        if (m?.type === 'ready') child.send({ type: 'stop' });
      });
      // watchdog: 子进程防挂死强杀看门狗，非断言尺子
      const guard = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        reject(new Error(`child timed out; stderr=${stderr}`));
      }, 15_000);
      child.once('error', e => { clearTimeout(guard); reject(e); });
      child.once('close', (code, sig) => { clearTimeout(guard); resolve({ code, sig, stdout, stderr }); });
    });
    assert.equal(res.code, 143, `期望以 143 正常收尾退出，实得 code=${res.code} sig=${res.sig} stderr=${res.stderr}`);
    assert.doesNotMatch(res.stderr, /Detected unsettled top-level await/, `不得出现 unsettled top-level await：${res.stderr}`);
    assert.match(res.stderr, /错误\[signal\.sigterm\]/, `必须完整走完收尾并打印 signal.sigterm：${res.stderr}`);
    assert.equal(fs.existsSync(sentinel), true, 'life.defer 收尾清理必须真正执行');
  } finally {
    await rmDir(dir);
  }
});

test('2. 负测：guardFilmOp / finalFaultCheck 在挂死、AbortSignal 与页面崩溃时必须快速失败且零监听泄漏', async () => {
  assert.equal(typeof pageMod.guardFilmOp, 'function', 'engine/render/page.mjs 必须导出 guardFilmOp');
  const ac = new AbortController();
  let samples = 0;

  // 2a) 超时必红（模拟 CDP captureScreenshot 挂死）
  const hungFilm = makeMockFilm();
  await assert.rejects(
    () => pageMod.guardFilmOp(hungFilm, () => new Promise(() => {}), {
      timeoutMs: 40, signal: ac.signal, code: 'timeout.frame', where: '第 0 路第 1 帧', action: '截图',
    }),
    e => e instanceof RenderError && e.code === 'timeout.frame' && e.exitCode === 124,
  );
  samples++;
  assert.equal(getEventListeners(ac.signal, 'abort').length, 0, '超时路径不得残留 abort 监听器');

  // 2b) AbortSignal 立即中断挂起的调用（以因果握手替代机器快慢敏感的墙钟上界断言）
  const ac2 = new AbortController();
  const stopErr = new RenderError('signal.sigterm', '收到停止通知');
  let settledBeforeAbort = false;
  const op2 = pageMod.guardFilmOp(hungFilm, () => new Promise(() => {}), {
    timeoutMs: 60_000, signal: ac2.signal, code: 'timeout.frame', where: '第 0 路第 2 帧', action: '截图',
  }).finally(() => { settledBeforeAbort = true; });
  await yieldTick();
  assert.equal(settledBeforeAbort, false, '未发 AbortSignal 前挂起的截图应保持未决');
  ac2.abort(stopErr);
  await assert.rejects(() => op2, e => e === stopErr);
  samples++;
  assert.equal(getEventListeners(ac2.signal, 'abort').length, 0, 'AbortSignal 打断后不得残留 abort 监听器');

  // 2c) 页面崩溃（film.failed）立即打断挂起的调用
  const crashFilm = makeMockFilm();
  const crashErr = new RenderError('failure.page-crash', '页面进程崩溃了');
  setImmediate(() => crashFilm.fail(crashErr));
  await assert.rejects(
    () => pageMod.guardFilmOp(crashFilm, () => new Promise(() => {}), {
      timeoutMs: 5000, signal: ac.signal, code: 'timeout.frame', where: '第 0 路第 3 帧', action: '截图',
    }),
    e => e === crashErr,
  );
  samples++;
  assert.equal(getEventListeners(ac.signal, 'abort').length, 0, '崩溃路径不得残留 abort 监听器');

  // 2d) finalFaultCheck 同样受 timeoutMs / signal 保护
  const hungFinal = makeMockFilm({ evaluate: () => new Promise(() => {}) });
  await assert.rejects(
    () => pageMod.finalFaultCheck(hungFinal, { timeoutMs: 40, signal: ac.signal }),
    e => e instanceof RenderError && e.exitCode === 124,
  );
  samples++;
  assert.equal(getEventListeners(ac.signal, 'abort').length, 0, 'finalFaultCheck 超时后不得残留 abort 监听器');
  assert.ok(samples === 4, `样本分母必须为 4，实得 ${samples}`);
  process.stderr.write(`[stall-abort-hardening] guardFilmOp/finalFaultCheck verified samples=${samples}/4\n`);
});

test('3. 负测：renderRange 在 capture 挂死时响应 AbortSignal 与单帧超时，不悬挂也不留 .partial.mp4/子进程', { skip: !hasFfmpeg ? '缺少 FFmpeg' : false }, async () => {
  const dir = mkTmp();
  const live = new Set();
  try {
    // 3a) capture 挂死时 AbortSignal 通过因果握手立即打断并清理 FFmpeg 与半成品（不依赖墙钟上界）
    const ac = new AbortController();
    const stopErr = new RenderError('signal.sigterm', '收到 停止通知');
    let captureEntered = false;
    const hungCaptureFilm = makeMockFilm({
      capture: () => {
        captureEntered = true;
        setImmediate(() => ac.abort(stopErr));
        return new Promise(() => {});
      },
    });
    await assert.rejects(
      () => chunksMod.renderRange({
        dir: '.', query: '', w: 16, h: 16, fps: 24, chunks: [[0, 2]], workers: 1,
        intermediate: 'png', outputs: [{ kind: 'master', vf: 'format=yuv420p', args: ['-c:v', 'libx264', '-preset', 'ultrafast'] }],
        workDir: dir, openOptions: {}, firstFilm: hungCaptureFilm, signal: ac.signal, live, frameTimeoutMs: 60_000,
      }),
      e => e === stopErr,
    );
    assert.equal(captureEntered, true, '必须已进入 capture 挂起点后由 AbortSignal 打断');
    assert.equal(live.size, 0, '中止后 live 子进程集合必须清零');
    assert.deepEqual(fs.readdirSync(dir).filter(n => n.includes('.partial')), [], '中止后不得残留 .partial 文件');

    // 3b) capture 挂死且无外部中止时，frameTimeoutMs 必须触发 timeout.frame (exitCode=124)
    const ac2 = new AbortController();
    const timeoutFilm = makeMockFilm({ capture: () => new Promise(() => {}) });
    await assert.rejects(
      () => chunksMod.renderRange({
        dir: '.', query: '', w: 16, h: 16, fps: 24, chunks: [[0, 2]], workers: 1,
        intermediate: 'png', outputs: [{ kind: 'master', vf: 'format=yuv420p', args: ['-c:v', 'libx264', '-preset', 'ultrafast'] }],
        workDir: dir, openOptions: {}, firstFilm: timeoutFilm, signal: ac2.signal, live, frameTimeoutMs: 60,
      }),
      e => e instanceof RenderError && e.code === 'timeout.frame' && e.exitCode === 124,
    );
    assert.equal(live.size, 0, '超时后 live 子进程集合必须清零');
    assert.deepEqual(fs.readdirSync(dir).filter(n => n.includes('.partial')), [], '超时后不得残留 .partial 文件');
  } finally {
    await rmDir(dir);
  }
});

test('4. 负测：软件渲染退回串行（防 audio.qa 被 SwiftShader/x264 饿死）、硬件 GPU 保持并行、Python 音频默认单线程 BLAS、超时阈值零放宽', async () => {
  assert.equal(typeof buildMod.isSoftwareVideoRender, 'function', 'engine/render/build.mjs 必须导出 isSoftwareVideoRender');
  assert.equal(typeof buildMod.audioPyEnv, 'function', 'engine/render/build.mjs 必须导出 audioPyEnv');

  const root = mkTmp();
  const prevAngle = process.env.BEIMING_ANGLE;
  delete process.env.BEIMING_ANGLE;
  try {
    const filmDir = path.join(root, 'films', 'demo');
    const outRoot = path.join(root, 'out');
    const runDir = path.join(outRoot, 'r1');
    const work = path.join(runDir, 'work');
    const logs = path.join(runDir, 'logs');
    fs.mkdirSync(filmDir, { recursive: true });
    fs.mkdirSync(work, { recursive: true });
    fs.mkdirSync(logs, { recursive: true });
    fs.writeFileSync(path.join(filmDir, 'mix.py'), 'print("ok")\n');
    fs.writeFileSync(path.join(filmDir, 'film.json'), JSON.stringify({ id: 'demo', output: { width: 1920, height: 1080, fps: 24, frameCount: 24 } }));

    // 4a) 判定矩阵：probe.software=true 或 BEIMING_ANGLE=swiftshader 判软件渲染；硬件 GPU 判 false
    const cases = [
      [{ meta: { probe: { software: true } }, env: {} }, true],
      [{ meta: { probe: { software: false } }, env: { BEIMING_ANGLE: 'swiftshader' } }, true],
      [{ meta: { probe: { software: false } }, env: { BEIMING_ANGLE: 'vulkan' } }, false],
      [{ meta: {}, env: {} }, false],
    ];
    for (const [ctx, expected] of cases) {
      assert.equal(buildMod.isSoftwareVideoRender(ctx), expected);
    }

    // 4b) 软件渲染下 video.parallelWhen 必须为 false → mix -> cuecheck 先串行跑完，再跑 video
    const realVideo = buildMod.pageSteps({ kind: 'build' }).find(s => s.id === 'video');
    const trace = [];
    const ctxSw = {
      kind: 'build', opts: { noQa: true }, env: {}, meta: { probe: { software: true } },
      art: {}, steps: [], timing: {}, warnings: [], notes: [], outRoot, run: { id: 'r1', dir: runDir, work, logs },
      log: () => {}, warn: () => {}, note: () => {},
    };
    await runSteps(ctxSw, [
      { id: 'mix', title: 'mix', parallelGroup: 'audio-video', parallelBranch: 'audio', async run() { trace.push('mix:enter'); await yieldTick(); trace.push('mix:exit'); return {}; } },
      { id: 'cuecheck', title: 'cuecheck', parallelGroup: 'audio-video', parallelBranch: 'audio', async run() { trace.push('cue:enter'); await yieldTick(); trace.push('cue:exit'); return {}; } },
      { ...realVideo, key: undefined, async run() { trace.push('video:enter'); await yieldTick(); trace.push('video:exit'); return {}; } },
    ]);
    assert.deepEqual(trace, ['mix:enter', 'mix:exit', 'cue:enter', 'cue:exit', 'video:enter', 'video:exit'], '软件渲染下音频必须先串行跑完，严禁与 SwiftShader 争 CPU');
    assert.equal(ctxSw.timing.parallelSavedSeconds, undefined);

    // 4c) 硬件 GPU（probe.software=false）保持并行，不退化正常出片性能
    const ctxHw = { ...ctxSw, meta: { probe: { software: false } }, steps: [], timing: {} };
    assert.equal(realVideo.parallelWhen(ctxHw), true, '硬件 GPU 必须保留 (mix -> cuecheck) || video 并行');

    // 4d) Python 音频子进程环境默认单线程 BLAS/OpenMP，且尊重显式覆盖；mix / audio.qa / cuecheck 全部注入
    const defEnv = buildMod.audioPyEnv({ PATH: '/usr/bin' });
    for (const k of ['OMP_NUM_THREADS', 'OPENBLAS_NUM_THREADS', 'MKL_NUM_THREADS', 'NUMEXPR_NUM_THREADS']) {
      assert.equal(defEnv[k], '1', `${k} 缺省必须限制为 1`);
    }
    const customEnv = buildMod.audioPyEnv({ OPENBLAS_NUM_THREADS: '2' });
    assert.equal(customEnv.OPENBLAS_NUM_THREADS, '2', '显式 OPENBLAS_NUM_THREADS 不得被覆盖');
    assert.equal(customEnv.OMP_NUM_THREADS, '1', '未显式设置的其余 BLAS 键仍须限制为 1');

    const capturedEnvs = [];
    const ctxMix = {
      kind: 'build', opts: { noQa: false, timeout: 60, stall: 60 },
      film: { id: 'demo', dir: filmDir, pageDir: filmDir, relDir: 'films/demo', pathBase: filmDir, width: 1920, height: 1080, raw: { audio: { mode: 'script', script: 'mix.py' } }, cuecheck: { grid: 2 } },
      audio: { mode: 'script', path: path.join(filmDir, 'mix.py') },
      profile: { id: 'web-1080p24', custom: false },
      width: 1920, height: 1080, fps: 24, frames: 24, outRoot, run: { id: 'r1', dir: runDir, work, logs },
      tools: { python: 'Python 3.12' }, env: { PATH: process.env.PATH || '' },
      art: { timeline: path.join(runDir, 'timeline.json') }, meta: {}, steps: [], timing: {}, warnings: [], notes: [],
      legacy: new Legacy(path.join(work, 'legacy-backup')),
      rel: p => path.relative(root, p).split(path.sep).join('/'),
      media: { FFPROBE: () => 'ffprobe' },
      py: a => ['python3', a],
      fileHash, hashJson, hashTree,
      log: () => {}, warn: () => {}, note: () => {},
      fail: (_c, code, msg) => { throw new Error(`${code}: ${msg}`); },
      exec: async (cmd, args, o = {}) => {
        if (cmd === 'python3') capturedEnvs.push({ label: o.label, env: o.env, timeoutSec: o.timeoutSec, stallSec: o.stallSec });
        if (args.includes('engine.audio.qa')) {
          return { code: 0, stdout: JSON.stringify({ ok: true, data: { ok: true, checks: [], summary: {} } }), stderr: '' };
        }
        if (args.includes('engine.audio.cuecheck')) {
          return { code: 0, stdout: 'CUECHECK OK\n', stderr: '' };
        }
        if (cmd === 'ffprobe') {
          return { code: 0, stdout: JSON.stringify({ streams: [{ codec_type: 'audio', sample_rate: '48000', channels: 2 }], format: { duration: '1.0' } }), stderr: '' };
        }
        fs.writeFileSync(o.env.BEIMING_AUDIO_OUT, 'RIFF');
        return { code: 0, stdout: '', stderr: '' };
      },
    };
    fs.writeFileSync(path.join(runDir, 'timeline.json'), '{}');
    try {
      await buildMod.mix.run(ctxMix);
      ctxMix.art.mix = path.join(runDir, 'audio', 'mix.wav');
      await buildMod.cuecheck.run(ctxMix);
    } finally {
      ctxMix.legacy.restore();
    }
    assert.equal(capturedEnvs.length, 3, `mix.py / engine.audio.qa / cuecheck 应全部经 audioPyEnv，实得 ${capturedEnvs.length}`);
    for (const item of capturedEnvs) {
      assert.equal(item.env?.OPENBLAS_NUM_THREADS, '1', `${item.label} 必须设 OPENBLAS_NUM_THREADS=1`);
      assert.equal(item.env?.OMP_NUM_THREADS, '1', `${item.label} 必须设 OMP_NUM_THREADS=1`);
    }
    // 红线守卫：严禁放宽 engine.audio.qa 的 180s stallSec / 300s timeoutSec
    const qaCall = capturedEnvs.find(x => x.label.includes('engine.audio.qa'));
    assert.equal(qaCall.stallSec, 180, '严禁放宽 engine.audio.qa 的 180s 无输出看门狗');
    assert.equal(qaCall.timeoutSec, 300, '严禁放宽 engine.audio.qa 的 300s 超时阈值');
    const buildSrc = fs.readFileSync(path.resolve('engine/render/build.mjs'), 'utf8');
    assert.match(buildSrc, /stallSec:\s*ctx\.opts\.stall\s*\|\|\s*300/, '严禁放宽 video.mjs 的 300s 无输出看门狗');
    process.stderr.write(`[stall-abort-hardening] audio-parallel/BLAS/redline verified samples=${cases.length + capturedEnvs.length}/7\n`);
  } finally {
    if (prevAngle === undefined) delete process.env.BEIMING_ANGLE;
    else process.env.BEIMING_ANGLE = prevAngle;
    await rmDir(root);
  }
});

test('5. 并发压力负测：含中文空格路径下 6 路并发 IPC stop + 挂死 closer，零 exit 13、零残留句柄、100% 完成 defer 清理', async () => {
  const root = mkTmp();
  const cjkDir = path.join(root, '我的 片子');
  fs.mkdirSync(cjkDir, { recursive: true });
  const script = path.join(cjkDir, 'ipc-stress.mjs');
  const cliUrl = pathToFileURL(path.resolve('core/foundation/cli.mjs')).href;
  const cmdUrl = pathToFileURL(path.resolve('engine/render/lib/command.mjs')).href;
  fs.writeFileSync(script, `
import fs from 'node:fs';
import { runCli } from ${JSON.stringify(cliUrl)};
import { renderCommand } from ${JSON.stringify(cmdUrl)};

const sentinel = process.env.BM_TEST_SENTINEL;
const cmd = renderCommand({ name: 'test-ipc-stress', summary: 'concurrent ipc stop', closerTimeoutMs: 80 }, async ({ life, signal }) => {
  life.defer(() => fs.writeFileSync(sentinel, 'ok\\n'));
  const active = setInterval(() => {}, 1000);
  life.closer(() => new Promise(() => {}));
  process.send?.({ type: 'ready' });
  await new Promise((_res, rej) => {
    const onAb = () => { clearInterval(active); rej(signal.reason); };
    if (signal.aborted) return onAb();
    signal.addEventListener('abort', onAb, { once: true });
  });
  return {};
});
await runCli(cmd);
`);
  const N = 6;
  try {
    const results = await Promise.all(Array.from({ length: N }, (_, idx) => new Promise((resolve, reject) => {
      const sentinel = path.join(cjkDir, `cleaned-${idx}.txt`);
      const child = spawn(process.execPath, [script], {
        cwd: cjkDir,
        env: { ...process.env, BM_TEST_SENTINEL: sentinel },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        windowsHide: true,
      });
      let stderr = '';
      child.stderr.on('data', d => { stderr += d; });
      child.on('message', m => { if (m?.type === 'ready') child.send({ type: 'stop' }); });
      // watchdog: 并发子进程防挂死强杀看门狗，非断言尺子
      const guard = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        reject(new Error(`worker ${idx} timed out`));
      }, 15_000);
      child.once('error', e => { clearTimeout(guard); reject(e); });
      child.once('close', code => {
        clearTimeout(guard);
        resolve({ idx, code, stderr, cleaned: fs.existsSync(sentinel) });
      });
    })));
    assert.equal(results.length, N, `样本分母必须为 ${N}`);
    for (const r of results) {
      assert.equal(r.code, 143, `worker ${r.idx} 应以 143 退出，实得 ${r.code} stderr=${r.stderr}`);
      assert.equal(r.cleaned, true, `worker ${r.idx} 必须执行 defer 清理`);
      assert.doesNotMatch(r.stderr, /Detected unsettled top-level await/);
    }
    process.stderr.write(`[stall-abort-hardening] concurrent CJK-path IPC stop verified samples=${results.length}/${N}\n`);
  } finally {
    await rmDir(root);
  }
});

test('6. 对照 + 负测：QA 长历史顺序 replay 累计超单帧预算但不误杀，单步卡死必触发 timeout.frame', async () => {
  // watchdog: 驱动真实 guardFilmOp 单帧超时的模拟步骤耗时定时器，非精度断言尺子
  const delay = ms => new Promise(r => setTimeout(r, ms));
  let samples = 0;

  // 构造满足 finishPageQaChunk 契约的最小模拟 film（零浏览器依赖）
  const makeQaFilm = ({ evaluate = async () => ({ faces: [], set: [], errors: [], three: null, platesErr: null }) } = {}) => ({
    ...makeMockFilm({ evaluate }),
    origin: 'http://127.0.0.1:1',
    gpu: 'SwiftShader',
  });
  const makeRowsAndPeaks = peakFrame => {
    const row = { f: peakFrame, plates: [], contrast: [] };
    const peaks = new Map([['t1', { row, it: { id: 't1', text: '北冥', box: [0, 0, 10, 10] }, alpha: 0.5, sampled: false }]]);
    return { rows: [row], peaks };
  };

  // 6a) 正向对照：12 帧历史顺序 replay，每帧 35ms（均远低于单帧预算 200ms），累计 ~420ms > 单帧预算，不得误杀
  const acOk = new AbortController();
  const perStepTimeoutMs = 200;
  const historyFrames = 12;
  let replayedSteps = 0;
  const okFilm = makeQaFilm({
    evaluate: async fn => {
      const src = String(fn);
      if (src.includes('platesErr')) return { three: null, platesErr: null };
      return { faces: [], set: [], errors: [] };
    },
  });
  const okGuard = (fn, action) => pageMod.guardFilmOp(okFilm, fn, {
    timeoutMs: perStepTimeoutMs, signal: acOk.signal, where: 'test-chunk', action, code: 'timeout.frame',
  });
  const { rows: okRows, peaks: okPeaks } = makeRowsAndPeaks(historyFrames - 1);
  const okRes = await pageQaMod.finishPageQaChunk(okFilm, okRows, okPeaks, async () => {
    for (let step = 0; step < historyFrames; step++) {
      await pageMod.guardFilmOp(okFilm, async () => {
        // watchdog: 模拟单帧重放真实耗时（35ms < 200ms 预算），非精度断言尺子
        await delay(35);
        replayedSteps++;
      }, { timeoutMs: perStepTimeoutMs, signal: acOk.signal, where: `重放第 ${step} 帧`, action: '单帧重放', code: 'timeout.frame' });
    }
  }, { signal: acOk.signal, guardOp: okGuard });
  assert.equal(replayedSteps, historyFrames, `长历史 replay 必须完整跑完 ${historyFrames} 步不误杀`);
  assert.equal(okRes.rows.length, 1);
  assert.equal(getEventListeners(acOk.signal, 'abort').length, 0, '长历史 replay 结束后不得残留 abort 监听器');
  samples++;

  // 6b) 负测：replay 中单步卡死必须触发 timeout.frame (exitCode=124)
  const acHang = new AbortController();
  const hangFilm = makeQaFilm();
  const { rows: hRows, peaks: hPeaks } = makeRowsAndPeaks(3);
  await assert.rejects(
    () => pageQaMod.finishPageQaChunk(hangFilm, hRows, hPeaks, async () => {
      await pageMod.guardFilmOp(hangFilm, () => new Promise(() => {}), {
        timeoutMs: 40, signal: acHang.signal, where: '重放第 3 帧', action: '页面质检峰值截图', code: 'timeout.frame',
      });
    }, { signal: acHang.signal }),
    e => e instanceof RenderError && e.code === 'timeout.frame' && e.exitCode === 124,
  );
  assert.equal(getEventListeners(acHang.signal, 'abort').length, 0);
  samples++;

  // 6c) 负测：finishPageQaChunk 内 fontInventory / platesErr 读取卡死必须触发 timeout.frame (exitCode=124)
  const acFont = new AbortController();
  const hungFontFilm = makeQaFilm({ evaluate: () => new Promise(() => {}) });
  const fontGuard = (fn, action) => pageMod.guardFilmOp(hungFontFilm, fn, {
    timeoutMs: 40, signal: acFont.signal, where: 'test-chunk', action, code: 'timeout.frame',
  });
  await assert.rejects(
    () => pageQaMod.finishPageQaChunk(hungFontFilm, [{ f: 0, plates: [], contrast: [] }], new Map(), async () => {}, {
      signal: acFont.signal, guardOp: fontGuard,
    }),
    e => e instanceof RenderError && e.code === 'timeout.frame' && e.exitCode === 124,
  );
  assert.equal(getEventListeners(acFont.signal, 'abort').length, 0);
  samples++;

  // 6d) 源码契约：chunks.mjs 不得对整段 finishPageQaChunk 施加固定总 deadline，而须逐操作守卫 replayFrame 与 guardOp
  const chunksSrc = fs.readFileSync(path.resolve('engine/render/lib/chunks.mjs'), 'utf8');
  assert.doesNotMatch(chunksSrc, /guardFilmOp\([^)]*finishPageQaChunk/, '不得对整段 finishPageQaChunk 施加固定总超时');
  assert.match(chunksSrc, /finishPageQaChunk\(film,\s*pageFrames,\s*peaks,\s*revisit,\s*\{\s*\.\.\.qa\.plates,\s*signal,\s*guardOp\s*\}\)/);
  assert.match(chunksSrc, /action:\s*'页面质检峰值截图'/);
  samples++;

  assert.equal(samples, 4, `样本分母必须为 ${4}，实得 ${samples}`);
  process.stderr.write(`[stall-abort-hardening] per-op QA replay guard verified samples=${samples}/4 (historyFrames=${replayedSteps}/${historyFrames})\n`);
});

test('7. 负测 + 对照：film.capture 遵守调用方配置的 frameTimeoutMs（大于 BEIMING_FRAME_TIMEOUT 不误杀，跨请求不泄漏，真卡死仍必红）', async () => {
  // watchdog: 驱动真实 guardFilmOp 单帧超时的模拟步骤耗时定时器，非精度断言尺子
  const delay = ms => new Promise(r => setTimeout(r, ms));
  const prevEnv = process.env.BEIMING_FRAME_TIMEOUT;
  process.env.BEIMING_FRAME_TIMEOUT = '0.05'; // 50ms 默认上限
  let samples = 0;

  try {
    // 构造走同一套 page.mjs 守卫链的模拟 film（零浏览器依赖，全平台必跑）
    const makeGuardedFilm = (openOpts = {}) => {
      const base = makeMockFilm();
      const film = {
        ...base,
        capture: (format = 'png', quality = 95, onReadback = null, capOpts = {}) =>
          pageMod.guardFilmCapture(film, async () => {
            const buf = await film._rawCapture(format, quality);
            onReadback?.();
            return buf;
          }, capOpts),
        _rawCapture: async () => Buffer.from('png'),
      };
      pageMod.registerFilmCaptureDefaults(film, openOpts);
      return film;
    };

    // 7a) chunks / still / daemon 路径：renderFrame 传入 frameTimeoutMs=1500ms（大于默认 50ms），
    //     三参调用 film.capture('png', 95, onReadback) 耗时 120ms 必须成功且触发 onReadback（改前会在 50ms 误报 timeout.frame）
    const ac1 = new AbortController();
    const film1 = makeGuardedFilm({ signal: ac1.signal });
    let readbackCount = 0;
    // watchdog: 验证大于默认 50ms 预算的 120ms 慢截图在 1500ms 预算下不被误杀，非精度断言尺子
    film1._rawCapture = async () => { await delay(120); return Buffer.from('slow-ok'); };
    await pageMod.renderFrame(film1, 0, { timeoutMs: 1500, where: '第 0 帧', signal: ac1.signal });
    const out1 = await film1.capture('png', 95, () => { readbackCount++; });
    assert.equal(out1.toString(), 'slow-ok');
    assert.equal(readbackCount, 1, '成功截图必须触发 onReadback');
    assert.equal(getEventListeners(ac1.signal, 'abort').length, 0, 'capture 返回后不得残留 abort 监听器');
    samples++;

    // 7b) daemon 同实例多请求防泄漏：同一 film 上第 2 次请求未传 timeoutMs（undefined），
    //     必须回落到默认 50ms（不沿用第 1 次请求的 1500ms），真卡死必触发 timeout.frame (exit 124)
    const ac2 = new AbortController();
    film1._rawCapture = () => new Promise(() => {});
    await pageMod.renderFrame(film1, 1, { timeoutMs: undefined, where: 'daemon-req-2', signal: ac2.signal });
    await assert.rejects(
      () => film1.capture('png', 92),
      e => e instanceof RenderError && e.code === 'timeout.frame' && e.exitCode === 124 && /0\.05 秒/.test(e.message),
    );
    assert.equal(getEventListeners(ac2.signal, 'abort').length, 0);
    samples++;

    // 7c) openFilm({ frameTimeoutMs }) 路径（含 video --plan）：未传 renderFrame timeoutMs 时直接沿用 openOptions.frameTimeoutMs
    const ac3 = new AbortController();
    const film3 = makeGuardedFilm({ frameTimeoutMs: 1500, signal: ac3.signal });
    // watchdog: 验证 openFilm frameTimeoutMs=1500ms 下 120ms 慢截图不被误杀，非精度断言尺子
    film3._rawCapture = async () => { await delay(120); return Buffer.from('open-ok'); };
    await pageMod.renderFrame(film3, 0, { signal: ac3.signal });
    const out3 = await film3.capture('png');
    assert.equal(out3.toString(), 'open-ok');
    assert.equal(getEventListeners(ac3.signal, 'abort').length, 0);
    samples++;

    // 7d) 显式配置预算下仍真卡死（> 80ms）：必触发 timeout.frame (exit 124)，且报错点名配置预算 0.08 秒
    const ac4 = new AbortController();
    const film4 = makeGuardedFilm({ signal: ac4.signal });
    film4._rawCapture = () => new Promise(() => {});
    await pageMod.renderFrame(film4, 2, { timeoutMs: 80, where: '卡死帧', signal: ac4.signal });
    await assert.rejects(
      () => film4.capture('png', 95),
      e => e instanceof RenderError && e.code === 'timeout.frame' && e.exitCode === 124 && /0\.08 秒/.test(e.message) && /卡死帧/.test(e.message),
    );
    assert.equal(getEventListeners(ac4.signal, 'abort').length, 0);
    samples++;

    // 7e) 源码契约：openFilm 登记并走 guardFilmCapture，video.mjs 将 --frame-timeout 透传进 openOptions.frameTimeoutMs
    const pageSrc = fs.readFileSync(path.resolve('engine/render/page.mjs'), 'utf8');
    const videoSrc = fs.readFileSync(path.resolve('engine/render/video.mjs'), 'utf8');
    assert.match(pageSrc, /registerFilmCaptureDefaults\(/, 'openFilm 必须登记 capture 默认预算');
    assert.match(pageSrc, /guardFilmCapture\(/, 'openFilm.capture 必须通过 guardFilmCapture 遵守配置预算');
    assert.match(videoSrc, /if \(opts\['frame-timeout'\]\) openOptions\.frameTimeoutMs = opts\['frame-timeout'\] \* 1000;/, 'video.mjs 必须把 --frame-timeout 透传给 openOptions.frameTimeoutMs');
    samples++;

    assert.equal(samples, 5, `样本分母必须为 5，实得 ${samples}`);
    process.stderr.write(`[stall-abort-hardening] capture frameTimeoutMs forwarding verified samples=${samples}/5\n`);
  } finally {
    if (prevEnv === undefined) delete process.env.BEIMING_FRAME_TIMEOUT;
    else process.env.BEIMING_FRAME_TIMEOUT = prevEnv;
  }
});
