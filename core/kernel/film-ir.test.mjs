import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { CoreError } from './errors.mjs';
import { compileFilmIR, computeIrLockHash, MINIMAL_FILM_IR_EXAMPLE, resolveEvents } from './film-ir.mjs';
import { createRenderBackendRegistry } from './spi.mjs';

const minimal = () => structuredClone(MINIMAL_FILM_IR_EXAMPLE);
function fixture(count = 2) {
  const ir = minimal();
  ir.output.frames = count * 24;
  ir.shots = Array.from({ length: count }, (_, i) => ({ ...ir.shots[0], id: `shot-${i}`, in: 24 * i, out: 24 * (i + 1) }));
  return ir;
}
function invalid(change, path, code) {
  const ir = fixture();
  change(ir);
  assert.throws(() => compileFilmIR(ir), error => {
    assert.ok(error instanceof CoreError);
    assert.equal(error.path, path);
    if (code) assert.equal(error.code, code);
    return true;
  });
}

test('十镜头纯内存编译产出冻结的连续时间轴、采样数与可复现内容锁', t => {
  const ir = fixture(10);
  const started = performance.now();
  const plan = compileFilmIR(ir);
  const compileMs = performance.now() - started;
  t.diagnostic(`compileFilmIR(10 shots) = ${compileMs.toFixed(3)} ms`);
  assert.ok(Number.isFinite(compileMs) && compileMs >= 0, `compileMs 应为非负有限数，实测 ${compileMs}`);
  assert.equal(plan.output.frames, 240);
  assert.equal(plan.shots.length, 10);
  assert.deepEqual(
    plan.shots.map(s => [s.id, s.in, s.out, s.deviceClass, s.canonicalBackend]),
    Array.from({ length: 10 }, (_, i) => [`shot-${i}`, 24 * i, 24 * (i + 1), 'cpu', 'beiming-page']),
  );
  assert.equal(plan.audioPlan.totalSamples, 480000n);
  assert.ok(Object.isFrozen(plan) && Object.isFrozen(plan.shots) && plan.shots.every(Object.isFrozen));
  assert.match(plan.lockHash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(compileFilmIR(fixture(10)).lockHash, plan.lockHash);
});

test('最小示例可编译，交付和音频默认值被冻结', () => {
  const plan = compileFilmIR(MINIMAL_FILM_IR_EXAMPLE);
  assert.deepEqual(plan.delivery, { master: true, web: false, contact: false, aov: [], exr: false });
  assert.deepEqual(plan.audioPlan, { mode: 'none', loudness: -14, truePeak: -1, tracks: [], sampleRate: 48000, totalSamples: 48000n });
  assert.ok(Object.isFrozen(plan) && Object.isFrozen(plan.events) && Object.isFrozen(plan.delivery.aov));
  assert.equal(plan.output.colorSpace, 'bt709');
});

test('动态后端只从传入注册表解析', () => {
  const ir = minimal(), backends = createRenderBackendRegistry({ builtins: false });
  ir.shots[0].backend = 'custom-ray';
  backends.register({ id: 'custom-ray', deviceClass: 'gpu', async open() {} });
  assert.equal(compileFilmIR(ir, { backends }).shots[0].backend, 'custom-ray');
  backends.unregister('custom-ray');
  assert.throws(() => compileFilmIR(ir, { backends }), CoreError);
  assert.throws(() => compileFilmIR(ir), CoreError);
});

test('未知后端的修复取自当前注册表', () => {
  const ir = minimal();
  ir.shots[0].backend = 'custm-ray';
  const backends = createRenderBackendRegistry({ builtins: false, backends: [{ id: 'custom-ray', deviceClass: 'gpu', open() {} }] });
  assert.throws(() => compileFilmIR(ir, { backends }), error => {
    assert.equal(error.didYouMean, 'custom-ray');
    assert.deepEqual(error.fix, [{ op: 'replace', path: '/shots/0/backend', value: 'custom-ray' }]);
    ir.shots[0].backend = error.fix[0].value;
    assert.equal(compileFilmIR(ir, { backends }).shots[0].backend, 'custom-ray');
    return true;
  });
});

test('编译选项和独立事件入口返回带路径的 CoreError', () => {
  const ir = minimal();
  const bad = path => ({ name: 'CoreError', path });
  for (const opts of [null, 7, 'x', []]) assert.throws(() => compileFilmIR(ir, opts), bad('/opts'));
  for (const backends of [null, 1, [], {}, { has: true }, new Set(['page'])]) {
    assert.throws(() => compileFilmIR(ir, { backends }), bad('/opts/backends'));
  }
  for (const shots of [null, {}, []]) assert.throws(() => resolveEvents([], shots, 24), bad('/shots'));
  for (const shot of [null, 3, 'shot']) assert.throws(() => resolveEvents([], [shot], 24), bad('/shots/0'));
  assert.throws(() => resolveEvents([], [{ in: 0, out: -1 }], 24), bad('/shots/0/out'));
  assert.throws(() => resolveEvents([], [{ in: 2, out: 4 }], 24), bad('/shots/0/in'));
  for (const fps of [null, '0/1', '24/0', 1.5, {}, { num: 2n, den: -1n }]) {
    assert.throws(() => resolveEvents([], ir.shots, fps), { ...bad('/fps'), code: 'INVALID_FPS' });
  }
  for (const fps of [NaN, Infinity, -Infinity]) {
    ir.output.fps = fps;
    assert.throws(() => compileFilmIR(ir), { ...bad('/output/fps'), code: 'INVALID_FPS', received: String(fps) });
  }
});

test('积木引用要求版本前有首尾无空白的名称', () => {
  for (const ref of ['   @1', ' mit/title@1', 'mit/title @1', '@1']) {
    invalid(ir => { ir.shots[0].packs = [{ as: 'title', ref }]; }, '/shots/0/packs/0/ref');
  }
});

test('三级命名空间原样保留、深复制并冻结，用户输入仍可修改', () => {
  const ir = minimal();
  const ext = { 'vendor.tool': { nested: [1, '二', { ok: true }] }, acme: {} };
  ir.extensions = ir.shots[0].extensions = ext;
  ir.shots[0].packs = [{ ref: 'mit/title-card@1', as: 'title', digest: `sha256:${'a'.repeat(64)}`, extensions: ext }];
  const plan = compileFilmIR(ir);
  for (const actual of [plan.extensions, plan.shots[0].extensions, plan.shots[0].packs[0].extensions]) {
    assert.deepEqual(actual, ext);
    assert.ok(Object.isFrozen(actual['vendor.tool'].nested[2]));
    assert.notEqual(actual['vendor.tool'], ext['vendor.tool']);
  }
  ext['vendor.tool'].nested[2].ok = false;
  assert.equal(plan.extensions['vendor.tool'].nested[2].ok, true);
});

for (const [path, change, suggestion] of [
  ['/shost', ir => { ir.shost = ir.shots; delete ir.shots; }, 'shots'],
  ['/output/framerate', ir => { ir.output.framerate = 24; delete ir.output.fps; }, 'fps'],
  ['/shots/0/modul', ir => { ir.shots[0].modul = 'x'; }, 'module'],
  ['/shots/0/packs/0/parms', ir => { ir.shots[0].packs = [{ ref: 'x@1', as: 'x', parms: {} }]; }, 'params'],
  ['/x~1y~0z', ir => { ir['x/y~z'] = 3; }, null],
]) {
  test(`未知字段 ${path} 有可执行的 RFC 6902 修复`, () => {
    const ir = minimal(); change(ir);
    assert.throws(() => compileFilmIR(ir), error => {
      assert.equal(error.code, 'UNKNOWN_FIELD');
      assert.equal(error.path, path);
      assert.equal(error.didYouMean, suggestion);
      assert.deepEqual(error.minimalExample, MINIMAL_FILM_IR_EXAMPLE);
      const locate = p => {
        const parts = p.slice(1).split('/').map(key => key.replaceAll('~1', '/').replaceAll('~0', '~'));
        return [parts.slice(0, -1).reduce((record, key) => record[key], ir), parts.at(-1)];
      };
      for (const patch of error.fix) {
        const [parent, key] = locate(patch.path);
        if (patch.op === 'move') {
          const [from, old] = locate(patch.from); parent[key] = from[old]; Reflect.deleteProperty(from, old);
        } else if (patch.op === 'remove') delete parent[key];
        else if (patch.op === 'add') parent[key] = patch.value;
        else assert.fail(`意外操作 ${patch.op}`);
      }
      compileFilmIR(ir);
      return true;
    });
  });
}

test('非法像素尺寸的补丁产生可编译的正偶数', () => {
  for (const bad of [33, 2.5, 0, -20, '1920', NaN, Infinity, Number.MAX_SAFE_INTEGER]) {
    const ir = minimal(); ir.output.size[0] = bad;
    assert.throws(() => compileFilmIR(ir), error => {
      assert.equal(error.code, 'INVALID_SIZE');
      const [patch] = error.fix;
      assert.equal(patch.path, '/output/size/0'); assert.equal(patch.op, 'replace');
      ir.output.size[0] = patch.value; compileFilmIR(ir);
      return true;
    });
  }
});

test('镜头区间拒绝空洞、重叠、片头或片尾空缺以及重复标识', () => {
  for (const start of [23, 25, 24.1]) invalid(ir => { ir.shots[1].in = start; }, '/shots/1/in');
  invalid(ir => { ir.shots[0].in = 1; }, '/shots/0/in');
  for (const end of [24, 49, 47]) invalid(ir => { ir.shots[1].out = end; }, '/shots/1/out');
  invalid(ir => { ir.shots[1].id = ir.shots[0].id; }, '/shots/1/id');
});

test('字段类型、枚举、可选对象和数值边界', () => {
  for (const [path, change] of [
    ['/irVersion', ir => { ir.irVersion = 1; }], ['/id', ir => { ir.id = 1; }],
    ['/seed', ir => { ir.seed = 2 ** 32; }], ['/seed', ir => { ir.seed = -1; }],
    ['/output/fps', ir => { ir.output.fps = '24'; }], ['/output/fps', ir => { ir.output.fps = '24/0'; }],
    ['/output/frames', ir => { ir.output.frames = 0; }], ['/output/colorSpace', ir => { ir.output.colorSpace = 'linear'; }],
    ['/shots', ir => { ir.shots = []; }], ['/shots/0/id', ir => { ir.shots[0].id = '1shot'; }],
    ['/shots/0/id', ir => { ir.shots[0].id = 'S01.1'; }], ['/shots/0/id', ir => { ir.shots[0].id = '../a'; }],
    ['/shots/0/id', ir => { ir.shots[0].id = 'S 01'; }], ['/shots/0/id', ir => { ir.shots[0].id = 'A'.repeat(65); }],
    ['/shots/0/id', ir => { ir.shots[0].id = 'constructor'; }], ['/shots/0/id', ir => { ir.shots[0].id = '镜1'; }],
    ['/shots/0/module', ir => { delete ir.shots[0].module; }], ['/shots/0/colorRef', ir => { ir.shots[0].colorRef = 'x'; }],
    ['/shots/0/shutter/samples', ir => { ir.shots[0].shutter = { angleDeg: 0, samples: 3 }; }],
    ['/shots/0/overlay/opacity', ir => { ir.shots[0].overlay = { module: 'x', opacity: 2 }; }],
    ['/shots/0/packs/0/ref', ir => { ir.shots[0].packs = [{ as: 'x', ref: 'x@0' }]; }],
    ['/shots/0/packs/0/as', ir => { ir.shots[0].packs = [{ ref: 'x@2' }]; }],
    ['/shots/0/packs/0/digest', ir => { ir.shots[0].packs = [{ as: 'x', ref: 'x@2', digest: 'x' }]; }],
    ['/extensions/', ir => { ir.extensions = { '': {} }; }], ['/extensions/acme', ir => { ir.extensions = { acme: [] }; }],
    ['/audio/mode', ir => { ir.audio = { mode: 'x' }; }], ['/audio', ir => { ir.audio = null; }],
    ['/audio/tracks/0/atFrame', ir => { ir.audio = { mode: 'auto', tracks: [{ path: 'a', atFrame: -1 }] }; }],
    ['/delivery/web', ir => { ir.delivery = { web: 1 }; }], ['/delivery/aov/0', ir => { ir.delivery = { aov: ['x'] }; }],
  ]) invalid(change, path);
});

test('命名空间拒绝原型键、循环、非 JSON 数据与访问器', () => {
  for (const key of ['constructor', 'prototype', '__proto__']) invalid(ir => { ir.extensions = { acme: { [key]: {} } }; }, `/extensions/acme/${key}`);
  invalid(ir => { ir.extensions = { acme: ir }; }, '/extensions/acme');
  invalid(ir => { ir.shots[0].params = { x: new Date() }; }, '/shots/0/params/x');
  invalid(ir => { Object.defineProperty(ir, 'danger', { get() { throw new Error('执行了输入访问器'); } }); }, '/danger');
});

test('前向事件引用、切点偏移、子帧和全片音轨在同一 48 kHz 时间轴上', () => {
  const ir = fixture(); ir.output.fps = '30000/1001';
  ir.events = [{ id: 'last', at: 'event(first) + 2' }, { id: 'first', at: 'cut(1) - 1', sub: 0.25 }, { id: 'end', at: 'cut(2)-1' }];
  ir.audio = { mode: 'track', tracks: [{ path: 'sound.wav', atFrame: 23, gainDb: 3, bus: 'music' }] };
  const plan = compileFilmIR(ir);
  assert.deepEqual(plan.events.map(e => [e.frame, e.sub]), [[25, 0.25], [23, 0.25], [47, 0]]);
  for (const { frame, sub, sampleIndex } of plan.events) assert.ok(Math.abs((frame + sub) * 48000 * 1001 / 30000 - Number(sampleIndex)) <= 0.5);
  assert.equal(plan.audioPlan.tracks[0].sampleIndex, 36837n);
  assert.deepEqual(resolveEvents(ir.events, ir.shots, ir.output.fps), plan.events);
});

test('拒绝事件环，环路径与补丁可用于直接修复', () => {
  const ir = fixture(); ir.events = [{ id: 'a', at: 'event(b)' }, { id: 'b', at: 'event(a)+1' }];
  assert.throws(() => compileFilmIR(ir), error => {
    assert.equal(error.code, 'INVALID_EVENT_CYCLE');
    assert.deepEqual(error.received, ['a', 'b', 'a']);
    assert.deepEqual(error.fix, [{ op: 'replace', path: '/events/0/at', value: 0 }]);
    ir.events[0].at = 0; assert.equal(compileFilmIR(ir).events[1].frame, 1);
    return true;
  });
});

test('事件拒绝悬空引用、越界、非法相位和重复标识', () => {
  for (const at of ['event(missing)', 'cut(3)', 'cut(0)-1', 48, '0.5', 1.5]) invalid(ir => { ir.events = [{ id: 'a', at }]; }, '/events/0/at');
  invalid(ir => { ir.events = [{ id: 'a', at: 0, sub: 1 }]; }, '/events/0/sub');
  invalid(ir => { ir.events = [{ id: 'a', at: 0 }, { id: 'a', at: 1 }]; }, '/events/1/id');
});

test('样本下半格舍去，半格和上半格进位', () => {
  const shots = [{ in: 0, out: 2 }];
  const events = [0.25, 0.5, 0.75].map(sub => ({ id: String(sub), at: 1, sub }));
  assert.deepEqual(resolveEvents(events, shots, 48000).map(e => e.sampleIndex), [1n, 2n, 2n]);
});

test('内容锁忽略未定义对象键，并将等价帧率约分', () => {
  const ir = minimal(), plan = compileFilmIR(ir);
  ir.output.fps = '48/2';
  assert.equal(compileFilmIR(ir).lockHash, plan.lockHash);
  assert.equal(computeIrLockHash({ ...plan, output: { ...ir.output, colorSpace: 'bt709', missing: undefined } }), plan.lockHash);
  ir.output.fps = '48/1';
  assert.notEqual(compileFilmIR(ir).lockHash, plan.lockHash);
});

test('超长时间轴和极慢帧率保持 BigInt 单次舍入', () => {
  const ir = minimal(); ir.output.fps = '1/1234567890123456789';
  ir.events = [{ id: 'beat', at: 1, sub: 0.125 }];
  const plan = compileFilmIR(ir);
  assert.equal(plan.events[0].sampleIndex, 1234567890123456789n * 54000n);
  assert.equal(plan.audioPlan.totalSamples, 24n * 48000n * 1234567890123456789n);
});

test('内容锁忽略执行耗时和对象键序，覆盖嵌套业务字段与数组顺序', () => {
  const ir = minimal(); ir.shots[0].params = { b: 1, a: [0, 1], compileMs: 3 };
  const hash = compileFilmIR(ir).lockHash;
  assert.match(hash, /^sha256:[0-9a-f]{64}$/);
  ir.shots[0].params = { compileMs: 3, a: [0, 1], b: 1 };
  assert.equal(compileFilmIR(ir).lockHash, hash);
  assert.equal(computeIrLockHash({ ...compileFilmIR(ir), compileMs: 123 }), hash);
  ir.shots[0].params.compileMs++;
  assert.notEqual(compileFilmIR(ir).lockHash, hash);
  ir.shots[0].params.compileMs--; ir.shots[0].params.a.reverse();
  assert.notEqual(compileFilmIR(ir).lockHash, hash);
});

test('T1.3 compileFilmIR 物化只读 deviceClass/canonicalBackend 且 irVersion 1.0 黄金哈希逐字节零漂移', () => {
  // 1) 最小示例黄金哈希锁（与新增派生字段前的 irVersion 1.0 逐字节一致）
  const minimalPlan = compileFilmIR(MINIMAL_FILM_IR_EXAMPLE);
  assert.equal(
    minimalPlan.lockHash,
    'sha256:daa5377a2afa052185a148c0e5bb9a5fa0a221f725a29e924cabfe8c48c31ed5',
    'MINIMAL_FILM_IR_EXAMPLE 黄金哈希绝不可漂移',
  );
  assert.equal(minimalPlan.shots[0].deviceClass, 'cpu');
  assert.equal(minimalPlan.shots[0].canonicalBackend, 'beiming-page');
  assert.ok(Object.isFrozen(minimalPlan.shots) && Object.isFrozen(minimalPlan.shots[0]));

  // 2) 多镜头 webgpu + page 黄金哈希锁与派生字段校验
  const multi = minimal();
  multi.output.frames = 48;
  multi.shots = [
    { id: 's0', in: 0, out: 24, backend: 'webgpu', module: 'a.mjs', colorRef: 'linear' },
    { id: 's1', in: 24, out: 48, backend: 'page', module: 'b.mjs', colorRef: 'srgb' },
  ];
  const multiPlan = compileFilmIR(multi);
  assert.equal(
    multiPlan.lockHash,
    'sha256:c376497f637213c8eb435758b228d1a6a675205db5f8774b18fbd9387339558f',
    '多镜头 irVersion 1.0 黄金哈希绝不可漂移',
  );
  assert.equal(multiPlan.shots[0].deviceClass, 'gpu');
  assert.equal(multiPlan.shots[0].canonicalBackend, 'beiming-webgpu');
  assert.equal(multiPlan.shots[1].deviceClass, 'cpu');
  assert.equal(multiPlan.shots[1].canonicalBackend, 'beiming-page');

  // 3) computeIrLockHash 显式剔除 deviceClass / canonicalBackend / compileMs / lockHash / jobId
  assert.equal(
    computeIrLockHash({
      ...multiPlan,
      jobId: 'job_ephemeral_99',
      compileMs: 12.5,
      shots: multiPlan.shots.map(s => ({ ...s, deviceClass: 'cpu', canonicalBackend: 'override' })),
    }),
    multiPlan.lockHash,
  );

  // 4) 未知自定义后端：canonicalBackend 原样保留 shot.backend，deviceClass 取注册表值
  const customReg = createRenderBackendRegistry({
    builtins: false,
    backends: [
      { id: 'custom-ray', deviceClass: 'gpu', open() {} },
      { id: 'blender', deviceClass: 'gpu', open() {} },
    ],
  });
  const customIr = minimal();
  customIr.output.frames = 48;
  customIr.shots = [
    { id: 'c0', in: 0, out: 24, backend: 'custom-ray', module: 'r.mjs', colorRef: 'linear' },
    { id: 'c1', in: 24, out: 48, backend: 'blender', module: 'b.mjs', colorRef: 'linear' },
  ];
  const customPlan = compileFilmIR(customIr, { backends: customReg });
  assert.equal(customPlan.shots[0].deviceClass, 'gpu');
  assert.equal(customPlan.shots[0].canonicalBackend, 'custom-ray');
  assert.equal(customPlan.shots[1].deviceClass, 'gpu');
  assert.equal(customPlan.shots[1].canonicalBackend, 'ext.blender');

  // 5) 输入 FilmIR 仍严禁自带派生字段
  invalid(ir => { ir.shots[0].deviceClass = 'cpu'; }, '/shots/0/deviceClass', 'UNKNOWN_FIELD');
  invalid(ir => { ir.shots[0].canonicalBackend = 'beiming-page'; }, '/shots/0/canonicalBackend', 'UNKNOWN_FIELD');
});
