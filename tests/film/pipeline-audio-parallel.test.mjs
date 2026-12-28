// 出片编排 · 音频缓存隔离（mix@3）、路径安全契约、proc.exec 原生取消与 (mix -> cuecheck) || video/pathtrace 并发单测。
//   node --test tests/film/pipeline-audio-parallel.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveEncode, resolveEncodeAsync } from '../../engine/offscreen/encode.mjs';
import { mix as buildMix, cuecheck as buildCuecheck, pageSteps, usesOffscreenDaemon } from '../../engine/render/build.mjs';
import { createPathtraceStep, pathtraceSteps } from '../../tools/film/lib/pathtrace-steps.mjs';
import { runSteps, stepIds } from '../../tools/film/lib/pipeline.mjs';
import { exec as procExec } from '../../tools/film/lib/proc.mjs';
import { EXIT, FilmError } from '../../tools/film/lib/exit.mjs';
import { ROOT, fileHash, hashJson, hashTree } from '../../tools/film/lib/repo.mjs';
import { Legacy } from '../../tools/film/lib/legacy.mjs';

const mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bm-pipe-par-'));
const defer = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const yieldTick = () => new Promise(r => setImmediate(r));
const cleanEnv = (extra = {}) => {
  const env = { ...process.env, ...extra };
  for (const k of ['BEIMING_PIPELINE_SERIAL', 'BEIMING_OFFSCREEN_DAEMON', 'BEIMING_SFX_CONFIG', 'BEIMING_SFX_ROOT', 'BEIMING_SFX_OFFLINE']) {
    if (!Object.hasOwn(extra, k)) delete env[k];
  }
  return env;
};
async function withCleanEnv(overrides, fn) {
  const keys = ['BEIMING_PIPELINE_SERIAL', 'BEIMING_OFFSCREEN_DAEMON', 'BEIMING_AUDIO_LOCK', 'BEIMING_SFX_CONFIG', 'BEIMING_SFX_ROOT', 'BEIMING_SFX_OFFLINE', ...Object.keys(overrides)];
  const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  for (const [k, v] of Object.entries(overrides)) if (v !== undefined) process.env[k] = v;
  try { return await fn(); } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}
function awaitHandshake(promise, label, guardMs = 5000) {
  let timer;
  return Promise.race([promise, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`handshake timeout: ${label}`)), guardMs); timer.unref?.(); })]).finally(() => clearTimeout(timer));
}
function waitForFile(file, guardMs = 5000) {
  return new Promise((resolve, reject) => {
    const start = setInterval(() => {
      if (!fs.existsSync(file)) return;
      const text = fs.readFileSync(file, 'utf8').trim();
      if (!text) return;
      clearInterval(start);
      clearTimeout(guard);
      resolve(text);
    }, 10);
    const guard = setTimeout(() => { clearInterval(start); reject(new Error(`timeout waiting ${file}`)); }, guardMs);
    start.unref?.(); guard.unref?.();
  });
}
function makeCtx(root, filmDir, outRoot, runId, rawFilm, extra = {}) {
  const runDir = path.join(outRoot, runId), work = path.join(runDir, 'work'), logs = path.join(runDir, 'logs');
  fs.mkdirSync(work, { recursive: true }); fs.mkdirSync(logs, { recursive: true });
  const w = rawFilm?.output?.width ?? rawFilm?.size?.[0] ?? 1920, h = rawFilm?.output?.height ?? rawFilm?.size?.[1] ?? 1080;
  return {
    kind: 'build', opts: { noQa: true, timeout: 60, stall: 60 },
    film: { id: 'demo', dir: filmDir, pageDir: filmDir, relDir: 'films/demo', pathBase: filmDir, width: w, height: h, raw: rawFilm, cuecheck: rawFilm?.cuecheck || null },
    audio: { mode: 'script', path: path.join(filmDir, 'mix.py') }, profile: { id: 'web-1080p24', custom: false },
    width: w, height: h, fps: 24, frames: 48, outRoot, run: { id: runId, dir: runDir, work, logs },
    tools: { python: 'Python 3.12.0', ffmpeg: 'ffmpeg 7.1' }, env: cleanEnv(),
    art: {}, meta: {}, steps: [], timing: {}, warnings: [], notes: [], currentStep: null,
    legacy: new Legacy(path.join(work, 'legacy-backup')), rel: p => path.relative(root, p).split(path.sep).join('/'),
    fileHash, hashJson, hashTree, logFile: s => path.join(logs, `${s}.log`), relLog: s => `logs/${s}.log`,
    log: () => {}, warn: () => {}, note(code, message) { this.notes.push({ code, message }); },
    fail: (code, short, message, hint) => { throw new FilmError(code, short, message, hint); },
    py: args => ['python3', args], media: { FFPROBE: () => 'ffprobe', FFMPEG: () => 'ffmpeg' },
    exec: async () => ({ code: 0, stdout: '', stderr: '' }), ...extra,
  };
}

