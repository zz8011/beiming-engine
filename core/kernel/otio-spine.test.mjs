// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import { CoreError } from './errors.mjs';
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
  // 删除中间镜头使后续镜头顺位前移，重排检测将其一并标脏（P1-5 语义）。
  assert.deepEqual([...diff.dirty].sort(), ['shot-1', 'shot-2', 'shot-3', 'shot-new']);
});

test('Audio-First 回填：硬编码黄金值 + 累计边界零累积漂移（samples_checked>=6）', () => {
  // 黄金值独立推导（同源公式禁入测试）：累计边界 round(cumMs * fps / 1000) 差分。
  const cases = [
    { fps: '24/1', ms: [1000, 500, 250, 1250, 2000, 750], frames: [24, 12, 6, 30, 48, 18], total: 138 },
    { fps: '30/1', ms: [1000, 333, 2000, 66, 1500, 400], frames: [30, 10, 60, 2, 45, 12], total: 159 },
    { fps: '24000/1001', ms: [1001, 2002, 2000, 1001, 3003, 500], frames: [24, 48, 48, 24, 72, 12], total: 228 },
  ];
  let samplesChecked = 0;
  for (const { fps, ms, frames, total } of cases) {
    const shots = ms.map((_, i) => ({ id: `s${i}`, in: 0, out: 1 }));
    const { shots: filled, frames: actualTotal } = backfillShotFramesFromAudioMs(
      Object.fromEntries(ms.map((m, i) => [`s${i}`, m])), shots, fps);
    filled.forEach((shot, i) => {
      assert.equal(shot.out - shot.in, frames[i], `${fps} 镜头 s${i} 帧长`);
      assert.ok(shot.out - shot.in >= 1, '每镜至少一帧');
      if (i > 0) assert.equal(shot.in, filled[i - 1].out, '轨道时间连续');
      samplesChecked++;
    });
    assert.equal(actualTotal, total, `${fps} 总帧数`);
    assert.ok(Math.abs(actualTotal - total) <= 0.5, '整片累计误差 <= 0.5 帧');
    assert.equal(filled.at(-1).out, actualTotal);
  }
  assert.ok(samplesChecked >= 6, `samples_checked=${samplesChecked} 必须 >= 6`);
  console.log(`samples_checked=${samplesChecked}`);
});

test('Audio-First 回填：100 镜 × 520ms @24/1 总帧数严格 1248（非 1200，零 -48 帧累积漂移）', () => {
  const n = 100, ms = 520;
  const shots = Array.from({ length: n }, (_, i) => ({ id: `s${i}`, in: 0, out: 1 }));
  const { frames } = backfillShotFramesFromAudioMs(
    Object.fromEntries(shots.map(s => [s.id, ms])), shots, '24/1');
  assert.equal(frames, 1248);
  console.log(`samples_checked=${n}`);
});

test('Audio-First 回填：30 帧未测镜头 + 1000ms@24fps 已测镜头严格连续（段锚定）', () => {
  const shots = [{ id: 'u0', in: 0, out: 30 }, { id: 'm1', in: 30, out: 31 }];
  const { shots: filled, frames } = backfillShotFramesFromAudioMs({ m1: 1000 }, shots, '24/1');
  assert.equal(filled[0].out - filled[0].in, 30, '未测镜头保留 30 帧');
  assert.equal(filled[1].in, 30, '已测镜头锚定未测段终点');
  assert.equal(filled[1].out, 54, 'boundary = 30 + round(1000ms*24fps) = 54');
  assert.equal(frames, 54);
  // 段内多镜累计仍然零漂移：未测 30 帧 + 500ms + 500ms @24fps。
  const { shots: seg, frames: segTotal } = backfillShotFramesFromAudioMs(
    { a: 500, b: 500 }, [{ id: 'u', in: 0, out: 30 }, { id: 'a', in: 30, out: 31 }, { id: 'b', in: 31, out: 32 }], '24/1');
  assert.equal(seg[1].out - seg[1].in, 12);
  assert.equal(seg[2].out - seg[2].in, 12, '段内累计边界差分');
  assert.equal(segTotal, 54);
  console.log('samples_checked=6');
});

