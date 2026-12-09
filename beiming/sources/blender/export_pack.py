"""从打开的 Blender 场景写出 scene-pack/0.1。pose(f) 由常驻会话提供。"""
import hashlib
import importlib.util
import json
import logging
import math
import os
import re
import struct
import tempfile
from decimal import Decimal
from pathlib import Path

import bpy
import numpy as np

EXPORTER = 'sources/blender@0.1'
AXIS = np.array(((1, 0, 0, 0), (0, 0, 1, 0), (0, -1, 0, 0), (0, 0, 0, 1)), dtype=np.float64)
_spec = importlib.util.spec_from_file_location('beiming_blender_node_graph', Path(__file__).with_name('node_graph.py'))
NODE_GRAPH = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(NODE_GRAPH)
GraphError = NODE_GRAPH.GraphError
CAPS = NODE_GRAPH.load_caps()
FILES = sorted(['pack.json', 'geometry.glb', 'instances.u32', 'frames/instances.f32',
                'frames/camera.f32', 'frames/lights.f32'])
SHUTTER_FILES = {'instances': 'frames/shutter-instances.f32', 'camera': 'frames/shutter-camera.f32'}
WORLD_ENV_FILE = 'world_env.f32'
WORLD_ENV_DEFAULT_SIZE = (2048, 1024)
WORLD_ENV_MAX_DIM = 16384
WORLD_ENV_MAX_BYTES = 1 << 30
# 依赖光线类型、相机视口或物体上下文的 World 节点无法由单张等距环境贴图等价表达，显式拒收。
WORLD_UNSUPPORTED_NODES = frozenset({
    'LIGHT_PATH', 'CAMERA', 'AMBIENT_OCCLUSION', 'BEVEL',
    'OBJECT_INFO', 'PARTICLE_INFO', 'HAIR_INFO', 'POINT_INFO',
})
WORLD_UNSUPPORTED_TEXCOORD_OUTPUTS = frozenset({'Camera', 'Window'})
_WORLD_UI_RNA_PROPS = frozenset({
    'rna_type', 'name', 'label', 'location', 'location_absolute',
    'width', 'width_hidden', 'height', 'dimensions', 'select',
    'color', 'use_custom_color', 'show_options', 'show_preview',
    'show_texture', 'hide', 'mute', 'parent', 'bl_idname', 'bl_label',
    'bl_description', 'bl_icon', 'bl_static_type', 'bl_width_default',
    'bl_width_min', 'bl_width_max', 'bl_height_default',
    'bl_height_min', 'bl_height_max', 'warning_propagation',
})


def js_number(value):
    if not math.isfinite(value):
        raise ValueError('JSON 出现非有限数')
    if value == 0:
        return '0'
    # repr 给出能还原 binary64 的最短小数，ECMAScript 的定点/指数切换在 1e-6 和 1e21。
    number = Decimal(repr(value))
    if 1e-6 <= abs(value) < 1e21:
        text = format(number, 'f')
        return text.rstrip('0').rstrip('.') if '.' in text else text
    mantissa, exponent = format(number.normalize(), 'e').split('e')
    return f'{mantissa}e{int(exponent):+d}'


def _json(value, indent, level):
    if isinstance(value, float):
        return js_number(value)
    if not isinstance(value, (dict, list, tuple)):
        return json.dumps(value, ensure_ascii=False, allow_nan=False)
    pretty = indent is not None
    if isinstance(value, dict):
        left, right = '{', '}'
        sep = ': ' if pretty else ':'
        # JS 把数组下标形的属性排在其他字符串键之前（材质名也可以是纯数字）。
        indices = sorted((k for k in value if re.fullmatch(r'0|[1-9][0-9]{0,9}', k) and int(k) < 2**32 - 1), key=int)
        keys = [*indices, *(k for k in value if k not in indices)]
        parts = [json.dumps(k, ensure_ascii=False) + sep + _json(value[k], indent, level + 1) for k in keys]
    else:
        left, right = '[', ']'
        parts = [_json(v, indent, level + 1) for v in value]
    if not parts or not pretty:
        return left + ','.join(parts) + right
    pad = '\n' + ' ' * (level + 1)
    return left + pad + (',' + pad).join(parts) + '\n' + ' ' * level + right


def js_dump(value):
    return _json(value, 1, 0)


def js_compact(value):
    return _json(value, None, 0)


def source_node(socket):
    seen = set()
    while socket.is_linked:
        link, = socket.links
        if link.is_muted or not link.is_valid or link.from_node.mute:
            raise ValueError(f'{socket.name} 有无效或静音连线')
        node = link.from_node
        if node.type == 'REROUTE':
            if node in seen:
                raise ValueError(f'{socket.name} 的转接点成环')
            seen.add(node)
            socket = node.inputs[0]
            continue
        return node, link.from_socket.identifier
    return None


def constant(socket):
    if socket.is_linked:
        raise ValueError(f'{socket.node.name} 的 {socket.name} 必须是常数')
    return constant_value(socket)


def constant_value(socket):
    v = socket.default_value
    return list(v) if hasattr(v, '__len__') and not isinstance(v, str) else v


def active_output(tree, kind):
    outputs = [n for n in tree.nodes if n.type == kind and n.is_active_output and n.target in ('CYCLES', 'ALL')]
    cycles = [n for n in outputs if n.target == 'CYCLES']
    if cycles:
        outputs = cycles
    if len(outputs) != 1:
        raise ValueError(f'{tree.name} 缺少唯一活动输出 {kind}')
    return outputs[0]


# Cycles（intern/cycles/kernel/svm/closure.h）在这些权重不大于关闭阈值时整层跳过，名下的输入取什么值都不影响画面。
# 键是从属输入，值是控制它的权重；列了几个权重的，要全部关闭才算不起作用。表的出处见 DETAILS.md
PRINCIPLED_GATES = {
    'Subsurface Radius': ('Subsurface Weight',), 'Subsurface Scale': ('Subsurface Weight',),
    'Subsurface IOR': ('Subsurface Weight',), 'Subsurface Anisotropy': ('Subsurface Weight',),
    'Thin Wall': ('Transmission Weight', 'Subsurface Weight'),
    'Anisotropic Rotation': ('Anisotropic',), 'Tangent': ('Anisotropic',),
    'Coat Roughness': ('Coat Weight',), 'Coat IOR': ('Coat Weight',), 'Coat Tint': ('Coat Weight',),
    'Coat Normal': ('Coat Weight',),
    'Sheen Roughness': ('Sheen Weight',), 'Sheen Tint': ('Sheen Weight',),
    'Emission Color': ('Emission Strength',),
    'Thin Film IOR': ('Thin Film Thickness',),
}
# 关闭阈值，精确比较：权重不大于它就不起作用，其余权重是 0。薄膜厚度不大于 THINFILM_THICKNESS_CUTOFF
# （单精度 0.1 纳米）时 Cycles 不启用薄膜（kernel/svm/closure.h、kernel/closure/bsdf_microfacet.h），厚度本身在这个范围内也不影响画面；
# 各向异性严格小于 CLOSURE_WEIGHT_CUTOFF（单精度 1e-5）时不起作用（scene/shader_nodes.cpp:2798）
OFF_AT_OR_BELOW = {'Thin Film Thickness': float(np.float32(0.1))}
# 节点图与 material_entry 直接处理的 Principled 输入（其余两个核心认的输入是仅收常数的自发光）
GRAPH_INPUTS = ('Base Color', 'Metallic', 'Roughness', 'Normal',
                'IOR', 'Transmission Weight', 'Specular Tint', 'Thin Wall',
                'Subsurface Weight', 'Subsurface Radius', 'Subsurface Scale', 'Subsurface IOR', 'Subsurface Anisotropy',
                'Specular IOR Level', 'Anisotropic', 'Anisotropic Rotation', 'Tangent')
SSS_METHODS = {'RANDOM_WALK': 'random_walk', 'BURLEY': 'burley', 'RANDOM_WALK_SKIN': 'random_walk_skin'}
DEFAULT_TEXSPACES = (((0.0, 0.0, 0.0), (1.0, 1.0, 1.0)),)
# Cycles 只读 RGB 的颜色输入（kernel/svm/node_types.h 的 SVMNodePrincipledBsdfData 里是 SVMInputFloat3），比默认值时不看第 4 个分量
RGB_ONLY = {'Specular Tint', 'Coat Tint', 'Sheen Tint'}
# 只用于判断核心不支持的输入是否等于默认值。插口值以单精度存储，机器精度 2^-23；脚本里几步单精度运算的舍入
# 累积在 4 个步长以内。量级按 max(|a|, |b|, 1) 取，接近 0 的值（相消得到的残差）按绝对误差 4 × 2^-23 ≈ 4.8e-7 算
F32_TOLERANCE = 4 * 2.0 ** -23


def same_value(a, b):
    """浮点逐分量带容差比较；布尔、整数、枚举精确比较"""
    if isinstance(a, list) or isinstance(b, list):
        return isinstance(a, list) and isinstance(b, list) and len(a) == len(b) and all(map(same_value, a, b))
    if isinstance(a, float) or isinstance(b, float):
        return abs(a - b) <= F32_TOLERANCE * max(abs(a), abs(b), 1.0)
    return a == b


def ignored_unchanged(identifier, default, value):
    """核心不支持的输入是否等于节点默认值（带容差；只读 RGB 的颜色只比前三个分量）"""
    if identifier in OFF_AT_OR_BELOW and value <= OFF_AT_OR_BELOW[identifier]:
        return True
    if identifier in RGB_ONLY:
        return same_value(default[:3], value[:3])
    return same_value(default, value)


def _gate_off(socket):
    if socket.is_linked:
        return False
    if socket.identifier == 'Anisotropic':
        return socket.default_value < NODE_GRAPH.ANISOTROPIC_CUTOFF
    return socket.default_value <= OFF_AT_OR_BELOW.get(socket.identifier, 0)


def gated_off(shader, identifier):
    """控制这个输入的权重全部没连线且处于关闭范围内：Cycles 跳过这一层，这个输入不影响画面"""
    gates = PRINCIPLED_GATES.get(identifier)
    if not gates:
        return False
    sockets = {s.identifier: s for s in shader.inputs}
    return all(_gate_off(sockets[g]) for g in gates)


def principled_defaults():
    material = bpy.data.materials.new('scene-pack-defaults')
    try:
        material.use_nodes = True
        shader = next(n for n in material.node_tree.nodes if n.type == 'BSDF_PRINCIPLED')
        return {s.identifier: constant(s) for s in shader.inputs if hasattr(s, 'default_value')}
    finally:
        bpy.data.materials.remove(material)


def mesh_texspace(obj, evaluated):
    """取网格用于 Cycles 生成坐标的纹理空间（blender/mesh.cpp:682-709）。
    带修改器或形状键时 Blender 会生成未变形坐标 CD_ORCO，设了 texco_mesh 时另取参考网格的纹理空间，核心都写不出。"""
    if obj.modifiers or obj.data.shape_keys:
        return f'物体 {obj.name} 带修改器或形状键（CD_ORCO 取未变形坐标），生成坐标核心不支持'
    if obj.data.texco_mesh is not None or evaluated.data.texco_mesh is not None:
        return f'物体 {obj.name} 的网格设了纹理空间参考网格（texco_mesh），生成坐标核心不支持'
    mesh = evaluated.data
    return tuple(float(x) for x in mesh.texspace_location), tuple(float(x) for x in mesh.texspace_size)


def _validate_glass_refraction_params(material_name, params):
    color = params['color']
    if any(not math.isfinite(x) or x < 0 for x in color):
        raise ValueError(f'{material_name} 的 color 分量必须有限且不小于 0')
    rough = params['roughness']
    if not math.isfinite(rough) or not 0 <= rough <= 1:
        raise ValueError(f'{material_name} 的 roughness 必须在 [0, 1] 内')
    ior = params['ior']
    if not math.isfinite(ior) or not 0 < ior <= 1000:
        raise ValueError(f'{material_name} 的 ior 必须在 (0, 1000] 内')


def _glass_entry(material, shader, scales, texspaces):
    dist = getattr(shader, 'distribution', 'MULTI_GGX')
    if dist == 'MULTI_GGX':
        dist_out = 'multi_ggx'
    elif dist == 'GGX':
        dist_out = 'ggx'
    else:
        raise GraphError('contract.unsupported-input', f'材质 {material.name}：Glass BSDF 的 distribution={dist} 核心不支持，仅支持 MULTI_GGX 与 GGX')
    tf_thick = shader.inputs.get('Thin Film Thickness')
    if tf_thick is not None and getattr(tf_thick, 'enabled', True):
        if tf_thick.is_linked:
            raise GraphError('contract.unsupported-input', f'材质 {material.name}：Glass BSDF 的 Thin Film Thickness 不支持连线')
        tf_val = float(constant_value(tf_thick))
        if tf_val > OFF_AT_OR_BELOW['Thin Film Thickness']:
            raise GraphError('contract.unsupported-input', f'材质 {material.name}：Glass BSDF 的 Thin Film Thickness={tf_val} 超过 0.1 nm，核心不支持薄膜干涉')
    for sock in shader.inputs:
        if not getattr(sock, 'enabled', True) or sock.identifier in NODE_GRAPH.GLASS or sock.identifier in ('Thin Film Thickness', 'Thin Film IOR'):
            continue
        if sock.is_linked:
            raise GraphError('contract.unsupported-input', f'材质 {material.name}：Glass BSDF 的 {sock.identifier} 不支持连线')
    graph, folded, _uses_object = NODE_GRAPH.build_graph(material.name, shader, CAPS, scales, texspaces, closure='glass')
    color = folded.get('color', constant_value(shader.inputs['Color']))[:3]
    rough = float(folded.get('roughness', constant_value(shader.inputs['Roughness'])))
    ior = float(folded.get('ior', constant_value(shader.inputs['IOR'])))
    params = dict(color=color, roughness=rough, ior=ior, distribution=dist_out)
    _validate_glass_refraction_params(material.name, params)
    entry = dict(name=material.name, closure='glass', params=params)
    if graph:
        entry['graph'] = graph
    return entry, {}


def _refraction_entry(material, shader, scales, texspaces):
    dist = getattr(shader, 'distribution', 'BECKMANN')
    if dist != 'GGX':
        raise GraphError('contract.unsupported-input', f'材质 {material.name}：Refraction BSDF 的 distribution={dist} 核心不支持，仅支持 GGX')
    for sock in shader.inputs:
        if not getattr(sock, 'enabled', True) or sock.identifier in NODE_GRAPH.REFRACTION:
            continue
        if sock.is_linked:
            raise GraphError('contract.unsupported-input', f'材质 {material.name}：Refraction BSDF 的 {sock.identifier} 不支持连线')
    graph, folded, _uses_object = NODE_GRAPH.build_graph(material.name, shader, CAPS, scales, texspaces, closure='refraction')
    color = folded.get('color', constant_value(shader.inputs['Color']))[:3]
    rough = float(folded.get('roughness', constant_value(shader.inputs['Roughness'])))
    ior = float(folded.get('ior', constant_value(shader.inputs['IOR'])))
    params = dict(color=color, roughness=rough, ior=ior, distribution='ggx')
    _validate_glass_refraction_params(material.name, params)
    entry = dict(name=material.name, closure='refraction', params=params)
    if graph:
        entry['graph'] = graph
    return entry, {}


