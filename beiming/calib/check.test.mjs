import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CALIB_DIR, loadScenes, checkScene, checkFormat, checkUnits, checkExpected, unitOf, cameraBasis, objectTransform, project, raycast, axisAngle } from './check.mjs';

const clone = x => JSON.parse(JSON.stringify(x));
const scenes = loadScenes();
const allScenes = loadScenes(CALIB_DIR, { all: true });
const get = name => clone(allScenes.find(s => s.name === name).scene);

test('七个场景都在，全部通过', () => {
  assert.deepEqual(scenes.map(s => s.name), ['probe-aux-sample', 'probe-axes-turntable', 'probe-gray-chart', 'probe-moving-cube', 'probe-occlusion', 'probe-plane-steps', 'probe-thin-geometry']);
  for (const { name, scene } of scenes) assert.deepEqual(checkScene(scene, name), [], name);
});

test('平面距离改 10%，深度答案对不上', () => {
  const s = get('probe-plane-steps');
  s.objects[2].positionM[2] *= 1.1;
  assert.ok(checkScene(s, 'probe-plane-steps').some(p => p.includes('planeDepthM')));
});

test('删掉一个单位后缀，单位检查能查出来', () => {
  const s = get('probe-thin-geometry');
  s.objects[0].radius = s.objects[0].radiusM; delete s.objects[0].radiusM;
  const units = checkUnits(s);
  assert.equal(units.length, 1);
  assert.match(units[0], /radius/);
});

test('单位后缀与整数', () => {
  assert.equal(unitOf('velocityMPerFrame'), 'MPerFrame');
  assert.equal(unitOf('yFovDeg'), 'Deg');
  assert.equal(unitOf('radius'), null);
  assert.equal(unitOf('M'), null);
  assert.equal(checkUnits({ atFrame: 1.5 }).length, 1);
  assert.equal(checkUnits({ camera: { widthPx: 640.5 } }).length, 1);
  assert.equal(checkUnits({ pixelPx: [1.5, 2.5] }).length, 0);
});

test('投影与射线：光轴上的点落在画面中心，深度和距离相同', () => {
  const c = { positionM: [0, 0, 0], lookAtM: [0, 0, -1], upDir: [0, 1, 0], yFovDeg: 90, widthPx: 200, heightPx: 100 };
  assert.deepEqual(project(c, [0, 0, -3]), [100, 50]);
  const q = project(c, [3, 3, -3]); assert.ok(Math.abs(q[0] - 150) < 1e-9 && Math.abs(q[1]) < 1e-9); // tan(45°)=1：f = 50 像素
  const scene = { camera: c, objects: [{ id: 'p', shape: 'plane', sizeM: [10, 10], positionM: [0, 0, -2] }] };
  const [h] = raycast(scene, [150, 50], 0);
  assert.equal(h.planeDepthM, 2);
  assert.ok(Math.abs(h.rayDistanceM - 2 * Math.SQRT2) < 1e-12);
});

test('旋转是右手系：绕 +Y 转 90 度把 +X 转到 −Z', () => {
  const m = axisAngle([0, 1, 0], Math.PI / 2);
  const v = m.map(r => r[0]);
  assert.ok(Math.abs(v[0]) < 1e-12 && Math.abs(v[1]) < 1e-12 && Math.abs(v[2] + 1) < 1e-12);
});

test('未知字段和缺字段都算格式问题', () => {
  const s = get('probe-occlusion');
  s.extra = 1; delete s.camera.nearM;
  const p = checkScene(s, 'probe-occlusion');
  assert.ok(p.some(x => x.includes('未知字段 extra')));
  assert.ok(p.some(x => x.includes('缺必填字段 nearM')));
});

const hitsOf = s => s.expected.filter(e => e.kind === 'pixelHits').map(e => e.intendedHitIds.join(','));
const problems = (name, fn) => { const s = get(name); fn(s); return checkScene(s, name); };

test('求交意图：遮挡场景恰好覆盖五种情形，灰阶场景至少一条背景', () => {
  assert.deepEqual(hitsOf(get('probe-occlusion')).sort(), ['', 'cube-far', 'cube-mid,cube-far', 'cube-near', 'cube-near,cube-mid,cube-far']);
  assert.ok(hitsOf(get('probe-gray-chart')).includes(''));
});

