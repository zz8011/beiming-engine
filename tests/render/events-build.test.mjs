// 页面探测（events.mjs）与页面出片步骤（build.mjs）回归测试：
//   1. 页面缺 window.render 或违反其他契约时，events.mjs --probe 仍写出 probe.json 并以退出码 4 返回，
//      build.mjs 的 probe 步骤据此报出 exit 4（page-contract）而非误报 exit 1（probe-missing）；
//   2. events.mjs 接收 --gpu（required / any / software-ok）并透传给 openFilm，build.mjs 的 probe 步骤透传 ctx.opts.gpu，
//      使软件渲染下 --gpu software-ok 不断链，--gpu required 仍返回退出码 3；
//   3. events.mjs 接收 --fps 并写入 window.__RENDER.fps（同时供 --telemetry 采样使用），build.mjs 透传 ctx.fps，
//      使帧率自适应页面在非 24fps 终渲时通过检查，而未声明 window.FPS 的固定帧率页面仍被终渲拦截；
//   4. build.mjs 的 video.key(ctx) 纳入 engine/render/lib/patch-check.mjs，着色器补丁检查改动后不命中旧视频缓存；
//   5. events.mjs --telemetry 合入不同帧率的 window.KINEMATICS.tracks 时按目标帧率重采样并保持峰值时刻与脉冲/标记不丢失，
//      同帧率时逐项保持原数组不变。
//   node --test tests/render/events-build.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { probe as probeStep, pageSteps } from '../../engine/render/build.mjs';
import { hashJson } from '../../tools/film/lib/repo.mjs';
import { miniRepo, run } from './helpers.mjs';
import { browserOk } from '../ci/browser.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const browserSkip = !browserOk ? '没有 Playwright 浏览器（beiming setup）' : false;

