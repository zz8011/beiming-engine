// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import { compileFilmIR } from './film-ir.mjs';
import {
  backfillShotFramesFromAudioMs, diffOtioTimeline, filmIrToOtio, otioToFilmIr,
  OTIO_SCHEMA_VERSION, promoteOtioPatch,
} from './otio-spine.mjs';

const sampleCount = (...lists) => lists.reduce((total, list) => total + list.length, 0);

function fixtureShot(i, frames = 12) {
  return {
    id: `shot-${i}`, in: i * frames, out: (i + 1) * frames,
    backend: 'page', module: `mod-${i}.mjs`, colorRef: 'srgb',
    extensions: { 'example.org': { take: i } },
  };
}
const fixtureIr = (n = 6, frames = 12) => compileFilmIR({
  irVersion: '1.0', seed: 7, id: 'rt-film',
  output: { size: [1920, 1080], fps: '24/1', frames: n * frames },
  shots: Array.from({ length: n }, (_, i) => fixtureShot(i, frames)),
});

test(`往返确定性：FilmIR -> OTIO v${OTIO_SCHEMA_VERSION} -> FilmIR 比特稳定且语义等价（samples_checked>=6）`, () => {
  const compiled = fixtureIr();
  const otio = filmIrToOtio(compiled);
  // 序列化两次字节级一致（确定性键序），再反序列化回 FilmIR 语义等价。
  const first = JSON.stringify(otio), second = JSON.stringify(filmIrToOtio(compiled));
  assert.equal(first, second);
  const back = otioToFilmIr(JSON.parse(first));
  assert.deepEqual(back.shots.map(({ id, in: s, out: e }) => ({ id, in: s, out: e })),
    compiled.shots.map(({ id, in: s, out: e }) => ({ id, in: s, out: e })));
  for (let i = 0; i < compiled.shots.length; i++) {
    assert.equal(back.shots[i].extensions['example.org'].take, i);
    assert.equal(back.output.frames, compiled.output.frames);
    assert.equal(back.output.fps, '24/1');
  }
  // OTIO v0.18.1 标准结构逐节点核对。
  assert.equal(otio.OTIO_SCHEMA, 'Timeline.1');
  assert.equal(otio.tracks.OTIO_SCHEMA, 'Stack.1');
  assert.equal(otio.tracks.children[0].OTIO_SCHEMA, 'Track.1');
  for (const clip of otio.tracks.children[0].children) {
    assert.equal(clip.OTIO_SCHEMA, 'Clip.2');
    assert.equal(clip.source_range.OTIO_SCHEMA, 'TimeRange.1');
    assert.equal(clip.source_range.start_time.OTIO_SCHEMA, 'RationalTime.1');
    assert.equal(clip.source_range.duration.OTIO_SCHEMA, 'RationalTime.1');
  }
  const samplesChecked = sampleCount(otio.tracks.children[0].children) * 4 + 3;
  assert.ok(samplesChecked >= 6, `samples_checked=${samplesChecked} 必须 >= 6`);
  console.log(`samples_checked=${samplesChecked}`);
});

test('叶子级 diff：单镜改时长仅脏标记该叶子，其余 N-1 镜零失效（samples_checked>=6）', () => {
  const compiled = fixtureIr();
  const base = filmIrToOtio(compiled);
  const shots = compiled.shots.map(s => ({ ...s }));
  shots[2] = { ...shots[2], out: shots[2].out + 6 }; // 改 shot-2 时长
  for (let i = 3; i < shots.length; i++) shots[i] = { ...shots[i], in: shots[i].in + 6, out: shots[i].out + 6 }; // 后续镜头连锁平移，自身时长不变
  shots[4] = { ...shots[4], extensions: { 'example.org': { take: 99 } } }; // 改 shot-4 元数据
  const next = filmIrToOtio({ ...compiled, shots });
  const diff = diffOtioTimeline(base, next);
  assert.deepEqual([...diff.added, ...diff.removed], []);
  assert.deepEqual(diff.changed.map(c => c.name).sort(), ['shot-2', 'shot-4']);
  assert.deepEqual([...diff.dirty].sort(), ['shot-2', 'shot-4']);
  const untouched = compiled.shots.filter(s => !diff.dirty.includes(s.id));
  assert.equal(untouched.length, compiled.shots.length - 2); // N-2 镜零失效
  const samplesChecked = sampleCount(diff.dirty, untouched);
  assert.ok(samplesChecked >= 6, `samples_checked=${samplesChecked} 必须 >= 6`);
  console.log(`samples_checked=${samplesChecked}`);
});