test('求交意图：像素实际打到的和意图不一致要报（旧的背景像素、旧的中远像素）', () => {
  const a = problems('probe-gray-chart', s => { const e = s.expected[31]; e.pixelPx = [320.5, 90.5]; e.hits = [{ objectId: 'ldr-05', planeDepthM: 2, rayDistanceM: 2.032489 }]; });
  assert.ok(a.some(p => p.includes('意图是 [背景]')), a.join('\n'));
  const b = problems('probe-occlusion', s => { const e = s.expected[4]; e.pixelPx = [339.5, 180.5]; e.hits = [e.hits[0]]; });
  assert.ok(b.some(p => p.includes('意图是 [cube-mid、cube-far]')), b.join('\n'));
});

test('退化相机和非有限数都要报', () => {
  const cases = [
    ['probe-axes-turntable', s => { s.camera.upDir = [-3, -2, -4]; }, /平行/],
    ['probe-moving-cube', s => { s.camera.positionM = [0, 5, -5]; s.camera.lookAtM = [0, 0, -5]; }, /平行/],
    ['probe-axes-turntable', s => { s.camera.yFovDeg = 0; }, /yFovDeg/],
    ['probe-occlusion', s => { s.camera.yFovDeg = 180; }, /yFovDeg/],
    ['probe-occlusion', s => { s.camera.lookAtM = [0, 0, 0]; }, /重合/],
  ];
  for (const [name, fn, re] of cases) assert.ok(problems(name, fn).some(p => re.test(p)), name);
  const s = get('probe-moving-cube'); s.expected[0].pixelPx[0] = NaN;
  assert.ok(checkExpected(s).some(p => p.includes('不是有限数')));
});

test('带单位后缀的字段写成字符串、布尔、null 都报', () => {
  assert.ok(problems('probe-plane-steps', s => { s.camera.nearM = '10cm'; }).some(p => p.includes('nearM')));
  assert.ok(problems('probe-thin-geometry', s => { s.objects[0].radiusM = '0.002'; }).some(p => p.includes('radiusM')));
  assert.ok(problems('probe-thin-geometry', s => { s.camera.yFovDeg = '40'; }).some(p => p.includes('yFovDeg')));
  assert.equal(checkUnits({ tolerancePx: true }).length, 1);
  assert.equal(checkUnits({ emissionLinear: [null, 0, 0] }).length, 1);
});

test('快门中点和色块中心由规格算：改快门角、挪色块都报', () => {
  assert.ok(problems('probe-moving-cube', s => { s.camera.shutterAngleDeg = 360; }).some(p => p.includes('expected[3].subFrameRatio')));
  assert.ok(problems('probe-gray-chart', s => { s.objects[1].positionM[0] += 0.03; }).some(p => p.includes('expected[1].pixelPx[0]')));
});

test('容差、裁剪面、像素坐标个数', () => {
  assert.ok(problems('probe-plane-steps', s => { s.expected[0].toleranceRatio = -1; }).some(p => p.includes('toleranceRatio')));
  assert.ok(problems('probe-thin-geometry', s => { s.expected[0].tolerancePx = 1e9; }).some(p => p.includes('tolerancePx')));
  assert.ok(problems('probe-plane-steps', s => { s.camera.farM = 3; }).some(p => p.includes('plane-5m') && p.includes('裁剪面')));
  assert.ok(problems('probe-plane-steps', s => { s.objects[0].positionM[2] = -0.05; }).some(p => p.includes('plane-1m') && p.includes('裁剪面')));
  assert.ok(problems('probe-plane-steps', s => { s.expected[1].pixelPx = [122.5, 150.5, 1]; }).some(p => p.includes('恰好是 2 个数')));
});

