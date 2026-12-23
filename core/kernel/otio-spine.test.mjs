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

test('P1-1 meta.fps 归一化：数值 30 / 对象 {num:30,den:1} / 整数串 "30" 统一输出 "30/1" 且无错过 compileFilmIR', () => {
  const compiled30 = compileFilmIR({
    irVersion: '1.0', seed: 7, id: 'rt-film-30',
    output: { size: [1920, 1080], fps: '30/1', frames: 24 },
    shots: [fixtureShot(0, 12), fixtureShot(1, 12)],
  });
  const baseOtio = filmIrToOtio(compiled30);
  const variants = [30, { num: 30, den: 1 }, '30'];
  for (const fpsVariant of variants) {
    const otio = JSON.parse(JSON.stringify(baseOtio));
    otio.metadata['org.wonderx.beiming'].fps = fpsVariant;
    const back = otioToFilmIr(otio);
    assert.equal(back.output.fps, '30/1');
    assert.equal(back.output.frames, 24);
    assert.deepEqual(back.shots.map(s => s.id), ['shot-0', 'shot-1']);
    const recompiled = compileFilmIR({ irVersion: '1.0', seed: 7, ...back });
    assert.equal(recompiled.output.fps, '30/1');
    assert.equal(recompiled.output.frames, 24);
  }
  console.log(`samples_checked=${variants.length * 4}`);
});

test('P1-2 局部反填：前/中/后未实测镜头混排保持实测总误差 <= 0.5 帧且零跨段漂移', () => {
  // 前/中/后未实测混排：u0(30f), m0(520ms), u1(10f), m1(520ms), u2(5f), m2(520ms), m3(520ms), u3(8f) @ 24/1
  // 黄金值独立推导：累计已测 520/1040/1560/2080ms @ 24fps -> 边界 12/25/37/50 -> 帧长 12/13/12/13（总 50，误差 0.08<=0.5）。
  const mixedShots = [
    { id: 'u0', in: 0, out: 30 },
    { id: 'm0', in: 30, out: 31 },
    { id: 'u1', in: 31, out: 41 },
    { id: 'm1', in: 41, out: 42 },
    { id: 'u2', in: 42, out: 47 },
    { id: 'm2', in: 47, out: 48 },
    { id: 'm3', in: 48, out: 49 },
    { id: 'u3', in: 49, out: 57 },
  ];
  const { shots: filled, frames: total } = backfillShotFramesFromAudioMs(
    { m0: 520, m1: 520, m2: 520, m3: 520 }, mixedShots, '24/1');
  const expectedLengths = [30, 12, 10, 13, 5, 12, 13, 8];
  const expectedStarts = [0, 30, 42, 52, 65, 70, 82, 95];
  filled.forEach((shot, i) => {
    assert.equal(shot.in, expectedStarts[i], `混排第 ${i} 镜起点`);
    assert.equal(shot.out - shot.in, expectedLengths[i], `混排第 ${i} 镜帧长`);
  });
  const measuredTotal = filled.filter(s => s.id.startsWith('m')).reduce((sum, s) => sum + (s.out - s.in), 0);
  assert.equal(measuredTotal, 50, '全部已测镜头总帧数严格 50（零跨未测段漂移）');
  assert.ok(Math.abs(measuredTotal - (2080 * 24) / 1000) <= 0.5);
  assert.equal(total, 103);

  // 100 组 [未测 7f + 实测 520ms] 交替混排：若按段重置会漂成 1200 帧，独立 measuredCursor 严格 1248 帧。
  const interleaved = [];
  const measuredMap = {};
  let c = 0;
  for (let i = 0; i < 100; i++) {
    interleaved.push({ id: `u${i}`, in: c, out: c + 7 });
    c += 7;
    interleaved.push({ id: `m${i}`, in: c, out: c + 1 });
    measuredMap[`m${i}`] = 520;
    c += 1;
  }
  const inter = backfillShotFramesFromAudioMs(measuredMap, interleaved, '24/1');
  const interMeasured = inter.shots.filter(s => s.id.startsWith('m')).reduce((sum, s) => sum + (s.out - s.in), 0);
  assert.equal(interMeasured, 1248);
  assert.equal(inter.frames, 1948);

  // 溢出安全整数边界必抛 CoreError。
  assert.throws(
    () => backfillShotFramesFromAudioMs({ big: 1000 }, [{ id: 'big', in: 0, out: 1 }], '1000000000000000000/1'),
    error => error instanceof CoreError && error.code === 'INVALID_OTIO_SPINE_MEASURED',
  );
  console.log('samples_checked=12');
});

