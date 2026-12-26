// CPU libvmaf 检查模块单测与真实合成视频回归测试（VMAF-NEG / CAMBI / CIEDE2000）。
// 覆盖 7 类必红/防假绿负样本、参数传递、路径转义、临时文件清理及 CLI 边界。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { CLI, tmp, cleanup, ffmpeg } from './helpers.mjs';
import {
  DEFAULT_N_SUBSAMPLE,
  DEFAULT_VMAF_MODEL,
  DEFAULT_VMAF_THRESHOLDS,
  buildFfmpegVmafArgs,
  buildVmafCliArgs,
  escapeLavfiValue,
  parseVmafReport,
  probeLibvmaf,
  runCpuLibvmaf,
  validateModelName,
} from '../../tools/qa/lib/vmaf.mjs';
import { collectVmafEvidence, runVmafCheck } from '../../tools/qa/checks/vmaf.mjs';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';

after(cleanup);
let dir;
let haveRealLibvmaf = false;
let refClip, cleanCrf20, degradedClip, colorShiftClip, mismatchClip, badClip, gradRef, gradBanding;

before(() => {
  dir = tmp();
  const f = spawnSync(process.env.FFMPEG || 'ffmpeg', ['-hide_banner', '-filters'], { encoding: 'utf8' });
  haveRealLibvmaf = f.status === 0 && /^\s*\S+\s+libvmaf\s+/m.test(f.stdout || '');
  if (haveRealLibvmaf) {
    refClip = path.join(dir, 'ref.mp4');
    cleanCrf20 = path.join(dir, 'clean-crf20.mp4');
    degradedClip = path.join(dir, 'degraded.mp4');
    colorShiftClip = path.join(dir, 'colorshift.mp4');
    mismatchClip = path.join(dir, 'mismatch.mp4');
    badClip = path.join(dir, 'corrupted.mp4');
    gradRef = path.join(dir, 'grad-ref.mp4');
    gradBanding = path.join(dir, 'grad-banding.mp4');

    ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=24:d=0.5', '-c:v', 'libx264', '-crf', '10', '-pix_fmt', 'yuv420p', refClip]);
    ffmpeg(['-i', refClip, '-c:v', 'libx264', '-crf', '20', '-pix_fmt', 'yuv420p', cleanCrf20]);
    ffmpeg(['-i', refClip, '-vf', 'gblur=sigma=6,eq=contrast=0.4', '-c:v', 'libx264', '-crf', '48', '-pix_fmt', 'yuv420p', degradedClip]);
    ffmpeg(['-i', refClip, '-vf', 'hue=h=30', '-c:v', 'libx264', '-crf', '12', '-pix_fmt', 'yuv420p', colorShiftClip]);
    ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=s=160x120:r=24:d=0.5', '-c:v', 'libx264', '-crf', '10', '-pix_fmt', 'yuv420p', mismatchClip]);
    fs.writeFileSync(badClip, 'not a valid video file payload');
    ffmpeg(['-f', 'lavfi', '-i', 'gradients=s=1280x720:r=24:d=0.25:c0=0x101820:c1=0x405060:seed=42', '-c:v', 'libx264', '-crf', '10', '-pix_fmt', 'yuv420p', gradRef]);
    ffmpeg(['-i', gradRef, '-c:v', 'libx264', '-crf', '42', '-pix_fmt', 'yuv420p', gradBanding]);
  }
});

const touch = name => {
  const p = path.join(dir, name);
  fs.writeFileSync(p, 'stub');
  return p;
};

const fakeProbe = (w = 320, h = 240, duration = 1) => async () => ({
  format: { duration: String(duration) },
  video: { width: w, height: h, duration: String(duration) },
});

const makeReport = ({ vmaf = 96, cambi = 1.2, ciede = 52 } = {}) => ({
  version: '3.2.0',
  frames: [{ frameNum: 0, metrics: { vmaf, cambi, ciede2000: ciede } }],
  pooled_metrics: {
    vmaf: { min: vmaf, max: vmaf, mean: vmaf },
    cambi: { min: cambi, max: cambi, mean: cambi },
    ciede2000: { min: ciede, max: ciede, mean: ciede },
  },
});

const fakeRunner = ({ filters = ' .. libvmaf VV->V Calculate VMAF\n', report = makeReport(), execCode = 0, execErr = '' } = {}) => {
  const calls = [];
  const runFn = async (cmd, args) => {
    calls.push({ cmd, args });
    if (args.includes('-filters')) return { code: 0, stdout: Buffer.from(filters), stderr: '' };
    if (args.includes('--version')) return { code: 1, stdout: Buffer.alloc(0), stderr: 'not found' };
    if (execCode === 0 && report !== null) {
      const lavfiIdx = args.indexOf('-lavfi');
      const m = lavfiIdx >= 0 ? /log_path='([^']+)'/.exec(args[lavfiIdx + 1]) : null;
      const outIdx = args.indexOf('--output');
      const raw = m ? m[1].replace(/\\:/g, ':') : outIdx >= 0 ? args[outIdx + 1] : null;
      if (raw) fs.writeFileSync(raw, typeof report === 'string' ? report : JSON.stringify(report), 'utf8');
    }
    return { code: execCode, stdout: Buffer.alloc(0), stderr: execErr };
  };
  return { calls, runFn };
};

