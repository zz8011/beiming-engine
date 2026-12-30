// 封装真峰值上限限幅测试：验证低真峰值上限档位（-2.0 / -3.0 / -6.0 dBTP）按上限动态计算限幅阈值并在超标时微调，
// 同时验证默认真峰值上限（-1.0 dBTP）保持 limit=0.81 且成片输出与原实现逐字节一致。
//   node --test tests/render/mux-true-peak.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { run, tmp } from './helpers.mjs';

const has = cmd => spawnSync(cmd, ['-version'], { stdio: 'ignore' }).status === 0;
const skip = !has('ffmpeg') || !has('ffprobe') ? '没有 FFmpeg / ffprobe' : false;

const ff = (...a) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...a]);
const muxCli = (...a) => run('engine/render/lib/mux.mjs', [...a, '--json'], { timeout: 60000 });
const parseJson = r => JSON.parse(r.stdout.trim());
const sha256 = file => createHash('sha256').update(readFileSync(file)).digest('hex');

function measureLoudness(file) {
  const stderr = spawnSync(
    'ffmpeg',
    ['-hide_banner', '-nostats', '-i', file, '-vn', '-af', 'ebur128=peak=true:framelog=quiet', '-f', 'null', '-'],
    { encoding: 'utf8' },
  ).stderr;
  const pick = key => Number([...stderr.matchAll(new RegExp(`^\\s+${key}:\\s+(-?[\\d.]+)`, 'gm'))].at(-1)?.[1]);
  return { I: pick('I'), TP: pick('Peak') };
}

/** 按原实现固定 LIM=0.81 的滤镜链直接用 FFmpeg 合成参考成片，用来做默认档位逐字节与参数比对 */
function buildBaselineDefaultMp4(dir, video, audio, out, { target = -14, truePeak = -1.0 } = {}) {
  const VD = '2.000000';
  const a0 = join(dir, 'ref-a0.wav');
  const m4a = join(dir, 'ref-a.m4a');
  const AIM = truePeak - 0.2;
  ff('-i', audio, '-vn', '-af', `aresample=48000,apad=whole_dur=${VD},atrim=end=${VD}`, '-c:a', 'pcm_f32le', a0);
  const m0 = measureLoudness(a0);
  let G = (target - m0.I).toFixed(2);
  const enc = filter => ff('-i', a0, '-af', filter, '-c:a', 'aac', '-b:a', '256k', m4a);
  enc(`volume=${G}dB`);
  const P1 = measureLoudness(m4a).TP;
  if (P1 > AIM) {
    for (let n = 1; ; n++) {
      enc(`volume=${G}dB,aresample=192000,alimiter=limit=0.81:attack=1:release=60:level=0:latency=1,aresample=48000`);
      const I2 = measureLoudness(m4a).I;
      if (Math.abs(I2 - target) <= 0.1 || n >= 5) break;
      G = (Number(G) + target - I2).toFixed(2);
    }
  }
  ff('-i', video, '-i', m4a, '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-frames:v', '48', '-c:a', 'copy', '-movflags', '+faststart', out);
  return { gain: G, limited: P1 > AIM };
}

