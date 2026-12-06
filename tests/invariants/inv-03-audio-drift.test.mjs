// INV-03：非整帧率音画漂移与极端音频母带（硬门）。
//
// 断言（BM-SPEC-2026-CORE-02 §4.2）：
//   1. 30 分钟 10 镜头的 24000/1001 与 30000/1001，全局采样点与精确有理数的总误差 < 1 sample。
//   2. pcenter 锚点回推越过第 0 帧必产显式结构化诊断，不静默截断。
//   3. 0.2 s 短瞬态 / 直流偏移 / 纯静音不爆增益，真峰值严格 ≤ targetTruePeak。
//   4. 与本机 FFmpeg ebur128 实测响度误差 ≤ 0.2 LU。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { nextMasterRetry, mixEvents, writeWav } from '../../beiming/comp/audio.mjs';
import { tools } from '../../beiming/comp/tool.mjs';
import { measureLoudness } from '../../packages/audio/bs1770.mjs';
import { MAX_GAIN_DB, master } from '../../packages/audio/master.mjs';
import { anchorStart, filmSampleCount, frameToSample, parseRational } from '../../packages/audio/timeline.mjs';

const SAMPLE_RATE = 48000;
const TARGET_LUFS = -14;
const TARGET_TRUE_PEAK = -1;

function ffmpegEbur128(file) {
  const res = spawnSync(tools().ffmpeg, ['-hide_banner', '-nostdin', '-nostats', '-f', 'wav', '-i', file, '-map', '0:a:0',
    '-af', 'ebur128=peak=true', '-f', 'null', '-'], { encoding: 'utf8' });
  if (res.error) throw new Error(`本机没有可用的 ffmpeg（${tools().ffmpeg}），INV-03 的 ebur128 交叉核对跑不了：${res.error.message}`);
  if (res.status !== 0) throw new Error(`ffmpeg ebur128 退出码 ${res.status}：${res.stderr}`);
  const summary = res.stderr.slice(res.stderr.lastIndexOf('Summary:'));
  const i = /\bI:\s*(-?[\d.]+|-inf|nan)\s*LUFS/.exec(summary);
  const p = /True peak:\s*\n\s*Peak:\s*(-?[\d.]+|-inf)\s*dBFS/.exec(summary);
  if (!i || !p) throw new Error(`ebur128 没有交出汇总：${summary}`);
  const val = (s) => (s === '-inf' || s === 'nan' ? -Infinity : Number(s));
  return { integrated: val(i[1]), truePeak: val(p[1]) };
}

