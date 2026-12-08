"""第 5 级的平行光张角回归场景：一盏张角不是 Blender 新建灯默认值（0.526°）的平行光，影子的软硬要与 Cycles 对上。

场景：一块地面、离地 2.5 米的一排细木条（在地面投下一排条纹影子，半影的宽窄随张角变）、四根立柱、一只低粗糙度的金属球、
一只电介质方块；只有一盏平行光，没有世界光。平行光的张角由命令行给（度，默认 2）。
用仓库的导出器（beiming/sources/blender/export_pack.py）写成场景包，张角进 lights[].angle（场景包契约 3.6）。

    blender -b -noaudio --factory-startup --python-exit-code 1 --python sun-angle-scene.py -- <包输出目录> [张角度数]

进第 5 级：把写出的场景包放进参考包根目录的 scene-packs/sun-angle，照它出物理参考与生产参考两套参考包（Cycles 一侧的
平行光张角取包里的 lights[].angle），再跑 level5.mjs --only sun-angle。张角没带进核心时总能量对得上、直射漫反射与直射高光
两层的逐像素分布对不上；level5.mjs 另有一条负对照把张角置 0，必须判不过。
"""
import contextlib
import importlib.util
import math
import sys
from pathlib import Path

import bmesh
import bpy
from mathutils import Matrix, Vector

args = sys.argv[sys.argv.index('--') + 1:]
out, angle_deg = args[0], float(args[1]) if len(args) > 1 else 2.0
spec = importlib.util.spec_from_file_location('beiming_export_pack', Path(__file__).resolve().parents[2] / 'blender/export_pack.py')
EXPORT = importlib.util.module_from_spec(spec)
spec.loader.exec_module(EXPORT)

bpy.ops.wm.read_factory_settings(use_empty=True)
sc = bpy.context.scene
sc.render.engine = 'CYCLES'


def material(name, color, roughness, metallic=0.0):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    p = next(n for n in m.node_tree.nodes if n.type == 'BSDF_PRINCIPLED')
    p.inputs['Base Color'].default_value = (*color, 1.0)
    p.inputs['Roughness'].default_value = roughness
    p.inputs['Metallic'].default_value = metallic
    return m


def mesh_object(name, boxes, mat, smooth=False, sphere=None):
    """boxes：[(中心, 尺寸)]；sphere：(中心, 半径) 时建一只 UV 球"""
    bm = bmesh.new()
    for center, size in boxes:
        bmesh.ops.create_cube(bm, size=1.0, matrix=Matrix.Translation(Vector(center)) @ Matrix.Diagonal((*size, 1.0)))
    if sphere:
        bmesh.ops.create_uvsphere(bm, u_segments=64, v_segments=32, radius=sphere[1], matrix=Matrix.Translation(Vector(sphere[0])))
    me = bpy.data.meshes.new(name)
    bm.to_mesh(me)
    bm.free()
    for f in me.polygons:
        f.use_smooth = smooth
    me.materials.append(mat)
    o = bpy.data.objects.new(name, me)
    sc.collection.objects.link(o)
    return o


mesh_object('ground', [((0, 0, -0.05), (10, 10, 0.1))], material('ground-mat', (0.6, 0.6, 0.6), 0.5))
mesh_object('slats', [((-2.1 + 0.35 * i, 0, 2.5), (0.06, 6.0, 0.06)) for i in range(13)], material('wood', (0.5, 0.35, 0.2), 0.6))
mesh_object('posts', [((x, y, 1.25), (0.1, 0.1, 2.5)) for x in (-2.3, 2.3) for y in (-2.8, 2.8)], material('post-mat', (0.4, 0.4, 0.45), 0.4))
mesh_object('ball', [], material('chrome', (0.9, 0.9, 0.9), 0.08, metallic=1.0), smooth=True, sphere=((1.2, -1.2, 0.5), 0.5))
mesh_object('block', [((-1.2, -1.4, 0.35), (0.7, 0.7, 0.7))], material('glossy-block', (0.2, 0.3, 0.6), 0.15))

sun = bpy.data.lights.new('sun', 'SUN')
sun.energy = 3.0
sun.angle = math.radians(angle_deg)
lo = bpy.data.objects.new('sun', sun)
sc.collection.objects.link(lo)
lo.rotation_euler = (math.radians(40), 0, math.radians(25))
lo.visible_camera = False

cd = bpy.data.cameras.new('camera')
cd.lens = 32
cam = bpy.data.objects.new('camera', cd)
sc.collection.objects.link(cam)
cam.location = (0.0, -7.5, 4.2)
cam.rotation_euler = (Vector((0, 0, 0.4)) - cam.location).to_track_quat('-Z', 'Y').to_euler()
sc.camera = cam
bpy.context.view_layer.update()

meshes = [o for o in sc.objects if o.type == 'MESH']
entities = [{'name': o.name, 'id': i + 1, 'class': 'part', '_roots': [o.name]} for i, o in enumerate(meshes)]
job = {'outDir': out, 'frames': [0], 'packId': 'pack:sun-angle@1', 'label': 'sun-angle', 'sourceSha256': '0' * 64}


@contextlib.contextmanager
def pose(_frame):
    yield


EXPORT.export_scene_pack(sc, entities, job, pose)
print('PACK', out, 'sun angle (deg)', angle_deg, flush=True)