test('负样本 1 & 6：缺参考/待测或仅参考可用时必红，且清理陈旧 reportPath', async () => {
  const onlyRef = touch('only-ref.mp4');
  const stale = path.join(dir, 'stale-report.json');
  fs.writeFileSync(stale, '{"stale":true}');
  const r1 = await runCpuLibvmaf({ reference: onlyRef, distorted: path.join(dir, 'missing.mp4'), reportPath: stale });
  assert.equal(r1.status, 'failed');
  assert.equal(r1.passed, false);
  assert.equal(fs.existsSync(stale), false);

  const r2 = await runCpuLibvmaf({ reference: path.join(dir, 'missing-ref.mp4'), distorted: onlyRef });
  assert.equal(r2.status, 'failed');
  assert.equal(r2.passed, false);
});

test('负样本 2：缺 vmaf/libvmaf（含仅有 GPU 版滤镜名）显式报 skipped 且 passed: null', async () => {
  const ref = touch('skip-ref.mp4');
  const dist = touch('skip-dist.mp4');
  const { runFn } = fakeRunner({ filters: ' .. libvmaf_cuda VV->V CUDA VMAF\n' });
  const p = await probeLibvmaf({ runFn, vmafBin: 'missing-vmaf-bin' });
  assert.equal(p.available, false);
  assert.equal(p.tool, null);

  const { check, evidence } = await runVmafCheck({ reference: ref, distorted: dist, runFn, vmafBin: 'missing-vmaf-bin' });
  assert.equal(evidence.status, 'skipped');
  assert.equal(evidence.vmafNeg, null);
  assert.equal(evidence.cambiMax, null);
  assert.equal(evidence.ciede2000Drift, null);
  assert.equal(evidence.passed, null);
  assert.equal(check.status, 'skipped');
  assert.equal(check.findings[0].status, 'skipped');

  // 通过 CLI 运行且指定不存在的 FFMPEG / PATH 时必须退出码 3（不假绿）
  const r = spawnSync(process.execPath, [CLI, 'vmaf', '--ref', ref, dist, '--json'], {
    encoding: 'utf8',
    env: { ...process.env, FFMPEG: path.join(dir, 'no-ffmpeg'), PATH: dir },
  });
  assert.equal(r.status, 3, r.stderr);
  const env = JSON.parse(r.stdout);
  assert.equal(env.ok, false);
  assert.equal(env.result.status, 'skipped');
  assert.equal(env.result.passed, null);
});

test('负样本 3：损坏/不可读视频或非法模型标识必红', async () => {
  const ref = touch('ok-ref.mp4');
  const dist = touch('bad-dist.mp4');
  const { runFn } = fakeRunner();
  const r = await runCpuLibvmaf({
    reference: ref, distorted: dist, runFn,
    probeFn: async file => {
      if (file === dist) throw new Error('ffprobe 读不了这个文件');
      return fakeProbe()();
    },
  });
  assert.equal(r.status, 'failed');
  assert.equal(r.passed, false);
  assert.match(r.reason, /不可读/);

  // 禁止 URL / 私有路由 / 滤镜注入
  for (const bad of ['https://example.invalid/model.json', 'vmaf;format=yuv420p', '../evil', '']) {
    assert.equal(validateModelName(bad).ok, false, bad);
  }
  assert.equal(validateModelName(DEFAULT_VMAF_MODEL).ok, true);
});

test('负样本 4：尺寸或时长不匹配必红', async () => {
  const ref = touch('dim-ref.mp4');
  const dist = touch('dim-dist.mp4');
  const { runFn } = fakeRunner();
  const dimFail = await runCpuLibvmaf({
    reference: ref, distorted: dist, runFn,
    probeFn: async file => (file === dist ? fakeProbe(640, 480)() : fakeProbe(320, 240)()),
  });
  assert.equal(dimFail.status, 'failed');
  assert.equal(dimFail.passed, false);
  assert.match(dimFail.reason, /尺寸不匹配/);

  const durFail = await runCpuLibvmaf({
    reference: ref, distorted: dist, runFn,
    probeFn: async file => (file === dist ? fakeProbe(320, 240, 2)() : fakeProbe(320, 240, 5)()),
  });
  assert.equal(durFail.status, 'failed');
  assert.equal(durFail.passed, false);
  assert.match(durFail.reason, /时长不匹配/);
});