function createStubEventsRepo() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-ev-build-')));
  const repo = path.join(base, 'repo');
  fs.mkdirSync(path.join(repo, 'engine/render/lib'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'films/demo'), { recursive: true });

  fs.cpSync(path.join(ROOT, 'core/foundation'), path.join(repo, 'core/foundation'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'engine/render/events.mjs'), path.join(repo, 'engine/render/events.mjs'));
  fs.copyFileSync(path.join(ROOT, 'engine/render/lib/errors.mjs'), path.join(repo, 'engine/render/lib/errors.mjs'));
  fs.copyFileSync(path.join(ROOT, 'engine/render/lib/gpu.mjs'), path.join(repo, 'engine/render/lib/gpu.mjs'));
  fs.writeFileSync(path.join(repo, 'films/demo/index.html'), '<!doctype html><title>demo</title>\n', 'utf8');

  // 轻量桩 page.mjs：复用真实的 resolveGpuPolicy / enforceGpu / isSoftwareRenderer，
  // 模拟 page.mjs 默认 contract=true 的契约校验与 window.__RENDER 注入。
  fs.writeFileSync(path.join(repo, 'engine/render/page.mjs'), `
import fs from 'node:fs';
import { RenderError } from './lib/errors.mjs';
import { resolveGpuPolicy, enforceGpu, isSoftwareRenderer } from './lib/gpu.mjs';

export const CONTRACT_VERSION = 1;
export { isSoftwareRenderer };
export async function closeServer() {}

export async function openFilm(dir, {
  w = 1920, h = 1040, query = '', render = null, gpu, contract = true,
} = {}) {
  const traceFile = process.env.STUB_TRACE;
  if (traceFile) {
    fs.writeFileSync(traceFile, JSON.stringify({ dir, w, h, query, render, gpu: gpu ?? null, contract }), 'utf8');
  }
  const policy = resolveGpuPolicy(gpu);
  const renderer = process.env.STUB_GPU || 'ANGLE (Apple, ANGLE Metal Renderer: Apple M3, Unspecified Version)';
  enforceGpu({ renderer, webgl2: true }, policy, { angle: 'swiftshader' });

  const scenario = process.env.STUB_SCENARIO || 'adaptive-fps';
  const injected = Object.freeze({
    fps: render?.fps ?? null, width: w, height: h,
    profile: render?.profile ?? null, frameCount: render?.frameCount ?? null, contract: CONTRACT_VERSION,
  });
  const win = { __RENDER: injected, DUR: 1, EV: [{ t: 0.25, cue: 'beat' }], READY: true };
  if (scenario === 'missing-render') {
    // 缺少 window.render
  } else if (scenario === 'adaptive-fps') {
    win.FPS = win.__RENDER?.fps ?? 24;
    win.render = () => {};
    win.TEXTS = () => [];
  } else if (scenario === 'fixed-24-no-declare') {
    win.render = () => {};
    win.TEXTS = () => [];
  } else if (scenario === 'bad-contract-version') {
    win.BEIMING_CONTRACT = 2;
    win.render = () => {};
    win.TEXTS = () => [];
  } else if (scenario === 'bad-texts') {
    win.render = () => {};
    win.TEXTS = 42;
  } else if (scenario === 'kinematics-30fps' || scenario === 'kinematics-30fps-no-kin-fps') {
    win.FPS = 30;
    win.render = () => {};
    win.TEXTS = () => [];
    const speed = Array.from({ length: 30 }, (_, i) => (i === 15 ? 1 : +(Math.max(0, 1 - Math.abs(i - 15) / 6) * 0.5).toFixed(5)));
    const x = Array.from({ length: 30 }, (_, i) => +((i / 30) * 2 - 1).toFixed(5));
    const contact = new Array(30).fill(0);
    contact[2] = 0.85;
    contact[15] = 0.9;
    const visible = Array.from({ length: 30 }, (_, i) => (i >= 6 && i < 24 ? 1 : 0));
    const cut = new Array(30).fill(0);
    cut[13] = 1;
    win.KINEMATICS = scenario === 'kinematics-30fps'
      ? { fps: 30, dur: 1, tracks: { hero: { speed, x, contact, visible, cut } } }
      : { tracks: { hero: { speed } } };
  } else if (scenario === 'kinematics-24fps') {
    win.FPS = 24;
    win.render = () => {};
    win.TEXTS = () => [];
    const speed = Array.from({ length: 24 }, (_, i) => (i === 12 ? 0.9876543 : +(i * 0.01).toFixed(5)));
    const contact = new Array(24).fill(0);
    contact[12] = 0.88;
    const cut = new Array(24).fill(0);
    cut[6] = 1;
    win.KINEMATICS = { fps: 24, dur: 1, tracks: { hero: { speed, contact, cut } } };
  }

  if (contract) {
    if (win.BEIMING_CONTRACT !== undefined && win.BEIMING_CONTRACT !== null && win.BEIMING_CONTRACT !== CONTRACT_VERSION) {
      throw new RenderError('contract.version', '页面约定版本不符', { exitCode: 4 });
    }
    if (typeof win.render !== 'function') {
      throw new RenderError('contract.render', 'window.render 必须是函数', { exitCode: 4 });
    }
    if (typeof win.DUR !== 'number' || !Number.isFinite(win.DUR) || win.DUR <= 0) {
      throw new RenderError('contract.dur', 'window.DUR 必须是正数', { exitCode: 4 });
    }
    if (win.TEXTS !== undefined && typeof win.TEXTS !== 'function') {
      throw new RenderError('contract.texts', 'window.TEXTS 必须是函数', { exitCode: 4 });
    }
  }

  return {
    gpu: renderer,
    check() {},
    async close() {},
    page: {
      async evaluate(fn, arg) {
        const prevWin = globalThis.window;
        const prevDoc = globalThis.document;
        globalThis.window = win;
        globalThis.document = { title: 'stub-film' };
        try {
          return await fn(arg);
        } finally {
          if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
          if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
        }
      },
    },
  };
}
`, 'utf8');

  fs.writeFileSync(path.join(repo, 'engine/render/lib/yuv.mjs'), `
export async function captureGpuFrame(_film, _t, { w, h }) {
  const buf = Buffer.alloc(Math.floor(w * h * 3 / 2), 128);
  return buf;
}
`, 'utf8');

  const eventsScript = path.join(repo, 'engine/render/events.mjs');
  const filmDir = path.join(repo, 'films/demo');
  return {
    base,
    repo,
    filmDir,
    eventsScript,
    runEvents(args, envExtra = {}) {
      const env = { ...process.env, ...envExtra };
      if (!('BEIMING_GPU' in envExtra)) delete env.BEIMING_GPU;
      return spawnSync(process.execPath, [eventsScript, ...args], { cwd: repo, env, encoding: 'utf8', timeout: 20_000 });
    },
    cleanup() {
      fs.rmSync(base, { recursive: true, force: true });
    },
  };
}

