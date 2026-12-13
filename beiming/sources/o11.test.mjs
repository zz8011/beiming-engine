import { SchemaRegistry } from '../../core/kernel/schema.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startSource as startThree } from '../host/page/host.mjs';
import { checks } from '../kernel/contracts/meta/check.mjs';
import metaSchema from '../kernel/contracts/meta/schema/meta.schema.json' with { type: 'json' };
import { findBlender, startSource as startBlender } from './blender/host.mjs';
import { measureProbe } from '../host/page/measure.js';
import { planProbe } from '../host/page/scene-probe-plan.mjs';

const validMeta = new SchemaRegistry().compile(metaSchema);
const ground = { kind: 'probe.ground', of: ['finger'], tol: 0.001 };
const near = { kind: 'probe.near-clip', of: ['near', 'edge', 'outside', 'behind'] };
const tris = { ...near, kind: 'probe.tri-budget', limit: 1 };
const deform = { kind: 'probe.deform', of: ['deform'] };
const joints = { kind: 'probe.joint-vel', of: ['follow'], against: ['lead'] };
const foot = { kind: 'probe.footslide', of: ['foot'] };
const section = { kind: 'probe.section', of: ['finger'], axis: 'y', offset: 0 };
const contact = { kind: 'probe.contact', of: ['contact_a'], against: ['contact_b'] };
const instanceGround = { kind: 'probe.ground', of: ['instance_assembly'] };
const instanceSection = { ...section, of: instanceGround.of };
const instanceDeform = { ...deform, of: instanceGround.of };
const approximate = (value, expected, tolerance = 1e-6) =>
  assert.ok(Math.abs(value - expected) <= tolerance, `expected ${expected} ± ${tolerance}, got ${value}`);

