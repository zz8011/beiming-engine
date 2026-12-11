# -*- coding: utf-8 -*-
# SPDX-License-Identifier: MIT
# SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
"""北冥引擎 · Blender 外部贴图安全材质回填辅助（纯 Python 预检与米制 UV 校准；bpy 仅在应用函数内懒导入）。

依据 #385 P1 净室实现：
1. 严格按显式通道角色布线（albedo/base、roughness、smoothness、metallic、normal、height），禁止靠文件名猜测。
2. 所有贴图在进入 Blender 前必须通过 preflight_image_file 预检，且总字节数 <= 256 MiB。
3. 有 UV 时抽样至多 512 面的中位数求真实物理 metres_per_uv；无 UV 时退化为物体空间 Box 投影（blend=0.1），不改原网格数据。
   面积：平面多边形（含凹多边形）按矢量面积取精确值，折面按三角化累加各三角形的绝对面积；只用世界矩阵线性部分变换局部边向量。
   UV 面积同样取绝对值：对折 / 自交的 UV 按三角化累加各三角形的绝对面积，有真实三角化时 UV 按 loop 下标取。
"""
from __future__ import annotations

from contextlib import ExitStack
import math
import operator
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
_OMITTED = object()
# 判定平面多边形的容差：各顶点到参考平面的法向距离都不超过「多边形尺度 × 该值」即视为共面（吸收单精度顶点噪声）；
# 共面的多边形只在边界自交或有向面积抵消殆尽（对折）时改用三角化面积
PLANAR_TOLERANCE = 1e-6
# 有向面积相对扇形三角化绝对面积不高于该比例即视为抵消殆尽的对折，改按三角化绝对面积算
UV_FOLD_TOLERANCE = 1e-12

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

__all__ = [
    'ALLOWED_MAP_ROLES',
    'BOX_BLEND_DEFAULT',
    'ImagePreflightError',
    'MAX_DIM',
    'MAX_MAP_BYTES',
    'MAX_PIXELS',
    'PLANAR_TOLERANCE',
    'UV_FOLD_TOLERANCE',
    'UV_SAMPLE_FACES',
    'apply_material_backfill',
    'compute_metres_per_uv',
    'preflight_image_file',
    'validate_texture_maps',
]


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


def _coplanar_2d(
    offsets: Sequence[Sequence[float]],
    normals: Sequence[Sequence[float]],
) -> list[tuple[float, float]] | None:
    """顶点（相对首顶点）共面时给出它们在自身平面内的 2D 坐标，明显不共面返回 None。

    平面过首顶点，法向取面积最大的扇形三角形的单位法向（最稳）；各顶点到平面的法向距离都不超过「多边形尺度 ×
    PLANAR_TOLERANCE」即视为共面，尺度取离首顶点最远的顶点距离。不比扇形法线间的夹角：近 180° 微翘的折面两块法线
    几乎反平行，翘起 1e-4 也会被当成共面，随后取到被抵消的投影面积。
    """
    ref = max(normals, key=_norm_3d, default=(0.0, 0.0, 0.0))
    length = _norm_3d(ref)
    if length == 0.0:
        return None
    normal = (ref[0] / length, ref[1] / length, ref[2] / length)
    scale = max(_norm_3d(o) for o in offsets)
    if any(abs(o[0] * normal[0] + o[1] * normal[1] + o[2] * normal[2]) > PLANAR_TOLERANCE * scale for o in offsets):
        return None
    # 平面内的一组标准正交基：拿法向分量最小的坐标轴去叉法向，不会退化
    axis = min(range(3), key=lambda k: abs(normal[k]))
    u = _cross_3d(normal, tuple(float(k == axis) for k in range(3)))
    ulen = _norm_3d(u)
    u = (u[0] / ulen, u[1] / ulen, u[2] / ulen)
    v = _cross_3d(normal, u)
    return [(o[0] * u[0] + o[1] * u[1] + o[2] * u[2], o[0] * v[0] + o[1] * v[1] + o[2] * v[2]) for o in offsets]


