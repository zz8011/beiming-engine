# -*- coding: utf-8 -*-
# SPDX-License-Identifier: MIT
# SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
"""薄兼容转发层：Blender 外部贴图安全材质回填的完整实现已迁入 core/backends/blender/backfill.py（旧入口只留 re-export）。

本文件只做两件事：把仓库根目录挂进 sys.path，再把 core 实现的公开符号原样转发（同一对象，不复制、不包装、不另放算法）。
旧调用方式保持不变：`import backfill`（脚本目录在 sys.path 上）、`import core.backends.blender.backfill`
与按路径直接执行本文件，指向的都是 core 的同一份实现；backfill 命名空间里照旧能取到 preflight_image 的预检符号。
"""
import sys as _sys
from pathlib import Path as _Path

_ROOT = _Path(__file__).resolve().parents[3]
if str(_ROOT) not in _sys.path:
    _sys.path.insert(0, str(_ROOT))

import core.backends.blender.backfill as _impl

ALLOWED_MAP_ROLES = _impl.ALLOWED_MAP_ROLES
BOX_BLEND_DEFAULT = _impl.BOX_BLEND_DEFAULT
ImagePreflightError = _impl.ImagePreflightError
MAX_DIM = _impl.MAX_DIM
MAX_MAP_BYTES = _impl.MAX_MAP_BYTES
MAX_PIXELS = _impl.MAX_PIXELS
UV_SAMPLE_FACES = _impl.UV_SAMPLE_FACES
apply_material_backfill = _impl.apply_material_backfill
compute_metres_per_uv = _impl.compute_metres_per_uv
preflight_image_file = _impl.preflight_image_file
validate_texture_maps = _impl.validate_texture_maps

__all__ = [
    'ALLOWED_MAP_ROLES',
    'BOX_BLEND_DEFAULT',
    'ImagePreflightError',
    'MAX_DIM',
    'MAX_MAP_BYTES',
    'MAX_PIXELS',
    'UV_SAMPLE_FACES',
    'apply_material_backfill',
    'compute_metres_per_uv',
    'preflight_image_file',
    'validate_texture_maps',
]

if __name__ == '__main__':
    # 按脚本执行时把入口交给 core 实现（实现没有命令行入口，与迁移前一样只定义符号、exit 0）
    import runpy as _runpy

    _runpy.run_module(_impl.__name__, run_name='__main__', alter_sys=True)

del _Path, _sys
