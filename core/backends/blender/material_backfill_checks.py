# SPDX-License-Identifier: MIT
# SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
"""测试回填使用的 Blender 数据块、材质槽、节点连接协议，以及贴图文件预检的 fd 守卫。"""
import math
import os
import shutil
import struct
import sys
import tempfile
import unittest
import zlib
from collections import namedtuple
from types import SimpleNamespace as NS
from unittest.mock import patch

# 被测回填实现统一走包导入（python -m unittest core/backends/blender/material_backfill_checks.py，在仓库根运行）：
# 拿到的就是 apply_material_backfill 所在的模块对象本身，patch.object 才会作用到被测调用路径上
try:
    from core.backends.blender import backfill
    from core.backends.blender import preflight_image as pf
except ImportError:
    # 按路径直接运行本文件时 sys.path[0] 是脚本目录而不是仓库根：接上仓库根后仍然走包导入
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))))
    from core.backends.blender import backfill
    from core.backends.blender import preflight_image as pf

Vec = namedtuple('Vec', 'x y z', defaults=[0])


def _f32(x):
    """舍入到单精度（IEEE binary32）。"""
    return struct.unpack('<f', struct.pack('<f', x))[0]


class Matrix:
    """物体世界矩阵的最小替身：行主序 4×4，下标取行；@ 做完整的仿射变换。"""
    rows = ((2, 0, 0, 10), (0, 3, 0, 20), (0, 0, 4, 30), (0, 0, 0, 1))
    def __getitem__(self, index): return self.rows[index]
    def __matmul__(self, co): return Vec(2 * co.x + 10, 3 * co.y + 20, 4 * co.z + 30)
    def to_scale(self): return (2, 3, 4)


class Float32Matrix:
    """仿 Blender 单精度世界矩阵：元素与每次乘加都舍入到 float32，并带大坐标平移。"""
    def __init__(self, tx):
        self.rows = [[_f32(v) for v in row] for row in ((1, 0, 0, tx), (0, 1, 0, 0), (0, 0, 1, 0), (0, 0, 0, 1))]
    def __getitem__(self, index): return self.rows[index]
    def __matmul__(self, co):
        p = (co.x, co.y, co.z)
        out = []
        for row in self.rows[:3]:
            acc = 0.0
            for c in range(3):
                acc = _f32(acc + _f32(row[c] * p[c]))
            out.append(_f32(acc + row[3]))
        return Vec(*out)


class Slots(list):
    """材质槽 / 网格材质列表：追加空位时同步多出一格，pop 接受 index 关键字（与 Blender 集合接口一致）。"""
    def append(self, material=None): super().append(NS(link='DATA', material=material))
    def pop(self, index=-1): return super().pop(index)


class Sockets(dict):
    def __missing__(self, key):
        socket = self[key] = NS()
        return socket


class Nodes(dict):
    def new(self, kind):
        node = self[kind] = NS(type=kind, inputs=Sockets(), outputs=Sockets())
        return node
    def __iter__(self): return iter(self.values())


class Materials(list):
    def new(self, name):
        nodes = Nodes()
        nodes.new('BSDF_PRINCIPLED')
        tree = NS(nodes=nodes, links=NS(new=lambda src, dst: setattr(dst, 'source', src)))
        mat = NS(name=name, node_tree=tree)
        self.append(mat)
        return mat


class Images(list):
    def load(self, path, check_existing):
        if path == 'missing':
            raise RuntimeError('贴图加载失败')
        image = NS(colorspace_settings=NS())
        self.append(image)
        return image


def make_png(w, h):
    def chunk(ctype, data):
        return struct.pack('>I', len(data)) + ctype + data + struct.pack('>I', zlib.crc32(ctype + data) & 0xffffffff)
    ihdr = struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0)
    idat = zlib.compress(b'\x00' + b'\x00\x00\x00' * w)
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', ihdr) + chunk(b'IDAT', idat) + chunk(b'IEND', b'')


def quad_obj(matrix, coords, uvs):
    """单个四边面网格：局部坐标 coords（左下、右下、右上、左上）配 0..1 的 UV。"""
    mesh = NS(
        vertices=[NS(co=Vec(x, y, 0)) for x, y in coords],
        polygons=[NS(vertices=(0, 1, 2, 3), loop_indices=range(4))],
        loops=[NS(vertex_index=v) for v in range(4)],
        uv_layers=NS(active=NS(data=[NS(uv=uv) for uv in uvs])),
        materials=['shared'],
    )
    return NS(data=mesh, material_slots=[NS(link='DATA', material='original')], matrix_world=matrix)


