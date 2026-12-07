// 导出器的快门子帧状态（场景包契约 3.8 `frames.shutter`）：job.shutterStates 为真、场景开着运动模糊时，另写快门里那几个时刻的实例与相机。
// 小场景：一个盒子和相机都在第 1、3 帧之间线性运动（相机还线性变焦），所以任一时刻的矩阵是相邻整帧行的线性插值、1 / tan(fovY/2) 也随
// 时间线性变（焦距线性、传感器高度不变）；第 1 帧之前、第 3 帧之后停在两端（关键帧外插是常数）。查：子帧行等于那一时刻的状态；没开
// shutterStates 或关着运动模糊时导出与原来逐字节相同；只导一帧时子帧行与多帧导出的那一帧相同；快门位置与时长给出的子帧时刻；写不出
// 的几种拒收（含导出的帧不连续、窗口一端借的相邻整帧换了相机；不开 shutterStates 时照旧导得出）；视图层关了运动模糊时与关着总开关一样；
// 时间线标记切镜时子帧行用这一帧的相机；核心读得进导出的包，第 0 帧以帧为中心的窗口由子帧行盖住（没有子帧行时被拒）。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { findBlender, PRESETS } from '../core/chassis/build.mjs';
import { findRenderer } from '../core/source.mjs';
import { verifyScenePackDir } from './export-pack.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXPORT_PACK_PY = path.join(HERE, 'export_pack.py');
const BLENDER = findBlender();
const SKIP_BLENDER = BLENDER ? false : '未找到 Blender 5.2.3 可执行文件';
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-shutter-states-'));
process.on('exit', () => fs.rmSync(ROOT, { recursive: true, force: true }));