for (const renderer of ['three', 'blender']) {
  const three = renderer === 'three';
  test(`O11 session probe, F8 and meta/0.1 on ${renderer}`, { timeout: 120000 }, async (t) => {
    if (!three && !findBlender()) { t.skip('Blender unavailable'); return; }
    let source;
    try {
      source = await (three ? startThree() : startBlender({ device: 'cpu' }));
    } catch (e) {
      if (three && /executable|chrome/i.test(e.message)) { t.skip(e.message.split('\n')[0]); return; }
      throw e;
    }
    t.after(() => source.stop());
    const workspace = await mkdtemp(join(tmpdir(), 'beiming-o11-'));
    t.after(() => rm(workspace, { recursive: true, force: true }));
    const plans = [ground, near, tris, deform, joints, ...(three ? [foot] : [section, contact, instanceGround, instanceSection, instanceDeform])];
    const shot = {
      id: 'calibration', in: 20, out: 24, source: renderer, host: three ? 'page' : 'cycles',
      mode: three ? 'native-code' : 'build-script', entry: three ? 'o11-calibration.three.js' : 'o11-calibration.blender.py',
      colorRef: 'scene', seed: 11, params: { sceneProbes: plans },
    };
    const env = { lock: null, tier: 'final', workspace, filmDir: import.meta.dirname };
    const output = { size: [64, 36], fps: '24/1' };
    assert.ok(source.caps().ext['scene.probes'].includes('probe.ground'));
    const session = await source.open({ film: 'o11', output, shot }, env);
    assert.ok(!source.caps().sceneQuery.includes(ground.kind));
    await assert.rejects(session.query(1, ground), { code: 'contract.unsupported-query' });
    const probe = (f, plan) => session.probe(f, plan);
    const frame = async (f) => {
      const { meta, layers } = await session.render(f, {}, ['meta']);
      assert.deepEqual(layers, {});
      assert.equal(meta.frame, f + 20);
      assert.ok(validMeta(meta), JSON.stringify(validMeta.errors));
      for (const check of Object.values(checks)) assert.deepEqual(check(meta), []);
      const actual = meta.ext['scene.probes'];
      assert.deepEqual(actual, await Promise.all(plans.map((plan) => probe(f, plan))));
      return actual;
    };
    const third = await frame(3);
    const first = await frame(1);
    assert.deepEqual(await frame(3), third);
    approximate(first[0].items[0].value, 0.0019);
    assert.deepEqual(first[1].items.map((i) => i.a), ['near']);
    approximate(first[1].items[0].depth, 0.5);
    assert.deepEqual(first[2], { kind: 'probe.tri-budget', triangles: 2, limit: 1, over: true });
    approximate(first[3].items[0].value, 0.139);
    approximate(third[3].items[0].value, 0);
    approximate(third[4].items[0].value, 0.6);
    assert.equal(third[4].items[0].lagFrames, 2);
    assert.equal(third[4].items[0].plateaus, 1);
    assert.deepEqual((await probe(0, joints)).items[0], { a: 'follow', value: null, plateaus: 0, lagFrames: null });
    assert.equal((await probe(1, { ...ground, tol: 0.002 })).items.length, 0);
    assert.equal((await session.query(1, { kind: 'belowGround', of: ['finger'], tol: 0.001 })).kind, 'belowGround');
    await assert.rejects(probe(4, near), { code: 'usage.bad-argument' });
    await assert.rejects(probe(0, three ? section : foot), { code: 'contract.unsupported-query' });

    if (three) {
      approximate(first[5].items[0].value, 0.025);
      const bone = { kind: 'probe.joint-vel', of: ['rig'], bone: 'lag', against: ['rig'], againstBone: 'pilot' };
      assert.equal((await probe(3, bone)).items[0].lagFrames, 2);
      const shifted = { kind: 'probe.near-clip', of: ['shifted'] };
      assert.equal((await probe(1, shifted)).items.length, 0);
      assert.equal((await probe(2, shifted)).items.length, 1);
      assert.equal((await probe(2, foot)).items[0].value, null);
    } else {
      assert.equal(first[5].items.length, 8);
      assert.ok(first[5].items.every(({ ends }) => ends.every((point) => point[1] === 0)));
      approximate(first[6].items[0].value, 0.0005);

      // Two children instance one mesh datablock. Only the right instancer is registered directly.
      const [sink] = first[7].items;
      assert.deepEqual([sink.a, sink.unit, sink.value, sink.at[1]], ['instance_assembly', 'm', 0.1875, -0.1875]);
      const ordinaryGround = await session.query(1, { ...instanceGround, kind: 'belowGround' });
      assert.equal(sink.value, ordinaryGround.items[0].value);
      const segments = first[8].items;
      assert.equal(segments.length, 16);
      assert.ok(segments.every(({ ends }) => ends.every((point) => point[1] === 0)));
      assert.equal(segments.filter(({ ends }) => ends.every((point) => point[0] < 0)).length, 8);
      assert.equal((await probe(1, { ...instanceSection, of: ['instance_assembly.right'] })).items.length, 8);
      approximate(first[9].items[0].value, 0.125);
      approximate(third[9].items[0].value, 0);
    }
    const probedColor = await session.render(0, { samples: 1 }, ['color', 'meta']);
    await session.close();

    const ordinary = await source.open({ film: 'o11', output, shot: { ...shot, params: {} } }, env);
    const { meta } = await ordinary.render(0, { samples: 1 }, ['color', 'meta']);
    assert.ok(!Object.hasOwn(meta.ext ?? {}, 'scene.probes'));
    assert.equal(meta.hash.color, probedColor.meta.hash.color);
    await ordinary.close();
  });
}

test('O11 probe plans expand prefixes, snapshot input and validate parameters', () => {
  const q = { ...ground, of: ['finger.left', 'finger.*'] };
  const plan = planProbe('three', q, 3, ['finger.right', 'finger.left', 'finger']);
  q.of.push('finger');
  assert.deepEqual(plan.of, ['finger.left', 'finger.right']);
  for (const bad of [{ ...deform, rest: 3 }, { ...ground, tol: NaN }, { ...near, distance: 0 },
    { ...joints, window: 0 }, { ...joints, window: undefined }, { ...joints, against: ['follow', 'lead'] },
    { ...tris, limit: -1 }, { ...section, axis: 't' }, { ...ground, of: ['missing'] }]) {
    assert.throws(() => planProbe('blender', bad, 3, ['finger', 'near', 'edge', 'outside', 'behind', 'follow', 'lead', 'deform']),
      { code: 'usage.bad-argument' });
  }
});

