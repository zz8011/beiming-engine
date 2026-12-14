// 针对 Blender 帧源宿主与 worker 侧若干边界缺陷的回归测试：
// 1. 宿主启动 worker 时设置 UTF-8 环境变量并正确传输中文路径；
// 2. worker.py 在 PYTHONIOENCODING=ascii（非 UTF-8 标准输入）下仍可正确解码中文 JSON 请求；
// 3. 带 hero 角色的小画幅 [12, 12] 渲染不触发 EXR 尺寸截断也不杀死常驻进程；
// 4. findBlender 在 Windows 下查找 PATH 中的 blender.exe / blender，bakeAssembly 在无效 BEIMING_BLENDER 下回退 Python；
// 5. 离线 caps().metaNull 与运行期一致不含 texts，且 loader.merge_meta 支持文字框透传；
// 6. oiio.ImageInput.open 返回 None 时抛出含底层错误的 RuntimeError 且清理临时 EXR。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { bakeAssembly } from '../../../core/backends/blender/bake.mjs';
import { caps } from './caps.mjs';
import { findBlender, startSource } from './host.mjs';

const HERE = import.meta.dirname;
const BLENDER = findBlender();
const PYTHON = process.env.BEIMING_PYTHON || process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');

function withPlatform(value, fn) {
  const prev = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value, configurable: true });
  try {
    return fn();
  } finally {
    Object.defineProperty(process, 'platform', prev);
  }
}