function makeProbeCtx(stub, {
  fps = 24, frames = 24, final = false, gpu = 'required',
  profileId = 'web-1080p24', telemetry = false, scenario = 'adaptive-fps',
  stubGpu = 'ANGLE (Apple, ANGLE Metal Renderer: Apple M3, Unspecified Version)',
  envExtra = {},
} = {}) {
  const runDir = path.join(stub.base, `run-${Math.random().toString(36).slice(2, 8)}`);
  const workDir = path.join(runDir, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  const warnings = [];
  const calls = [];
  const traceFile = path.join(workDir, 'stub-trace.json');

  const ctx = {
    film: { dir: stub.filmDir, pageDir: stub.filmDir, raw: telemetry ? { audio: { telemetry: true, telemetryScale: 2 } } : {} },
    run: { dir: runDir, work: workDir },
    width: 64,
    height: 64,
    fps,
    frames,
    final,
    query: '',
    profile: { id: profileId },
    opts: { gpu, renderer: 'page' },
    warnings,
    warn(code, message) { warnings.push({ code, message }); },
    fail(exitCode, code, message, hint) {
      const err = new Error(message);
      err.exitCode = exitCode;
      err.code = code;
      err.hint = hint;
      throw err;
    },
    relLog(step) { return `logs/${step}.log`; },
    async exec(_cmd, args, opts = {}) {
      const forwarded = [stub.eventsScript, ...args.slice(1)];
      calls.push({ args: [...args], opts });
      const env = {
        ...process.env,
        STUB_SCENARIO: scenario,
        STUB_GPU: stubGpu,
        STUB_TRACE: traceFile,
        ...envExtra,
      };
      if (!('BEIMING_GPU' in envExtra)) delete env.BEIMING_GPU;
      const r = spawnSync(process.execPath, forwarded, { cwd: stub.repo, env, encoding: 'utf8', timeout: 20_000 });
      const okCodes = opts.okCodes ?? [0];
      if (!okCodes.includes(r.status)) {
        const err = new Error(`子命令退出码 ${r.status}`);
        err.exitCode = 1;
        err.code = 'step-failed';
        throw err;
      }
      return { code: r.status, stdout: r.stdout, stderr: r.stderr };
    },
  };
  return { ctx, runDir, workDir, warnings, calls, traceFile };
}

test('events.mjs 与 build.mjs：缺 window.render 或页面契约不符时写出 probe.json 并返回退出码 4', async () => {
  const stub = createStubEventsRepo();
  try {
    // 1. 直接调 events.mjs --probe：缺 window.render 应传 contract:false、写出 probe.json 并以 4 退出
    const pf = path.join(stub.base, 'missing-render.probe.json');
    const trace = path.join(stub.base, 'missing-render.trace.json');
    const r = stub.runEvents([stub.filmDir, '--size', '64x64', '--probe', pf, '--no-events', '--json'], {
      STUB_SCENARIO: 'missing-render',
      STUB_TRACE: trace,
    });
    assert.equal(r.status, 4, `缺 window.render 应返回退出码 4：\nstdout=${r.stdout}\nstderr=${r.stderr}`);
    assert.ok(fs.existsSync(pf), '缺 window.render 时也必须写出 probe.json');
    const probeData = JSON.parse(fs.readFileSync(pf, 'utf8'));
    assert.equal(probeData.hasRender, false);
    assert.ok(probeData.problems.some(p => /window\.render/.test(p)), `problems 应点名 window.render：${JSON.stringify(probeData.problems)}`);
    assert.equal(JSON.parse(fs.readFileSync(trace, 'utf8')).contract, false, 'events.mjs 应传 contract: false 给 openFilm');

    // 2. 经 build.mjs probe 步骤：必须抛出 exit 4（page-contract），不能误报 exit 1（probe-missing）
    const { ctx } = makeProbeCtx(stub, { scenario: 'missing-render' });
    await assert.rejects(
      () => probeStep.run(ctx),
      err => err.exitCode === 4 && err.code === 'page-contract',
      'build.mjs probe 应保留页面契约退出码 4（page-contract），而非 probe-missing (exit 1)',
    );

    // 3. 关闭 openFilm 内置 contract 后，版本不符与非函数 TEXTS 仍写出 probe.json 并返回退出码 4
    for (const [scenario, pattern] of [
      ['bad-contract-version', /BEIMING_CONTRACT/],
      ['bad-texts', /window\.TEXTS/],
    ]) {
      const p2 = path.join(stub.base, `${scenario}.probe.json`);
      const res = stub.runEvents([stub.filmDir, '--size', '64x64', '--probe', p2, '--no-events', '--json'], {
        STUB_SCENARIO: scenario,
      });
      assert.equal(res.status, 4, `${scenario} 应退出码 4`);
      assert.ok(fs.existsSync(p2), `${scenario} 应写出 probe.json`);
      const d = JSON.parse(fs.readFileSync(p2, 'utf8'));
      assert.ok(d.problems.some(msg => pattern.test(msg)), `${scenario} 的 problems 应匹配 ${pattern}`);
    }
  } finally {
    stub.cleanup();
  }
});

test('events.mjs 与 build.mjs：--gpu software-ok 贯通，--gpu required 在软件渲染下退出码 3', async () => {
  const stub = createStubEventsRepo();
  const swiftShader = 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)';
  try {
    // 1. 直接调 events.mjs --gpu software-ok（未设 BEIMING_GPU 环境变量）：软件渲染应通过并写 probe.json
    const pf = path.join(stub.base, 'gpu-soft.probe.json');
    const trace = path.join(stub.base, 'gpu-soft.trace.json');
    const rOk = stub.runEvents([stub.filmDir, '--size', '64x64', '--gpu', 'software-ok', '--probe', pf, '--no-events', '--json'], {
      STUB_SCENARIO: 'adaptive-fps',
      STUB_GPU: swiftShader,
      STUB_TRACE: trace,
    });
    assert.equal(rOk.status, 0, `--gpu software-ok 应成功：\nstdout=${rOk.stdout}\nstderr=${rOk.stderr}`);
    assert.equal(JSON.parse(fs.readFileSync(trace, 'utf8')).gpu, 'software-ok');
    assert.equal(JSON.parse(fs.readFileSync(pf, 'utf8')).software, true);

    // 2. 直接调 events.mjs --gpu required：软件渲染应返回退出码 3
    const rReq = stub.runEvents([stub.filmDir, '--size', '64x64', '--gpu', 'required', '--no-events', '--json'], {
      STUB_SCENARIO: 'adaptive-fps',
      STUB_GPU: swiftShader,
    });
    assert.equal(rReq.status, 3, `--gpu required 遇软件渲染应退出 3：\nstdout=${rReq.stdout}\nstderr=${rReq.stderr}`);
    assert.match(JSON.parse(rReq.stdout).error.hint, /BEIMING_ANGLE.*gpucheck\.mjs/, '页面错误自己带的提示要原样转出去');

    // 3. 非法 --gpu 取值应返回退出码 2
    const rBad = stub.runEvents([stub.filmDir, '--size', '64x64', '--gpu', 'maybe', '--no-events', '--json']);
    assert.equal(rBad.status, 2, '非法 --gpu 应退出码 2');

    // 4. 经 build.mjs probe 步骤（未设 BEIMING_GPU，仅传 ctx.opts.gpu = 'software-ok'）：应透传 --gpu 并成功告警
    const soft = makeProbeCtx(stub, { gpu: 'software-ok', stubGpu: swiftShader, scenario: 'adaptive-fps' });
    const meta = await probeStep.run(soft.ctx);
    assert.ok(soft.calls[0].args.includes('--gpu') && soft.calls[0].args[soft.calls[0].args.indexOf('--gpu') + 1] === 'software-ok',
      `build.mjs 应向 events.mjs 透传 --gpu software-ok，实际参数：${JSON.stringify(soft.calls[0].args)}`);
    assert.equal(meta.software, true);
    assert.ok(soft.warnings.some(w => w.code === 'software-render'), '软件渲染应记录 software-render 警告');

    // 5. 经 build.mjs probe 步骤（ctx.opts.gpu = 'required'，遇软件渲染）：应返回退出码 3（software-render），而非 exit 1
    const req = makeProbeCtx(stub, { gpu: 'required', stubGpu: swiftShader, scenario: 'adaptive-fps' });
    await assert.rejects(
      () => probeStep.run(req.ctx),
      err => err.exitCode === 3 && err.code === 'software-render',
      'build.mjs --gpu required 遇软件渲染应以退出码 3 失败',
    );
  } finally {
    stub.cleanup();
  }
});