test('O11 section truncates by segment count in deterministic order', () => {
  const mesh = { names: ['finger'], vertices: [], indices: [] };
  for (let i = 50; i >= 0; i--) {
    mesh.indices.push(mesh.vertices.length, mesh.vertices.length + 1, mesh.vertices.length + 2);
    mesh.vertices.push([i, -1, 0], [i, 1, 0], [i, 1, 1]);
  }
  const result = measureProbe(section, new Map([[0, { meshes: [mesh] }]]), 0);
  assert.equal(result.items.length, 50);
  assert.equal(result.truncated, 1);
  assert.deepEqual(result.items[0].ends, [[0, 0, 0], [0, 0, 0.5]]);
  assert.deepEqual(result.items[49].ends, [[49, 0, 0], [49, 0, 0.5]]);
});

function springSamples(omega, zeta, fps, totalFrames, drive) {
  const dt = 1 / fps;
  const sub = dt > 0.02 ? Math.ceil(dt / 0.02) : 1;
  const h = dt / sub;
  let x = drive(0), v = 0;
  const quatY = (rad) => [0, Math.sin(rad / 2), 0, Math.cos(rad / 2)];
  const samples = new Map();
  for (let f = 0; f <= totalFrames; f++) {
    const target = drive(f * dt, f);
    if (f > 0) {
      for (let i = 0; i < sub; i++) {
        const a = omega * omega * (target - x) - 2 * zeta * omega * v;
        v += a * h;
        x += v * h;
      }
    }
    samples.set(f, { poses: { lead: { rotation: quatY(target) }, follow: { rotation: quatY(x) } }, meshes: [] });
  }
  return samples;
}

function hermiteKeys(keys, t) {
  const n = keys.length;
  t = Math.max(0, Math.min(t, keys[n - 1].t));
  let i = 0;
  while (i < n - 2 && t > keys[i + 1].t) i++;
  const i0 = Math.max(0, i - 1), i1 = i, i2 = Math.min(n - 1, i + 1), i3 = Math.min(n - 1, i + 2);
  const t0 = keys[i0].t, t1 = keys[i1].t, t2 = keys[i2].t, t3 = keys[i3].t;
  const h = Math.max(1e-5, t2 - t1), u = Math.max(0, Math.min(1, (t - t1) / h));
  const u2 = u * u, u3 = u2 * u;
  const z1 = i1 === 0 || keys[i1].hold, z2 = i2 === n - 1 || keys[i2].hold;
  const s1 = z1 ? 0 : h / Math.max(1e-5, t2 - t0), s2 = z2 ? 0 : h / Math.max(1e-5, t3 - t1);
  return (2 * u3 - 3 * u2 + 1) * keys[i1].v + (u3 - 2 * u2 + u) * (keys[i2].v - keys[i0].v) * s1
    + (-2 * u3 + 3 * u2) * keys[i2].v + (u3 - u2) * (keys[i3].v - keys[i1].v) * s2;
}