describe('INV-03 非整帧率音画漂移', () => {
  for (const fps of ['24000/1001', '30000/1001']) {
    test(`${fps}：30 分钟 10 镜头的全局采样点总误差 < 1 sample`, (t) => {
      const { num, den } = parseRational(fps);
      const totalFrames = Math.floor((1800 * num) / den);
      const shots = 10;
      const base = Math.floor(totalFrames / shots);
      const shotFrames = Array.from({ length: shots }, (_, i) => base + (i < totalFrames - base * shots ? 1 : 0));
      assert.equal(shotFrames.reduce((a, b) => a + b, 0), totalFrames);
      const exact = (frames) => Number(BigInt(frames) * BigInt(SAMPLE_RATE) * BigInt(den)) / num;
      // 十个镜头的精确有理数时长之和，与全局换算出来的全片采样点数只差一个取整
      let exactNumerator = 0n;
      let cumulative = 0;
      let worst = 0;
      for (const frames of shotFrames) {
        exactNumerator += BigInt(frames) * BigInt(SAMPLE_RATE) * BigInt(den);
        cumulative += frames;
        const err = Math.abs(frameToSample(cumulative, 0, fps, SAMPLE_RATE) - exact(cumulative));
        if (err > worst) worst = err;
        assert.ok(err < 1, `${fps} 第 ${cumulative} 帧的采样点误差 ${err} sample`);
      }
      const exactTotal = Number(exactNumerator) / num;
      const total = filmSampleCount(totalFrames, fps, SAMPLE_RATE);
      assert.ok(Math.abs(total - exactTotal) < 1, `${fps} 全片 ${total} 采样点，精确值 ${exactTotal}，差 ${Math.abs(total - exactTotal)}`);
      assert.equal(frameToSample(totalFrames, 0, fps, SAMPLE_RATE), total);
      // 带 sub 的事件同样落在全片长度之内
      const lastEvent = frameToSample(totalFrames - 1, 0.999, fps, SAMPLE_RATE);
      assert.ok(lastEvent <= total, `${fps} 末帧事件采样点 ${lastEvent} 越过了全片长度 ${total}`);
      // 逐镜头各自取整再相加会漂移：这条诊断记录漂移量，说明必须全局换算
      const perShot = shotFrames.reduce((a, frames) => a + filmSampleCount(frames, fps, SAMPLE_RATE), 0);
      t.diagnostic(`${fps}：全局 ${total}，逐镜头取整累加 ${perShot}，漂移 ${perShot - total} sample；单点最大误差 ${worst}`);
    });
  }

  test('pcenter 锚点回推越过第 0 帧必产显式结构化诊断', () => {
    const anchored = anchorStart(0, 576, { eventId: 'ev.hit', frame: 0, sync: 'pcenter' });
    assert.equal(anchored.start, -576);
    assert.equal(anchored.diagnostics.length, 1);
    const [d] = anchored.diagnostics;
    assert.equal(d.code, 'AUDIO_ANCHOR_BEFORE_FRAME_ZERO');
    assert.equal(d.clippedSamples, 576);
    assert.equal(d.eventId, 'ev.hit');
    assert.equal(d.sync, 'pcenter');
    assert.ok(d.message.length > 0);

    const table = {
      format: 'events/0.1', film: 'inv03', fps: '24000/1001', frames: 240,
      events: [{ id: 'ev.hit', frame: 0, sub: 0, kind: 'named', from: 'film', audio: 'hit.low', sync: 'pcenter' }],
    };
    const mix = mixEvents(table);
    assert.equal(mix.diagnostics.length, 1);
    assert.equal(mix.diagnostics[0].code, 'AUDIO_ANCHOR_BEFORE_FRAME_ZERO');
    assert.equal(mix.placements[0].start, mix.placements[0].sample - 576);
    assert.equal(mix.placements[0].clippedHead, 576);
  });
});

