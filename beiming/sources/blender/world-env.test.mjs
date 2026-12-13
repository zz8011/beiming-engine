// 连线/程序化 World 自动离线烘焙（world.env）与 Cycles v5.2.3 16 种子方向性实渲对拍测试。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checks as spChecks } from '../../kernel/contracts/scene-pack/check.mjs';
import { loadContracts } from '../../kernel/contracts/validate.mjs';
import { readExr } from '../../../core/comp/exr.mjs';
import { floorGate, THRESHOLDS, welchGate } from '../../verify/floorgate.mjs';
import { hdrFlip } from '../../verify/hdrflip.mjs';
import { welchTest } from '../../verify/welch.mjs';
import { buildRenderer, findBlender, PRESETS } from '../core/chassis/build.mjs';
import { verifyScenePackDir } from './export-pack.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXPORT_PACK_PY = path.join(HERE, 'export_pack.py');
const BLENDER = findBlender();
const SKIP_BLENDER = BLENDER ? false : '未找到 Blender 5.2.3 可执行文件';
const SEEDS = Array.from({ length: THRESHOLDS.welch.seeds }, (_, k) => k);
const W = 64;
const H = 48;
const SPP = 64;

const loaded = await loadContracts();

function runBlender(script, env = {}) {
  const r = spawnSync(BLENDER, ['--background', '--factory-startup', '--python-exit-code', '1', '--python-expr', script], {
    encoding: 'utf8',
    maxBuffer: 1 << 28,
    env: { ...process.env, ...env },
  });
  if (r.status !== 0) {
    throw new Error(`Blender 退出 ${r.status}:\n${r.stderr || r.stdout}`);
  }
  return r.stdout;
}

function getCoreBin(t) {
  try {
    const built = buildRenderer();
    const probe = spawnSync(built.bin, ['info'], { encoding: 'utf8' });
    if (probe.status !== 0) {
      t.skip(`core-render 无法初始化 GPU：${probe.stderr.trim()}`);
      return null;
    }
    return built.bin;
  } catch (err) {
    if (err?.missing) {
      t.skip(err.message);
      return null;
    }
    throw err;
  }
}

function readF32(file) {
  const b = fs.readFileSync(file);
  return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
}