test('O11 joint-vel 13-2 damped-spring impulse and heavy-strike hold calibration', () => {
  const step = (_, f = 0) => (f >= 4 ? 0.5 : 0);
  const cases = [
    [60, 13, 0.55, 4, 1],
    [60, 12, 0.60, 4, 1],
    [60, 11, 0.50, 5, 1],
    [24, 13, 0.55, 1, 1],
    [24, 12, 0.60, 2, 1],
    [24, 11, 0.50, 2, 1],
  ];
  for (const [fps, omega, zeta, expectedLag, expectedPlateaus] of cases) {
    const samples = springSamples(omega, zeta, fps, 32, step);
    const r = measureProbe({ kind: 'probe.joint-vel', of: ['follow'], against: ['lead'], window: 32, tol: 1e-6 }, samples, 32);
    assert.equal(r.items[0].lagFrames, expectedLag, `fps=${fps} w=${omega} z=${zeta}`);
    assert.equal(r.items[0].plateaus, expectedPlateaus, `fps=${fps} w=${omega} z=${zeta}`);
  }

  const heavyTwist = [
    { t: 0.00, v: -0.18 }, { t: 0.22, v: -0.30 }, { t: 0.42, v: -0.30, hold: true },
    { t: 0.55, v: -0.05 }, { t: 0.62, v: 0.00 }, { t: 0.68, v: 0.00, hold: true },
    { t: 0.72, v: 0.00, hold: true }, { t: 0.92, v: 0.00 }, { t: 1.06, v: -0.10 }, { t: 1.25, v: -0.18 },
  ];
  const heavyLean = [
    { t: 0.00, v: 0.08 }, { t: 0.22, v: -0.08 }, { t: 0.42, v: -0.15, hold: true },
    { t: 0.55, v: 0.10 }, { t: 0.62, v: 0.45 }, { t: 0.68, v: 0.55, hold: true },
    { t: 0.72, v: 0.56, hold: true }, { t: 0.92, v: 0.45 }, { t: 1.06, v: 0.20 }, { t: 1.25, v: 0.08 },
  ];

  const tw60 = springSamples(13, 0.55, 60, 75, (t) => hermiteKeys(heavyTwist, t));
  assert.equal(measureProbe({ kind: 'probe.joint-vel', of: ['follow'], against: ['lead'], window: 75, tol: 1e-6 }, tw60, 75).items[0].lagFrames, 5);
  assert.equal(measureProbe({ kind: 'probe.joint-vel', of: ['lead'], window: 75, tol: 1e-6 }, tw60, 75).items[0].plateaus, 1);

  const ln60 = springSamples(12, 0.60, 60, 75, (t) => hermiteKeys(heavyLean, t));
  assert.equal(measureProbe({ kind: 'probe.joint-vel', of: ['follow'], against: ['lead'], window: 75, tol: 1e-6 }, ln60, 75).items[0].lagFrames, 4);

  const tw24 = springSamples(13, 0.55, 24, 30, (t) => hermiteKeys(heavyTwist, t));
  assert.equal(measureProbe({ kind: 'probe.joint-vel', of: ['follow'], against: ['lead'], window: 30, tol: 1e-6 }, tw24, 30).items[0].lagFrames, 2);
  assert.equal(measureProbe({ kind: 'probe.joint-vel', of: ['lead'], window: 30, tol: 5e-3 }, tw24, 30).items[0].plateaus, 2);

  const ln24 = springSamples(12, 0.60, 24, 30, (t) => hermiteKeys(heavyLean, t));
  assert.equal(measureProbe({ kind: 'probe.joint-vel', of: ['follow'], against: ['lead'], window: 30, tol: 1e-6 }, ln24, 30).items[0].lagFrames, 1);
  assert.equal(measureProbe({ kind: 'probe.joint-vel', of: ['lead'], window: 30, tol: 5e-3 }, ln24, 30).items[0].plateaus, 2);
});