describe('INV-03 极端输入母带', () => {
  function checkExtreme(t, label, left, right, { silent = false } = {}) {
    const result = master({ left, right }, { loudness: TARGET_LUFS, truePeak: TARGET_TRUE_PEAK });
    assert.equal(result.silent, silent, `${label} 的 silent 标记`);
    assert.ok(Number.isFinite(result.gainDb), `${label} 的增益 ${result.gainDb} 不是有限数`);
    assert.ok(Math.abs(result.gainDb) <= MAX_GAIN_DB, `${label} 的增益 ${result.gainDb} dB 超过上限 ${MAX_GAIN_DB} dB`);
    assert.ok(result.truePeak <= TARGET_TRUE_PEAK, `${label} 的真峰值 ${result.truePeak} dBTP 超过 ${TARGET_TRUE_PEAK}`);
    for (const ch of [result.left, result.right]) {
      assert.equal(ch.length, left.length);
      for (let i = 0; i < ch.length; i++) assert.ok(Number.isFinite(ch[i]), `${label} 第 ${i} 个样本不是有限数`);
    }
    const remeasured = measureLoudness(result.left, result.right);
    assert.ok(remeasured.truePeak <= TARGET_TRUE_PEAK, `${label} 复量真峰值 ${remeasured.truePeak} dBTP 超过 ${TARGET_TRUE_PEAK}`);
    if (silent) {
      assert.equal(remeasured.truePeak, -Infinity);
      assert.ok(result.left.every((v) => v === 0) && result.right.every((v) => v === 0), `${label} 静音母带必须全零`);
    }
    t.diagnostic(`${label}：gain ${result.gainDb.toFixed(3)} dB，I ${result.integrated} LUFS，TP ${result.truePeak.toFixed(3)} dBTP，诊断 ${result.diagnostics.map((d) => d.code).join('/') || '无'}`);
    return result;
  }

  test('0.2 s 短瞬态：不爆增益，真峰值 ≤ 目标', (t) => {
    const n = Math.round(0.2 * SAMPLE_RATE);
    const left = new Float32Array(n), right = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const s = Math.sin((2 * Math.PI * 880 * i) / SAMPLE_RATE) * Math.exp(-i / (0.05 * SAMPLE_RATE));
      left[i] = s;
      right[i] = s;
    }
    const result = checkExtreme(t, '0.2s 短瞬态', left, right);
    assert.ok(result.diagnostics.some((d) => d.code === 'AUDIO_LOUDNESS_UNMEASURABLE'), '不足一个 400 ms 窗口必须给出显式诊断');
  });

  test('直流偏移：不爆增益，真峰值 ≤ 目标', (t) => {
    const n = SAMPLE_RATE * 2;
    const left = new Float32Array(n).fill(0.5), right = new Float32Array(n).fill(-0.95);
    checkExtreme(t, '直流偏移', left, right);
  });

  test('直流叠加满刻度正弦：不爆增益，真峰值 ≤ 目标', (t) => {
    const n = SAMPLE_RATE * 2;
    const left = new Float32Array(n), right = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const s = Math.sin((2 * Math.PI * 300 * i) / SAMPLE_RATE);
      left[i] = 0.7 + 0.6 * s;
      right[i] = -0.7 + 0.6 * s;
    }
    checkExtreme(t, '直流叠加正弦', left, right);
  });

  test('纯静音：原样返回全零，不爆增益', (t) => {
    const n = SAMPLE_RATE;
    checkExtreme(t, '纯静音', new Float32Array(n), new Float32Array(n), { silent: true });
  });
});

describe('INV-03 AAC 预检重试契约', () => {
  const target = { loudness: -14, truePeak: -1 };

  test('AAC 实测真峰值超限：收紧天花板，且不钉死上一轮增益', () => {
    const retry = nextMasterRetry(
      { ceilingDb: -2.6, gainDb: 3, integrated: -14.02 },
      [{ integrated: -14.05, truePeak: -0.3 }, { integrated: -14.1, truePeak: -0.5 }], target,
    );
    assert.deepEqual(retry, { loudness: -14, truePeak: -1, ceilingDb: -2.6 - 0.7 - 0.25 });
  });

  test('只有响度偏差：按 AAC 实测值平移增益，不按已达标的 WAV 读数原地空转', () => {
    const cur = { ceilingDb: -2.6, gainDb: 6, integrated: -14.01 };
    const levels = [{ integrated: -15.6, truePeak: -4 }, { integrated: -15.4, truePeak: -4.2 }];
    const retry = nextMasterRetry(cur, levels, target);
    assert.deepEqual(retry, { loudness: -14, truePeak: -1, gainDb: 6 + 1.6 });
    const byWav = cur.gainDb + (target.loudness - cur.integrated);
    assert.ok(retry.gainDb - byWav > 1.5, `按 WAV 平移只会挪 ${byWav - cur.gainDb} dB，六轮也补不回来`);
  });

  test('AAC 实测不可量（非有限数）时不动增益', () => {
    const retry = nextMasterRetry({ ceilingDb: -2.6, gainDb: 3, integrated: -14 },
      [{ integrated: Number.NaN, truePeak: -Infinity }], target);
    assert.deepEqual(retry, target);
  });

  test('AAC 抬高真峰值时收紧天花板的重试至多三轮收敛，不再空转六轮', (t) => {
    const n = SAMPLE_RATE;
    const left = new Float32Array(n), right = new Float32Array(n);
    let seed = 0x51ed270b;
    const rnd = () => ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) / 0x7fffffff) * 2 - 1;
    // 每 0.5 s 一段 12.5 ms 的满刻度噪声突发，其余很轻：响度增益把突发顶到限幅天花板。
    for (let i = 0; i < n; i++) { const on = i % 24000 < 600; left[i] = (on ? 0.9 : 0.002) * rnd(); right[i] = (on ? 0.9 : 0.002) * rnd(); }
    const stereo = { left, right };
    // 有损编码的替身：真峰值抬高 0.7 dB，响度掉 0.1 LU。
    const fakeAac = (pcm) => ({ integrated: pcm.integrated - 0.1, truePeak: pcm.truePeak + 0.7 });
    let cur = master(stereo, target);
    const ceilings = [cur.ceilingDb];
    let attempts = 0;
    for (; attempts < 6; attempts++) {
      const level = fakeAac(cur);
      if (level.truePeak <= target.truePeak && Math.abs(level.integrated - target.loudness) <= 1) break;
      cur = master(stereo, { ...target, ...nextMasterRetry(cur, [level], target) });
      ceilings.push(cur.ceilingDb);
    }
    t.diagnostic(`天花板 ${ceilings.map((c) => c.toFixed(2)).join(' → ')} dB，重试 ${attempts} 轮，AAC 替身实测 ${fakeAac(cur).integrated.toFixed(2)} LUFS / ${fakeAac(cur).truePeak.toFixed(2)} dBTP`);
    assert.ok(attempts >= 1 && attempts <= 3, `应在前三轮内收敛，实际重试 ${attempts} 轮`);
    assert.ok(new Set(ceilings).size === ceilings.length, '每轮天花板都必须真的变化');
    assert.ok(fakeAac(cur).truePeak <= target.truePeak);
  });
});