class MaterialBackfillTests(unittest.TestCase):
    def setUp(self):
        self.blocks = NS(materials=Materials(), images=Images())
        self.enter_patch(patch.dict(sys.modules, bpy=NS(data=self.blocks)))
        self.maps = {role: {'path': role, 'colorspace': 'Non-Color'} for role in ('height', 'normal')}
        self.enter_patch(patch.object(backfill, 'validate_texture_maps', return_value={'maps': self.maps, 'total_bytes': 12}))
        self.slot = NS(link='OBJECT', material='original')
        # 两个三角面共用顶点，第二个 UV 岛平移且放大两倍。
        uv = [Vec(0, 0), Vec(1, 0), Vec(0, 1), Vec(8, 8), Vec(10, 8), Vec(8, 10)]
        indices = [(0, 1, 2), (1, 3, 2)]
        self.mesh = NS(
            vertices=[NS(co=v) for v in [Vec(0, 0), Vec(1, 0), Vec(0, 1), Vec(1, 1)]],
            polygons=[NS(vertices=f, loop_indices=range(3*i, 3*i+3)) for i, f in enumerate(indices)],
            loops=[NS(vertex_index=v) for face in indices for v in face],
            uv_layers=NS(active=NS(data=[NS(uv=p) for p in uv])), materials=['shared'],
        )
        self.obj = NS(data=self.mesh, material_slots=[self.slot], matrix_world=Matrix())

    def enter_patch(self, patcher):
        patcher.start()
        self.addCleanup(patcher.stop)

    def apply(self, **options):
        return backfill.apply_material_backfill(self.obj, '材质', {}, **options)

    def test_object_slot_and_normal_chain(self):
        self.mesh.uv_layers = []
        self.apply()
        mat, = self.blocks.materials
        self.assertIs(self.slot.material, mat)
        self.assertEqual(self.mesh.materials, ['shared'])
        nodes = mat.node_tree.nodes
        bump = nodes['ShaderNodeBump']
        self.assertIs(bump.inputs['Normal'].source, nodes['ShaderNodeNormalMap'].outputs['Normal'])
        self.assertIs(nodes['BSDF_PRINCIPLED'].inputs['Normal'].source, bump.outputs['Normal'])

    def test_loop_uv_and_world_area(self):
        result = self.apply()
        self.assertAlmostEqual(result['scale']['metres_per_uv'], 0.75 * 6**0.5)
        self.assertEqual(result['scale']['sampled_faces'], 2)
        # 网格带 calc_loop_triangles 时按它自己的三角化算（与 polygons 对齐）：另一条对角线的结果必须与扇形三角化区分得开
        unit_uv = [(0, 0), (1, 0), (1, 1), (0, 1)]

        class Identity:
            def __getitem__(self, index): return ((1, 0, 0, 0), (0, 1, 0, 0), (0, 0, 1, 0), (0, 0, 0, 1))[index]

        def folded_obj(coords, triangles, uvs=unit_uv, loops=range(4), tri_loops=None):
            mesh = NS(
                vertices=[NS(co=Vec(*c)) for c in coords], polygons=[NS(vertices=(0, 1, 2, 3), loop_indices=loops)],
                uv_layers=NS(active=NS(data=[NS(uv=uv) for uv in uvs])), materials=['shared'],
                loop_triangles=[NS(vertices=tri, loops=tloops, polygon_index=0) for tri, tloops in zip(triangles, tri_loops or triangles)],
                calc_loop_triangles=lambda: None,
            )
            return NS(data=mesh, material_slots=[NS(link='OBJECT', material=None)], matrix_world=Identity())

        coords = [(0, 0, 0), (2, 0, 1), (1, 1, 0), (0, 1, 3)]
        # 扇形（对角线 v0–v2）：sqrt(6)/2 + sqrt(19)/2，折合约 1.845；对角线 v1–v3：sqrt(41)/2 + sqrt(26)/2，折合约 2.398
        scale = backfill.apply_material_backfill(folded_obj(coords, ((0, 1, 3), (1, 2, 3))), '材质', {})['scale']
        self.assertAlmostEqual(scale['metres_per_uv'], math.sqrt((math.sqrt(41) + math.sqrt(26)) / 2), delta=1e-9)
        self.assertGreater(abs(scale['metres_per_uv'] - math.sqrt((math.sqrt(6) + math.sqrt(19)) / 2)), 0.5)
        # 对称折角两种对角线面积一致
        sym = [(0, 0, 0), (1, 0, 9), (1, 1, 0), (0, 1, 9)]
        for triangles in (((0, 1, 2), (0, 2, 3)), ((0, 1, 3), (1, 2, 3))):
            with self.subTest(triangles=triangles):
                scale = backfill.apply_material_backfill(folded_obj(sym, triangles), '材质', {})['scale']
                self.assertAlmostEqual(scale['metres_per_uv'], 163 ** 0.25, delta=1e-9)

        # UV 对折（蝴蝶结）：UV 按三角化的 loop 下标逐个三角形取绝对面积，不再被鞋带面积抵消成 0 而退化成 Box；
        # 部分抵消的也不按抵消后的有向面积算（会把比例虚高到 1.0）
        square = [(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0)]
        split = ((0, 1, 2), (0, 2, 3))
        bowtie = [(0, 0), (1, 1), (1, 0), (0, 1)]
        partial = [(0, 0), (2, 2), (2, 0), (0, 1)]
        # UV 缝拆分：该面的 loop 是 4..7，前 4 个 UV 属于别的面，拿顶点下标去查 UV 会算出别的面积
        other_face_uv = [(0, 0), (4, 0), (4, 4), (0, 4)]
        for label, uvs, loops, tri_loops, expected in (
            ('loop 与顶点同号', bowtie, range(4), None, 1.0),
            ('loop 与顶点同号 · 部分抵消', partial, range(4), None, math.sqrt(1 / 3)),
            ('UV 缝 loop 错开', other_face_uv + bowtie, range(4, 8), ((4, 5, 6), (4, 6, 7)), 1.0),
            ('UV 缝 loop 错开 · 部分抵消', other_face_uv + partial, range(4, 8), ((4, 5, 6), (4, 6, 7)), math.sqrt(1 / 3)),
        ):
            with self.subTest(label):
                scale = backfill.apply_material_backfill(folded_obj(square, split, uvs, loops, tri_loops), '材质', {})['scale']
                self.assertEqual((scale['projection'], scale['sampled_faces']), ('uv', 1))
                self.assertAlmostEqual(scale['metres_per_uv'], expected, delta=1e-9)
        quad = [(0, 1, 2, 3)]
        for label, uvs, uv_face, expected in (
            ('顶点三元组', bowtie, None, 1.0),
            ('顶点三元组 · 部分抵消', partial, None, math.sqrt(1 / 3)),
            ('顶点三元组 + UV 缝', other_face_uv + bowtie, [(4, 5, 6, 7)], 1.0),
        ):
            with self.subTest(label):
                result = backfill.compute_metres_per_uv(square, quad, uvs, uv_faces=uv_face, tri_faces=[split])
                self.assertEqual((result['projection'], result['sampled_faces']), ('uv', 1))
                self.assertAlmostEqual(result['metres_per_uv'], expected, delta=1e-9)

    def test_box_scale_without_active_uv(self):
        self.mesh.uv_layers.active = None
        result = self.apply(tile_metres=2)
        self.assertEqual(result['scale']['projection'], 'box')
        mapping = self.blocks.materials[0].node_tree.nodes['ShaderNodeMapping']
        self.assertEqual(mapping.inputs['Scale'].default_value, (1, 1.5, 2))

    def test_rollback(self):
        self.mesh.uv_layers = []
        self.maps['normal']['path'] = 'missing'
        with self.assertRaisesRegex(RuntimeError, '加载失败'):
            self.apply()
        self.assertEqual(self.blocks.materials, [])
        self.assertEqual(self.blocks.images, [])
        self.assertEqual(self.slot.material, 'original')

    def test_invalid_target(self):
        with self.assertRaises(ValueError):
            self.apply(slot_index=-1)
        self.obj.data = None
        with self.assertRaises(ValueError):
            self.apply()
        self.assertEqual(self.blocks.materials, [])

    def test_concave_face_area_matches_true_area(self):
        # U 形八边面（3×3 方块挖掉 1×2 的槽，真实面积 7）与同一外框的凸八边形（面积 9）配成两种 UV 映射
        u8 = [(0, 0), (3, 0), (3, 3), (2, 3), (2, 1), (1, 1), (1, 3), (0, 3)]
        convex8 = [(0, 0), (1.5, 0), (3, 0), (3, 1.5), (3, 3), (1.5, 3), (0, 3), (0, 1.5)]
        loops = [tuple(range(8))]
        uv_u8, uv_convex8 = [(x, y) for x, y in u8], [(x, y) for x, y in convex8]
        solid_u8 = [(x, y, 0) for x, y in u8]
        solid_convex8 = [(x, y, 0) for x, y in convex8]
        # 扇形三角化会把落到凹槽里的三角形也按绝对面积累加（U 形被高估成 11），两个方向都要按真实面积算
        concave = backfill.compute_metres_per_uv(solid_u8, loops, uv_convex8, uv_faces=loops)
        self.assertAlmostEqual(concave['metres_per_uv'], math.sqrt(7 / 9), delta=1e-9)
        self.assertEqual(concave['sampled_faces'], 1)
        concave_uv = backfill.compute_metres_per_uv(solid_convex8, loops, uv_u8, uv_faces=loops)
        self.assertAlmostEqual(concave_uv['metres_per_uv'], math.sqrt(9 / 7), delta=1e-9)
        same_shape = backfill.compute_metres_per_uv(solid_u8, loops, uv_u8, uv_faces=loops)
        self.assertAlmostEqual(same_shape['metres_per_uv'], 1.0, delta=1e-9)
        # 顶点带单精度量级噪声的 U 形仍是平面多边形：照旧按矢量面积取精确的 7，不会被误判成折面再按扇形高估成 11
        noisy_u8 = [(x, y, 3e-7 if i % 2 else -2e-7) for i, (x, y) in enumerate(u8)]
        noisy = backfill.compute_metres_per_uv(noisy_u8, loops, uv_convex8, uv_faces=loops)
        self.assertAlmostEqual(noisy['metres_per_uv'], math.sqrt(7 / 9), delta=1e-5)

        # 折面（顶点不共面的四边面）：叉积向量互相抵消，Newell 矢量面积只是投影面积，必须按三角化累加真实表面积
        unit_uv = [(0, 0), (1, 0), (1, 1), (0, 1)]
        quad = [(0, 1, 2, 3)]
        # 单位方格沿对角线 v0–v2 折起：90° 折角是两块面积各 0.5 的三角形；对折 180° 时矢量面积恰好抵消为 0，表面积仍是 1
        fold_90 = [(0, 0, 0), (1, 0, 0), (1, 1, 0), (0.5, 0.5, math.sqrt(0.5))]
        fold_180 = [(0, 0, 0), (1, 0, 0), (1, 1, 0), (1, 0, 0)]
        for label, coords, expected in (
            # 对称折角：两种对角线三角化的面积相同，都是 sqrt(163)；矢量面积只剩 1.0
            ('对称折角', [(0, 0, 0), (1, 0, 9), (1, 1, 0), (0, 1, 9)], 163 ** 0.25),
            # 轻度非平面：两块三角形各 sqrt(2)/2；矢量面积 1.10668**2
            ('轻度非平面', [(0, 0, 0), (1, 0, 0), (1, 1, 1), (0, 1, 0)], 2 ** 0.25),
            ('90° 折角', fold_90, 1.0),
            ('180° 对折', fold_180, 1.0),
        ):
            with self.subTest(label):
                result = backfill.compute_metres_per_uv(coords, quad, unit_uv, uv_faces=quad)
                self.assertEqual((result['projection'], result['sampled_faces']), ('uv', 1))
                self.assertAlmostEqual(result['metres_per_uv'], expected, delta=1e-6)
        for label, folded_uv, expected in (
            ('UV 对折', [(0, 0), (1, 1), (1, 0), (0, 1)], 1.0),
            ('UV 部分抵消', [(0, 0), (2, 2), (2, 0), (0, 1)], math.sqrt(1 / 3)),
        ):
            with self.subTest(label):
                result = backfill.compute_metres_per_uv([(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0)], quad, folded_uv, uv_faces=quad)
                self.assertEqual((result['projection'], result['sampled_faces']), ('uv', 1))
                self.assertAlmostEqual(result['metres_per_uv'], expected, delta=1e-9)
        # 多绕数自交多边形（五角星 UV）：纯多边形路径按自交处理，并与显式三角化结果一致
        star = [(0, 3), (2, -3), (-3, 1), (3, 1), (-2, -3)]
        house = [(0, 0, 0), (2, 0, 0), (2, 1, 0), (1, 2, 0), (0, 1, 0)]
        pent, fan = [tuple(range(5))], [(0, 1, 2), (0, 2, 3), (0, 3, 4)]
        with self.subTest('五角星 UV'):
            self.assertNotEqual(backfill._poly_area_2d(star), 16.0)
            self.assertEqual(backfill._poly_area_2d(star), 28.0)
            polygon = backfill.compute_metres_per_uv(house, pent, star, uv_faces=pent)
            triangulated = backfill.compute_metres_per_uv(house, pent, star, uv_faces=pent, tri_faces=[fan])
            self.assertEqual((polygon['projection'], polygon['sampled_faces']), ('uv', 1))
            self.assertAlmostEqual(polygon['metres_per_uv'], math.sqrt(3 / 28), delta=1e-9)
            self.assertAlmostEqual(polygon['metres_per_uv'], triangulated['metres_per_uv'], delta=1e-12)
        # 极薄简单平面 U 形（槽宽 2**-24，真实面积 3w - 2w² ≈ 1.8e-7）：有向面积只有扇形面积的 1.8e-7，
        # 不能按「抵消殆尽」误判成对折而取扇形面积 1.0；边界不自交就取精确的有向面积
        w = 2 ** -24
        thin_u = [(0, 0), (1, 0), (1, 1), (1 - w, 1), (1 - w, w), (w, w), (w, 1), (0, 1)]
        thin_area = 3 * w - 2 * w * w
        with self.subTest('极薄 U 形'):
            self.assertAlmostEqual(backfill._poly_area_2d(thin_u), thin_area, delta=thin_area * 1e-9)
            self.assertAlmostEqual(backfill._poly_area_3d([(x, y, 0) for x, y in thin_u]), thin_area, delta=thin_area * 1e-9)
        # 近 180° 微翘折面（翘起 1e-4，远超共面容差 1e-6 × 尺度）：不能按扇形法线夹角判成共面再取被抵消的投影面积 7e-5，
        # 要按三角化取约 1.0
        near_fold = [(0, 0, 0), (1, 0, 0), (1, 1, 0), (0.99999, 0.00001, 0.0001)]
        with self.subTest('近 180° 微翘折面'):
            result = backfill.compute_metres_per_uv(near_fold, quad, unit_uv, uv_faces=quad)
            self.assertEqual(result['projection'], 'uv')
            self.assertAlmostEqual(result['metres_per_uv'], 1.0, delta=1e-4)

    def test_linear_part_transforms_edge_vectors(self):
        # 物体局部坐标 + 世界矩阵线性部分，必须等价于先把顶点变换到世界坐标再算面积（平移不参与）
        local = [(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0), (1, 0, 1)]
        world_matrix = Matrix()
        world = [world_matrix @ Vec(*p) for p in local]
        faces = [(0, 1, 2), (0, 2, 3), (1, 4, 2)]
        uv_faces = [(0, 1, 2), (2, 3, 4), (5, 6, 7)]
        uvs = [(0, 0), (1, 0), (0, 1), (8, 8), (10, 8), (8, 10), (3, 0), (3, 2), (4, 2)]
        linear = tuple(tuple(world_matrix[i][j] for j in range(3)) for i in range(3))
        expected = backfill.compute_metres_per_uv(world, faces, uvs, uv_faces=uv_faces)['metres_per_uv']
        actual = backfill.compute_metres_per_uv(local, faces, uvs, uv_faces=uv_faces, linear=linear)['metres_per_uv']
        self.assertAlmostEqual(actual, expected, delta=1e-12)

    def test_large_translation_keeps_true_scale(self):
        # 1.3 m 的正方形贴到 0..1 的 UV：物体离原点 1e6 m。顶点先变换到世界坐标（单精度）再相减会丢精度（边长退成 1.25），
        # 只用线性部分变换局部边向量则不受平移影响
        matrix = Float32Matrix(1_000_000)
        coords = [(0.1, 0.1), (1.4, 0.1), (1.4, 1.4), (0.1, 1.4)]
        unit_uv = [(0, 0), (1, 0), (1, 1), (0, 1)]
        result = backfill.apply_material_backfill(quad_obj(matrix, coords, unit_uv), '材质', {})
        self.assertAlmostEqual(result['scale']['metres_per_uv'], 1.3, delta=1e-6)
        # 夹具自检：同一批顶点经单精度世界坐标相减确实会偏出这个容差，上面那条断言不是空过
        degraded = [matrix @ Vec(_f32(x), _f32(y), 0) for x, y in coords]
        naive = backfill.compute_metres_per_uv(degraded, [(0, 1, 2, 3)], unit_uv)
        self.assertGreater(abs(naive['metres_per_uv'] - 1.3), 0.01)

    def test_corrupt_indices_rejected(self):
        verts = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
        uvs = [(0, 0), (1, 0), (0, 1)]
        with self.assertRaisesRegex(ValueError, 'uv_faces'):
            backfill.compute_metres_per_uv(verts, [(0, 1, 2)], uvs, uv_faces=[(0, 1, 2), (0, 1, 2)])
        with self.assertRaises(TypeError):
            backfill.compute_metres_per_uv(verts, [(0, 1, 2)], uvs, uv_faces=[None])
        for faces, uv_faces, pattern in (
            ([(-1, 1, 2)], None, '负'), ([(0, 1, 3)], None, '越界'),
            ([(0, 1, 2)], [(-1, 1, 2)], '负'), ([(0, 1, 2)], [(0, 1, 5)], '越界'), ([(0, 1, 2)], [(0, 1)], 'uv_faces'),
        ):
            with self.subTest(faces=faces, uv_faces=uv_faces), self.assertRaisesRegex(ValueError, pattern):
                backfill.compute_metres_per_uv(verts, faces, uvs, uv_faces=uv_faces)
        for tri_faces, pattern in (([(0, 1, 2), (0, 1, 2)], 'tri_faces'), ([[(0, 1)]], '三元组'), ([[(-1, 1, 2)]], '负'), ([[(0, 1, 3)]], '越界')):
            with self.subTest(tri_faces=tri_faces), self.assertRaisesRegex(ValueError, pattern):
                backfill.compute_metres_per_uv(verts, [(0, 1, 2)], uvs, tri_faces=tri_faces)
        for kwargs, pattern in (
            ({'tri_loops': [[(0, 1, 2)]]}, 'tri_faces 一起'),
            ({'tri_faces': [None], 'tri_loops': [[(0, 1, 2)]]}, 'tri_faces 一起'),
            ({'tri_faces': [[(0, 1, 2)]], 'tri_loops': [[(0, 1, 2)], [(0, 1, 2)]]}, 'tri_loops 与 faces'),
            ({'tri_faces': [[(0, 1, 2)]], 'tri_loops': [[]]}, '三角形数'),
            ({'tri_faces': [[(0, 1, 2)]], 'tri_loops': [[(0, 1)]]}, '三元组'),
            ({'tri_faces': [[(0, 1, 2)]], 'tri_loops': [[(-1, 1, 2)]]}, '负'),
            ({'tri_faces': [[(0, 1, 2)]], 'tri_loops': [[(0, 1, 5)]]}, '越界'),
        ):
            with self.subTest(**kwargs), self.assertRaisesRegex(ValueError, pattern):
                backfill.compute_metres_per_uv(verts, [(0, 1, 2)], uvs, **kwargs)
        # 只给顶点三元组时，三角化的顶点必须在该面内（否则对不上 UV 的 loop）
        with self.assertRaisesRegex(ValueError, '不在该面内'):
            backfill.compute_metres_per_uv(verts + [(1, 1, 0)], [(0, 1, 2)], uvs + [(9, 9)], tri_faces=[[(0, 1, 3)]])

    def test_unsampled_face_corrupt_indices_rejected(self):
        # 6 个有效三角面配合 max_faces=2（step=3，只抽样第 0、3 面）：校验必须覆盖全部面，未抽样面含坏索引一律抛 ValueError
        verts = [(0, 0, 0), (1, 0, 0), (0, 1, 0), (1, 1, 0)]
        uvs = [(0, 0), (1, 0), (0, 1), (1, 1)]
        base_faces = [(0, 1, 2)] * 6
        baseline = backfill.compute_metres_per_uv(verts, base_faces, uvs, max_faces=2)
        self.assertEqual(baseline['projection'], 'uv')
        self.assertEqual(baseline['sampled_faces'], 2)
        self.assertAlmostEqual(baseline['metres_per_uv'], 1.0, delta=1e-9)

        for label, kwargs, pattern in (
            ('未抽样面顶点越界', {'faces': [*base_faces[:4], (0, 1, 4), base_faces[5]]}, '越界'),
            ('未抽样面顶点为负', {'faces': [base_faces[0], (-1, 1, 2), *base_faces[2:]]}, '负'),
            ('未抽样面 UV 越界', {'uv_faces': [*base_faces[:1], (0, 1, 9), *base_faces[2:]]}, '越界'),
            ('未抽样面 uv_faces 长度不符', {'uv_faces': [*base_faces[:5], (0, 1)]}, 'uv_faces'),
            ('未抽样面 tri_faces 越界', {'tri_faces': [[(0, 1, 2)]] * 4 + [[(0, 1, 7)]] + [[(0, 1, 2)]]}, '越界'),
            ('未抽样面 tri_loops 越界', {'tri_faces': [[(0, 1, 2)]] * 6, 'tri_loops': [[(0, 1, 2)]] * 2 + [[(0, 1, 6)]] + [[(0, 1, 2)]] * 3}, '越界'),
            ('未抽样面三角化顶点不在该面内', {'tri_faces': [[(0, 1, 2)]] * 1 + [[(0, 1, 3)]] + [[(0, 1, 2)]] * 4}, '不在该面内'),
            ('未抽样退化面含越界顶点', {'faces': [*base_faces[:5], (0, 9)]}, '越界'),
        ):
            with self.subTest(label):
                call_kwargs = dict(kwargs)
                faces_arg = call_kwargs.pop('faces', base_faces)
                with self.assertRaisesRegex(ValueError, pattern):
                    backfill.compute_metres_per_uv(verts, faces_arg, uvs, max_faces=2, **call_kwargs)

        # step=1 且前两面已填满 max_faces=2 时，尾部未抽样面含越界索引同样必须 Fail-Closed 拒绝
        tail_faces = [(0, 1, 2), (0, 1, 2), (0, 1, 5)]
        with self.assertRaisesRegex(ValueError, '越界'):
            backfill.compute_metres_per_uv(verts, tail_faces, uvs, max_faces=2)

    def test_truth_ambiguous_index_sequences_accepted(self):
        # NumPy 1D 整型 ndarray 的真值是歧义的：bool() 对它直接抛 ValueError，下标序列只能按 len / 迭代 / 下标取用。
        # faces / uv_faces / tri_faces / tri_loops 的元素是这种序列时回填必须照常算出比例，不能在「判空」上崩掉
        class Seq:
            """多元素 ndarray 的零依赖替身：仅提供序列协议，求真值抛 ValueError。"""
            def __init__(self, items): self.items = list(items)
            def __len__(self): return len(self.items)
            def __iter__(self): return iter(self.items)
            def __getitem__(self, index): return self.items[index]
            def __bool__(self): raise ValueError('The truth value of an array with more than one element is ambiguous.')

        verts = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
        uvs = [(0, 0), (1, 0), (0, 1)]
        face = (0, 1, 2)
        # 非空（3 元素）下标序列：faces / uv_faces / tri_faces / tri_loops 四个位置各自走到 _check_index_seq 的一处调用
        for where, kwargs in (
            ('faces', {'faces': [Seq(face)]}),
            ('uv_faces', {'faces': [face], 'uv_faces': [Seq(face)]}),
            ('tri_faces', {'faces': [face], 'tri_faces': [[Seq(face)]]}),
            ('tri_loops', {'faces': [face], 'tri_faces': [[face]], 'tri_loops': [[Seq(face)]]}),
        ):
            with self.subTest(where=where):
                scale = backfill.compute_metres_per_uv(verts, kwargs.pop('faces'), uvs, **kwargs)
                self.assertEqual((scale['projection'], scale['sampled_faces']), ('uv', 1))
                self.assertAlmostEqual(scale['metres_per_uv'], 1.0, delta=1e-12)
        # 空序列（0 元素）退化面：按长度跳过并退化成 Box 投影，不得先对它求真值
        self.assertEqual(
            backfill.compute_metres_per_uv(verts, [Seq([])], uvs, uv_faces=[Seq([])]),
            {'projection': 'box', 'blend': backfill.BOX_BLEND_DEFAULT, 'metres_per_uv': None, 'sampled_faces': 0},
        )
        # _check_index_seq 本体：空与非空都不求真值，返回纯 int 元组快照；负数 / 越界索引照常拒收
        self.assertEqual(backfill._check_index_seq(0, '顶点', Seq([]), len(verts)), ())
        self.assertEqual(backfill._check_index_seq(0, '顶点', Seq(face), len(verts)), face)
        for pattern, indices in (('负', [-1, 1, 2]), ('越界', [0, 1, 3])):
            with self.subTest(pattern), self.assertRaisesRegex(ValueError, pattern):
                backfill._check_index_seq(0, '顶点', Seq(indices), len(verts))

    def test_non_integer_and_bool_indices_rejected(self):
        class MutatingIndex:
            def __init__(self, val): self.val, self.calls = val, 0
            def __index__(self):
                self.calls += 1
                return self.val if self.calls == 1 else 999

        verts = [(0, 0, 0), (1, 0, 0), (0, 1, 0), (1, 1, 0)]
        uvs = [(0, 0), (1, 0), (0, 1), (1, 1)]
        base = [(0, 1, 2)] * 6
        expected = backfill.compute_metres_per_uv(verts, [(0, 1, 2)], uvs)
        # 可变 __index__ 包装器在纯多边形与 tri_faces+tri_loops 两条路径下均严格仅求值 1 次，不受二次突变污染
        with self.subTest('纯多边形与三角化单次物化'):
            poly_f = tuple(MutatingIndex(i) for i in (0, 1, 2))
            self.assertEqual(backfill.compute_metres_per_uv(verts, [poly_f], uvs), expected)
            self.assertEqual([w.calls for w in poly_f], [1, 1, 1])
            f_w, u_w, tf_w, tl_w = (tuple(MutatingIndex(i) for i in (0, 1, 2)) for _ in range(4))
            tri_res = backfill.compute_metres_per_uv(verts, [f_w], uvs, uv_faces=[u_w], tri_faces=[[tf_w]], tri_loops=[[tl_w]])
            self.assertEqual(tri_res, expected)
            self.assertEqual([w.calls for seq in (f_w, u_w, tf_w, tl_w) for w in seq], [1] * 12)
        # bool / float / str 无论位于抽样面还是未抽样面，均按 TypeError 拒收
        for label, kwargs in (
            ('未抽样面顶点含 bool', {'faces': [*base[:4], (True, 1, 2), base[5]]}),
            ('未抽样面顶点含 float', {'faces': [base[0], (0.0, 1, 2), *base[2:]]}),
            ('未抽样面 UV 含 bool', {'uv_faces': [*base[:2], (False, 1, 2), *base[3:]]}),
            ('未抽样面 UV 含 float', {'uv_faces': [*base[:4], (0, 1.0, 2), base[5]]}),
            ('未抽样面 tri_faces 含 float', {'tri_faces': [[(0, 1, 2)]] * 4 + [[(0, 1.0, 2)]] + [[(0, 1, 2)]]}),
            ('未抽样面 tri_loops 含 bool', {'tri_faces': [[(0, 1, 2)]] * 6, 'tri_loops': [[(0, 1, 2)]] * 2 + [[(0, True, 2)]] + [[(0, 1, 2)]] * 3}),
            ('抽样面顶点含 str', {'faces': [('0', 1, 2), *base[1:]]}),
        ):
            with self.subTest(label), self.assertRaises(TypeError):
                call_kwargs = dict(kwargs)
                backfill.compute_metres_per_uv(verts, call_kwargs.pop('faces', base), uvs, max_faces=2, **call_kwargs)

    def test_tri_faces_and_tri_loops_cross_face_refs_rejected(self):
        verts = [(0, 0, 0), (1, 0, 0), (0, 1, 0), (1, 1, 0)]
        uvs = [(0, 0), (1, 0), (0, 1), (2, 0), (3, 0), (2, 1)]
        faces = [(0, 1, 2), (1, 3, 2)]
        uv_faces = [(0, 1, 2), (3, 4, 5)]
        valid_tris = [[(0, 1, 2)], [(1, 3, 2)]]
        valid_loops = [[(0, 1, 2)], [(3, 4, 5)]]
        ok = backfill.compute_metres_per_uv(verts, faces, uvs, uv_faces=uv_faces, tri_faces=valid_tris, tri_loops=valid_loops)
        self.assertEqual((ok['projection'], ok['sampled_faces']), ('uv', 2))
        for label, tri_faces, tri_loops, pattern in (
            ('tri_faces 跨面引用他面顶点', [[(0, 1, 3)], [(1, 3, 2)]], valid_loops, '不在该面内'),
            ('tri_loops 跨面引用他面 loop', valid_tris, [[(0, 1, 4)], [(3, 4, 5)]], '不在该面内'),
            ('同面顶点与 loop 配对错位', valid_tris, [[(1, 0, 2)], [(3, 4, 5)]], '不匹配该面循环'),
        ):
            with self.subTest(label), self.assertRaisesRegex(ValueError, pattern):
                backfill.compute_metres_per_uv(verts, faces, uvs, uv_faces=uv_faces, tri_faces=tri_faces, tri_loops=tri_loops)
        # 未抽样面同样校验归属当前面
        many_faces = [(0, 1, 2), (1, 3, 2)] * 3
        many_uvs = [(0, 1, 2), (3, 4, 5)] * 3
        many_tris = [[(0, 1, 2)], [(1, 3, 2)]] * 3
        many_loops = [[(0, 1, 2)], [(3, 4, 5)]] * 3
        bad_unsampled_loops = [*many_loops[:4], [(0, 1, 5)], many_loops[5]]
        with self.assertRaisesRegex(ValueError, '不在该面内'):
            backfill.compute_metres_per_uv(verts, many_faces, uvs, max_faces=2, uv_faces=many_uvs, tri_faces=many_tris, tri_loops=bad_unsampled_loops)

    def test_bool_slot_index_rejected(self):
        # bool 是 int 的子类：True 不能被当成 1 号材质槽
        with self.assertRaisesRegex(ValueError, '材质槽索引'):
            self.apply(slot_index=True)
        self.assertEqual(self.blocks.materials, [])

    def test_object_without_material_slots_rejected(self):
        self.obj = NS(data=self.mesh, matrix_world=Matrix())
        with self.assertRaisesRegex(ValueError, '材质槽'):
            self.apply()
        self.assertEqual(self.blocks.materials, [])

    def test_slot_out_of_range_rolls_back(self):
        # 物体侧材质槽没有随网格材质列表增长：必须在加载任何贴图之前以 ValueError 拒绝，并把追加的空位退回
        self.mesh.materials = Slots(['shared'])
        with self.assertRaisesRegex(ValueError, '越界'):
            self.apply(slot_index=3)
        self.assertEqual(self.mesh.materials, ['shared'])
        self.assertEqual(self.blocks.materials, [])
        self.assertEqual(self.blocks.images, [])
        self.assertEqual(self.slot.material, 'original')

    def test_new_slot_is_bound_and_old_slot_kept(self):
        slots = Slots([self.slot])
        self.mesh.materials = self.obj.material_slots = slots
        result = self.apply(slot_index=2)
        mat, = self.blocks.materials
        self.assertIs(slots[2].material, mat)
        self.assertEqual(result['slot_index'], 2)
        self.assertIs(self.slot.material, 'original')