test('events.mjs 与 build.mjs：--fps 写入 render.fps，非 24fps 自适应页面终渲通过，默认 24fps 行为不变', async () => {
  const stub = createStubEventsRepo();
  try {
    // 1. 直接调 events.mjs --fps 30：向 openFilm 传 render.fps=30，自适应页面声明 window.FPS=30
    const pf30 = path.join(stub.base, 'fps30.probe.json');
    const trace30 = path.join(stub.base, 'fps30.trace.json');
    const r30 = stub.runEvents([stub.filmDir, '--size', '64x64', '--fps', '30', '--probe', pf30, '--no-events', '--json'], {
      STUB_SCENARIO: 'adaptive-fps',
      STUB_TRACE: trace30,
    });
    assert.equal(r30.status, 0, `--fps 30 应成功：\nstdout=${r30.stdout}\nstderr=${r30.stderr}`);
    assert.equal(JSON.parse(fs.readFileSync(trace30, 'utf8')).render?.fps, 30);
    const p30 = JSON.parse(fs.readFileSync(pf30, 'utf8'));
    assert.equal(p30.fpsDeclared, 30);
    assert.equal(p30.renderFps, 30);

    // 2. 不传 --fps 时保持原有默认行为：render 为 null，自适应页面退回 24
    const pfDef = path.join(stub.base, 'fps-def.probe.json');
    const traceDef = path.join(stub.base, 'fps-def.trace.json');
    const rDef = stub.runEvents([stub.filmDir, '--size', '64x64', '--probe', pfDef, '--no-events', '--json'], {
      STUB_SCENARIO: 'adaptive-fps',
      STUB_TRACE: traceDef,
    });
    assert.equal(rDef.status, 0);
    assert.equal(JSON.parse(fs.readFileSync(traceDef, 'utf8')).render, null);
    assert.equal(JSON.parse(fs.readFileSync(pfDef, 'utf8')).renderFps, 24);

    // 3. 非正数 --fps 应报用法错误（退出码 2）
    assert.equal(stub.runEvents([stub.filmDir, '--size', '64x64', '--fps', '0', '--no-events', '--json']).status, 2);
    assert.equal(stub.runEvents([stub.filmDir, '--size', '64x64', '--fps', '-12', '--no-events', '--json']).status, 2);

    // 4. --telemetry 在指定 --fps 30 时按 30fps 采样；未指定 --fps 时保持 24fps 采样
    const outTel30 = path.join(stub.base, 'tel-30');
    const pfTel30 = path.join(stub.base, 'tel-30.probe.json');
    const rTel30 = stub.runEvents([stub.filmDir, '--size', '64x64', '--fps', '30', '--telemetry', '--telemetry-scale', '2', '--out', outTel30, '--probe', pfTel30, '--json'], {
      STUB_SCENARIO: 'fixed-24-no-declare',
    });
    assert.equal(rTel30.status, 0, `--telemetry --fps 30 应成功：\n${rTel30.stderr}`);
    const kin30 = JSON.parse(fs.readFileSync(path.join(outTel30, 'kinematics.json'), 'utf8'));
    assert.equal(kin30.fps, 30);
    assert.equal(kin30.tracks.screen.luma.length, 30);
    assert.equal(JSON.parse(fs.readFileSync(pfTel30, 'utf8')).renderFps, 24, '未声明 window.FPS 的页面 renderFps 仍按 24 核对');

    const outTelDef = path.join(stub.base, 'tel-def');
    const rTelDef = stub.runEvents([stub.filmDir, '--size', '64x64', '--telemetry', '--telemetry-scale', '2', '--out', outTelDef, '--json'], {
      STUB_SCENARIO: 'fixed-24-no-declare',
    });
    assert.equal(rTelDef.status, 0);
    const kinDef = JSON.parse(fs.readFileSync(path.join(outTelDef, 'kinematics.json'), 'utf8'));
    assert.equal(kinDef.fps, 24);
    assert.equal(kinDef.tracks.screen.luma.length, 24);

    // 5. 经 build.mjs probe 步骤：30fps 终渲（final: true）+ 自适应页面应通过（不再因未传 render.fps 退出 4）
    const fin30 = makeProbeCtx(stub, {
      fps: 30, frames: 30, final: true, profileId: 'vertical-1080x1920-30', scenario: 'adaptive-fps',
    });
    const res30 = await probeStep.run(fin30.ctx);
    assert.ok(fin30.calls[0].args.includes('--fps') && fin30.calls[0].args[fin30.calls[0].args.indexOf('--fps') + 1] === '30',
      `build.mjs 应向 events.mjs 透传 --fps 30，实际参数：${JSON.stringify(fin30.calls[0].args)}`);
    assert.equal(res30.pageFps, 30);
    assert.equal(res30.fpsDeclared, 30);
    assert.equal(res30.anyFps, false);

    // 6. 经 build.mjs probe 步骤：30fps 终渲 + 未声明 window.FPS 的固定页面仍应被退出码 4（page-fps）拦截
    const finFixed = makeProbeCtx(stub, {
      fps: 30, frames: 30, final: true, profileId: 'vertical-1080x1920-30', scenario: 'fixed-24-no-declare',
    });
    await assert.rejects(
      () => probeStep.run(finFixed.ctx),
      err => err.exitCode === 4 && err.code === 'page-fps',
      '未声明 window.FPS 的页面在非 24fps 终渲仍应退出 4（page-fps）',
    );
  } finally {
    stub.cleanup();
  }
});

