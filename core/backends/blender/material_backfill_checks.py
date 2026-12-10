# SPDX-License-Identifier: MIT
# SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
"""测试回填使用的 Blender 数据块、材质槽和节点连接协议。"""
import os
import sys
import unittest
from collections import namedtuple
from types import SimpleNamespace as NS
from unittest.mock import patch

# 被测的回填实现是同目录的 backfill.py：从仓库根按 unittest 路径方式运行本文件时脚本目录不在 sys.path 上，这里显式接上
_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

import backfill

Vec = namedtuple('Vec', 'x y z', defaults=[0])


class Matrix:
    def __matmul__(self, co):
        return Vec(2 * co.x, 3 * co.y, 4 * co.z)

    def to_scale(self):
        return (2, 3, 4)


class Sockets(dict):
    def __missing__(self, key):
        socket = self[key] = NS()
        return socket


class Nodes(dict):
    def new(self, kind):
        node = self[kind] = NS(type=kind, inputs=Sockets(), outputs=Sockets())
        return node

    def __iter__(self):
        return iter(self.values())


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


if __name__ == '__main__':
    unittest.main()