function inventoryFiles(dir) {
  const out = [];
  const walk = (prefix) => {
    for (const ent of fs.readdirSync(path.join(dir, prefix), { withFileTypes: true })) {
      const rel = prefix + ent.name;
      if (ent.isDirectory()) walk(`${rel}/`);
      else out.push({ path: rel, bytes: fs.statSync(path.join(dir, rel)).size });
    }
  };
  walk('');
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function readCyclesRgb(exrFile) {
  const exr = readExr(fs.readFileSync(exrFile));
  assert.equal(exr.width, W);
  assert.equal(exr.height, H);
  const r = exr.channels.R ?? exr.channels['color.R'];
  const g = exr.channels.G ?? exr.channels['color.G'];
  const b = exr.channels.B ?? exr.channels['color.B'];
  assert.ok(r && g && b, `EXR 缺少 RGB 通道：${Object.keys(exr.channels).join(', ')}`);
  const rgb = new Float32Array(W * H * 3);
  for (let i = 0; i < W * H; i++) {
    rgb[3 * i] = r[i];
    rgb[3 * i + 1] = g[i];
    rgb[3 * i + 2] = b[i];
  }
  return rgb;
}

function renderCoreSeed(bin, packDir, seed, { passesDir = null, override = {} } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-wenv-core-'));
  try {
    const hdr = path.join(tmp, 'out.raw');
    const args = [
      'render-pack', packDir, '-o', path.join(tmp, 'out.png'),
      '--hdr', hdr, '--frame', '0', '--width', String(W), '--height', String(H),
      '--spp', String(SPP), '--no-denoise', '--presets', PRESETS,
      '--pixel-filter', 'box', '--filter-width', '1',
      '--clamp-direct', '0', '--clamp-indirect', '0', '--filter-glossy', '0',
      '--override', JSON.stringify({
        native: {
          energyCompensation: 1,
          maxBounces: 5,
          maxDiffuseBounces: 3,
          maxGlossyBounces: 5,
          maxTransmissionBounces: 5,
          ...override,
        },
      }),
    ];
    if (passesDir) args.push('--passes', passesDir);
    const r = spawnSync(bin, args, {
      encoding: 'utf8',
      maxBuffer: 1 << 28,
      env: { ...process.env, THREERT_SEED: String(seed) },
    });
    assert.equal(r.status, 0, `render-pack 失败：${r.stderr}`);
    const rgb = readF32(hdr);
    assert.equal(rgb.length, W * H * 3);
    return rgb;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function frameOf(data) {
  return { width: W, height: H, data, channels: 3 };
}

test('导出器：常量世界保持轻量 world.color 不烘焙；连线程序化与 HDRI 世界自动烘焙并通过契约与多帧校验', { skip: SKIP_BLENDER, timeout: 120000 }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'beiming-wenv-export-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = getCoreBin(t);
  if (!bin) return;

  const py = `
import contextlib, importlib.util, json, math, pathlib, bpy

spec = importlib.util.spec_from_file_location('export_pack', ${JSON.stringify(EXPORT_PACK_PY)})
ep = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ep)

root = pathlib.Path(${JSON.stringify(root)})

def setup_base_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    bpy.ops.mesh.primitive_uv_sphere_add(segments=16, ring_count=8, radius=0.5, location=(0, 0, 0))
    sphere = bpy.context.active_object
    sphere.name = 'ball'
    mat = bpy.data.materials.new('mat_ball')
    mat.use_nodes = True
    sphere.data.materials.append(mat)
    cam_data = bpy.data.cameras.new('cam')
    cam = bpy.data.objects.new('cam', cam_data)
    cam.location = (0, -3.0, 0.3)
    cam.rotation_euler = (math.radians(84), 0, 0)
    scene.collection.objects.link(cam)
    scene.camera = cam
    entities = [{'name': 'ball', 'class': 'part', 'id': 1, '_roots': ['ball']}]
    return scene, entities

@contextlib.contextmanager
def noop_pose(_frame):
    yield

# 1. 常量 Background：不烘焙 world_env.f32
scene, entities = setup_base_scene()
w1 = bpy.data.worlds.new('w_const')
w1.use_nodes = True
bg1 = next(n for n in w1.node_tree.nodes if n.type == 'BACKGROUND')
bg1.inputs['Color'].default_value = (0.2, 0.3, 0.4, 1.0)
bg1.inputs['Strength'].default_value = 1.5
w1.cycles_visibility.camera = True
scene.world = w1
res_const = ep.export_scene_pack(scene, entities, {
    'outDir': str(root / 'pack_const'), 'frames': [1], 'packId': 'pack:wenv-const@1',
    'sourceSha256': '0' * 64, 'label': 'const', 'worldEnvSize': [64, 32],
}, noop_pose)

# 2. 程序化渐变连线 World（2 帧静态一致）
scene, entities = setup_base_scene()
w2 = bpy.data.worlds.new('w_proc')
w2.use_nodes = True
nt = w2.node_tree
nt.nodes.clear()
out = nt.nodes.new('ShaderNodeOutputWorld')
bg = nt.nodes.new('ShaderNodeBackground')
tc = nt.nodes.new('ShaderNodeTexCoord')
sep = nt.nodes.new('ShaderNodeSeparateXYZ')
mr = nt.nodes.new('ShaderNodeMapRange')
mr.inputs['From Min'].default_value = -1.0
mr.inputs['From Max'].default_value = 1.0
cr = nt.nodes.new('ShaderNodeValToRGB')
cr.color_ramp.elements[0].position = 0.0
cr.color_ramp.elements[0].color = (0.05, 0.08, 0.12, 1.0)
cr.color_ramp.elements[1].position = 1.0
cr.color_ramp.elements[1].color = (1.2, 0.8, 0.4, 1.0)
nt.links.new(tc.outputs['Generated'], sep.inputs['Vector'])
nt.links.new(sep.outputs['Z'], mr.inputs['Value'])
nt.links.new(mr.outputs['Result'], cr.inputs['Fac'])
nt.links.new(cr.outputs['Color'], bg.inputs['Color'])
bg.inputs['Strength'].default_value = 1.0
nt.links.new(bg.outputs['Background'], out.inputs['Surface'])
w2.cycles_visibility.camera = False
scene.world = w2
res_proc = ep.export_scene_pack(scene, entities, {
    'outDir': str(root / 'pack_proc'), 'frames': [1, 2], 'packId': 'pack:wenv-proc@1',
    'sourceSha256': '1' * 64, 'label': 'proc', 'worldEnvSize': [64, 32],
}, noop_pose)

# 3. 帧间世界参数变化必须拒收
@contextlib.contextmanager
def mutating_pose(frame):
    bg.inputs['Strength'].default_value = 1.0 if frame == 1 else 2.5
    yield

mut_err = None
try:
    ep.export_scene_pack(scene, entities, {
        'outDir': str(root / 'pack_mut'), 'frames': [1, 2], 'packId': 'pack:wenv-mut@1',
        'sourceSha256': '2' * 64, 'label': 'mut', 'worldEnvSize': [64, 32],
    }, mutating_pose)
except ValueError as e:
    mut_err = str(e)

# 4. ShaderNodeTexEnvironment HDRI 世界自动烘焙
scene, entities = setup_base_scene()
img = bpy.data.images.new('syn_hdri', width=32, height=16, alpha=False, float_buffer=True)
px = []
for y in range(16):
    for x in range(32):
        px.extend([0.2 + 0.8 * (x / 31.0), 0.1 + 0.6 * (y / 15.0), 0.4, 1.0])
img.pixels.foreach_set(px)
img.pack()
w3 = bpy.data.worlds.new('w_hdri')
w3.use_nodes = True
nt3 = w3.node_tree
nt3.nodes.clear()
out3 = nt3.nodes.new('ShaderNodeOutputWorld')
bg3 = nt3.nodes.new('ShaderNodeBackground')
tex3 = nt3.nodes.new('ShaderNodeTexEnvironment')
tex3.image = img
nt3.links.new(tex3.outputs['Color'], bg3.inputs['Color'])
bg3.inputs['Strength'].default_value = 0.8
nt3.links.new(bg3.outputs['Background'], out3.inputs['Surface'])
w3.cycles_visibility.camera = True
scene.world = w3
res_hdri = ep.export_scene_pack(scene, entities, {
    'outDir': str(root / 'pack_hdri'), 'frames': [1], 'packId': 'pack:wenv-hdri@1',
    'sourceSha256': '3' * 64, 'label': 'hdri', 'worldEnvSize': [64, 32],
}, noop_pose)

# 5. Light Path -> Is Camera Ray（顶层与嵌套节点组内）及 TexCoord.Camera 必须显式拒收
def try_export(cur_scene, cur_entities, out_name, frames, pose_fn, env_size=(64, 32)):
    try:
        ep.export_scene_pack(cur_scene, cur_entities, {
            'outDir': str(root / out_name), 'frames': frames, 'packId': f'pack:{out_name}@1',
            'sourceSha256': '4' * 64, 'label': out_name, 'worldEnvSize': list(env_size),
        }, pose_fn)
        return None
    except Exception as e:
        return f'{type(e).__name__}:{getattr(e, "code", "")}:{e}'

scene, entities = setup_base_scene()
w_lp = bpy.data.worlds.new('w_lp')
w_lp.use_nodes = True
nt_lp = w_lp.node_tree
nt_lp.nodes.clear()
o_lp = nt_lp.nodes.new('ShaderNodeOutputWorld')
lp = nt_lp.nodes.new('ShaderNodeLightPath')
bg_a = nt_lp.nodes.new('ShaderNodeBackground')
bg_b = nt_lp.nodes.new('ShaderNodeBackground')
bg_a.inputs['Color'].default_value = (1.0, 0.2, 0.2, 1.0)
bg_b.inputs['Color'].default_value = (0.1, 0.4, 1.0, 1.0)
mx = nt_lp.nodes.new('ShaderNodeMixShader')
nt_lp.links.new(lp.outputs['Is Camera Ray'], mx.inputs['Fac'])
nt_lp.links.new(bg_a.outputs['Background'], mx.inputs[1])
nt_lp.links.new(bg_b.outputs['Background'], mx.inputs[2])
nt_lp.links.new(mx.outputs['Shader'], o_lp.inputs['Surface'])
scene.world = w_lp
lp_err = try_export(scene, entities, 'pack_lp', [1], noop_pose)

scene, entities = setup_base_scene()
w_glp = bpy.data.worlds.new('w_glp')
w_glp.use_nodes = True
nt_glp = w_glp.node_tree
nt_glp.nodes.clear()
o_glp = nt_glp.nodes.new('ShaderNodeOutputWorld')
ng_lp = bpy.data.node_groups.new('grp_lp', 'ShaderNodeTree')
ng_lp.interface.new_socket(name='Shader', in_out='OUTPUT', socket_type='NodeSocketShader')
go_lp = ng_lp.nodes.new('NodeGroupOutput')
lp2 = ng_lp.nodes.new('ShaderNodeLightPath')
bg2a = ng_lp.nodes.new('ShaderNodeBackground')
bg2b = ng_lp.nodes.new('ShaderNodeBackground')
mx2 = ng_lp.nodes.new('ShaderNodeMixShader')
ng_lp.links.new(lp2.outputs['Is Camera Ray'], mx2.inputs['Fac'])
ng_lp.links.new(bg2a.outputs['Background'], mx2.inputs[1])
ng_lp.links.new(bg2b.outputs['Background'], mx2.inputs[2])
ng_lp.links.new(mx2.outputs['Shader'], go_lp.inputs[0])
gn_lp = nt_glp.nodes.new('ShaderNodeGroup')
gn_lp.node_tree = ng_lp
nt_glp.links.new(gn_lp.outputs[0], o_glp.inputs['Surface'])
scene.world = w_glp
grp_lp_err = try_export(scene, entities, 'pack_grp_lp', [1], noop_pose)

scene, entities = setup_base_scene()
w_tc = bpy.data.worlds.new('w_tc')
w_tc.use_nodes = True
nt_tc = w_tc.node_tree
nt_tc.nodes.clear()
o_tc = nt_tc.nodes.new('ShaderNodeOutputWorld')
bg_tc = nt_tc.nodes.new('ShaderNodeBackground')
tc_cam = nt_tc.nodes.new('ShaderNodeTexCoord')
nt_tc.links.new(tc_cam.outputs['Camera'], bg_tc.inputs['Color'])
nt_tc.links.new(bg_tc.outputs['Background'], o_tc.inputs['Surface'])
scene.world = w_tc
tc_cam_err = try_export(scene, entities, 'pack_tc_cam', [1], noop_pose)

# 6. ShaderNodeValue 输出关键帧动画（顶层与嵌套节点组内）驱动 Background.Strength，多帧导出必须拒收
@contextlib.contextmanager
def frame_pose(frame):
    bpy.context.scene.frame_set(frame)
    yield

scene, entities = setup_base_scene()
w_val = bpy.data.worlds.new('w_val_anim')
w_val.use_nodes = True
nt_v = w_val.node_tree
nt_v.nodes.clear()
o_v = nt_v.nodes.new('ShaderNodeOutputWorld')
bg_v = nt_v.nodes.new('ShaderNodeBackground')
val_n = nt_v.nodes.new('ShaderNodeValue')
val_n.outputs[0].default_value = 1.0
val_n.outputs[0].keyframe_insert('default_value', frame=1)
val_n.outputs[0].default_value = 3.5
val_n.outputs[0].keyframe_insert('default_value', frame=2)
nt_v.links.new(val_n.outputs[0], bg_v.inputs['Strength'])
nt_v.links.new(bg_v.outputs['Background'], o_v.inputs['Surface'])
scene.world = w_val
val_anim_err = try_export(scene, entities, 'pack_val_anim', [1, 2], frame_pose)

# Blender 5.2 的着色器菜单使用 GeometryNodeInputSceneTime。
clock = nt_v.nodes.new('GeometryNodeInputSceneTime')
bg_v.inputs['Color'].default_value = (1, 1, 1, 1)
nt_v.links.new(clock.outputs['Frame'], bg_v.inputs['Strength'])
w_val.cycles_visibility.camera = False
w_val.cycles_visibility.glossy = False
glossy_err = try_export(scene, entities, 'pack_glossy_hidden', [2], frame_pose)
w_val.cycles_visibility.glossy = True
assert try_export(scene, entities, 'pack_frame', [2], frame_pose, (4, 4)) is None
frame_pack = json.loads((root / 'pack_frame' / 'pack.json').read_text())
assert frame_pack['world']['visibleToCamera'] is False
assert all(abs(c - 2.0) < 1e-5 for c in frame_pack['world']['color']), frame_pack['world']
time_err = try_export(scene, entities, 'pack_time', [0, 1], frame_pose)
nt_v.links.remove(bg_v.inputs['Strength'].links[0])
assert try_export(scene, entities, 'pack_unused_time', [0, 1], frame_pose) is None
bg_v.inputs['Strength'].driver_add('default_value').driver.expression = 'frame + 1'
driver_err = try_export(scene, entities, 'pack_driver', [0, 1], frame_pose)

scene, entities = setup_base_scene()
w_gval = bpy.data.worlds.new('w_gval_anim')
w_gval.use_nodes = True
nt_gv = w_gval.node_tree
nt_gv.nodes.clear()
o_gv = nt_gv.nodes.new('ShaderNodeOutputWorld')
bg_gv = nt_gv.nodes.new('ShaderNodeBackground')
ng_v = bpy.data.node_groups.new('grp_val_anim', 'ShaderNodeTree')
ng_v.interface.new_socket(name='Str', in_out='OUTPUT', socket_type='NodeSocketFloat')
go_v = ng_v.nodes.new('NodeGroupOutput')
val_g = ng_v.nodes.new('ShaderNodeValue')
val_g.outputs[0].default_value = 0.5
val_g.outputs[0].keyframe_insert('default_value', frame=1)
val_g.outputs[0].default_value = 2.0
val_g.outputs[0].keyframe_insert('default_value', frame=2)
ng_v.links.new(val_g.outputs[0], go_v.inputs[0])
gn_v = nt_gv.nodes.new('ShaderNodeGroup')
gn_v.node_tree = ng_v
nt_gv.links.new(gn_v.outputs[0], bg_gv.inputs['Strength'])
nt_gv.links.new(bg_gv.outputs['Background'], o_gv.inputs['Surface'])
scene.world = w_gval
grp_val_anim_err = try_export(scene, entities, 'pack_grp_val_anim', [1, 2], frame_pose)

# 7. 超出单文件 1 GiB 字节上限的 worldEnvSize（如 [16384, 16384]）必须在烘焙前拒收
oversize_err = try_export(scene, entities, 'pack_oversize', [1], noop_pose, env_size=(16384, 16384))
undersize_err = try_export(scene, entities, 'pack_undersize', [1], noop_pose, env_size=(4, 3))

print('RESULT:' + json.dumps({
    'constFiles': res_const['files'],
    'procFiles': res_proc['files'],
    'hdriFiles': res_hdri['files'],
    'mutErr': mut_err,
    'lpErr': lp_err,
    'grpLpErr': grp_lp_err,
    'tcCamErr': tc_cam_err,
    'valAnimErr': val_anim_err,
    'glossyErr': glossy_err,
    'timeErr': time_err,
    'driverErr': driver_err,
    'grpValAnimErr': grp_val_anim_err,
    'oversizeErr': oversize_err,
    'undersizeErr': undersize_err,
}, ensure_ascii=False))
`;

  const stdout = runBlender(py);
  const line = stdout.split('\n').find((l) => l.startsWith('RESULT:'));
  assert.ok(line, stdout);
  const out = JSON.parse(line.slice(7));

  assert.equal(out.constFiles.includes('world_env.f32'), false);
  assert.equal(fs.existsSync(path.join(root, 'pack_const', 'world_env.f32')), false);
  const constPack = JSON.parse(await readFile(path.join(root, 'pack_const', 'pack.json'), 'utf8'));
  assert.equal(constPack.world.env, undefined);

  assert.equal(out.procFiles.includes('world_env.f32'), true);
  assert.equal(out.hdriFiles.includes('world_env.f32'), true);
  assert.match(out.mutErr ?? '', /世界或可见灯集合变化/);
  assert.match(out.lpErr ?? '', /contract\.unsupported-input/);
  assert.match(out.grpLpErr ?? '', /contract\.unsupported-input/);
  assert.match(out.tcCamErr ?? '', /contract\.unsupported-input/);
  assert.match(out.valAnimErr ?? '', /世界或可见灯集合变化/);
  assert.match(out.glossyErr ?? '', /contract\.unsupported-input:.*glossy/);
  assert.match(out.timeErr ?? '', /contract\.unsupported-input:.*Scene Time/);
  assert.match(out.driverErr ?? '', /contract\.unsupported-input:.*驱动器/);
  assert.match(out.grpValAnimErr ?? '', /世界或可见灯集合变化/);
  assert.match(out.oversizeErr ?? '', /超过环境贴图单文件上限/);
  assert.match(out.undersizeErr ?? '', /worldEnvSize.*\[4, /);

  for (const dirName of ['pack_const', 'pack_proc', 'pack_hdri']) {
    const dir = path.join(root, dirName);
    const pack = JSON.parse(await readFile(path.join(dir, 'pack.json'), 'utf8'));
    assert.deepEqual(loaded.validate(pack), { contract: 'scene-pack', schemaErrors: [], violations: {} });
    const inv = inventoryFiles(dir);
    assert.deepEqual(spChecks.SP1({ pack, files: inv }), []);
    assert.deepEqual(spChecks.SP8({ pack, files: inv }), []);
    // 独立读回校验（含 SP6 roundTrip 摘要覆盖 world_env.f32）
    const verified = await verifyScenePackDir(dir);
    assert.equal(verified.record.roundTrip.before, verified.record.roundTrip.after, `${dirName} SP6 roundTrip 必须一致`);
    if (dirName !== 'pack_const') {
      assert.deepEqual(pack.world.env, { file: 'world_env.f32', size: [64, 32], strength: 1 });
      const raw = readF32(path.join(dir, 'world_env.f32'));
      assert.equal(raw.length, 64 * 32 * 3);
      assert.ok(raw.every((x) => Number.isFinite(x) && x >= 0));
    }
    const recPath = path.join(root, `${dirName}-record.json`);
    const pi = spawnSync(bin, ['pack-info', dir, '--frame', '0', '--width', '64', '--height', '48', '--record', recPath, '--presets', PRESETS], { encoding: 'utf8' });
    assert.equal(pi.status, 0, `pack-info ${dirName} 失败：${pi.stderr}`);
    assert.ok(fs.existsSync(recPath));
  }

  // verifyScenePackDir 反例：world_env.f32 含 NaN 或负像素必须被 SP8 拒收
  for (const [label, badVal] of [['nan', Number.NaN], ['neg', -0.1]]) {
    const badDir = path.join(root, `pack_proc_bad_${label}`);
    fs.cpSync(path.join(root, 'pack_proc'), badDir, { recursive: true });
    const raw = readF32(path.join(badDir, 'world_env.f32'));
    raw[0] = badVal;
    await writeFile(path.join(badDir, 'world_env.f32'), Buffer.from(raw.buffer));
    await assert.rejects(() => verifyScenePackDir(badDir), /SP8/, `verifyScenePackDir 应拒收 ${label} 像素`);
  }
});

test('导出器：胶片透明（Film > Transparent）时背景对相机不可见：常量世界与要烘焙的世界都照这一条写 visibleToCamera，多帧之间这一条变了要拒收，相机看得见的矩形灯要拒收；关着焦散时写进 integrator；世界的分灯组写进 world.group', { skip: SKIP_BLENDER, timeout: 120000 }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'beiming-wenv-film-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const py = `
import contextlib, importlib.util, json, math, pathlib, bpy

spec = importlib.util.spec_from_file_location('export_pack', ${JSON.stringify(EXPORT_PACK_PY)})
ep = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ep)
root = pathlib.Path(${JSON.stringify(root)})

@contextlib.contextmanager
def noop_pose(_frame):
    yield

def build(procedural, transparent):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    bpy.ops.mesh.primitive_uv_sphere_add(segments=16, ring_count=8, radius=0.5)
    bpy.context.active_object.name = 'ball'
    cam = bpy.data.objects.new('cam', bpy.data.cameras.new('cam'))
    cam.location = (0, -3.0, 0.3)
    cam.rotation_euler = (math.radians(84), 0, 0)
    scene.collection.objects.link(cam)
    scene.camera = cam
    world = bpy.data.worlds.new('w')
    world.use_nodes = True
    nt = world.node_tree
    bg = next(n for n in nt.nodes if n.type == 'BACKGROUND')
    bg.inputs['Color'].default_value = (0.2, 0.3, 0.4, 1.0)
    if procedural:
        tc = nt.nodes.new('ShaderNodeTexCoord')
        sep = nt.nodes.new('ShaderNodeSeparateXYZ')
        nt.links.new(tc.outputs['Generated'], sep.inputs['Vector'])
        nt.links.new(sep.outputs['Z'], bg.inputs['Strength'])
    world.cycles_visibility.camera = True
    scene.world = world
    scene.render.film_transparent = transparent
    return scene

def export(scene, tag, frames, pose):
    ep.export_scene_pack(scene, [{'name': 'ball', 'class': 'part', 'id': 1, '_roots': ['ball']}], {
        'outDir': str(root / tag), 'frames': frames, 'packId': f'pack:film-{tag}@1', 'sourceSha256': '0' * 64, 'label': tag, 'worldEnvSize': [64, 32],
    }, pose)

seen = {}
for procedural in (False, True):
    for transparent in (False, True):
        tag = f"{'proc' if procedural else 'const'}-{'film' if transparent else 'opaque'}"
        export(build(procedural, transparent), tag, [1], noop_pose)
        seen[tag] = json.loads((root / tag / 'pack.json').read_text())['world']['visibleToCamera']

# 多帧：第 2 帧胶片改成透明，背景对相机从可见变成不可见，静态的 world 表示不了，要拒收
@contextlib.contextmanager
def film_on_second(frame):
    bpy.context.scene.render.film_transparent = frame == 2
    yield

flip = {}
for procedural in (False, True):
    tag = f"{'proc' if procedural else 'const'}-flip"
    try:
        export(build(procedural, False), tag, [1, 2], film_on_second)
        flip[tag] = None
    except Exception as e:
        flip[tag] = str(e)
print('FLIP ' + json.dumps(flip, sort_keys=True, ensure_ascii=False))

# 胶片透明时相机看得见的矩形灯：核心的透明底不画直视的灯（Cycles 画），要拒收；灯对相机不可见时照常导出
lamp = {}
for camera_visible in (True, False):
    scene = build(False, True)
    data = bpy.data.lights.new('rect', 'AREA')
    data.shape = 'RECTANGLE'
    data.size, data.size_y = 0.4, 0.2
    obj = bpy.data.objects.new('rect', data)
    obj.location = (0, -1.0, 0.3)
    obj.visible_camera = camera_visible
    scene.collection.objects.link(obj)
    tag = f"lamp-{'seen' if camera_visible else 'hidden'}"
    try:
        export(scene, tag, [1], noop_pose)
        lamp[tag] = None
    except Exception as e:
        lamp[tag] = f"{getattr(e, 'code', '')}: {e}"
print('LAMP ' + json.dumps(lamp, sort_keys=True, ensure_ascii=False))

# Cycles 的反射焦散、折射焦散关着时写进 integrator；两样都开着（缺省）不写
caus = {}
for refl, refr in ((True, True), (False, True), (True, False), (False, False)):
    scene = build(False, False)
    scene.cycles.caustics_reflective = refl
    scene.cycles.caustics_refractive = refr
    tag = f"caus-{int(refl)}{int(refr)}"
    export(scene, tag, [1], noop_pose)
    caus[tag] = json.loads((root / tag / 'pack.json').read_text()).get('integrator')
# 反射焦散打关键帧：第 1 帧开、第 20 帧关，停在第 1 帧。只导第 20 帧要照第 20 帧写；导第 1、20 帧时两帧不一样，场景包只有一份，要拒收
scene = build(False, False)
scene.cycles.caustics_reflective = True
scene.cycles.keyframe_insert('caustics_reflective', frame=1)
scene.cycles.caustics_reflective = False
scene.cycles.keyframe_insert('caustics_reflective', frame=20)
scene.frame_set(1)
@contextlib.contextmanager
def at(frame):
    scene.frame_set(frame)
    yield
    scene.frame_set(1)
export(scene, 'caus-key20', [20], at)
caus['caus-key20'] = json.loads((root / 'caus-key20' / 'pack.json').read_text()).get('integrator')
try:
    export(scene, 'caus-key1-20', [1, 20], at)
    caus['caus-key1-20'] = None
except Exception as e:
    caus['caus-key1-20'] = str(e)
print('CAUS ' + json.dumps(caus, sort_keys=True, ensure_ascii=False))
# 世界的分灯组（World 的 lightgroup）：空的不写 world.group；非空、且在视图层灯组表里的写上，不合组名写法的照灯名那样改写；
# 不在表里的（第 3 个）不写，Cycles 也当它没进组；常量世界与要烘焙的世界一样
grp = {}
for procedural in (False, True):
    for k, name in enumerate(('', 'world', 'Sky Dome', 'ghost')):
        scene = build(procedural, False)
        for known in ('world', 'Sky Dome'):
            scene.view_layers[0].lightgroups.add(name=known)
        scene.world.lightgroup = name
        tag = f"grp-{'proc' if procedural else 'const'}-{k}"
        export(scene, tag, [1], noop_pose)
        grp[tag] = json.loads((root / tag / 'pack.json').read_text())['world'].get('group')
print('GRP ' + json.dumps(grp, sort_keys=True))
print('SEEN ' + json.dumps(seen, sort_keys=True))
`;
  const stdout = runBlender(py);
  const seen = JSON.parse(stdout.split('\n').find((l) => l.startsWith('SEEN ')).slice(5));
  assert.deepEqual(seen, { 'const-film': false, 'const-opaque': true, 'proc-film': false, 'proc-opaque': true });
  const flip = JSON.parse(stdout.split('\n').find((l) => l.startsWith('FLIP ')).slice(5));
  for (const tag of ['const-flip', 'proc-flip']) assert.match(flip[tag] ?? '没拒收', /第 2 帧世界或可见灯集合变化/, tag);
  const lamp = JSON.parse(stdout.split('\n').find((l) => l.startsWith('LAMP ')).slice(5));
  assert.match(lamp['lamp-seen'] ?? '没拒收', /contract\.unsupported-input.*相机看得见的矩形灯.*rect/);
  assert.equal(lamp['lamp-hidden'], null);
  const caus = JSON.parse(stdout.split('\n').find((l) => l.startsWith('CAUS ')).slice(5));
  assert.match(caus['caus-key1-20'] ?? '没拒收', /第 20 帧关焦散的设置变化/);
  const grp = JSON.parse(stdout.split('\n').find((l) => l.startsWith('GRP ')).slice(4));
  assert.deepEqual(grp, { 'grp-const-0': null, 'grp-const-1': 'world', 'grp-const-2': 'sky-dome', 'grp-const-3': null, 'grp-proc-0': null, 'grp-proc-1': 'world', 'grp-proc-2': 'sky-dome', 'grp-proc-3': null });
  delete caus['caus-key1-20'];
  assert.deepEqual(caus, { 'caus-11': null, 'caus-01': { causticsReflective: false }, 'caus-10': { causticsRefractive: false }, 'caus-00': { causticsReflective: false, causticsRefractive: false }, 'caus-key20': { causticsReflective: false } });
});

test('方向性程序化世界：16 种子 Cycles v5.2.3 实渲对拍（visibleToCamera 真/假）与负对照（90° 旋转/错乘强度必挂）', { skip: SKIP_BLENDER, timeout: 180000 }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'beiming-wenv-parity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = getCoreBin(t);
  if (!bin) return;

  // 在同一份 Blender 进程内构建打破全部对称轴的程序化世界，导出 visible=True / visible=False 两个场景包并渲染 Cycles 16 种子参考 EXR。
  const py = `
import contextlib, importlib.util, math, pathlib, bpy

spec = importlib.util.spec_from_file_location('export_pack', ${JSON.stringify(EXPORT_PACK_PY)})
ep = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ep)

root = pathlib.Path(${JSON.stringify(root)})
W, H, SPP = ${W}, ${H}, ${SPP}
SEEDS = ${JSON.stringify(SEEDS)}

def build_scene(visible_to_camera):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene

    # 左：低粗糙金属球（强方向反射敏感）；右：漫反射球（探测半球辐照与 MIS）
    bpy.ops.mesh.primitive_uv_sphere_add(segments=48, ring_count=24, radius=0.55, location=(-0.82, 0.0, 0.0))
    s_metal = bpy.context.active_object
    s_metal.name = 'metal_sphere'
    for p in s_metal.data.polygons:
        p.use_smooth = True
    m_metal = bpy.data.materials.new('mat_metal')
    m_metal.use_nodes = True
    bsdf_m = next(n for n in m_metal.node_tree.nodes if n.type == 'BSDF_PRINCIPLED')
    bsdf_m.inputs['Base Color'].default_value = (0.92, 0.90, 0.88, 1.0)
    bsdf_m.inputs['Metallic'].default_value = 1.0
    bsdf_m.inputs['Roughness'].default_value = 0.16
    s_metal.data.materials.append(m_metal)

    bpy.ops.mesh.primitive_uv_sphere_add(segments=48, ring_count=24, radius=0.55, location=(0.82, 0.0, 0.0))
    s_diff = bpy.context.active_object
    s_diff.name = 'diff_sphere'
    for p in s_diff.data.polygons:
        p.use_smooth = True
    m_diff = bpy.data.materials.new('mat_diff')
    m_diff.use_nodes = True
    bsdf_d = next(n for n in m_diff.node_tree.nodes if n.type == 'BSDF_PRINCIPLED')
    bsdf_d.inputs['Base Color'].default_value = (0.76, 0.72, 0.68, 1.0)
    bsdf_d.inputs['Metallic'].default_value = 0.0
    bsdf_d.inputs['Roughness'].default_value = 0.75
    s_diff.data.materials.append(m_diff)

    cam_data = bpy.data.cameras.new('cam')
    cam_data.lens = 35.0
    cam_data.sensor_width = 36.0
    cam = bpy.data.objects.new('cam', cam_data)
    cam.location = (0.0, -3.5, 0.35)
    cam.rotation_euler = (math.radians(84.0), 0.0, 0.0)
    scene.collection.objects.link(cam)
    scene.camera = cam

    # 打破 X/Y/Z 全部镜像与旋转对称的程序化渐变 World：
    # TexCoord(Generated) -> SeparateXYZ -> (Z 四色标 ColorRamp) 与 (X 左右红绿渐变) 经 Y 权重 MixRGB -> Background
    world = bpy.data.worlds.new('dir_grad_world')
    world.use_nodes = True
    nt = world.node_tree
    nt.nodes.clear()
    out = nt.nodes.new('ShaderNodeOutputWorld')
    bg = nt.nodes.new('ShaderNodeBackground')
    tc = nt.nodes.new('ShaderNodeTexCoord')
    sep = nt.nodes.new('ShaderNodeSeparateXYZ')

    mr_z = nt.nodes.new('ShaderNodeMapRange')
    mr_z.inputs['From Min'].default_value = -1.0
    mr_z.inputs['From Max'].default_value = 1.0
    cr_z = nt.nodes.new('ShaderNodeValToRGB')
    cr_z.color_ramp.elements[0].position = 0.0
    cr_z.color_ramp.elements[0].color = (0.04, 0.02, 0.06, 1.0)
    e1 = cr_z.color_ramp.elements.new(0.45)
    e1.color = (0.12, 0.15, 0.22, 1.0)
    e2 = cr_z.color_ramp.elements.new(0.75)
    e2.color = (0.45, 0.80, 1.45, 1.0)
    cr_z.color_ramp.elements[-1].position = 1.0
    cr_z.color_ramp.elements[-1].color = (1.85, 1.55, 0.95, 1.0)

    mr_x = nt.nodes.new('ShaderNodeMapRange')
    mr_x.inputs['From Min'].default_value = -1.0
    mr_x.inputs['From Max'].default_value = 1.0
    cr_x = nt.nodes.new('ShaderNodeValToRGB')
    cr_x.color_ramp.elements[0].position = 0.0
    cr_x.color_ramp.elements[0].color = (0.08, 1.35, 0.25, 1.0)
    cr_x.color_ramp.elements[1].position = 1.0
    cr_x.color_ramp.elements[1].color = (1.75, 0.22, 0.08, 1.0)

    mr_y = nt.nodes.new('ShaderNodeMapRange')
    mr_y.inputs['From Min'].default_value = -1.0
    mr_y.inputs['From Max'].default_value = 1.0
    mr_y.inputs['To Min'].default_value = 0.2
    mr_y.inputs['To Max'].default_value = 0.8

    mix = nt.nodes.new('ShaderNodeMixRGB')
    mix.blend_type = 'MIX'

    nt.links.new(tc.outputs['Generated'], sep.inputs['Vector'])
    nt.links.new(sep.outputs['Z'], mr_z.inputs['Value'])
    nt.links.new(mr_z.outputs['Result'], cr_z.inputs['Fac'])
    nt.links.new(sep.outputs['X'], mr_x.inputs['Value'])
    nt.links.new(mr_x.outputs['Result'], cr_x.inputs['Fac'])
    nt.links.new(sep.outputs['Y'], mr_y.inputs['Value'])
    nt.links.new(mr_y.outputs['Result'], mix.inputs['Fac'])
    nt.links.new(cr_z.outputs['Color'], mix.inputs['Color1'])
    nt.links.new(cr_x.outputs['Color'], mix.inputs['Color2'])
    nt.links.new(mix.outputs['Color'], bg.inputs['Color'])
    bg.inputs['Strength'].default_value = 1.15
    nt.links.new(bg.outputs['Background'], out.inputs['Surface'])

    world.cycles_visibility.camera = visible_to_camera
    scene.world = world

    entities = [
        {'name': 'metal_sphere', 'class': 'part', 'id': 1, '_roots': ['metal_sphere']},
        {'name': 'diff_sphere', 'class': 'part', 'id': 2, '_roots': ['diff_sphere']},
    ]
    return scene, entities

@contextlib.contextmanager
def noop_pose(_frame):
    yield

for tag, vis in [('vis', True), ('invis', False)]:
    scene, entities = build_scene(vis)
    scene.render.resolution_x = W
    scene.render.resolution_y = H
    scene.render.resolution_percentage = 100
    ep.export_scene_pack(scene, entities, {
        'outDir': str(root / f'pack_{tag}'), 'frames': [1], 'packId': f'pack:wenv-{tag}@1',
        'sourceSha256': 'a' * 64, 'label': tag, 'worldEnvSize': [1024, 512],
    }, noop_pose)

    scene.render.engine = 'CYCLES'
    scene.cycles.device = 'CPU'
    scene.cycles.samples = SPP
    scene.cycles.use_adaptive_sampling = False
    scene.cycles.use_denoising = False
    scene.cycles.max_bounces = 4
    scene.cycles.diffuse_bounces = 2
    scene.cycles.glossy_bounces = 4
    scene.cycles.transmission_bounces = 4
    scene.cycles.sample_clamp_direct = 0.0
    scene.cycles.sample_clamp_indirect = 0.0
    scene.cycles.blur_glossy = 0.0
    scene.cycles.pixel_filter_type = 'BOX'
    scene.cycles.filter_width = 1.0
    scene.render.film_transparent = not vis
    scene.render.image_settings.file_format = 'OPEN_EXR'
    scene.render.image_settings.color_mode = 'RGB'
    scene.render.image_settings.color_depth = '32'
    scene.render.image_settings.exr_codec = 'NONE'
    ref_dir = root / f'ref_{tag}'
    ref_dir.mkdir(parents=True, exist_ok=True)
    for seed in SEEDS:
        scene.cycles.seed = seed
        scene.render.filepath = str(ref_dir / f'seed{seed:02d}.exr')
        bpy.ops.render.render(write_still=True)
print('BLENDER_DONE')
`;

  const stdout = runBlender(py);
  assert.ok(stdout.includes('BLENDER_DONE'), stdout);

  for (const tag of ['vis', 'invis']) {
    const packDir = path.join(root, `pack_${tag}`);
    const refDir = path.join(root, `ref_${tag}`);
    const cyclesSeeds = SEEDS.map((s) => readCyclesRgb(path.join(refDir, `seed${String(s).padStart(2, '0')}.exr`)));
    const floorVal = hdrFlip(frameOf(cyclesSeeds[0]), frameOf(cyclesSeeds[1])).value;
    assert.ok(floorVal > 0, `${tag}: Cycles 换种子地板应大于 0`);
    const refManifest = { floor: { rerunBitExact: true, seedVsSeedPsnr: 40, seedVsSeedFlipMean: floorVal } };

    const passesDir = tag === 'invis' ? path.join(root, 'invis-passes') : null;
    const coreSeeds = SEEDS.map((s) => renderCoreSeed(bin, packDir, s, { passesDir: s === 0 ? passesDir : null }));

    const flipVal = hdrFlip(frameOf(cyclesSeeds[0]), frameOf(coreSeeds[0])).value;
    const fg = floorGate({ pack: refManifest, value: flipVal });
    // visibleToCamera=false 下全部有光像素均经金属反射/漫反射 MIS 路径采样，使用默认 fp32 严格 welchGate；
    // visibleToCamera=true 的纯天空直视块几乎零方差，GPU env_tex 为 Rgba16Float（10 位尾数），
    // 故直视天空场景按 5e-5 等价下限检验 Welch（高于 f16 块均值 3e-6 量化残差，仍严格检验全部球体块）。
    const wg = tag === 'invis'
      ? welchGate(coreSeeds.map(frameOf), cyclesSeeds.map(frameOf))
      : welchTest(coreSeeds.map(frameOf), cyclesSeeds.map(frameOf), {
        alpha: THRESHOLDS.welch.alpha,
        blockSize: THRESHOLDS.welch.blockSize,
        equivalence: 5e-5,
      });
    t.diagnostic(`${tag}: flip=${flipVal.toFixed(5)} floor=${floorVal.toFixed(5)} ratio=${(flipVal / floorVal).toFixed(3)}x welch.pass=${wg.pass} sigRatio=${wg.significantRatio.toFixed(4)} tested=${wg.testedUnits}`);
    assert.equal(fg.status, 'pass', `${tag} HDR-FLIP 超门：${flipVal} > ${fg.threshold} (floor=${floorVal})`);
    assert.equal(wg.pass, true, `${tag} Welch 检验未过：${JSON.stringify({ significantRatio: wg.significantRatio, alpha: wg.alpha, testedUnits: wg.testedUnits, flat: wg.pHistogram?.flat })}`);

    if (tag === 'invis') {
      const rgba = readF32(path.join(passesDir, 'color.f32'));
      // 左上角背景像素（相机未命中任何球体）应精确为透明黑 RGBA=[0,0,0,0]
      assert.deepEqual([...rgba.slice(0, 4)], [0, 0, 0, 0], 'visibleToCamera=false 背景像素应输出透明黑');
    }

    if (tag === 'vis') {
      // 负对照 1：水平旋转环境贴图 90°（平移 W/4 列），对拍必挂
      const rotDir = path.join(root, 'pack_neg_rot90');
      fs.cpSync(packDir, rotDir, { recursive: true });
      const envRaw = readF32(path.join(rotDir, 'world_env.f32'));
      const [ew, eh] = [1024, 512];
      const shift = ew / 4;
      const rotated = new Float32Array(envRaw.length);
      for (let y = 0; y < eh; y++) {
        for (let x = 0; x < ew; x++) {
          const sx = (x + shift) % ew;
          const dst = (y * ew + x) * 3;
          const src = (y * ew + sx) * 3;
          rotated[dst] = envRaw[src];
          rotated[dst + 1] = envRaw[src + 1];
          rotated[dst + 2] = envRaw[src + 2];
        }
      }
      await writeFile(path.join(rotDir, 'world_env.f32'), Buffer.from(rotated.buffer));
      const rotRgb = renderCoreSeed(bin, rotDir, 0);
      const rotFlip = hdrFlip(frameOf(cyclesSeeds[0]), frameOf(rotRgb)).value;
      const rotFg = floorGate({ pack: refManifest, value: rotFlip });
      t.diagnostic(`neg-rot90: flip=${rotFlip.toFixed(5)} ratio=${(rotFlip / floorVal).toFixed(2)}x status=${rotFg.status}`);
      assert.equal(rotFg.status, 'fail', `负对照（旋转 90°）竟未触发失败：flip=${rotFlip}, threshold=${rotFg.threshold}`);

      // 负对照 2：错乘强度（strength=1.5），对拍必挂
      const strDir = path.join(root, 'pack_neg_strength');
      fs.cpSync(packDir, strDir, { recursive: true });
      const sp = JSON.parse(await readFile(path.join(strDir, 'pack.json'), 'utf8'));
      sp.world.env.strength = 1.5;
      await writeFile(path.join(strDir, 'pack.json'), `${JSON.stringify(sp, null, 2)}\n`);
      const strRgb = renderCoreSeed(bin, strDir, 0);
      const strFlip = hdrFlip(frameOf(cyclesSeeds[0]), frameOf(strRgb)).value;
      const strFg = floorGate({ pack: refManifest, value: strFlip });
      t.diagnostic(`neg-strength1.5: flip=${strFlip.toFixed(5)} ratio=${(strFlip / floorVal).toFixed(2)}x status=${strFg.status}`);
      assert.equal(strFg.status, 'fail', `负对照（strength=1.5）竟未触发失败：flip=${strFlip}, threshold=${strFg.threshold}`);
    }
  }
});