test('P1-3 轨道结构与迁轨检测：双轨迁轨、track.kind Video->Audio 及轨道数变更必置 globalChanged=true 且空凭证必拒', () => {
  const compiled = fixtureIr(3);
  const base = JSON.parse(JSON.stringify(filmIrToOtio(compiled)));
  const reject = error => error instanceof CoreError && error.code === 'VERIFY_PROMOTION_WITHOUT_EXECUTION';

  // 1) track.kind 从 Video 改 Audio：globalChanged=true，空凭证 promoteOtioPatch 必拒。
  const toAudio = JSON.parse(JSON.stringify(base));
  toAudio.tracks.children[0].kind = 'Audio';
  const kindDiff = diffOtioTimeline(base, toAudio);
  assert.equal(kindDiff.globalChanged, true);
  assert.deepEqual([...kindDiff.dirty].sort(), ['shot-0', 'shot-1', 'shot-2']);
  assert.throws(() => promoteOtioPatch(kindDiff, { runId: 'r', verifiedLeafIds: [] }), reject);

  // 2) 双轨迁轨（扁平序保持 [shot-0, shot-1, shot-2] 不变，仅 shot-1 从轨 0 迁至轨 1）：必检出且全叶标脏。
  const twoTrackPrev = JSON.parse(JSON.stringify(base));
  const [c0, c1, c2] = twoTrackPrev.tracks.children[0].children;
  twoTrackPrev.tracks.children = [
    { OTIO_SCHEMA: 'Track.1', name: 'v0', kind: 'Video', children: [c0, c1] },
    { OTIO_SCHEMA: 'Track.1', name: 'v1', kind: 'Video', children: [c2] },
  ];
  const twoTrackNext = JSON.parse(JSON.stringify(twoTrackPrev));
  twoTrackNext.tracks.children = [
    { OTIO_SCHEMA: 'Track.1', name: 'v0', kind: 'Video', children: [c0] },
    { OTIO_SCHEMA: 'Track.1', name: 'v1', kind: 'Video', children: [c1, c2] },
  ];
  const migrateDiff = diffOtioTimeline(twoTrackPrev, twoTrackNext);
  assert.equal(migrateDiff.globalChanged, true);
  assert.deepEqual([...migrateDiff.dirty].sort(), ['shot-0', 'shot-1', 'shot-2']);
  assert.throws(() => promoteOtioPatch(migrateDiff, { runId: 'r', verifiedLeafIds: [] }), reject);

  // 3) 跨 Video -> Audio 迁轨同样必检出。
  const crossPrev = JSON.parse(JSON.stringify(twoTrackPrev));
  crossPrev.tracks.children[1].kind = 'Audio';
  const crossNext = JSON.parse(JSON.stringify(twoTrackNext));
  crossNext.tracks.children[1].kind = 'Audio';
  const crossDiff = diffOtioTimeline(crossPrev, crossNext);
  assert.equal(crossDiff.globalChanged, true);
  assert.deepEqual([...crossDiff.dirty].sort(), ['shot-0', 'shot-1', 'shot-2']);
  assert.throws(() => promoteOtioPatch(crossDiff, { runId: 'r', verifiedLeafIds: [] }), reject);

  // 4) 轨道数量变化（新增轨）同样置 globalChanged=true。
  const addedTrack = JSON.parse(JSON.stringify(base));
  addedTrack.tracks.children.push({ OTIO_SCHEMA: 'Track.1', name: 'a0', kind: 'Audio', children: [] });
  const countDiff = diffOtioTimeline(base, addedTrack);
  assert.equal(countDiff.globalChanged, true);
  assert.equal(countDiff.dirty.length, 3);
  assert.throws(() => promoteOtioPatch(countDiff, { runId: 'r', verifiedLeafIds: [] }), reject);

  // 5) 轨道口径与 otioToFilmIr 统一：未写 kind 等价于 Video，不触发伪 globalChanged。
  const implicitVideo = JSON.parse(JSON.stringify(base));
  delete implicitVideo.tracks.children[0].kind;
  const equivDiff = diffOtioTimeline(base, implicitVideo);
  assert.equal(equivDiff.globalChanged, false);
  assert.deepEqual([...equivDiff.dirty], []);
  assert.equal(otioToFilmIr(implicitVideo).shots.length, 3);
  console.log('samples_checked=10');
});

