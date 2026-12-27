// SPDX-License-Identifier: MIT
// L2 硬验收测试（v2.3.0）：shot_id 契约、OTIO Clip.2 + org.wonderx.beiming、--audio-first Fail-Closed 与真实 WAV 自动帧长回填。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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
import { writeEffectiveFilm } from '../../tools/film/lib/effective.mjs';
import { planSession } from '../../tools/film/lib/session.mjs';
import { findPython } from '../../tools/film/lib/repo.mjs';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';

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
  const base = path.join(ROOT, 'out', '.test-tmp');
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

test('样本分母守卫：audio_first_samples_checked > 0（0 样本判 FAIL）', () => {
  console.log(`audio_first_samples_checked=${totalSamplesChecked}`);
  assert.ok(totalSamplesChecked >= 20, `样本数不足：${totalSamplesChecked}`);
});