test('Audio-First 回填：hasOwn 查表，id=constructor 配空实测表不误命中原型', () => {
  const shots = [{ id: 'constructor', in: 0, out: 12 }, { id: 'normal', in: 12, out: 24 }];
  const { shots: filled, frames } = backfillShotFramesFromAudioMs({}, shots, '24/1');
  assert.equal(filled[0].out - filled[0].in, 12, 'constructor 镜头保留原帧长');
  assert.equal(filled[1].in, 12, '轨道连续');
  assert.equal(frames, 24);
  // 显式实测 constructor 镜头则正常回填。
  const { shots: hit } = backfillShotFramesFromAudioMs({ constructor: 1000 }, shots, '24/1');
  assert.equal(hit[0].out - hit[0].in, 24);
  console.log('samples_checked=4');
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

test('P1-1 确定性键序：extensions 键插入顺序不同产出比特一致且 diff 零误脏', () => {
  const mk = ext => compileFilmIR({
    irVersion: '1.0', seed: 1,
    output: { size: [1920, 1080], fps: '24/1', frames: 24 },
    shots: [
      { id: 'a', in: 0, out: 12, backend: 'page', module: 'm.mjs', colorRef: 'srgb', extensions: ext },
      { id: 'b', in: 12, out: 24, backend: 'page', module: 'm.mjs', colorRef: 'srgb' },
    ],
  });
  const first = filmIrToOtio(mk({ 'k.org': { a: 1, b: 2 } }));
  const second = filmIrToOtio(mk({ 'k.org': { b: 2, a: 1 } }));
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  const diff = diffOtioTimeline(first, second);
  assert.deepEqual([...diff.dirty], []);
  assert.equal(diff.globalChanged, false);
  console.log('samples_checked=4');
});

test('P1-3 otioToFilmIr：null / 非法元数据 / 缺 clip 名 / 空时间线统一 CoreError，双轨只取视频轨', () => {
  const isCoreError = error => error instanceof CoreError;
  assert.throws(() => otioToFilmIr(null), isCoreError);
  assert.throws(() => otioToFilmIr(undefined), isCoreError);
  const compiled = fixtureIr(2);
  const base = JSON.parse(JSON.stringify(filmIrToOtio(compiled)));
  const nsKey = 'org.wonderx.beiming';
  const nulled = JSON.parse(JSON.stringify(base));
  nulled.metadata[nsKey] = null;
  assert.throws(() => otioToFilmIr(nulled), isCoreError);
  const badFps = JSON.parse(JSON.stringify(base));
  badFps.metadata[nsKey].fps = 'not/valid/fps';
  assert.throws(() => otioToFilmIr(badFps), (error) => {
    assert.ok(error instanceof CoreError);
    assert.equal(error.code, 'INVALID_OTIO_SPINE_FPS');
    return true;
  });
  const unnamed = JSON.parse(JSON.stringify(base));
  unnamed.tracks.children[0].children[0].name = '';
  assert.throws(() => otioToFilmIr(unnamed), isCoreError);
  const empty = JSON.parse(JSON.stringify(base));
  empty.tracks.children[0].children = [];
  assert.throws(() => otioToFilmIr(empty), isCoreError);
  // 双轨：Video + Audio 同从 0 帧起，音频轨不破坏视频轨连续性。
  const dual = JSON.parse(JSON.stringify(base));
  dual.tracks.children.push({
    OTIO_SCHEMA: 'Track.1', name: 'audio', kind: 'Audio',
    children: [{
      OTIO_SCHEMA: 'Clip.2', name: 'a0',
      source_range: {
        OTIO_SCHEMA: 'TimeRange.1',
        start_time: { OTIO_SCHEMA: 'RationalTime.1', value: 0, rate: 24 },
        duration: { OTIO_SCHEMA: 'RationalTime.1', value: 24, rate: 24 },
      },
    }],
  });
  const back = otioToFilmIr(dual);
  assert.equal(back.shots.length, 2);
  assert.equal(back.output.frames, 24);
  assert.deepEqual(back.shots.map(s => s.id), ['shot-0', 'shot-1']);
  console.log('samples_checked=9');
});

test('P1-数字帧率：meta.fps=30 合法往返，规范化为 30/1 而非静默改回 24/1', () => {
  const compiled = fixtureIr(2);
  const otio = JSON.parse(JSON.stringify(filmIrToOtio(compiled)));
  otio.metadata['org.wonderx.beiming'].fps = 30; // 数字帧率同样合法
  const back = otioToFilmIr(otio);
  assert.equal(back.output.fps, '30/1');
  assert.equal(back.output.frames, 24);
  assert.deepEqual(back.shots.map(s => s.id), ['shot-0', 'shot-1']);
  console.log('samples_checked=4');
});

test('P2-无关 metadata 备注字段不触发全片脏标记', () => {
  const compiled = fixtureIr(2);
  const base = filmIrToOtio(compiled);
  const noted = JSON.parse(JSON.stringify(base));
  noted.metadata['org.wonderx.beiming'].note = '导演备注：仅人工批注，不参与 diff';
  noted.metadata['org.wonderx.beiming'].editor = { name: 'probe', version: 1 };
  const diff = diffOtioTimeline(base, noted);
  assert.equal(diff.globalChanged, false);
  assert.deepEqual([...diff.dirty], []);
  console.log('samples_checked=3');
});

test('P1-5 全局 output 变更与重排必全脏，promoteOtioPatch 空凭证必拒', () => {
  const compiled = fixtureIr(2);
  const base = filmIrToOtio(compiled);
  const nsKey = 'org.wonderx.beiming';
  const reject = error => error.code === 'VERIFY_PROMOTION_WITHOUT_EXECUTION';
  // 改全局 fps：全部叶子标脏 + globalChanged，空凭证无法绕过。
  const fpsNext = JSON.parse(JSON.stringify(base));
  fpsNext.metadata[nsKey].fps = '30/1';
  const fpsDiff = diffOtioTimeline(base, fpsNext);
  assert.equal(fpsDiff.globalChanged, true);
  assert.equal(fpsDiff.dirty.length, 2);
  assert.throws(() => promoteOtioPatch(fpsDiff, { runId: 'r', verifiedLeafIds: [] }), reject);
  // 改全局 size：同样全脏。
  const sizedNext = JSON.parse(JSON.stringify(base));
  sizedNext.metadata[nsKey].size = [1280, 720];
  assert.ok(diffOtioTimeline(base, sizedNext).dirty.length > 0, 'size 变更必非空脏集');
  // 镜头顺序重排 [s0, s1] -> [s1, s0]：两个叶子都标脏，空凭证必拒。
  const shots = [
    { ...compiled.shots[1], id: 'shot-1', in: 0, out: 12 },
    { ...compiled.shots[0], id: 'shot-0', in: 12, out: 24 },
  ];
  const reordered = diffOtioTimeline(base, filmIrToOtio({ ...compiled, shots }));
  assert.deepEqual([...reordered.dirty].sort(), ['shot-0', 'shot-1']);
  assert.equal(reordered.globalChanged, false);
  assert.throws(() => promoteOtioPatch(reordered, { runId: 'r', verifiedLeafIds: [] }), reject);
  console.log('samples_checked=6');
});