def _validate_sss_params(material_name, params):
    if 'color' in params:
        if any(not math.isfinite(x) or x < 0 for x in params['color']):
            raise ValueError(f'{material_name} 的 color 分量必须有限且不小于 0')
    if 'subsurfaceWeight' in params:
        w = params['subsurfaceWeight']
        if not math.isfinite(w) or not 0 <= w <= 1:
            raise ValueError(f'{material_name} 的 subsurfaceWeight 必须在 [0, 1] 内')
    if 'subsurfaceRadius' in params:
        if any(not math.isfinite(x) or x < 0 for x in params['subsurfaceRadius']):
            raise ValueError(f'{material_name} 的 subsurfaceRadius 分量必须有限且不小于 0')
    if 'subsurfaceScale' in params:
        sc = params['subsurfaceScale']
        if not math.isfinite(sc) or sc < 0:
            raise ValueError(f'{material_name} 的 subsurfaceScale 必须有限且不小于 0')
    if 'subsurfaceIor' in params:
        sior = params['subsurfaceIor']
        if not math.isfinite(sior) or not 0 < sior <= 1000:
            raise ValueError(f'{material_name} 的 subsurfaceIor 必须在 (0, 1000] 内')
    if 'subsurfaceAnisotropy' in params:
        sa = params['subsurfaceAnisotropy']
        if not math.isfinite(sa) or not -1 <= sa <= 1:
            raise ValueError(f'{material_name} 的 subsurfaceAnisotropy 必须在 [-1, 1] 内')
    if 'roughness' in params:
        r = params['roughness']
        if not math.isfinite(r) or not 0 <= r <= 1:
            raise ValueError(f'{material_name} 的 roughness 必须在 [0, 1] 内')


def _enabled_socket(shader, name):
    """返回同名且启用的输入插口；停用插口保留旧默认值，按契约必须忽略。"""
    inputs = shader.inputs
    seq = inputs.values() if isinstance(inputs, dict) else inputs
    for sock in seq:
        if (getattr(sock, 'identifier', None) == name or getattr(sock, 'name', None) == name) and getattr(sock, 'enabled', True):
            return sock
    return None


def _has_volumetric_sss(entry):
    closure = entry.get('closure')
    if closure == 'subsurface_scattering':
        return True
    if closure != 'surface':
        return False
    params = entry.get('params', {})
    if params.get('thinWall'):
        return False
    if float(params.get('subsurfaceWeight', 0.0)) > 0.0:
        return True
    graph = entry.get('graph')
    return bool(graph and 'subsurfaceWeight' in graph.get('outputs', {}))


def _subsurface_entry(material, shader, scales, texspaces):
    falloff = getattr(shader, 'falloff', 'RANDOM_WALK')
    method = SSS_METHODS.get(falloff)
    if method is None:
        raise GraphError('contract.unsupported-input', f'材质 {material.name}：Subsurface Scattering 的 falloff={falloff} 核心不支持，仅支持 RANDOM_WALK、BURLEY 与 RANDOM_WALK_SKIN')
    for sock in shader.inputs:
        if not getattr(sock, 'enabled', True) or sock.identifier in NODE_GRAPH.SUBSURFACE:
            continue
        if sock.is_linked:
            raise GraphError('contract.unsupported-input', f'材质 {material.name}：Subsurface Scattering 的 {sock.identifier} 不支持连线')
    graph, folded, _uses_object = NODE_GRAPH.build_graph(material.name, shader, CAPS, scales, texspaces, closure='subsurface_scattering')
    color = folded.get('color', constant_value(shader.inputs['Color']))[:3]
    radius = folded.get('subsurfaceRadius', constant_value(shader.inputs['Radius']))[:3]
    scale = float(folded.get('subsurfaceScale', constant_value(shader.inputs['Scale'])))
    sior_sock = _enabled_socket(shader, 'IOR')
    rough_sock = _enabled_socket(shader, 'Roughness')
    aniso_sock = _enabled_socket(shader, 'Anisotropy')
    sior = float(folded.get('subsurfaceIor', constant_value(sior_sock) if sior_sock is not None else 1.4))
    rough = float(folded.get('roughness', constant_value(rough_sock) if rough_sock is not None else 1.0))
    aniso = float(folded.get('subsurfaceAnisotropy', constant_value(aniso_sock) if aniso_sock is not None else 0.0))
    params = dict(
        color=color,
        subsurfaceRadius=radius,
        subsurfaceScale=scale,
        subsurfaceIor=sior,
        subsurfaceAnisotropy=aniso,
        subsurfaceMethod=method,
        roughness=rough,
    )
    _validate_sss_params(material.name, params)
    entry = dict(name=material.name, closure='subsurface_scattering', params=params)
    if graph:
        entry['graph'] = graph
    return entry, {}


def _translucent_entry(material, shader, scales, texspaces):
    for sock in shader.inputs:
        if not getattr(sock, 'enabled', True) or sock.identifier in NODE_GRAPH.TRANSLUCENT:
            continue
        if sock.is_linked:
            raise GraphError('contract.unsupported-input', f'材质 {material.name}：Translucent BSDF 的 {sock.identifier} 不支持连线')
    graph, folded, _uses_object = NODE_GRAPH.build_graph(material.name, shader, CAPS, scales, texspaces, closure='translucent')
    color = folded.get('color', constant_value(shader.inputs['Color']))[:3]
    params = dict(color=color)
    _validate_sss_params(material.name, params)
    entry = dict(name=material.name, closure='translucent', params=params)
    if graph:
        entry['graph'] = graph
    return entry, {}


def _emission_entry(material, shader, scales, texspaces):
    for sock in shader.inputs:
        if not getattr(sock, 'enabled', True) or sock.identifier in NODE_GRAPH.EMISSION:
            continue
        if sock.is_linked:
            raise GraphError('contract.unsupported-input', f'材质 {material.name}：Emission 的 {sock.identifier} 不支持连线')
    graph, folded, _uses_object = NODE_GRAPH.build_graph(material.name, shader, CAPS, scales, texspaces, closure='emission')
    color_sock = _enabled_socket(shader, 'Color')
    strength_sock = _enabled_socket(shader, 'Strength')
    color = folded.get('color', constant_value(color_sock) if color_sock is not None else [1.0, 1.0, 1.0])[:3]
    strength = float(folded.get('strength', constant_value(strength_sock) if strength_sock is not None else 1.0))
    if any(not math.isfinite(x) or x < 0 for x in color):
        raise ValueError(f'{material.name} 的 color 分量必须有限且不小于 0')
    if not math.isfinite(strength) or strength < 0:
        raise ValueError(f'{material.name} 的 strength 必须有限且不小于 0')
    params = dict(color=color, strength=strength)
    entry = dict(name=material.name, closure='emission', params=params)
    if graph:
        entry['graph'] = graph
    return entry, {}


def _transparent_entry(material, shader, scales, texspaces):
    for sock in shader.inputs:
        if not getattr(sock, 'enabled', True) or sock.identifier in NODE_GRAPH.TRANSPARENT:
            continue
        if sock.is_linked:
            raise GraphError('contract.unsupported-input', f'材质 {material.name}：Transparent BSDF 的 {sock.identifier} 不支持连线')
    graph, folded, _uses_object = NODE_GRAPH.build_graph(material.name, shader, CAPS, scales, texspaces, closure='transparent')
    color_sock = _enabled_socket(shader, 'Color')
    color = folded.get('color', constant_value(color_sock) if color_sock is not None else [1.0, 1.0, 1.0])[:3]
    if any(not math.isfinite(x) or x < 0 for x in color):
        raise ValueError(f'{material.name} 的 color 分量必须有限且不小于 0')
    params = dict(color=color)
    entry = dict(name=material.name, closure='transparent', params=params)
    if graph:
        entry['graph'] = graph
    return entry, {}


def _closure_graph_entry(material, surface_sock, defaults, scales, texspaces):
    graph, _folded, _uses_object = NODE_GRAPH.build_graph(
        material.name, surface_sock, CAPS, scales, texspaces, closure='graph', principled_defaults=defaults
    )
    return dict(name=material.name, closure='graph', params={}, graph=graph), {}


def _read_volume_rgb(owner, shader, name, default):
    sock = _enabled_socket(shader, name)
    val = list(default) if sock is None else list(constant_value(sock))[:3]
    if len(val) != 3 or any(not math.isfinite(x) or x < 0 for x in val):
        raise GraphError('contract.unsupported-input', f'{owner}：体积节点 {shader.name} 的 {name} 分量必须有限且不小于 0')
    return [float(x) for x in val]


def _read_volume_float(owner, shader, name, default):
    sock = _enabled_socket(shader, name)
    val = float(default if sock is None else constant_value(sock))
    if not math.isfinite(val):
        raise GraphError('contract.unsupported-input', f'{owner}：体积节点 {shader.name} 的 {name} 必须有限')
    return val


def _volume_entry(owner, shader):
    """提取均质体积节点（Volume Absorption / Volume Scatter / Principled Volume 均质子集）。"""
    if shader.type in ('MIX_SHADER', 'ADD_SHADER'):
        raise GraphError('contract.unsupported-input', f'{owner} 的 Volume 连接了闭包混合节点 {shader.bl_idname}（{shader.name}），核心不支持 Volume 端 Mix/Add Shader 组合')
    if shader.type not in ('VOLUME_ABSORPTION', 'VOLUME_SCATTER', 'PRINCIPLED_VOLUME'):
        raise GraphError('contract.unsupported-input', f'{owner} 的 Volume 仅支持 Volume Absorption / Volume Scatter / Principled Volume 均质节点（当前是 {shader.bl_idname}）')
    for sock in shader.inputs:
        if not getattr(sock, 'enabled', True):
            continue
        if sock.is_linked:
            raise GraphError('contract.unsupported-input', f'{owner}：体积节点 {shader.name} 的 {sock.identifier} 接入了连线，非均匀/节点图驱动体积显式拒收')
    if shader.type == 'VOLUME_ABSORPTION':
        color = _read_volume_rgb(owner, shader, 'Color', [0.8, 0.8, 0.8])
        density = _read_volume_float(owner, shader, 'Density', 1.0)
        if density < 0:
            raise GraphError('contract.unsupported-input', f'{owner}：Volume Absorption 的 Density 必须不小于 0')
        return dict(homogeneous=True, kind='absorption', color=color, density=density)
    if shader.type == 'VOLUME_SCATTER':
        phase = getattr(shader, 'phase', 'HENYEY_GREENSTEIN')
        if phase != 'HENYEY_GREENSTEIN':
            raise GraphError('contract.unsupported-input', f'{owner}：Volume Scatter 的 phase={phase} 不支持，仅支持 HENYEY_GREENSTEIN')
        color = _read_volume_rgb(owner, shader, 'Color', [0.8, 0.8, 0.8])
        density = _read_volume_float(owner, shader, 'Density', 1.0)
        aniso = _read_volume_float(owner, shader, 'Anisotropy', 0.0)
        if density < 0:
            raise GraphError('contract.unsupported-input', f'{owner}：Volume Scatter 的 Density 必须不小于 0')
        if not -1.0 <= aniso <= 1.0:
            raise GraphError('contract.unsupported-input', f'{owner}：Volume Scatter 的 Anisotropy 必须在 [-1, 1] 内')
        return dict(homogeneous=True, kind='scatter', color=color, density=density, anisotropy=aniso)
    # VOLUME_PRINCIPLED 均质子集
    bb_intensity = _read_volume_float(owner, shader, 'Blackbody Intensity', 0.0)
    if bb_intensity != 0.0:
        raise GraphError('contract.unsupported-input', f'{owner}：Principled Volume 的 Blackbody Intensity={bb_intensity} 不支持黑体辐射，仅支持为 0')
    color_attr = _enabled_socket(shader, 'Color Attribute')
    if color_attr is not None and str(constant_value(color_attr)).strip():
        raise GraphError('contract.unsupported-input', f'{owner}：Principled Volume 指定了 Color Attribute（非均匀体积属性），显式拒收')
    density_attr = _enabled_socket(shader, 'Density Attribute')
    if density_attr is not None:
        da = str(constant_value(density_attr)).strip()
        if da and da != 'density':
            raise GraphError('contract.unsupported-input', f'{owner}：Principled Volume 指定了自定义 Density Attribute={da!r}（非均匀体积属性），显式拒收')
    temp_attr = _enabled_socket(shader, 'Temperature Attribute')
    if temp_attr is not None:
        ta = str(constant_value(temp_attr)).strip()
        if ta and ta != 'temperature':
            raise GraphError('contract.unsupported-input', f'{owner}：Principled Volume 指定了自定义 Temperature Attribute={ta!r}，显式拒收')
    color = _read_volume_rgb(owner, shader, 'Color', [0.5, 0.5, 0.5])
    density = _read_volume_float(owner, shader, 'Density', 1.0)
    aniso = _read_volume_float(owner, shader, 'Anisotropy', 0.0)
    abs_color = _read_volume_rgb(owner, shader, 'Absorption Color', [0.0, 0.0, 0.0])
    em_strength = _read_volume_float(owner, shader, 'Emission Strength', 0.0)
    em_color = _read_volume_rgb(owner, shader, 'Emission Color', [1.0, 1.0, 1.0])
    if density < 0:
        raise GraphError('contract.unsupported-input', f'{owner}：Principled Volume 的 Density 必须不小于 0')
    if not -1.0 <= aniso <= 1.0:
        raise GraphError('contract.unsupported-input', f'{owner}：Principled Volume 的 Anisotropy 必须在 [-1, 1] 内')
    if em_strength < 0:
        raise GraphError('contract.unsupported-input', f'{owner}：Principled Volume 的 Emission Strength 必须不小于 0')
    return dict(
        homogeneous=True,
        kind='principled',
        color=color,
        density=density,
        anisotropy=aniso,
        absorptionColor=abs_color,
        emissionStrength=em_strength,
        emissionColor=em_color,
    )