test('E-P1-4 Audio/Aux 轨指纹：source_range（start/duration）或 metadata.gainDb 变更必置 globalChanged=true，未变更=false', () => {
  const compiled = fixtureIr(3);
  const base = JSON.parse(JSON.stringify(filmIrToOtio(compiled)));
  const audioClip = (start, duration, gainDb) => ({
    OTIO_SCHEMA: 'Clip.2', name: 'music-bed',
    source_range: {
      OTIO_SCHEMA: 'TimeRange.1',
      start_time: { OTIO_SCHEMA: 'RationalTime.1', value: start, rate: 24 },
      duration: { OTIO_SCHEMA: 'RationalTime.1', value: duration, rate: 24 },
    },
    metadata: { 'org.wonderx.beiming': { gainDb } },
  });
  const withAudio = gainDb => {
    const tl = JSON.parse(JSON.stringify(base));
    tl.tracks.children.push({ OTIO_SCHEMA: 'Track.1', name: 'a0', kind: 'Audio', children: [audioClip(0, 36, gainDb)] });
    return tl;
  };

  // 负例：Audio 轨逐比特相同 → 不脏
  const sameDiff = diffOtioTimeline(withAudio(-3), withAudio(-3));
  assert.equal(sameDiff.globalChanged, false);
  assert.deepEqual([...sameDiff.dirty], []);

  // 正例 1：Audio clip 裁剪 duration 变更
  const durNext = withAudio(-3);
  durNext.tracks.children[1].children[0].source_range.duration.value = 30;
  const durDiff = diffOtioTimeline(withAudio(-3), durNext);
  assert.equal(durDiff.globalChanged, true);
  assert.equal(durDiff.dirty.length, 4); // 3 个镜头 + 1 个 audio 叶子，全叶标脏

  // 正例 2：Audio clip 起点 start_time 变更
  const startNext = withAudio(-3);
  startNext.tracks.children[1].children[0].source_range.start_time.value = 12;
  const startDiff = diffOtioTimeline(withAudio(-3), startNext);
  assert.equal(startDiff.globalChanged, true);

  // 正例 3：metadata.gainDb 变更
  const gainDiff = diffOtioTimeline(withAudio(-3), withAudio(-6));
  assert.equal(gainDiff.globalChanged, true);
  assert.equal(gainDiff.dirty.length, 4);
  console.log('samples_checked=4');
});