function block(x0, y0, z0, x1, y1, z1) {
  return {
    vertices: [
      [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
      [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1],
    ],
    faces: [
      [0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4],
      [3, 7, 6], [3, 6, 2], [0, 4, 7], [0, 7, 3], [1, 2, 6], [1, 6, 5],
    ],
  };
}

const SIMPLE_HERO_ENTRY = `
import math
import bpy

def build(ctx):
    scene = bpy.context.scene
    data = bpy.data.cameras.new('cam')
    data.sensor_fit, data.sensor_height = 'VERTICAL', 24.0
    data.lens = 24.0 / 2.0 / math.tan(math.radians(40.0) / 2.0)
    data.clip_start, data.clip_end = 0.1, 100.0
    cam = bpy.data.objects.new('cam', data)
    cam.location, cam.rotation_euler = ctx.to_blender((0.0, 0.0, 4.0)), (math.pi / 2.0, 0.0, 0.0)
    scene.collection.objects.link(cam)
    scene.camera = cam
    bpy.ops.mesh.primitive_cube_add(size=1.0, location=ctx.to_blender((0.0, 0.0, 0.0)))
    cube = bpy.context.active_object
    return {'entities': [{'name': 'hero_box', 'class': 'part', 'role': 'hero', 'objects': [cube]}]}
`;

const WORKER_STUB_SETUP = `
import sys, types

bpy = types.ModuleType('bpy')
class _Prefs:
    compute_device_type = 'NONE'
    devices = []
    def get_devices(self): pass
    def has_oidn_gpu_devices(self): return False
bpy.app = types.SimpleNamespace(version_string='5.2.0 (stub)')
bpy.context = types.SimpleNamespace(
    preferences=types.SimpleNamespace(addons={'cycles': types.SimpleNamespace(preferences=_Prefs())})
)
bpy.ops = types.SimpleNamespace(
    wm=types.SimpleNamespace(read_factory_settings=lambda **kw: None),
    render=types.SimpleNamespace(render=lambda **kw: None),
)
bmesh = types.ModuleType('bmesh')
mathutils = types.ModuleType('mathutils')
mathutils.Matrix = lambda m: m
mathutils.Quaternion = lambda q: q
mathutils.Vector = lambda v: v
bvhtree = types.ModuleType('mathutils.bvhtree')
bvhtree.BVHTree = object
np_mod = types.ModuleType('numpy')
class _Arr:
    def __init__(self, rows): self._rows = rows
    @property
    def T(self): return _Arr([list(col) for col in zip(*self._rows)])
    def tolist(self): return self._rows
np_mod.array = lambda rows, **kw: _Arr(rows)
np_mod.float64 = float
np_mod.float32 = float

for _name, _mod in [
    ('bpy', bpy), ('bmesh', bmesh), ('mathutils', mathutils),
    ('mathutils.bvhtree', bvhtree), ('numpy', np_mod),
]:
    sys.modules[_name] = _mod
`;

test('宿主启动 worker 时强制设置 UTF-8 环境变量并正确传输中文路径', { skip: process.platform === 'win32' && 'POSIX shell 启动器' }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'beiming-utf8-host-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const probeOut = join(dir, 'probe.json');
  const fakePy = join(dir, 'fake_blender.py');
  const launcher = join(dir, 'fake-blender');
  await writeFile(fakePy, `
import json, os, sys
out_path = ${JSON.stringify(probeOut)}
seen = {
    'env': {
        'PYTHONIOENCODING': os.environ.get('PYTHONIOENCODING'),
        'PYTHONUTF8': os.environ.get('PYTHONUTF8'),
    },
    'lines': [],
}
for raw in sys.stdin.buffer:
    text = raw.decode('utf-8').strip()
    if not text:
        continue
    msg = json.loads(text)
    seen['lines'].append(msg)
    op = msg.get('op')
    if op == 'hello':
        sys.stdout.write(json.dumps({'id': msg['id'], 'ok': True, 'result': {'version': '5.2.0', 'backend': 'CPU'}}) + '\\n')
        sys.stdout.flush()
    elif op == 'open':
        sys.stdout.write(json.dumps({'id': msg['id'], 'ok': True, 'result': {'entities': []}}) + '\\n')
        sys.stdout.flush()
    elif op == 'close':
        sys.stdout.write(json.dumps({'id': msg['id'], 'ok': True, 'result': {}}) + '\\n')
        sys.stdout.flush()
    elif op == 'quit':
        break
with open(out_path, 'w', encoding='utf-8') as f:
    json.dump(seen, f, ensure_ascii=False)
`, 'utf8');
  await writeFile(launcher, `#!/bin/sh\nexec ${JSON.stringify(PYTHON)} ${JSON.stringify(fakePy)} "$@"\n`, { mode: 0o700 });

  const prevIo = process.env.PYTHONIOENCODING;
  const prevUtf8 = process.env.PYTHONUTF8;
  process.env.PYTHONIOENCODING = 'ascii';
  delete process.env.PYTHONUTF8;
  try {
    const src = await startSource({ blenderBin: launcher, handshakeMs: 5000, stopMs: 2000 });
    try {
      const cnDir = join(dir, '中文镜头目录');
      const shot = { id: 's01', in: 0, out: 2, source: 'blender', host: 'cycles', mode: 'build-script', entry: '场景入口.py', colorRef: 'scene', seed: 1 };
      const session = await src.open({ film: 'f_cn', output: { size: [64, 64], fps: '24/1' }, shot }, { lock: null, tier: 'final', workspace: dir, filmDir: cnDir });
      await session.close();
    } finally {
      await src.stop();
    }
  } finally {
    if (prevIo === undefined) delete process.env.PYTHONIOENCODING;
    else process.env.PYTHONIOENCODING = prevIo;
    if (prevUtf8 === undefined) delete process.env.PYTHONUTF8;
    else process.env.PYTHONUTF8 = prevUtf8;
  }

  const captured = JSON.parse(await readFile(probeOut, 'utf8'));
  assert.equal(captured.env.PYTHONIOENCODING, 'utf-8');
  assert.equal(captured.env.PYTHONUTF8, '1');
  const openMsg = captured.lines.find((m) => m.op === 'open');
  assert.ok(openMsg && openMsg.entry.includes('中文镜头目录') && openMsg.entry.endsWith('场景入口.py'));
});

test('worker.py 在 PYTHONIOENCODING=ascii 环境下重配标准输入为 UTF-8 并正确读取含中文 JSON 请求', async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), 'beiming-worker-ascii-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const runner = join(scratch, 'run_worker.py');
  await writeFile(runner, `${WORKER_STUB_SETUP}
import importlib.util, sys
sys.argv = ['blender', '--', ${JSON.stringify(scratch)}, '--cpu']
spec = importlib.util.spec_from_file_location('test_worker_utf8', ${JSON.stringify(join(HERE, 'worker.py'))})
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)
`, 'utf8');

  const input = [
    JSON.stringify({ id: 1, op: 'hello', path: join(scratch, '中文路径', '镜头.py') }),
    JSON.stringify({ op: 'quit' }),
  ].join('\n') + '\n';
  const env = { ...process.env, PYTHONIOENCODING: 'ascii', PYTHONUTF8: '0' };
  const res = spawnSync(PYTHON, [runner], { input, encoding: 'utf8', env, timeout: 30000 });
  assert.equal(res.status, 0, res.stderr + res.stdout);
  const replies = res.stdout.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
  assert.deepEqual(replies, [{ id: 1, ok: true, result: { version: '5.2.0', backend: 'CPU', oidnGpu: false } }]);
});