const PY = `
import contextlib, importlib.util, json, math, pathlib, bpy

spec = importlib.util.spec_from_file_location('export_pack', ${JSON.stringify(EXPORT_PACK_PY)})
ep = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ep)
root = pathlib.Path(${JSON.stringify(ROOT)})

def scene_with(blur=True):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    bpy.ops.mesh.primitive_cube_add(size=0.5)
    box = bpy.context.active_object
    box.name = 'box'
    for f, x in ((1, 0.0), (3, 2.0)):
        box.location = (x, 0.0, 0.0)
        box.keyframe_insert('location', frame=f)
    cam = bpy.data.objects.new('cam', bpy.data.cameras.new('cam'))
    scene.collection.objects.link(cam)
    scene.camera = cam
    cam.rotation_euler = (math.radians(90), 0.0, 0.0)
    for f, y, lens in ((1, -8.0, 35.0), (3, -6.0, 70.0)):
        cam.location = (0.0, y, 0.0)
        cam.keyframe_insert('location', frame=f)
        cam.data.lens = lens
        cam.data.keyframe_insert('lens', frame=f)
    for data in (box, cam, cam.data):
        for layer in data.animation_data.action.layers:
            for strip in layer.strips:
                for bag in strip.channelbags:
                    for fc in bag.fcurves:
                        for kp in fc.keyframe_points:
                            kp.interpolation = 'LINEAR'
    scene.render.use_motion_blur = blur
    scene.render.motion_blur_shutter = 0.5
    return scene, box, cam

@contextlib.contextmanager
def at_frame(frame):
    bpy.context.scene.frame_set(frame)
    yield

def export(name, scene, frames=(1, 2, 3), sub=True):
    try:
        ep.export_scene_pack(scene, [{'name': 'box', 'class': 'part', 'id': 1, '_roots': ['box']}], {
            'outDir': str(root / name), 'frames': list(frames), 'packId': 'pack:shutter-states@1',
            'sourceSha256': '0' * 64, 'label': 'shutter-states', 'shutterStates': sub,
        }, at_frame)
        return None
    except Exception as e:
        return f'{type(e).__name__}:{getattr(e, "code", "")}:{e}'

exports = {}
for name, blur, sub, frames in (('sub', True, True, (1, 2, 3)), ('plain', True, False, (1, 2, 3)), ('one', True, True, (2,)),
                                ('off-sub', False, True, (1, 2, 3)), ('off', False, False, (1, 2, 3))):
    exports[name] = export(name, scene_with(blur)[0], frames, sub)

def layer_off(scene):
    bpy.context.view_layer.use_motion_blur = False
    return scene
for name, sub, frames in (('layer-sub', True, (1, 2, 3)), ('layer', False, (1, 2, 3)), ('layer-gap', True, (1, 3))):
    exports[name] = export(name, layer_off(scene_with()[0]), frames, sub)

def with_cut(scene, cam):
    """第 2 帧起换到另一台不动的相机 cam2（时间线标记切镜）"""
    cam2 = bpy.data.objects.new('cam2', bpy.data.cameras.new('cam2'))
    scene.collection.objects.link(cam2)
    cam2.rotation_euler = (math.radians(90), 0.0, 0.0)
    cam2.location = (1.0, -10.0, 0.5)
    for f, c in ((1, cam), (2, cam2)):
        scene.timeline_markers.new(f'm{f}', frame=f).camera = c
    return scene
scene, box, cam = scene_with()
exports['cut'] = export('cut', with_cut(scene, cam))

offsets = {}
scene, box, cam = scene_with()
for position in ('START', 'CENTER', 'END'):
    for shutter in (0.5, 1.0):
        scene.render.motion_blur_position = position
        scene.render.motion_blur_shutter = shutter
        offsets[f'{position} {shutter}'] = ep._shutter_offsets(scene, {box})

def rolling(scene, box, cam):
    scene.cycles.rolling_shutter_type = 'TOP'
def curve(scene, box, cam):
    scene.render.motion_blur_shutter_curve.curves[0].points[0].location = (0.0, 0.5)
    scene.render.motion_blur_shutter_curve.update()
def box_off(scene, box, cam):
    box.cycles.use_motion_blur = False
def cam_off(scene, box, cam):
    cam.cycles.use_motion_blur = False
def steps(scene, box, cam):
    box.cycles.motion_steps = 2
def longer(scene, box, cam):
    scene.render.motion_blur_shutter = 1.5
def varying(scene, box, cam):
    for f, shutter in ((1, 0.5), (3, 0.25)):
        scene.render.motion_blur_shutter = shutter
        scene.render.keyframe_insert('motion_blur_shutter', frame=f)

rejected = {}
for tweak in (rolling, curve, box_off, cam_off, steps, longer, varying):
    for sub in (True, False):
        scene, box, cam = scene_with()
        tweak(scene, box, cam)
        rejected[f'{tweak.__name__} {sub}'] = export(f'bad-{tweak.__name__}-{sub}', scene, sub=sub)
for sub in (True, False):
    rejected[f'gap {sub}'] = export(f'bad-gap-{sub}', scene_with()[0], (1, 3), sub)
    # 从帧起点打开 360 度：第 1 帧快门关上那一端借第 2 帧那一行，第 2 帧换了相机
    scene, box, cam = scene_with()
    with_cut(scene, cam)
    scene.render.motion_blur_position = 'START'
    scene.render.motion_blur_shutter = 1.0
    rejected[f'cut360 {sub}'] = export(f'bad-cut360-{sub}', scene, sub=sub)

print('RESULT:' + json.dumps({'exports': exports, 'offsets': offsets, 'rejected': rejected}, ensure_ascii=False))
`;

function runBlender(script) {
  const r = spawnSync(BLENDER, ['--background', '--factory-startup', '--python-exit-code', '1', '--python-expr', script], { encoding: 'utf8', maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`Blender 退出 ${r.status}:\n${r.stderr || r.stdout}`);
  const line = r.stdout.split('\n').find((l) => l.startsWith('RESULT:'));
  assert.ok(line, r.stdout);
  return JSON.parse(line.slice(7));
}

const read = (dir, file) => fs.readFileSync(path.join(ROOT, dir, file));
const f32 = (dir, file) => { const b = read(dir, file); return Array.from(new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength))); };
const manifest = (dir) => JSON.parse(read(dir, 'pack.json').toString('utf8'));
const files = (dir) => fs.readdirSync(path.join(ROOT, dir), { recursive: true }).filter((f) => fs.statSync(path.join(ROOT, dir, f)).isFile()).sort();
/** 第 T 帧（源帧号，可带小数）的状态：整帧行 rows[0..2] 是第 1、2、3 帧，之间线性，两端之外停住 */
const stateAt = (rows, T) => {
  const u = Math.min(Math.max(T, 1), 3) - 1, i = Math.min(Math.floor(u), 1), s = u - i;
  return rows[i].map((v, c) => v + s * (rows[i + 1][c] - v));
};
const close = (got, want, what) => got.forEach((v, c) => assert.ok(Math.abs(v - want[c]) <= 2e-6 * Math.max(1, Math.abs(want[c])), `${what} 第 ${c} 个数：${v}，期望 ${want[c]}`));