class PreflightFileGuardTests(unittest.TestCase):
    """preflight_image_file 的文件守卫：单 fd 非阻塞打开、fstat 只认普通文件、拒收符号链接、读期间大小变化拒收。"""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix='beiming-preflight-')
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.path = os.path.join(self.tmp, 'ok.png')
        with open(self.path, 'wb') as fh:
            fh.write(make_png(4, 2))

    def test_single_nonblocking_fd_closed_after_check(self):
        opened = []
        real_open = os.open

        def counting_open(path, flags, *rest):
            fd = real_open(path, flags, *rest)
            opened.append((fd, flags))
            return fd

        with patch.object(os, 'open', counting_open):
            meta = pf.preflight_image_file(self.path)
        self.assertEqual(meta['format'], 'png')
        [(fd, flags)] = opened
        self.assertEqual(bool(flags & getattr(os, 'O_NONBLOCK', 0)), bool(getattr(os, 'O_NONBLOCK', 0)), '必须带 O_NONBLOCK 打开')
        with self.assertRaises(OSError):
            os.fstat(fd)

    def test_rejects_non_regular_files(self):
        with self.assertRaises(pf.ImagePreflightError):
            pf.preflight_image_file(self.tmp)
        if not hasattr(os, 'mkfifo'):
            return
        fifo = os.path.join(self.tmp, 'pipe.png')
        os.mkfifo(fifo, 0o600)
        # 没有写端的 FIFO：阻塞打开会永远卡住，这里必须由 fstat 立刻拒收
        with self.assertRaisesRegex(pf.ImagePreflightError, '普通文件'):
            pf.preflight_image_file(fifo)
        for dev in ('/dev/null', '/dev/zero'):
            if os.path.exists(dev):
                with self.subTest(dev=dev), self.assertRaisesRegex(pf.ImagePreflightError, '普通文件'):
                    pf.preflight_image_file(dev)

    def test_rejects_symlink(self):
        link = os.path.join(self.tmp, 'link.png')
        try:
            os.symlink(self.path, link)
        except (OSError, NotImplementedError, AttributeError):
            # 平台不允许建符号链接：退回核对普通文件路径照常通过
            self.assertEqual(pf.preflight_image_file(self.path)['format'], 'png')
            return
        with self.assertRaisesRegex(pf.ImagePreflightError, '符号链接'):
            pf.preflight_image_file(link)
        self.assertEqual(pf.preflight_image_file(self.path)['format'], 'png')

    def test_rejects_size_change_during_read(self):
        real_fstat = os.fstat
        size = os.path.getsize(self.path)
        for reported in (size + 5, size - 5):
            def lying_fstat(fd, _size=reported):
                info = real_fstat(fd)
                return os.stat_result(info[:6] + (_size,) + info[7:])
            with self.subTest(reported=reported), patch.object(os, 'fstat', lying_fstat):
                with self.assertRaisesRegex(pf.ImagePreflightError, '大小发生变化'):
                    pf.preflight_image_file(self.path)
        self.assertEqual(pf.preflight_image_file(self.path)['bytes'], size)


if __name__ == '__main__':
    unittest.main()
