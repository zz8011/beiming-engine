// SPDX-License-Identifier: MIT
// L2 硬验收测试（v2.3.0）：shot_id 契约、OTIO Clip.2 + org.wonderx.beiming、--audio-first Fail-Closed 与真实 WAV 自动帧长回填。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  BEIMING_OTIO_NS,
  SHOT_ID_MAX_LENGTH,
  SHOT_ID_RE,
  backfillShotFramesFromAudioMs,
  filmIrToOtio,
  isValidShotId,
  otioToFilmIr,
} from '../../core/kernel/otio-spine.mjs';
import { EXIT, FilmError } from '../../tools/film/lib/exit.mjs';
import { probeWavDurationMs, resolveAudioFirstPlan, writeAudioFirstOtio } from '../../tools/film/lib/audio-first.mjs';
import { effectiveFilm, writeEffectiveFilm } from '../../tools/film/lib/effective.mjs';
import { closeSession, openSession, planSession } from '../../tools/film/lib/session.mjs';
import { findPython } from '../../tools/film/lib/repo.mjs';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import { createServer } from '../../engine/render/lib/server.mjs';
import { pageSteps, videoArgs } from '../../engine/render/build.mjs';
import { validateFilm } from '../../engine/production/film-core.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const FILM_CLI = path.join(ROOT, 'tools/film/cli.mjs');

/** 生成合法 PCM 16-bit 单声道 RIFF/WAVE Buffer（用于真实 WAV 探测与回填测试）。 */
function makePcmWav(durationMs, { sampleRate = 48000, channels = 1 } = {}) {
  const numFrames = Math.round((durationMs * sampleRate) / 1000);
  const blockAlign = channels * 2;
  const dataSize = numFrames * blockAlign;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * blockAlign, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  // 写入确定性微弱正弦波（非全零）
  for (let i = 0; i < numFrames; i++) {
    const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 6000);
    for (let ch = 0; ch < channels; ch++) {
      buf.writeInt16LE(sample, 44 + (i * channels + ch) * 2);
    }
  }
  return buf;
}

function makeTempFilmDir(prefix = 'beiming-af-') {
  const base = path.join(ROOT, 'out', 'test-tmp');
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, prefix));
}