let out = null;
test('导出器：开了快门子帧状态时另写 frames.shutter，子帧行是那一时刻的实例与这一帧那台相机；没开或关着运动模糊（含视图层关着）时与原来逐字节相同；写不出的几种拒收', { skip: SKIP_BLENDER, timeout: 300_000 }, async () => {
  out = runBlender(PY);
  assert.deepEqual(out.exports, { sub: null, plain: null, one: null, 'off-sub': null, off: null, 'layer-sub': null, layer: null, 'layer-gap': null, cut: null });

  const pack = manifest('sub'), sh = pack.frames.shutter;
  assert.deepEqual(sh, {
    offsets: [-0.25, 0.25],
    instances: { file: 'frames/shutter-instances.f32', shape: [3, 2, 1, 16], fields: ['mat16'] },
    camera: { file: 'frames/shutter-camera.f32', shape: [3, 2, 17], fields: ['mat16', 'fovY'] },
  });
  const whole = { instances: f32('sub', pack.frames.instances.file), camera: f32('sub', pack.frames.camera.file) };
  const camWidth = pack.frames.camera.shape[1];
  const W = { instances: [0, 1, 2].map((k) => whole.instances.slice(16 * k, 16 * k + 16)), camera: [0, 1, 2].map((k) => whole.camera.slice(camWidth * k, camWidth * k + 16)) };
  const invTan = [0, 1, 2].map((k) => [1 / Math.tan(whole.camera[camWidth * k + 16] / 2)]);
  const S = { instances: f32('sub', sh.instances.file), camera: f32('sub', sh.camera.file) };
  assert.notDeepEqual(W.instances[0], W.instances[2], '盒子要在动');
  assert.notDeepEqual(invTan[0], invTan[2], '相机要在变焦');
  for (let k = 0; k < 3; k++) {
    for (const [j, o] of sh.offsets.entries()) {
      const T = k + 1 + o, at = `第 ${k} 帧偏移 ${o}（第 ${T} 帧）`;
      close(S.instances.slice((2 * k + j) * 16, (2 * k + j + 1) * 16), stateAt(W.instances, T), `${at}盒子`);
      const cam = S.camera.slice((2 * k + j) * 17, (2 * k + j + 1) * 17);
      close(cam.slice(0, 16), stateAt(W.camera, T), `${at}相机`);
      close([1 / Math.tan(cam[16] / 2)], stateAt(invTan, T), `${at}相机 1/tan(fovY/2)`);
    }
  }
  // 子帧行不是整帧行（第 1 帧前后两个时刻各在一边）
  assert.notDeepEqual(S.instances.slice(32, 48), W.instances[1]);
  assert.notDeepEqual(S.instances.slice(48, 64), W.instances[1]);

  // 没开 shutterStates：除了清单里的 frames.shutter 与两张子帧表，逐字节相同
  const plain = manifest('plain');
  assert.equal(plain.frames.shutter, undefined);
  assert.deepEqual(files('sub').filter((f) => !f.includes('shutter-')), files('plain'));
  for (const f of files('plain').filter((f) => f !== 'pack.json')) assert.ok(read('sub', f).equals(read('plain', f)), `${f} 不同`);
  delete pack.frames.shutter;
  assert.deepEqual(pack, plain);
  // 关着运动模糊：开不开 shutterStates 逐字节相同
  assert.deepEqual(files('off-sub'), files('off'));
  for (const f of files('off')) assert.ok(read('off-sub', f).equals(read('off', f)), `关着运动模糊时 ${f} 不同`);
  assert.equal(manifest('off').frames.shutter, undefined);
  // 视图层关了运动模糊（场景总开关开着）：Cycles 不渲运动模糊，开不开 shutterStates 逐字节相同，跳着挑帧也不拒收（exports 里 layer-gap 是 null）
  assert.deepEqual(files('layer-sub'), files('layer'));
  for (const f of files('layer')) assert.ok(read('layer-sub', f).equals(read('layer', f)), `视图层关了运动模糊时 ${f} 不同`);
  assert.equal(manifest('layer').frames.shutter, undefined);
  // 第 2 帧起切到不动的 cam2（时间线标记）：第 2、3 帧的子帧行都是 cam2 的（第 2 帧偏移 −0.25 那一刻场景相机还是 cam，Cycles 用这一帧
  // 的 cam2）；第 1 帧的和不切镜时相同
  const cut = { whole: f32('cut', 'frames/camera.f32'), sub: f32('cut', sh.camera.file) }, cutWidth = manifest('cut').frames.camera.shape[1];
  for (const k of [1, 2]) for (const j of [0, 1]) assert.deepEqual(cut.sub.slice((2 * k + j) * 17, (2 * k + j + 1) * 17), cut.whole.slice(cutWidth * k, cutWidth * k + 17), `切镜后第 ${k} 帧第 ${j} 个子帧行`);
  assert.deepEqual(cut.sub.slice(0, 34), S.camera.slice(0, 34), '切镜前第 1 帧的子帧行');
  // 只导第 2 帧：子帧行与三帧导出的第 2 帧那两行相同
  assert.ok(read('one', sh.instances.file).equals(read('sub', sh.instances.file).subarray(2 * 64, 4 * 64)));
  assert.ok(read('one', sh.camera.file).equals(read('sub', sh.camera.file).subarray(2 * 68, 4 * 68)));

  // [子帧偏移, 落在相邻整帧上的那一端]
  assert.deepEqual(out.offsets, {
    'START 0.5': [[0.25, 0.5], []], 'START 1.0': [[0.5], [1]], 'CENTER 0.5': [[-0.25, 0.25], []], 'CENTER 1.0': [[-0.5, 0.5], []], 'END 0.5': [[-0.5, -0.25], []], 'END 1.0': [[-0.5], [-1]],
  });
  for (const [key, err] of Object.entries(out.rejected)) {
    if (key.endsWith('False')) assert.equal(err, null, `${key}：不开 shutterStates 时要照旧导得出`);
    else assert.match(err ?? '', key.startsWith('cut360') ? /^GraphError:contract\.unsupported-input:.*快门.*换了相机/ : /^GraphError:contract\.unsupported-input:.*快门/, key);
  }

  for (const dir of ['sub', 'one', 'plain']) {
    const verified = await verifyScenePackDir(path.join(ROOT, dir));
    assert.equal(verified.record.roundTrip.before, verified.record.roundTrip.after, dir);
  }
});

