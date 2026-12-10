# -*- coding: utf-8 -*-
# SPDX-License-Identifier: MIT
# SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
"""北冥引擎 · Blender 外部贴图安全材质回填辅助（纯 Python 预检与米制 UV 校准；bpy 仅在应用函数内懒导入）。

依据 #385 P1 净室实现：
1. 严格按显式通道角色布线（albedo/base、roughness、smoothness、metallic、normal、height），禁止靠文件名猜测。
2. 所有贴图在进入 Blender 前必须通过 preflight_image_file 预检，且总字节数 <= 256 MiB。
3. 有 UV 时抽样至多 512 面的中位数求真实物理 metres_per_uv；无 UV 时退化为物体空间 Box 投影（blend=0.1），不改原网格数据。
   面积：平面多边形（含凹多边形）按矢量面积取精确值，折面按三角化累加各三角形的绝对面积；只用世界矩阵线性部分变换局部边向量。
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
# 判定平面多边形的容差：扇形三角形法线与参考法线夹角的余弦平方不低于 1 - 该值即视为共面；
# 共面但矢量面积不足三角化面积的该比例（对折抵消）时改用三角化面积
PLANAR_TOLERANCE = 1e-6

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


def _apply_linear(linear: Sequence[Sequence[float]] | None, vec: Sequence[float]) -> tuple[float, float, float]:
    if linear is None:
        return (vec[0], vec[1], vec[2])
    return tuple(
        linear[row][0] * vec[0] + linear[row][1] * vec[1] + linear[row][2] * vec[2]
        for row in range(3)
    )


def _cross_3d(u: Sequence[float], v: Sequence[float]) -> tuple[float, float, float]:
    return (u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0])


def _norm_3d(v: Sequence[float]) -> float:
    return math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2])


def _fan_is_planar(normals: Sequence[Sequence[float]]) -> bool:
    """扇形三角化的各法线是否互相平行（含反向）：平行即顶点共面。"""
    ref = max(normals, key=_norm_3d)
    ref_len2 = _norm_3d(ref) ** 2
    if ref_len2 == 0.0:
        return True
    # 比的是夹角余弦平方：单精度顶点噪声让法线偏转的角度很小，平方后更小，共面的凹多边形不会被误判成折面
    return all(
        (n[0] * ref[0] + n[1] * ref[1] + n[2] * ref[2]) ** 2 >= (1.0 - PLANAR_TOLERANCE) * _norm_3d(n) ** 2 * ref_len2
        for n in normals
    )


def _poly_area_3d(
    points: Sequence[Sequence[float]],
    linear: Sequence[Sequence[float]] | None = None,
) -> float:
    """多边形面的表面积（m²）：平面多边形取矢量面积（Newell 法），折面（顶点不共面）取扇形三角化后各三角形面积之和。

    Newell 法把叉积向量先累加再取模，只有顶点共面时才等于精确三角化后的面积和（凹多边形也精确）；折面的叉积向量互相抵消，
    模长只是投影面积（对称折角跌到不足真实面积的 1/12，对折直接归零并误退化成 Box 投影），必须改按三角化累加。
    points 为物体局部坐标；linear 是世界矩阵的 3×3 线性部分，只作用在相对首顶点的边向量上，平移分量不进运算。
    """
    origin = points[0]
    cx = cy = cz = 0.0
    normals: list[tuple[float, float, float]] = []
    for i in range(1, len(points) - 1):
        ux, uy, uz = _apply_linear(linear, tuple(points[i][axis] - origin[axis] for axis in range(3)))
        vx, vy, vz = _apply_linear(linear, tuple(points[i + 1][axis] - origin[axis] for axis in range(3)))
        normal = (uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx)
        cx += normal[0]
        cy += normal[1]
        cz += normal[2]
        normals.append(normal)
    vector = 0.5 * math.sqrt(cx * cx + cy * cy + cz * cz)
    fan = sum(0.5 * _norm_3d(n) for n in normals)
    # 共面但矢量面积被折返抵消殆尽（对折面）的同样按三角化算：面还在，面积不能归零
    return vector if vector > PLANAR_TOLERANCE * fan and _fan_is_planar(normals) else fan


def _triangles_area_3d(
    verts: Sequence[Sequence[float]],
    triangles: Sequence[Sequence[int]],
    linear: Sequence[Sequence[float]] | None = None,
) -> float:
    """按给定三角化（顶点在 verts 内的下标三元组）累加各三角形的绝对面积：边向量同样取相对每个三角形自己首顶点的差。"""
    total = 0.0
    for a, b, c in triangles:
        u = _apply_linear(linear, tuple(verts[b][axis] - verts[a][axis] for axis in range(3)))
        v = _apply_linear(linear, tuple(verts[c][axis] - verts[a][axis] for axis in range(3)))
        total += 0.5 * _norm_3d(_cross_3d(u, v))
    return total


def _poly_area_2d(points: Sequence[Sequence[float]]) -> float:
    """简单多边形的鞋带面积（相对首顶点取边向量），凹多边形同样精确。"""
    ox, oy = points[0][0], points[0][1]
    twice = 0.0
    for i in range(1, len(points) - 1):
        ux, uy = points[i][0] - ox, points[i][1] - oy
        vx, vy = points[i + 1][0] - ox, points[i + 1][1] - oy
        twice += ux * vy - uy * vx
    return 0.5 * abs(twice)


def _linear_part(matrix: Any) -> tuple[tuple[float, float, float], ...]:
    """取世界矩阵左上 3×3 的线性部分（行主序，转成 Python float）。"""
    try:
        return tuple(tuple(float(matrix[row][col]) for col in range(3)) for row in range(3))
    except (TypeError, IndexError, KeyError) as exc:
        raise ValueError('材质回填需要可按下标取行的世界矩阵') from exc


def _loop_triangles(mesh: Any) -> list[list[tuple[int, int, int]]] | None:
    """Blender 网格的真实三角化，按面归组成与 polygons 对齐的三角形下标表。

    网格对象不提供 calc_loop_triangles / loop_triangles 时返回 None，面积退回 _poly_area_3d 的平面 / 折面判定。
    """
    if not callable(getattr(mesh, 'calc_loop_triangles', None)) or not hasattr(mesh, 'loop_triangles'):
        return None
    mesh.calc_loop_triangles()
    by_face: list[list[tuple[int, int, int]]] = [[] for _ in mesh.polygons]
    for tri in mesh.loop_triangles:
        by_face[tri.polygon_index].append((int(tri.vertices[0]), int(tri.vertices[1]), int(tri.vertices[2])))
    return by_face


def compute_metres_per_uv(
    verts: Sequence[Sequence[float]],
    faces: Sequence[Sequence[int]],
    uvs: Sequence[Sequence[float]] | None,
    *,
    max_faces: int = UV_SAMPLE_FACES,
    uv_faces: Sequence[Sequence[int]] | None = None,
    linear: Sequence[Sequence[float]] | None = None,
    tri_faces: Sequence[Sequence[Sequence[int]]] | None = None,
) -> dict[str, Any]:
    """抽样至多 max_faces 个面求真实物理米数/UV 单位比；无可用 UV 时返回物体空间 Box 投影退化参数。

    verts 是物体局部坐标时传入世界矩阵线性部分 linear（3×3 行主序）：面积只用相对首顶点的边向量经 linear 变换，
    大坐标平移不参与运算；linear 为 None 时 verts 视为已是世界坐标。tri_faces 是与 faces 对齐的真实三角化（Blender 的
    loop_triangles，每个面一组顶点下标三元组）：给出的面按这些三角形的绝对面积累加，折面也能得到真实表面积；
    某个面没有给出三角形时按平面 / 折面自动判定（_poly_area_3d）。索引非法（负数、越界、uv_faces / tri_faces 与 faces
    数量或每面循环数不一致）一律抛 ValueError，不悄悄跳过。
    """
    if uv_faces is not None and len(uv_faces) != len(faces):
        raise ValueError(f'uv_faces 与 faces 的面数不一致（{len(uv_faces)} != {len(faces)}）')
    if tri_faces is not None and len(tri_faces) != len(faces):
        raise ValueError(f'tri_faces 与 faces 的面数不一致（{len(tri_faces)} != {len(faces)}）')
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
        if len(uv_face) != len(face):
            raise ValueError(f'第 {idx} 个面的 uv_faces 循环数（{len(uv_face)}）与顶点数（{len(face)}）不一致')
        triangles = tri_faces[idx] if tri_faces is not None else None
        checks = [('顶点', face, len(verts)), ('UV', uv_face, len(uvs))]
        for tri in triangles or ():
            if len(tri) != 3:
                raise ValueError(f'第 {idx} 个面的三角化顶点下标不是三元组（{len(tri)}）')
            checks.append(('三角化', tri, len(verts)))
        for label, indices, limit in checks:
            if min(indices) < 0:
                raise ValueError(f'第 {idx} 个面含负{label}索引')
            if max(indices) >= limit:
                raise ValueError(f'第 {idx} 个面的{label}索引越界（上限 {limit}）')
        if triangles:
            a3 = _triangles_area_3d(verts, triangles, linear)
        else:
            a3 = _poly_area_3d([verts[i] for i in face], linear)
        a2 = _poly_area_2d([uvs[i] for i in uv_face])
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
    # bool 是 int 的子类：True / False 不能被当成材质槽序号
    if not isinstance(slot_index, int) or isinstance(slot_index, bool) or slot_index < 0:
        raise ValueError('材质槽索引必须是非负整数')
    if getattr(obj, 'material_slots', None) is None:
        raise ValueError('材质回填需要带材质槽的物体')
    plan = validate_texture_maps(role_paths)

    import bpy  # noqa: PLC0415 — 仅在 Blender 子进程调用时懒导入

    layer = getattr(getattr(mesh, 'uv_layers', None), 'active', None)
    if layer is None:
        scale_info = compute_metres_per_uv([], [], None)
    else:
        # 顶点留在物体局部坐标：世界矩阵只取线性部分去变换边向量，离原点很远的物体不会因单精度平移丢掉面积精度；
        # 折面按网格自己的三角化（loop_triangles）累加真实表面积，不靠矢量面积抵消后的投影值
        faces = [p.vertices for p in mesh.polygons]
        uv_faces = [p.loop_indices for p in mesh.polygons]
        scale_info = compute_metres_per_uv(
            [v.co for v in mesh.vertices], faces, [entry.uv for entry in layer.data],
            uv_faces=uv_faces, linear=_linear_part(obj.matrix_world), tri_faces=_loop_triangles(mesh),
        )

    with ExitStack() as rollback:
        while len(mesh.materials) <= slot_index:
            mesh.materials.append(None)
            rollback.callback(mesh.materials.pop, index=len(mesh.materials) - 1)
        if slot_index >= len(obj.material_slots):
            raise ValueError(f'材质槽索引 {slot_index} 越界：物体只有 {len(obj.material_slots)} 个材质槽')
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

        obj.material_slots[slot_index].material = mat
        rollback.pop_all()
        return {'material': mat.name, 'slot_index': slot_index, 'scale': scale_info, 'total_bytes': plan['total_bytes']}