function writeMinimalFilm(dir, { shots, frameCount = 72, audio = { mode: 'none' }, id = 'af-sample' } = {}) {
  fs.mkdirSync(path.join(dir, 'audio'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><script>window.DUR=3;window.READY=true;window.render=()=>{};</script>\n');
  const film = {
    schemaVersion: 2,
    id,
    title: 'Audio-First Test',
    route: 'c',
    backend: 'canvas',
    output: { profile: 'web-1080p24', width: 1920, height: 1080, fps: 24, frameCount },
    shots,
    audio,
    credits: [{ role: 'author', name: 'test' }],
    aigc: { contains: false },
  };
  fs.writeFileSync(path.join(dir, 'film.json'), `${JSON.stringify(film, null, 2)}\n`);
}

let totalSamplesChecked = 0;

test('L2-1 负测：非法 shot_id（../a、空串、空格、点号、数字开头、非 ASCII/控制符、超长、保留键）全数 Fail-Closed', () => {
  assert.equal(SHOT_ID_RE.source, '^[A-Za-z][A-Za-z0-9_-]*$');
  assert.equal(SHOT_ID_MAX_LENGTH, 64);
  const validIds = ['S001', 'S01', 'Shot_B2', 'a', 'A'.repeat(64)];
  for (const id of validIds) {
    assert.equal(isValidShotId(id), true, `合法 shot_id 应放行: ${id}`);
    totalSamplesChecked += 1;
  }
  const illegalIds = ['../a', '', '   ', 'S 01', 'S01.1', '1S01', '镜1', 'S01\n', 'S01\x00', 'A'.repeat(65), 'constructor', '__proto__', 'Prototype'];
  for (const bad of illegalIds) {
    assert.equal(isValidShotId(bad), false, `非法 shot_id 必须拒绝: ${JSON.stringify(bad)}`);
    assert.throws(() => resolveAudioFirstPlan({
      film: { id: 'f', dir: ROOT, frameCount: 24, raw: {} },
      audio: { mode: 'none' },
      fps: 24,
      shots: [{ id: bad, in: 0, out: 24 }],
      width: 1920,
      height: 1080,
    }), err => err instanceof FilmError && err.exitCode === EXIT.CONTRACT && err.short === 'audio-first-invalid-shot-id');
    totalSamplesChecked += 1;
  }
});

test('L2-2 负测：损坏/缺必填键/未知 shot_id 的 OTIO Clip.2 与 org.wonderx.beiming 结构必红拦截', () => {
  const shots = [{ id: 'S001', in: 0, out: 24 }, { id: 'S002', in: 24, out: 48 }];
  // 未知 shot_id 必红
  assert.throws(() => backfillShotFramesFromAudioMs({ S999: 1000 }, shots, '24/1'), /已知镜头标识/);
  // 0 或负数实测毫秒必红
  assert.throws(() => backfillShotFramesFromAudioMs({ S001: 0 }, shots, '24/1'), /正整数实测毫秒/);
  assert.throws(() => backfillShotFramesFromAudioMs({ S001: -500 }, shots, '24/1'), /正整数实测毫秒/);
  totalSamplesChecked += 3;

  const filled = backfillShotFramesFromAudioMs({ S001: 1500, S002: 1000 }, shots, '24/1');
  const validOtio = filmIrToOtio({ id: 't', output: { fps: '24/1', size: [1920, 1080] }, shots: filled.shots });
  const baseClone = () => JSON.parse(JSON.stringify(validOtio));

  const corruptions = [
    tl => { tl.tracks.children[0].children[0].OTIO_SCHEMA = 'Clip.1'; },
    tl => { tl.tracks.children[0].children[0].name = '../escape'; },
    tl => { tl.tracks.children[0].children[0].metadata[BEIMING_OTIO_NS] = 'corrupt'; },
    tl => { delete tl.tracks.children[0].children[0].metadata[BEIMING_OTIO_NS].audio_backfill.fps; },
    tl => { tl.tracks.children[0].children[0].metadata[BEIMING_OTIO_NS].audio_backfill.measured_audio_ms = 0; },
    tl => { tl.tracks.children[0].children[0].metadata[BEIMING_OTIO_NS].audio_backfill.duration_frames = 999; },
    tl => { tl.tracks.children[0].children[0].metadata[BEIMING_OTIO_NS].audio_backfill.shot_id = 'S002'; },
    tl => { tl.tracks.children[0].children[0].metadata[BEIMING_OTIO_NS].audio_backfill.fps = '30/1'; },
    tl => { tl.tracks.children[0].children[0].metadata[BEIMING_OTIO_NS].audio_backfill.extra = 1; },
  ];
  for (const mutate of corruptions) {
    const broken = baseClone();
    mutate(broken);
    assert.throws(() => otioToFilmIr(broken));
    totalSamplesChecked += 1;
  }
});

test('L2-3 负测：--audio-first 遇到缺失/0字节/损坏/截断/0时长/路径逃逸/符号链接逃逸 WAV 必红 Fail-Closed（退出码 4）', async () => {
  const dir = makeTempFilmDir('af-neg-');
  const outsideFile = path.join(os.tmpdir(), `beiming-outside-${process.pid}-${Date.now()}.wav`);
  fs.writeFileSync(outsideFile, makePcmWav(1000));
  try {
    const emptyWav = path.join(dir, 'audio', 'empty.wav');
    const corruptWav = path.join(dir, 'audio', 'corrupt.wav');
    const zeroDurWav = path.join(dir, 'audio', 'zero.wav');
    const truncWav = path.join(dir, 'audio', 'trunc.wav');
    fs.mkdirSync(path.join(dir, 'audio'), { recursive: true });
    fs.writeFileSync(emptyWav, Buffer.alloc(0));
    fs.writeFileSync(corruptWav, Buffer.from('NOT_A_WAV_FILE_0123456789_0123456789_0123456789'));
    fs.writeFileSync(zeroDurWav, makePcmWav(0));
    const good = makePcmWav(1000);
    fs.writeFileSync(truncWav, good.subarray(0, 60)); // 声明大 data 但文件截断

    for (const badWav of [emptyWav, corruptWav, zeroDurWav, truncWav, path.join(dir, 'audio', 'missing.wav')]) {
      assert.throws(() => probeWavDurationMs(badWav), err => err instanceof FilmError && err.exitCode === EXIT.CONTRACT);
      totalSamplesChecked += 1;
    }

    // 路径逃逸（../）必红
    writeMinimalFilm(dir, {
      shots: [{ id: 'S001', in: 0, out: 24, audio: '../escape.wav' }],
      frameCount: 24,
    });
    assert.throws(() => planSession({ kind: 'build', filmArg: dir, opts: { audioFirst: true } }),
      err => err instanceof FilmError && err.exitCode === EXIT.CONTRACT && err.short === 'audio-first-path-escape');
    totalSamplesChecked += 1;

    // 符号链接逃逸必红（Linux/macOS）
    if (process.platform !== 'win32') {
      const linkPath = path.join(dir, 'audio', 'symlink.wav');
      fs.symlinkSync(outsideFile, linkPath);
      writeMinimalFilm(dir, {
        shots: [{ id: 'S001', in: 0, out: 24, audio: 'audio/symlink.wav' }],
        frameCount: 24,
      });
      assert.throws(() => planSession({ kind: 'build', filmArg: dir, opts: { audioFirst: true } }),
        err => err instanceof FilmError && err.exitCode === EXIT.CONTRACT && err.short === 'audio-first-path-escape');
      totalSamplesChecked += 1;
    }

    // CLI 端到端校验：--audio-first 遇到 0 时长 WAV 退出码严格为 4
    writeMinimalFilm(dir, {
      shots: [{ id: 'S001', in: 0, out: 24, audio: 'audio/zero.wav' }],
      frameCount: 24,
    });
    const res = spawnSync(process.execPath, [FILM_CLI, 'build', dir, '--audio-first', '--json'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    assert.equal(res.status, 4, `预期退出码 4，实际 ${res.status}: ${res.stderr}`);
    totalSamplesChecked += 1;
  } finally {
    await fsRetryRm(dir, { recursive: true, force: true });
    await fsRetryRm(outsideFile, { force: true });
  }
});

test('L2-4 & L2-5：真实 WAV 驱动 --audio-first 自动回填（Clip.2 + org.wonderx.beiming）与 voice 静态超时退出 4 对照', async () => {
  const dir = makeTempFilmDir('af-pos-');
  const runDir = path.join(dir, 'out', 'run-test');
  try {
    fs.mkdirSync(path.join(dir, 'audio'), { recursive: true });
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'audio', 'S001.wav'), makePcmWav(1500)); // 36 frames @24fps
    fs.writeFileSync(path.join(dir, 'audio', 'S002.wav'), makePcmWav(2250)); // 54 frames @24fps
    fs.writeFileSync(path.join(dir, 'audio', 'S003.wav'), makePcmWav(1250)); // 30 frames @24fps
    writeMinimalFilm(dir, {
      shots: [
        { id: 'S001', in: 0, out: 24, audio: 'audio/S001.wav' },
        { id: 'S002', in: 24, out: 48, audio: 'audio/S002.wav' },
        { id: 'S003', in: 48, out: 72, audio: 'audio/S003.wav' },
      ],
      frameCount: 72,
    });

    const plan = planSession({ kind: 'build', filmArg: dir, opts: { audioFirst: true } });
    assert.equal(plan.frames, 120);
    assert.deepEqual(plan.shots.map(s => [s.id, s.in, s.out]), [
      ['S001', 0, 36],
      ['S002', 36, 90],
      ['S003', 90, 120],
    ]);
    assert.equal(plan.effective, true);
    assert.equal(plan.audioFirst.audio_backfill_otio_patch.length, 3);

    // 落盘 film.effective.json 与 timeline.otio，并做 OTIO Clip.2 往返验证
    const eff = writeEffectiveFilm(runDir, plan.film, {
      profileId: plan.profile.id,
      width: plan.width,
      height: plan.height,
      fps: plan.fps,
      frames: plan.frames,
      shots: plan.shots,
      extraChanges: plan.audioFirst.changes,
    });
    const otioOut = writeAudioFirstOtio(runDir, plan.audioFirst.otio);
    const effDoc = JSON.parse(fs.readFileSync(eff.path, 'utf8'));
    assert.equal(effDoc.output.frameCount, 120);
    assert.deepEqual(effDoc.shots.map(s => [s.id, s.in, s.out]), [['S001', 0, 36], ['S002', 36, 90], ['S003', 90, 120]]);

    const otioDoc = JSON.parse(fs.readFileSync(otioOut.path, 'utf8'));
    assert.equal(otioDoc.OTIO_SCHEMA, 'Timeline.1');
    assert.equal(otioDoc.metadata[BEIMING_OTIO_NS].fps, '24/1');
    const clips = otioDoc.tracks.children[0].children;
    assert.equal(clips.length, 3);
    assert.deepEqual(clips.map(c => c.OTIO_SCHEMA), ['Clip.2', 'Clip.2', 'Clip.2']);
    assert.deepEqual(clips.map(c => c.name), ['S001', 'S002', 'S003']);
    assert.deepEqual(clips[0].metadata[BEIMING_OTIO_NS].audio_backfill, {
      duration_frames: 36,
      fps: '24/1',
      in_frame: 0,
      measured_audio_ms: 1500,
      out_frame: 36,
      shot_id: 'S001',
    });
    const roundTrip = otioToFilmIr(otioDoc);
    assert.deepEqual(roundTrip.shots.map(s => [s.id, s.in, s.out, s.audio_backfill.measured_audio_ms]), [
      ['S001', 0, 36, 1500],
      ['S002', 36, 90, 2250],
      ['S003', 90, 120, 1250],
    ]);
    totalSamplesChecked += 3;

    // 对照 engine.audio.voice：未开 --audio-first 静态超时退出 4；开启 --audio-first 放行
    const py = await findPython(process.env);
    if (py.ok) {
      fs.writeFileSync(path.join(dir, 'film.json'), `${JSON.stringify({
        schemaVersion: 2,
        id: 'af-voice',
        title: 'Voice Static vs Audio-First',
        route: 'c',
        backend: 'canvas',
        output: { profile: 'web-1080p24', width: 1920, height: 1080, fps: 24, frameCount: 24 }, // 仅 1 秒静态片长
        shots: [{ id: 'S001', in: 0, out: 24 }],
        audio: { mode: 'none' },
        credits: [{ role: 'author', name: 'test' }],
        aigc: { contains: false },
      }, null, 2)}\n`);
      fs.writeFileSync(path.join(dir, 'dialogue.json'), `${JSON.stringify({
        schema: 'beiming.dialogue/1',
        speakers: { narrator: { provider: 'synthetic' } },
        lines: [{ id: 'L1', speaker: 'narrator', text: '这是一段超过静态一秒预设时长的测试对白', at: 0, audio: 'audio/S002.wav' }],
      }, null, 2)}\n`);
      const outStatic = path.join(dir, 'out', 'voice-static');
      const outAf = path.join(dir, 'out', 'voice-af');
      const rStatic = spawnSync(py.cmd, [...py.args, '-m', 'engine.audio.voice', 'build', dir, '--out', outStatic, '--json'], {
        cwd: ROOT,
        encoding: 'utf8',
      });
      assert.equal(rStatic.status, 4, `未开 --audio-first 静态超时应退出 4，实际 ${rStatic.status}: ${rStatic.stderr}`);
      const rAf = spawnSync(py.cmd, [...py.args, '-m', 'engine.audio.voice', 'build', dir, '--out', outAf, '--audio-first', '--json'], {
        cwd: ROOT,
        encoding: 'utf8',
      });
      assert.equal(rAf.status, 0, `开启 --audio-first 应放行退出 0，实际 ${rAf.status}: ${rAf.stderr}`);
      const voiceManifest = JSON.parse(fs.readFileSync(path.join(outAf, 'voice.json'), 'utf8'));
      assert.equal(voiceManifest.audioFirst, true);
      assert.ok(voiceManifest.frames >= 54, `回填后 frames 应 >= 54，实际 ${voiceManifest.frames}`);
      totalSamplesChecked += 2;
    }
  } finally {
    await fsRetryRm(dir, { recursive: true, force: true });
  }
});

test('Codex-R1 回归 [P1/P2×4]：有效时间线透传渲染与还原、FPS+Audio-First 组合换算、WAV blockAlign/byteRate 强检、局部二次回填、Node voice CLI --audio-first', async () => {
  // [P2 #4] 局部二次回填同步更新后移镜头保留的 audio_backfill.in_frame / out_frame
  const initShots = [{ id: 'S001', in: 0, out: 24 }, { id: 'S002', in: 24, out: 48 }];
  const pass1 = backfillShotFramesFromAudioMs({ S001: 1000, S002: 1000 }, initShots, '24/1');
  assert.deepEqual(pass1.shots.map(s => [s.id, s.in, s.out]), [['S001', 0, 24], ['S002', 24, 48]]);
  const pass2 = backfillShotFramesFromAudioMs({ S001: 1500 }, pass1.shots, '24/1');
  assert.deepEqual(pass2.shots.map(s => [s.id, s.in, s.out]), [['S001', 0, 36], ['S002', 36, 60]]);
  assert.equal(pass2.shots[1].audio_backfill.in_frame, 36);
  assert.equal(pass2.shots[1].audio_backfill.out_frame, 60);
  assert.equal(pass2.shots[1].audio_backfill.duration_frames, 24);
  const otio2 = filmIrToOtio({ id: 'partial-rebackfill', output: { fps: '24/1', size: [1920, 1080] }, shots: pass2.shots });
  const rt2 = otioToFilmIr(otio2);
  assert.equal(rt2.shots[1].audio_backfill.in_frame, 36);
  assert.equal(rt2.shots[1].audio_backfill.out_frame, 60);
  totalSamplesChecked += 2;

  // [P2 #2] --audio-first + 换 FPS profile：shot 替换与 events/holds/posterFrame/qa 帧率换算独立执行
  const fakeFilm = {
    id: 'fps-af',
    file: path.join(ROOT, 'films/fake/film.json'),
    width: 1920,
    height: 1080,
    fps: 24,
    frameCount: 48,
    raw: {
      schemaVersion: 2,
      id: 'fps-af',
      output: { profile: 'web-1080p24', width: 1920, height: 1080, fps: 24, frameCount: 48 },
      shots: [{ id: 'S001', in: 0, out: 48 }],
      events: [{ id: 'ev1', frame: 24, shot: 'S001' }],
      holds: [{ from: 12, to: 24 }],
      posterFrame: 24,
      qa: { intentional: [{ in: 0, out: 12 }], waivers: [{ frames: [12, 24] }] },
    },
  };
  const effRes = effectiveFilm(fakeFilm, {
    profileId: 'vertical-1080x1920-30',
    width: 1080,
    height: 1920,
    fps: 30,
    frames: 90,
    shots: [{ id: 'S001', in: 0, out: 90 }],
    extraChanges: ['Audio-First 回填 1 镜'],
  });
  assert.equal(effRes.raw.shots[0].out, 90);
  assert.equal(effRes.raw.events[0].frame, 30, 'events 帧号应按 30/24 换算');
  assert.deepEqual(effRes.raw.holds[0], { from: 15, to: 30 }, 'holds 区间应按 30/24 换算');
  assert.equal(effRes.raw.posterFrame, 30, 'posterFrame 应按 30/24 换算');
  assert.deepEqual(effRes.raw.qa.intentional[0], { in: 0, out: 15 });
  assert.deepEqual(effRes.raw.qa.waivers[0].frames, [15, 30]);
  totalSamplesChecked += 4;

  // [P2 #3] 损坏的 WAV blockAlign / byteRate 必须 Fail-Closed 拒收
  const dir = makeTempFilmDir('af-r1-');
  try {
    fs.mkdirSync(path.join(dir, 'audio'), { recursive: true });
    const badBlockAlignWav = makePcmWav(1000, { sampleRate: 48000, channels: 1 });
    badBlockAlignWav.writeUInt16LE(1, 32); // 16-bit mono 应为 2，篡改为 1
    const badBlockAlignPath = path.join(dir, 'audio', 'bad-align.wav');
    fs.writeFileSync(badBlockAlignPath, badBlockAlignWav);
    assert.throws(() => probeWavDurationMs(badBlockAlignPath),
      err => err instanceof FilmError && err.exitCode === EXIT.CONTRACT && err.short === 'audio-first-invalid-wav');

    const badByteRateWav = makePcmWav(1000, { sampleRate: 48000, channels: 1 });
    badByteRateWav.writeUInt32LE(48000, 28); // 应为 96000，篡改为 48000
    const badByteRatePath = path.join(dir, 'audio', 'bad-byterate.wav');
    fs.writeFileSync(badByteRatePath, badByteRateWav);
    assert.throws(() => probeWavDurationMs(badByteRatePath),
      err => err instanceof FilmError && err.exitCode === EXIT.CONTRACT && err.short === 'audio-first-invalid-wav');
    totalSamplesChecked += 2;

    // [P1-1] openSession --audio-first 零写源 film.json（含模拟 SIGKILL 未 closeSession 与并发双 --out-root），HTTP 带外只读覆盖返回 36 帧
    const wav1500 = path.join(dir, 'audio', 'S001.wav');
    fs.writeFileSync(wav1500, makePcmWav(1500)); // 36 帧 @ 24fps，静态 film.json 为 24 帧
    writeMinimalFilm(dir, {
      shots: [{ id: 'S001', in: 0, out: 24, audio: 'audio/S001.wav' }],
      frameCount: 24,
      audio: { mode: 'none' },
    });
    const filmJsonPath = path.join(dir, 'film.json');
    const origFilmBytes = fs.readFileSync(filmJsonPath);
    const origFilmSha = createHash('sha256').update(origFilmBytes).digest('hex');
    const origMtimeMs = fs.statSync(filmJsonPath).mtimeMs;
    const outA = path.join(dir, 'out-a');
    const outB = path.join(dir, 'out-b');

    // ① 模拟 SIGKILL（openSession 期间未调用 closeSession）：源 film.json 字节/sha256/mtime 100% 未变，HTTP setFileOverride 读到 36 帧
    const ctxA = await openSession({
      command: 'build',
      kind: 'build',
      filmArg: dir,
      opts: { audioFirst: true, noQa: true, outRoot: outA },
      preflightFn: async () => {},
    });
    try {
      assert.equal(ctxA.frames, 36);
      assert.equal(createHash('sha256').update(fs.readFileSync(filmJsonPath)).digest('hex'), origFilmSha, 'openSession 期间严禁写入源 film.json');
      assert.equal(fs.statSync(filmJsonPath).mtimeMs, origMtimeMs, 'openSession 期间源 film.json mtime 严禁变化');
      assert.ok(fs.existsSync(ctxA.art.otio));
      assert.ok(fs.existsSync(ctxA.filmEffective.path));

      // 验证本地 HTTP 服务带外拦截 /film.json 响应直接返回 36 帧 film.effective.json（含 pageDir !== filmDir 镜像覆盖与并发句柄令牌栈）
      const srv = createServer({ root: ROOT });
      await srv.listen(0);
      try {
        srv.allowRoot(dir);
        const relUrl = `/${path.relative(ROOT, filmJsonPath).split(path.sep).join('/')}`;
        const d0 = srv.setFileOverride(filmJsonPath, ctxA.filmEffective.path);
        const d1 = srv.setFileOverride(filmJsonPath, ctxA.filmEffective.path);
        const resp = await fetch(`http://127.0.0.1:${srv.port}${relUrl}`);
        assert.equal(resp.status, 200);
        const served = await resp.json();
        assert.equal(served.output.frameCount, 36, 'HTTP 注入路径必须真实返回回填后的 36 帧');
        assert.equal(served.shots[0].out, 36);
        d0();
        d0(); // 幂等：重复释放同一句柄不影响仍在生效的 d1
        const respAfterD0 = await fetch(`http://127.0.0.1:${srv.port}${relUrl}`);
        assert.equal(respAfterD0.status, 200);
        const servedAfterD0 = await respAfterD0.json();
        assert.equal(servedAfterD0.output.frameCount, 36, '释放 d0 后只要 d1 仍存活，/film.json 必须继续返回 36 帧 effective');
        d1();
        d1(); // 幂等：栈空删除后再次调用不报错
        const respOrig = await fetch(`http://127.0.0.1:${srv.port}${relUrl}`);
        const servedOrig = await respOrig.json();
        assert.equal(servedOrig.output.frameCount, 24, '全部并发句柄释放后立即恢复读取未改动的 24 帧源 film.json');
      } finally {
        await srv.close();
      }

      // ② 双并发 --out-root（outA + outB）交叉执行，源 film.json 100% 零篡改
      const ctxB = await openSession({
        command: 'build',
        kind: 'build',
        filmArg: dir,
        opts: { audioFirst: true, noQa: true, outRoot: outB },
        preflightFn: async () => {},
      });
      await closeSession(ctxB, { complete: false });
    } finally {
      await closeSession(ctxA, { complete: false });
    }
    assert.equal(createHash('sha256').update(fs.readFileSync(filmJsonPath)).digest('hex'), origFilmSha, '并发双 --out-root 结束后源 film.json sha256 必须 100% 未变');
    assert.equal(fs.statSync(filmJsonPath).mtimeMs, origMtimeMs, '并发双 --out-root 结束后源 film.json mtime 必须 100% 未变');
    totalSamplesChecked += 4;

    // [P2 #5] 公仓 Node CLI (tools/audio/voice.mjs) 接受 --audio-first 并正确透传给 Python 入口
    const py = await findPython(process.env);
    if (py.ok) {
      fs.writeFileSync(path.join(dir, 'dialogue.json'), `${JSON.stringify({
        schema: 'beiming.dialogue/1',
        speakers: { narrator: { provider: 'synthetic' } },
        lines: [{ id: 'L1', speaker: 'narrator', text: '测试公仓 Node CLI 透传 audio-first', at: 0, audio: 'audio/S001.wav' }],
      }, null, 2)}\n`);
      const outVoiceNode = path.join(dir, 'out', 'voice-node-cli');
      const rNode = spawnSync(process.execPath, [
        path.join(ROOT, 'tools/audio/voice.mjs'), 'build', dir, '--out', outVoiceNode, '--audio-first', '--json',
      ], { cwd: ROOT, encoding: 'utf8' });
      assert.equal(rNode.status, 0, `tools/audio/voice.mjs --audio-first 应退出 0，实际 ${rNode.status}: ${rNode.stderr}`);
      const manifest = JSON.parse(fs.readFileSync(path.join(outVoiceNode, 'voice.json'), 'utf8'));
      assert.equal(manifest.audioFirst, true);
      assert.ok(manifest.frames >= 36);
      totalSamplesChecked += 1;
    }
  } finally {
    await fsRetryRm(dir, { recursive: true, force: true });
  }
});

test('Codex-R2 回归 [P2×2]：k===1 扩镜后事件偏移重算、B 路线 --audio-first Fail-Closed', async () => {
  // [P2 #2] k === 1（同 24fps）时 --audio-first 扩展 S1 后，S2 绑定事件（含 end 帧）随 S2 偏移后移且不越界
  const sameFpsFilm = {
    id: 'shift-events',
    file: path.join(ROOT, 'films/fake/film.json'),
    width: 1920,
    height: 1080,
    fps: 24,
    frameCount: 48,
    raw: {
      schemaVersion: 2,
      id: 'shift-events',
      output: { profile: 'web-1080p24', width: 1920, height: 1080, fps: 24, frameCount: 48 },
      shots: [{ id: 'S001', in: 0, out: 24 }, { id: 'S002', in: 24, out: 48 }],
      events: [
        { id: 'ev_s1', frame: 6, end: 12, shot: 'S001' },
        { id: 'ev_s2', frame: 30, end: 36, shot: 'S002' },
      ],
    },
  };
  const shifted = effectiveFilm(sameFpsFilm, {
    profileId: 'web-1080p24',
    width: 1920,
    height: 1080,
    fps: 24,
    frames: 60,
    shots: [{ id: 'S001', in: 0, out: 36 }, { id: 'S002', in: 36, out: 60 }],
    extraChanges: ['Audio-First 回填 2 镜'],
  });
  assert.equal(shifted.raw.events[0].frame, 6);
  assert.equal(shifted.raw.events[0].end, 12);
  assert.equal(shifted.raw.events[1].frame, 42, 'S1 扩 12 帧后 S2 事件起点应从 30 后移至 42');
  assert.equal(shifted.raw.events[1].end, 48, 'S1 扩 12 帧后 S2 事件终点应从 36 后移至 48');
  assert.ok(shifted.raw.events[1].frame >= 36 && shifted.raw.events[1].frame < 60);
  assert.ok(shifted.raw.events[1].end <= 60);
  totalSamplesChecked += 2;

  // [P2 #3] B 路线（native）启用 --audio-first 明确 Fail-Closed 报错拒绝
  const dirB = makeTempFilmDir('af-route-b-');
  try {
    fs.writeFileSync(path.join(dirB, 'film.json'), `${JSON.stringify({
      schemaVersion: 2,
      id: 'af-native-b',
      title: 'Native Route B',
      route: 'b',
      backend: 'native',
      output: { profile: 'web-1080p24', width: 1920, height: 1080, fps: 24, frameCount: 24 },
      shots: [{ id: 'S001', in: 0, out: 24 }],
      credits: [{ role: 'author', name: 'test' }],
      aigc: { contains: false },
    }, null, 2)}\n`);
    assert.throws(() => planSession({ kind: 'build', filmArg: dirB, opts: { audioFirst: true } }),
      err => err instanceof FilmError && err.exitCode === EXIT.CONTRACT && err.short === 'audio-first-native-unsupported');
    totalSamplesChecked += 1;
  } finally {
    await fsRetryRm(dirB, { recursive: true, force: true });
  }
});

test('P1-2 回归（真实 validateFilm 断言）：Case 1A 缩帧 96->48、Case 1B 扩镜 96->120、Case 1C 跨镜 24->30fps、M3b actorClockOrigin 与 markFrames', () => {
  const makeBaseFilm = (overrides = {}) => ({
    id: 'p12-valid',
    file: path.join(ROOT, 'films/p12-valid/film.json'),
    width: 1920,
    height: 1080,
    fps: 24,
    frameCount: 96,
    raw: {
      schemaVersion: 2,
      id: 'p12-valid',
      title: 'P1-2 Validation Film',
      route: 'c',
      backend: 'canvas',
      output: { profile: 'web-1080p24', width: 1920, height: 1080, fps: 24, frameCount: 96 },
      shots: [
        { id: 'S001', in: 0, out: 48, transition: 'cut', tracks: [{ id: 'hero', step: 2 }], actorClockOrigin: { hero: 0 } },
        { id: 'S002', in: 48, out: 96, transition: 'cut', tracks: [{ id: 'hero', step: 2 }], actorClockOrigin: { hero: 40 } },
      ],
      events: [
        { id: 'ev1', frame: 12, shot: 'S001' },
        { id: 'ev2', frame: 60, end: 72, shot: 'S002' },
      ],
      posterFrame: 80,
      qa: {
        intentional: [{ kind: 'black', in: 50, out: 70, reason: 'dark beat' }],
        waivers: [{ check: 'visual.flash', frames: [52, 84], reason: 'stylized flash', approvedBy: '用户', quote: '保留这一段闪烁效果', source: 'review' }],
      },
      credits: [],
      aigc: { contains: false },
      ...overrides,
    },
  });

  // Case 1A：96->48 (k=1) 缩帧后 actorClockOrigin / posterFrame / qa.intentional / qa.waivers 全过 validateFilm 0 错
  const filmA = makeBaseFilm();
  const resA = effectiveFilm(filmA, {
    profileId: 'web-1080p24', width: 1920, height: 1080, fps: 24, frames: 48,
    shots: [{ id: 'S001', in: 0, out: 24 }, { id: 'S002', in: 24, out: 48 }],
    extraChanges: ['Audio-First 缩帧 96 -> 48'],
  });
  assert.equal(resA.raw.shots[1].actorClockOrigin.hero, 23, 'M3b: actorClockOrigin 必须保留并按时间线映射且钳位到 <= shot.in (24)');
  assert.ok(resA.raw.shots[1].actorClockOrigin.hero <= resA.raw.shots[1].in);
  assert.ok(resA.raw.posterFrame >= 0 && resA.raw.posterFrame < 48);
  const valA = validateFilm(resA.raw, { checkFiles: false });
  const errsA = valA.diagnostics.filter(d => d.level === 'error');
  assert.equal(errsA.length, 0, `Case 1A validateFilm 应 0 错，实际：${JSON.stringify(errsA)}`);
  assert.equal(valA.ok, true);

  // Case 1B：96->120 (k=1) 扩镜（S001: 0..72, S002: 72..120），S002 绑定的 qa.intentional 正确随 S002 移至 [72, 120) 内且过 validateFilm
  const filmB = makeBaseFilm();
  const resB = effectiveFilm(filmB, {
    profileId: 'web-1080p24', width: 1920, height: 1080, fps: 24, frames: 120,
    shots: [{ id: 'S001', in: 0, out: 72 }, { id: 'S002', in: 72, out: 120 }],
    extraChanges: ['Audio-First 扩镜 96 -> 120'],
  });
  assert.deepEqual(resB.raw.qa.intentional[0], { kind: 'black', in: 74, out: 94, reason: 'dark beat' }, 'Case 1B: S002 qa.intentional 应随 S002 移至 [72, 120)');
  assert.equal(resB.raw.events[1].frame, 84);
  assert.equal(resB.raw.events[1].end, 96);
  const valB = validateFilm(resB.raw, { checkFiles: false });
  const errsB = valB.diagnostics.filter(d => d.level === 'error');
  assert.equal(errsB.length, 0, `Case 1B validateFilm 应 0 错，实际：${JSON.stringify(errsB)}`);
  assert.equal(valB.ok, true);

  // Case 1C：普通 24->30fps（未开 --audio-first）跨镜事件 {frame:40, end:60, shot:"S001"} 重算为 end=75 不截断
  const filmC = makeBaseFilm({
    events: [{ id: 'cross', frame: 40, end: 60, shot: 'S001' }],
  });
  const resC = effectiveFilm(filmC, {
    profileId: 'vertical-1080x1920-30', width: 1080, height: 1920, fps: 30, frames: 120,
  });
  assert.equal(resC.raw.events[0].frame, 50, 'Case 1C: 40 * 1.25 = 50');
  assert.equal(resC.raw.events[0].end, 75, 'Case 1C: 跨镜终点 60 * 1.25 = 75，严禁截断到 S001.out=60');
  const valC = validateFilm(resC.raw, { checkFiles: false });
  const errsC = valC.diagnostics.filter(d => d.level === 'error');
  assert.equal(errsC.length, 0, `Case 1C validateFilm 应 0 错，实际：${JSON.stringify(errsC)}`);
  assert.equal(valC.ok, true);

  // M3b 变异击杀断言：确认 actorClockOrigin 未被丢失且合法
  assert.ok(resA.raw.shots[1].actorClockOrigin && typeof resA.raw.shots[1].actorClockOrigin.hero === 'number');
  assert.ok(resB.raw.shots[1].actorClockOrigin && resB.raw.shots[1].actorClockOrigin.hero <= resB.raw.shots[1].in);
  totalSamplesChecked += 5;
});

test('P1-2 回归（击杀 M2 变异）：video.key 剥离 run.id 路径实现跨 runDir 缓存命中、probe/video 真实透传 --effective-film 与 markFrames 偏移', async () => {
  const dir = makeTempFilmDir('af-m2-');
  try {
    const filmDir = path.join(dir, 'film');
    const pageDir = path.join(dir, 'page');
    fs.mkdirSync(path.join(filmDir, 'audio'), { recursive: true });
    fs.mkdirSync(pageDir, { recursive: true });
    fs.writeFileSync(path.join(filmDir, 'audio', 'S001.wav'), makePcmWav(1000)); // 24 帧 @ 24fps
    fs.writeFileSync(path.join(filmDir, 'audio', 'S002.wav'), makePcmWav(2000)); // 48 帧 @ 24fps -> 总 72 帧
    fs.writeFileSync(path.join(filmDir, 'index.html'), '<!doctype html><script>window.DUR=3;window.READY=true;window.render=()=>{};</script>\n');
    fs.writeFileSync(path.join(pageDir, 'index.html'), '<!doctype html><script>window.DUR=3;window.READY=true;window.render=()=>{};</script>\n');
    fs.writeFileSync(path.join(filmDir, 'film.json'), `${JSON.stringify({
      schemaVersion: 2,
      id: 'm2-film',
      title: 'M2 Regression',
      route: 'c',
      backend: 'canvas',
      output: { profile: 'web-1080p24', width: 1920, height: 1080, fps: 24, frameCount: 48 },
      shots: [
        { id: 'S001', in: 0, out: 24, audio: 'audio/S001.wav' },
        { id: 'S002', in: 24, out: 48, audio: 'audio/S002.wav' },
      ],
      events: [
        { id: 'ev1', frame: 10, shot: 'S001' },
        { id: 'ev2', frame: 36, shot: 'S002' },
      ],
      credits: [],
      aigc: { contains: false },
    }, null, 2)}\n`);

    // 1) markFrames 在 --audio-first 扩镜后与 S002 边界偏移同步（S002 从 24..48 -> 24..72，原 36 仍落在 36；若 S001 扩到 36 帧则原 S002 帧 36 -> 48）
    fs.writeFileSync(path.join(filmDir, 'audio', 'S001.wav'), makePcmWav(1500)); // 36 帧
    const planned = planSession({ kind: 'build', filmArg: filmDir, opts: { audioFirst: true, noQa: true, outRoot: path.join(dir, 'out-plan') } });
    assert.equal(planned.frames, 84);
    assert.deepEqual(planned.markFrames, [10, 48], 'planSession markFrames 必须按 S002 新起点 (36 + 12 = 48) 重算');

    // 2) 同一 filmEffective.picture 在不同 outRoot / runDir 下 video.key 完全一致，且 videoArgs 不含 --effective-film / --film-dir / runDir
    const steps = pageSteps({ kind: 'build' });
    const probeStep = steps.find(s => s.id === 'probe');
    const videoStep = steps.find(s => s.id === 'video');
    const hashJson = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
    const makeCtx = (runDir, effPath, effSha) => {
      const work = path.join(runDir, 'work');
      fs.mkdirSync(work, { recursive: true });
      const execCalls = [];
      return {
        execCalls,
        ctx: {
          width: 1920, height: 1080, fps: 24, frames: 84, anyFps: false, query: null,
          opts: { workers: 2, gpu: 'software-ok', renderer: 'playwright', timeout: 0, stall: 0 },
          profile: { id: 'web-1080p24', width: 1920, height: 1080, fps: 24, custom: false, sizeOverride: false },
          film: { dir: filmDir, pageDir, fps: 24, raw: {} },
          filmEffective: { path: effPath, picture: effSha },
          run: { dir: runDir, work },
          meta: { probe: { gpu: 'mock-gpu' } },
          tools: { playwright: '1.0', browser: 'chrome', ffmpeg: '7.0' },
          supports: () => true,
          hashJson,
          hashTree: p => `tree:${path.basename(p)}`,
          fileHash: p => `file:${path.basename(p)}`,
          warn: () => {},
          fail: (code, short, msg) => { throw new Error(`${code}:${short}:${msg}`); },
          relLog: s => `${s}.log`,
          media: {
            probe: async () => ({ frames: 84, width: 1920, height: 1080, fps: 24, fpsRaw: '24/1', color: 'bt709', pixFmt: 'yuv420p' }),
            encoderInfo: () => 'libx264',
          },
          exec: async (bin, args) => {
            execCalls.push({ bin, args });
            const probeIdx = args.indexOf('--probe');
            if (probeIdx >= 0) {
              fs.writeFileSync(args[probeIdx + 1], JSON.stringify({ dur: 84 / 24, gpu: 'mock-gpu', software: false, evCount: 0, hasTimeline: false, hasTexts: true, renderFps: 24, title: 'M2' }));
            }
            return { code: 0, stdout: '', stderr: '' };
          },
        },
      };
    };

    const runDirA = path.join(dir, 'out-a', '20261227-000001-aaaa');
    const runDirB = path.join(dir, 'out-b', '20261227-000002-bbbb');
    const effPathA = path.join(runDirA, 'film.effective.json');
    const effPathB = path.join(runDirB, 'film.effective.json');
    const wrapA = makeCtx(runDirA, effPathA, 'deadbeef'.repeat(8));
    const wrapB = makeCtx(runDirB, effPathB, 'deadbeef'.repeat(8));
    const wrapC = makeCtx(runDirB, effPathB, 'cafebabe'.repeat(8));

    const vArgsA = videoArgs(wrapA.ctx);
    assert.ok(!vArgsA.includes('--effective-film'), 'videoArgs 禁止包含 --effective-film（否则 runDir 会污染 video.key）');
    assert.ok(!vArgsA.includes('--film-dir'), 'videoArgs 禁止包含 --film-dir');
    assert.ok(!vArgsA.some(a => a.includes('out-a') || a.includes('20261227-000001-aaaa')), 'videoArgs 禁止包含 runDir');

    const keyA = await videoStep.key(wrapA.ctx);
    const keyB = await videoStep.key(wrapB.ctx);
    const keyC = await videoStep.key(wrapC.ctx);
    assert.equal(keyA, keyB, '同 filmEffective.picture 不同 outRoot/runDir 下 video.key 必须完全一致');
    assert.notEqual(keyA, keyC, '不同 filmEffective.picture 必须产生不同 video.key');

    // 3) probe.run 与 video.run 必须真实向子进程透传 --effective-film（以及 pageDir !== filmDir 时的 --film-dir），击杀 M2 变异
    await probeStep.run(wrapA.ctx);
    await videoStep.run(wrapA.ctx);
    const probeCall = wrapA.execCalls.find(c => c.args[0].endsWith('events.mjs'));
    const videoCall = wrapA.execCalls.find(c => c.args[0].endsWith('video.mjs'));
    assert.ok(probeCall, 'probe.run 必须调用 events.mjs');
    assert.ok(videoCall, 'video.run 必须调用 video.mjs');
    assert.equal(probeCall.args[probeCall.args.indexOf('--effective-film') + 1], effPathA, 'probe.run 必须透传 --effective-film');
    assert.equal(probeCall.args[probeCall.args.indexOf('--film-dir') + 1], filmDir, 'probe.run 跨目录必须透传 --film-dir');
    assert.equal(videoCall.args[videoCall.args.indexOf('--effective-film') + 1], effPathA, 'video.run 必须透传 --effective-film');
    assert.equal(videoCall.args[videoCall.args.indexOf('--film-dir') + 1], filmDir, 'video.run 跨目录必须透传 --film-dir');
    assert.equal(videoCall.args[videoCall.args.indexOf('--qa-film') + 1], effPathA, 'video.run 必须透传 --qa-film');
    totalSamplesChecked += 4;
  } finally {
    await fsRetryRm(dir, { recursive: true, force: true });
  }
});

test('样本分母守卫：audio_first_samples_checked > 0（0 样本判 FAIL）', () => {
  console.log(`audio_first_samples_checked=${totalSamplesChecked}`);
  assert.ok(totalSamplesChecked >= 20, `样本数不足：${totalSamplesChecked}`);
});
