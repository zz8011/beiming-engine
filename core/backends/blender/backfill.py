# -*- coding: utf-8 -*-
# SPDX-License-Identifier: MIT
# SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
"""北冥引擎 · Blender 外部贴图安全材质回填辅助（纯 Python 预检与米制 UV 校准；bpy 仅在应用函数内懒导入）。

依据 #385 P1 净室实现：
1. 严格按显式通道角色布线（albedo/base、roughness、smoothness、metallic、normal、height），禁止靠文件名猜测。
2. 所有贴图在进入 Blender 前必须通过 preflight_image_file 预检，且总字节数 <= 256 MiB。
3. 有 UV 时抽样至多 512 面的中位数求真实物理 metres_per_uv；无 UV 时退化为物体空间 Box 投影（blend=0.1），不改原网格数据。
"""
from __future__ import annotations

from contextlib import ExitStack
import math
import os
import statistics
from typing import Any, Mapping, Sequence

if globals().get('__package__'):
    from .preflight_image import ImagePreflightError, MAX_DIM, MAX_PIXELS, preflight_image_file
else:
    # 没有包上下文：按路径直接执行（python backfill.py、blender --python backfill.py）或以顶层模块名 import backfill。
    # Blender 的脚本加载器不保证把脚本目录放进 sys.path，这里显式接上同目录的 preflight_image.py。
    import sys as _sys
    from pathlib import Path as _Path

    _HERE = str(_Path(__file__).resolve().parent)
    if _HERE not in _sys.path:
        _sys.path.insert(0, _HERE)
    from preflight_image import ImagePreflightError, MAX_DIM, MAX_PIXELS, preflight_image_file

    del _HERE, _Path, _sys

MAX_MAP_BYTES = 256 * 1024 * 1024
UV_SAMPLE_FACES = 512
BOX_BLEND_DEFAULT = 0.1

ALLOWED_MAP_ROLES = frozenset({'albedo', 'base', 'roughness', 'smoothness', 'metallic', 'normal', 'height'})
_ROLE_COLORSPACE = {
    'albedo': 'sRGB',
    'base': 'sRGB',
    'roughness': 'Non-Color',
    'smoothness': 'Non-Color',
    'metallic': 'Non-Color',
    'normal': 'Non-Color',
    'height': 'Non-Color',
}


def validate_texture_maps(
    role_paths: Mapping[str, str | os.PathLike[str]],
    *,
    max_total_bytes: int = MAX_MAP_BYTES,
    max_pixels: int = MAX_PIXELS,
    max_dim: int = MAX_DIM,
) -> dict[str, Any]:
    """校验显式角色贴图映射，执行纯 Python 解码前容器预检与总字节上限核验。"""
    if not isinstance(role_paths, Mapping) or not role_paths:
        raise ValueError('贴图映射必须为非空字典（按显式角色提供路径，禁止靠文件名猜测）')
    if 'albedo' in role_paths and 'base' in role_paths:
        raise ValueError('贴图角色冲突：albedo 与 base 只能指定其一')
    if 'roughness' in role_paths and 'smoothness' in role_paths:
        raise ValueError('贴图角色冲突：roughness 与 smoothness 只能指定其一')

    total_bytes = 0
    resolved: dict[str, dict[str, Any]] = {}
    for role, raw_path in sorted(role_paths.items()):
        if role not in ALLOWED_MAP_ROLES:
            raise ValueError(f'未知的贴图角色 {role!r}（仅允许 {sorted(ALLOWED_MAP_ROLES)}）')
        path_str = os.fspath(raw_path)
        meta = preflight_image_file(path_str, max_pixels=max_pixels, max_dim=max_dim)
        total_bytes += meta['bytes']
        if total_bytes > max_total_bytes:
            raise ImagePreflightError(f'贴图集合总字节 {total_bytes} 超过上限 {max_total_bytes}')
        resolved[role] = {
            'path': path_str,
            'colorspace': _ROLE_COLORSPACE[role],
            'invert_to_roughness': role == 'smoothness',
            'is_bump_height': role == 'height',
            'preflight': meta,
        }
    return {'total_bytes': total_bytes, 'maps': resolved}


def _tri_area_3d(a: Sequence[float], b: Sequence[float], c: Sequence[float]) -> float:
    ux, uy, uz = b[0] - a[0], b[1] - a[1], b[2] - a[2]
    vx, vy, vz = c[0] - a[0], c[1] - a[1], c[2] - a[2]
    cx = uy * vz - uz * vy
    cy = uz * vx - ux * vz
    cz = ux * vy - uy * vx
    return 0.5 * math.sqrt(cx * cx + cy * cy + cz * cz)


def _tri_area_2d(a: Sequence[float], b: Sequence[float], c: Sequence[float]) -> float:
    return 0.5 * abs((b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1]))