def _poly_area_3d(
    points: Sequence[Sequence[float]],
    linear: Sequence[Sequence[float]] | None = None,
) -> float:
    """多边形面的表面积（m²）：共面的简单多边形取矢量面积（Newell 法），折面（顶点不共面）与对折 / 自交的共面多边形
    取扇形三角化后各三角形面积之和。

    Newell 法把叉积向量先累加再取模，只有顶点共面且边界不自交时才等于精确三角化后的面积和（凹多边形也精确，极薄的
    细长凹面同样精确）；折面的叉积向量互相抵消，模长只是投影面积（对称折角跌到不足真实面积的 1/12，对折直接归零并误
    退化成 Box 投影），必须改按三角化累加。points 为物体局部坐标；linear 是世界矩阵的 3×3 线性部分，只作用在相对首顶点
    的边向量上，平移分量不进运算。
    """
    origin = points[0]
    offsets = [_apply_linear(linear, tuple(p[axis] - origin[axis] for axis in range(3))) for p in points]
    normals = [_cross_3d(offsets[i], offsets[i + 1]) for i in range(1, len(points) - 1)]
    vector = 0.5 * _norm_3d((sum(n[0] for n in normals), sum(n[1] for n in normals), sum(n[2] for n in normals)))
    fan = sum(0.5 * _norm_3d(n) for n in normals)
    # 共面且不自交的取矢量面积；顶点不共面、边界自交（对折重合）或有向面积抵消殆尽的按三角化算：面还在，面积不能归零
    flat = _coplanar_2d(offsets, normals)
    if flat is not None and vector > UV_FOLD_TOLERANCE * fan and not _self_intersects(flat):
        return vector
    return fan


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


def _cross_2d(o: Sequence[float], a: Sequence[float], b: Sequence[float]) -> float:
    return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])


def _on_segment(a: Sequence[float], b: Sequence[float], p: Sequence[float]) -> bool:
    """三点共线时 p 是否落在线段 ab 上。"""
    return min(a[0], b[0]) <= p[0] <= max(a[0], b[0]) and min(a[1], b[1]) <= p[1] <= max(a[1], b[1])


def _opposite_sides(d1: float, d2: float) -> bool:
    return (d1 > 0) != (d2 > 0) and (d1 < 0) != (d2 < 0)


def _segments_touch(a: Sequence[float], b: Sequence[float], c: Sequence[float], d: Sequence[float]) -> bool:
    """线段 ab 与 cd 是否有公共点：严格穿越、端点接触、共线重叠都算。"""
    d1, d2 = _cross_2d(c, d, a), _cross_2d(c, d, b)
    d3, d4 = _cross_2d(a, b, c), _cross_2d(a, b, d)
    if _opposite_sides(d1, d2) and _opposite_sides(d3, d4):
        return True
    return (
        (d1 == 0 and _on_segment(c, d, a))
        or (d2 == 0 and _on_segment(c, d, b))
        or (d3 == 0 and _on_segment(a, b, c))
        or (d4 == 0 and _on_segment(a, b, d))
    )


def _self_intersects(points: Sequence[Sequence[float]]) -> bool:
    """多边形是否有非相邻边相交（蝴蝶结式的折叠 / 自交）。

    不设「各转角同向即凸多边形」的免检捷径：多绕数的自交多边形（如五角星）各转角同向，非相邻边照样相交。
    """
    count = len(points)
    edges = [(points[i], points[i + 1]) for i in range(count - 1)] + [(points[count - 1], points[0])]
    for i, (a, b) in enumerate(edges):
        left, right, bottom, top = min(a[0], b[0]), max(a[0], b[0]), min(a[1], b[1]), max(a[1], b[1])
        for j in range(i + 2, count):
            if i == 0 and j == count - 1:
                continue
            c, d = edges[j]
            if right < min(c[0], d[0]) or max(c[0], d[0]) < left or top < min(c[1], d[1]) or max(c[1], d[1]) < bottom:
                continue
            if _segments_touch(a, b, c, d):
                return True
    return False


def _poly_area_2d(points: Sequence[Sequence[float]]) -> float:
    """UV 多边形铺开的贴图面积：简单多边形（含凹多边形，哪怕极薄细长）取鞋带面积的精确值，折叠 / 自交多边形取扇形三角化后
    各三角形的绝对面积之和。

    对折的 UV（如 (0,0),(1,1),(1,0),(0,1)）鞋带面积正负抵消：全抵消时面被整段跳过而退化成 Box 投影，只抵消一部分时
    米制比例被算虚高。有向面积抵消殆尽，或非相邻边相交，都按折叠处理；不能拿「有向面积相对扇形面积偏小」当对折，
    极薄的简单凹形（如细 U 形）有向面积本来就只有扇形面积的百万分之一。
    """
    ox, oy = points[0][0], points[0][1]
    crosses = [
        (points[i][0] - ox) * (points[i + 1][1] - oy) - (points[i][1] - oy) * (points[i + 1][0] - ox)
        for i in range(1, len(points) - 1)
    ]
    signed = abs(sum(crosses))
    fan = sum(abs(cross) for cross in crosses)
    return 0.5 * signed if signed > UV_FOLD_TOLERANCE * fan and not _self_intersects(points) else 0.5 * fan