def _solid_angle_winding(point, v0, v1, v2):
    """Van Oosterom & Strackee 闭壳立体角绕数：点严格在壳内时 |W| ≈ 1，壳外时 ≈ 0，无射线擦边退化。"""
    a = v0 - point
    b = v1 - point
    c = v2 - point
    la = np.linalg.norm(a, axis=1)
    lb = np.linalg.norm(b, axis=1)
    lc = np.linalg.norm(c, axis=1)
    num = np.einsum('ij,ij->i', a, np.cross(b, c))
    den = (
        la * lb * lc
        + np.einsum('ij,ij->i', a, b) * lc
        + np.einsum('ij,ij->i', b, c) * la
        + np.einsum('ij,ij->i', c, a) * lb
    )
    return float(np.sum(2.0 * np.arctan2(num, den)) / (4.0 * math.pi))


def _check_closed_manifold(obj, mesh, material_names, matrix_world=None):
    """检查挂载物体体积的三角化网格是否为朝向正确的可定向闭合流形：
    非空、无世界尺度零面积/退化三角形、每条无向边恰好属于 2 个三角形、共享边绕序相反，
    且每个连通闭壳按嵌套层级校验有效有向体积（外壳 > 0、内腔壳 < 0）。"""
    mesh.calc_loop_triangles()
    n_tris = len(mesh.loop_triangles)
    if n_tris == 0:
        raise GraphError('contract.unsupported-input', f'物体 {obj.name} 挂载了体积材质（{", ".join(material_names)}），但网格没有三角形，不是闭合流形')
    tri_loops = mesh_field(mesh.loop_triangles, 'loops', 3, np.int32).reshape(-1, 3)
    loop_verts = mesh_field(mesh.loops, 'vertex_index', 1, np.int32)
    tri_verts = loop_verts[tri_loops]
    if np.any((tri_verts[:, 0] == tri_verts[:, 1]) | (tri_verts[:, 1] == tri_verts[:, 2]) | (tri_verts[:, 2] == tri_verts[:, 0])):
        raise GraphError('contract.unsupported-input', f'物体 {obj.name} 挂载了体积材质（{", ".join(material_names)}），但网格包含退化三角形，无法保证闭合体积堆栈')
    verts_co = mesh_field(mesh.vertices, 'co', 3, np.float32).reshape(-1, 3).astype(np.float64)
    if matrix_world is not None:
        lin = np.array(matrix_world, dtype=np.float64)[:3, :3]
        det = float(np.linalg.det(lin))
        verts_w = verts_co @ lin.T
    else:
        det = 1.0
        verts_w = verts_co
    v0_w = verts_w[tri_verts[:, 0]]
    v1_w = verts_w[tri_verts[:, 1]]
    v2_w = verts_w[tri_verts[:, 2]]
    cross_w = np.cross(v1_w - v0_w, v2_w - v0_w)
    cross_w_sq = np.einsum('ij,ij->i', cross_w, cross_w)
    zero_area = int(np.sum((~np.isfinite(cross_w_sq)) | (cross_w_sq <= 1e-24)))
    if zero_area > 0:
        raise GraphError(
            'contract.unsupported-input',
            f'物体 {obj.name} 挂载了体积材质（{", ".join(material_names)}），但网格包含 {zero_area} 个零面积或共线退化三角形，无法保证闭合体积法线与堆栈一致，显式拒收。')
    d0 = tri_verts[:, [0, 1]]
    d1 = tri_verts[:, [1, 2]]
    d2 = tri_verts[:, [2, 0]]
    dir_edges = np.concatenate([d0, d1, d2], axis=0)
    undir_edges = np.sort(dir_edges, axis=1)
    n_verts = max(len(mesh.vertices), 1)
    undir_keys = undir_edges[:, 0].astype(np.int64) * np.int64(n_verts) + undir_edges[:, 1].astype(np.int64)
    order = np.argsort(undir_keys, kind='mergesort')
    sorted_keys = undir_keys[order]
    _, counts = np.unique(sorted_keys, return_counts=True)
    open_edges = int(np.sum(counts == 1))
    non_manifold = int(np.sum(counts > 2))
    if open_edges > 0 or non_manifold > 0:
        raise GraphError(
            'contract.unsupported-input',
            f'物体 {obj.name} 挂载了体积材质（{", ".join(material_names)}），但网格不是闭合流形'
            f'（边界开放边 {open_edges} 条、非流形边 {non_manifold} 条）：未闭合网格会导致体积堆栈泄漏，显式拒收。')
    dir_keys = dir_edges[:, 0].astype(np.int64) * np.int64(n_verts) + dir_edges[:, 1].astype(np.int64)
    _, dir_counts = np.unique(dir_keys, return_counts=True)
    winding_conflicts = int(np.sum(dir_counts > 1))
    if winding_conflicts > 0:
        raise GraphError(
            'contract.unsupported-input',
            f'物体 {obj.name} 挂载了体积材质（{", ".join(material_names)}），但网格存在 {winding_conflicts} 条共享边绕序冲突（相邻面法线翻转/不可定向）：'
            '会导致体积堆栈入出反转，请统一网格法线朝向后重试。')
    # 按共享无向边拆分连通闭壳（每条无向边已证恰好属于 2 个三角形）
    parent = list(range(n_tris))

    def find(x):
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    tri_pairs = (order % n_tris).reshape(-1, 2).tolist()
    for t1, t2 in tri_pairs:
        r1, r2 = find(t1), find(t2)
        if r1 != r2:
            parent[r2] = r1
    groups = {}
    for ti in range(n_tris):
        groups.setdefault(find(ti), []).append(ti)
    # 渲染器与 Cycles 均对负行列式实例翻转几何法线（SD_OBJECT_NEGATIVE_SCALE / 展平换绕序），
    # 故运行时有效法线对应的世界空间有向体积为 sign(det) * 6V_world_raw = |det| * 6V_local。
    det_sign = -1.0 if det < 0.0 else 1.0
    shells = []
    for tris_list in groups.values():
        idx = np.asarray(tris_list, dtype=np.int32)
        s0, s1, s2 = v0_w[idx], v1_w[idx], v2_w[idx]
        origin = s0[0]
        six_vol_raw = float(np.sum(np.einsum('ij,ij->i', s0 - origin, np.cross(s1 - origin, s2 - origin))))
        six_vol_eff = det_sign * six_vol_raw
        if not math.isfinite(six_vol_eff) or abs(six_vol_eff) <= 1e-24:
            raise GraphError(
                'contract.unsupported-input',
                f'物体 {obj.name} 挂载了体积材质（{", ".join(material_names)}），但包含有效体积为零的退化闭壳，显式拒收。')
        pts_all = np.concatenate([s0, s1, s2], axis=0)
        bb_min = pts_all.min(axis=0)
        bb_max = pts_all.max(axis=0)
        best_tri = int(np.argmax(cross_w_sq[idx]))
        probe = (s0[best_tri] + s1[best_tri] + s2[best_tri]) / 3.0
        shells.append((six_vol_eff, bb_min, bb_max, probe, s0, s1, s2))
    for i, (six_vol_i, _min_i, _max_i, probe_i, _s0, _s1, _s2) in enumerate(shells):
        depth = 0
        if len(shells) > 1:
            abs_vol_i = abs(six_vol_i)
            for j, (six_vol_j, min_j, max_j, _pj, s0_j, s1_j, s2_j) in enumerate(shells):
                if i == j or abs(six_vol_j) <= abs_vol_i:
                    continue
                if np.any(probe_i < min_j - 1e-9) or np.any(probe_i > max_j + 1e-9):
                    continue
                if round(abs(_solid_angle_winding(probe_i, s0_j, s1_j, s2_j))) % 2 == 1:
                    depth += 1
        want_positive = (depth % 2 == 0)
        if (want_positive and six_vol_i < 0.0) or (not want_positive and six_vol_i > 0.0):
            kind_desc = '外壳（偶数嵌套层）法线朝内/整壳反向' if want_positive else '内腔壳（奇数嵌套层）法线朝外'
            raise GraphError(
                'contract.unsupported-input',
                f'物体 {obj.name} 挂载了体积材质（{", ".join(material_names)}），但闭壳朝向错误（{kind_desc}）：'
                '会导致体积堆栈入出反转与前景体积丢失，请翻转法线使外壳朝外、内腔朝内后重试。')