def compute_metres_per_uv(
    verts: Sequence[Sequence[float]],
    faces: Sequence[Sequence[int]],
    uvs: Sequence[Sequence[float]] | None,
    *,
    max_faces: int = UV_SAMPLE_FACES,
    uv_faces: Sequence[Sequence[int]] | None = None,
) -> dict[str, Any]:
    """抽样至多 max_faces 个面求真实物理米数/UV 单位比；无可用 UV 时返回物体空间 Box 投影退化参数。"""
    if not uvs or not faces or not verts:
        return {'projection': 'box', 'blend': BOX_BLEND_DEFAULT, 'metres_per_uv': None, 'sampled_faces': 0}

    n_faces = len(faces)
    step = max(1, n_faces // max(1, max_faces))
    ratios: list[float] = []
    for idx in range(0, n_faces, step):
        if len(ratios) >= max_faces:
            break
        face = faces[idx]
        if len(face) < 3:
            continue
        uv_face = uv_faces[idx] if uv_faces is not None else face
        if len(uv_face) != len(face) or max(face) >= len(verts) or max(uv_face) >= len(uvs):
            continue
        a3 = sum(_tri_area_3d(verts[face[0]], verts[face[i]], verts[face[i+1]]) for i in range(1, len(face)-1))
        a2 = sum(_tri_area_2d(uvs[uv_face[0]], uvs[uv_face[i]], uvs[uv_face[i+1]]) for i in range(1, len(face)-1))
        if a3 > 1e-12 and a2 > 1e-12:
            ratios.append(math.sqrt(a3 / a2))

    if not ratios:
        return {'projection': 'box', 'blend': BOX_BLEND_DEFAULT, 'metres_per_uv': None, 'sampled_faces': 0}
    return {
        'projection': 'uv',
        'blend': 0.0,
        'metres_per_uv': float(statistics.median(ratios)),
        'sampled_faces': len(ratios),
    }


def apply_material_backfill(
    obj: Any,
    name: str,
    role_paths: Mapping[str, str | os.PathLike[str]],
    *,
    tile_metres: float = 1.0,
    slot_index: int = 0,
) -> dict[str, Any]:
    """在 Blender 子进程内按显式角色新建独立 Principled BSDF 并安全绑定材质槽，绝不覆盖原材质数据块。"""
    if not math.isfinite(tile_metres) or tile_metres <= 0:
        raise ValueError('tile_metres 必须为有限正数')
    mesh = getattr(obj, 'data', None)
    if mesh is None or not hasattr(mesh, 'materials') or not hasattr(mesh, 'polygons'):
        raise ValueError('材质回填需要网格物体')
    if not isinstance(slot_index, int) or slot_index < 0:
        raise ValueError('材质槽索引必须是非负整数')
    plan = validate_texture_maps(role_paths)

    import bpy  # noqa: PLC0415 — 仅在 Blender 子进程调用时懒导入

    layer = getattr(getattr(mesh, 'uv_layers', None), 'active', None)
    if layer is None:
        scale_info = compute_metres_per_uv([], [], None)
    else:
        verts = [obj.matrix_world @ v.co for v in mesh.vertices]
        faces = [p.vertices for p in mesh.polygons]
        uv_faces = [p.loop_indices for p in mesh.polygons]
        scale_info = compute_metres_per_uv(verts, faces, [entry.uv for entry in layer.data], uv_faces=uv_faces)

    with ExitStack() as rollback:
        mat = bpy.data.materials.new(name)
        rollback.callback(bpy.data.materials.remove, mat)
        mat.use_nodes = True
        nt = mat.node_tree
        bsdf = next(n for n in nt.nodes if n.type == 'BSDF_PRINCIPLED')
        tex_coord = nt.nodes.new('ShaderNodeTexCoord')
        mapping = nt.nodes.new('ShaderNodeMapping')
        if scale_info['projection'] == 'uv' and scale_info['metres_per_uv']:
            uv_scale = scale_info['metres_per_uv'] / tile_metres
            mapping.inputs['Scale'].default_value = (uv_scale, uv_scale, 1.0)
            nt.links.new(tex_coord.outputs['UV'], mapping.inputs['Vector'])
        else:
            inv = 1.0 / tile_metres
            mapping.inputs['Scale'].default_value = tuple(abs(scale) * inv for scale in obj.matrix_world.to_scale())
            nt.links.new(tex_coord.outputs['Object'], mapping.inputs['Vector'])

        normal_map = None
        bump = None
        for role, entry in plan['maps'].items():
            tex = nt.nodes.new('ShaderNodeTexImage')
            img = bpy.data.images.load(entry['path'], check_existing=False)
            rollback.callback(bpy.data.images.remove, img)
            img.colorspace_settings.name = entry['colorspace']
            tex.image = img
            if scale_info['projection'] == 'box':
                tex.projection = 'BOX'
                tex.projection_blend = BOX_BLEND_DEFAULT
            nt.links.new(mapping.outputs['Vector'], tex.inputs['Vector'])
            if role in ('albedo', 'base'):
                nt.links.new(tex.outputs['Color'], bsdf.inputs['Base Color'])
            elif role == 'metallic':
                nt.links.new(tex.outputs['Color'], bsdf.inputs['Metallic'])
            elif role == 'roughness':
                nt.links.new(tex.outputs['Color'], bsdf.inputs['Roughness'])
            elif role == 'smoothness':
                inv_node = nt.nodes.new('ShaderNodeInvert')
                nt.links.new(tex.outputs['Color'], inv_node.inputs['Color'])
                nt.links.new(inv_node.outputs['Color'], bsdf.inputs['Roughness'])
            elif role == 'normal':
                normal_map = nt.nodes.new('ShaderNodeNormalMap')
                nt.links.new(tex.outputs['Color'], normal_map.inputs['Color'])
            elif role == 'height':
                bump = nt.nodes.new('ShaderNodeBump')
                nt.links.new(tex.outputs['Color'], bump.inputs['Height'])
        if normal_map is not None:
            nt.links.new(normal_map.outputs['Normal'], (bump or bsdf).inputs['Normal'])
        if bump is not None:
            nt.links.new(bump.outputs['Normal'], bsdf.inputs['Normal'])

        while len(mesh.materials) <= slot_index:
            mesh.materials.append(None)
            rollback.callback(mesh.materials.pop, index=len(mesh.materials) - 1)
        obj.material_slots[slot_index].material = mat
        rollback.pop_all()
        return {'material': mat.name, 'slot_index': slot_index, 'scale': scale_info, 'total_bytes': plan['total_bytes']}