test('实跑：带 hero 角色的小画幅 [12, 12] 渲染不触发 EXR 尺寸截断也不杀死进程', { skip: !BLENDER && '本机没有 Blender', timeout: 180000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'beiming-small-hero-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'small.py'), SIMPLE_HERO_ENTRY, 'utf8');

  const src = await startSource({ blenderBin: BLENDER, device: 'cpu', limitMs: 120000 });
  try {
    const shot = { id: 's01', in: 0, out: 2, source: 'blender', host: 'cycles', mode: 'build-script', entry: 'small.py', colorRef: 'scene', seed: 3 };
    const session = await src.open(
      { film: 'f_small', output: { size: [12, 12], fps: '24/1' }, shot },
      { lock: null, tier: 'final', workspace: join(root, 'out'), filmDir: root },
    );
    try {
      const first = await session.render(0, { samples: 1 }, ['color', 'meta']);
      assert.deepEqual(first.meta.size, [12, 12]);
      const hero = first.meta.entities.find((e) => e.name === 'hero_box');
      assert.ok(hero && typeof hero.visible === 'number' && Number.isFinite(hero.visible) && hero.visible >= 0 && hero.visible <= 1);
      // 确认常驻进程存活，可以继续处理后续请求
      const second = await session.render(1, {}, ['meta']);
      assert.equal(second.meta.shotFrame, 1);
    } finally {
      await session.close();
    }
  } finally {
    await src.stop();
  }
});

test('findBlender 在 Windows 下查找 PATH 中的 blender.exe 与 blender，且忽略 macOS 应用路径', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'beiming-win-blender-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const exePath = join(dir, 'blender.exe');
  await writeFile(exePath, '');

  const foundUpper = withPlatform('win32', () => findBlender({ PATH: dir }));
  assert.equal(foundUpper, exePath);
  const foundMixed = withPlatform('win32', () => findBlender({ Path: dir }));
  assert.equal(foundMixed, exePath);

  const dirNoExe = await mkdtemp(join(tmpdir(), 'beiming-win-blender-plain-'));
  t.after(() => rm(dirNoExe, { recursive: true, force: true }));
  const plainPath = join(dirNoExe, 'blender');
  await writeFile(plainPath, '');
  const foundPlain = withPlatform('win32', () => findBlender({ PATH: dirNoExe }));
  assert.equal(foundPlain, plainPath);
});

test('bakeAssembly 在 BEIMING_BLENDER 指向无效路径时 engine=auto 回退 Python，engine=blender 明确报错', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'beiming-bake-fallback-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const missingBin = join(dir, 'no-such-blender');
  const prevBeiming = process.env.BEIMING_BLENDER;
  const prevLegacy = process.env.BLENDER_BIN;
  process.env.BEIMING_BLENDER = missingBin;
  delete process.env.BLENDER_BIN;
  try {
    const meshes = { floor: block(-1, -0.5, -1, 1, 0, 1), pad: block(-0.25, 0.125, -0.25, 0.25, 0.25, 0.25) };
    const recipe = { root: 'floor', steps: [{ op: 'slide', target: 'pad', onto: 'floor', dir: [0, -1, 0] }] };
    const baked = await bakeAssembly({ recipe, meshes, engine: 'auto' });
    assert.equal(baked.parts.pad.touched, true);
    assert.equal(baked.parts.pad.parent, 'floor');
    assert.deepEqual(baked.parts.pad.matrix4x4.slice(0, 3).map((r) => r[3]), [0, -0.125, 0]);
    await assert.rejects(() => bakeAssembly({ recipe, meshes, engine: 'blender' }), /Blender not found/);
  } finally {
    if (prevBeiming === undefined) delete process.env.BEIMING_BLENDER;
    else process.env.BEIMING_BLENDER = prevBeiming;
    if (prevLegacy === undefined) delete process.env.BLENDER_BIN;
    else process.env.BLENDER_BIN = prevLegacy;
  }
});