test('events.mjs --telemetry：合入异帧率 KINEMATICS.tracks 按目标帧率重采样且峰值不错拍，同帧率逐项不变', () => {
  const stub = createStubEventsRepo();
  const argMax = arr => arr.reduce((best, v, i) => (v > arr[best] ? i : best), 0);
  try {
    // 1. 30 fps 轨迹（峰值在 0.5s 即第 15 帧）在 24 fps 遥测下应重采样到 24 帧，峰值仍在 0.5s（第 12 帧），而非 0.625s（第 15 帧）
    const out30To24 = path.join(stub.base, 'kin-30-to-24');
    const r30To24 = stub.runEvents([stub.filmDir, '--size', '64x64', '--fps', '24', '--telemetry', '--telemetry-scale', '2', '--out', out30To24, '--json'], {
      STUB_SCENARIO: 'kinematics-30fps',
    });
    assert.equal(r30To24.status, 0, `30→24 遥测应成功：\nstdout=${r30To24.stdout}\nstderr=${r30To24.stderr}`);
    const kin24 = JSON.parse(fs.readFileSync(path.join(out30To24, 'kinematics.json'), 'utf8'));
    assert.equal(kin24.fps, 24);
    const hero24 = kin24.tracks.hero;
    assert.equal(hero24.speed.length, 24, '30 fps 轨迹按 24 fps 合并后长度应为 24');
    const peakFrame24 = argMax(hero24.speed);
    assert.equal(peakFrame24, 12, `0.5s 峰值在 24 fps 下应落在第 12 帧（0.5s），实际第 ${peakFrame24} 帧（${peakFrame24 / 24}s）`);
    assert.equal(peakFrame24 / kin24.fps, 0.5);
    assert.equal(hero24.speed[12], 1);
    // 连续位置通道：0.5s 处取值保持一致
    assert.equal(hero24.x.length, 24);
    assert.equal(hero24.x[0], -1);
    assert.equal(hero24.x[12], 0);
    // 脉冲通道：0.5s 峰值与非整倍帧位（第 2 帧 @30fps）单帧撞击峰均保留原强度，不被线性插值削平
    assert.equal(hero24.contact.length, 24);
    assert.equal(hero24.contact[12], 0.9);
    assert.equal(hero24.contact[2], 0.85);
    // 切点标记：非整倍帧位（第 13 帧 @30fps → 第 10 帧 @24fps）保持为 1，不因插值降到 0.5 丢失
    assert.equal(hero24.cut.length, 24);
    assert.equal(hero24.cut[10], 1);
    assert.equal(hero24.cut.filter(v => v > 0.5).length, 1);
    // 可见性状态掩码：保持 0/1 二值且起止时刻与 [0.2s, 0.8s) 对齐
    assert.equal(hero24.visible.length, 24);
    assert.ok(hero24.visible.every(v => v === 0 || v === 1), 'visible 重采样后应保持 0/1 二值');
    assert.equal(hero24.visible[4], 0);
    assert.equal(hero24.visible[5], 1);
    assert.equal(hero24.visible[18], 1);
    assert.equal(hero24.visible[19], 0);

    // 2. 同帧率（24 fps 轨迹 + 24 fps 出片）：原数组逐项不变（不做插值或舍入改写）
    const out24Same = path.join(stub.base, 'kin-24-same');
    const r24Same = stub.runEvents([stub.filmDir, '--size', '64x64', '--fps', '24', '--telemetry', '--telemetry-scale', '2', '--out', out24Same, '--json'], {
      STUB_SCENARIO: 'kinematics-24fps',
    });
    assert.equal(r24Same.status, 0);
    const kin24Same = JSON.parse(fs.readFileSync(path.join(out24Same, 'kinematics.json'), 'utf8'));
    const expected24Speed = Array.from({ length: 24 }, (_, i) => (i === 12 ? 0.9876543 : +(i * 0.01).toFixed(5)));
    assert.deepEqual(kin24Same.tracks.hero.speed, expected24Speed, '同帧率时连续通道应逐项保持原样');
    assert.equal(kin24Same.tracks.hero.contact[12], 0.88);
    assert.equal(kin24Same.tracks.hero.cut[6], 1);

    // 3. 升采样（24 fps 轨迹 + 30 fps 出片）：0.5s 峰值对齐到第 15 帧，切点不重复分裂
    const out24To30 = path.join(stub.base, 'kin-24-to-30');
    const r24To30 = stub.runEvents([stub.filmDir, '--size', '64x64', '--fps', '30', '--telemetry', '--telemetry-scale', '2', '--out', out24To30, '--json'], {
      STUB_SCENARIO: 'kinematics-24fps',
    });
    assert.equal(r24To30.status, 0);
    const kin30Up = JSON.parse(fs.readFileSync(path.join(out24To30, 'kinematics.json'), 'utf8'));
    assert.equal(kin30Up.fps, 30);
    assert.equal(kin30Up.tracks.hero.speed.length, 30);
    assert.equal(argMax(kin30Up.tracks.hero.speed), 15);
    assert.equal(kin30Up.tracks.hero.contact[15], 0.88);
    assert.equal(kin30Up.tracks.hero.cut.filter(v => v > 0.5).length, 1, '升采样时单帧切点不应被复制成多帧');
    assert.equal(kin30Up.tracks.hero.cut[8], 1);

    // 4. KINEMATICS 未显式写 fps 时，以页面声明的 window.FPS 作为源帧率重采样
    const outNoKinFps = path.join(stub.base, 'kin-30-no-fps');
    const rNoKinFps = stub.runEvents([stub.filmDir, '--size', '64x64', '--fps', '24', '--telemetry', '--telemetry-scale', '2', '--out', outNoKinFps, '--json'], {
      STUB_SCENARIO: 'kinematics-30fps-no-kin-fps',
    });
    assert.equal(rNoKinFps.status, 0);
    const kinNoFps = JSON.parse(fs.readFileSync(path.join(outNoKinFps, 'kinematics.json'), 'utf8'));
    assert.equal(kinNoFps.tracks.hero.speed.length, 24);
    assert.equal(argMax(kinNoFps.tracks.hero.speed), 12);
  } finally {
    stub.cleanup();
  }
});