test('叶子级 diff：新增与删除精确成对识别', () => {
  const compiled = fixtureIr(4);
  const base = filmIrToOtio(compiled);
  // 删除 shot-1 后把后续镜头重新链接成连续轨道，再追加全新镜头。
  let cursor = 0;
  const shots = compiled.shots.filter(s => s.id !== 'shot-1').map(s => {
    const shot = { ...s, in: cursor, out: cursor + (s.out - s.in) };
    cursor = shot.out;
    return shot;
  });
  shots.push({ ...fixtureShot(9), id: 'shot-new', in: cursor, out: cursor + 12 });
  const next = filmIrToOtio({ ...compiled, shots });
  const diff = diffOtioTimeline(base, next);
  assert.deepEqual(diff.added, ['shot-new']);
  assert.deepEqual(diff.removed, ['shot-1']);
  assert.deepEqual([...diff.dirty].sort(), ['shot-1', 'shot-new']);
});

test('Audio-First 回填：实测毫秒反推 24/1、30/1、24000/1001 帧长零累积漂移（samples_checked>=6）', () => {
  const cases = [
    { fps: '24/1', ms: [1000, 500, 250, 1250, 2000, 750] },
    { fps: '30/1', ms: [1000, 333, 2000, 66, 1500, 400] },
    { fps: '24000/1001', ms: [1001, 2002, 2000, 1001, 3003, 500] },
  ];
  let samplesChecked = 0;
  for (const { fps, ms } of cases) {
    const shots = ms.map((_, i) => ({ id: `s${i}`, in: 0, out: 1 }));
    const { shots: filled, frames } = backfillShotFramesFromAudioMs(
      Object.fromEntries(ms.map((m, i) => [`s${i}`, m])), shots, fps);
    const [num, den] = fps.split('/').map(BigInt);
    let expectedTotal = 0;
    filled.forEach((shot, i) => {
      const value = BigInt(ms[i]) * num, divisor = 1000n * den;
      const expectFrames = Number((2n * value + divisor) / (2n * divisor)); // 半值进一
      assert.equal(shot.out - shot.in, expectFrames, `${fps} 镜头 s${i}`);
      if (i > 0) assert.equal(shot.in, filled[i - 1].out, '轨道时间连续');
      expectedTotal += expectFrames;
      samplesChecked++;
    });
    assert.equal(frames, expectedTotal, '总帧数等于各镜帧长之和，零漂移');
    assert.equal(filled.at(-1).out, frames);
  }
  assert.ok(samplesChecked >= 6, `samples_checked=${samplesChecked} 必须 >= 6`);
  console.log(`samples_checked=${samplesChecked}`);
});

test('no-promotion-without-execution：无执行凭证强行晋升必抛拒绝错误', () => {
  const compiled = fixtureIr();
  const diff = diffOtioTimeline(filmIrToOtio(compiled), filmIrToOtio(compiled));
  assert.throws(() => promoteOtioPatch(diff, undefined), (error) => {
    assert.equal(error.code, 'VERIFY_PROMOTION_WITHOUT_EXECUTION');
    return true;
  });
  assert.throws(() => promoteOtioPatch(diff, { runId: '' }), (error) => {
    assert.equal(error.code, 'VERIFY_PROMOTION_WITHOUT_EXECUTION');
    return true;
  });
  // 凭证未覆盖全部脏叶子同样拒绝；覆盖后晋升成功。
  const patch = diffOtioTimeline(filmIrToOtio(compiled),
    filmIrToOtio({ ...compiled, shots: compiled.shots.map((s, i) => (i === 0 ? { ...s, out: s.out + 3 } : { ...s, in: s.in + (i ? 3 : 0), out: s.out + 3 })) }));
  assert.throws(() => promoteOtioPatch(patch, { runId: 'run-x', verifiedLeafIds: ['other'] }), (error) => {
    assert.equal(error.code, 'VERIFY_PROMOTION_WITHOUT_EXECUTION');
    return true;
  });
  const promoted = promoteOtioPatch(patch, { runId: 'run-x', verifiedLeafIds: ['shot-0'] });
  assert.equal(promoted.promoted, true);
  assert.equal(promoted.receipt.runId, 'run-x');
});

test('负向：非法 Timeline / 非连续 clip / 重名 clip 一律拒绝', () => {
  assert.throws(() => otioToFilmIr({ OTIO_SCHEMA: 'Stack.1' }), /Timeline\.1/);
  const compiled = fixtureIr(2);
  const otio = JSON.parse(JSON.stringify(filmIrToOtio(compiled)));
  otio.tracks.children[0].children[1].source_range.start_time.value = 99; // 破坏连续性
  assert.throws(() => otioToFilmIr(otio), /连续起点/);
  const dup = JSON.parse(JSON.stringify(filmIrToOtio(compiled)));
  dup.tracks.children[0].children[1].name = dup.tracks.children[0].children[0].name;
  assert.throws(() => diffOtioTimeline(dup, dup), /唯一叶子 clip 名/);
  assert.throws(() => backfillShotFramesFromAudioMs({ 'shot-0': 0 }, compiled.shots, '24/1'), /正整数实测毫秒/);
});