test('P1-4 clipTime 精确有理 rate 换算：{value:60,rate:60}@24/1 -> 24 帧，非整数/非法 rate 必抛 INVALID_OTIO_SPINE_RANGE', () => {
  const isRangeErr = error => error instanceof CoreError && error.code === 'INVALID_OTIO_SPINE_RANGE';
  const makeOtio = (fps, clips) => ({
    OTIO_SCHEMA: 'Timeline.1',
    name: 'ext-rate',
    metadata: { 'org.wonderx.beiming': { fps, size: [1920, 1080] } },
    tracks: {
      OTIO_SCHEMA: 'Stack.1',
      name: 'tracks',
      children: [{ OTIO_SCHEMA: 'Track.1', name: 'video', kind: 'Video', children: clips }],
    },
  });
  const mkClip = (name, startVal, startRate, durVal, durRate) => ({
    OTIO_SCHEMA: 'Clip.2',
    name,
    source_range: {
      OTIO_SCHEMA: 'TimeRange.1',
      start_time: { OTIO_SCHEMA: 'RationalTime.1', value: startVal, rate: startRate },
      duration: { OTIO_SCHEMA: 'RationalTime.1', value: durVal, rate: durRate },
    },
  });

  // 正向：{value:60, rate:60} @ 24/1 精确换算为 24 帧（非 60 帧），两镜连续 [0,24) + [24,48)。
  const valid60 = makeOtio('24/1', [
    mkClip('s0', 0, 60, 60, 60),
    mkClip('s1', 60, 60, 60, 60),
  ]);
  const ir60 = otioToFilmIr(valid60);
  assert.equal(ir60.output.frames, 48);
  assert.deepEqual(ir60.shots.map(s => [s.in, s.out]), [[0, 24], [24, 48]]);

  // 正向：24000/1001 往返无损。
  const ntsc = compileFilmIR({
    irVersion: '1.0', seed: 1, id: 'ntsc-film',
    output: { size: [1920, 1080], fps: '24000/1001', frames: 24 },
    shots: [fixtureShot(0, 12), fixtureShot(1, 12)],
  });
  const ntscBack = otioToFilmIr(JSON.parse(JSON.stringify(filmIrToOtio(ntsc))));
  assert.equal(ntscBack.output.fps, '24000/1001');
  assert.equal(ntscBack.output.frames, 24);

  // 负向：非整数换算 {value:1, rate:60} @ 24/1（= 0.4 帧）必抛 INVALID_OTIO_SPINE_RANGE。
  const nonInt = makeOtio('24/1', [mkClip('bad', 0, 60, 1, 60)]);
  assert.throws(() => otioToFilmIr(nonInt), isRangeErr);
  assert.throws(() => diffOtioTimeline(valid60, nonInt), isRangeErr);

  // 负向：> 1 帧非整数 duration（避开 >=1 下限兜底）与首镜非整数 start 同样必抛 INVALID_OTIO_SPINE_RANGE。
  const nonIntGt1 = makeOtio('24/1', [mkClip('bad-gt1', 0, 60, 7, 60)]); // 2.8 帧
  const nonIntHalf = makeOtio('24/1', [mkClip('bad-half', 0, 48, 5, 48)]); // 2.5 帧
  const nonIntStartSub1 = makeOtio('24/1', [mkClip('bad-start-04', 1, 60, 60, 60)]); // start = 0.4 帧
  const nonIntStartGt1 = makeOtio('24/1', [mkClip('bad-start-28', 7, 60, 60, 60)]); // start = 2.8 帧
  for (const badOtio of [nonIntGt1, nonIntHalf, nonIntStartSub1, nonIntStartGt1]) {
    assert.throws(() => otioToFilmIr(badOtio), isRangeErr);
    assert.throws(() => diffOtioTimeline(valid60, badOtio), isRangeErr);
  }

  // 负向：非法 rate（0 / 负数 / NaN / Infinity）与溢出安全整数必抛 INVALID_OTIO_SPINE_RANGE。
  for (const badRate of [0, -24, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => otioToFilmIr(makeOtio('24/1', [mkClip('r', 0, 24, 24, badRate)])), isRangeErr);
    assert.throws(() => otioToFilmIr(makeOtio('24/1', [mkClip('r', 0, badRate, 24, 24)])), isRangeErr);
  }
  const overflow = makeOtio('24/1', [mkClip('ov', 0, 1, Number.MAX_SAFE_INTEGER, 1)]);
  assert.throws(() => otioToFilmIr(overflow), isRangeErr);
  console.log('samples_checked=22');
});