test('build.mjs video.key：修改 engine/render/lib/patch-check.mjs 后视频缓存键必须变化，改缓存键外文件不变', () => {
  const videoStep = pageSteps({ kind: 'build' }).find(s => s.id === 'video');
  assert.ok(videoStep && typeof videoStep.key === 'function', 'pageSteps 应包含 video 步骤及 key 函数');

  const patchCheckAbs = path.resolve(ROOT, 'engine/render/lib/patch-check.mjs');
  const unrelatedAbs = path.resolve(ROOT, 'engine/render/lib/usage.mjs');
  assert.ok(fs.existsSync(patchCheckAbs), 'engine/render/lib/patch-check.mjs 应存在');

  const makeCtx = overrides => ({
    film: { dir: path.join(ROOT, 'films/demo'), pageDir: path.join(ROOT, 'films/demo'), fps: 24 },
    opts: { renderer: 'page', workers: 4, gpu: 'required' },
    profile: { id: 'web-1080p24', custom: false, sizeOverride: false, width: 1920, height: 1080, fps: 24 },
    width: 1920,
    height: 1080,
    fps: 24,
    anyFps: false,
    query: '',
    tools: { playwright: '1.0.0', browser: 'chromium', ffmpeg: '7.0' },
    supports: () => true,
    hashTree: () => 'tree-hash',
    hashJson,
    fileHash: p => overrides[path.resolve(p)] ?? `hash:${path.relative(ROOT, p).split(path.sep).join('/')}`,
  });

  const kBase = videoStep.key(makeCtx({ [patchCheckAbs]: 'patch-v1', [unrelatedAbs]: 'unrelated-v1' }));
  const kPatchChanged = videoStep.key(makeCtx({ [patchCheckAbs]: 'patch-v2', [unrelatedAbs]: 'unrelated-v1' }));
  const kSame = videoStep.key(makeCtx({ [patchCheckAbs]: 'patch-v1', [unrelatedAbs]: 'unrelated-v1' }));
  const kUnrelatedChanged = videoStep.key(makeCtx({ [patchCheckAbs]: 'patch-v1', [unrelatedAbs]: 'unrelated-v2' }));

  assert.notEqual(kBase, kPatchChanged, '修改 engine/render/lib/patch-check.mjs 后 video.key 必须变化');
  assert.equal(kBase, kSame, '输入不变时 video.key 必须稳定');
  assert.equal(kBase, kUnrelatedChanged, '修改缓存键外的 usage.mjs 不应使视频缓存失效');
});