test('离线 caps().metaNull 不含 texts，与运行期声明一致', () => {
  const offline = caps('5.2.0');
  assert.ok(!offline.metaNull.includes('texts'));
  assert.deepEqual(offline.metaNull, ['stats.noise', 'lights']);
});

test('worker.pick_device 在非 macOS 平台依次探测 OPTIX、CUDA、HIP、ONEAPI，有 AMD/Intel 显卡时不回退 CPU', async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), 'beiming-worker-dev-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const pyScript = `${WORKER_STUB_SETUP}
import importlib.util, json, sys
sys.argv = ['blender', '--', ${JSON.stringify(scratch)}]
class _Dev:
    def __init__(self, t, name):
        self.type = t
        self.name = name
        self.use = False
prefs = bpy.context.preferences.addons['cycles'].preferences
spec = importlib.util.spec_from_file_location('test_worker_hip', ${JSON.stringify(join(HERE, 'worker.py'))})
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)
sys.platform = 'win32'
prefs.devices = [_Dev('CPU', 'Stub CPU'), _Dev('HIP', 'Stub Radeon RX')]
hip_res = worker.pick_device()
hip_used = [(d.type, d.use) for d in prefs.devices]
prefs.devices = [_Dev('CPU', 'Stub CPU'), _Dev('ONEAPI', 'Stub Arc')]
oneapi_res = worker.pick_device()
worker.IPC.write(json.dumps({'hip': hip_res, 'hipUsed': hip_used, 'oneapi': oneapi_res}) + '\\n')
worker.IPC.flush()
`;
  const res = spawnSync(PYTHON, ['-c', pyScript], { input: '', encoding: 'utf8', timeout: 30000 });
  assert.equal(res.status, 0, res.stderr + res.stdout);
  const out = JSON.parse(res.stdout.trim());
  assert.deepEqual(out.hip, { backend: 'HIP', gpu: 'Stub Radeon RX' });
  assert.deepEqual(out.hipUsed, [['CPU', false], ['HIP', true]]);
  assert.deepEqual(out.oneapi, { backend: 'ONEAPI', gpu: 'Stub Arc' });
});

test('worker 支持 GPU 渲染配 CPU OIDN 降噪回退，且 op_hello 按真实 OIDN 能力暴露 oidnGpu', async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), 'beiming-worker-oidn-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const pyScript = `${WORKER_STUB_SETUP}
import importlib.util, io, json, sys, types
sys.argv = ['blender', '--', ${JSON.stringify(scratch)}]
sys.stdin = io.StringIO('')

class _Dev:
    def __init__(self, t, name):
        self.type = t
        self.name = name
        self.use = False

prefs = bpy.context.preferences.addons['cycles'].preferences
oidn_flag = {'gpu': False}
prefs.has_oidn_gpu_devices = lambda: oidn_flag['gpu']

spec = importlib.util.spec_from_file_location('test_worker_oidn', ${JSON.stringify(join(HERE, 'worker.py'))})
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)

sys.platform = 'win32'
prefs.devices = [_Dev('CPU', 'Stub CPU'), _Dev('HIP', 'Stub Radeon RX')]
worker.reset()

class _FakeArr:
    def __init__(self, shape=(2, 2, 4)):
        self.shape = shape
    def __getitem__(self, _idx):
        return self
    def astype(self, _dt):
        return self
    def __matmul__(self, _other):
        return self

np_mod.maximum = lambda a, b: a
np_mod.percentile = lambda _a, _q: [0.1, 0.5, 0.9]
worker.measure = lambda _scene, _size: ({}, [], 1, None)
worker.render_pass = lambda _scene, _name, _size, _passes: {'Combined.R': 0, 'Combined.G': 0, 'Combined.B': 0, 'Combined.A': 0}
worker.pick = lambda _ch, *_names: _FakeArr()
worker.write_layer = lambda _job, name, *_rest: {'file': name + '.f32'}

cycles_ns = types.SimpleNamespace(device='CPU', samples=1, use_denoising=False, denoising_use_gpu=False)
render_ns = types.SimpleNamespace(use_motion_blur=False, motion_blur_shutter=0.0, motion_blur_position='START')
scene_ns = types.SimpleNamespace(
    render=render_ns,
    cycles=cycles_ns,
    frame_set=lambda _f, subframe=0.0: None,
)
aux_ns = types.SimpleNamespace(frame_set=lambda _f, subframe=0.0: None)
bpy.context.scene = scene_ns
worker.STATE['aux'] = aux_ns
worker.STATE['display'] = False
worker.STATE['entities'] = []

