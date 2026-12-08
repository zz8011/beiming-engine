// 场景包导出、场景探针与零件清单审计的回归测试。
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { verifyScenePackDir } from './export-pack.mjs';
import { findBlender, startSource } from './host.mjs';
import { auditKit, formatAudit } from './kit.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const KIT = fileURLToPath(new URL('./kit.mjs', import.meta.url));
const BLENDER = process.env.BLENDER_BIN || findBlender();
const SKIP_BLENDER = !BLENDER && '本机没有 Blender';

function runBlenderPython(code) {
  const res = spawnSync(
    BLENDER,
    ['-b', '--factory-startup', '--python-exit-code', '1', '--python-expr', code],
    { encoding: 'utf8', windowsHide: true },
  );
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`Blender exited with ${res.status}:\n${res.stdout}\n${res.stderr}`);
  }
  return res.stdout;
}

const VALID_SCENE_ENTRY = `
import bpy


def build(ctx):
    scene = bpy.context.scene
    bpy.ops.object.camera_add(location=(0, -6, 2))
    scene.camera = bpy.context.object
    bpy.ops.mesh.primitive_cube_add(location=(0, 0, 1))
    cube = bpy.context.object
    bpy.ops.object.light_add(type='AREA', location=(2, -2, 4))
    area = bpy.context.object
    area.name = 'key'
    area.data.shape = 'RECTANGLE'
    area.data.size = 1.5
    area.data.size_y = 2.0
    area.data.energy = 30.0
    area.data.color = (1.0, 0.9, 0.8)
    bpy.ops.object.light_add(type='POINT', location=(-2, -2, 3))
    point = bpy.context.object
    point.name = 'fill'
    point.data.energy = 12.0
    world = scene.world
    if world is None:
        world = bpy.data.worlds.new('world')
        scene.world = world
    world.use_nodes = True
    bg = next(n for n in world.node_tree.nodes if n.type == 'BACKGROUND')
    bg.inputs['Color'].default_value = (0.2, 0.3, 0.4, 1.0)
    bg.inputs['Strength'].default_value = 0.5
    return {'entities': [{'name': 'cube', 'class': 'part', 'objects': [cube]}]}
`;