test('1. Audio Cache Key Isolation (mix@3 + 辅助 .py/回退 JSON/QA 门限/旁车缓存 + BEIMING_AUDIO_LOCK 隔离)', async () => withCleanEnv({}, async () => {
  const root = mkTmp();
  try {
    const filmDir = path.join(root, 'films', 'demo'), outRoot = path.join(root, 'out');
    fs.mkdirSync(path.join(filmDir, 'audio'), { recursive: true }); fs.mkdirSync(path.join(filmDir, 'stems_ext'), { recursive: true });
    for (const [f, c] of [['scene.html', '<html>v1</html>\n'], ['style.css', 'body{color:#111}\n'], ['mix.py', 'import score_helper\n'], ['score_helper.py', 'GAIN = 1.0\n'],
      ['timeline.json', JSON.stringify({ fps: 24, secs: [0, 1] }) + '\n'], ['fg.json', JSON.stringify({ events: [{ id: 'e1', frame: 12 }] }) + '\n'],
      ['stems_ext/fx.wav', 'RIFF-FX-1'], ['audio.lock.json', JSON.stringify({ schema: 1, items: [{ id: 's1', sha256: 'aaa' }] }) + '\n']]) {
      fs.writeFileSync(path.join(filmDir, f), c);
    }
    const rawFilm = {
      schemaVersion: 2, id: 'demo', dur: 2, fps: 24, size: [1920, 1080],
      output: { profile: 'web-1080p24', width: 1920, height: 1080, fps: 24, frameCount: 48 },
      shots: [{ id: 'S1', in: 0, out: 48, lookPreset: 'v1' }],
      audio: { mode: 'script', script: 'mix.py', targetLUFS: -14, foregroundEvents: 'fg.json', stems: 'stems_ext' },
      events: [{ id: 'hit', frame: 24 }], style: { id: 'ink', version: 1 },
    };
    let mixRuns = 0;
    const mixStep = {
      ...buildMix,
      async run(ctx) {
        mixRuns++;
        const audioDir = path.join(ctx.run.dir, 'audio'); fs.mkdirSync(audioDir, { recursive: true });
        fs.writeFileSync(path.join(audioDir, 'mix.wav'), `WAV-${mixRuns}`);
        fs.writeFileSync(path.join(audioDir, 'foreground_events.json'), JSON.stringify({ events: [{ id: 'fg1', frame: 6 }] }));
        return { runs: mixRuns };
      },
    };
    const ctx1 = makeCtx(root, filmDir, outRoot, 'r1', rawFilm), k1 = buildMix.key(ctx1);
    await runSteps(ctx1, [mixStep]);
    assert.deepEqual([ctx1.steps[0].status, mixRuns], ['done', 1]);

    // 改纯视觉文件与配置：保持命中且恢复 audio/foreground_events.json
    fs.writeFileSync(path.join(filmDir, 'scene.html'), '<html>v2-relight</html>\n');
    fs.writeFileSync(path.join(filmDir, 'style.css'), 'body{color:#fff}\n');
    const ctx2 = makeCtx(root, filmDir, outRoot, 'r2', { ...rawFilm, shots: [{ id: 'S1', in: 0, out: 48, lookPreset: 'v2' }], style: { id: 'ink', version: 2 } }, { width: 1280, height: 720 });
    assert.equal(buildMix.key(ctx2), k1);
    await runSteps(ctx2, [mixStep]);
    assert.deepEqual([ctx2.steps[0].status, mixRuns], ['cached', 1]);
    assert.ok(fs.existsSync(path.join(ctx2.run.dir, 'audio', 'foreground_events.json')));

    // 同级辅助 .py / 回退 timeline.json / audio.foregroundEvents / audio.stems / 档位响度阈值改动均失效
    fs.writeFileSync(path.join(filmDir, 'score_helper.py'), 'GAIN = 0.5\n');
    const kPy = buildMix.key(makeCtx(root, filmDir, outRoot, 'r-py', rawFilm)); assert.notEqual(kPy, k1);
    fs.writeFileSync(path.join(filmDir, 'timeline.json'), JSON.stringify({ fps: 24, secs: [0, 1.5] }) + '\n');
    const kTl = buildMix.key(makeCtx(root, filmDir, outRoot, 'r-tl', rawFilm)); assert.notEqual(kTl, kPy);
    fs.writeFileSync(path.join(filmDir, 'fg.json'), JSON.stringify({ events: [{ id: 'e1', frame: 18 }] }) + '\n');
    const kFg = buildMix.key(makeCtx(root, filmDir, outRoot, 'r-fg', rawFilm)); assert.notEqual(kFg, kTl);
    fs.writeFileSync(path.join(filmDir, 'stems_ext', 'fx.wav'), 'RIFF-FX-2');
    const kStems = buildMix.key(makeCtx(root, filmDir, outRoot, 'r-st', rawFilm)); assert.notEqual(kStems, kFg);
    assert.notEqual(buildMix.key(makeCtx(root, filmDir, outRoot, 'r-loud', rawFilm, { profile: { id: 'web-1080p24', custom: false, lufs: -16, lufsTol: 0.5, truePeak: -1.5 } })), kStems);

    // 未显式设 audio.stems 时，audio.cues 同级 stems/ 与 wav 模式同级 stems/ 改字节均须触发 mix@3 键失效
    fs.mkdirSync(path.join(filmDir, 'audio', 'stems'), { recursive: true });
    fs.writeFileSync(path.join(filmDir, 'audio', 'cues.json'), JSON.stringify({ cues: [{ id: 'c1', t: 0.5 }] }));
    fs.writeFileSync(path.join(filmDir, 'audio', 'stems', 'vo.wav'), 'RIFF-VO-1');
    const rawCues = { ...rawFilm, audio: { mode: 'script', script: 'mix.py', targetLUFS: -14, cues: 'audio/cues.json' } };
    const kCues1 = buildMix.key(makeCtx(root, filmDir, outRoot, 'r-cues-st1', rawCues));
    fs.writeFileSync(path.join(filmDir, 'audio', 'stems', 'vo.wav'), 'RIFF-VO-2');
    assert.notEqual(buildMix.key(makeCtx(root, filmDir, outRoot, 'r-cues-st2', rawCues)), kCues1);

    fs.mkdirSync(path.join(filmDir, 'tracks', 'stems'), { recursive: true });
    fs.writeFileSync(path.join(filmDir, 'tracks', 'mix.wav'), 'RIFF-MIX-1');
    fs.writeFileSync(path.join(filmDir, 'tracks', 'stems', 'vo.wav'), 'RIFF-WAV-VO-1');
    const rawWav = { ...rawFilm, audio: { mode: 'wav', wav: 'tracks/mix.wav' } };
    const wavAudio = { mode: 'wav', path: path.join(filmDir, 'tracks', 'mix.wav') };
    const kWav1 = buildMix.key(makeCtx(root, filmDir, outRoot, 'r-wav-st1', rawWav, { audio: wavAudio }));
    fs.writeFileSync(path.join(filmDir, 'tracks', 'stems', 'vo.wav'), 'RIFF-WAV-VO-2');
    assert.notEqual(buildMix.key(makeCtx(root, filmDir, outRoot, 'r-wav-st2', rawWav, { audio: wavAudio })), kWav1);

    // 无 audio.lock.json 时禁止继承父进程 BEIMING_AUDIO_LOCK；checkWav 透传 timeoutSec 与 signal
    let seenEnv = null, ffprobeOpts = null, seq = 0;
    const runEnvProbe = async () => {
      seenEnv = null; ffprobeOpts = null; const ac = new AbortController();
      const ctxEnv = makeCtx(root, filmDir, outRoot, `r-env-${++seq}`, rawFilm, {
        signal: ac.signal, env: cleanEnv({ BEIMING_AUDIO_LOCK: '/leaked/parent/audio.lock.json' }),
        exec: async (cmd, _args, o = {}) => {
          if (cmd === 'python3') { seenEnv = o.env; fs.writeFileSync(o.env.BEIMING_AUDIO_OUT, 'RIFF'); return { code: 0, stdout: '', stderr: '' }; }
          ffprobeOpts = o; return { code: 0, stdout: JSON.stringify({ streams: [{ codec_type: 'audio', sample_rate: '48000', channels: 2 }], format: { duration: '2.0' } }), stderr: '' };
        },
      });
      try { await buildMix.run(ctxEnv); } finally { ctxEnv.legacy.restore(); }
      return ac.signal;
    };
    const sig1 = await runEnvProbe();
    assert.equal(seenEnv.BEIMING_AUDIO_LOCK, path.resolve(filmDir, 'audio.lock.json'));
    assert.equal(ffprobeOpts.signal, sig1); assert.ok(ffprobeOpts.timeoutSec > 0);
    fs.rmSync(path.join(filmDir, 'audio.lock.json'));
    await runEnvProbe();
    assert.equal(Object.hasOwn(seenEnv, 'BEIMING_AUDIO_LOCK'), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}));

test('2. 录音路径安全契约（JS + Python 双端阻断逃逸、前导空格文件名、wav 模式不扫 dialogue、dialogueSize 一致性）', async () => withCleanEnv({}, async () => {
  const root = mkTmp();
  try {
    const filmDir = path.join(root, 'films', 'demo'), outRoot = path.join(root, 'out');
    fs.mkdirSync(filmDir, { recursive: true });
    fs.writeFileSync(path.join(filmDir, 'mix.py'), 'pass\n');
    fs.writeFileSync(path.join(filmDir, 'mix.wav'), 'RIFF-WAV');
    fs.writeFileSync(path.join(root, 'outside.wav'), 'SECRET-OUTSIDE');
    const rawFilm = { schemaVersion: 2, id: 'demo', dur: 2, fps: 24, size: [1920, 1080], output: { profile: 'web-1080p24', width: 1920, height: 1080, fps: 24, frameCount: 48 }, audio: { mode: 'script', script: 'mix.py' } };
    fs.writeFileSync(path.join(filmDir, 'film.json'), JSON.stringify(rawFilm) + '\n');
    const writeDlg = audioPath => fs.writeFileSync(path.join(filmDir, 'dialogue.json'), JSON.stringify({
      schema: 'beiming.dialogue/1', speakers: { narrator: { provider: 'synthetic' } },
      lines: [{ id: 'L1', speaker: 'narrator', text: '测试台词', at: 0, audio: audioPath }],
    }) + '\n');

    let hashedOutside = false;
    const trackedHash = p => { if (path.resolve(p).endsWith('outside.wav')) hashedOutside = true; return fileHash(p); };
    fs.symlinkSync(path.join(root, 'outside.wav'), path.join(filmDir, 'link.wav'));
    for (const bad of ['../../outside.wav', 'link.wav']) {
      writeDlg(bad);
      assert.throws(() => buildMix.key(makeCtx(root, filmDir, outRoot, `r-${bad.length}`, rawFilm, { fileHash: trackedHash })),
        e => e instanceof FilmError && e.exitCode === EXIT.CONTRACT && e.short === 'dialogue-audio-outside');
      assert.equal(hashedOutside, false);
    }
    writeDlg('../../outside.wav');
    const pyEsc = spawnSync(process.execPath, [path.join(ROOT, 'tools/env/py.mjs'), '-m', 'engine.audio.voice', 'build', filmDir, '--out', path.join(outRoot, 'dlg'), '--json'], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(pyEsc.status, 4, `${pyEsc.stdout}\n${pyEsc.stderr}`);
    assert.equal(JSON.parse(pyEsc.stdout).error?.code, 'contract.voice-audio-path');

    // wav 模式禁止扫描未使用的 dialogue.json
    assert.equal(typeof buildMix.key(makeCtx(root, filmDir, outRoot, 'r-wav', { ...rawFilm, audio: { mode: 'wav', wav: 'mix.wav' } }, { audio: { mode: 'wav', path: path.join(filmDir, 'mix.wav') }, fileHash: trackedHash })), 'string');
    assert.equal(hashedOutside, false);

    // 前导空格合法录音文件名改内容必触发缓存失效；dialogueSize 与生效描述一致
    const spaced = path.join(filmDir, ' take.wav');
    fs.writeFileSync(spaced, 'RIFF-SPACED-1'); writeDlg(' take.wav');
    const kSp1 = buildMix.key(makeCtx(root, filmDir, outRoot, 'r-sp1', rawFilm));
    assert.equal(buildMix.key(makeCtx(root, filmDir, outRoot, 'r-sp-size', rawFilm, { width: 3840, height: 2160, sizeWork: true })), kSp1);
    assert.notEqual(buildMix.key(makeCtx(root, filmDir, outRoot, 'r-sp-eff', rawFilm, { width: 3840, height: 2160, filmEffective: { path: path.join(outRoot, 'film.effective.json') } })), kSp1);
    fs.writeFileSync(spaced, 'RIFF-SPACED-2');
    assert.notEqual(buildMix.key(makeCtx(root, filmDir, outRoot, 'r-sp2', rawFilm)), kSp1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}));

test('3. proc.exec 原生 AbortSignal 取消：立即终止子进程确认死亡（ESRCH）且不波及同进程无关子进程', async () => {
  const root = mkTmp();
  const acA = new AbortController(), acB = new AbortController();
  let pA = null, pB = null;
  try {
    const pidA = path.join(root, 'a.pid'), pidB = path.join(root, 'b.pid');
    const script = `const fs=require('node:fs');const tmp=process.argv[1]+'.tmp';fs.writeFileSync(tmp,String(process.pid));fs.renameSync(tmp,process.argv[1]);setInterval(()=>{},1000);`;
    const preAborted = new AbortController(); preAborted.abort(new Error('already-aborted'));
    await assert.rejects(() => procExec(process.execPath, ['-e', 'process.exit(0)'], { signal: preAborted.signal, quiet: true }), /already-aborted/);

    pA = procExec(process.execPath, ['-e', script, pidA], { label: 'victim-A', signal: acA.signal, quiet: true, killGraceMs: 300, forceWaitMs: 1000 });
    pB = procExec(process.execPath, ['-e', script, pidB], { label: 'bystander-B', signal: acB.signal, quiet: true, killGraceMs: 300, forceWaitMs: 1000 });
    const [numA, numB] = (await Promise.all([waitForFile(pidA), waitForFile(pidB)])).map(Number);

    const boom = new FilmError(EXIT.CONTRACT, 'cuecheck-failed', 'stop-A');
    acA.abort(boom);
    await assert.rejects(() => pA, e => e === boom);
    assert.throws(() => process.kill(numA, 0), e => e.code === 'ESRCH');
    assert.doesNotThrow(() => process.kill(numB, 0));

    acB.abort(new Error('cleanup-B'));
    await assert.rejects(() => pB, /cleanup-B/);
    assert.throws(() => process.kill(numB, 0), e => e.code === 'ESRCH');
  } finally {
    if (!acA.signal.aborted) acA.abort(new Error('finally-cleanup-A'));
    if (!acB.signal.aborted) acB.abort(new Error('finally-cleanup-B'));
    await Promise.allSettled([pA, pB].filter(Boolean));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('4. cuecheck 退出码 4 落盘 audio/cuecheck.txt 并报 CONTRACT(4) + cuecheck@2 缓存键完整性', async () => withCleanEnv({}, async () => {
  const root = mkTmp();
  try {
    const filmDir = path.join(root, 'films', 'demo'), outRoot = path.join(root, 'out');
    fs.mkdirSync(path.join(filmDir, 'audio'), { recursive: true });
    const ev = path.join(root, 'events.json'), tl = path.join(root, 'timeline.json'), mx = path.join(root, 'mix.wav');
    fs.writeFileSync(ev, '{}'); fs.writeFileSync(tl, '{}'); fs.writeFileSync(mx, 'RIFF');
    fs.writeFileSync(path.join(filmDir, 'audio', 'cues.json'), JSON.stringify({ cues: [{ id: 'c1', t: 1.0 }] }));
    const rawFilm = { schemaVersion: 2, id: 'demo', audio: { cues: 'audio/cues.json' }, cuecheck: { grid: 2 }, events: [{ id: 'e1', frame: 24 }], qa: { sync: { mode: 'onset' } } };
    const baseArt = { events: ev, timeline: tl, mix: mx };
    const k1 = buildCuecheck.key(makeCtx(root, filmDir, outRoot, 'c1', rawFilm, { art: baseArt }));
    fs.writeFileSync(path.join(filmDir, 'audio', 'cues.json'), JSON.stringify({ cues: [{ id: 'c1', t: 1.1 }] }));
    const k2 = buildCuecheck.key(makeCtx(root, filmDir, outRoot, 'c2', rawFilm, { art: baseArt }));
    assert.notEqual(k2, k1);
    assert.notEqual(buildCuecheck.key(makeCtx(root, filmDir, outRoot, 'c3', { ...rawFilm, qa: { sync: { mode: 'pcenter' } } }, { art: baseArt })), k2);

    const ctxFail = makeCtx(root, filmDir, outRoot, 'c-fail', rawFilm, {
      art: baseArt,
      exec: async (_cmd, _args, o = {}) => { assert.ok(o.okCodes?.includes(4)); return { code: 4, stdout: 'hit1 12.5 ms\nCUECHECK FAIL\n', stderr: '' }; },
    });
    try {
      await assert.rejects(() => buildCuecheck.run(ctxFail), e => e instanceof FilmError && e.exitCode === EXIT.CONTRACT && e.short === 'cuecheck-failed');
      assert.match(fs.readFileSync(path.join(ctxFail.run.dir, 'audio', 'cuecheck.txt'), 'utf8'), /CUECHECK FAIL/);
    } finally { ctxFail.legacy.restore(); }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}));

test('5. Fork-Join 并行、Fail-Fast 诊断留痕、离屏守护进程串行退回与因果串行证明', async () => withCleanEnv({}, async () => {
  assert.deepEqual(stepIds(pageSteps({ kind: 'build' })), ['probe', 'mix', 'cuecheck', 'video', 'mux']);
  assert.deepEqual(stepIds(pathtraceSteps({ kind: 'build' })), ['preflight', 'bundle', 'mix', 'cuecheck', 'pathtrace', 'mux']);
  const root = mkTmp();
  try {
    const filmDir = path.join(root, 'films', 'demo'), outRoot = path.join(root, 'out');
    fs.mkdirSync(filmDir, { recursive: true });
    // 5a) 因果握手真并行
    const ctxPar = makeCtx(root, filmDir, outRoot, 'r-par', {}), mixIn = defer(), vidIn = defer(), trace = [];
    await runSteps(ctxPar, [
      { id: 'probe', title: 'probe', async run() { trace.push('probe'); return {}; } },
      { id: 'mix', title: 'mix', parallelGroup: 'audio-video', parallelBranch: 'audio', async run(c) { trace.push('mix:enter'); mixIn.resolve(); await awaitHandshake(vidIn.promise, 'vidIn'); c.art.mix = 'mix.wav'; trace.push('mix:exit'); return {}; } },
      { id: 'cuecheck', title: 'cuecheck', parallelGroup: 'audio-video', parallelBranch: 'audio', async run(c) { assert.equal(c.art.mix, 'mix.wav'); trace.push('cuecheck'); return {}; } },
      { id: 'video', title: 'video', parallelGroup: 'audio-video', parallelBranch: 'video', async run(c) { trace.push('video:enter'); vidIn.resolve(); await awaitHandshake(mixIn.promise, 'mixIn'); c.art.video = 'video.mp4'; trace.push('video:exit'); return {}; } },
      { id: 'mux', title: 'mux', async run() { trace.push('mux'); return {}; } },
    ]);
    assert.deepEqual(ctxPar.steps.map(s => s.id), ['probe', 'mix', 'cuecheck', 'video', 'mux']);
    assert.ok(trace.indexOf('mix:enter') < trace.indexOf('video:exit') && trace.indexOf('video:enter') < trace.indexOf('mix:exit'));

    // 5b) Fail-Fast：cuecheck 失败触发 video 中止并保留已启动兄弟诊断
    const ctxAbort = makeCtx(root, filmDir, outRoot, 'r-abort', {}), vReady = defer(), cueErr = new FilmError(EXIT.CONTRACT, 'cuecheck-failed', 'CUECHECK FAIL');
    await assert.rejects(() => runSteps(ctxAbort, [
      { id: 'probe', title: 'probe', async run() { return {}; } },
      { id: 'mix', title: 'mix', parallelGroup: 'audio-video', parallelBranch: 'audio', async run() { await awaitHandshake(vReady.promise, 'vReady'); return {}; } },
      { id: 'cuecheck', title: 'cuecheck', parallelGroup: 'audio-video', parallelBranch: 'audio', async run() { throw cueErr; } },
      { id: 'video', title: 'video', parallelGroup: 'audio-video', parallelBranch: 'video', async run(c) {
        await awaitHandshake(new Promise((_res, rej) => { const onAb = () => rej(c.signal.reason || new Error('aborted')); if (c.signal?.aborted) return onAb(); c.signal?.addEventListener('abort', onAb, { once: true }); vReady.resolve(); }), 'videoAbort');
      } },
      { id: 'mux', title: 'mux', async run() { assert.fail('mux 不应执行'); } },
    ]), err => err === cueErr);
    assert.deepEqual(ctxAbort.steps.map(s => s.id), ['probe', 'mix', 'cuecheck']);
    assert.ok(ctxAbort.notes.some(n => n.code === 'parallel-sibling-aborted' && n.message.includes('video')));
    assert.equal(typeof ctxAbort.timing.video, 'number');

    // 5c) BEIMING_OFFSCREEN_DAEMON=on / auto(存在 socket) 退回串行
    const ctxDaemonOn = makeCtx(root, filmDir, outRoot, 'r-don', {}, { opts: { renderer: 'offscreen' }, env: cleanEnv({ BEIMING_OFFSCREEN_DAEMON: 'on' }) });
    const fakeSock = path.join(root, 'daemon.sock'); fs.writeFileSync(fakeSock, '');
    assert.equal(usesOffscreenDaemon(ctxDaemonOn), true);
    assert.equal(usesOffscreenDaemon(makeCtx(root, filmDir, outRoot, 'r-dauto', {}, { opts: { renderer: 'offscreen' }, env: cleanEnv({ BEIMING_OFFSCREEN_DAEMON: 'auto', BEIMING_OFFSCREEN_SOCKET: fakeSock }) })), true);
    assert.equal(usesOffscreenDaemon(makeCtx(root, filmDir, outRoot, 'r-doff', {}, { opts: { renderer: 'offscreen' }, env: cleanEnv({ BEIMING_OFFSCREEN_DAEMON: 'off' }) })), false);
    const dTrace = [], realVideo = pageSteps({ kind: 'build' }).find(s => s.id === 'video');
    await runSteps(ctxDaemonOn, [
      { id: 'mix', title: 'mix', parallelGroup: 'audio-video', parallelBranch: 'audio', async run() { dTrace.push('mix:enter'); await yieldTick(); dTrace.push('mix:exit'); return {}; } },
      { ...realVideo, key: undefined, async run() { dTrace.push('video:enter'); await yieldTick(); dTrace.push('video:exit'); return {}; } },
    ]);
    assert.deepEqual(dTrace, ['mix:enter', 'mix:exit', 'video:enter', 'video:exit']);
    assert.equal(ctxDaemonOn.timing.parallelSavedSeconds, undefined);

    // 5d) --from / --to 兼容 + BEIMING_PIPELINE_SERIAL=1 因果串行证明
    const ran = [];
    const mkCacheSteps = () => [
      { id: 'probe', title: 'probe', async run() { ran.push('probe'); return {}; } },
      { id: 'mix', title: 'mix', parallelGroup: 'audio-video', parallelBranch: 'audio', key: () => 'mk', outputs: () => ({ mix: 'audio/mix.wav' }), async run(c) { ran.push('mix'); fs.mkdirSync(path.join(c.run.dir, 'audio'), { recursive: true }); fs.writeFileSync(path.join(c.run.dir, 'audio', 'mix.wav'), 'w'); return {}; } },
      { id: 'cuecheck', title: 'cuecheck', parallelGroup: 'audio-video', parallelBranch: 'audio', key: () => 'ck', outputs: () => ({ cue: 'audio/cuecheck.txt' }), async run(c) { ran.push('cuecheck'); fs.writeFileSync(path.join(c.run.dir, 'audio', 'cuecheck.txt'), 'CUECHECK OK'); return {}; } },
      { id: 'video', title: 'video', parallelGroup: 'audio-video', parallelBranch: 'video', key: () => 'vk', outputs: () => ({ video: 'work/video.mp4' }), async run(c) { ran.push('video'); fs.writeFileSync(path.join(c.run.dir, 'work', 'video.mp4'), 'v'); return {}; } },
      { id: 'mux', title: 'mux', async run() { ran.push('mux'); return {}; } },
    ];
    await assert.rejects(() => runSteps(makeCtx(root, filmDir, outRoot, 'r-miss', {}), mkCacheSteps(), { from: 'video' }), e => e instanceof FilmError && e.exitCode === EXIT.USAGE && e.short === 'from-needs-cache' && !e.hint.includes('--final'));
    // 终渲时 --from 被拒：提示的命令也要带 --final，不然照抄出来是工作版，状态掉回 draft
    await assert.rejects(() => runSteps(makeCtx(root, filmDir, outRoot, 'r-miss-final', {}, { final: true }), mkCacheSteps(), { from: 'video' }), e => e.short === 'from-needs-cache' && /beiming film build films\/demo --final( --profile \S+)?$/.test(e.hint));
    ran.length = 0; assert.equal((await runSteps(makeCtx(root, filmDir, outRoot, 'r-to', {}), mkCacheSteps(), { to: 'cuecheck' })).complete, false); assert.deepEqual(ran, ['probe', 'mix', 'cuecheck']);
    ran.length = 0; const ctxFV = makeCtx(root, filmDir, outRoot, 'r-fv', {}); assert.equal((await runSteps(ctxFV, mkCacheSteps(), { from: 'video' })).complete, true);
    assert.deepEqual(ran, ['probe', 'video', 'mux']); assert.equal(ctxFV.steps.find(s => s.id === 'mix')?.status, 'cached');

    await withCleanEnv({ BEIMING_PIPELINE_SERIAL: '1' }, async () => {
      const sTrace = [], ctxSer = makeCtx(root, filmDir, outRoot, 'r-ser', {}, { env: cleanEnv({ BEIMING_PIPELINE_SERIAL: '1' }) });
      await runSteps(ctxSer, [
        { id: 'probe', title: 'probe', async run() { sTrace.push('probe'); return {}; } },
        { id: 'mix', title: 'mix', parallelGroup: 'audio-video', parallelBranch: 'audio', async run() { sTrace.push('mix:enter'); await yieldTick(); sTrace.push('mix:exit'); return {}; } },
        { id: 'cuecheck', title: 'cuecheck', parallelGroup: 'audio-video', parallelBranch: 'audio', async run() { sTrace.push('cue:enter'); await yieldTick(); sTrace.push('cue:exit'); return {}; } },
        { id: 'video', title: 'video', parallelGroup: 'audio-video', parallelBranch: 'video', async run() { sTrace.push('vid:enter'); await yieldTick(); sTrace.push('vid:exit'); return {}; } },
        { id: 'mux', title: 'mux', async run() { sTrace.push('mux'); return {}; } },
      ]);
      assert.deepEqual(sTrace, ['probe', 'mix:enter', 'mix:exit', 'cue:enter', 'cue:exit', 'vid:enter', 'vid:exit', 'mux']);
      assert.equal(ctxSer.timing.parallelSavedSeconds, undefined);
    });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}));

test('离屏 Fast auto：900ms 的 VAAPI 探针决定缓存键与出片参数，软件回退不能复用硬件产物', { skip: process.platform !== 'linux' }, async context => {
  const root = mkTmp();
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const filmDir = path.join(root, 'film'), outRoot = path.join(root, 'out');
  fs.mkdirSync(filmDir);
  fs.writeFileSync(path.join(filmDir, 'offscreen.mjs'), '');
  const slow = path.join(root, 'slow-ffmpeg'), unavailable = path.join(root, 'no-hardware');
  fs.writeFileSync(slow, '#!/bin/sh\ncase "$*" in *h264_vaapi*) printf x >> "$0.calls"; sleep 0.9; exit 0;; *) exit 1;; esac\n', { mode: 0o755 });
  fs.writeFileSync(unavailable, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const readDirectory = fs.readdirSync;
  context.mock.method(fs, 'readdirSync', (dir, ...options) => dir === '/dev/dri' ? ['renderD128'] : readDirectory(dir, ...options));
  const video = pageSteps({ kind: 'build' }).find(step => step.id === 'video');
  const renders = [];
  const build = (runId, bin, expected) => withCleanEnv({ FFMPEG: bin }, async () => {
    let keyEncode;
    const ctx = makeCtx(root, filmDir, outRoot, runId, {}, {
      opts: { renderer: 'offscreen', mode: 'fast', encoder: 'auto' },
      hashTree: () => 'same-tree',
      hashJson(payload) { keyEncode = payload.encode; return hashJson(payload); },
      media: {
        probe: async () => ({ width: 1920, height: 1080, fps: 24, frames: 48, pixFmt: 'yuv420p' }),
        encoderInfo: () => null,
      },
      async exec(cmd, args) {
        const arg = flag => args[args.indexOf(flag) + 1];
        const options = { mode: arg('--mode'), encoder: arg('--encoder'), pixFmt: arg('--pix-fmt') };
        assert.deepEqual(options, expected);
        const picked = await resolveEncodeAsync({ ...options, width: 1920, height: 1080 });
        renders.push(picked.encoder);
        fs.writeFileSync(arg('--out'), picked.encoder);
        return { stdout: JSON.stringify({ data: picked }) };
      },
    });
    await runSteps(ctx, [video]);
    assert.deepEqual(keyEncode, { ...expected, profile: 'high' });
    assert.equal(resolveEncode({ ...ctx.opts, width: ctx.width, height: ctx.height }).encoder, expected.encoder);
    assert.equal(fs.readFileSync(ctx.art.video, 'utf8'), expected.encoder);
    return ctx.steps[0].status;
  });
  const hardware = { mode: 'fast', encoder: 'vaapi', pixFmt: 'yuv420p' };
  assert.equal(await build('first', slow, hardware), 'done');
  assert.equal(await build('second', slow, hardware), 'cached');
  assert.equal(fs.readFileSync(`${slow}.calls`, 'utf8'), 'x');
  assert.equal(await build('fallback', unavailable, { mode: 'pro', encoder: 'x264', pixFmt: 'rgba' }), 'done');
  assert.deepEqual(renders, ['vaapi', 'x264']);
});

test('6. Route D pathtrace-steps 中止时 work/frames 被 finally 彻底清理（无磁盘泄漏）', async () => withCleanEnv({}, async () => {
  const root = mkTmp();
  try {
    const filmDir = path.join(root, 'films', 'pt-demo'), outRoot = path.join(root, 'out'), presetsDir = path.join(root, 'presets'), bundlePath = path.join(root, 'scene.bundle.js');
    fs.mkdirSync(filmDir, { recursive: true }); fs.mkdirSync(presetsDir, { recursive: true }); fs.writeFileSync(bundlePath, 'export default {};\n');
    const ac = new AbortController(), rawFilm = { schemaVersion: 2, id: 'pt-demo', route: 'd', output: { width: 320, height: 180, fps: 24, frameCount: 4 }, pathtrace: { spp: 4 } };
    let seenSignal = null, framesExisted = false;
    const ctx = makeCtx(root, filmDir, outRoot, 'r-pt-abort', rawFilm, {
      frames: 4, width: 320, height: 180, shots: [{ id: 'S1', in: 0, out: 4 }], signal: ac.signal, art: { bundle: bundlePath },
      ptRuntime: { exe: 'mock-threert', presetsDir, binarySha256: 'abc', version: '1.0', oidn: false, verified: true },
      nativeDevice: { device: 'MockGPU', backend: 'wgpu', hwrt: true, oidn: false, software: false },
      exec: async (_cmd, _args, o = {}) => {
        seenSignal = o.signal || null; framesExisted = fs.existsSync(path.join(ctx.run.work, 'frames'));
        fs.writeFileSync(path.join(ctx.run.work, 'frames', 'f_000000.png'), 'PNG-DATA');
        ac.abort(new FilmError(EXIT.CONTRACT, 'cuecheck-failed', 'abort-pt'));
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    await assert.rejects(() => createPathtraceStep().run(ctx), e => e instanceof FilmError && e.short === 'cuecheck-failed');
    assert.equal(seenSignal, ac.signal); assert.equal(framesExisted, true);
    assert.equal(fs.existsSync(path.join(ctx.run.work, 'frames')), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}));

test('7. JS 声音脚本本地相对依赖追踪（mix@3 追踪传递依赖且严格隔离纯视觉 JS 与目录外路径）', async () => withCleanEnv({}, async () => {
  const root = mkTmp();
  try {
    const filmDir = path.join(root, 'films', 'demo'), outRoot = path.join(root, 'out');
    fs.mkdirSync(filmDir, { recursive: true });
    fs.writeFileSync(path.join(root, 'outside.mjs'), 'export const SECRET = 1;\n');
    fs.writeFileSync(path.join(filmDir, 'audio-scale.json'), JSON.stringify({ scale: [0, 2, 4, 7] }) + '\n');
    fs.writeFileSync(path.join(filmDir, 'audio-config.mjs'), [
      "import scale from './audio-scale.json' with { type: 'json' };",
      "export { default as back } from './mix.mjs';",
      "import '../../outside.mjs';",
      'export const GAIN = 0.8 + scale.scale.length;',
    ].join('\n') + '\n');
    fs.writeFileSync(path.join(filmDir, 'mix.mjs'), "// import './scene.js'\nimport { GAIN } from './audio-config.mjs';\nexport default GAIN;\n");
    fs.writeFileSync(path.join(filmDir, 'scene.js'), 'window.RENDER_V = 1;\n');
    const rawFilm = { schemaVersion: 2, id: 'demo', dur: 2, fps: 24, size: [1920, 1080], output: { profile: 'web-1080p24', width: 1920, height: 1080, fps: 24, frameCount: 48 }, audio: { mode: 'script', script: 'mix.mjs' } };
    const jsAudio = { mode: 'script', path: path.join(filmDir, 'mix.mjs') };
    const hashed = new Set();
    const trackedHash = p => { hashed.add(path.basename(p)); return fileHash(p); };

    const k1 = buildMix.key(makeCtx(root, filmDir, outRoot, 'r-js1', rawFilm, { audio: jsAudio, fileHash: trackedHash }));
    assert.ok(hashed.has('audio-config.mjs') && hashed.has('audio-scale.json'));
    assert.equal(hashed.has('scene.js'), false);
    assert.equal(hashed.has('outside.mjs'), false);

    // 仅修改无关视觉文件 scene.js：mix@3 缓存键必须保持不变
    fs.writeFileSync(path.join(filmDir, 'scene.js'), 'window.RENDER_V = 2;\n');
    assert.equal(buildMix.key(makeCtx(root, filmDir, outRoot, 'r-js-vis', rawFilm, { audio: jsAudio, fileHash: trackedHash })), k1);
    assert.equal(hashed.has('scene.js'), false);

    // 修改直接依赖 ./audio-config.mjs 或传递依赖 ./audio-scale.json：mix@3 缓存键必须变化
    fs.writeFileSync(path.join(filmDir, 'audio-config.mjs'), "import scale from './audio-scale.json' with { type: 'json' };\nexport const GAIN = 0.5 + scale.scale.length;\n");
    const kCfg = buildMix.key(makeCtx(root, filmDir, outRoot, 'r-js-cfg', rawFilm, { audio: jsAudio }));
    assert.notEqual(kCfg, k1);
    fs.writeFileSync(path.join(filmDir, 'audio-scale.json'), JSON.stringify({ scale: [0, 3, 5, 7] }) + '\n');
    assert.notEqual(buildMix.key(makeCtx(root, filmDir, outRoot, 'r-js-scale', rawFilm, { audio: jsAudio })), kCfg);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}));

test('8. 无锁 BYO 环境变量禁复用陈旧 mix 缓存，切换/关闭 BYO 与离线模式准确失效，有锁保持缓存命中', async () => withCleanEnv({}, async () => {
  const root = mkTmp();
  try {
    const filmDir = path.join(root, 'films', 'demo'), outRoot = path.join(root, 'out');
    fs.mkdirSync(filmDir, { recursive: true });
    fs.writeFileSync(path.join(filmDir, 'mix.py'), 'pass\n');
    const rawFilm = { schemaVersion: 2, id: 'demo', dur: 2, fps: 24, size: [1920, 1080], output: { profile: 'web-1080p24', width: 1920, height: 1080, fps: 24, frameCount: 48 }, audio: { mode: 'script', script: 'mix.py' } };
    let mixRuns = 0;
    const mixStep = {
      ...buildMix,
      async run(ctx) {
        mixRuns++;
        const audioDir = path.join(ctx.run.dir, 'audio'); fs.mkdirSync(audioDir, { recursive: true });
        fs.writeFileSync(path.join(audioDir, 'mix.wav'), `WAV-${mixRuns}`);
        return { runs: mixRuns };
      },
    };
    const runWith = async (runId, envExtra = {}, oRoot = outRoot) => {
      const ctx = makeCtx(root, filmDir, oRoot, runId, rawFilm, { env: cleanEnv(envExtra) });
      const key = buildMix.key(ctx);
      await runSteps(ctx, [mixStep]);
      return { key, status: ctx.steps[0].status, wav: fs.readFileSync(path.join(ctx.run.dir, 'audio', 'mix.wav'), 'utf8') };
    };

    // 1) 无 BYO / 无锁：生成程序化缓存且二次命中
    const rProc1 = await runWith('r-proc1');
    assert.equal(typeof rProc1.key, 'string');
    assert.deepEqual([rProc1.status, mixRuns, rProc1.wav], ['done', 1, 'WAV-1']);
    const rProc2 = await runWith('r-proc2');
    assert.deepEqual([rProc2.status, mixRuns, rProc2.wav], ['cached', 1, 'WAV-1']);

    // 2) 开启 BEIMING_SFX_ROOT（无锁）：不得命中旧程序化缓存，同路径重跑亦不复用陈旧外部录制
    const rByoA1 = await runWith('r-byo-a1', { BEIMING_SFX_ROOT: '/byo/lib-a' });
    assert.equal(rByoA1.key, null);
    assert.deepEqual([rByoA1.status, mixRuns, rByoA1.wav], ['done', 2, 'WAV-2']);
    const rByoA2 = await runWith('r-byo-a2', { BEIMING_SFX_ROOT: '/byo/lib-a' });
    assert.equal(rByoA2.key, null);
    assert.deepEqual([rByoA2.status, mixRuns, rByoA2.wav], ['done', 3, 'WAV-3']);

    // 3) 切换 BYO 库 / BEIMING_SFX_CONFIG：均不复用旧缓存
    const rByoB = await runWith('r-byo-b', { BEIMING_SFX_ROOT: '/byo/lib-b' });
    assert.equal(rByoB.key, null);
    assert.deepEqual([rByoB.status, mixRuns], ['done', 4]);
    const rByoCfg = await runWith('r-byo-cfg', { BEIMING_SFX_CONFIG: '/byo/sfx.json' });
    assert.equal(rByoCfg.key, null);
    assert.deepEqual([rByoCfg.status, mixRuns], ['done', 5]);

    // 4) 开启 BEIMING_SFX_OFFLINE=1：不复用旧程序化或 BYO 结果，准确失效重跑
    const rOff = await runWith('r-off', { BEIMING_SFX_ROOT: '/byo/lib-b', BEIMING_SFX_OFFLINE: '1' });
    assert.equal(typeof rOff.key, 'string');
    assert.notEqual(rOff.key, rProc1.key);
    assert.deepEqual([rOff.status, mixRuns], ['done', 6]);

    // 5) 关闭 BYO：新运行目录中从 BYO 切回无 BYO 准确重跑（不残留 BYO 产物）；原目录切回恢复程序化缓存而非 BYO 产物
    const freshOut = path.join(root, 'out-fresh');
    const rFreshByo = await runWith('r-fb1', { BEIMING_SFX_ROOT: '/byo/lib-a' }, freshOut);
    assert.deepEqual([rFreshByo.status, mixRuns], ['done', 7]);
    const rFreshOff = await runWith('r-fb2', {}, freshOut);
    assert.deepEqual([rFreshOff.status, mixRuns], ['done', 8]);
    const rBackProc = await runWith('r-back-proc');
    assert.deepEqual([rBackProc.status, rBackProc.wav], ['cached', 'WAV-1']);

    // 6) 有 audio.lock.json 时忽略 BYO 环境变量，100% 命中 mix@3 缓存
    fs.writeFileSync(path.join(filmDir, 'audio.lock.json'), JSON.stringify({ schema: 'beiming.audio-lock/1', policy: 'real_first', entries: {} }) + '\n');
    const rLock1 = await runWith('r-lock1', { BEIMING_SFX_ROOT: '/byo/lib-a' });
    assert.equal(typeof rLock1.key, 'string');
    assert.deepEqual([rLock1.status, mixRuns], ['done', 9]);
    const rLock2 = await runWith('r-lock2', { BEIMING_SFX_ROOT: '/byo/lib-b' });
    assert.equal(rLock2.key, rLock1.key);
    assert.deepEqual([rLock2.status, mixRuns], ['cached', 9]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}));
