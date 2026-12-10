# -*- coding: utf-8 -*-
# SPDX-License-Identifier: MIT
# SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
"""薄兼容转发层：外部贴图容器预检的完整实现已迁入 core/backends/blender/preflight_image.py（旧入口只留 re-export）。

本文件只做两件事：把仓库根目录挂进 sys.path，再把 core 实现的公开符号原样转发（同一对象，不复制、不包装、不另放算法）。
旧调用方式保持不变：`import preflight_image`（脚本目录在 sys.path 上）、`import core.backends.blender.preflight_image`
与按路径直接执行本文件，指向的都是 core 的同一份实现。
"""
import sys as _sys
from pathlib import Path as _Path

_ROOT = _Path(__file__).resolve().parents[3]
if str(_ROOT) not in _sys.path:
    _sys.path.insert(0, str(_ROOT))

import core.backends.blender.preflight_image as _impl

ImagePreflightError = _impl.ImagePreflightError
MAX_BYTES = _impl.MAX_BYTES
MAX_DIM = _impl.MAX_DIM
MAX_JPEG_SCANS = _impl.MAX_JPEG_SCANS
MAX_JPEG_SEGMENTS = _impl.MAX_JPEG_SEGMENTS
MAX_PNG_CHUNKS = _impl.MAX_PNG_CHUNKS
MAX_PIXELS = _impl.MAX_PIXELS
preflight_image_bytes = _impl.preflight_image_bytes
preflight_image_file = _impl.preflight_image_file

__all__ = [
    'ImagePreflightError',
    'MAX_BYTES',
    'MAX_DIM',
    'MAX_JPEG_SCANS',
    'MAX_JPEG_SEGMENTS',
    'MAX_PNG_CHUNKS',
    'MAX_PIXELS',
    'preflight_image_bytes',
    'preflight_image_file',
]

if __name__ == '__main__':
    # 按脚本执行时把入口交给 core 实现（实现没有命令行入口，与迁移前一样只定义符号、exit 0）
    import runpy as _runpy

    _runpy.run_module(_impl.__name__, run_name='__main__', alter_sys=True)

del _Path, _sys