test('O11 joint-vel 024-1 finger-chain lag and multi-plateau hold-and-move profile', () => {
  const quatX = (rad) => [Math.sin(rad / 2), 0, 0, Math.cos(rad / 2)];
  const smooth = (u) => {
    const c = Math.max(0, Math.min(1, u));
    return 3 * c * c - 2 * c * c * c;
  };
  // 模拟 024-1 核对出的三段行为：食指爬行 3 帧滞后、次级跟随 2 帧滞后加双停顿、后段三停顿手势
  const crawlSamples = new Map();
  for (let f = 0; f <= 24; f++) {
    // 奇数步长 9 使中点间隔有唯一速度峰，避免浮点平票
    const proximal = 0.8 * smooth((f - 4) / 9);
    const intermediate = 0.58 * smooth((f - 7) / 9);
    crawlSamples.set(f, {
      poses: {
        'rig#proximal': { rotation: quatX(proximal) },
        'rig#intermediate': { rotation: quatX(intermediate) },
      },
      meshes: [],
    });
  }
  const crawl = measureProbe({
    kind: 'probe.joint-vel', of: ['rig'], bone: 'intermediate', against: ['rig'], againstBone: 'proximal', window: 24, tol: 1e-6,
  }, crawlSamples, 24);
  assert.equal(crawl.items[0].lagFrames, 3);
  assert.equal(crawl.items[0].plateaus, 2);

  // 三段停顿（0..4、13..18、27..36）与两次移动（5..13、19..27），从骨滞后 2 帧
  const multiHoldAngle = (f) => {
    if (f <= 4) return 0;
    if (f <= 13) return 0.7 * smooth((f - 4) / 9);
    if (f <= 18) return 0.7;
    if (f <= 27) return 0.7 + 0.5 * smooth((f - 18) / 9);
    return 1.2;
  };
  const holdSamples = new Map();
  for (let f = 0; f <= 36; f++) {
    holdSamples.set(f, {
      poses: {
        'rig#leadBone': { rotation: quatX(multiHoldAngle(f)) },
        'rig#followBone': { rotation: quatX(multiHoldAngle(Math.max(0, f - 2))) },
      },
      meshes: [],
    });
  }
  const holdResult = measureProbe({
    kind: 'probe.joint-vel', of: ['rig'], bone: 'followBone', against: ['rig'], againstBone: 'leadBone', window: 36, tol: 1e-6,
  }, holdSamples, 36);
  assert.equal(holdResult.items[0].lagFrames, 2);
  assert.equal(holdResult.items[0].plateaus, 3);
  approximate(holdResult.items[0].value, 0);
});