def _triangles_area_2d(uvs: Sequence[Sequence[float]], triangles: Sequence[Sequence[int]]) -> float:
    """按三角化的 UV（loop）下标三元组累加各三角形的绝对面积：折叠的 UV 不按有向面积正负抵消。"""
    total = 0.0
    for a, b, c in triangles:
        ux, uy = uvs[b][0] - uvs[a][0], uvs[b][1] - uvs[a][1]
        vx, vy = uvs[c][0] - uvs[a][0], uvs[c][1] - uvs[a][1]
        total += 0.5 * abs(ux * vy - uy * vx)
    return total


def _linear_part(matrix: Any) -> tuple[tuple[float, float, float], ...]:
    """取世界矩阵左上 3×3 的线性部分（行主序，转成 Python float）。"""
    try:
        return tuple(tuple(float(matrix[row][col]) for col in range(3)) for row in range(3))
    except (TypeError, IndexError, KeyError) as exc:
        raise ValueError('材质回填需要可按下标取行的世界矩阵') from exc


def _loop_triangles(
    mesh: Any,
) -> tuple[list[list[tuple[int, int, int]]], list[list[tuple[int, int, int]]]] | None:
    """Blender 网格的真实三角化，按面归组成与 polygons 对齐的两组三角形下标表：顶点下标（算 3D 面积）与 loop 下标（取 UV）。

    UV 有缝时同一个顶点在不同面上的 loop 不同，三角形的 UV 必须按 tri.loops 取，不能拿顶点下标去查。
    网格对象不提供 calc_loop_triangles / loop_triangles 时返回 None，面积退回 _poly_area_3d 的平面 / 折面判定。
    """
    if not callable(getattr(mesh, 'calc_loop_triangles', None)) or not hasattr(mesh, 'loop_triangles'):
        return None
    mesh.calc_loop_triangles()
    by_face: list[list[tuple[int, int, int]]] = [[] for _ in mesh.polygons]
    loops_by_face: list[list[tuple[int, int, int]]] = [[] for _ in by_face]
    for tri in mesh.loop_triangles:
        by_face[tri.polygon_index].append((int(tri.vertices[0]), int(tri.vertices[1]), int(tri.vertices[2])))
        loops_by_face[tri.polygon_index].append((int(tri.loops[0]), int(tri.loops[1]), int(tri.loops[2])))
    return by_face, loops_by_face


def _as_index(idx: int, label: str, value: Any) -> int:
    if isinstance(value, bool):
        raise TypeError(f'第 {idx} 个面的{label}索引不能是 bool（收到 {value!r}）')
    try:
        val = operator.index(value)
    except TypeError as exc:
        raise TypeError(f'第 {idx} 个面的{label}索引必须是整数（收到 {type(value).__name__}）') from exc
    return val if type(val) is int else int.__index__(val)


def _check_index_seq(idx: int, label: str, indices: Sequence[int], limit: int) -> tuple[int, ...]:
    # 按 len 判空而不是求真值：元素可能是 NumPy 1D ndarray，bool() 对多元素数组直接抛 ValueError
    if len(indices) == 0:
        return ()
    out: list[int] = []
    for raw in indices:
        val = _as_index(idx, label, raw)
        if val < 0:
            raise ValueError(f'第 {idx} 个面含负{label}索引')
        if val >= limit:
            raise ValueError(f'第 {idx} 个面的{label}索引越界（上限 {limit}）')
        out.append(val)
    return tuple(out)


