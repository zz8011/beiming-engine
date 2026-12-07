"""核心物理的实渲对照：同一个场景用 Cycles 渲一张、导出场景包再用核心渲一张，比固定区域（物体编号）里的平均值。

在 Blender 里跑：blender -b --factory-startup --python core_parity.py -- <配置 JSON>
配置：{"core": 核心渲染程序, "presets": 预设目录, "out": 工作目录, "cases": [情形名，省略时全跑], "seeds": [核心的种子，默认 [0, 1]]}
每个情形一个场景（cycles_parity.py 的 fresh、material 起头：相机在 -Y 看原点、一盏点光）。Cycles 处理器渲、不降噪、
不自适应；核心对同一个包渲两个种子，两个种子之差就是这个读数的噪声水平。比的层：
  color     Cycles 的 Combined 对核心的 color.f32（RGB）
  group:<名> Cycles 的分灯组（Combined_<名>）对核心的 lightgroup-<名>.f32
  diffuseColor、denoiseNormal 同 cycles_parity.py
区域：物体编号等于某个数、上下左右一圈也是它的像素；或者一个像素框（灯面没有物体编号，按投影取）。结果一行 JSON 打在 stdout，前缀 CORE_PARITY。
"""
import importlib.util
import json
import math
import os
import subprocess
import sys
from pathlib import Path

import bpy
import numpy as np

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location('beiming_core_parity_base', HERE / 'cycles_parity.py')
BASE = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(BASE)
EXPORT = BASE.EXPORT
SIZE = 96


def fresh(spp):
    scene = BASE.fresh()
    scene.cycles.samples = spp
    scene.cycles.seed = 0
    return scene


def mesh(scene, name, verts, faces, m, index, normals=None):
    me = bpy.data.meshes.new(name)
    me.from_pydata(verts, [], faces)
    if normals is not None:
        me.normals_split_custom_set([normals[l.vertex_index] for l in me.loops])
    me.materials.append(m)
    obj = bpy.data.objects.new(name, me)
    scene.collection.objects.link(obj)
    obj.pass_index = index
    return obj


def floor(scene, m, z=-1.0, half=4.0, index=2):
    return mesh(scene, 'floor', [(-half, -half, z), (half, -half, z), (half, half, z), (-half, half, z)], [(0, 1, 2, 3)], m, index)


def principled(name, color=(0.8, 0.8, 0.8), metallic=0.0, roughness=0.5):
    m, t, b = BASE.material(name)
    b.inputs['Base Color'].default_value = (*color, 1)
    b.inputs['Metallic'].default_value = metallic
    b.inputs['Roughness'].default_value = roughness
    return m


def rect_light(scene, name, location, size, energy, visible=False):
    lamp = bpy.data.objects.new(name, bpy.data.lights.new(name, 'AREA'))
    lamp.data.shape = 'RECTANGLE'
    lamp.data.size, lamp.data.size_y = size
    lamp.data.energy = energy
    lamp.location = location
    lamp.visible_camera = visible
    scene.collection.objects.link(lamp)
    return lamp


def group(scene, obj, name):
    """Cycles 的分灯组：组名与导出器从灯名改出来的一致（小写、连字符）"""
    if name not in scene.view_layers[0].lightgroups:
        scene.view_layers[0].lightgroups.add(name=name)
    obj.lightgroup = name


def link(scene, lamp, receivers):
    coll = bpy.data.collections.new(f'{lamp.name}-receivers')
    for o in receivers:
        coll.objects.link(o)
    lamp.light_linking.receiver_collection = coll


def light_box(scene, lamp, margin=2):
    """矩形灯发光面在画面上的投影里面（往里缩 margin 像素）的像素框 [x0, y0, x1, y1)，行从上往下数：灯面没有物体编号，按几何取"""
    from bpy_extras.object_utils import world_to_camera_view
    from mathutils import Vector
    bpy.context.view_layer.update()
    hx, hy = lamp.data.size / 2, lamp.data.size_y / 2
    pts = [world_to_camera_view(scene, scene.camera, lamp.matrix_world @ Vector((x, y, 0))) for x in (-hx, hx) for y in (-hy, hy)]
    xs, ys = [p.x * SIZE for p in pts], [(1 - p.y) * SIZE for p in pts]
    return [math.ceil(min(xs)) + margin, math.ceil(min(ys)) + margin, math.floor(max(xs)) - margin, math.floor(max(ys)) - margin]