job = {
    'f': 0,
    'tracks': [],
    'plan': {'size': [2, 2], 'samples': 8, 'denoise': True, 'angleDeg': 0.0, 'layers': ['color']},
}

oidn_flag['gpu'] = False
hello_cpu_oidn = worker.op_hello({})
res_cpu_oidn = worker.op_render(job)
cfg_cpu_oidn = {
    'cyclesDevice': cycles_ns.device,
    'useDenoising': cycles_ns.use_denoising,
    'denoisingUseGpu': cycles_ns.denoising_use_gpu,
    'denoise': res_cpu_oidn.get('denoise'),
    'backend': res_cpu_oidn['device']['backend'],
}

oidn_flag['gpu'] = True
hello_gpu_oidn = worker.op_hello({})
res_gpu_oidn = worker.op_render(job)
cfg_gpu_oidn = {
    'cyclesDevice': cycles_ns.device,
    'useDenoising': cycles_ns.use_denoising,
    'denoisingUseGpu': cycles_ns.denoising_use_gpu,
    'denoise': res_gpu_oidn.get('denoise'),
    'backend': res_gpu_oidn['device']['backend'],
}

worker.IPC.write(json.dumps({
    'helloCpuOidn': hello_cpu_oidn,
    'cfgCpuOidn': cfg_cpu_oidn,
    'helloGpuOidn': hello_gpu_oidn,
    'cfgGpuOidn': cfg_gpu_oidn,
}) + '\\n')
worker.IPC.flush()
`;
  const res = spawnSync(PYTHON, ['-c', pyScript], { input: '', encoding: 'utf8', timeout: 30000 });
  assert.equal(res.status, 0, res.stderr + res.stdout);
  const out = JSON.parse(res.stdout.trim());
  assert.deepEqual(out.helloCpuOidn, { version: '5.2.0', backend: 'HIP', gpu: 'Stub Radeon RX', oidnGpu: false });
  assert.deepEqual(out.cfgCpuOidn, {
    cyclesDevice: 'GPU',
    useDenoising: true,
    denoisingUseGpu: false,
    denoise: 'oidn-cpu',
    backend: 'HIP',
  });
  assert.deepEqual(out.helloGpuOidn, { version: '5.2.0', backend: 'HIP', gpu: 'Stub Radeon RX', oidnGpu: true });
  assert.deepEqual(out.cfgGpuOidn, {
    cyclesDevice: 'GPU',
    useDenoising: true,
    denoisingUseGpu: true,
    denoise: 'oidn-gpu',
    backend: 'HIP',
  });
});

test('loader.merge_meta 支持文字框透传与前缀合并', () => {
  const pyScript = `${WORKER_STUB_SETUP}
import importlib.util, json
spec = importlib.util.spec_from_file_location('test_loader', ${JSON.stringify(join(HERE, 'loader.py'))})
loader = importlib.util.module_from_spec(spec)
spec.loader.exec_module(loader)
merged = loader.merge_meta('title', {
    'texts': [
        {'id': 'line', 'text': 'Hello', 'bbox2d': [2, 4, 20, 12]},
        {'text': 'Sub', 'bbox2d': [0, 0, 10, 8]},
    ],
    'readings': {'opacity': 0.75},
})
print(json.dumps(merged, ensure_ascii=False))
`;
  const res = spawnSync(PYTHON, ['-c', pyScript], { encoding: 'utf8', timeout: 30000 });
  assert.equal(res.status, 0, res.stderr + res.stdout);
  const merged = JSON.parse(res.stdout.trim());
  assert.deepEqual(merged, {
    texts: [
      { id: 'title.line', text: 'Hello', bbox2d: [2, 4, 20, 12] },
      { text: 'Sub', bbox2d: [0, 0, 10, 8] },
    ],
    readings: { 'title.opacity': 0.75 },
    ids: ['line', 'opacity'],
    merged: ['title.line', 'title.opacity'],
  });
});

test('oiio.ImageInput.open 返回 None 时抛出含底层错误的 RuntimeError 且清理临时 EXR', async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), 'beiming-oiio-none-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const runner = join(scratch, 'run_oiio.py');
  await writeFile(runner, `${WORKER_STUB_SETUP}