def _validate_face_indices(
    idx: int,
    face: Sequence[int],
    uv_face: Any,
    n_verts: int,
    n_uvs: int,
    triangles: Sequence[Sequence[int]] | None,
    face_tri_loops: Sequence[Sequence[int]] | None,
) -> tuple[tuple[int, ...], tuple[int, ...], list[tuple[int, int, int]] | None, list[tuple[int, int, int]] | None]:
    face_ints = _check_index_seq(idx, '顶点', face, n_verts)
    if uv_face is _OMITTED:
        if face_ints and max(face_ints) >= n_uvs:
            raise ValueError(f'第 {idx} 个面的UV索引越界（上限 {n_uvs}）')
        uv_face_ints = face_ints
    else:
        if len(uv_face) != len(face_ints):
            raise ValueError(f'第 {idx} 个面的 uv_faces 循环数（{len(uv_face)}）与顶点数（{len(face_ints)}）不一致')
        uv_face_ints = _check_index_seq(idx, 'UV', uv_face, n_uvs)
    if triangles is None:
        return face_ints, uv_face_ints, None, None
    tri_ints: list[tuple[int, int, int]] = []
    for tri in triangles:
        if len(tri) != 3:
            raise ValueError(f'第 {idx} 个面的三角化顶点下标不是三元组（{len(tri)}）')
        a, b, c = _check_index_seq(idx, '三角化', tri, n_verts)
        tri_ints.append((a, b, c))
    tri_loop_ints: list[tuple[int, int, int]] | None = None
    if face_tri_loops is not None:
        if len(face_tri_loops) != len(tri_ints):
            raise ValueError(f'第 {idx} 个面的 tri_loops 三角形数（{len(face_tri_loops)}）与 tri_faces（{len(tri_ints)}）不一致')
        tri_loop_ints = []
        for tri in face_tri_loops:
            if len(tri) != 3:
                raise ValueError(f'第 {idx} 个面的 tri_loops 下标不是三元组（{len(tri)}）')
            a, b, c = _check_index_seq(idx, '三角化 UV', tri, n_uvs)
            tri_loop_ints.append((a, b, c))
    uv_triangles = _triangle_loops(idx, face_ints, uv_face_ints, tri_ints, tri_loop_ints)
    return face_ints, uv_face_ints, tri_ints, uv_triangles


def _triangle_loops(
    idx: int,
    face: Sequence[int],
    uv_face: Sequence[int],
    triangles: Sequence[Sequence[int]],
    tri_loops: Sequence[Sequence[int]] | None,
) -> list[tuple[int, int, int]]:
    """三角化的 UV（loop）下标三元组：单次物化为纯 int 元组并校验归属当前面，缺省 tri_loops 时按面内「顶点 → loop」映射。"""
    face_verts = tuple(v if type(v) is int else _as_index(idx, '顶点', v) for v in face)
    face_loops = tuple(lp if type(lp) is int else _as_index(idx, 'UV', lp) for lp in uv_face)
    tri_verts = [tuple(v if type(v) is int else _as_index(idx, '三角化', v) for v in tri) for tri in triangles]
    if tri_loops is not None:
        if len(tri_loops) != len(tri_verts):
            raise ValueError(f'第 {idx} 个面的 tri_loops 三角形数（{len(tri_loops)}）与 tri_faces（{len(tri_verts)}）不一致')
        face_vert_set = set(face_verts)
        face_loop_set = set(face_loops)
        face_pairs = set(zip(face_verts, face_loops))
        out: list[tuple[int, int, int]] = []
        for tri, raw_tloop in zip(tri_verts, tri_loops):
            if len(raw_tloop) != 3:
                raise ValueError(f'第 {idx} 个面的 tri_loops 下标不是三元组（{len(raw_tloop)}）')
            tloop = tuple(lp if type(lp) is int else _as_index(idx, '三角化 UV', lp) for lp in raw_tloop)
            for v, lp in zip(tri, tloop):
                if v not in face_vert_set:
                    raise ValueError(f'第 {idx} 个面的三角化顶点下标 {v} 不在该面内')
                if lp not in face_loop_set:
                    raise ValueError(f'第 {idx} 个面的 tri_loops 下标 {lp} 不在该面内')
                if (v, lp) not in face_pairs:
                    raise ValueError(f'第 {idx} 个面的三角化顶点下标 {v} 与 tri_loops 下标 {lp} 不匹配该面循环')
            out.append((tloop[0], tloop[1], tloop[2]))
        return out
    loop_of = dict(zip(face_verts, face_loops))
    try:
        return [(loop_of[a], loop_of[b], loop_of[c]) for a, b, c in tri_verts]
    except KeyError as exc:
        raise ValueError(f'第 {idx} 个面的三角化顶点下标 {exc.args[0]} 不在该面内') from exc