def material_entry(material, defaults, scales=(1.0,), texspaces=DEFAULT_TEXSPACES):
    """scales：用这个材质的网格预乘进顶点的缩放（static_geometry），物体坐标的补偿要用；
    texspaces：用这个材质的网格的纹理空间 ((location, size), ...) 或不支持原因字符串，切线生成坐标要用"""
    tree = material.node_tree
    if not tree or not material.use_nodes:
        raise ValueError(f'{material.name} 没有 Principled BSDF 节点树')
    output = active_output(tree, 'OUTPUT_MATERIAL')
    if any(s.is_linked for s in output.inputs if s.name not in ('Surface', 'Volume')):
        raise GraphError('contract.unsupported-input', f'{material.name} 有表面与体积以外的输出连线')
    vol_sock = _enabled_socket(output, 'Volume')
    vol_link = source_node(vol_sock) if vol_sock is not None else None
    volume = _volume_entry(f'材质 {material.name}', vol_link[0]) if vol_link else None
    surface_sock = _enabled_socket(output, 'Surface')
    surface = source_node(surface_sock) if surface_sock is not None else None
    if not surface:
        if volume is not None:
            return dict(name=material.name, closure='volume_only', params={}, volume=volume), {}
        raise GraphError('contract.unsupported-input', f'{material.name} 的 Surface 与 Volume 均未连接着色器节点')

    def with_volume(res):
        entry, extra = res
        if volume is not None:
            entry['volume'] = volume
        return entry, extra

    shader = surface[0]
    if shader.type == 'BSDF_GLASS':
        return with_volume(_glass_entry(material, shader, scales, texspaces))
    if shader.type == 'BSDF_REFRACTION':
        return with_volume(_refraction_entry(material, shader, scales, texspaces))
    if shader.type == 'SUBSURFACE_SCATTERING':
        return with_volume(_subsurface_entry(material, shader, scales, texspaces))
    if shader.type == 'BSDF_TRANSLUCENT':
        return with_volume(_translucent_entry(material, shader, scales, texspaces))
    if shader.type == 'EMISSION':
        return with_volume(_emission_entry(material, shader, scales, texspaces))
    if shader.type == 'BSDF_TRANSPARENT':
        return with_volume(_transparent_entry(material, shader, scales, texspaces))
    if shader.type in ('MIX_SHADER', 'ADD_SHADER', 'GROUP'):
        return with_volume(_closure_graph_entry(material, surface_sock, defaults, scales, texspaces))
    if shader.type != 'BSDF_PRINCIPLED':
        raise GraphError('contract.unsupported-input', f'材质 {material.name} 的 Surface 必须连接 Principled / Glass / Refraction / Subsurface Scattering / Translucent / Emission / Transparent 或闭包组合着色器（当前是 {shader.bl_idname}）')
    dist = getattr(shader, 'distribution', 'MULTI_GGX')
    if dist != 'MULTI_GGX':
        raise GraphError('contract.unsupported-input', f'材质 {material.name}：Principled 的 distribution={dist} 核心不支持，仅支持 MULTI_GGX')
    unexported = {}
    aniso_sock = shader.inputs['Anisotropic']
    aniso_maybe_on = aniso_sock.is_linked or constant_value(aniso_sock) >= NODE_GRAPH.ANISOTROPIC_CUTOFF
    spec_linked = shader.inputs['Specular IOR Level'].is_linked
    n2a_linked = any(shader.inputs[n].is_linked for n in ('IOR', 'Transmission Weight', 'Specular Tint') if n in shader.inputs)
    sss_sock = _enabled_socket(shader, 'Subsurface Weight')
    sss_maybe_on = sss_sock is not None and (sss_sock.is_linked or constant_value(sss_sock) > 0.0)
    n2b_linked = sss_maybe_on and any(
        (sock := _enabled_socket(shader, n)) is not None and sock.is_linked
        for n in ('Subsurface Weight', 'Subsurface Radius', 'Subsurface Scale', 'Subsurface IOR', 'Subsurface Anisotropy'))
    em_strength_sock = _enabled_socket(shader, 'Emission Strength')
    em_color_sock = _enabled_socket(shader, 'Emission Color')
    em_linked = (
        (em_strength_sock is not None and em_strength_sock.is_linked)
        or (em_color_sock is not None and em_color_sock.is_linked and not gated_off(shader, 'Emission Color'))
    )
    thin_sock = _enabled_socket(shader, 'Thin Wall')
    if thin_sock is not None and thin_sock.is_linked and not gated_off(shader, 'Thin Wall'):
        raise GraphError('contract.unsupported-input', f'材质 {material.name}：Principled 的 Thin Wall 不支持连线')
    linked = any(shader.inputs[n].is_linked for n in ('Base Color', 'Metallic', 'Roughness', 'Normal'))
    graph, uses_object, em_folded = None, False, {}

    def apply_thin_wall(p, g):
        if thin_sock is None or thin_sock.is_linked:
            return
        trans_on = (g is not None and 'transmissionWeight' in g['outputs']) or p.get('transmissionWeight', 0.0) > 0.0
        sss_on = (g is not None and 'subsurfaceWeight' in g['outputs']) or p.get('subsurfaceWeight', 0.0) > 0.0
        if (trans_on or sss_on) and bool(constant_value(thin_sock)):
            p['thinWall'] = True

    def apply_sss_method(p, g):
        sss_on = (g is not None and 'subsurfaceWeight' in g['outputs']) or p.get('subsurfaceWeight', 0.0) > 0.0
        if not sss_on:
            return
        raw_method = getattr(shader, 'subsurface_method', 'RANDOM_WALK')
        method = SSS_METHODS.get(raw_method)
        if method is None:
            raise GraphError('contract.unsupported-input', f'材质 {material.name}：Principled 的 subsurface_method={raw_method} 核心不支持，仅支持 RANDOM_WALK、BURLEY 与 RANDOM_WALK_SKIN')
        p['subsurfaceMethod'] = method

    def as_graph():
        g, folded, obj = NODE_GRAPH.build_graph(material.name, shader, CAPS, scales, texspaces)
        p = {}
        # 节点图接走的参数照样在 params 里写一个值（契约 3.5 的必填项），取插口上留着的常数
        for name, key in [('Base Color', 'baseColor'), ('Metallic', 'metallic'), ('Roughness', 'roughness')]:
            value = folded.get(key, constant_value(shader.inputs[name]))
            p[key] = value[:3] if key == 'baseColor' else value
        for key in ('specularIorLevel', 'anisotropic', 'anisotropicRotation', 'ior', 'transmissionWeight', 'specularTint',
                    'subsurfaceWeight', 'subsurfaceRadius', 'subsurfaceScale', 'subsurfaceIor', 'subsurfaceAnisotropy'):
            if key in folded:
                p[key] = folded[key]
        em_f = {k: folded[k] for k in ('emissionColor', 'emissionStrength') if k in folded}
        apply_thin_wall(p, g)
        apply_sss_method(p, g)
        return g, p, obj, em_f

    if spec_linked or aniso_maybe_on or n2a_linked or n2b_linked or em_linked:
        # 新输入接了线或各向异性可能起作用（起作用时必须写 graph.outputs.tangent，不与 pattern 共存）：整棵树进节点图
        graph, params, uses_object, em_folded = as_graph()
        pattern, mix = [], {}
    else:
        try:
            params, pattern, mix = fixed_chain(material, shader)
            spec = constant_value(shader.inputs['Specular IOR Level'])
            if spec != defaults['Specular IOR Level']:
                params['specularIorLevel'] = spec
            if 'IOR' in shader.inputs:
                ior_val = float(constant_value(shader.inputs['IOR']))
                if ior_val != defaults['IOR']:
                    params['ior'] = ior_val
            if 'Transmission Weight' in shader.inputs:
                tw_val = float(constant_value(shader.inputs['Transmission Weight']))
                if tw_val != defaults['Transmission Weight']:
                    params['transmissionWeight'] = tw_val
            if 'Specular Tint' in shader.inputs:
                st_val = constant_value(shader.inputs['Specular Tint'])[:3]
                if st_val != defaults['Specular Tint'][:3]:
                    params['specularTint'] = st_val
            if sss_maybe_on:
                sw_val = float(constant_value(sss_sock))
                if sw_val != defaults.get('Subsurface Weight', 0.0):
                    params['subsurfaceWeight'] = sw_val
                if (sock := _enabled_socket(shader, 'Subsurface Radius')) is not None:
                    sr_val = constant_value(sock)[:3]
                    if sr_val != defaults.get('Subsurface Radius', sr_val)[:3]:
                        params['subsurfaceRadius'] = sr_val
                if (sock := _enabled_socket(shader, 'Subsurface Scale')) is not None:
                    sc_val = float(constant_value(sock))
                    if sc_val != defaults.get('Subsurface Scale', sc_val):
                        params['subsurfaceScale'] = sc_val
                if (sock := _enabled_socket(shader, 'Subsurface IOR')) is not None:
                    sior_val = float(constant_value(sock))
                    if sior_val != defaults.get('Subsurface IOR', sior_val):
                        params['subsurfaceIor'] = sior_val
                if (sock := _enabled_socket(shader, 'Subsurface Anisotropy')) is not None:
                    sa_val = float(constant_value(sock))
                    if sa_val != defaults.get('Subsurface Anisotropy', sa_val):
                        params['subsurfaceAnisotropy'] = sa_val
            apply_thin_wall(params, None)
            apply_sss_method(params, None)
        except ValueError:
            if not linked:
                raise
            # 不是「倒角加勾线」那条固定链：整棵树改写成节点图（graph 与 pattern 不同时出现）
            graph, params, uses_object, em_folded = as_graph()
            pattern, mix = [], {}
    linked_bad, changed_bad = [], []
    for socket in shader.inputs:
        if socket.identifier in GRAPH_INPUTS or not socket.enabled:
            continue
        off = gated_off(shader, socket.identifier)
        if socket.is_linked:
            if socket.identifier in ('Emission Color', 'Emission Strength'):
                continue
            if not off:
                linked_bad.append(socket.identifier)
            continue
        if hasattr(socket, 'default_value'):
            value = constant(socket)
            if socket.identifier in NODE_GRAPH.PRINCIPLED:
                # 核心认的输入原值写进场景包，精确比较，不用容差
                if socket.identifier not in defaults or defaults[socket.identifier] != value:
                    unexported[socket.identifier] = value
            elif not off and (socket.identifier not in defaults
                              or not ignored_unchanged(socket.identifier, defaults[socket.identifier], value)):
                changed_bad.append(socket.identifier)
    if linked_bad or changed_bad:
        parts = [f'{"、".join(names)} {why}' for names, why in
                 [(linked_bad, '不支持连线'), (changed_bad, '核心不支持，不能改离默认值')] if names]
        raise GraphError('contract.unsupported-input', f'材质 {material.name}：Principled 的 ' + '；'.join(parts))
    for values in (params, mix):
        for key, value in values.items():
            if key == 'specularIorLevel':
                if not math.isfinite(value) or not 0 <= value <= 1e38:
                    raise ValueError(f'{material.name} 的高光等级必须在 [0, 1e38] 内')
            elif key in ('ior', 'subsurfaceIor'):
                if not math.isfinite(value) or not 0 < value <= 1000:
                    raise ValueError(f'{material.name} 的 {key} 必须在 (0, 1000] 内')
            elif key == 'thinWall':
                if not isinstance(value, bool):
                    raise ValueError(f'{material.name} 的 thinWall 必须是布尔')
            elif key == 'subsurfaceMethod':
                if value not in ('random_walk', 'burley', 'random_walk_skin'):
                    raise ValueError(f'{material.name} 的 subsurfaceMethod 非法：{value}')
            elif key in ('specularTint', 'subsurfaceRadius'):
                if any(not math.isfinite(x) or x < 0 for x in value):
                    raise ValueError(f'{material.name} 的 {key} 分量必须有限且不小于 0')
            elif key == 'subsurfaceScale':
                if not math.isfinite(value) or value < 0:
                    raise ValueError(f'{material.name} 的 subsurfaceScale 必须有限且不小于 0')
            elif key == 'subsurfaceAnisotropy':
                if not math.isfinite(value) or not -1 <= value <= 1:
                    raise ValueError(f'{material.name} 的 subsurfaceAnisotropy 必须在 [-1, 1] 内')
            elif any(not 0 <= x <= 1 for x in (value if isinstance(value, list) else [value])):
                raise ValueError(f'{material.name} 的材质参数超出 [0, 1]')
    # 场景包契约 3.5：自发光 = emissionColor × emissionStrength；取缺省值（强度 0、颜色 [1, 1, 1]）的不写。
    # 强度是 0 且未连线时不发光，颜色照旧留在 unexported，没有自发光的场景导出结果（含 ext）和加这两项之前相同
    em_strength_graph = bool(graph and 'emissionStrength' in graph['outputs'])
    em_color_graph = bool(graph and 'emissionColor' in graph['outputs'])
    strength = em_folded.get('emissionStrength', unexported.pop('Emission Strength', 0))
    if not math.isfinite(strength) or strength < 0:
        raise ValueError(f'{material.name} 的自发光强度是负的或非有限')
    if strength or em_strength_graph:
        if 'emissionColor' in em_folded:
            color = em_folded['emissionColor'][:3]
            unexported.pop('Emission Color', None)
        else:
            unexp_color = unexported.pop('Emission Color', None)
            if unexp_color is not None:
                color = unexp_color[:3]
            elif em_color_sock is not None:
                color = constant_value(em_color_sock)[:3]
            else:
                color = [1, 1, 1]
        if any(not math.isfinite(c) or c < 0 for c in color):
            raise ValueError(f'{material.name} 的自发光颜色是负的或非有限')
        if strength:
            params['emissionStrength'] = strength
        if not em_color_graph and color != [1, 1, 1]:
            params['emissionColor'] = color
    entry = dict(name=material.name, closure='surface', params=params)
    if pattern:
        entry['pattern'] = pattern
    if graph:
        entry['graph'] = graph
    if volume is not None:
        entry['volume'] = volume
    return entry, unexported


def fixed_chain(material, shader):
    """「倒角加勾线」那条固定节点链，写成图案节点 pattern；树不是这个形状时抛 ValueError"""
    params, pattern, mix = {}, [], {}
    ramp = None

    def read_ramp(socket):
        nonlocal ramp
        link = source_node(socket)
        if not link:
            raise ValueError(f'{material.name} 的混合因子没有接平滑阶梯')
        node, port = link
        if node.type != 'MAP_RANGE' or node.data_type != 'FLOAT' or node.interpolation_type != 'SMOOTHSTEP' or port != 'Result':
            raise ValueError(f'{material.name} 的混合因子接了不支持的 {node.name}.{port}')
        if ramp is not None:
            if ramp != node:
                raise ValueError(f'{material.name} 有多条不同的勾线链')
            return
        ramp = node
        lo, hi, out_lo, out_hi = (constant(s) for s in node.inputs[1:5])
        if lo >= hi or (out_lo, out_hi) != (0, 1):
            raise ValueError(f'{material.name} 的平滑阶梯区间不受支持')
        occlusion = source_node(node.inputs[0])
        if not occlusion or occlusion[0].type != 'AMBIENT_OCCLUSION' or occlusion[1] != 'AO':
            raise ValueError(f'{material.name} 的平滑阶梯输入必须是 AO')
        ao = occlusion[0]
        if ao.inside or ao.inputs['Normal'].is_linked:
            raise ValueError(f'{material.name} 的 AO 内侧或法线输入不受支持')
        distance = constant(ao.inputs['Distance'])
        if distance <= 0:
            raise ValueError(f'{material.name} 的 AO 距离必须大于 0')
        pattern.extend([dict(node='ao', distance=distance, samples=ao.samples, onlyLocal=ao.only_local, out='ao'),
                        {'node': 'smoothstep', 'in': 'ao', 'edges': [lo, hi], 'out': 'line'}])

    normal = source_node(shader.inputs['Normal'])
    if normal:
        node = normal[0]
        if node.type != 'BEVEL' or node.inputs['Normal'].is_linked:
            raise ValueError(f'{material.name} 的法线输入不支持 {node.name}')
        radius = constant(node.inputs['Radius'])
        if radius <= 0:
            raise ValueError(f'{material.name} 的 bevel 半径必须大于 0')
        pattern.append(dict(node='bevel', radius=radius, samples=node.samples, out='normal'))
    for name, key in [('Base Color', 'baseColor'), ('Metallic', 'metallic'), ('Roughness', 'roughness')]:
        socket = shader.inputs[name]
        link = source_node(socket)
        if link is None:
            value = constant(socket)
            params[key] = value[:3] if key == 'baseColor' else value
        elif key == 'baseColor':
            node = link[0]
            if node.bl_idname != 'ShaderNodeMixRGB' or node.blend_type != 'MIX' or node.use_clamp:
                raise ValueError(f'{material.name} 的 {name} 不支持 {node.name}')
            read_ramp(node.inputs[0])
            params[key], mix[key] = constant(node.inputs[1])[:3], constant(node.inputs[2])[:3]
        else:
            node = link[0]
            if node.type != 'MAP_RANGE' or node.data_type != 'FLOAT' or node.interpolation_type != 'LINEAR' or link[1] != 'Result':
                raise ValueError(f'{material.name} 的 {name} 不支持 {node.name}')
            if (constant(node.inputs[1]), constant(node.inputs[2])) != (0, 1):
                raise ValueError(f'{material.name} 的 {name} 映射输入区间必须是 [0, 1]')
            read_ramp(node.inputs[0])
            params[key], mix[key] = constant(node.inputs[3]), constant(node.inputs[4])
    if mix:
        pattern.append(dict(node='mix', by='line', set=mix))
    return params, pattern, mix


def mesh_field(collection, key, components, dtype):
    values = np.empty(len(collection) * components, dtype=dtype)
    collection.foreach_get(key, values)
    return values if components == 1 else values.reshape(-1, components)


# 同一张面三角化出来、法线与面法线反向的三角形，合计面积超过这个数（平方米，照每个实例自己的矩阵量到世界尺度）就拒绝导出。
# 1 mm²：倒角在角上留下的碎片实测都比它小（大场景里最大的一个网格合计不到 0.1 mm²）
FOLDED_MAX_AREA = 1e-6


def folded_triangles(mesh):
    """面自相交的痕迹：同一张面三角化出来的三角形里，法线与这张面的法线反向（点积小于 0）的那些。自相交的面三角化后，它们
    和同一张面里别的三角形叠在一起、朝向相反，光线打到哪一片由求交器在等距离时的取舍决定，渲染结果没有定义。mesh 已经算过
    loop_triangles。返回 (这样的面有几张, 这些三角形三个角的局部坐标，形状 n×3×3)。"""
    if not len(mesh.loop_triangles):
        return 0, np.zeros((0, 3, 3))
    polygon = mesh_field(mesh.loop_triangles, 'polygon_index', 1, np.int32)
    triangle = mesh_field(mesh.loop_triangles, 'normal', 3, np.float32)
    face = mesh_field(mesh.polygons, 'normal', 3, np.float32)
    folded = np.einsum('ij,ij->i', triangle, face[polygon]) < 0
    corners = mesh_field(mesh.loop_triangles, 'vertices', 3, np.int32)[folded]
    co = mesh_field(mesh.vertices, 'co', 3, np.float32).astype(np.float64)
    return int(np.unique(polygon[folded]).size), co[corners]


def folded_area(corners, matrix):
    """folded_triangles 的三角形经实例矩阵（取 3×3）变到世界之后的总面积，平方米。非均匀缩放照实际的算。"""
    if not len(corners):
        return 0.0
    world = corners @ np.asarray(matrix, dtype=np.float64)[:3, :3].T
    return float(0.5 * np.linalg.norm(np.cross(world[:, 1] - world[:, 0], world[:, 2] - world[:, 0]), axis=1).sum())


def mesh_parts(mesh, scale, repaired):
    mesh.calc_loop_triangles()
    pos = mesh_field(mesh.vertices, 'co', 3, np.float32).astype(np.float64)
    normals = mesh_field(mesh.corner_normals, 'vector', 3, np.float32).astype(np.float64)
    vertex = mesh_field(mesh.loops, 'vertex_index', 1, np.int32)
    triangles = mesh_field(mesh.loop_triangles, 'loops', 3, np.int32)
    slots = mesh_field(mesh.loop_triangles, 'material_index', 1, np.int32)
    zero = np.flatnonzero(np.linalg.norm(normals, axis=1) == 0)
    if zero.size:
        # 同一多边形的环只对应一张面。面也退化时填 +Z，并分别记账。
        polygon = mesh_field(mesh.loop_triangles, 'polygon_index', 1, np.int32)
        faces = mesh_field(mesh.polygons, 'normal', 3, np.float32)
        loop_face = np.zeros(len(normals), dtype=np.int32)
        loop_face[triangles.ravel()] = np.repeat(polygon, 3)
        fallback = faces[loop_face[zero]]
        flat = np.linalg.norm(fallback, axis=1) == 0
        fallback[flat] = (0, 0, 1)
        normals[zero] = fallback
        repaired['face'] += int((~flat).sum())
        repaired['fallbackZ'] += int(flat.sum())
    positions = ((pos @ AXIS[:3, :3].T) * scale).astype('<f4')
    normals = ((normals / np.linalg.norm(normals, axis=1, keepdims=True)) @ AXIS[:3, :3].T).astype('<f4')
    if not np.isfinite(positions).all() or not np.isfinite(normals).all():
        raise ValueError(f'{mesh.name} 的顶点或法线非有限')
    for slot in np.unique(slots):
        loops = triangles[slots == slot].ravel()
        keys = np.column_stack((vertex[loops], normals[loops].view('<i4')))
        unique, indices = np.unique(keys, axis=0, return_inverse=True)
        yield int(slot), (positions[unique[:, 0]], unique[:, 1:].copy().view('<f4'), indices.astype('<u4').ravel())