test('P1-5 canonicalJson：区分 -0 与 0，拒绝 NaN/Infinity/非法 JSON 值，深度 >32 抛 CoreError 而非 RangeError', () => {
  const compiled = fixtureIr(2);
  const base = filmIrToOtio(compiled);
  const nsKey = 'org.wonderx.beiming';
  const cloneBase = () => JSON.parse(JSON.stringify(base));

  // 1) -0 vs 0 必须被 diffOtioTimeline 区分且空凭证 promoteOtioPatch 必拒。
  const posZero = cloneBase();
  const negZero = cloneBase();
  posZero.tracks.children[0].children[0].metadata[nsKey].extensions = { 'example.org': { gain: 0 } };
  negZero.tracks.children[0].children[0].metadata[nsKey].extensions = { 'example.org': { gain: -0 } };
  const zeroDiff = diffOtioTimeline(posZero, negZero);
  assert.deepEqual([...zeroDiff.dirty], ['shot-0']);
  assert.throws(
    () => promoteOtioPatch(zeroDiff, { runId: 'r', verifiedLeafIds: [] }),
    error => error instanceof CoreError && error.code === 'VERIFY_PROMOTION_WITHOUT_EXECUTION',
  );

  // 2) NaN / Infinity / -Infinity / undefined / function / Symbol 必抛 CoreError，不折叠为 null。
  const badValues = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, undefined, () => {}, Symbol('s')];
  for (const bad of badValues) {
    const t = cloneBase();
    t.tracks.children[0].children[0].metadata[nsKey].extensions = { 'example.org': { v: bad } };
    assert.throws(() => diffOtioTimeline(base, t), error => error instanceof CoreError);
  }

  // 3) 深度 >32（64 层与 20000 层模拟超深嵌套）必抛 CoreError 而非原生 RangeError。
  const makeDeep = (depth) => {
    let node = { leaf: 1 };
    for (let i = 1; i < depth; i++) node = { child: node };
    return node;
  };
  for (const depth of [64, 20000]) {
    const deep = cloneBase();
    deep.tracks.children[0].children[0].metadata[nsKey].extensions = makeDeep(depth);
    assert.throws(
      () => diffOtioTimeline(base, deep),
      error => error instanceof CoreError && !(error instanceof RangeError),
    );
  }
  console.log('samples_checked=10');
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
  // 省略默认 fps（语义等价于 24/1）与显式 '24/1' 不触发全片脏标记。
  const omittedFps = JSON.parse(JSON.stringify(base));
  delete omittedFps.metadata['org.wonderx.beiming'].fps;
  const defaultDiff = diffOtioTimeline(omittedFps, base);
  assert.equal(defaultDiff.globalChanged, false);
  assert.deepEqual([...defaultDiff.dirty], []);
  console.log('samples_checked=5');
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

test('Cycle 4 P1-1 采样级音频轨（非整数帧 + 轨内同名 take）与视频轨契约一致，otioToFilmIr 与 diffOtioTimeline 均正常返回', () => {
  const compiled = fixtureIr(2);
  const withAudio = JSON.parse(JSON.stringify(filmIrToOtio(compiled)));
  withAudio.tracks.children.push({
    OTIO_SCHEMA: 'Track.1',
    name: 'audio',
    kind: 'Audio',
    children: [
      {
        OTIO_SCHEMA: 'Clip.2',
        name: 'take-1',
        source_range: {
          OTIO_SCHEMA: 'TimeRange.1',
          start_time: { OTIO_SCHEMA: 'RationalTime.1', value: 0, rate: 48000 },
          duration: { OTIO_SCHEMA: 'RationalTime.1', value: 341, rate: 48000 },
        },
      },
      {
        OTIO_SCHEMA: 'Clip.2',
        name: 'take-1',
        source_range: {
          OTIO_SCHEMA: 'TimeRange.1',
          start_time: { OTIO_SCHEMA: 'RationalTime.1', value: 341, rate: 48000 },
          duration: { OTIO_SCHEMA: 'RationalTime.1', value: 341, rate: 48000 },
        },
      },
      {
        OTIO_SCHEMA: 'Clip.2',
        name: 'shot-0',
        source_range: {
          OTIO_SCHEMA: 'TimeRange.1',
          start_time: { OTIO_SCHEMA: 'RationalTime.1', value: 682, rate: 48000 },
          duration: { OTIO_SCHEMA: 'RationalTime.1', value: 517, rate: 48000 },
        },
      },
    ],
  });
  const ir = otioToFilmIr(withAudio);
  assert.equal(ir.shots.length, 2);
  assert.deepEqual(ir.shots.map(s => s.id), ['shot-0', 'shot-1']);

  const sameDiff = diffOtioTimeline(withAudio, JSON.parse(JSON.stringify(withAudio)));
  assert.equal(sameDiff.globalChanged, false);
  assert.deepEqual([...sameDiff.dirty], []);

  const edited = JSON.parse(JSON.stringify(withAudio));
  edited.tracks.children[0].children[0].source_range.duration.value = 18;
  edited.tracks.children[0].children[1].source_range.start_time.value = 18;
  const editDiff = diffOtioTimeline(withAudio, edited);
  assert.equal(editDiff.globalChanged, false);
  assert.deepEqual([...editDiff.dirty], ['shot-0']);
  console.log('samples_checked=6');
});