def no_point(scene):
    bpy.data.objects.remove(scene.objects['lamp'], do_unlink=True)


# ------------------------------------------------------------------------------------------------ 情形

def case_metal(scene, roughness):
    """粗糙金属方块：默认能量补偿（单次散射）比 Cycles 的多重散射暗多少"""
    BASE.cube(scene, principled(f'metal{roughness}', (0.9, 0.9, 0.9), 1.0, roughness), rotation=(0.4, 0.3, 0.9))
    scene.world.node_tree.nodes['Background'].inputs['Color'].default_value = (0.3, 0.3, 0.3, 1)
    return {'regions': {'cube': 1}, 'layers': ['color']}


def case_metal10(scene):
    return case_metal(scene, 1.0)


def case_metal05(scene):
    return case_metal(scene, 0.5)


def case_links9(scene):
    """超过 8 盏的本地灯（9 盏小矩形灯，各自一个分灯组）：第 0 盏只链接到方块，地面上它的分灯组要是 0、地面也不能更亮"""
    no_point(scene)
    cube = BASE.cube(scene, principled('cube'), scale=(0.6, 0.6, 0.6))
    ground = floor(scene, principled('ground'))
    lamps = []
    for k in range(9):
        a = 2 * math.pi * k / 9
        lamp = rect_light(scene, f'Lamp {k}', (2.2 * math.cos(a), 2.2 * math.sin(a) - 0.5, 2.0), (0.4, 0.4), 60.0 if k else 400.0)
        lamp.rotation_euler = (0, 0, 0)
        group(scene, lamp, f'lamp-{k}')
        lamps.append(lamp)
    link(scene, lamps[0], [cube])
    return {'regions': {'cube': 1, 'floor': 2}, 'layers': ['color', 'group:lamp-0', 'group:lamp-1']}


def case_links8(scene):
    """links9 的对照：只留 8 盏（核心逐盏算的那一路），同样的链接与分灯组"""
    case_links9(scene)
    bpy.data.objects.remove(scene.objects['Lamp 8'], do_unlink=True)
    return {'regions': {'cube': 1, 'floor': 2}, 'layers': ['color', 'group:lamp-0', 'group:lamp-1']}


def case_visible_rect(scene, visible=True):
    """相机看得见的矩形灯，带灯光链接（只照方块）与分灯组：地面上它的分灯组要是 0"""
    no_point(scene)
    cube = BASE.cube(scene, principled('cube'), location=(0.8, 0, 0), scale=(0.5, 0.5, 0.5))
    floor(scene, principled('ground'))
    lamp = rect_light(scene, 'Panel', (-0.6, 0.5, 0.8), (0.8, 0.5), 200.0, visible=visible)
    lamp.rotation_euler = (0.6, -0.4, 0)
    group(scene, lamp, 'panel')
    fill = rect_light(scene, 'Fill', (0, -2, 3), (1.0, 1.0), 300.0)
    fill.rotation_euler = (-0.6, 0, 0)
    group(scene, fill, 'fill')
    link(scene, lamp, [cube])
    return {'regions': {'cube': 1, 'floor': 2}, 'layers': ['color', 'group:panel', 'group:fill']}


def case_panel_seen(scene):
    """正对相机的可见矩形灯（相机直接看到它的发光面）：灯面上的亮度与它的分灯组"""
    no_point(scene)
    floor(scene, principled('ground'), index=2)
    lamp = rect_light(scene, 'Panel', (0, 1, 0), (1.6, 1.0), 50.0, visible=True)
    lamp.rotation_euler = (-math.pi / 2, 0, 0)
    group(scene, lamp, 'panel')
    return {'regions': {'floor': 2, 'panel': light_box(scene, lamp)}, 'layers': ['color', 'group:panel']}


def case_hidden_rect(scene):
    """visible_rect 的对照：同一盏灯相机看不见"""
    return case_visible_rect(scene, visible=False)