def write_glb(path, meshes):
    """网格数据按 accessor 顺序连续放置，三种元素都是 4 字节对齐。"""
    buffers, views, accessors, definitions = [], [], [], []
    offset = 0
    for name, (pos, normals, indices) in meshes:
        first = len(accessors)
        for array, kind, dtype, target in ((pos, 'VEC3', 5126, 34962), (normals, 'VEC3', 5126, 34962),
                                           (indices, 'SCALAR', 5125, 34963)):
            accessor = dict(bufferView=len(views), componentType=dtype, count=len(array), type=kind)
            if array is pos:
                accessor.update(min=pos.min(axis=0).tolist(), max=pos.max(axis=0).tolist())
            views.append(dict(buffer=0, byteOffset=offset, byteLength=array.nbytes, target=target))
            accessors.append(accessor)
            buffers.append(array)
            offset += array.nbytes
        primitive = dict(attributes=dict(POSITION=first, NORMAL=first + 1), indices=first + 2, mode=4)
        definitions.append(dict(name=name, primitives=[primitive]))
    doc = dict(asset=dict(version='2.0', generator=EXPORTER), buffers=[dict(byteLength=offset)],
               bufferViews=views, accessors=accessors, meshes=definitions)
    text = js_compact(doc).encode('utf-8')
    text += b' ' * (-len(text) % 4)
    with path.open('wb') as stream:
        stream.write(struct.pack('<4sIII4s', b'glTF', 2, 28 + len(text) + offset, len(text), b'JSON'))
        stream.write(text)
        stream.write(struct.pack('<I4s', offset, b'BIN\0'))
        for array in buffers:
            stream.write(np.ascontiguousarray(array))


def _parse_world_env_size(raw):
    if isinstance(raw, str):
        text = raw.strip()
        if 'x' in text.lower():
            parts = text.lower().split('x')
            if len(parts) != 2 or not all(p.strip().isdigit() for p in parts):
                raise ValueError(f'worldEnvSize 格式非法：{raw!r}（应为 WxH 或 [W, H]）')
            w, h = int(parts[0].strip()), int(parts[1].strip())
        else:
            raw = json.loads(text)
            return _parse_world_env_size(raw)
    elif isinstance(raw, (list, tuple)) and len(raw) == 2 and all(isinstance(v, int) and not isinstance(v, bool) for v in raw):
        w, h = int(raw[0]), int(raw[1])
    else:
        raise ValueError(f'worldEnvSize 须为两个正整数 [width, height]，收到 {raw!r}')
    if not (4 <= w <= WORLD_ENV_MAX_DIM and 4 <= h <= WORLD_ENV_MAX_DIM):
        raise ValueError(f'worldEnvSize 超出允许范围 [4, {WORLD_ENV_MAX_DIM}]：{[w, h]}')
    if w * h * 12 > WORLD_ENV_MAX_BYTES:
        raise ValueError(f'worldEnvSize {[w, h]} 对应 {w * h * 12} 字节，超过环境贴图单文件上限 {WORLD_ENV_MAX_BYTES}')
    return w, h


def _world_env_size(job=None):
    if isinstance(job, dict) and job.get('worldEnvSize') is not None:
        return _parse_world_env_size(job['worldEnvSize'])
    env_override = os.environ.get('BEIMING_WORLD_ENV_SIZE')
    if env_override:
        return _parse_world_env_size(env_override)
    return WORLD_ENV_DEFAULT_SIZE


def _world_needs_bake(world):
    if world is None or not (world.use_nodes and world.node_tree):
        return False
    output = active_output(world.node_tree, 'OUTPUT_WORLD')
    source = source_node(output.inputs['Surface'])
    if not source:
        return False
    node = source[0]
    if node.type == 'BACKGROUND' and not node.inputs['Color'].is_linked and not node.inputs['Strength'].is_linked:
        return False
    return True


def _round_sig_value(val):
    if isinstance(val, bool):
        return val
    if isinstance(val, int):
        return val
    if isinstance(val, float):
        return round(val, 7) if math.isfinite(val) else repr(val)
    if isinstance(val, str) or val is None:
        return val
    if hasattr(val, '__len__'):
        return tuple(_round_sig_value(x) for x in val)
    return repr(val)


def _socket_default_sig(sock):
    if not hasattr(sock, 'default_value'):
        return ('no_default',)
    return _round_sig_value(constant_value(sock))


def _socket_sig(sock):
    if sock.is_linked:
        return ('linked',)
    return _socket_default_sig(sock)


def _node_sig(node, scene, dg=None):
    attrs = []
    for prop in node.bl_rna.properties:
        pid = prop.identifier
        if pid in _WORLD_UI_RNA_PROPS:
            continue
        if prop.type in ('BOOLEAN', 'INT', 'FLOAT', 'ENUM', 'STRING'):
            try:
                attrs.append((pid, _round_sig_value(getattr(node, pid))))
            except Exception as exc:
                logging.getLogger(__name__).debug('skip unreadable node property %s: %s', pid, exc)
    if hasattr(node, 'color_ramp') and node.color_ramp is not None:
        cr = node.color_ramp
        attrs.append((
            'color_ramp', cr.color_mode, cr.interpolation, getattr(cr, 'hue_interpolation', None),
            tuple((_round_sig_value(float(e.position)), _round_sig_value([float(c) for c in e.color])) for e in cr.elements),
        ))
    mapping = getattr(node, 'mapping', None)
    if mapping is not None and hasattr(mapping, 'curves'):
        attrs.append((
            'curve_mapping', bool(getattr(mapping, 'use_clip', False)),
            _round_sig_value(float(getattr(mapping, 'clip_min_x', 0.0))),
            _round_sig_value(float(getattr(mapping, 'clip_min_y', 0.0))),
            _round_sig_value(float(getattr(mapping, 'clip_max_x', 1.0))),
            _round_sig_value(float(getattr(mapping, 'clip_max_y', 1.0))),
            tuple(
                (getattr(curve, 'extend', ''), tuple((_round_sig_value([float(c) for c in pt.location]), getattr(pt, 'handle_type', '')) for pt in curve.points))
                for curve in mapping.curves
            ),
        ))
    img = getattr(node, 'image', None)
    if img is not None:
        cs = getattr(getattr(img, 'colorspace_settings', None), 'name', '')
        attrs.append(('image', img.name, img.filepath, tuple(img.size), getattr(img, 'source', ''), cs, getattr(img, 'alpha_mode', '')))
        iu = getattr(node, 'image_user', None)
        if iu is not None:
            iu_sig = (
                int(getattr(iu, 'frame_current', 0)),
                int(getattr(iu, 'frame_offset', 0)),
                int(getattr(iu, 'frame_start', 0)),
                int(getattr(iu, 'frame_duration', 0)),
                bool(getattr(iu, 'use_cyclic', False)),
                bool(getattr(iu, 'use_auto_refresh', False)),
            )
            if getattr(img, 'source', '') in ('SEQUENCE', 'MOVIE') and int(getattr(iu, 'frame_duration', 0)) > 1:
                iu_sig = (*iu_sig, int(getattr(scene, 'frame_current', 0)))
            attrs.append(('image_user', iu_sig))
    obj = getattr(node, 'object', None)
    if obj is not None:
        eval_obj = obj.evaluated_get(dg) if (dg is not None and hasattr(obj, 'evaluated_get')) else obj
        mat = tuple(_round_sig_value(float(x)) for row in eval_obj.matrix_world for x in row)
        attrs.append(('object', obj.name, mat))
    inputs = tuple((s.identifier, _socket_sig(s)) for s in node.inputs)
    # 输出插口（如 ShaderNodeValue / ShaderNodeRGB）即便连线也携带可关键帧驱动的 default_value，必须纳入签名。
    outputs = tuple((s.identifier, _socket_default_sig(s)) for s in node.outputs)
    return (node.name, getattr(node, 'bl_idname', ''), node.type, bool(getattr(node, 'mute', False)), tuple(sorted(attrs)), inputs, outputs)


def _walk_world_surface(tree, start_socket, scene, dg=None, multi_frame=False):
    """递归遍历从 World Surface 输出可达的活动节点图（含嵌套 ShaderNodeGroup），
    拒收单张等距贴图无法表达的射线/相机/物体上下文节点，并返回确定性节点与连线签名。"""
    nodes_sig = {}
    links_sig = set()
    visited_sockets = set()

    def _find_matching_socket(sockets, identifier, name):
        for s in sockets:
            if s.identifier == identifier:
                return s
        for s in sockets:
            if s.name == name and getattr(s, 'type', '') != 'CUSTOM':
                return s
        return None

    def _visit_socket(cur_tree, sock, group_stack, prefix, active_trees):
        sock_key = (prefix, sock.node.name, sock.identifier, sock.is_output)
        if sock_key in visited_sockets:
            return
        visited_sockets.add(sock_key)
        valid_links = [l for l in sock.links if l.is_valid and not l.is_muted]
        for link in valid_links:
            src = link.from_node
            out_sock = link.from_socket
            links_sig.add((prefix, src.name, out_sock.identifier, link.to_node.name, link.to_socket.identifier))
            if src.type == 'REROUTE':
                _visit_socket(cur_tree, src.inputs[0], group_stack, prefix, active_trees)
                continue
            if src.type == 'GROUP_INPUT':
                if not group_stack:
                    continue
                parent_tree, group_node, parent_prefix = group_stack[-1]
                outer_sock = _find_matching_socket(group_node.inputs, out_sock.identifier, out_sock.name)
                if outer_sock is not None:
                    _visit_socket(parent_tree, outer_sock, group_stack[:-1], parent_prefix, active_trees)
                continue
            if src.type == 'GROUP':
                node_key = (prefix, src.name)
                if node_key not in nodes_sig:
                    nodes_sig[node_key] = _node_sig(src, scene, dg)
                sub_tree = src.node_tree
                if sub_tree is None:
                    raise ValueError(f'世界节点组 {src.name} 未绑定 node_tree')
                if dg is not None and hasattr(sub_tree, 'evaluated_get'):
                    sub_tree = sub_tree.evaluated_get(dg)
                if sub_tree.name in active_trees:
                    raise ValueError(f'世界节点组 {sub_tree.name} 存在循环引用')
                group_outputs = [n for n in sub_tree.nodes if n.type == 'GROUP_OUTPUT']
                active_outs = [n for n in group_outputs if getattr(n, 'is_active_output', False)]
                if active_outs:
                    group_outputs = active_outs
                sub_prefix = f'{prefix}/{src.name}[{sub_tree.name}]'
                next_stack = (*group_stack, (cur_tree, src, prefix))
                next_trees = active_trees | {sub_tree.name}
                for go in group_outputs:
                    go_key = (sub_prefix, go.name)
                    if go_key not in nodes_sig:
                        nodes_sig[go_key] = _node_sig(go, scene, dg)
                    matched = _find_matching_socket(go.inputs, out_sock.identifier, out_sock.name)
                    targets = [matched] if matched is not None else [s for s in go.inputs if getattr(s, 'type', '') != 'CUSTOM']
                    for go_sock in targets:
                        _visit_socket(sub_tree, go_sock, next_stack, sub_prefix, next_trees)
                continue
            if src.type in WORLD_UNSUPPORTED_NODES:
                raise GraphError(
                    'contract.unsupported-input',
                    f'世界着色器节点 {src.name}（{src.bl_idname}）依赖光线/相机/物体上下文，单张等距环境贴图无法等价表达，显式拒收',
                )
            if multi_frame and (src.type == 'SCENE_TIME' or src.bl_idname == 'GeometryNodeInputSceneTime'):
                raise GraphError('contract.unsupported-input', f'世界着色器节点 {src.name} 使用 Scene Time，单张环境贴图无法表示多帧时间变化')
            if src.type == 'TEX_COORD' and (out_sock.identifier in WORLD_UNSUPPORTED_TEXCOORD_OUTPUTS or out_sock.name in WORLD_UNSUPPORTED_TEXCOORD_OUTPUTS):
                raise GraphError(
                    'contract.unsupported-input',
                    f'世界着色器节点 {src.name} 使用了 {out_sock.name} 坐标，依赖渲染相机视口，单张等距环境贴图无法等价表达，显式拒收',
                )
            node_key = (prefix, src.name)
            if node_key not in nodes_sig:
                nodes_sig[node_key] = _node_sig(src, scene, dg)
                for in_sock in src.inputs:
                    if getattr(in_sock, 'enabled', True):
                        _visit_socket(cur_tree, in_sock, group_stack, prefix, active_trees)

    _visit_socket(tree, start_socket, (), '', {tree.name})
    return tuple((k, nodes_sig[k]) for k in sorted(nodes_sig)), tuple(sorted(links_sig))


def _world_camera_visibility(world, check_rays=True):
    vis = getattr(world, 'cycles_visibility', None)
    if check_rays:
        for ray in ('diffuse', 'glossy', 'transmission', 'scatter'):
            if getattr(vis, ray, True) is False:
                raise GraphError('contract.unsupported-input', f'世界关闭了 {ray} 射线可见性，场景包仅支持独立设置 camera 可见性')
    return bool(getattr(vis, 'camera', True))


def _world_visible_to_camera(scene, world, check_rays=True):
    # 胶片透明（Film > Transparent）时相机直接看到的背景不进画面、透明度记 0：场景包契约 3.6 里就是背景对相机不可见
    return _world_camera_visibility(world, check_rays) and not scene.render.film_transparent


def _world_signature(scene, dg=None):
    world = scene.world
    if world is None:
        return ('none',)
    if dg is not None and hasattr(world, 'evaluated_get'):
        world = world.evaluated_get(dg)
    if not _world_needs_bake(world):
        return ('const', _collect_world(scene, dg=dg)[0])
    output = active_output(world.node_tree, 'OUTPUT_WORLD')
    vol_sock = _enabled_socket(output, 'Volume')
    vol_link = source_node(vol_sock) if vol_sock is not None else None
    volume = _volume_entry('世界', vol_link[0]) if vol_link else None
    nodes_sig, links_sig = _walk_world_surface(world.node_tree, output.inputs['Surface'], scene, dg=dg)
    return ('linked', _world_visible_to_camera(scene, world), volume, nodes_sig, links_sig)