test('核心读导出的包：第 0 帧以帧为中心的快门窗口由子帧行盖住，渲得出；没有子帧行的包同一帧被拒', { skip: SKIP_BLENDER, timeout: 300_000 }, (t) => {
  assert.ok(out, '上一个测试没导出场景包');
  // 只取编好的程序、不现编：同一轮 node --test 里 world-env 也在编，两个文件同时跑 cargo 会撞上 rustup 装工具链
  let bin;
  try {
    bin = findRenderer();
  } catch (err) {
    if (err?.code === 'env.missing-tool') return t.skip(`没有编好的核心渲染程序：${err.message}`);
    throw err;
  }
  const probe = spawnSync(bin, ['info'], { encoding: 'utf8' });
  if (probe.status !== 0) return t.skip(`core-render 无法初始化 GPU：${probe.stderr.trim()}`);
  const render = (dir) => spawnSync(bin, ['render-pack', path.join(ROOT, dir), '-o', path.join(ROOT, `${dir}.png`), '--frame', '0', '--width', '32', '--height', '18',
    '--spp', '4', '--no-denoise', '--presets', PRESETS, '--shutter-angle', '180', '--shutter-position', 'center'], { encoding: 'utf8' });
  const [sub, plain] = [render('sub'), render('plain')];
  assert.equal(sub.status, 0, sub.stderr);
  assert.notEqual(plain.status, 0);
  assert.match(plain.stderr, /usage\.bad-argument/);
});