test('负样本 5：半途失败、坏 JSON 与缺报告均彻底清理 tmpRoot 临时目录', async () => {
  const ref = touch('tmp-ref.mp4');
  const dist = touch('tmp-dist.mp4');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bmqa-vmaf-testroot-'));
  try {
    const cases = [
      fakeRunner({ execCode: 1, execErr: 'boom' }),
      fakeRunner({ report: '{not-json' }),
      fakeRunner({ report: null }),
    ];
    for (const c of cases) {
      const r = await runCpuLibvmaf({ reference: ref, distorted: dist, tmpRoot, runFn: c.runFn, probeFn: fakeProbe() });
      assert.equal(r.status, 'failed');
      assert.equal(r.passed, false);
      assert.deepEqual(fs.readdirSync(tmpRoot), []);
    }
    const throwRes = await runCpuLibvmaf({
      reference: ref, distorted: dist, tmpRoot, probeFn: fakeProbe(),
      runFn: async (_cmd, args) => {
        if (args.includes('-filters')) return { code: 0, stdout: Buffer.from(' .. libvmaf VV->V ok\n'), stderr: '' };
        throw new Error('simulated crash');
      },
    });
    assert.equal(throwRes.status, 'failed');
    assert.deepEqual(fs.readdirSync(tmpRoot), []);
  } finally {
    await fsRetryRm(tmpRoot, { recursive: true, force: true });
  }
});

test('负样本 7（模拟）：VMAF-NEG / CAMBI / CIEDE2000 任一越界必红，且断言 n_subsample=2 与 n_threads 传递', async () => {
  const ref = touch('m-ref.mp4');
  const dist = touch('m-dist.mp4');

  const okRun = fakeRunner({ report: makeReport({ vmaf: 95, cambi: 1.5, ciede: 50 }) });
  const okEv = await collectVmafEvidence({ reference: ref, distorted: dist, nThreads: 3, runFn: okRun.runFn, probeFn: fakeProbe() });
  assert.equal(okEv.status, 'measured');
  assert.equal(okEv.passed, true);
  assert.equal(okEv.nSubsample, DEFAULT_N_SUBSAMPLE);
  assert.equal(okEv.nThreads, 3);
  const lavfiArg = okRun.calls.at(-1).args[okRun.calls.at(-1).args.indexOf('-lavfi') + 1];
  assert.match(lavfiArg, /version=vmaf_v0\.6\.1neg/);
  assert.match(lavfiArg, /name=cambi\|name=ciede/);
  assert.match(lavfiArg, /n_subsample=2/);
  assert.match(lavfiArg, /n_threads=3/);
  assert.doesNotMatch(lavfiArg, /cuda/i);

  const badMetrics = [
    { report: makeReport({ vmaf: 80, cambi: 1, ciede: 50 }), re: /VMAF-NEG/ },
    { report: makeReport({ vmaf: 95, cambi: 8.5, ciede: 50 }), re: /CAMBI/ },
    { report: makeReport({ vmaf: 95, cambi: 1, ciede: 28 }), re: /CIEDE2000/ },
  ];
  for (const b of badMetrics) {
    const r = await runCpuLibvmaf({ reference: ref, distorted: dist, runFn: fakeRunner({ report: b.report }).runFn, probeFn: fakeProbe() });
    assert.equal(r.status, 'measured');
    assert.equal(r.passed, false);
    assert.match(r.issues.join('；'), b.re);
  }
});

test('工具函数：Windows 路径转义、vmaf CLI 参数数组与 parseVmafReport 严格校验', () => {
  const winPath = ['C', ':\\Users\\my dir\\a:b.json'].join('');
  assert.equal(escapeLavfiValue(winPath), 'C\\:/Users/my dir/a\\:b.json');
  const winOut = ['C', ':\\tmp\\out.json'].join('');
  const ffArgs = buildFfmpegVmafArgs({ distorted: 'd.mp4', reference: 'r.mp4', logPath: winOut, nThreads: 4, nSubsample: 2 });
  assert.ok(ffArgs.some(a => a.includes("log_path='C\\:/tmp/out.json'")));
  const cliArgs = buildVmafCliArgs({ distorted: 'd.y4m', reference: 'r.y4m', logPath: '/tmp/o.json', nThreads: 2, nSubsample: 2 });
  assert.deepEqual(cliArgs.slice(cliArgs.indexOf('--threads'), cliArgs.indexOf('--threads') + 4), ['--threads', '2', '--subsample', '2']);

  assert.equal(parseVmafReport({ pooled_metrics: {}, frames: [] }).ok, false);
  assert.equal(parseVmafReport({ pooled_metrics: { vmaf: { mean: 95 }, cambi: { max: 1 } }, frames: [{ metrics: { vmaf: 95 } }] }).ok, false);
  const ident = parseVmafReport({
    pooled_metrics: { vmaf: { mean: 99.6 }, cambi: { max: 0.3 }, ciede2000: { min: null, max: null, mean: null } },
    frames: [{ metrics: { vmaf: 99.6, cambi: 0.3, ciede2000: null } }],
  });
  assert.equal(ident.ok, true);
  assert.equal(ident.ciede2000Drift, 100);
});