def _bake_world_env(scene, world, size):
    """用 Cycles 360° 等距柱状全景相机把连线/程序化 World 烘焙为线性 Rec.709 RGB f32（行优先 [H, W, 3]，与核心 env_uv 坐标系严格一致）。"""
    w, h = size
    tmp_scene = bpy.data.scenes.new('beiming-bake-world-env')
    bake_world = world.copy()
    cam_data = bpy.data.cameras.new('beiming-bake-world-env-cam')
    cam_obj = bpy.data.objects.new('beiming-bake-world-env-cam', cam_data)
    img = None
    try:
        bake_world.cycles_visibility.camera = True
        if bake_world.use_nodes and bake_world.node_tree:
            bake_out = active_output(bake_world.node_tree, 'OUTPUT_WORLD')
            vol_sock = _enabled_socket(bake_out, 'Volume')
            if vol_sock is not None and vol_sock.is_linked:
                for link in list(vol_sock.links):
                    bake_world.node_tree.links.remove(link)
        tmp_scene.world = bake_world
        if hasattr(scene, 'frame_current'):
            tmp_scene.render.fps = scene.render.fps
            tmp_scene.render.fps_base = scene.render.fps_base
            tmp_scene.frame_set(scene.frame_current, subframe=scene.frame_subframe)

        # 相机放在原点朝向 Blender +Y（核心 Y-up 的 -Z），+X 向右，+Z 向上：
        # 经度 u=(x+0.5)/W -> phi=(u-0.5)*2π，纬度 v=(y+0.5)/H -> theta=v*π，与 light.wgsl::env_uv 一致。
        cam_data.type = 'PANO'
        cam_data.panorama_type = 'EQUIRECTANGULAR'
        cam_data.latitude_min = -math.pi / 2.0
        cam_data.latitude_max = math.pi / 2.0
        cam_data.longitude_min = -math.pi
        cam_data.longitude_max = math.pi
        cam_obj.location = (0.0, 0.0, 0.0)
        cam_obj.rotation_euler = (math.pi / 2.0, 0.0, 0.0)
        tmp_scene.collection.objects.link(cam_obj)
        tmp_scene.camera = cam_obj

        tmp_scene.render.engine = 'CYCLES'
        tmp_scene.cycles.device = 'CPU'
        tmp_scene.cycles.samples = 4
        tmp_scene.cycles.use_adaptive_sampling = False
        tmp_scene.cycles.use_denoising = False
        tmp_scene.cycles.seed = 0
        tmp_scene.cycles.max_bounces = 0
        tmp_scene.cycles.pixel_filter_type = 'BOX'
        tmp_scene.cycles.filter_width = 1.0
        tmp_scene.cycles.sample_clamp_direct = 0.0
        tmp_scene.cycles.sample_clamp_indirect = 0.0
        tmp_scene.render.film_transparent = False
        tmp_scene.render.resolution_x = w
        tmp_scene.render.resolution_y = h
        tmp_scene.render.resolution_percentage = 100
        tmp_scene.render.use_border = False
        tmp_scene.render.use_compositing = False
        tmp_scene.render.use_sequencer = False
        tmp_scene.render.image_settings.file_format = 'OPEN_EXR'
        tmp_scene.render.image_settings.color_mode = 'RGB'
        tmp_scene.render.image_settings.color_depth = '32'
        tmp_scene.render.image_settings.exr_codec = 'NONE'

        with tempfile.TemporaryDirectory(prefix='beiming-world-env-') as td:
            exr_path = str(Path(td) / 'world_env.exr')
            tmp_scene.render.filepath = exr_path
            bpy.ops.render.render(write_still=True, scene=tmp_scene.name)
            img = bpy.data.images.load(exr_path, check_existing=False)
            if tuple(img.size) != (w, h):
                raise ValueError(f'烘焙世界贴图尺寸不符：期望 {(w, h)}，得到 {tuple(img.size)}')
            buf = np.empty(w * h * 4, dtype=np.float32)
            img.pixels.foreach_get(buf)
            # Blender Image.pixels 行序自下而上，翻转到行优先自上而下（v=0 对应天顶 +Y）。
            rgb = np.ascontiguousarray(buf.reshape(h, w, 4)[::-1, :, :3], dtype='<f4')
    finally:
        if img is not None:
            bpy.data.images.remove(img)
        bpy.data.scenes.remove(tmp_scene)
        bpy.data.objects.remove(cam_obj)
        bpy.data.cameras.remove(cam_data)
        bpy.data.worlds.remove(bake_world)

    if not np.isfinite(rgb).all():
        raise ValueError('烘焙的世界环境贴图包含非有限像素')
    rgb = np.maximum(rgb, np.float32(0.0)).astype('<f4', copy=False)
    theta = (np.arange(h, dtype=np.float64) + 0.5) / h * math.pi
    weights = np.sin(theta)[:, None]
    mean_rgb = (rgb.astype(np.float64) * weights[:, :, None]).sum(axis=(0, 1)) / (weights.sum() * w)
    fallback_color = [float(x) for x in mean_rgb]
    return rgb, fallback_color


def _collect_world(scene, env_size=None, dg=None, multi_frame=False):
    orig_world = scene.world
    if orig_world is None:
        return dict(color=[0, 0, 0], visibleToCamera=False), None
    if multi_frame and any(getattr(owner.animation_data, 'drivers', ()) for owner in (orig_world, orig_world.node_tree) if owner):
        raise GraphError('contract.unsupported-input', '世界或其节点树含驱动器，无法保证多帧共用静态世界')
    world = orig_world.evaluated_get(dg) if (dg is not None and hasattr(orig_world, 'evaluated_get')) else orig_world
    volume = None
    env_pixels = None
    env_meta = None
    if world.use_nodes and world.node_tree:
        output = active_output(world.node_tree, 'OUTPUT_WORLD')
        vol_sock = _enabled_socket(output, 'Volume')
        vol_link = source_node(vol_sock) if vol_sock is not None else None
        if vol_link:
            volume = _volume_entry('世界', vol_link[0])
        source = source_node(output.inputs['Surface'])
        if not source:
            if volume is None:
                raise ValueError('世界光必须是常数 Background')
            color = [0.0, 0.0, 0.0]
        else:
            node = source[0]
            if node.type == 'BACKGROUND' and not node.inputs['Color'].is_linked and not node.inputs['Strength'].is_linked:
                power = constant(node.inputs['Strength'])
                if not math.isfinite(power) or power < 0:
                    raise ValueError('世界光强度必须是非负有限数')
                base = constant(node.inputs['Color'])[:3]
                if any(not math.isfinite(c) or c < 0 for c in base):
                    raise ValueError('世界光颜色必须是非负有限数')
                color = [power * c for c in base]
            elif node.type in ('BACKGROUND', 'MIX_SHADER', 'ADD_SHADER', 'EMISSION', 'GROUP'):
                if node.type == 'BACKGROUND':
                    if not node.inputs['Strength'].is_linked:
                        power = constant(node.inputs['Strength'])
                        if not math.isfinite(power) or power < 0:
                            raise ValueError('世界光强度必须是非负有限数')
                    if not node.inputs['Color'].is_linked:
                        base = constant(node.inputs['Color'])[:3]
                        if any(not math.isfinite(c) or c < 0 for c in base):
                            raise ValueError('世界光颜色必须是非负有限数')
                camera_visible = _world_visible_to_camera(scene, world)
                _walk_world_surface(world.node_tree, output.inputs['Surface'], scene, dg=dg, multi_frame=multi_frame)
                size = WORLD_ENV_DEFAULT_SIZE if env_size is None else _parse_world_env_size(env_size)
                env_pixels, color = _bake_world_env(scene, orig_world, size)
                env_meta = dict(file=WORLD_ENV_FILE, size=[size[0], size[1]], strength=1.0)
            else:
                raise ValueError('世界光必须是 Background 或有效的世界着色器节点树')
    else:
        color = list(world.color)
    if any(not math.isfinite(c) or c < 0 for c in color):
        raise ValueError('世界光颜色必须是非负有限数')
    if env_meta is None:
        camera_visible = _world_visible_to_camera(scene, world, check_rays=any(color))
    entry = dict(color=color, visibleToCamera=camera_visible)
    # 世界的分灯组（World > Settings > Light Group）：非空、且在当前视图层的灯组表里才写 world.group（不在表里时 Cycles 当它没进组：
    # scene/background.cpp 查不到就是 LIGHTGROUP_NONE）；不合组名写法的照灯名那样改写
    group = getattr(world, 'lightgroup', '')
    view_layer = bpy.context.view_layer if bpy.context.scene == scene else scene.view_layers[0]
    if group and group in view_layer.lightgroups:
        entry['group'] = group if re.fullmatch(r'[a-z0-9][a-z0-9-]*', group) else re.sub('[^a-z0-9-]+', '-', group.lower()).strip('-') or 'world'
    if env_meta is not None:
        entry['env'] = env_meta
    if volume is not None:
        entry['volume'] = volume
    return entry, env_pixels


def world_entry(scene, env_size=None, dg=None):
    return _collect_world(scene, env_size=env_size, dg=dg)[0]


def _light_nodes_changed(data):
    """灯的节点图不是默认的那一种（活动的 Light Output 的 Surface 直接连一个没停用的 Emission，Strength 1、Color 白、都不连线）"""
    tree = data.node_tree if data.use_nodes else None
    if tree is None:
        return False
    output = tree.get_output_node('CYCLES')
    links = [] if output is None or output.mute else [l for l in output.inputs['Surface'].links if not l.is_muted]
    if len(links) != 1 or links[0].from_node.type != 'EMISSION' or links[0].from_node.mute:
        return True
    strength, color = links[0].from_node.inputs['Strength'], links[0].from_node.inputs['Color']
    return strength.is_linked or color.is_linked or strength.default_value != 1 or tuple(color.default_value)[:3] != (1, 1, 1)


def _light_refuse_unsupported(obj, evaluated):
    """Cycles 认、场景包与核心还没有的灯参数：不是核心照着渲的那个取值就报错，不静默丢掉；报错写明要改成什么"""
    data, cy = evaluated.data, evaluated.data.cycles
    checks = [
        ('不投影（use_shadow 关）', '把 use_shadow 打开', not data.use_shadow),
        ('曝光（exposure）不是 0', '把曝光改成 0', data.exposure != 0),
        ('不按面积归一（normalize 关）', '把 normalize 打开', not data.normalize),
        ('色温（use_temperature 开）', '关掉色温', data.use_temperature),
        ('最大反弹次数（cycles.max_bounces）不是 1024', '把最大反弹次数改成 1024', cy.max_bounces != 1024),
        ('不做多重重要性采样（cycles.use_multiple_importance_sampling 关）', '把多重重要性采样打开', not cy.use_multiple_importance_sampling),
        ('阴影焦散（cycles.is_caustics_light 开）', '关掉阴影焦散', cy.is_caustics_light),
        *((f'对{label}射线不可见（{attr} 关）', f'把 {attr} 打开', not getattr(evaluated, attr)) for label, attr in (
            ('漫反射', 'visible_diffuse'), ('光泽', 'visible_glossy'), ('透射', 'visible_transmission'), ('体积散射', 'visible_volume_scatter'))),
    ]
    if data.type == 'POINT':
        # 半径大于 0 时 Cycles 按球光（soft falloff 开）或朝着色点的圆盘渲并做多重重要性采样，核心只有半径 0 的点光。
        # Blender 出厂默认场景自带的那盏点光半径是 0.1（新建的点光是 0）
        checks.append(('半径（shadow_soft_size）不是 0', '把半径改成 0', data.shadow_soft_size != 0))
    if data.type == 'AREA':
        checks.append(('聚拢（spread）不是 180°', '把 spread 改成 180°', not abs(data.spread - math.pi) <= 1e-6))
        checks.append(('入口光（cycles.is_portal 开）', '关掉入口光', cy.is_portal))
    checks.append(('节点图不是默认的', '把节点图恢复成默认的（Light Output 的 Surface 直接连一个 Emission，Strength 1、Color 白、都不连线）或关掉 use_nodes', _light_nodes_changed(data)))
    for what, fix, hit in checks:
        if hit:
            raise ValueError(f'灯 {obj.name} 的{what}：核心暂不支持，{fix}再导出')


def light_entry(obj, evaluated, owners):
    data = evaluated.data
    # 先看灯型，再看参数：核心没有的灯型不必让人先去改参数
    if not (data.type in ('POINT', 'SUN') or data.type == 'AREA' and data.shape in ('SQUARE', 'RECTANGLE')):
        raise ValueError(f'灯 {obj.name} 的类型 {data.type}/{getattr(data, "shape", "")} 不受支持')
    _light_refuse_unsupported(obj, evaluated)
    if data.type == 'POINT':
        light = dict(name=obj.name, type='point', watts=data.energy)
    elif data.type == 'AREA' and data.shape in ('SQUARE', 'RECTANGLE'):
        size = [data.size, data.size if data.shape == 'SQUARE' else data.size_y]
        if any(not math.isfinite(s) or s <= 0 for s in size):
            raise ValueError(f'灯 {obj.name} 的尺寸必须大于 0')
        light = dict(name=obj.name, type='area-rect', size=size, watts=data.energy)
    else:
        mat = AXIS @ np.array(evaluated.matrix_world)
        vec = mat[:3, 2].astype(np.float64)
        norm = float(np.linalg.norm(vec))
        if not math.isfinite(norm) or norm == 0:
            raise ValueError(f'平行光 {obj.name} 的方向退化')
        light = dict(name=obj.name, type='sun', dir=(vec / norm).tolist(), irradiance=float(data.energy), angle=float(data.angle))
        if not math.isfinite(light['irradiance']) or light['irradiance'] < 0:
            raise ValueError(f'灯 {obj.name} 的辐照度必须是非负有限数')
        if not 0 <= light['angle'] <= math.pi:
            raise ValueError(f'平行光 {obj.name} 的张角必须在 0 到 π 弧度之间')
    light.update(color=list(data.color), visibleToCamera=bool(evaluated.visible_camera))
    if 'watts' in light and (not math.isfinite(light['watts']) or light['watts'] < 0):
        raise ValueError(f'灯 {obj.name} 的瓦数必须是非负有限数')
    if any(not math.isfinite(c) or c < 0 for c in light['color']):
        raise ValueError(f'灯 {obj.name} 的颜色必须是非负有限数')
    if not re.fullmatch(r'[a-z0-9][a-z0-9-]*', obj.name):
        light['group'] = re.sub('[^a-z0-9-]+', '-', obj.name.lower()).strip('-') or 'light'
    linking = obj.light_linking
    if linking.blocker_collection is not None:
        raise ValueError(f'灯 {obj.name} 使用了不受支持的阴影链接')
    receivers = linking.receiver_collection
    if receivers is not None:
        if receivers.children or any(o.light_linking.link_state != 'INCLUDE' for o in receivers.collection_objects):
            raise ValueError(f'灯 {obj.name} 的接收集合只支持直接包含物体')
        selected = {o.name for o in receivers.objects if o.name in owners}
        names = {owners[n]['name'] for n in selected}
        if not names or any(n not in selected and e['name'] in names for n, e in owners.items()):
            raise ValueError(f'灯 {obj.name} 的接收集合无法用叶子实体名表示')
        light['link'] = sorted(names)
    return light