def case_world_group(scene, gradient=False):
    """世界进分灯组（World 的 lightgroup）：常量世界、一盏进分灯组的矩形灯、一块不进任何分灯组的自发光板。世界那一层只收环境光，
    灯与自发光板的光不进"""
    no_point(scene)
    BASE.cube(scene, principled('cube'), scale=(0.6, 0.6, 0.6))
    floor(scene, principled('ground'))
    glow, _, b = BASE.material('glow')
    b.inputs['Base Color'].default_value = (0, 0, 0, 1)
    b.inputs['Emission Color'].default_value = (1.0, 0.5, 0.2, 1)
    b.inputs['Emission Strength'].default_value = 6.0
    mesh(scene, 'glow', [(1.2, -0.6, -0.9), (1.2, 0.6, -0.9), (1.2, 0.6, 0.1), (1.2, -0.6, 0.1)], [(0, 1, 2, 3)], glow, 3)
    lamp = rect_light(scene, 'Key', (-1.5, -1.5, 2.5), (0.8, 0.8), 150.0)
    lamp.rotation_euler = (0.5, -0.5, 0)
    group(scene, lamp, 'key')
    group(scene, scene.world, 'world')
    tree = scene.world.node_tree
    bg = tree.nodes['Background']
    if gradient:
        # 上亮下暗的天空：导出时烘成环境贴图，核心对它做光源采样（常量世界只走逃逸到背景的那一路）
        tc, sep, mr, ramp = (tree.nodes.new(t) for t in ('ShaderNodeTexCoord', 'ShaderNodeSeparateXYZ', 'ShaderNodeMapRange', 'ShaderNodeValToRGB'))
        mr.inputs['From Min'].default_value, mr.inputs['From Max'].default_value = -1.0, 1.0
        ramp.color_ramp.elements[0].color = (0.05, 0.05, 0.08, 1)
        ramp.color_ramp.elements[1].color = (1.2, 1.5, 2.0, 1)
        tree.links.new(tc.outputs['Generated'], sep.inputs['Vector'])
        tree.links.new(sep.outputs['Z'], mr.inputs['Value'])
        tree.links.new(mr.outputs['Result'], ramp.inputs['Fac'])
        tree.links.new(ramp.outputs['Color'], bg.inputs['Color'])
    else:
        bg.inputs['Color'].default_value = (0.4, 0.5, 0.7, 1)
    return {'regions': {'cube': 1, 'floor': 2}, 'layers': ['color', 'group:key', 'group:world']}


def case_world_group_sky(scene):
    """world_group 换成上亮下暗的天空（烘成环境贴图）：对环境的直接光采样也进世界那一层"""
    return case_world_group(scene, gradient=True)


def flipped(scene, faces, normal):
    m = principled('flip', (0.8, 0.8, 0.8), 0.0, 0.5)
    obj = mesh(scene, 'flip', [(-1, 0, -1), (1, 0, -1), (1, 0, 1), (-1, 0, 1)], faces, m, 1, normals=[normal] * 4)
    obj.rotation_euler = (0, 0, 0.2)
    return {'regions': {'plate': 1}, 'layers': ['color', 'denoiseNormal']}


def case_flipped_back(scene):
    """单面板子背朝相机（绕序定的正面朝 +Y），角法线（自定义法线）朝相机：与正面相反"""
    return flipped(scene, [(0, 3, 2, 1)], (-0.3, -1, -0.2))


def case_flipped_front(scene):
    """单面板子正面朝相机（-Y），角法线背着相机：与正面相反"""
    return flipped(scene, [(0, 1, 2, 3)], (0.3, 1, 0.2))


CASES = {k[5:]: v for k, v in globals().items() if k.startswith('case_')}


def cycles(scene, path, groups):
    import OpenImageIO as oiio
    layer = scene.view_layers[0]
    layer.use_pass_diffuse_color = layer.use_pass_object_index = True
    layer.cycles.denoising_store_passes = True
    settings = scene.render.image_settings
    if hasattr(settings, 'media_type'):
        settings.media_type = 'MULTI_LAYER_IMAGE'
    scene.render.use_compositing = False
    scene.cycles.use_adaptive_sampling = False
    settings.file_format = 'OPEN_EXR_MULTILAYER'
    settings.color_depth = '32'
    scene.render.filepath = str(path)
    bpy.ops.render.render(write_still=True)
    inp = oiio.ImageInput.open(str(path) + '.exr')
    channels, sub = {}, 0
    while inp.seek_subimage(sub, 0):
        spec = inp.spec()
        pixels = inp.read_image(sub, 0, 0, spec.nchannels, oiio.FLOAT)
        for i, ch in enumerate(spec.channelnames):
            channels[ch] = pixels[:, :, i]
        sub += 1
    inp.close()

    def pick(*names):
        return np.stack([next(v for k, v in channels.items() if k.endswith(n)) for n in names], axis=-1)
    out = {'color': pick('Combined.R', 'Combined.G', 'Combined.B'), 'diffuseColor': pick('Diffuse Color.R', 'Diffuse Color.G', 'Diffuse Color.B'),
           'denoiseNormal': pick('Denoising Normal.X', 'Denoising Normal.Y', 'Denoising Normal.Z')}
    for g in groups:
        out[f'group:{g}'] = pick(f'Combined_{g}.R', f'Combined_{g}.G', f'Combined_{g}.B')
    index = next(v for k, v in channels.items() if k.endswith(('IndexOB.X', 'Object Index.X')))
    return out, np.rint(index).astype(np.int64)