test('场景包导出：发布到已存在空目录前先移除空目录，异常时恢复空目录，竞态写入不误删', { skip: SKIP_BLENDER, timeout: 60000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'beiming-pack-empty-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const code = `
import contextlib, errno, json, os, sys
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, ${JSON.stringify(HERE)})
import bpy, export_pack

scene = bpy.context.scene
for o in list(scene.objects):
    bpy.data.objects.remove(o, do_unlink=True)
bpy.ops.object.camera_add(location=(0, -6, 2))
scene.camera = bpy.context.object
bpy.ops.mesh.primitive_cube_add(location=(0, 0, 1))
cube = bpy.context.object
entities = [{'name': 'cube', 'id': 1, 'class': 'part', '_roots': [cube.name]}]

@contextlib.contextmanager
def pose(_f):
    yield

root = Path(${JSON.stringify(root)})
out_ok = root / 'existing-empty'
out_ok.mkdir()
real_replace = os.replace
seen_existing = []

def windows_like_replace(src, dst):
    dst_path = Path(dst)
    seen_existing.append(dst_path.exists())
    if dst_path.exists():
        raise PermissionError(errno.EACCES, 'cannot replace existing directory', str(dst_path))
    return real_replace(src, dst)

job = {'outDir': str(out_ok), 'frames': [0], 'packId': 'pack:empty-dir@1', 'label': 'empty-dir', 'sourceSha256': '0' * 64}
with patch.object(export_pack.os, 'replace', side_effect=windows_like_replace):
    res = export_pack.export_scene_pack(scene, entities, job, pose)

# 替换失败时应保留原先的空目录且清理暂存目录
out_fail = root / 'restore-empty'
out_fail.mkdir()
job_fail = {**job, 'outDir': str(out_fail)}
fail_err = None
with patch.object(export_pack.os, 'replace', side_effect=OSError(errno.EIO, 'simulated replace failure')):
    try:
        export_pack.export_scene_pack(scene, entities, job_fail, pose)
    except OSError as err:
        fail_err = str(err)
restored_ok = out_fail.is_dir() and not any(out_fail.iterdir())
leftover_tmp = [p.name for p in root.iterdir() if p.name.startswith('.scene-pack-')]

# 导出途中目标目录被写入文件时必须拒绝并保留该文件
out_race = root / 'race-dir'
out_race.mkdir()
marker = out_race / 'keep.txt'
@contextlib.contextmanager
def racing_pose(_f):
    marker.write_text('keep', encoding='utf-8')
    yield
job_race = {**job, 'outDir': str(out_race)}
race_err = None
try:
    export_pack.export_scene_pack(scene, entities, job_race, racing_pose)
except ValueError as err:
    race_err = str(err)

print('RESULT:' + json.dumps({
    'digest': res['digest'],
    'seenExisting': seen_existing,
    'failErr': fail_err,
    'restoredOk': restored_ok,
    'leftoverTmp': leftover_tmp,
    'raceErr': race_err,
    'markerIntact': marker.exists() and marker.read_text(encoding='utf-8') == 'keep',
}))
`;
  const stdout = runBlenderPython(code);
  const line = stdout.split('\n').find((l) => l.startsWith('RESULT:'));
  assert.ok(line, stdout);
  const data = JSON.parse(line.slice(7));
  assert.deepEqual(data.seenExisting, [false]);
  assert.match(data.digest, /^sha256:[0-9a-f]{64}$/);
  assert.match(data.failErr ?? '', /simulated replace failure/);
  assert.equal(data.restoredOk, true);
  assert.deepEqual(data.leftoverTmp, []);
  assert.match(data.raceErr ?? '', /导出目录必须为空/);
  assert.equal(data.markerIntact, true);
  await verifyScenePackDir(join(root, 'existing-empty'));
});

test('场景包导出：Windows 原生向已存在空目录导出成功并通过校验', {
  skip: process.platform !== 'win32' ? '仅在 Windows 验证原生空目录覆盖行为' : SKIP_BLENDER,
  timeout: 60000,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'beiming-pack-win-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'valid.py'), VALID_SCENE_ENTRY);
  const emptyDir = await mkdtemp(join(root, 'premade-'));
  const src = await startSource({ blenderBin: BLENDER, device: 'cpu', limitMs: 60000 });
  try {
    const shot = { id: 'winempty', in: 0, out: 1, source: 'blender', host: 'cycles', mode: 'build-script', entry: 'valid.py', colorRef: 'scene', seed: 1 };
    const session = await src.open({ film: 'winempty', output: { size: [160, 90], fps: '24/1' }, shot }, { lock: null, tier: 'final', filmDir: root, workspace: root });
    const res = await session.exportScenePack({ outDir: emptyDir, frames: [0] });
    await verifyScenePackDir(res.outDir, { blenderStats: res.stats });
    await session.close();
  } finally {
    await src.stop();
  }
});

test('场景包导出：拒绝镜像灯、零尺寸面灯和负值/非有限灯光与世界参数', { skip: SKIP_BLENDER, timeout: 60000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'beiming-pack-invalid-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const code = `
import contextlib, json, math, sys
from pathlib import Path
from types import SimpleNamespace
sys.path.insert(0, ${JSON.stringify(HERE)})
import bpy, export_pack

def fresh_scene():
    scene = bpy.context.scene
    for o in list(scene.objects):
        bpy.data.objects.remove(o, do_unlink=True)
    bpy.ops.object.camera_add(location=(0, -6, 2))
    scene.camera = bpy.context.object
    bpy.ops.mesh.primitive_cube_add(location=(0, 0, 1))
    cube = bpy.context.object
    bpy.ops.object.light_add(type='AREA', location=(2, -2, 4))
    lamp = bpy.context.object
    lamp.name = 'key'
    lamp.data.shape = 'RECTANGLE'
    lamp.data.size = 1.0
    lamp.data.size_y = 2.0
    lamp.data.energy = 10.0
    world = scene.world
    if world is None:
        world = bpy.data.worlds.new('world')
        scene.world = world
    world.use_nodes = True
    bg = next(n for n in world.node_tree.nodes if n.type == 'BACKGROUND')
    bg.inputs['Color'].default_value = (0.5, 0.5, 0.5, 1.0)
    bg.inputs['Strength'].default_value = 1.0
    entities = [{'name': 'cube', 'id': 1, 'class': 'part', '_roots': [cube.name]}]
    return scene, lamp, world, bg, entities

@contextlib.contextmanager
def pose(_f):
    yield

root = Path(${JSON.stringify(root)})
results = {}

def try_export(tag, mutate):
    scene, lamp, world, bg, entities = fresh_scene()
    mutate(scene, lamp, world, bg)
    job = {'outDir': str(root / tag), 'frames': [0], 'packId': 'pack:bad@1', 'label': tag, 'sourceSha256': '0' * 64}
    try:
        export_pack.export_scene_pack(scene, entities, job, pose)
        results[tag] = None
    except ValueError as err:
        results[tag] = str(err)

try_export('mirror_area', lambda s, l, w, bg: setattr(l, 'scale', (1.0, 1.0, -1.0)))
try_export('zero_square', lambda s, l, w, bg: (setattr(l.data, 'shape', 'SQUARE'), setattr(l.data, 'size', 0.0)))
try_export('zero_rect_y', lambda s, l, w, bg: (setattr(l.data, 'shape', 'RECTANGLE'), setattr(l.data, 'size', 1.0), setattr(l.data, 'size_y', 0.0)))
try_export('neg_world_strength', lambda s, l, w, bg: setattr(bg.inputs['Strength'], 'default_value', -1.0))
try_export('neg_world_strength_black', lambda s, l, w, bg: (setattr(bg.inputs['Color'], 'default_value', (0.0, 0.0, 0.0, 1.0)), setattr(bg.inputs['Strength'], 'default_value', -1.0)))

# 直接校验 light_entry 与 world_entry 对负值和非有限颜色/强度的拒绝
def try_fn(tag, fn):
    try:
        fn()
        results[tag] = None
    except ValueError as err:
        results[tag] = str(err)

def fake_light(color=(1.0, 1.0, 1.0), energy=10.0, size=1.0, size_y=1.0, shape='RECTANGLE'):
    obj = SimpleNamespace(name='lamp', light_linking=SimpleNamespace(blocker_collection=None, receiver_collection=None))
    # 导出器另外要读的灯参数都取 Blender 的默认值（离了默认值它会报「核心暂不支持」）
    cycles = SimpleNamespace(max_bounces=1024, use_multiple_importance_sampling=True, is_caustics_light=False, is_portal=False)
    data = SimpleNamespace(type='AREA', shape=shape, size=size, size_y=size_y, energy=energy, color=color, cycles=cycles, use_shadow=True, exposure=0.0, normalize=True,
                           use_temperature=False, spread=math.pi, use_nodes=False, node_tree=None)
    ev = SimpleNamespace(data=data, visible_camera=True, visible_diffuse=True, visible_glossy=True, visible_transmission=True, visible_volume_scatter=True)
    return obj, ev

try_fn('light_neg_color', lambda: export_pack.light_entry(*fake_light(color=(-0.1, 1.0, 1.0)), {}))
try_fn('light_nan_color', lambda: export_pack.light_entry(*fake_light(color=(float('nan'), 1.0, 1.0)), {}))
try_fn('light_inf_size', lambda: export_pack.light_entry(*fake_light(size=float('inf')), {}))
try_fn('light_nan_watts', lambda: export_pack.light_entry(*fake_light(energy=float('nan')), {}))

def fake_plain_world(color):
    return SimpleNamespace(world=SimpleNamespace(use_nodes=False, node_tree=None, color=color, cycles_visibility=SimpleNamespace(camera=True)))

try_fn('world_plain_neg_color', lambda: export_pack.world_entry(fake_plain_world((-0.1, 0.2, 0.3))))
try_fn('world_plain_nan_color', lambda: export_pack.world_entry(fake_plain_world((float('nan'), 0.2, 0.3))))

# 节点世界负颜色与非有限强度
def fake_node_world(color, strength):
    out_node = SimpleNamespace(type='OUTPUT_WORLD', is_active_output=True, target='ALL', inputs={})
    bg_node = SimpleNamespace(type='BACKGROUND', mute=False, name='Background', inputs={})
    s_str = SimpleNamespace(is_linked=False, default_value=strength, node=bg_node, name='Strength')
    s_col = SimpleNamespace(is_linked=False, default_value=color, node=bg_node, name='Color')
    bg_node.inputs = {'Strength': s_str, 'Color': s_col}
    link = SimpleNamespace(is_muted=False, is_valid=True, from_node=bg_node, from_socket=SimpleNamespace(identifier='Background'))
    out_node.inputs = {
        'Surface': SimpleNamespace(is_linked=True, links=[link], name='Surface'),
        'Volume': SimpleNamespace(is_linked=False, name='Volume'),
    }
    tree = SimpleNamespace(name='World', nodes=[out_node, bg_node])
    return SimpleNamespace(world=SimpleNamespace(use_nodes=True, node_tree=tree, cycles_visibility=SimpleNamespace(camera=False)))

try_fn('world_node_neg_color', lambda: export_pack.world_entry(fake_node_world((-0.2, 0.5, 0.5, 1.0), 1.0)))
try_fn('world_node_neg_color_zero_str', lambda: export_pack.world_entry(fake_node_world((-0.2, 0.5, 0.5, 1.0), 0.0)))
try_fn('world_node_inf_strength', lambda: export_pack.world_entry(fake_node_world((0.5, 0.5, 0.5, 1.0), float('inf'))))

print('INVALID:' + json.dumps(results, ensure_ascii=False))
`;
  const stdout = runBlenderPython(code);
  const line = stdout.split('\n').find((l) => l.startsWith('INVALID:'));
  assert.ok(line, stdout);
  const results = JSON.parse(line.slice(8));
  const accepted = Object.entries(results).filter(([, msg]) => typeof msg !== 'string' || !msg.length).map(([tag]) => tag);
  assert.deepEqual(accepted, [], `以下非法参数应当被拒绝，但静默通过了：${accepted.join(', ')}`);
});

const VALID_PACK_FILES = ['frames/camera.f32', 'frames/instances.f32', 'frames/lights.f32', 'geometry.glb', 'instances.u32', 'pack.json'];
// 以下两个摘要均来自旧版导出器对 VALID_SCENE_ENTRY 的基准输出（完整 5.2.3 摘要与归一化 Blender 版本号后的六文件摘要）。
const BASELINE_DIGEST_523 = 'sha256:b01495eac44ed66d531e54ea6caa956dc6ce524998c3451f70f94c29ce456a88';
const BASELINE_DIGEST_NORMALIZED = 'sha256:52924b81342a6b4df8fa4eb938b455ad664022f183b2fe4cc95335cc73cc0633';

async function normalizedPackDigest(dir) {
  const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
  const lines = [];
  for (const name of VALID_PACK_FILES) {
    let bytes = await readFile(join(dir, name));
    if (name === 'pack.json') {
      bytes = Buffer.from(bytes.toString('utf8').replace(/"blender": "[^"]+"/, '"blender": "0.0.0"'), 'utf8');
    }
    lines.push(`${sha(bytes)}  ${name}\n`);
  }
  return `sha256:${sha(lines.join(''))}`;
}

test('场景包导出：合法场景两遍导出逐字节一致，且与旧版基线摘要完全相同', { skip: SKIP_BLENDER, timeout: 60000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'beiming-pack-valid-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'valid.py'), VALID_SCENE_ENTRY);
  const src = await startSource({ blenderBin: BLENDER, device: 'cpu', limitMs: 60000 });
  try {
    const shot = { id: 'valid', in: 0, out: 1, source: 'blender', host: 'cycles', mode: 'build-script', entry: 'valid.py', colorRef: 'scene', seed: 1 };
    const session = await src.open({ film: 'valid', output: { size: [160, 90], fps: '24/1' }, shot }, { lock: null, tier: 'final', filmDir: root, workspace: root });
    const opts = { frames: [0], packId: 'pack:valid@1', label: 'valid' };
    const a = await session.exportScenePack({ ...opts, outDir: join(root, 'pass1') });
    const b = await session.exportScenePack({ ...opts, outDir: join(root, 'pass2') });
    assert.equal(a.digest, b.digest);
    const verified = await verifyScenePackDir(a.outDir, { blenderStats: a.stats, secondPassDir: b.outDir });
    assert.equal(verified.digest, a.digest);
    assert.equal(await normalizedPackDigest(a.outDir), BASELINE_DIGEST_NORMALIZED);
    if (verified.pack.source.blender === '5.2.3') {
      assert.equal(a.digest, BASELINE_DIGEST_523);
    }
    t.diagnostic(`valid scene digest: ${a.digest}`);
    await session.close();
  } finally {
    await src.stop();
  }
});

const MIRRORED_POINT_SCENE_ENTRY = `
import bpy


def build(ctx):
    scene = bpy.context.scene
    bpy.ops.object.camera_add(location=(0, -6, 2))
    scene.camera = bpy.context.object
    bpy.ops.mesh.primitive_cube_add(location=(0, 0, 1))
    cube = bpy.context.object
    rig = bpy.data.objects.new('mirrored_rig', None)
    scene.collection.objects.link(rig)
    rig.location = (1.0, -2.0, 3.0)
    rig.scale = (1.0, 1.0, -1.0)
    bpy.ops.object.light_add(type='POINT', location=(0.5, 0.0, 1.0))
    point = bpy.context.object
    point.name = 'point_under_mirror'
    point.parent = rig
    point.data.energy = 15.0
    return {'entities': [{'name': 'cube', 'class': 'part', 'objects': [cube]}]}
`;

test('场景包导出：点光挂在单轴镜像父对象下应正常导出并通过读回核对', { skip: SKIP_BLENDER, timeout: 60000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'beiming-pack-mirror-point-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'mirrored-point.py'), MIRRORED_POINT_SCENE_ENTRY);
  const src = await startSource({ blenderBin: BLENDER, device: 'cpu', limitMs: 60000 });
  try {
    const shot = { id: 'mirrored-point', in: 0, out: 1, source: 'blender', host: 'cycles', mode: 'build-script', entry: 'mirrored-point.py', colorRef: 'scene', seed: 1 };
    const session = await src.open({ film: 'mirrored-point', output: { size: [160, 90], fps: '24/1' }, shot }, { lock: null, tier: 'final', filmDir: root, workspace: root });
    const res = await session.exportScenePack({ frames: [0], packId: 'pack:mirrored-point@1', label: 'mirrored-point', outDir: join(root, 'pack') });
    const verified = await verifyScenePackDir(res.outDir, { blenderStats: res.stats });
    assert.equal(verified.digest, res.digest);
    assert.deepEqual(verified.pack.lights.map((l) => [l.name, l.type]), [['point_under_mirror', 'point']]);
    await session.close();
  } finally {
    await src.stop();
  }
});

const PROBE_SCENE_ENTRY = `
import math
import bpy


def build(ctx):
    scene = bpy.context.scene
    bpy.ops.object.camera_add(location=(0, -10, 1), rotation=(math.pi / 2, 0, 0))
    scene.camera = bpy.context.object
    entities = []

    def reg(name, obj):
        entities.append({'name': name, 'class': 'part', 'objects': [obj]})
        return obj

    # 视口隐藏但可渲染的方块：落在地面下，也在相机视野中
    bpy.ops.mesh.primitive_cube_add(size=1.0, location=ctx.to_blender((-2.0, -0.25, 0.0)))
    hidden_cube = bpy.context.object
    hidden_cube.name = 'hidden_cube'
    hidden_cube.hide_viewport = True
    hidden_cube.hide_render = False
    reg('hidden_cube', hidden_cube)

    # 视口隐藏且贴地的方块，用于校验 footslide / deform / near-clip
    bpy.ops.mesh.primitive_cube_add(size=1.0, location=ctx.to_blender((0.0, 0.5, 9.2)))
    hidden_near = bpy.context.object
    hidden_near.name = 'hidden_near'
    hidden_near.hide_viewport = True
    hidden_near.hide_render = False
    reg('hidden_near', hidden_near)

    # 无倒角曲线（无三角面，仅顶点）落在地面下
    bpy.ops.curve.primitive_bezier_curve_add(location=ctx.to_blender((2.0, -0.4, 0.0)))
    wire_curve = bpy.context.object
    wire_curve.name = 'wire_curve'
    reg('wire_curve', wire_curve)

    # 带倒角曲线（会同时产生评估网格实例），落在地面下且完整位于视野中央
    bpy.ops.curve.primitive_bezier_curve_add(location=ctx.to_blender((0.0, -0.5, 0.0)))
    bevel_curve = bpy.context.object
    bevel_curve.name = 'bevel_curve'
    bevel_curve.data.bevel_depth = 0.2
    reg('bevel_curve', bevel_curve)

    # 视口隐藏但可渲染的文字物体
    bpy.ops.object.text_add(location=ctx.to_blender((-4.0, -0.3, 0.0)))
    hidden_font = bpy.context.object
    hidden_font.name = 'hidden_font'
    hidden_font.data.extrude = 0.05
    hidden_font.hide_viewport = True
    hidden_font.hide_render = False
    reg('hidden_font', hidden_font)

    return {'entities': entities}
`;

test('场景探针：检出视口隐藏可渲染物体与非 MESH 可转换实体，且不重复计数三角面', { skip: SKIP_BLENDER, timeout: 60000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'beiming-probes-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'probes.py'), PROBE_SCENE_ENTRY);
  const src = await startSource({ blenderBin: BLENDER, device: 'cpu', limitMs: 60000 });
  try {
    const shot = { id: 'probes', in: 0, out: 2, source: 'blender', host: 'cycles', mode: 'build-script', entry: 'probes.py', colorRef: 'scene', seed: 3 };
    const session = await src.open({ film: 'probes', output: { size: [320, 180], fps: '24/1' }, shot }, { lock: null, tier: 'final', filmDir: root, workspace: root });

    const targets = ['hidden_cube', 'wire_curve', 'bevel_curve', 'hidden_font'];
    const qGround = await session.query(0, { kind: 'belowGround', of: targets });
    const pGround = await session.probe(0, { kind: 'probe.ground', of: targets });
    assert.deepEqual(
      pGround.items.map((x) => x.a),
      qGround.items.map((x) => x.a),
      'probe.ground 应与 belowGround 检出完全一致的对象集合',
    );
    assert.equal(pGround.items.length, targets.length);
    for (let i = 0; i < targets.length; i++) {
      assert.ok(Math.abs(pGround.items[i].value - qGround.items[i].value) < 1e-6);
    }

    // probe.section 应能切到视口隐藏方块和文字（各自独立查询避免 50 条截断）
    const pSectionCube = await session.probe(0, { kind: 'probe.section', of: ['hidden_cube'], axis: 'y', offset: -0.3 });
    assert.ok(pSectionCube.items.some((x) => x.a === 'hidden_cube'), 'probe.section 应检出 hidden_cube');
    const pSectionFont = await session.probe(0, { kind: 'probe.section', of: ['hidden_font'], axis: 'y', offset: -0.3 });
    assert.ok(pSectionFont.items.some((x) => x.a === 'hidden_font'), 'probe.section 应检出 hidden_font');

    // probe.near-clip 应检出视口隐藏但可渲染的近处方块
    const pNear = await session.probe(0, { kind: 'probe.near-clip', of: ['hidden_near'], distance: 1.5 });
    assert.deepEqual(pNear.items.map((x) => x.a), ['hidden_near']);

    // probe.deform 应对视口隐藏方块和带倒角曲线返回有限形变量（不是 unavailable）
    const pDeform = await session.probe(1, { kind: 'probe.deform', of: ['hidden_cube', 'bevel_curve'], rest: 0 });
    assert.deepEqual(pDeform.items.map((x) => [x.a, x.value]), [['bevel_curve', 0], ['hidden_cube', 0]]);

    // probe.tri-budget 应计入视口隐藏方块（12 个三角面）且不重复计数带倒角曲线
    const pBudgetHidden = await session.probe(0, { kind: 'probe.tri-budget', of: ['hidden_cube'] });
    assert.equal(pBudgetHidden.triangles, 12);
    const pBudgetCurve = await session.probe(0, { kind: 'probe.tri-budget', of: ['bevel_curve'] });
    assert.equal(pBudgetCurve.triangles, 288);
    await session.close();
  } finally {
    await src.stop();
  }
});

test('零件清单审计：微米级以下穿深不留空坐标，formatAudit 与 CLI 不抛错且取最深处', async (t) => {
  const spec = {
    format: 'kit-spec/0.2',
    materials: { m: { base: [0.5, 0.5, 0.5], metallic: 0, roughness: 0.5 } },
    parts: {
      a: [{ shape: 'box', at: [0, 0, 0], size: [0.1, 0.1, 0.1], material: 'm' }],
      b: [{ shape: 'box', at: [0.1 - 3e-7, 0, 0], size: [0.1, 0.1, 0.1], material: 'm' }],
    },
  };
  const r = auditKit(spec, { tolM: 1e-7 });
  assert.equal(r.ok, false);
  assert.equal(r.problems.length, 1);
  const p = r.problems[0];
  assert.equal(p.kind, 'sunk');
  assert.equal(p.count, 1);
  assert.ok(Array.isArray(p.at) && p.at.length === 3 && p.at.every(Number.isFinite), `at 应是三维坐标，实际 ${JSON.stringify(p.at)}`);
  const text = formatAudit('micro', r);
  assert.match(text, /穿模：a\[1\] 和 b\[1\] 互相穿进去 1 处/);

  // 同一对零件有两处均舍入为 0 的微米级穿模时，at 取未舍入穿深更大的那一处
  const multi = {
    format: 'kit-spec/0.2',
    materials: { m: { base: [0.5, 0.5, 0.5], metallic: 0, roughness: 0.5 } },
    parts: {
      a: [{ shape: 'box', at: [0, 0, 0], size: [0.1, 0.1, 0.1], repeat: { count: 2, step: [1, 0, 0] }, material: 'm' }],
      b: [{ shape: 'box', at: [0.1 - 2e-7, 0, 0], size: [0.1, 0.1, 0.1], repeat: { count: 2, step: [1 - 2e-7, 0, 0] }, material: 'm' }],
    },
  };
  const rMulti = auditKit(multi, { tolM: 1e-7 });
  const pMulti = rMulti.problems.find((x) => x.kind === 'sunk');
  assert.ok(pMulti);
  assert.equal(pMulti.count, 2);
  assert.ok(Array.isArray(pMulti.at) && Math.abs(pMulti.at[0] - 1.05) < 1e-3, `应取更深的第二处坐标，实际 ${JSON.stringify(pMulti.at)}`);

  // CLI 在 --tol 1e-7 下正常退出 4 且输出穿模行
  const dir = await mkdtemp(join(tmpdir(), 'beiming-kit-micro-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'micro.json');
  await writeFile(file, JSON.stringify(spec));
  const cli = spawnSync(process.execPath, [KIT, file, '--tol', '1e-7'], { encoding: 'utf8', windowsHide: true });
  assert.equal(cli.status, 4, cli.stdout + cli.stderr);
  assert.match(cli.stdout, /穿模：a\[1\] 和 b\[1\]/);
});