def camera_sample(scene, dg, obj=None):
    """`obj` 是要读的相机物体，缺省是场景当前的相机"""
    camera = (obj or scene.camera).evaluated_get(dg)
    data = camera.data
    if data.type != 'PERSP' or data.shift_x or data.shift_y:
        raise ValueError('导出要求不偏轴的透视相机')
    view = np.array(data.view_frame(scene=scene))
    half_height = (view[:, 1].max() - view[:, 1].min()) / (-2 * view[0, 2])
    matrix = AXIS @ np.array(camera.matrix_world)
    if not np.allclose(matrix[:3, :3].T @ matrix[:3, :3], np.eye(3), atol=1e-5) or np.linalg.det(matrix[:3, :3]) < 0:
        raise ValueError('相机矩阵含缩放或镜像')
    row = [*matrix.T.ravel(), 2 * math.atan(half_height)]
    static = dict(type='persp', near=data.clip_start, far=data.clip_end)
    dof = data.dof
    if dof.use_dof:
        distance = dof.focus_distance
        if dof.focus_object is not None:
            point = dof.focus_object.evaluated_get(dg).matrix_world.translation
            distance = -(camera.matrix_world.inverted() @ point).z
        if distance <= 0 or dof.aperture_fstop <= 0:
            raise ValueError('景深要求正对焦距离和光圈值')
        static['sensorHeight'] = float(2 * data.lens * half_height / 1000)
        row.extend([distance, dof.aperture_fstop])
    return static, row


def determinant(matrix):
    # 按 5.4 对已经舍入到 float32 的矩阵按双精度求值，避免 LU 的近零舍入。
    a, b, c = matrix[:3, :3].astype(np.float64)
    return a[0] * (b[1]*c[2] - b[2]*c[1]) - a[1] * (b[0]*c[2] - b[2]*c[0]) + a[2] * (b[0]*c[1] - b[1]*c[0])


def geometry_signature(mesh):
    """静态 GLB 不能表示随帧形变：只给有求值器的网格采样，不重复打包或排序顶点。"""
    mesh.calc_loop_triangles()
    digest = hashlib.sha256()
    for collection, key, width, dtype in (
            (mesh.vertices, 'co', 3, np.float32), (mesh.corner_normals, 'vector', 3, np.float32),
            (mesh.loops, 'vertex_index', 1, np.int32), (mesh.loop_triangles, 'loops', 3, np.int32),
            (mesh.loop_triangles, 'material_index', 1, np.int32)):
        digest.update(struct.pack('<Q', len(collection)))
        digest.update(mesh_field(collection, key, width, dtype))
    return digest.digest()


def slot_material(evaluated, slot):
    material = evaluated.material_slots[slot].material if slot < len(evaluated.material_slots) else None
    return material.original if material else None


def _reject_visible_volumes(scene, frame=None):
    for obj in scene.objects:
        if obj.hide_render:
            continue
        if obj.type == 'VOLUME':
            prefix = f'第 {frame} 帧：' if frame is not None else ''
            raise GraphError(
                'contract.unsupported-input',
                f'{prefix}{obj.name} 是 Blender VOLUME/OpenVDB 体积对象，核心仅支持均质网格与世界体积，显式拒收')


def static_geometry(scene, dg, entities, repaired, frame=None):
    owners = {obj: entity for entity in entities for obj in entity['_roots']}
    _reject_visible_volumes(scene, frame=frame)
    for obj in scene.objects:
        if obj.hide_render:
            continue
        if obj.is_instancer or obj.type in ('CURVE', 'SURFACE', 'META', 'FONT', 'CURVES', 'POINTCLOUD'):
            raise ValueError(f'{obj.name} 不是可直接导出的网格对象，不能省略其几何')
    objects = [o for o in scene.objects if o.type == 'MESH' and not o.hide_render]
    for obj in objects:
        if obj.name not in owners:
            raise ValueError(f'可渲染网格 {obj.name} 缺少实体声明')
    objects.sort(key=lambda o: (owners[o.name]['name'], o.name))
    owners = {o.name: owners[o.name] for o in objects}
    names = {e['name'] for e in owners.values()}
    if any(not re.fullmatch(r'[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*', n) or
           any('.'.join(n.split('.')[:i]) in names for i in range(1, len(n.split('.')))) for n in names):
        raise ValueError('实例行必须属于合法的叶子实体名')
    meshes, rows, row_slots, cache, materials = [], [], [], {}, {}
    stats = dict(meshes=0, meshTris=[], instances=0, instanceTris=0)
    # 未分配材质的面用默认漫反射表面。名字单独分配，避免和用户材质相撞。
    default_name = 'default'
    while default_name in bpy.data.materials:
        default_name += '_'
    for obj in objects:
        entity = owners[obj.name]
        evaluated = obj.evaluated_get(dg)
        key = ('object', obj) if obj.modifiers or obj.data.shape_keys else ('data', obj.data)
        # 独立用 Blender 自己的三角形材质槽计数，不从 GLB、实例行或索引数组倒算。
        measured = evaluated.data
        measured.calc_loop_triangles()
        slots = mesh_field(measured.loop_triangles, 'material_index', 1, np.int32)
        used, counts = np.unique(slots, return_counts=True)
        stats['instances'] += len(used)
        stats['instanceTris'] += len(slots)
        if key not in cache:
            scale = abs(np.linalg.det(np.array(evaluated.matrix_world)[:3, :3])) ** (1 / 3)
            if not (scale > 0 and math.isfinite(scale)):
                raise ValueError(f'{entity["name"]} 的实例矩阵行列式为零或非有限')
            part_indices = {}
            mesh = evaluated.to_mesh()
            try:
                mesh.calc_loop_triangles()
                folded = folded_triangles(mesh)
                for slot, arrays in mesh_parts(mesh, scale, repaired):
                    index = len(meshes)
                    part_indices[slot] = index
                    meshes.append((f'{index}-{obj.data.name}-{slot}', arrays))
            finally:
                evaluated.to_mesh_clear()
            cache[key] = float(scale), part_indices, folded
            stats['meshes'] += len(used)
            stats['meshTris'].extend(counts.tolist())
        scale, part_indices, (faces, corners) = cache[key]
        # 共用网格的每个实例各量一次：同一个网格，小的实例不到门限，放大的那个可能超过
        # shortcut: 只照导出这一刻的实例矩阵量；实例逐帧放大到超过门限的不拦，这样的场景出现时在写逐帧矩阵的地方再查
        area = folded_area(corners, evaluated.matrix_world)
        if area > FOLDED_MAX_AREA:
            raise ValueError(
                f'{obj.name} 有 {faces} 张面自相交：三角化后有 {area * 1e6:.1f} mm² 的三角形朝向与所在的面相反、和同一张面里别的三角形叠在一起，'
                '光线打到哪一片没有定义，不同的求交器会渲出不同的画面。修法：这些面多半是倒角、内插把窄处的两条边挤到交叉，'
                '收小倒角或内插的宽度；手工建的面在编辑模式里沿交叉处切开，拆成几张不自相交的面。'
                f'（判据：三角形法线与面法线反向；合计超过 {FOLDED_MAX_AREA * 1e6:g} mm² 才拦）')
        for slot, index in part_indices.items():
            material = slot_material(evaluated, slot)
            name = material.name if material else default_name
            materials[name] = material
            rows.append((obj, scale, index, name, entity))
            row_slots.append((obj, slot, material))
    if not rows:
        raise ValueError('场景没有可导出的三角形')
    return meshes, rows, owners, materials, stats, row_slots


def collect_texspaces(rows, dg):
    texspaces = {}
    for obj, _scale, _mesh, name, _entity in rows:
        texspaces.setdefault(name, []).append(mesh_texspace(obj, obj.evaluated_get(dg)))
    return {name: tuple(dict.fromkeys(vals)) for name, vals in texspaces.items()}


def _caustics_off(scene):
    """Cycles 的「反射焦散」「折射焦散」（Render > Light Paths > Caustics）关着的那几项，照场景包契约 3.12 的键名写 False；都开着是空的。
    这两项能打关键帧，要在导出的那一帧的 pose 里读"""
    cycles = getattr(scene, 'cycles', None)
    return {key: False for key, prop in (('causticsReflective', 'caustics_reflective'), ('causticsRefractive', 'caustics_refractive'))
            if cycles is not None and not getattr(cycles, prop, True)}


def _motion_blur_on(scene):
    """Cycles 渲不渲运动模糊：场景的总开关与当前视图层自己的开关都开着才渲（blender/sync.cpp `sync_view_layer`）"""
    return scene.render.use_motion_blur and bpy.context.view_layer.use_motion_blur


def _shutter_offsets(scene, objects):
    """快门里的子帧时刻（场景包契约 3.8 `frames.shutter`）：Cycles 在快门里求场景的那几个时刻相对整帧的偏移，去掉整帧本身和正好
    落在相邻整帧上的（那就是相邻整帧那一行），返回（偏移，落在相邻整帧上的那几个 ±1）；关着运动模糊（`_motion_blur_on`）是两个空的。
    照 Cycles（blender/object.cpp `sync_motion`）：时刻 = 整帧 + 快门位置带来的偏移（从帧起点打开加快门的一半，在帧起点关上减一半）+
    相对时刻 × 快门 ÷ 2，运动步数是 1 时相对时刻是 −1、0、1。`objects` 是实例表各行的物体。场景包写不出的几种拒收：运动步数不是 1
    （步数多时 Cycles 只在快门两端与正中取视角，中间几个时刻只有矩阵）、物体或相机关了自己的运动模糊（Cycles 不让它动，场景包没有
    这一项）、快门曲线不平、卷帘快门、快门超过一帧；导出的帧不连续、窗口一端借的相邻整帧换了相机在 `_collect_pack` 里拒收"""
    r = scene.render
    if not _motion_blur_on(scene):
        return [], []

    def reject(why):
        raise GraphError('contract.unsupported-input', f'快门里的子帧状态：{why}，场景包写不出')
    if scene.cycles.rolling_shutter_type != 'NONE':
        reject('开了卷帘快门')
    points = r.motion_blur_shutter_curve.curves[0].points
    if any(p.location[1] != points[0].location[1] for p in points):
        reject('快门曲线不平（快门里各时刻的权重不一样）')
    for obj in [scene.camera, *sorted(objects, key=lambda o: o.name)]:
        if not obj.cycles.use_motion_blur or obj.cycles.motion_steps != 1:
            reject(f'{obj.name} 关了自己的运动模糊或运动步数不是 1')
    sh = r.motion_blur_shutter
    if sh > 1:
        reject(f'快门是 {sh} 帧，超过一帧')
    delta = {'START': sh / 2, 'CENTER': 0.0, 'END': -sh / 2}[r.motion_blur_position]
    times = {delta - sh / 2, delta, delta + sh / 2}
    return sorted(times - {-1.0, 0.0, 1.0}), sorted(times & {-1.0, 1.0})


