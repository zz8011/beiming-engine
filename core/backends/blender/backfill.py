# -*- coding: utf-8 -*-
# SPDX-License-Identifier: MIT
# SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
"""Blender 贴图安全回填。按显式通道预检，使用世界边向量校准 UV，无有效 UV 时退化为 Box 投影。"""
from __future__ import annotations

from array import array
from bisect import bisect_left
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
# 共面的多边形只在边界自交时改用三角化面积
PLANAR_TOLERANCE = 1e-6
# 极薄的简单凹面也可能发生大幅抵消，此比例只触发高精度求和
UV_FOLD_TOLERANCE = 1e-12

ALLOWED_MAP_ROLES = frozenset({'albedo', 'base', 'roughness', 'smoothness', 'metallic', 'normal', 'height'})
_ROLE_COLORSPACE = {role: 'sRGB' if role in ('albedo', 'base') else 'Non-Color' for role in ALLOWED_MAP_ROLES}

__all__ = [
    'ALLOWED_MAP_ROLES', 'BOX_BLEND_DEFAULT', 'ImagePreflightError', 'MAX_DIM', 'MAX_MAP_BYTES', 'MAX_PIXELS',
    'PLANAR_TOLERANCE', 'UV_FOLD_TOLERANCE', 'UV_SAMPLE_FACES', 'apply_material_backfill',
    'compute_metres_per_uv', 'preflight_image_file', 'validate_texture_maps',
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

def _coplanar_2d(offsets, normals):
    """以最大三角形为参考平面。近 180° 折面的法向几乎平行，须按点到平面的距离判断。"""
    ref = max(normals, key=_norm_3d)
    length = _norm_3d(ref)
    limit = PLANAR_TOLERANCE * max(map(_norm_3d, offsets)) * length
    if not length or any(abs(sum(map(operator.mul, point, ref))) > limit for point in offsets):
        return None
    return _project(offsets, max(range(3), key=lambda axis: abs(ref[axis])))

def _project(offsets, axis):
    return [(point[(axis + 1) % 3], point[(axis + 2) % 3]) for point in offsets]

def _ear_clip(points: Sequence[Sequence[float]], winding: int) -> list[tuple[int, int, int]] | None:
    """按简单投影的边界切耳。保留原始下标，面积由对应的空间三角形决定。

    按最长轴二分顶点。若包围盒在任一耳边左侧最远的角仍在右侧，整组顶点都不可能阻挡该耳。
    """
    count = len(points)
    previous = [(index - winding) % count for index in range(count)]
    following = [(index + winding) % count for index in range(count)]

    def partition(indices):
        horizontal, vertical = zip(*(points[index] for index in indices))
        bounds = min(horizontal), max(horizontal), min(vertical), max(vertical)
        if len(indices) <= 8:
            return bounds, indices, ()
        axis = 0 if bounds[1] - bounds[0] >= bounds[3] - bounds[2] else 1
        indices.sort(key=lambda index: points[index][axis])
        middle = len(indices) // 2
        return bounds, (), (partition(indices[:middle]), partition(indices[middle:]))

    tree = partition(list(range(count)))

    def is_ear(left: int, tip: int, right: int) -> bool:
        start, middle, end = points[left], points[tip], points[right]
        if _cross_2d(start, middle, end) <= 0:
            return False
        edges = ((start, middle), (middle, end), (end, start))
        horizontal, vertical = zip(start, middle, end)
        low_x, high_x = min(horizontal), max(horizontal)
        low_y, high_y = min(vertical), max(vertical)
        pending = [tree]
        while pending:
            (xmin, xmax, ymin, ymax), indices, children = pending.pop()
            if xmax < low_x or xmin > high_x or ymax < low_y or ymin > high_y:
                continue
            for first, second in edges:
                extreme = (xmin if second[1] > first[1] else xmax, ymax if second[0] > first[0] else ymin)
                if _cross_2d(first, second, extreme) < 0:
                    break
            else:
                pending.extend(children)
                for index in indices:
                    if following[index] != -1 and index not in (left, tip, right):
                        if all(_cross_2d(first, second, points[index]) >= 0 for first, second in edges):
                            return False
        return True

    triangles = []
    tip = min(range(count), key=points.__getitem__)
    while count > 3:
        for _ in range(count):
            left, right = previous[tip], following[tip]
            if is_ear(left, tip, right):
                triangles.append((left, tip, right))
                following[left], previous[right] = right, left
                following[tip] = -1
                count -= 1
                tip = following[right]
                break
            tip = right
        else:
            return None
    triangles.append((previous[tip], tip, following[tip]))
    return triangles

def _poly_area_3d(
    points: Sequence[Sequence[float]],
    linear: Sequence[Sequence[float]] | None = None,
) -> float:
    """简单平面取矢量面积，非平面凹面按法向投影切耳，自交或投影退化时保留扇形绝对面积。"""
    if len(points) < 3:
        return 0.0
    origin = points[0]
    offsets = []
    for point in points:
        offset = _apply_linear(linear, tuple(point[axis] - origin[axis] for axis in range(3)))
        if not offsets or offset != offsets[-1]:
            offsets.append(offset)
    if offsets[-1] == offsets[0]:
        offsets.pop()
    if len(offsets) < 3:
        return 0.0
    normals = [_cross_3d(offsets[index], offsets[index + 1]) for index in range(1, len(offsets) - 1)]
    normal = tuple(math.fsum(component) for component in zip(*normals))
    flat = _coplanar_2d(offsets, normals)
    if flat is not None:
        if not _self_intersects(flat):
            return 0.5 * _norm_3d(normal)
    else:
        axis = max(range(3), key=lambda index: abs(normal[index]))
        winding = 1 if normal[axis] > 0 else -1
        if normal[axis] and any(part[axis] * winding < 0 for part in normals):
            projected = _project(offsets, axis)
            if not _self_intersects(projected):
                triangles = _ear_clip(projected, winding)
                if triangles is not None:
                    return _triangles_area_3d(offsets, triangles)
    return 0.5 * math.fsum(_norm_3d(part) for part in normals)

def _triangles_area_3d(
    verts: Sequence[Sequence[float]],
    triangles: Sequence[Sequence[int]],
    linear: Sequence[Sequence[float]] | None = None,
) -> float:
    """显式三角化使用每个三角形自身的边向量。"""
    total = 0.0
    for first, second, third in triangles:
        edge1 = _apply_linear(linear, tuple(map(operator.sub, verts[second], verts[first])))
        edge2 = _apply_linear(linear, tuple(map(operator.sub, verts[third], verts[first])))
        total += 0.5 * _norm_3d(_cross_3d(edge1, edge2))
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
    """去掉零长边后按 (x, y) 扫描。首次相交的边必先成为邻居，叉积定位可处理竖边。"""
    if len(points) < 4:
        return False
    ring = [(point[0], point[1]) for index, point in enumerate(points)
            if point[0] != points[index - 1][0] or point[1] != points[index - 1][1]]
    count = len(ring)
    if count < 4:
        return False
    if len(set(ring)) != count:
        return True

    def touches(first, second):
        return first[1] != second[1] and _segments_touch(*first, *second)

    active = []
    for index in sorted(range(count), key=ring.__getitem__):
        point = ring[index]
        neighbours = (ring[index - 1], ring[(index + 1) % count])
        outgoing = [(point, other) for other in neighbours if point < other]
        if len(outgoing) == 2:
            turn = _cross_2d(point, *neighbours)
            if turn == 0:
                return True
            if turn < 0:
                outgoing.reverse()
        slot = bisect_left(active, 0, key=lambda edge: -_cross_2d(*edge, point))
        stop = slot + 2 - len(outgoing)
        if any(edge[1] != point for edge in active[slot:stop]):
            return True
        if stop < len(active) and _cross_2d(*active[stop], point) == 0:
            return True
        below = active[slot - 1] if slot else None
        above = active[stop] if stop < len(active) else None
        if outgoing:
            if below and touches(below, outgoing[0]):
                return True
            if above and touches(outgoing[-1], above):
                return True
        elif below and above and touches(below, above):
            return True
        active[slot:stop] = outgoing
    return False

def _poly_area_2d(points: Sequence[Sequence[float]]) -> float:
    """极薄的简单凹形也可能几乎完全抵消，折叠由边界相交决定。"""
    crosses = [_cross_2d(points[0], points[index], points[index + 1]) for index in range(1, len(points) - 1)]
    fan = sum(map(abs, crosses))
    if _self_intersects(points):
        return 0.5 * fan
    signed = abs(sum(crosses))
    if signed <= UV_FOLD_TOLERANCE * fan:
        signed = abs(math.fsum(crosses))
    return 0.5 * signed

def _triangles_area_2d(uvs: Sequence[Sequence[float]], triangles: Sequence[Sequence[int]]) -> float:
    """对折的 UV 逐三角形取绝对面积，避免抵消。"""
    return 0.5 * math.fsum(abs(_cross_2d(uvs[first], uvs[second], uvs[third])) for first, second, third in triangles)

def _linear_part(matrix: Any) -> tuple[tuple[float, float, float], ...]:
    """取世界矩阵左上 3×3 的线性部分（行主序，转成 Python float）。"""
    try:
        return tuple(tuple(float(matrix[row][col]) for col in range(3)) for row in range(3))
    except (TypeError, IndexError, KeyError) as exc:
        raise ValueError('材质回填需要可按下标取行的世界矩阵') from exc


class _TriangleColumn(Sequence):
    """顶点和 UV 复用同一份紧凑面索引，只在校验当前面时读取该面的三角形。"""

    def __init__(self, triangles, heads, links, attribute):
        self.triangles = triangles
        self.heads = heads
        self.links = links
        self.attribute = attribute

    def __len__(self):
        return len(self.heads)

    def __getitem__(self, index):
        if isinstance(index, slice):
            return [self[face] for face in range(*index.indices(len(self)))]
        number = self.heads[index]
        items = []
        while number >= 0:
            items.append(tuple(getattr(self.triangles[number], self.attribute)))
            number = self.links[number]
        items.reverse()
        return items

def _loop_triangles(mesh: Any) -> tuple[_TriangleColumn, _TriangleColumn] | None:
    """按面索引真实三角化。UV 缝两侧的顶点可以共用，loop 不能共用。"""
    if not callable(getattr(mesh, 'calc_loop_triangles', None)) or not hasattr(mesh, 'loop_triangles'):
        return None
    mesh.calc_loop_triangles()
    triangles = mesh.loop_triangles
    heads = array('i', [-1]) * len(mesh.polygons)
    links = array('i')
    for number, tri in enumerate(triangles):
        index = _as_index(number, '三角化所属面', tri.polygon_index)
        if not 0 <= index < len(heads):
            raise ValueError(f'第 {number} 个三角形的面索引 {index} 越界（面数 {len(heads)}）')
        links.append(heads[index])
        heads[index] = number
    return _TriangleColumn(triangles, heads, links, 'vertices'), _TriangleColumn(triangles, heads, links, 'loops')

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
        if face_tri_loops is not None and len(face_tri_loops):
            raise ValueError(f'第 {idx} 个面的 tri_loops 必须与 tri_faces 一起提供')
        return face_ints, uv_face_ints, None, None
    tri_ints: list[tuple[int, int, int]] = []
    for tri in triangles:
        if len(tri) != 3:
            raise ValueError(f'第 {idx} 个面的三角化顶点下标不是三元组（{len(tri)}）')
        a, b, c = _check_index_seq(idx, '三角化', tri, n_verts)
        tri_ints.append((a, b, c))
    uv_triangles = _triangle_loops(idx, face_ints, uv_face_ints, tri_ints, face_tri_loops, n_uvs)
    return face_ints, uv_face_ints, tri_ints, uv_triangles

def _triangle_loops(
    idx: int,
    face: Sequence[int],
    uv_face: Sequence[int],
    triangles: Sequence[Sequence[int]],
    tri_loops: Sequence[Sequence[int]] | None,
    n_uvs: int,
) -> list[tuple[int, int, int]]:
    """顶点与面循环已校验。显式 loop 须与同一面的顶点逐角配对，缺省时按面内映射推导。"""
    if tri_loops is not None:
        if len(tri_loops) != len(triangles):
            raise ValueError(f'第 {idx} 个面的 tri_loops 三角形数（{len(tri_loops)}）与 tri_faces（{len(triangles)}）不一致')
        face_vert_set = set(face)
        face_loop_set = set(uv_face)
        face_pairs = set(zip(face, uv_face))
        out: list[tuple[int, int, int]] = []
        for tri, raw_tloop in zip(triangles, tri_loops):
            if len(raw_tloop) != 3:
                raise ValueError(f'第 {idx} 个面的 tri_loops 下标不是三元组（{len(raw_tloop)}）')
            tloop = _check_index_seq(idx, '三角化 UV', raw_tloop, n_uvs)
            for v, lp in zip(tri, tloop):
                if v not in face_vert_set:
                    raise ValueError(f'第 {idx} 个面的三角化顶点下标 {v} 不在该面内')
                if lp not in face_loop_set:
                    raise ValueError(f'第 {idx} 个面的 tri_loops 下标 {lp} 不在该面内')
                if (v, lp) not in face_pairs:
                    raise ValueError(f'第 {idx} 个面的三角化顶点下标 {v} 与 tri_loops 下标 {lp} 不匹配该面循环')
            out.append((tloop[0], tloop[1], tloop[2]))
        return out
    loop_of = dict(zip(face, uv_face))
    try:
        return [(loop_of[a], loop_of[b], loop_of[c]) for a, b, c in triangles]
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
    """取至多 max_faces 个有效面的米/UV 中位数。所有面的索引和 loop 归属都须通过校验。

    linear 只变换局部边向量。优先使用网格三角化与对应的 UV loop，缺省时按多边形边界求面积。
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
        if a3 > 0 and a2 > 0:
            ratio = math.sqrt(a3) / math.sqrt(a2)
            if 0 < ratio < math.inf:
                ratios.append(ratio)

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