test('真实 CPU libvmaf：干净样本通过，劣化/色带/色偏/尺寸不匹配/损坏必红，CLI 闭环一致', { skip: !haveRealLibvmaf && '宿主无 CPU libvmaf 滤镜' }, async () => {
  const ident = await runCpuLibvmaf({ reference: refClip, distorted: refClip, nSubsample: 2, nThreads: 2 });
  assert.equal(ident.status, 'measured');
  assert.equal(ident.passed, true);
  assert.equal(ident.tool, 'ffmpeg-libvmaf');
  assert.ok(ident.vmafNeg >= 99);
  assert.ok(ident.cambiMax <= DEFAULT_VMAF_THRESHOLDS.cambiMax);
  assert.equal(ident.ciede2000Drift, 100);

  const crf20 = await runCpuLibvmaf({ reference: refClip, distorted: cleanCrf20, nSubsample: 2, nThreads: 2 });
  assert.equal(crf20.status, 'measured');
  assert.equal(crf20.passed, true);
  assert.ok(Number.isFinite(crf20.ciede2000Drift) && crf20.ciede2000Drift >= DEFAULT_VMAF_THRESHOLDS.ciede2000Min);

  const deg = await runCpuLibvmaf({ reference: refClip, distorted: degradedClip, nSubsample: 2, nThreads: 2 });
  assert.equal(deg.status, 'measured');
  assert.equal(deg.passed, false);
  assert.match(deg.issues.join('；'), /VMAF-NEG/);

  const band = await runCpuLibvmaf({ reference: gradRef, distorted: gradBanding, nSubsample: 2, nThreads: 2 });
  assert.equal(band.status, 'measured');
  assert.equal(band.passed, false);
  assert.match(band.issues.join('；'), /CAMBI/);

  const shift = await runCpuLibvmaf({ reference: refClip, distorted: colorShiftClip, nSubsample: 2, nThreads: 2 });
  assert.equal(shift.status, 'measured');
  assert.equal(shift.passed, false);
  assert.match(shift.issues.join('；'), /CIEDE2000/);

  const mm = await runCpuLibvmaf({ reference: refClip, distorted: mismatchClip, nSubsample: 2, nThreads: 2 });
  assert.equal(mm.status, 'failed');
  assert.equal(mm.passed, false);

  const bad = await runCpuLibvmaf({ reference: refClip, distorted: badClip, nSubsample: 2, nThreads: 2 });
  assert.equal(bad.status, 'failed');
  assert.equal(bad.passed, false);

  const cliOk = spawnSync(process.execPath, [CLI, 'vmaf', '--ref', refClip, cleanCrf20, '--n-subsample', '2', '--n-threads', '2', '--json'], { encoding: 'utf8' });
  assert.equal(cliOk.status, 0, cliOk.stderr);
  assert.equal(JSON.parse(cliOk.stdout).result.passed, true);

  const cliFail = spawnSync(process.execPath, [CLI, 'vmaf', '--ref', refClip, degradedClip, '--n-subsample', '2', '--n-threads', '2', '--json'], { encoding: 'utf8' });
  assert.equal(cliFail.status, 4, cliFail.stderr);
  assert.equal(JSON.parse(cliFail.stdout).result.passed, false);

  process.stderr.write(`[real-libvmaf] ident=${JSON.stringify({ vmafNeg: ident.vmafNeg, cambiMax: ident.cambiMax, ciede2000Drift: ident.ciede2000Drift })} crf20=${JSON.stringify({ vmafNeg: crf20.vmafNeg, cambiMax: crf20.cambiMax, ciede2000Drift: crf20.ciede2000Drift })} deg=${JSON.stringify({ vmafNeg: deg.vmafNeg, cambiMax: deg.cambiMax, ciede2000Drift: deg.ciede2000Drift })} band=${JSON.stringify({ vmafNeg: band.vmafNeg, cambiMax: band.cambiMax, ciede2000Drift: band.ciede2000Drift })} shift=${JSON.stringify({ vmafNeg: shift.vmafNeg, cambiMax: shift.cambiMax, ciede2000Drift: shift.ciede2000Drift })}\n`);
});