test('mux 真峰值上限限幅：低上限档位达标且默认 -1.0 dBTP 保持 0.81 逐字节不变', { skip, timeout: 180000 }, async t => {
  const dir = tmp('beiming-mux-tp-');
  try {
    const tags = ['-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv'];
    const vf = 'format=yuv420p,setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709';
    const video = join(dir, 'v24.mp4');
    ff('-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=24', '-frames:v', '48', '-vf', vf, '-c:v', 'libx264', '-crf', '20', ...tags, video);

    // 满幅高波峰比混音：底床较低（约 -22 LUFS）、周期瞬态接近 0 dBFS，推到 -14 LUFS（甚至 -23 LUFS/-6 dBTP）均触发限幅
    const hotWav = join(dir, 'hot.wav');
    ff(
      '-f', 'lavfi',
      '-i', "aevalsrc='0.05*sin(2*PI*330*t)+0.92*sin(2*PI*1800*t)*exp(-140*mod(t,0.5))':s=48000:d=2:c=stereo",
      '-c:a', 'pcm_f32le',
      hotWav,
    );

    // 高频方波强瞬态混音：按初始阈值限幅后 AAC 仍会过冲超过 -3.0 dBTP，专门检验超标迭代微调
    const harshWav = join(dir, 'harsh.wav');
    ff(
      '-f', 'lavfi',
      '-i', "aevalsrc='0.05*sin(2*PI*300*t)+0.95*sgn(sin(2*PI*9500*t))*exp(-80*mod(t,0.2))':s=48000:d=2:c=stereo",
      '-c:a', 'pcm_f32le',
      harshWav,
    );

    await t.test('默认档位（-1.0 dBTP）触发限幅时保持 limit=0.81 且成片逐字节不变', async () => {
      const outDefault = join(dir, 'out-default.mp4');
      const outExplicit = join(dir, 'out-explicit-1.mp4');
      const refDefault = join(dir, 'ref-default.mp4');
      const ref = buildBaselineDefaultMp4(dir, video, hotWav, refDefault);
      assert.equal(ref.limited, true, '测试素材必须在默认 -1.0 dBTP 下触发限幅');

      const r = await muxCli(video, hotWav, outDefault);
      assert.equal(r.code, 0, r.log);
      assert.deepEqual(r.leftovers, []);
      const env = parseJson(r);
      assert.equal(env.data.loudness.limited, true);
      assert.equal(env.data.loudness.gain, ref.gain, '默认档位增益迭代结果必须一致');
      const refHash = sha256(refDefault);
      assert.equal(sha256(outDefault), refHash, '省略 --true-peak 时成片必须与固定 0.81 基线逐字节一致');

      const rExp = await muxCli(video, hotWav, outExplicit, '--true-peak', '-1.0');
      assert.equal(rExp.code, 0, rExp.log);
      assert.deepEqual(rExp.leftovers, []);
      assert.equal(sha256(outExplicit), refHash, '显式传 --true-peak -1.0 时成片必须与固定 0.81 基线逐字节一致');

      const m = measureLoudness(outDefault);
      assert.ok(Math.abs(m.I + 14) <= 0.5, `I=${m.I}`);
      assert.ok(m.TP <= -1.0, `TP=${m.TP}`);
    });

    await t.test('默认档位：雨点一样短促的噪声限过以后又冒过上限，要接着压，不能判成出不了片', async () => {
      const rain = join(dir, 'rain.wav'), out = join(dir, 'out-rain.mp4');
      ff('-f', 'lavfi', '-i', "aevalsrc='0.03*sin(2*PI*220*t)+0.9*(2*random(0)-1)*exp(-60*mod(t,0.11))':s=48000:d=2:c=stereo", '-c:a', 'pcm_f32le', rain);
      const r = await muxCli(video, rain, out);
      assert.equal(r.code, 0, r.log);
      const m = measureLoudness(out);
      assert.ok(Math.abs(m.I + 14) <= 0.5 && m.TP <= -1.0, `I=${m.I} TP=${m.TP}`);
    });

    await t.test('--true-peak -3.0：满幅高波峰比混音不再超标失败，响度与真峰值均达标', async () => {
      const out = join(dir, 'out-tp3.mp4');
      const r = await muxCli(video, hotWav, out, '--true-peak', '-3.0');
      assert.equal(r.code, 0, r.log);
      assert.deepEqual(r.leftovers, []);
      const env = parseJson(r);
      assert.equal(env.data.loudness.limited, true);
      assert.equal(env.data.loudness.truePeakMax, -3.0);
      const m = measureLoudness(out);
      assert.ok(Math.abs(m.I + 14) <= 0.5, `期望 I 在 -14±0.5，实测 ${m.I}`);
      assert.ok(m.TP <= -3.0, `期望真峰值 <= -3.0 dBTP，实测 ${m.TP}`);
    });

    await t.test('--true-peak -2.0：满幅高波峰比混音限幅后达标', async () => {
      const out = join(dir, 'out-tp2.mp4');
      const r = await muxCli(video, hotWav, out, '--true-peak', '-2.0');
      assert.equal(r.code, 0, r.log);
      assert.deepEqual(r.leftovers, []);
      const env = parseJson(r);
      assert.equal(env.data.loudness.limited, true);
      assert.equal(env.data.loudness.truePeakMax, -2.0);
      const m = measureLoudness(out);
      assert.ok(Math.abs(m.I + 14) <= 0.5, `期望 I 在 -14±0.5，实测 ${m.I}`);
      assert.ok(m.TP <= -2.0, `期望真峰值 <= -2.0 dBTP，实测 ${m.TP}`);
    });

    await t.test('--true-peak -3.0：高频强瞬态混音在 AAC 过冲下经迭代微调仍达标', async () => {
      const out = join(dir, 'out-harsh-tp3.mp4');
      const r = await muxCli(video, harshWav, out, '--true-peak', '-3.0');
      assert.equal(r.code, 0, r.log);
      assert.deepEqual(r.leftovers, []);
      const env = parseJson(r);
      assert.equal(env.data.loudness.limited, true);
      const m = measureLoudness(out);
      assert.ok(Math.abs(m.I + 14) <= 0.5, `期望 I 在 -14±0.5，实测 ${m.I}`);
      assert.ok(m.TP <= -3.0, `期望真峰值 <= -3.0 dBTP，实测 ${m.TP}`);
    });

    await t.test('--target-lufs -23 --true-peak -6.0：更严真峰值上限档位按上限动态限幅达标', async () => {
      const out = join(dir, 'out-tp6.mp4');
      const r = await muxCli(video, hotWav, out, '--target-lufs', '-23', '--true-peak', '-6.0');
      assert.equal(r.code, 0, r.log);
      assert.deepEqual(r.leftovers, []);
      const env = parseJson(r);
      assert.equal(env.data.loudness.limited, true);
      const m = measureLoudness(out);
      assert.ok(Math.abs(m.I + 23) <= 0.5, `期望 I 在 -23±0.5，实测 ${m.I}`);
      assert.ok(m.TP <= -6.0, `期望真峰值 <= -6.0 dBTP，实测 ${m.TP}`);
    });

    await t.test('--target-lufs -14 --true-peak -10.1：首轮 AAC 已同时满足响度与真峰值上限时直接保留，不二次限幅', async () => {
      const okWav = join(dir, 'ok-tp101.wav');
      ff(
        '-f', 'lavfi',
        '-i', "aevalsrc='0.2*sin(2*PI*59*t)':s=48000:d=2:c=stereo",
        '-c:a', 'pcm_f32le',
        okWav,
      );
      // 确认首轮线性增益后的 AAC 落在 (truePeak - 0.2, truePeak] 边界窗内且响度与真峰值均已达标
      const m0 = measureLoudness(okWav);
      const g0 = (-14 - m0.I).toFixed(2);
      const firstM4a = join(dir, 'ok-tp101-first.m4a');
      ff('-i', okWav, '-af', `volume=${g0}dB`, '-c:a', 'aac', '-b:a', '256k', firstM4a);
      const m1 = measureLoudness(firstM4a);
      assert.ok(Math.abs(m1.I + 14) <= 0.5, `首轮 AAC 响度应已达标，实测 ${m1.I}`);
      assert.ok(m1.TP > -10.3 && m1.TP <= -10.1, `首轮 AAC 真峰值应落在 (-10.3, -10.1]，实测 ${m1.TP}`);

      const out = join(dir, 'out-tp101-pass.mp4');
      const r = await muxCli(video, okWav, out, '--target-lufs', '-14', '--true-peak', '-10.1');
      assert.equal(r.code, 0, r.log);
      assert.deepEqual(r.leftovers, []);
      const env = parseJson(r);
      assert.equal(env.data.loudness.limited, false, '首轮已同时达标的 AAC 不应触发二次限幅');
      const m = measureLoudness(out);
      assert.ok(Math.abs(m.I + 14) <= 0.5, `期望 I 在 -14±0.5，实测 ${m.I}`);
      assert.ok(m.TP <= -10.1, `期望真峰值 <= -10.1 dBTP，实测 ${m.TP}`);
    });

    await t.test('物理上不可能同时满足的目标与上限仍返回退出码 4 且不留半成品', async () => {
      const out = join(dir, 'out-impossible.mp4');
      const r = await muxCli(video, hotWav, out, '--target-lufs', '-6', '--true-peak', '-10.0');
      assert.equal(r.code, 4, r.log);
      assert.deepEqual(r.leftovers, []);
      assert.equal(parseJson(r).error.code, 'contract.loudness');
      assert.equal(existsSync(out), false);
      assert.deepEqual(readdirSync(dir).filter(n => n.includes('.partial')), []);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