def _collect_pack(scene, entities, job, pose):
    """`job['shutterStates']` 为真且 Cycles 会渲运动模糊（`_motion_blur_on`）时，另写快门里的子帧状态（`_shutter_offsets`）：每一帧在
    `pose` 里读完整帧之后 `frame_set` 到各个子帧时刻，读实例矩阵和这一帧那台相机的 mat16、fovY（时间线标记切镜时子帧时刻的场景
    相机可能是另一台，Cycles 照这一帧的相机求快门里的视角）。`pose` 要在子帧时刻给出这一帧快门里的真实状态（比如关键帧打在
    那几个时刻上）；只会摆整帧的 `pose` 不要开它"""
    frames = job['frames']
    repaired = dict(face=0, fallbackZ=0)
    want_sub = bool(job.get('shutterStates'))
    # 子帧偏移按源帧算，包里相邻两行要正好隔一帧（快门时长一帧、从帧起点打开或在帧起点关上时，窗口的另一端就是相邻那一行）
    if want_sub and _motion_blur_on(scene) and any(b - a != 1 for a, b in zip(frames, frames[1:])):
        raise GraphError('contract.unsupported-input', f'快门里的子帧状态：导出的帧 {list(frames)} 不是连续的，子帧时刻和相邻的整帧行对不上，场景包写不出')
    with pose(frames[0]):
        dg = bpy.context.evaluated_depsgraph_get()
        # 有子帧时刻要查的，只导一帧也要记下网格的样子
        several = len(frames) > 1 or (want_sub and _motion_blur_on(scene))
        meshes, rows, owners, materials, stats, row_slots = static_geometry(scene, dg, entities, repaired, frame=frames[0])
        defaults = principled_defaults()
        # 每个材质落在哪些预乘进顶点的缩放与网格纹理空间上：物体坐标与切线生成坐标的补偿要用（node_graph 的 build_graph）
        scales = {}
        for obj, scale, _mesh, name, _entity in rows:
            scales.setdefault(name, set()).add(scale)
        texspaces = collect_texspaces(rows, dg)
        entries, unexported = [], {}
        for name, material in sorted(materials.items()):
            if material is None:
                entries.append(dict(name=name, closure='surface', params=dict(baseColor=[0.8]*3, metallic=0, roughness=0.5)))
                continue
            entry, extra = material_entry(material.evaluated_get(dg), defaults, sorted(scales[name]), texspaces[name])
            entries.append(entry)
            if extra:
                unexported[name] = extra
        entries_by_name = {e['name']: e for e in entries}
        obj_materials = {}
        for obj, _scale, _mesh, name, _entity in rows:
            obj_materials.setdefault(obj, []).append(name)
        for obj, mnames in obj_materials.items():
            if len(mnames) > 1 and any(_has_volumetric_sss(entries_by_name[m]) for m in mnames):
                sss_names = sorted({m for m in mnames if _has_volumetric_sss(entries_by_name[m])})
                raise GraphError(
                    'contract.unsupported-input',
                    f'物体 {obj.name} 在网格上使用了 {len(mnames)} 个材质槽（含实体次表面散射材质 {", ".join(sss_names)}）：'
                    '核心按材质槽拆分为独立实例对象，实体次表面散射（Random Walk / Skin / Burley）无法跨材质槽追踪同一物体的其余表面；'
                    '请将该物体合并为单一材质槽，或改用 Thin Wall 薄壁次表面。')
            vol_names = sorted({m for m in mnames if 'volume' in entries_by_name[m]})
            if vol_names:
                if len(mnames) > 1:
                    raise GraphError(
                        'contract.unsupported-input',
                        f'物体 {obj.name} 在网格上使用了 {len(mnames)} 个材质槽（含物体体积材质 {", ".join(vol_names)}）：'
                        '核心按材质槽拆分为独立实例对象，多槽物体体积会导致体积堆栈入出不配对；请合并为单一材质槽的闭合流形网格。')
                evaluated = obj.evaluated_get(dg)
                if any(entries_by_name[m]['volume']['kind'] == 'principled' for m in vol_names):
                    if 'density' in getattr(evaluated.data, 'attributes', ()):
                        raise GraphError('contract.unsupported-input', f'物体 {obj.name} 带有网格属性 density 且使用 Principled Volume（非均匀体积属性），显式拒收')
                mesh = evaluated.to_mesh()
                try:
                    _check_closed_manifold(obj, mesh, vol_names, evaluated.matrix_world)
                finally:
                    evaluated.to_mesh_clear()
        lights = sorted((o for o in scene.objects if o.type == 'LIGHT' and not o.hide_render), key=lambda o: o.name)
        light_defs = [light_entry(o, o.evaluated_get(dg), owners) for o in lights]
        stats.update(lights=len(lights), lightWatts={o.name: o.evaluated_get(dg).data.energy for o in lights if o.evaluated_get(dg).data.type != 'SUN'}, frames=frames)
        world, world_env_pixels = _collect_world(scene, env_size=_world_env_size(job), dg=dg, multi_frame=len(frames) > 1)
        # 胶片透明时核心的透明底只算几何（输出通道契约 5.2），相机直视的矩形灯不进画面；Cycles 照样画出灯面，两边画不一样，先拒收
        seen = [d['name'] for d in light_defs if d['type'] == 'area-rect' and d['visibleToCamera']]
        if scene.render.film_transparent and seen:
            raise GraphError('contract.unsupported-input', f'胶片透明时相机看得见的矩形灯核心画不出来（透明底只算几何）：{"、".join(seen)}；关掉这些灯的相机可见性，或关掉胶片透明')
        world_sig = _world_signature(scene, dg)
        caustics = _caustics_off(scene)
        guarded = {obj: geometry_signature(obj.evaluated_get(dg).data) for obj in (scene.objects[n] for n in owners)
                   if several and (obj.modifiers or obj.data.shape_keys or obj.data.animation_data)}
        mesh_data0 = {obj: obj.data for obj in (scene.objects[n] for n in owners)} if several else {}
        material_state = {(e['name'], m, tuple(sorted(scales[e['name']]))): (e, unexported.get(e['name'], {}))
                          for e in entries if (m := materials[e['name']]) is not None}

    signs = {}
    instance_table = np.empty((len(frames), len(rows), 16), dtype='<f4')
    light_table = np.empty((len(frames), len(lights), 17), dtype='<f4')
    camera, camera_rows, source_watts = None, [], []
    offsets, ends, cams, sub_instances, sub_camera = None, [], [], [], []

    def same_geometry(dg, frame):
        """实例表与几何文件要的那几样和导出的第一帧一样：没有体积物体、可见网格集合不变、没有动态网格"""
        _reject_visible_volumes(scene, frame=frame)
        if {o.name for o in scene.objects if o.type == 'MESH' and not o.hide_render} != owners.keys():
            raise ValueError(f'第 {frame} 帧可见网格集合变化，静态实例表无法表示')
        if any(geometry_signature(o.evaluated_get(dg).data) != signature for o, signature in guarded.items()):
            raise ValueError(f'第 {frame} 帧出现动态网格，静态 GLB 无法表示')
        for o, d0 in mesh_data0.items():
            if o in guarded:
                continue
            try:
                swapped = o.data != d0 or bool(o.modifiers or o.data.shape_keys)
                changed = swapped and geometry_signature(o.evaluated_get(dg).data) != geometry_signature(d0)
            except ReferenceError:
                changed = True
            if changed:
                raise ValueError(f'第 {frame} 帧出现动态网格，静态 GLB 无法表示')

    def instance_rows(dg, frame):
        out = np.empty((len(rows), 16), dtype='<f4')
        for i, (obj, scale, _mesh, _material, entity) in enumerate(rows):
            matrix = AXIS @ np.array(obj.evaluated_get(dg).matrix_world) @ AXIS.T
            matrix[:3, :3] /= scale
            matrix = matrix.astype('<f4')
            det = determinant(matrix)
            if not math.isfinite(det) or det == 0 or signs.setdefault(i, det < 0) != (det < 0):
                raise ValueError(f'{entity["name"]} 第 {frame} 帧行列式为零、非有限或变号')
            out[i] = matrix.T.ravel()
        return out

    def camera_row(dg, obj=None):
        nonlocal camera
        current, cam_row = camera_sample(scene, dg, obj)
        if camera is None:
            camera = current
        elif (camera.keys() != current.keys() or any(camera[p] != current[p] for p in ('near', 'far')) or
              not math.isclose(camera.get('sensorHeight', 0), current.get('sensorHeight', 0), rel_tol=1e-5)):
            raise ValueError('相机静态参数在帧间变化')
        return cam_row

    for k, frame in enumerate(frames):
        with pose(frame):
            dg = bpy.context.evaluated_depsgraph_get()
            if k:
                same_geometry(dg, frame)
                if any(slot_material(obj.evaluated_get(dg), slot) != expected for obj, slot, expected in row_slots):
                    raise ValueError(f'第 {frame} 帧材质绑定变化，静态材质表无法表示')
                frame_texspaces = collect_texspaces(rows, dg)
                if any(material_entry(m.evaluated_get(dg), defaults, s, frame_texspaces[name]) != value for (name, m, s), value in material_state.items()):
                    raise ValueError(f'第 {frame} 帧材质变化，静态材质表无法表示')
                if _world_signature(scene, dg) != world_sig or {o for o in scene.objects if o.type == 'LIGHT' and not o.hide_render} != set(lights):
                    raise ValueError(f'第 {frame} 帧世界或可见灯集合变化')
                if _caustics_off(scene) != caustics:
                    raise ValueError(f'第 {frame} 帧关焦散的设置变化（反射焦散、折射焦散），场景包只有一份 integrator')
            instance_table[k] = instance_rows(dg, frame)
            camera_rows.append(camera_row(dg))
            source_watts.append([o.evaluated_get(dg).data.energy for o in lights])
            for i, obj in enumerate(lights):
                evaluated = obj.evaluated_get(dg)
                matrix = AXIS @ np.array(evaluated.matrix_world)
                if not np.allclose(matrix[:3, :3].T @ matrix[:3, :3], np.eye(3), atol=1e-5):
                    raise ValueError(f'灯 {obj.name} 带缩放')
                if evaluated.data.type == 'AREA' and np.linalg.det(matrix[:3, :3]) < 0:
                    raise ValueError(f'面灯 {obj.name} 带镜像')
                expected_light = light_defs[i] if evaluated.data.type == 'SUN' else {**light_defs[i], 'watts': evaluated.data.energy}
                if k and light_entry(obj, evaluated, owners) != expected_light:
                    raise ValueError(f'灯 {obj.name} 第 {frame} 帧改变了不可逐帧表示的属性')
                if not math.isfinite(evaluated.data.energy) or evaluated.data.energy < 0:
                    raise ValueError(f'灯 {obj.name} 第 {frame} 帧瓦数为负或非有限')
                light_table[k, i] = [*matrix.T.ravel(), evaluated.data.energy]
            if not want_sub:
                continue
            # 子帧时刻只读 Cycles 在快门里求的东西：实例与相机（灯、材质、世界 Cycles 只取快门正中）
            here, here_ends = _shutter_offsets(scene, {row[0] for row in rows})
            if offsets is None:
                offsets, ends = here, here_ends
            elif here != offsets:
                raise GraphError('contract.unsupported-input', f'第 {frame} 帧的快门（时长、位置）和第 {frames[0]} 帧的不一样，场景包只有一组子帧时刻')
            # 这一帧的相机：子帧时刻 frame_set 会照时间线标记换场景相机，Cycles 求快门里的视角用的是整帧这一台（blender/object.cpp `sync_motion`）
            cams.append(scene.camera)
            for o in offsets:
                t = frame + o
                scene.frame_set(math.floor(t), subframe=t - math.floor(t))
                dg = bpy.context.evaluated_depsgraph_get()
                same_geometry(dg, t)
                sub_instances.append(instance_rows(dg, t))
                sub_camera.append(camera_row(dg, cams[-1])[:17])
            if offsets:
                scene.frame_set(frame, subframe=0.0)
    # 窗口一端正好落在相邻整帧上（快门一帧、从帧起点打开或在帧起点关上）时那一端取相邻整帧那一行，它的相机是那一帧的；Cycles 用这一帧
    # 的相机，两帧之间换了相机（时间线标记切镜）场景包写不出
    for k, e in ((k, e) for k in range(len(cams)) for e in ends):
        n = k + int(e)
        if 0 <= n < len(cams) and cams[n] != cams[k]:
            raise GraphError('contract.unsupported-input', f'快门里的子帧状态：第 {frames[k]} 帧的快门一端落在第 {frames[n]} 帧上，那一帧换了相机（{cams[k].name} 换成 {cams[n].name}），场景包写不出')
    camera_table = np.asarray(camera_rows, dtype='<f4')
    # 快门里的子帧状态表：第 k 帧第 j 个偏移那一行是 frames[k] + offsets[j] 这一时刻的（场景包契约 3.8）
    shutter = {}
    if offsets:
        shutter['instances'] = np.asarray(sub_instances, dtype='<f4').reshape(len(frames), len(offsets), len(rows), 16)
        shutter['camera'] = np.asarray(sub_camera, dtype='<f4').reshape(len(frames), len(offsets), 17)
    if not all(np.isfinite(table).all() for table in (instance_table, camera_table, light_table, *shutter.values())):
        raise ValueError('状态表出现非有限数')
    light_fields = ['mat16']
    if np.any(light_table[:, :, 16] != light_table[0, :, 16]):
        light_fields.append('watts')
        stats['frameLightWatts'] = source_watts
    else:
        light_table = light_table[:, :, :16]
    camera_fields = ['mat16', 'fovY'] + (['focusDist', 'fstop'] if 'sensorHeight' in camera else [])
    tables = {'instances': instance_table, 'camera': camera_table, 'lights': light_table}
    fields = {'instances': ['mat16'], 'camera': camera_fields, 'lights': light_fields}
    mat_index = {entry['name']: i for i, entry in enumerate(entries)}
    instances = np.array([[mesh, mat_index[mat], e['id'], int(signs[i])] for i, (_, _, mesh, mat, e) in enumerate(rows)], dtype='<u4')
    pack = dict(format='scene-pack/0.1', id=job['packId'], units=dict(meter=1, up='Y', hand='right'),
                geometry=dict(file='geometry.glb', meshes=[dict(name=name, tris=len(arrays[2]) // 3, attrs=['position', 'cornerNormal'])
                                                          for name, arrays in meshes]),
                instances={'file': 'instances.u32', 'shape': list(instances.shape), 'names': [r[4]['name'] for r in rows],
                           'class': [r[4]['class'] for r in rows]},
                materials=entries, lights=light_defs, world=world, camera=camera,
                frames={'count': len(frames), **{name: dict(file=f'frames/{name}.f32', shape=list(t.shape), fields=fields[name])
                                                 for name, t in tables.items()}},
                source=dict(exporter=EXPORTER, blender=bpy.app.version_string.split()[0], sha256=job['sourceSha256']),
                ext={'blender.sourceFrames': frames, 'blender.label': job['label'], 'blender.zeroCornerNormals': repaired,
                     'blender.unexported': unexported})
    # 关着的焦散写进 integrator（导出的第一帧读的，各帧要一样）；两样都开着（缺省）不写，包与原来逐字相同
    if caustics:
        pack['integrator'] = caustics
    extra_files = [(world['env']['file'], world_env_pixels)] if world_env_pixels is not None else []
    if shutter:
        pack['frames']['shutter'] = dict(offsets=offsets, **{name: dict(file=SHUTTER_FILES[name], shape=list(t.shape), fields=fields)
                                                            for (name, t), fields in zip(shutter.items(), (['mat16'], ['mat16', 'fovY']))})
        extra_files += [(SHUTTER_FILES[name], t) for name, t in shutter.items()]
    return pack, meshes, instances, tables, stats, extra_files


def collect(scene, entities, job, pose):
    return _collect_pack(scene, entities, job, pose)[:5]


def pack_files(pack):
    env = pack.get('world', {}).get('env')
    shutter = pack['frames'].get('shutter')
    extra = ([env['file']] if env else []) + ([shutter['instances']['file'], shutter['camera']['file']] if shutter else [])
    return sorted([*FILES, *extra]) if extra else list(FILES)


def pack_digest(path, files=None):
    lines = hashlib.sha256()
    for name in (sorted(files) if files is not None else FILES):
        file_hash = hashlib.sha256()
        with (path / name).open('rb') as stream:
            for block in iter(lambda: stream.read(1024 * 1024), b''):
                file_hash.update(block)
        lines.update(f'{file_hash.hexdigest()}  {name}\n'.encode('utf-8'))
    return 'sha256:' + lines.hexdigest()


def export_scene_pack(scene, entities, job, pose):
    destination = Path(job['outDir'])
    if destination.exists() and (not destination.is_dir() or any(destination.iterdir())):
        raise ValueError('导出目录必须为空，或尚未创建')
    pack, meshes, instances, tables, stats, extra_files = _collect_pack(scene, entities, job, pose)
    files = pack_files(pack)
    destination.parent.mkdir(parents=True, exist_ok=True)
    # 先完整写到同一文件系统，再用单次 rename 发布，失败时临时文件随上下文回收。
    with tempfile.TemporaryDirectory(dir=destination.parent, prefix='.scene-pack-') as temporary:
        staging = Path(temporary) / 'pack'
        (staging / 'frames').mkdir(parents=True)
        write_glb(staging / 'geometry.glb', meshes)
        (staging / 'pack.json').write_bytes((js_dump(pack) + '\n').encode('utf-8'))
        instances.tofile(staging / 'instances.u32')
        for name, table in tables.items():
            table.tofile(staging / pack['frames'][name]['file'])
        for rel_path, array in extra_files:
            target = staging / rel_path
            target.parent.mkdir(parents=True, exist_ok=True)
            array.tofile(target)
        digest = pack_digest(staging, files)
        # Windows 上 os.replace 不能直接覆盖已存在的空目录，先移除空目录并在替换失败时尽量恢复。
        removed = False
        if destination.exists():
            if destination.is_symlink() or not destination.is_dir() or any(destination.iterdir()):
                raise ValueError('导出目录必须为空，或尚未创建')
            try:
                destination.rmdir()
                removed = True
            except FileNotFoundError:
                pass
            except OSError as error:
                if destination.exists() and (destination.is_symlink() or not destination.is_dir() or any(destination.iterdir())):
                    raise ValueError('导出目录必须为空，或尚未创建') from error
                raise
        try:
            os.replace(staging, destination)
        except Exception:
            if removed and not destination.exists():
                try:
                    destination.mkdir()
                except OSError:
                    pass
            raise
    return dict(outDir=str(destination), packPath=str(destination / 'pack.json'), files=files, stats=stats, digest=digest)