test('转台竖杆：静态旋转和运动旋转反过来乘，投影至少差 5 像素', () => {
  const s = get('probe-axes-turntable'), o = s.objects.find(x => x.id === 'turntable-arm');
  assert.ok(o.rotation);
  const mv = (m, v) => m.map(r => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]);
  const ans = s.expected.filter(e => e.objectId === 'turntable-arm');
  assert.equal(ans.length, 2);
  for (const e of ans) {
    const rs = axisAngle(o.rotation.axisDir, o.rotation.angleRad), rm = axisAngle(o.motion.axisDir, o.motion.angularVelocityRadPerFrame * e.atFrame);
    const T = mv(rm, o.positionM), wrong = project(s.camera, mv(rs, mv(rm, e.localPointM)).map((x, i) => x + T[i]));
    assert.ok(Math.hypot(wrong[0] - e.pixelPx[0], wrong[1] - e.pixelPx[1]) >= 5, `第 ${e.atFrame} 帧`);
  }
});

test('startFrame 不是 0 要报', () => {
  assert.ok(problems('probe-plane-steps', s => { s.frameRange = { startFrame: 5, endFrame: 5 }; s.expected.forEach(e => { e.atFrame = 5; }); }).some(p => p.includes('startFrame')));
});

test('不在单位表里的后缀不猜', () => {
  assert.equal(unitOf('fooPerFrame'), null);
  assert.equal(unitOf('fooPerM'), null);
  assert.equal(checkUnits({ fooPerFrame: 1 }).length, 1);
});

test('辅助样本场景：点名的像素换一种取法答案就变（挪四分之一像素、取快门中点），答案本身离边不止十六分之一像素', () => {
  const s = get('probe-aux-sample');
  const first = (px, t) => raycast(s, px, t)[0]?.objectId ?? null;
  const hits = s.expected.filter(e => e.kind === 'pixelHits');
  let byOffset = 0, byTime = 0, nearLens = 0;
  for (const e of hits) {
    const [x, y] = e.pixelPx, want = e.intendedHitIds[0] ?? null;
    for (const dx of [-1, 0, 1]) for (const dy of [-1, 0, 1]) assert.equal(first([x + dx / 16, y + dy / 16], e.atFrame), want, e.source);
    if ([[-0.25, -0.25], [0.25, -0.25], [-0.25, 0.25], [0.25, 0.25]].some(([dx, dy]) => first([x + dx, y + dy], e.atFrame) !== want)) byOffset++;
    else if (first(e.pixelPx, e.atFrame + s.camera.shutterAngleDeg / 720) !== want) byTime++;
    else if (want === null && [-3, 3].some(d => first([x + d, y], e.atFrame) === 'chip')) nearLens++;
  }
  assert.deepEqual([hits.length, byOffset, byTime, nearLens], [62, 36, 20, 6]);
  // 小片离对焦面远：孔径不是 0 时它的弥散圆直径 = 孔径 × 焦距（像素）× |1/物距 − 1/对焦距离|，远大于一个像素
  const c = s.camera, f = c.heightPx / 2 / Math.tan(c.yFovDeg * Math.PI / 360), chip = s.objects.find(o => o.id === 'chip');
  assert.ok(c.apertureDiameterM * f * Math.abs(1 / -chip.positionM[2] - 1 / c.focusDistanceM) > 10);
});

test('零向量旋转轴报明确参数错误并说明改法，不算成 NaN', () => {
  // 直接调 axisAngle / objectTransform 遇到零向量或近零向量必须抛 RangeError 并提示怎么改
  for (const badAxis of [[0, 0, 0], [1e-12, 0, 0], [-0, 0, 0]]) {
    assert.throws(
      () => axisAngle(badAxis, Math.PI / 2),
      err => err instanceof RangeError && /零向量/.test(err.message) && /请改/.test(err.message),
      `axisAngle(${JSON.stringify(badAxis)}) 应报零向量参数错误`,
    );
  }
  assert.throws(
    () => objectTransform({ positionM: [0, 0, 0], rotation: { axisDir: [0, 0, 0], angleRad: 0 } }, 0),
    err => err instanceof RangeError && /零向量/.test(err.message) && /请改/.test(err.message),
  );
  assert.throws(
    () => objectTransform({ positionM: [0, 0, 0], motion: { kind: 'spin', pivotM: [0, 0, 0], axisDir: [0, 0, 0], angularVelocityRadPerFrame: 0.1 } }, 1),
    err => err instanceof RangeError && /零向量/.test(err.message) && /请改/.test(err.message),
  );

  // 场景里的静态 rotation.axisDir 给成零向量（即便角度为 0）也在格式阶段被拒收，且报错说明怎么改
  const rotProblems = problems('probe-axes-turntable', s => {
    const arm = s.objects.find(o => o.id === 'turntable-arm');
    arm.rotation.axisDir = [0, 0, 0];
    arm.rotation.angleRad = 0;
  });
  assert.ok(
    rotProblems.some(p => p.includes('rotation.axisDir') && /零向量/.test(p) && /请改/.test(p)),
    `rotation.axisDir 零向量未按预期报错：${rotProblems.join('\n')}`,
  );

  // 场景里的运动 motion.axisDir 给成零向量也在格式阶段被拒收，且报错说明怎么改
  const spinProblems = problems('probe-axes-turntable', s => {
    const tt = s.objects.find(o => o.id === 'turntable');
    tt.motion.axisDir = [0, 0, 0];
  });
  assert.ok(
    spinProblems.some(p => p.includes('motion.axisDir') && /零向量/.test(p) && /请改/.test(p)),
    `motion.axisDir 零向量未按预期报错：${spinProblems.join('\n')}`,
  );
});