def compute_metres_per_uv(
    verts: Sequence[Sequence[float]],
    faces: Sequence[Sequence[int]],
    uvs: Sequence[Sequence[float]] | None,
    *,
    max_faces: int = UV_SAMPLE_FACES,
    uv_faces: Sequence[Sequence[int]] | None = None,
    linear: Sequence[Sequence[float]] | None = None,
    tri_faces: Sequence[Sequence[Sequence[int]]] | None = None,
    tri_loops: Sequence[Sequence[Sequence[int]]] | None = None,
) -> dict[str, Any]:
    """抽样至多 max_faces 个面求真实物理米数/UV 单位比；无可用 UV 时返回物体空间 Box 投影退化参数。

    verts 是物体局部坐标时传入世界矩阵线性部分 linear（3×3 行主序）：面积只用相对首顶点的边向量经 linear 变换，
    大坐标平移不参与运算；linear 为 None 时 verts 视为已是世界坐标。tri_faces 是与 faces 对齐的真实三角化（Blender 的
    loop_triangles，每个面一组顶点下标三元组）：给出的面按这些三角形的绝对面积累加，折面也能得到真实表面积；
    tri_loops 是同一批三角形的 loop（UV）下标，UV 有缝时与顶点下标不一一对应，UV 面积必须按它取，只给 tri_faces 时按
    面内「顶点 → loop」对应关系映过去。某个面没有给出三角形时按平面 / 折面自动判定（_poly_area_3d）。UV 面积同样
    累加绝对值：对折 / 自交的 UV 不会因有向面积正负抵消而归零（整段跳过退化成 Box）或把比例算虚高。索引非法
    （负数、越界、uv_faces / tri_faces / tri_loops 与 faces 数量或每面循环数不一致、三角化顶点不在该面内）一律抛
    ValueError，不悄悄跳过。
    """
    if uv_faces is not None and len(uv_faces) != len(faces):
        raise ValueError(f'uv_faces 与 faces 的面数不一致（{len(uv_faces)} != {len(faces)}）')
    if tri_faces is not None and len(tri_faces) != len(faces):
        raise ValueError(f'tri_faces 与 faces 的面数不一致（{len(tri_faces)} != {len(faces)}）')
    if tri_loops is not None and tri_faces is None:
        raise ValueError('tri_loops 给出三角化的 UV（loop）下标，必须与 tri_faces 一起提供')
    if tri_loops is not None and len(tri_loops) != len(faces):
        raise ValueError(f'tri_loops 与 faces 的面数不一致（{len(tri_loops)} != {len(faces)}）')
    if not uvs or not faces or not verts:
        return {'projection': 'box', 'blend': BOX_BLEND_DEFAULT, 'metres_per_uv': None, 'sampled_faces': 0}

    n_faces = len(faces)
    n_verts = len(verts)
    n_uvs = len(uvs)
    step = max(1, n_faces // max(1, max_faces))
    ratios: list[float] = []
    for idx, face in enumerate(faces):
        raw_uv_face = uv_faces[idx] if uv_faces is not None else _OMITTED
        raw_triangles = tri_faces[idx] if tri_faces is not None else None
        raw_tri_loops = tri_loops[idx] if tri_loops is not None else None
        face_ints, uv_face_ints, tri_ints, uv_triangles = _validate_face_indices(
            idx, face, raw_uv_face, n_verts, n_uvs, raw_triangles, raw_tri_loops
        )
        if idx % step != 0 or len(ratios) >= max_faces or len(face_ints) < 3:
            continue
        if tri_ints:
            a3 = _triangles_area_3d(verts, tri_ints, linear)
            a2 = _triangles_area_2d(uvs, uv_triangles)
        else:
            a3 = _poly_area_3d([verts[i] for i in face_ints], linear)
            a2 = _poly_area_2d([uvs[i] for i in uv_face_ints])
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
        # 折面按网格自己的三角化（loop_triangles）累加真实表面积，不靠矢量面积抵消后的投影值；
        # 对折的 UV 同理按三角化的 loop 下标逐个三角形累加绝对面积
        faces = [p.vertices for p in mesh.polygons]
        uv_faces = [p.loop_indices for p in mesh.polygons]
        triangles, tri_loops = _loop_triangles(mesh) or (None, None)
        scale_info = compute_metres_per_uv(
            [v.co for v in mesh.vertices], faces, [entry.uv for entry in layer.data],
            uv_faces=uv_faces, linear=_linear_part(obj.matrix_world), tri_faces=triangles, tri_loops=tri_loops,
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