def core(config, pack, out, seed, override, groups):
    passes = out / f'passes-{seed}'
    cmd = [config['core'], 'render-pack', str(pack), '-o', str(out / f'core-{seed}.png'), '--frame', '0', '--spp', str(config['coreSpp']),
           '--width', str(SIZE), '--height', str(SIZE), '--no-denoise', '--passes', str(passes), '--light-paths', '--presets', config['presets']]
    if override:
        cmd += ['--override', json.dumps(override)]
    run = subprocess.run(cmd, capture_output=True, text=True, env={**os.environ, 'THREERT_SEED': str(seed)})
    if run.returncode:
        raise RuntimeError(f'core-render 退出 {run.returncode}：{run.stderr[-2000:]}')
    read = lambda name, k, dtype='<f4': np.fromfile(passes / name, dtype=dtype).reshape(SIZE, SIZE, k)
    layers = {'color': read('color.f32', 4)[..., :3], 'diffuseColor': read('diffuseColor.f32', 3), 'denoiseNormal': read('denoiseNormal.f32', 3)}
    for g in groups:
        layers[f'group:{g}'] = read(f'lightgroup-{g}.f32', 3)
    return layers, read('objectId.u32', 1, '<u4')[..., 0].astype(np.int64)


def run_case(name, config):
    out = Path(config['out']) / name
    out.mkdir(parents=True, exist_ok=True)
    scene = fresh(config['cyclesSpp'])
    spec = CASES[name](scene)
    groups = [l[6:] for l in spec['layers'] if l.startswith('group:')]
    c_layers, c_id = cycles(scene, out / 'cycles', groups)
    objects = {o.pass_index: o for o in scene.objects if o.type == 'MESH'}
    entities = [{'name': o.name, 'id': i, 'class': 'part', '_roots': [o.name]} for i, o in sorted(objects.items())]
    job = {'outDir': str(out / 'pack'), 'frames': [0], 'packId': 'pack:core-parity@1', 'label': name, 'sourceSha256': '0' * 64}
    EXPORT.export_scene_pack(scene, entities, job, BASE.pose)
    result = {'case': name, 'regions': {}}
    for variant, override in config['variants'].items():
        runs = [core(config, out / 'pack', out, s, override, groups) for s in config['seeds']]
        for region, index in spec['regions'].items():
            if isinstance(index, list):
                # 像素框（灯面）：两边同一块像素，颜色与灯组都在这里比
                x0, y0, x1, y1 = index
                mask = np.zeros((SIZE, SIZE), dtype=bool)
                mask[y0:y1, x0:x1] = True
            else:
                mask = BASE.inner(c_id == index)
                for _, k_id in runs:
                    mask &= BASE.inner(k_id == index)
            row = result['regions'].setdefault(region, {'pixels': int(mask.sum())})
            for layer in spec['layers']:
                cy = c_layers[layer][mask].mean(axis=0)
                ks = [r[0][layer][mask].mean(axis=0) for r in runs]
                row.setdefault(layer, {'cycles': cy.round(6).tolist()})[variant] = {
                    'core': np.mean(ks, axis=0).round(6).tolist(),
                    'seedDiff': np.abs(ks[0] - ks[1]).round(6).tolist() if len(ks) > 1 else None,
                }
    return result


def main():
    config = json.loads(sys.argv[sys.argv.index('--') + 1])
    config.setdefault('seeds', [0, 1])
    config.setdefault('cyclesSpp', 256)
    config.setdefault('coreSpp', 256)
    config.setdefault('variants', {'default': None})
    names = config.get('cases') or list(CASES)
    print('CORE_PARITY' + json.dumps([run_case(n, config) for n in names], ensure_ascii=False), flush=True)


if __name__ == '__main__':
    main()