test('真浏览器端到端：缺 window.render 写 probe.json 并退出 4；--fps 30 --gpu software-ok 生效', { skip: browserSkip, timeout: 60_000 }, async () => {
  const m = miniRepo(null, 'events-e2e');
  try {
    fs.mkdirSync(m.film, { recursive: true });
    // 1. 缺 window.render
    fs.writeFileSync(path.join(m.film, 'index.html'), [
      '<!doctype html><html><head><meta charset="utf-8"><title>missing-render</title></head><body>',
      '<script>window.DUR = 1; window.EV = []; window.READY = true;</script>',
      '</body></html>',
    ].join('\n'), 'utf8');
    const pfMiss = path.join(m.base, 'miss.probe.json');
    const rMiss = await run(m.script('events.mjs'), [m.film, '--size', '64x64', '--gpu', 'software-ok', '--probe', pfMiss, '--no-events', '--json'], { cwd: m.repo, timeout: 45_000 });
    assert.equal(rMiss.code, 4, `缺 window.render 应退出 4：\n${rMiss.log}`);
    assert.deepEqual(rMiss.leftovers, [], '退出后不应残留浏览器进程');
    assert.ok(fs.existsSync(pfMiss), '缺 window.render 应写出 probe.json');
    assert.equal(JSON.parse(fs.readFileSync(pfMiss, 'utf8')).hasRender, false);

    // 2. 自适应帧率 + --fps 30
    fs.writeFileSync(path.join(m.film, 'index.html'), [
      '<!doctype html><html><head><meta charset="utf-8"><title>adaptive-30</title></head><body>',
      '<script>window.FPS = window.__RENDER?.fps ?? 24; window.DUR = 1; window.EV = []; window.render = () => {}; window.READY = true;</script>',
      '</body></html>',
    ].join('\n'), 'utf8');
    const pf30 = path.join(m.base, 'fps30.probe.json');
    const r30 = await run(m.script('events.mjs'), [m.film, '--size', '64x64', '--fps', '30', '--gpu', 'software-ok', '--probe', pf30, '--no-events', '--json'], { cwd: m.repo, timeout: 45_000 });
    assert.equal(r30.code, 0, `自适应帧率 --fps 30 应成功：\n${r30.log}`);
    assert.deepEqual(r30.leftovers, [], '退出后不应残留浏览器进程');
    const d30 = JSON.parse(fs.readFileSync(pf30, 'utf8'));
    assert.equal(d30.fpsDeclared, 30);
    assert.equal(d30.renderFps, 30);
  } finally {
    m.cleanup();
  }
});