import importlib.util, io, json, os, sys, types

scratch = ${JSON.stringify(scratch)}
sys.argv = ['blender', '--', scratch, '--cpu']
sys.stdin = io.StringIO('')

def _fake_render(write_still=True, scene=''):
    with open(os.path.join(scratch, 'broken.exr'), 'wb') as f:
        f.write(b'not-a-valid-exr')
bpy.ops.render = types.SimpleNamespace(render=_fake_render)

oiio = types.ModuleType('OpenImageIO')
oiio.FLOAT = 0
oiio.ImageInput = types.SimpleNamespace(open=lambda path: None)
oiio.geterror = lambda: 'corrupt exr stream'
sys.modules['OpenImageIO'] = oiio

spec = importlib.util.spec_from_file_location('test_worker_oiio', ${JSON.stringify(join(HERE, 'worker.py'))})
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)

scene = types.SimpleNamespace(
    name='Scene',
    render=types.SimpleNamespace(resolution_x=8, resolution_y=8, filepath=''),
    view_layers=[types.SimpleNamespace(use_pass_combined=False, use_pass_z=False, use_pass_object_index=False, use_pass_normal=False)],
)
result = {'exc_type': None, 'exc_msg': None}
try:
    worker.render_pass(scene, 'broken', [8, 8], ())
except Exception as e:
    result['exc_type'] = type(e).__name__
    result['exc_msg'] = str(e)
worker.IPC.write(json.dumps(result, ensure_ascii=False) + '\\n')
worker.IPC.flush()
`, 'utf8');
  const res = spawnSync(PYTHON, [runner], { encoding: 'utf8', timeout: 30000 });
  assert.equal(res.status, 0, res.stderr + res.stdout);
  const out = JSON.parse(res.stdout.trim());
  assert.equal(out.exc_type, 'RuntimeError', `期望 RuntimeError，实际 ${out.exc_type}: ${out.exc_msg}`);
  assert.match(out.exc_msg, /corrupt exr stream/);
  assert.equal(existsSync(join(scratch, 'broken.exr')), false, '临时 EXR 应当被清理');
});

test('bakeAssembly 仅设 BLENDER_BIN 指向非默认安装时走该 Blender，且无效 BLENDER_BIN 在 auto 下回退 Python', { skip: process.platform === 'win32' && 'POSIX shell 启动器' }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'beiming-bake-blender-bin-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pyAbs = spawnSync(PYTHON, ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).stdout.trim();
  assert.ok(pyAbs && existsSync(pyAbs), '应解析到 Python 绝对路径');

  const marker = join(dir, 'invocations.log');
  const fakeBlender = join(dir, 'custom-blender');
  const shimPy = join(dir, 'shim.py');
  await writeFile(shimPy, `
import subprocess, sys
args = sys.argv[1:]
with open(${JSON.stringify(marker)}, 'a', encoding='utf-8') as f:
    f.write(' '.join(args) + '\\n')