describe('INV-03 与 FFmpeg ebur128 交叉核对', () => {
  test('10 s 立体声母带：响度误差 ≤ 0.2 LU，真峰值 ≤ 目标', (t) => {
    const n = SAMPLE_RATE * 10;
    const left = new Float32Array(n), right = new Float32Array(n);
    let seed = 0x51ed270b;
    const rnd = () => ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) / 0x7fffffff) * 2 - 1;
    for (let i = 0; i < n; i++) {
      const time = i / SAMPLE_RATE;
      const burst = 0.5 + 0.5 * Math.sin(2 * Math.PI * 0.7 * time);
      left[i] = 0.22 * Math.sin(2 * Math.PI * 440 * time) + 0.12 * burst * rnd();
      right[i] = 0.2 * Math.sin(2 * Math.PI * 997 * time + 0.4) + 0.1 * burst * rnd();
      if (i % 48000 < 96) { left[i] += 0.55; right[i] += 0.5; }
    }
    const input = measureLoudness(left, right);
    const result = master({ left, right }, { loudness: TARGET_LUFS, truePeak: TARGET_TRUE_PEAK });
    const dir = mkdtempSync(join(tmpdir(), 'beiming-inv03-'));
    try {
      const file = join(dir, 'master.wav');
      writeFileSync(file, writeWav({ left: result.left, right: result.right }));
      const ff = ffmpegEbur128(file);
      const err = Math.abs(ff.integrated - result.integrated);
      t.diagnostic(`输入 ${input.integrated.toFixed(3)} LUFS / ${input.truePeak.toFixed(3)} dBTP；母带 ${result.integrated.toFixed(3)} LUFS / ${result.truePeak.toFixed(3)} dBTP；ffmpeg ${ff.integrated} LUFS / ${ff.truePeak} dBTP`);
      assert.ok(err <= 0.2, `与 ffmpeg ebur128 响度误差 ${err.toFixed(3)} LU 超过 0.2 LU`);
      assert.ok(ff.truePeak <= TARGET_TRUE_PEAK, `ffmpeg 实测真峰值 ${ff.truePeak} dBTP 超过 ${TARGET_TRUE_PEAK}`);
      assert.ok(Math.abs(result.integrated - TARGET_LUFS) <= 0.2, `母带响度 ${result.integrated} LUFS 偏离目标 ${TARGET_LUFS}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