test('O11 joint-vel respects target frame, window, frame order and missing frames/poses', () => {
  const quatY = (rad) => [0, Math.sin(rad / 2), 0, Math.cos(rad / 2)];
  const dLead = new Array(61).fill(0);
  const dFollow = new Array(61).fill(0);
  // 窗口 8..32 之外植入更大峰值、不同滞后、额外停顿和不同的末帧角速度
  dLead[3] = 1.0;
  dFollow[4] = 1.0;
  // 窗口 8..32（共 24 个间隔，对应帧步 9..32）：主峰在 14->15（索引 6），从峰在 16->17（索引 8），滞后 2 帧；两段停顿；末步 31->32 为 0.15
  dLead[15] = 0.6;
  dFollow[17] = 0.5;
  for (let k = 25; k <= 32; k++) dLead[k] = 0.05;
  for (let k = 25; k <= 31; k++) dFollow[k] = 0.08;
  dFollow[32] = 0.15;
  // 帧 33..60：主峰在 45->46，从峰在 50->51（滞后 5 帧），末步 59->60 为 0.9
  dLead[46] = 1.2;
  dFollow[51] = 1.2;
  dFollow[59] = 0.2;
  dFollow[60] = 0.9;

  const full = new Map();
  let leadRad = 0, followRad = 0;
  for (let f = 0; f <= 60; f++) {
    leadRad += dLead[f];
    followRad += dFollow[f];
    full.set(f, {
      poses: {
        lead: { rotation: quatY(leadRad) },
        follow: { rotation: quatY(followRad) },
        'rig#leadBone': { rotation: quatY(leadRad) },
        'rig#followBone': { rotation: quatY(followRad) },
      },
      meshes: [],
    });
  }

  const plan = { kind: 'probe.joint-vel', of: ['follow'], against: ['lead'], window: 24, tol: 1e-6 };
  const exactWindow = new Map(Array.from({ length: 25 }, (_, i) => [8 + i, full.get(8 + i)]));

  // 1. 复用 0..60 缓存测 f=32, window=24 及默认 window
  const fromFull = measureProbe(plan, full, 32);
  const fromSlice = measureProbe(plan, exactWindow, 32);
  approximate(fromFull.items[0].value, 0.15);
  assert.equal(fromFull.items[0].plateaus, 2);
  assert.equal(fromFull.items[0].lagFrames, 2);
  assert.deepEqual(fromFull, fromSlice);

  const defaultWindow = measureProbe({ kind: 'probe.joint-vel', of: ['follow'], against: ['lead'], tol: 1e-6 }, full, 32);
  assert.deepEqual(defaultWindow, fromSlice);

  // f=0 时窗口只有 [0]，即使缓存含 0..60 也应返回空间隔读数
  assert.deepEqual(measureProbe(plan, full, 0).items[0], { a: 'follow', value: null, plateaus: 0, lagFrames: null });

  // 2. 乱序键（倒序与奇偶交错）测 f=32, window=24 须与顺序窗口完全一致
  const reversedFull = new Map([...full.entries()].reverse());
  assert.deepEqual(measureProbe(plan, reversedFull, 32), fromSlice);

  const interleavedKeys = [
    ...Array.from({ length: 13 }, (_, i) => 8 + i * 2),
    ...Array.from({ length: 12 }, (_, i) => 9 + i * 2),
  ];
  const scrambledWindow = new Map(interleavedKeys.map((f) => [f, full.get(f)]));
  assert.deepEqual(measureProbe(plan, scrambledWindow, 32), fromSlice);

  // 3. 窗口外缺帧或空 poses 不影响结果
  const sparseOutside = new Map(full);
  sparseOutside.delete(5);
  sparseOutside.set(40, { poses: {}, meshes: [] });
  assert.deepEqual(measureProbe(plan, sparseOutside, 32), fromSlice);

  // 4. 窗口内缺目标帧、缺起点帧、缺中间帧、缺 pose 或缺骨骼 pose 均返回 unavailable: 'pose'
  const missingTarget = new Map(exactWindow);
  missingTarget.delete(32);
  assert.deepEqual(measureProbe(plan, missingTarget, 32).items[0], { a: 'follow', unavailable: 'pose' });

  const missingStart = new Map(exactWindow);
  missingStart.delete(8);
  assert.deepEqual(measureProbe(plan, missingStart, 32).items[0], { a: 'follow', unavailable: 'pose' });

  const missingMiddle = new Map(exactWindow);
  missingMiddle.delete(20);
  assert.deepEqual(measureProbe(plan, missingMiddle, 32).items[0], { a: 'follow', unavailable: 'pose' });

  const missingPose = new Map(exactWindow);
  missingPose.set(20, { poses: { lead: full.get(20).poses.lead }, meshes: [] });
  assert.deepEqual(measureProbe(plan, missingPose, 32).items[0], { a: 'follow', unavailable: 'pose' });

  const missingBone = new Map(exactWindow);
  missingBone.set(20, { poses: { 'rig#leadBone': full.get(20).poses['rig#leadBone'] }, meshes: [] });
  const bonePlan = { kind: 'probe.joint-vel', of: ['rig'], bone: 'followBone', against: ['rig'], againstBone: 'leadBone', window: 24, tol: 1e-6 };
  assert.deepEqual(measureProbe(bonePlan, missingBone, 32).items[0], { a: 'rig', unavailable: 'pose' });

  // 多目标里单个实体缺 pose 只影响该实体，其他实体正常读数
  const multiPlan = { kind: 'probe.joint-vel', of: ['follow', 'broken'], against: ['lead'], window: 24, tol: 1e-6 };
  const multi = measureProbe(multiPlan, full, 32);
  approximate(multi.items[0].value, 0.15);
  assert.equal(multi.items[0].plateaus, 2);
  assert.equal(multi.items[0].lagFrames, 2);
  assert.deepEqual(multi.items[1], { a: 'broken', unavailable: 'pose' });

  // 仅主关节 against 缺 pose 时，自身角速度与停顿仍正常，lagFrames 为 null
  const missingDriver = new Map(exactWindow);
  missingDriver.set(20, { poses: { follow: full.get(20).poses.follow }, meshes: [] });
  const driverMissingResult = measureProbe(plan, missingDriver, 32);
  approximate(driverMissingResult.items[0].value, 0.15);
  assert.equal(driverMissingResult.items[0].plateaus, 2);
  assert.equal(driverMissingResult.items[0].lagFrames, null);
});