test('标量字段写成单元素数组时按类型不符拒收并说明改法', () => {
  const scalarCases = [
    ['probe-plane-steps', 'frameRateFps', s => { s.frameRateFps = [24]; }],
    ['probe-plane-steps', 'frameRange.startFrame', s => { s.frameRange.startFrame = [0]; }],
    ['probe-plane-steps', 'frameRange.endFrame', s => { s.frameRange.endFrame = [0]; }],
    ['probe-plane-steps', 'camera.yFovDeg', s => { s.camera.yFovDeg = [40]; }],
    ['probe-plane-steps', 'camera.widthPx', s => { s.camera.widthPx = [640]; }],
    ['probe-plane-steps', 'camera.heightPx', s => { s.camera.heightPx = [360]; }],
    ['probe-plane-steps', 'camera.nearM', s => { s.camera.nearM = [0.1]; }],
    ['probe-plane-steps', 'camera.farM', s => { s.camera.farM = [100]; }],
    ['probe-moving-cube', 'camera.shutterAngleDeg', s => { s.camera.shutterAngleDeg = [180]; }],
    ['probe-aux-sample', 'camera.apertureDiameterM', s => { s.camera.apertureDiameterM = [0.05]; }],
    ['probe-aux-sample', 'camera.focusDistanceM', s => { s.camera.focusDistanceM = [5]; }],
    ['probe-plane-steps', 'idIndex', s => { s.objects[0].idIndex = [1]; }],
    ['probe-thin-geometry', 'radiusM', s => { s.objects[0].radiusM = [0.002]; }],
    ['probe-thin-geometry', 'heightM', s => { s.objects[0].heightM = [2]; }],
    ['probe-axes-turntable', 'angleRad', s => { s.objects.find(o => o.id === 'turntable-arm').rotation.angleRad = [Math.PI / 2]; }],
    ['probe-axes-turntable', 'angularVelocityRadPerFrame', s => { s.objects.find(o => o.id === 'turntable').motion.angularVelocityRadPerFrame = [0.06545]; }],
    ['studio-balls@1', 'roughnessRatio', s => { s.objects.find(o => o.id === 'ball.gray').material.roughnessRatio = [0.9]; }],
    ['studio-balls@1', 'metallicRatio', s => { s.objects.find(o => o.id === 'ball.gray').material.metallicRatio = [0]; }],
    ['studio-balls@1', 'powerW', s => { s.lights[0].powerW = [500]; }],
    ['probe-plane-steps', 'atFrame', s => { s.expected[0].atFrame = [0]; }],
    ['probe-moving-cube', 'subFrameRatio', s => { s.expected[0].subFrameRatio = [0]; }],
    ['probe-plane-steps', 'toleranceRatio', s => { s.expected[0].toleranceRatio = [0.01]; }],
    ['probe-moving-cube', 'tolerancePx', s => { s.expected[0].tolerancePx = [0.5]; }],
    ['probe-occlusion', 'minIouRatio', s => { s.expected.find(e => e.kind === 'projectedBox').minIouRatio = [0.95]; }],
    ['probe-thin-geometry', 'widthPx', s => { s.expected.find(e => e.kind === 'projectedWidth').widthPx = [0.66]; }],
    ['probe-plane-steps', 'planeDepthM', s => { s.expected[0].hits[0].planeDepthM = [1]; }],
    ['probe-plane-steps', 'rayDistanceM', s => { s.expected[0].hits[0].rayDistanceM = [1]; }],
  ];
  for (const [sceneName, field, mutate] of scalarCases) {
    const s = get(sceneName);
    mutate(s);
    const fmt = checkFormat(s);
    assert.ok(
      fmt.some(p => p.includes(field) && /类型不符/.test(p) && /请改/.test(p)),
      `${sceneName} 的 ${field} 写成单元素数组未在 checkFormat 按类型不符拒收：${fmt.join('\n')}`,
    );
    const units = checkUnits(s);
    assert.ok(
      units.some(p => p.includes(field) && /类型不符/.test(p) && /请改/.test(p)),
      `${sceneName} 的 ${field} 写成单元素数组未在 checkUnits 按类型不符拒收：${units.join('\n')}`,
    );
  }

  // 字符串枚举标量字段写成单元素数组也不得靠 JS 隐式转串过关
  const enumCases = [
    ['probe-plane-steps', 'shape', s => { s.objects[0].shape = ['plane']; }],
    ['probe-axes-turntable', 'motion.kind', s => { s.objects.find(o => o.id === 'turntable').motion.kind = ['spin']; }],
    ['probe-plane-steps', 'kind', s => { s.expected[0].kind = ['pixelHits']; }],
  ];
  for (const [sceneName, field, mutate] of enumCases) {
    const p = problems(sceneName, mutate);
    assert.ok(p.some(x => x.includes(field) && /类型/.test(x) && /请/.test(x)), `${sceneName} 的 ${field} 写成单元素数组未被拒收：${p.join('\n')}`);
  }

  // 直接调 cameraBasis / objectTransform 遇到单元素数组标量也必须拒收
  const cam = get('probe-plane-steps').camera;
  assert.throws(() => cameraBasis({ ...cam, yFovDeg: [40] }), /类型不符/);
  assert.throws(() => cameraBasis({ ...cam, heightPx: [360] }), /类型不符/);
  assert.throws(
    () => objectTransform({ positionM: [0, 0, 0], motion: { kind: 'spin', pivotM: [0, 0, 0], axisDir: [0, 1, 0], angularVelocityRadPerFrame: [0.1] } }, 1),
    err => err instanceof RangeError && /类型不符/.test(err.message) && /请改/.test(err.message),
  );

  // 直接调 checkUnits 检查空数组、单元素数组、对象与嵌套数组也按类型不符拒收
  for (const sample of [{ nearM: [0.1] }, { camera: { widthPx: [640] } }, { positionM: [1] }, { nearM: {} }, { emissionLinear: [[1], 0, 0] }]) {
    const u = checkUnits(sample);
    assert.ok(u.length >= 1 && u.some(p => /类型不符/.test(p) && /请改/.test(p)), `${JSON.stringify(sample)} 未被 checkUnits 拒收：${u.join('\n')}`);
  }
});

test('全部 11 个校准场景逐一通过检查器（无误伤）', () => {
  const expectedNames = [
    'boxes-explode@1',
    'hdr-post@1',
    'mech-head-proxy@1',
    'probe-aux-sample',
    'probe-axes-turntable',
    'probe-gray-chart',
    'probe-moving-cube',
    'probe-occlusion',
    'probe-plane-steps',
    'probe-thin-geometry',
    'studio-balls@1',
  ];
  assert.deepEqual(allScenes.map(s => s.name), expectedNames);
  for (const { name, scene } of allScenes) {
    assert.deepEqual(checkFormat(scene), [], `${name} checkFormat 失败`);
    assert.deepEqual(checkUnits(scene), [], `${name} checkUnits 失败`);
    assert.deepEqual(checkScene(scene, name), [], `${name} checkScene 失败`);
    assert.ok(scene.expected.length > 0, `${name} 至少包含 1 条标准答案`);
  }
});