p_idx = args.index('-P')
sep_idx = args.index('--')
driver = args[p_idx + 1]
rest = args[sep_idx + 1:]
sys.exit(subprocess.call([${JSON.stringify(pyAbs)}, '-B', driver, *rest]))
`, 'utf8');
  await writeFile(fakeBlender, `#!/bin/sh\nexec ${JSON.stringify(pyAbs)} ${JSON.stringify(shimPy)} "$@"\n`, { mode: 0o700 });

  const meshes = { floor: block(-1, -0.5, -1, 1, 0, 1), pad: block(-0.25, 0.125, -0.25, 0.25, 0.25, 0.25) };
  const recipe = { root: 'floor', steps: [{ op: 'slide', target: 'pad', onto: 'floor', dir: [0, -1, 0] }] };

  const prevPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  const prevPath = process.env.PATH;
  const prevBeiming = process.env.BEIMING_BLENDER;
  const prevLegacy = process.env.BLENDER_BIN;
  if (process.platform === 'darwin') Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
  process.env.PATH = '';
  delete process.env.BEIMING_BLENDER;
  process.env.BLENDER_BIN = fakeBlender;
  try {
    // 1. 显式选 engine='blender' 应找到并使用 BLENDER_BIN
    const explicit = await bakeAssembly({ recipe, meshes, engine: 'blender', pythonBin: pyAbs });
    assert.deepEqual(explicit.parts.pad.matrix4x4.slice(0, 3).map((r) => r[3]), [0, -0.125, 0]);
    // 2. engine='auto' 应走 BLENDER_BIN，而不是回退 Python
    const autoRun = await bakeAssembly({ recipe, meshes, engine: 'auto', pythonBin: pyAbs });
    assert.deepEqual(autoRun.parts.pad.matrix4x4.slice(0, 3).map((r) => r[3]), [0, -0.125, 0]);
    const lines = (await readFile(marker, 'utf8')).trim().split('\n').filter(Boolean);
    assert.equal(lines.length, 2, `期望调用 BLENDER_BIN 2 次（blender 与 auto），实际 ${lines.length}`);
    assert.ok(lines.every((l) => l.includes('--factory-startup') && l.includes('-P')));
    // 3. BLENDER_BIN 优先级高于 BEIMING_BLENDER（即便 BEIMING_BLENDER 无效仍走 BLENDER_BIN）
    process.env.BEIMING_BLENDER = join(dir, 'invalid-beiming-blender');
    const prio = await bakeAssembly({ recipe, meshes, engine: 'blender', pythonBin: pyAbs });
    assert.deepEqual(prio.parts.pad.matrix4x4.slice(0, 3).map((r) => r[3]), [0, -0.125, 0]);
    // 4. 无效 BLENDER_BIN 时 engine='auto' 回退 Python，engine='blender' 明确报错
    delete process.env.BEIMING_BLENDER;
    process.env.BLENDER_BIN = join(dir, 'missing-custom-blender');
    const fallback = await bakeAssembly({ recipe, meshes, engine: 'auto', pythonBin: pyAbs });
    assert.equal(fallback.parts.pad.touched, true);
    assert.deepEqual(fallback.parts.pad.matrix4x4.slice(0, 3).map((r) => r[3]), [0, -0.125, 0]);
    await assert.rejects(() => bakeAssembly({ recipe, meshes, engine: 'blender', pythonBin: pyAbs }), /Blender not found/);
  } finally {
    Object.defineProperty(process, 'platform', prevPlatform);
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevBeiming === undefined) delete process.env.BEIMING_BLENDER;
    else process.env.BEIMING_BLENDER = prevBeiming;
    if (prevLegacy === undefined) delete process.env.BLENDER_BIN;
    else process.env.BLENDER_BIN = prevLegacy;
  }
});

test('实跑：bakeAssembly 在屏蔽默认路径后仅通过 BLENDER_BIN 调用真实 Blender', { skip: !BLENDER && '本机没有 Blender', timeout: 60000 }, async () => {
  const meshes = { floor: block(-1, -0.5, -1, 1, 0, 1), pad: block(-0.25, 0.125, -0.25, 0.25, 0.25, 0.25) };
  const recipe = { root: 'floor', steps: [{ op: 'slide', target: 'pad', onto: 'floor', dir: [0, -1, 0] }] };

  const prevPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  const prevPath = process.env.PATH;
  const prevPathWin = process.env.Path;
  const prevBeiming = process.env.BEIMING_BLENDER;
  const prevLegacy = process.env.BLENDER_BIN;
  if (process.platform === 'darwin') Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
  process.env.PATH = '';
  delete process.env.Path;
  delete process.env.BEIMING_BLENDER;
  process.env.BLENDER_BIN = BLENDER;
  try {
    const baked = await bakeAssembly({ recipe, meshes, engine: 'blender' });
    assert.equal(baked.parts.pad.touched, true);
    assert.equal(baked.parts.pad.parent, 'floor');
    assert.deepEqual(baked.parts.pad.matrix4x4.slice(0, 3).map((r) => r[3]), [0, -0.125, 0]);
  } finally {
    Object.defineProperty(process, 'platform', prevPlatform);
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevPathWin === undefined) delete process.env.Path;
    else process.env.Path = prevPathWin;
    if (prevBeiming === undefined) delete process.env.BEIMING_BLENDER;
    else process.env.BEIMING_BLENDER = prevBeiming;
    if (prevLegacy === undefined) delete process.env.BLENDER_BIN;
    else process.env.BLENDER_BIN = prevLegacy;
  }
});
