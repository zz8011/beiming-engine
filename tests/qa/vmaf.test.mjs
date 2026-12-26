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
function detectRealLibvmaf(ffmpegBin = process.env.FFMPEG || 'ffmpeg', spawnFn = spawnSync) {
  const f = spawnFn(ffmpegBin, ['-hide_banner', '-filters'], { encoding: 'utf8' });
  return f.status === 0 && /^\s*\S+\s+libvmaf\s+/m.test(f.stdout || '');
}
const haveRealLibvmaf = detectRealLibvmaf();
let refClip, cleanCrf20, degradedClip, colorShiftClip, mismatchClip, badClip, gradRef, gradBanding;
let refLongClip, fpsHalfClip, truncMaskedClip, corruptMdatClip;

before(() => {
  dir = tmp();
  if (haveRealLibvmaf) {
    refClip = path.join(dir, 'ref.mp4');
    cleanCrf20 = path.join(dir, 'clean-crf20.mp4');
    degradedClip = path.join(dir, 'degraded.mp4');
    colorShiftClip = path.join(dir, 'colorshift.mp4');
    mismatchClip = path.join(dir, 'mismatch.mp4');
    badClip = path.join(dir, 'corrupted.mp4');
    gradRef = path.join(dir, 'grad-ref.mp4');
    gradBanding = path.join(dir, 'grad-banding.mp4');
    refLongClip = path.join(dir, 'ref-long.mp4');
    fpsHalfClip = path.join(dir, 'fps-half.mp4');
    truncMaskedClip = path.join(dir, 'trunc-masked.mp4');
    corruptMdatClip = path.join(dir, 'corrupt-mdat.mp4');

    ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=24:d=0.5', '-c:v', 'libx264', '-crf', '10', '-pix_fmt', 'yuv420p', refClip]);
    ffmpeg(['-i', refClip, '-c:v', 'libx264', '-crf', '20', '-pix_fmt', 'yuv420p', cleanCrf20]);
    ffmpeg(['-i', refClip, '-vf', 'gblur=sigma=6,eq=contrast=0.4', '-c:v', 'libx264', '-crf', '48', '-pix_fmt', 'yuv420p', degradedClip]);
    ffmpeg(['-i', refClip, '-vf', 'hue=h=30', '-c:v', 'libx264', '-crf', '12', '-pix_fmt', 'yuv420p', colorShiftClip]);
    ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=s=160x120:r=24:d=0.5', '-c:v', 'libx264', '-crf', '10', '-pix_fmt', 'yuv420p', mismatchClip]);
    fs.writeFileSync(badClip, 'not a valid video file payload');
    ffmpeg(['-f', 'lavfi', '-i', 'gradients=s=1280x720:r=24:d=0.25:c0=0x101820:c1=0x405060:seed=42', '-c:v', 'libx264', '-crf', '10', '-pix_fmt', 'yuv420p', gradRef]);
    ffmpeg(['-i', gradRef, '-c:v', 'libx264', '-crf', '42', '-pix_fmt', 'yuv420p', gradBanding]);

    // 帧率减半负样本（24fps vs 12fps）
    ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=12:d=0.5', '-c:v', 'libx264', '-crf', '10', '-pix_fmt', 'yuv420p', fpsHalfClip]);
    // 视频流截断负样本（0.6s/14 帧 vs 参考 1.0s/24 帧），音轨拉满 1.0s 以验证容器时长不掩盖视频流截断
    ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=24:d=1.0', '-c:v', 'libx264', '-crf', '10', '-pix_fmt', 'yuv420p', refLongClip]);
    ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=24:d=0.6', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1.0',
      '-c:v', 'libx264', '-crf', '10', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', truncMaskedClip]);
    // 容器完好但 mdat 比特流损坏负样本（Invalid NAL unit size 类），-xerror 必须非 0 退出 fail-closed
    fs.copyFileSync(cleanCrf20, corruptMdatClip);
    {
      const buf = fs.readFileSync(corruptMdatClip);
      const mdat = buf.indexOf(Buffer.from('mdat'));
      assert.ok(mdat > 0 && mdat + 2048 < buf.length, '夹具应找到 mdat 且留有足够负载可破坏');
      for (let i = mdat + 64; i < mdat + 2048; i++) buf[i] ^= 0xff;
      fs.writeFileSync(corruptMdatClip, buf);
    }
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

const unescapeLavfi = s => s.replace(/'\\\\\\''/g, "'").replace(/\\:/g, ':');

const makeY4m = (w, h, frames) => {
  const frame = Buffer.concat([Buffer.from('FRAME\n'), Buffer.alloc(w * h * 1.5)]);
  return Buffer.concat([Buffer.from(`YUV4MPEG2 W${w} H${h} F24:1 Ip C420jpeg\n`), ...Array(frames).fill(frame)]);
};

const fakeRunner = ({ filters = ' .. libvmaf VV->V Calculate VMAF\n', report = makeReport(), execCode = 0, execErr = '', probeOk = true, vmafCliOk = false } = {}) => {
  const calls = [];
  const runFn = async (cmd, args) => {
    calls.push({ cmd, args });
    if (args.includes('-filters')) return { code: 0, stdout: Buffer.from(filters), stderr: '' };
    if (args.includes('-show_format')) {
      return probeOk
        ? { code: 0, stdout: Buffer.from(JSON.stringify({ format: { duration: '1' }, streams: [{ codec_type: 'video', width: 320, height: 240, duration: '1' }] })), stderr: '' }
        : { code: 1, stdout: Buffer.alloc(0), stderr: 'probe failed' };
    }
    if (args.includes('--version')) return { code: vmafCliOk ? 0 : 1, stdout: Buffer.alloc(0), stderr: vmafCliOk ? '' : 'not found' };
    if (execCode === 0 && report !== null) {
      const lavfiIdx = args.indexOf('-lavfi');
      const m = lavfiIdx >= 0 ? /log_path='((?:[^']|'\\\\\\'')*)'/.exec(args[lavfiIdx + 1]) : null;
      const outIdx = args.indexOf('--output');
      const raw = m ? unescapeLavfi(m[1]) : outIdx >= 0 ? args[outIdx + 1] : null;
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

test('工具函数：Windows 与单引号路径转义、vmaf CLI 参数数组与 parseVmafReport 混合样本校验', async () => {
  const winPath = ['C', ':\\Users\\my dir\\a:b.json'].join('');
  assert.equal(escapeLavfiValue(winPath), 'C\\:/Users/my dir/a\\:b.json');
  assert.equal(escapeLavfiValue("/tmp/O'Connor/report.json"), "/tmp/O'\\\\\\''Connor/report.json");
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

  // 混合相同帧（CIEDE2000=∞ -> null）与有限差异帧：不误判为失败，取最差有限分防色偏遮蔽
  const mixedOk = parseVmafReport({
    pooled_metrics: { vmaf: { mean: 98 }, cambi: { max: 0.5 }, ciede2000: { min: 48.2, max: null, mean: null, harmonic_mean: 75 } },
    frames: [{ metrics: { vmaf: 100, cambi: 0, ciede2000: null } }, { metrics: { vmaf: 96, cambi: 0.5, ciede2000: 48.2 } }],
  });
  assert.equal(mixedOk.ok, true);
  assert.equal(mixedOk.ciede2000Drift, 48.2);
  const mixedBad = parseVmafReport({
    pooled_metrics: { vmaf: { mean: 98 }, cambi: { max: 0.5 }, ciede2000: { min: 24.5, max: null, mean: null } },
    frames: [{ metrics: { vmaf: 100, cambi: 0, ciede2000: null } }, { metrics: { vmaf: 96, cambi: 0.5, ciede2000: 24.5 } }],
  });
  assert.equal(mixedBad.ok, true);
  assert.equal(mixedBad.ciede2000Drift, 24.5);
  assert.equal(parseVmafReport({
    pooled_metrics: { vmaf: { mean: 98 }, cambi: { max: 0.5 }, ciede2000: { min: null, max: null, mean: null } },
    frames: [{ metrics: { vmaf: 100, cambi: 0, ciede2000: null } }, { metrics: { vmaf: 96, cambi: 0.5, ciede2000: 48.2 } }],
  }).ok, false);
  assert.equal(parseVmafReport({
    pooled_metrics: { vmaf: { mean: 98 }, cambi: { max: 0.5 }, ciede2000: { min: 48.2, max: 48.2, mean: null } },
    frames: [{ metrics: { vmaf: 96, cambi: 0.5, ciede2000: 48.2 } }],
  }).ok, false);

  // 可用性门控同步求值：不锁死为 skip
  assert.equal(detectRealLibvmaf('fake', () => ({ status: 0, stdout: ' .. libvmaf VV->V ok\n' })), true);
  assert.equal(detectRealLibvmaf('fake', () => ({ status: 0, stdout: ' .. libvmaf_cuda VV->V cuda\n' })), false);

  // 自定义 ffprobeBin 必须被实际调用
  const ref = touch('fp-ref.mp4'), dist = touch('fp-dist.mp4');
  const custom = fakeRunner();
  const fpRes = await runCpuLibvmaf({ reference: ref, distorted: dist, ffprobeBin: '/custom/bin/ffprobe-x', runFn: custom.runFn });
  assert.equal(fpRes.status, 'measured');
  assert.ok(custom.calls.some(c => c.cmd === '/custom/bin/ffprobe-x' && c.args.includes('-show_format')));

  // tmpRoot 含单引号路径（O'Connor）模拟端到端执行与清理
  const qRoot = path.join(dir, "O'Connor");
  fs.mkdirSync(qRoot, { recursive: true });
  const qRun = fakeRunner();
  const qRes = await runCpuLibvmaf({ reference: ref, distorted: dist, tmpRoot: qRoot, runFn: qRun.runFn, probeFn: fakeProbe() });
  assert.equal(qRes.status, 'measured');
  assert.deepEqual(fs.readdirSync(qRoot), []);
});

test('standalone vmaf CLI fallback：.yuv 强制宽高透传、.y4m 截断/ended before/帧数不足必红', async () => {
  const y4m4 = path.join(dir, 'full-4.y4m'), y4m2 = path.join(dir, 'trunc-2.y4m'), y4m4b = path.join(dir, 'full-4b.y4m');
  fs.writeFileSync(y4m4, makeY4m(4, 4, 4));
  fs.writeFileSync(y4m4b, makeY4m(4, 4, 4));
  fs.writeFileSync(y4m2, makeY4m(4, 4, 2));

  const cliOpts = { filters: '', vmafCliOk: true };
  // 截断 .y4m 帧数不一致必红
  const trunc = await runCpuLibvmaf({ reference: y4m4, distorted: y4m2, runFn: fakeRunner(cliOpts).runFn });
  assert.equal(trunc.status, 'failed');
  assert.equal(trunc.passed, false);
  assert.match(trunc.reason, /帧数不匹配/);

  // 即使报告 exit 0，stderr 含 ended before 必红
  const eb = fakeRunner({ ...cliOpts, execErr: 'reference ended before distorted' });
  const ebRes = await runCpuLibvmaf({ reference: y4m4, distorted: y4m4b, runFn: eb.runFn });
  assert.equal(ebRes.status, 'failed');
  assert.match(ebRes.reason, /ended before/);

  // 采样帧数不足（4 帧 nSubsample=2 期望 2 帧，实际仅 1 帧）必红
  const shortRep = fakeRunner({ ...cliOpts, report: makeReport() });
  const shortRes = await runCpuLibvmaf({ reference: y4m4, distorted: y4m4b, nSubsample: 2, runFn: shortRep.runFn });
  assert.equal(shortRes.status, 'failed');
  assert.match(shortRes.reason, /采样帧数不足/);

  // .yuv 缺 width/height 必红；传入合法宽高后 argv 含 --width/--height 并通过
  const yuvRef = path.join(dir, 'ref.yuv'), yuvDist = path.join(dir, 'dist.yuv');
  fs.writeFileSync(yuvRef, Buffer.alloc(4 * 4 * 1.5 * 2));
  fs.writeFileSync(yuvDist, Buffer.alloc(4 * 4 * 1.5 * 2));
  const missDims = await runCpuLibvmaf({ reference: yuvRef, distorted: yuvDist, runFn: fakeRunner(cliOpts).runFn });
  assert.equal(missDims.status, 'failed');
  assert.match(missDims.reason, /width 与 height/);

  const twoFrames = { ...makeReport(), frames: [{ frameNum: 0, metrics: { vmaf: 96, cambi: 1, ciede2000: 50 } }, { frameNum: 1, metrics: { vmaf: 96, cambi: 1, ciede2000: 50 } }] };
  const yuvOk = fakeRunner({ ...cliOpts, report: twoFrames });
  const yuvRes = await runCpuLibvmaf({ reference: yuvRef, distorted: yuvDist, width: 4, height: 4, pixelFormat: '420p', bitdepth: 8, nSubsample: 1, runFn: yuvOk.runFn });
  assert.equal(yuvRes.status, 'measured');
  assert.equal(yuvRes.passed, true);
  const vmafArgs = yuvOk.calls.at(-1).args;
  assert.deepEqual(vmafArgs.slice(vmafArgs.indexOf('--width'), vmafArgs.indexOf('--width') + 4), ['--width', '4', '--height', '4']);
});

test('真实 CPU libvmaf：干净样本通过，劣化/色带/色偏/尺寸不匹配/损坏/单引号 tmpRoot 必红或闭环一致', async (t) => {
  if (!haveRealLibvmaf) { t.skip('宿主无 CPU libvmaf 滤镜'); return; }
  const qRoot = path.join(dir, "O'Connor");
  fs.mkdirSync(qRoot, { recursive: true });
  const ident = await runCpuLibvmaf({ reference: refClip, distorted: refClip, nSubsample: 2, nThreads: 2, tmpRoot: qRoot });
  assert.deepEqual(fs.readdirSync(qRoot), []);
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

test('ffmpeg libvmaf 参数含全局 -xerror（置于输入前，损坏比特流 fail-closed）', () => {
  const args = buildFfmpegVmafArgs({ distorted: 'd.mp4', reference: 'r.mp4', logPath: '/tmp/r.json', nThreads: 2, nSubsample: 2 });
  assert.ok(args.includes('-xerror'), '缺少 -xerror');
  assert.ok(args.indexOf('-xerror') < args.indexOf('-i'), '-xerror 必须是输入前的全局选项');
});

test('真实负样本：损坏 mdat / 帧率减半 / 截断缺帧（音轨掩盖）全部 fail-closed 必红', async (t) => {
  if (!haveRealLibvmaf) { t.skip('宿主无 CPU libvmaf 滤镜'); return; }
  // 容器完好、mdat 比特流损坏：-xerror 使 ffmpeg 解码错误非 0 退出，绝不 passed: true
  const corrupt = await runCpuLibvmaf({ reference: refClip, distorted: corruptMdatClip, nSubsample: 2, nThreads: 2 });
  assert.equal(corrupt.status, 'failed');
  assert.equal(corrupt.passed, false);

  // 帧率减半：24fps 参考 vs 12fps 待测，必红
  const fpsHalf = await runCpuLibvmaf({ reference: refClip, distorted: fpsHalfClip, nSubsample: 2, nThreads: 2 });
  assert.equal(fpsHalf.status, 'failed');
  assert.equal(fpsHalf.passed, false);
  assert.match(fpsHalf.reason, /帧率不匹配/);

  // 截断缺帧：视频流 14 帧 vs 24 帧（差 10 帧超 1 帧容差），容器音轨 1.0s 不得掩盖视频流截断
  const trunc = await runCpuLibvmaf({ reference: refLongClip, distorted: truncMaskedClip, nSubsample: 2, nThreads: 2 });
  assert.equal(trunc.status, 'failed');
  assert.equal(trunc.passed, false);
  assert.match(trunc.reason, /帧数不匹配/);
});

test('CLI 契约：真实 libvmaf 超时（--timeout 1）映射 EXIT.TIMEOUT (124)', (t) => {
  if (!haveRealLibvmaf) { t.skip('宿主无 CPU libvmaf 滤镜，跳过 --timeout 124 实跑'); return; }
  const cli = (args, opts = {}) => spawnSync(process.execPath, [CLI, 'vmaf', ...args, '--json'], { encoding: 'utf8', ...opts });
  // 720p 单线程 libvmaf 跑 6 帧必然超过 1s；12 帧 320x240 小片在本机快进得掉不出 124
  const tmo = cli(['--ref', gradRef, gradBanding, '--n-subsample', '1', '--n-threads', '1', '--timeout', '1']);
  assert.equal(tmo.status, 124, `超时必须映射 EXIT.TIMEOUT：${tmo.stderr}`);
});

test('CLI 离线前置校验：非法参数、模型白名单、非目录 --out 及落盘 vmaf.json 冲突均无条件返回 EXIT.USAGE (2)', () => {
  const cli = (args, opts = {}) => spawnSync(process.execPath, [CLI, 'vmaf', ...args, '--json'], { encoding: 'utf8', ...opts });

  // 缺待测文件 / 缺参考文件 → 2（在跑 libvmaf 之前前置拒绝）
  const missDist = cli(['--ref', touch('c2-ref.mp4'), path.join(dir, 'c2-missing.mp4')]);
  assert.equal(missDist.status, 2, missDist.stderr);
  const missRef = cli(['--ref', path.join(dir, 'c2-missing-ref.mp4'), touch('c2-dist.mp4')]);
  assert.equal(missRef.status, 2, missRef.stderr);

  // 非正整数 --n-subsample → 2
  const badSub = cli(['--ref', touch('c2-ref2.mp4'), touch('c2-dist2.mp4'), '--n-subsample', '1.5']);
  assert.equal(badSub.status, 2, badSub.stderr);
  const zeroSub = cli(['--ref', touch('c2-ref3.mp4'), touch('c2-dist3.mp4'), '--n-subsample', '0']);
  assert.equal(zeroSub.status, 2, zeroSub.stderr);

  // 非正整数 --n-threads → 2
  const floatThreads = cli(['--ref', touch('c2-ref-t1.mp4'), touch('c2-dist-t1.mp4'), '--n-threads', '1.5']);
  assert.equal(floatThreads.status, 2, floatThreads.stderr);
  const zeroThreads = cli(['--ref', touch('c2-ref-t2.mp4'), touch('c2-dist-t2.mp4'), '--n-threads', '0']);
  assert.equal(zeroThreads.status, 2, zeroThreads.stderr);

  // 空/空白与非法字符 --model → 2，绝不静默回退默认模型或穿透到 libvmaf
  const emptyModel = cli(['--ref', touch('c2-ref4.mp4'), touch('c2-dist4.mp4'), '--model', '']);
  assert.equal(emptyModel.status, 2, emptyModel.stderr);
  const blankModel = cli(['--ref', touch('c2-ref5.mp4'), touch('c2-dist5.mp4'), '--model', '   ']);
  assert.equal(blankModel.status, 2, blankModel.stderr);
  const traversalModel = cli(['--ref', touch('c2-ref6.mp4'), touch('c2-dist6.mp4'), '--model', '../evil']);
  assert.equal(traversalModel.status, 2, traversalModel.stderr);
  const injectModel = cli(['--ref', touch('c2-ref7.mp4'), touch('c2-dist7.mp4'), '--model', 'bad;model']);
  assert.equal(injectModel.status, 2, injectModel.stderr);

  // --out 指向已存在的非目录普通文件 / 指向普通文件的 symlink / 悬空 symlink → 2，且原文件字节完好
  const existingFile = touch('existing-out-file.txt');
  fs.writeFileSync(existingFile, 'EXISTING-OUT-SENTINEL');
  const existingBytes = fs.readFileSync(existingFile);
  const outIsFile = cli(['--ref', touch('c2-ref8.mp4'), touch('c2-dist8.mp4'), '--out', existingFile]);
  assert.equal(outIsFile.status, 2, outIsFile.stderr);
  assert.ok(fs.readFileSync(existingFile).equals(existingBytes), '--out 指向已有普通文件时原文件被改动');

  const outLinkToFile = path.join(dir, 'existing-out-link');
  fs.symlinkSync(existingFile, outLinkToFile);
  const outIsFileLink = cli(['--ref', touch('c2-ref9.mp4'), touch('c2-dist9.mp4'), '--out', outLinkToFile]);
  assert.equal(outIsFileLink.status, 2, outIsFileLink.stderr);
  assert.ok(fs.readFileSync(existingFile).equals(existingBytes), '--out 经 symlink 指向普通文件时目标文件被改动');

  const danglingOut = path.join(dir, 'dangling-out-link');
  fs.symlinkSync(path.join(dir, 'nonexistent-out-target'), danglingOut);
  const outIsDangling = cli(['--ref', touch('c2-ref10.mp4'), touch('c2-dist10.mp4'), '--out', danglingOut]);
  assert.equal(outIsDangling.status, 2, outIsDangling.stderr);

  // --out 目录下实际落盘报告 <outDir>/vmaf.json 与待测或参考输入冲突（含相对路径/symlink/硬链接）→ 2 且原文件字节完好
  const outDir = path.join(dir, 'vmaf-report-collision');
  fs.mkdirSync(outDir, { recursive: true });
  const reportVictim = path.join(outDir, 'vmaf.json');
  fs.writeFileSync(reportVictim, 'KEEP-REPORT-INPUT-BYTES');
  const reportBytes = fs.readFileSync(reportVictim);

  const distHitsReport = cli(['--ref', touch('c2-ref11.mp4'), reportVictim, '--out', outDir]);
  assert.equal(distHitsReport.status, 2, distHitsReport.stderr);
  assert.ok(fs.readFileSync(reportVictim).equals(reportBytes), '待测输入为 <outDir>/vmaf.json 时原文件被覆盖');

  const refHitsReport = cli(['--ref', reportVictim, touch('c2-dist11.mp4'), '--out', outDir]);
  assert.equal(refHitsReport.status, 2, refHitsReport.stderr);
  assert.ok(fs.readFileSync(reportVictim).equals(reportBytes), '参考输入为 <outDir>/vmaf.json 时原文件被覆盖');

  const relHitsReport = cli(['--ref', 'c2-ref11.mp4', path.join('vmaf-report-collision', 'vmaf.json'), '--out', 'vmaf-report-collision'], { cwd: dir });
  assert.equal(relHitsReport.status, 2, relHitsReport.stderr);
  assert.ok(fs.readFileSync(reportVictim).equals(reportBytes), '相对路径命中 <outDir>/vmaf.json 时原文件被覆盖');

  const symToReport = path.join(dir, 'sym-to-vmaf-json.mp4');
  fs.symlinkSync(reportVictim, symToReport);
  const symHitsReport = cli(['--ref', symToReport, touch('c2-dist12.mp4'), '--out', outDir]);
  assert.equal(symHitsReport.status, 2, symHitsReport.stderr);
  assert.ok(fs.readFileSync(reportVictim).equals(reportBytes), 'symlink 命中 <outDir>/vmaf.json 时原文件被覆盖');

  const hardToReport = path.join(dir, 'hard-to-vmaf-json.mp4');
  fs.linkSync(reportVictim, hardToReport);
  const hardHitsReport = cli(['--ref', touch('c2-ref12.mp4'), hardToReport, '--out', outDir]);
  assert.equal(hardHitsReport.status, 2, hardHitsReport.stderr);
  assert.ok(fs.readFileSync(reportVictim).equals(reportBytes), '硬链接命中 <outDir>/vmaf.json 时原文件被覆盖');
});

test('CLI 契约：--out 指向输入文件（直给/相对路径/symlink）拒绝且原文件字节完好', () => {
  const victim = touch('vmaf-out-victim.mp4');
  fs.writeFileSync(victim, 'PRECIOUS-INPUT-BYTES');
  const pristine = fs.readFileSync(victim);
  const link = path.join(dir, 'vmaf-out-alias.mp4');
  fs.symlinkSync(victim, link);
  const cli = (args, opts = {}) => spawnSync(process.execPath, [CLI, 'vmaf', ...args, '--json'], { encoding: 'utf8', ...opts });

  // 直给同一文件
  const direct = cli(['--ref', touch('o-ref.mp4'), victim, '--out', victim]);
  assert.equal(direct.status, 2, direct.stderr);
  assert.ok(fs.readFileSync(victim).equals(pristine), '--out 直给输入文件时原文件被改动');

  // 通过 symlink 指向同一 inode
  const viaLink = cli(['--ref', touch('o-ref2.mp4'), victim, '--out', link]);
  assert.equal(viaLink.status, 2, viaLink.stderr);
  assert.ok(fs.readFileSync(victim).equals(pristine), '--out 经 symlink 指向输入时原文件被改动');

  // 相对路径（cwd=dir）规范化后撞上输入文件
  touch('o-ref3.mp4');
  const viaRel = cli(['--ref', 'o-ref3.mp4', path.basename(victim), '--out', path.basename(victim)], { cwd: dir });
  assert.equal(viaRel.status, 2, viaRel.stderr);
  assert.ok(fs.readFileSync(victim).equals(pristine), '--out 经相对路径指向输入时原文件被改动');
});
